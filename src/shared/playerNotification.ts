import { formatTime } from './format.ts';
import {
  describeBlockedAds,
  fallbackLabel,
  nextLiveBlocking,
  resolveLiveBlocking,
  type LiveBlocking,
} from './live.ts';
import type { Activity } from './types.ts';

declare const PLAYER_HTML: string;
declare const PLAYER_CSS: string;

export const NOTIFICATION_ATTR = 'data-ta-ad-overlay';

const PLAYER_CONTAINER_SELECTOR = [
  '.video-player__container',
  '[data-a-target="video-player"]',
  '.video-player',
  '.persistent-player',
  '[class*="playback-container"]',
  '[class*="video-player"]',
  '[data-testid*="player"]',
].join(', ');

// How long the details stay open before only the time is left.
const DETAILS_MS = 4_000;

let styles: CSSStyleSheet | undefined;

function setText(element: Element | null, text: string): void {
  if (element && element.textContent !== text) element.textContent = text;
}

function mountOverlay(player: HTMLElement) {
  const host = document.createElement('div');
  host.setAttribute(NOTIFICATION_ATTR, 'blocking');
  const shadow = host.attachShadow({ mode: 'open' });
  if (!styles) {
    styles = new CSSStyleSheet();
    styles.replaceSync(PLAYER_CSS);
  }
  shadow.adoptedStyleSheets = [styles];
  // Only the local, build-time React template is inserted here.
  shadow.innerHTML = PLAYER_HTML;
  const badge = shadow.querySelector<HTMLElement>('.ta-badge');
  const ads = shadow.querySelector('.ta-badge-ads');
  const fallback = shadow.querySelector('.ta-badge-fallback');
  const quality = shadow.querySelector('.ta-badge-quality');
  const time = shadow.querySelector('time');
  let playing: string | undefined;
  let settlesAt = 0;
  let hovered = false;
  const settle = () =>
    badge?.toggleAttribute('data-settled', !hovered && performance.now() >= settlesAt);
  const setHovered = (value: boolean) => {
    if (hovered === value) return;
    hovered = value;
    settle();
  };
  // The badge lets every click through to the player, so it never gets a hover of its own.
  const onPointerMove = ({ clientX, clientY }: PointerEvent) => {
    const rect = badge?.getBoundingClientRect();
    setHovered(
      rect !== undefined &&
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom,
    );
  };
  const onPointerLeave = () => setHovered(false);
  const repositioned = getComputedStyle(player).position === 'static';
  const previousPosition = player.style.position;
  if (repositioned) player.style.position = 'relative';
  player.append(host);
  player.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });
  player.addEventListener('pointerleave', onPointerLeave);

  return {
    attached: (target?: HTMLElement) => target === player && host.parentElement === player,
    connected: () => host.isConnected && player.isConnected,
    update({ start, live }: OverlayActivity) {
      const end = live.endsAt;
      const now = performance.now();
      const seconds = end === undefined ? (now - start) / 1000 : Math.ceil((end - now) / 1000);
      const source = fallbackLabel(live.source);
      const resolution = resolveLiveBlocking(live, player).resolution ?? '';
      // A switch to another source or quality opens the details again.
      if (playing !== source + resolution) {
        playing = source + resolution;
        settlesAt = now + DETAILS_MS;
      }
      setText(ads, describeBlockedAds(live));
      setText(fallback, source);
      setText(quality, resolution);
      setText(time, formatTime(seconds));
      settle();
      if (!badge) return;
      badge.dataset.source = live.source ?? '';
      badge.toggleAttribute('data-timed', end !== undefined);
      if (end !== undefined) {
        const left = Math.min(1, Math.max(0, (end - now) / Math.max(1, end - start)));
        badge.style.setProperty('--left', String(left));
      }
    },
    remove() {
      player.removeEventListener('pointermove', onPointerMove, { capture: true });
      player.removeEventListener('pointerleave', onPointerLeave);
      host.remove();
      if (repositioned) player.style.position = previousPosition;
    },
  };
}

function findActivePlayer(): HTMLElement | undefined {
  const fullscreen = document.fullscreenElement;
  let selected: HTMLElement | undefined;
  let area = 0;

  for (const video of document.querySelectorAll('video')) {
    const container =
      fullscreen instanceof HTMLElement && fullscreen.contains(video)
        ? fullscreen
        : (video.closest<HTMLElement>(PLAYER_CONTAINER_SELECTOR) ?? video.parentElement);
    if (!container) continue;
    const rect = container.getBoundingClientRect();
    const size = rect.width * rect.height;
    if (size > area) {
      selected = container;
      area = size;
    }
  }
  return selected;
}

interface PlayerNotification {
  report(activity: Activity): void;
  setEnabled(value: boolean): void;
  clear(): void;
}

interface PlayerNotificationOptions {
  currentId: () => string | undefined;
  ttlMs?: number;
}

const OVERLAY_TICK_MS = 1_000;

/** Every time in here, also `live.endsAt`, is on the `performance.now()` clock. */
interface OverlayActivity {
  id: string;
  start: number;
  expires: number;
  live: LiveBlocking;
}

export function nextOverlayActivity(
  current: OverlayActivity | undefined,
  event: Activity,
  now: number,
  ttlMs: number,
): OverlayActivity {
  // Hidden or disabled notifications don't tick, so a past break can still be in memory.
  const previous = current?.id === event.id && now < current.expires ? current : undefined;
  // Twitch's commercial notice can repeat a break the playlist describes better. Leave the expiry
  // alone too, so the notice takes over once the playlist stops reporting.
  const source = previous?.live.source;
  if (previous && event.source === 'embed' && source && source !== 'embed') return previous;
  return {
    id: event.id,
    start: previous?.start ?? now,
    expires: now + ttlMs,
    live: nextLiveBlocking(previous?.live, event, now),
  };
}

export function createPlayerNotification({
  currentId,
  ttlMs = 6_000,
}: PlayerNotificationOptions): PlayerNotification {
  let enabled = false;
  let activity: OverlayActivity | undefined;
  let overlay: ReturnType<typeof mountOverlay> | undefined;
  let timer: number | undefined;

  function stopTicking() {
    window.clearInterval(timer);
    timer = undefined;
  }

  // Nobody sees it in a hidden tab, and showing the tab again brings it up to date.
  function startTicking() {
    if (!document.hidden) timer ??= window.setInterval(tick, OVERLAY_TICK_MS);
  }

  function hideOverlay() {
    stopTicking();
    overlay?.remove();
    overlay = undefined;
  }

  function clear() {
    hideOverlay();
    activity = undefined;
  }

  function sync(relocate = false) {
    if (!activity || performance.now() >= activity.expires || currentId() !== activity.id) {
      clear();
      return;
    }
    if (!enabled) {
      hideOverlay();
      return;
    }
    if (!relocate && overlay?.connected()) {
      overlay.update(activity);
      return;
    }
    const player = findActivePlayer();
    if (!player) {
      overlay?.remove();
      overlay = undefined;
      return;
    }
    if (!overlay?.attached(player)) {
      overlay?.remove();
      overlay = mountOverlay(player);
    }
    overlay.update(activity);
  }

  const relocate = () => sync(true);
  const tick = () => sync(false);

  window.addEventListener('pagehide', clear);
  window.addEventListener('popstate', relocate);
  document.addEventListener('fullscreenchange', relocate);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopTicking();
      return;
    }
    relocate();
    if (enabled && activity) startTicking();
  });
  window.navigation?.addEventListener('currententrychange', relocate);

  return {
    setEnabled(value: boolean) {
      if (enabled === value) return;
      enabled = value;
      if (!value) {
        hideOverlay();
      } else if (activity) {
        startTicking();
        relocate();
      }
    },
    report(event: Activity) {
      if (currentId() !== event.id) return;
      if (event.state !== 'blocking') {
        if (activity?.id === event.id) clear();
        return;
      }
      activity = nextOverlayActivity(activity, event, performance.now(), ttlMs);
      if (enabled) {
        startTicking();
        sync(false);
      }
    },
    clear,
  };
}
