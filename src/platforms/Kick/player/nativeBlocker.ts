import { asRecord } from '../../../shared/record.ts';
import { MAX_AD_DURATION_SEC, type AdType } from '../../../shared/types.ts';
import { getKickRoute, normalizeKickChannelSlug } from '../channel.ts';
import type { KickAdKind, KickPolicy } from '../playback/types.ts';
import { patchReactRenderer, watchReactComponents, type ReactFiber } from './reactHook.ts';

interface BannerErrorBoundary {
  props: { children?: unknown };
  render: () => unknown;
  forceUpdate: () => void;
}

type NativeAdPlacement =
  | { kind: 'banners'; channel: string; boundary: BannerErrorBoundary }
  | { kind: 'live' | 'vod' | 'endStream'; channel: string };

const MAX_BANNER_TREE_DEPTH = 8;

function findBannerSlotProps(node: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > MAX_BANNER_TREE_DEPTH) return undefined;

  if (Array.isArray(node)) {
    for (const child of node) {
      const slot = findBannerSlotProps(child, depth + 1);
      if (slot) return slot;
    }
    return undefined;
  }

  const props = asRecord(asRecord(node)?.props);
  if (props && typeof props.adUnitPath === 'string' && typeof props.slotId === 'string') {
    return props;
  }

  return undefined;
}

function currentChannelSlug(page: Window): string {
  return getKickRoute(
    page.location.pathname,
    page.location.search,
    page.location.hostname,
  ).channelSlug.toLowerCase();
}

function resolvePlacementChannel(config: Record<string, unknown>, page: Window): string {
  const targeting = asRecord(config.targeting);
  const rawCreator = targeting?.creator_name ?? targeting?.username;
  const creator = Array.isArray(rawCreator) ? rawCreator[0] : rawCreator;
  const targetedChannel =
    typeof creator === 'string' ? normalizeKickChannelSlug(creator) : undefined;
  if (targetedChannel) return targetedChannel;

  if (typeof config.serverCustParams === 'string') {
    const serverCreator = new URLSearchParams(config.serverCustParams).get('creator_name') ?? '';
    const serverChannel = normalizeKickChannelSlug(serverCreator);
    if (serverChannel) return serverChannel;
  }

  if (typeof config.pageUrl === 'string') {
    try {
      const url = new URL(config.pageUrl);
      if (url.hostname === 'kick.com') {
        return getKickRoute(url.pathname, url.search).channelSlug.toLowerCase();
      }
    } catch {
      // Fall back to slot metadata or current route when pageUrl is absent or malformed.
    }
  }

  const mastheadSuffix =
    typeof config.slotId === 'string' ? config.slotId.split('channel-masthead--')[1] : '';
  return normalizeKickChannelSlug(mastheadSuffix ?? '') ?? currentChannelSlug(page);
}

function classifyAdPlayerKind(
  config: Record<string, unknown>,
): 'live' | 'vod' | 'endStream' | undefined {
  if (config.position === 'postroll') return 'endStream';
  if (
    config.position === 'preroll' &&
    (config.contentType === 'live' || config.contentType === 'vod')
  ) {
    return config.contentType;
  }
  return undefined;
}

function hasFilledGptBanner(page: Window, slot: Record<string, unknown>): boolean {
  const googletag = asRecord(Reflect.get(page, 'googletag'));
  if (typeof googletag?.pubads !== 'function') return false;

  try {
    const pubads = asRecord(googletag.pubads());
    if (typeof pubads?.getSlots !== 'function') return false;
    const slots: unknown = pubads.getSlots();
    if (!Array.isArray(slots)) return false;

    return slots.some((entry: unknown) => {
      const item = asRecord(entry);
      return (
        typeof item?.getSlotElementId === 'function' &&
        item.getSlotElementId() === slot.slotId &&
        typeof item.getResponseInformation === 'function' &&
        Boolean(item.getResponseInformation())
      );
    });
  } catch {
    return false;
  }
}

// Release Kick's native ad view SDK state without ever touching the content IVS player.
function teardownNativeAdPlayer(
  fiber: ReactFiber,
  destroyManager: boolean,
): { stopped: boolean; savedSec: number } {
  let resetView: (() => void) | undefined;
  let stopped = false;
  let savedSec = 0;

  for (let hook = fiber.memoizedState; hook; hook = hook.next) {
    const state = asRecord(
      Array.isArray(hook.memoizedState) ? hook.memoizedState[0] : hook.memoizedState,
    );
    const manager = asRecord(state?.current);

    if (
      destroyManager &&
      manager &&
      typeof manager.destroy === 'function' &&
      typeof manager.getRemainingTime === 'function' &&
      typeof manager.setVolume === 'function'
    ) {
      try {
        const remaining: unknown = manager.getRemainingTime();
        const isPlaying =
          typeof remaining === 'number' && Number.isFinite(remaining) && remaining > 0;
        manager.destroy();
        state!.current = null;
        if (isPlaying) {
          stopped = true;
          savedSec += Math.min(remaining, MAX_AD_DURATION_SEC);
        }
      } catch {
        // Ignore already-disposed SDK instances so remaining hooks still clean up.
      }
    }

    if (
      typeof state?.reset === 'function' &&
      typeof state.attach === 'function' &&
      typeof state.toggleMute === 'function'
    ) {
      resetView = state.reset as () => void;
    }
  }

  try {
    resetView?.();
  } catch {
    // Detached ad views must not prevent renderer restoration or sibling host cleanup.
  }

  return { stopped, savedSec };
}

export function startKickNativeBlocker(
  page: Window,
  policy: (channel: string) => KickPolicy,
  onBlocked: (kind: KickAdKind, channel: string, adType?: AdType, savedSec?: number) => void,
): { dispose: () => void } {
  let active = true;

  const stopPlayers = watchReactComponents<
    Record<string, unknown>,
    Extract<NativeAdPlacement, { kind: 'live' | 'vod' | 'endStream' }>
  >({
    document: page.document,
    prop: 'config',
    identify: (fiber) => {
      if (typeof fiber.type !== 'function' || !fiber.memoizedProps) return null;
      const props = fiber.memoizedProps;
      if (
        !props.config ||
        typeof props.enabled !== 'boolean' ||
        typeof props.contentVolume !== 'number' ||
        !asRecord(props.controlLabels)
      ) {
        return null;
      }
      const config = asRecord(props.config);
      const kind = config && classifyAdPlayerKind(config);
      if (!kind) return null;
      const channel = resolvePlacementChannel(config, page);
      if (!policy(channel)[kind]) return null;
      return { key: `${kind}:${channel}`, data: { kind, channel } };
    },
    hook: (fiber, placement) => {
      const restoreRenderer = patchReactRenderer(
        fiber,
        (original) =>
          function patchedAdPlayer(props): unknown {
            const config = asRecord(props.config);
            const channel = config ? resolvePlacementChannel(config, page) : placement.channel;
            const shouldBlock = active && policy(channel)[placement.kind] && props.enabled === true;
            // Preserve hook order and Kick's native SDK cleanup across toggle changes and SPA reuse.
            return original.call(this, shouldBlock ? { ...props, enabled: false } : props);
          },
      );

      const teardown = teardownNativeAdPlayer(fiber, true);
      if (teardown.stopped) {
        onBlocked(
          placement.kind,
          placement.channel,
          placement.kind === 'endStream' ? undefined : 'preroll',
          teardown.savedSec > 0 ? teardown.savedSec : undefined,
        );
      }

      return () => {
        restoreRenderer();
        teardownNativeAdPlayer(fiber, false);
      };
    },
  });

  const stopBanners = watchReactComponents<
    Record<string, unknown>,
    Extract<NativeAdPlacement, { kind: 'banners' }>
  >({
    document: page.document,
    filter: 'class',
    identify: (fiber) => {
      if (!fiber.memoizedProps) return null;
      const instance = asRecord(fiber.stateNode);
      if (typeof instance?.render !== 'function' || typeof instance.forceUpdate !== 'function') {
        return null;
      }
      const bannerSlot = findBannerSlotProps(fiber.memoizedProps.children);
      if (!bannerSlot) return null;

      const channel = resolvePlacementChannel(bannerSlot, page);
      if (!policy(channel).banners) return null;

      return {
        key: `banner:${channel}`,
        data: { kind: 'banners', channel, boundary: instance as unknown as BannerErrorBoundary },
      };
    },
    hook: (_fiber, placement) => {
      const { boundary } = placement;
      const originalRender = boundary.render;
      const hasOwnRender = Object.hasOwn(boundary, 'render');
      let counted = false;

      const suppressedRender = (): unknown => {
        const slot = findBannerSlotProps(boundary.props.children);
        const channel = slot ? resolvePlacementChannel(slot, page) : placement.channel;
        if (!active || !slot || !policy(channel).banners) return originalRender.call(boundary);

        if (!counted && hasFilledGptBanner(page, slot)) {
          counted = true;
          queueMicrotask(() => {
            if (active) onBlocked('banners', channel);
          });
        }
        return null;
      };

      boundary.render = suppressedRender;
      boundary.forceUpdate();

      return () => {
        if (boundary.render !== suppressedRender) return;
        if (hasOwnRender) boundary.render = originalRender;
        else Reflect.deleteProperty(boundary, 'render');
        boundary.forceUpdate();
      };
    },
  });

  return {
    dispose: () => {
      active = false;
      stopBanners();
      stopPlayers();
    },
  };
}
