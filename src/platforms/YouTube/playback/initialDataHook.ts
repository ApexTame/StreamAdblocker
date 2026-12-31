import { readRequestedVideoId, withNoAdsRequest } from '../../../api/YouTube/playerRequest.ts';
import {
  extractYouTubePlayerProfile,
  mayHaveYouTubePlayerProfile,
} from '../../../api/YouTube/profile.ts';
import {
  pruneYouTubeDynamicObject,
  pruneYouTubeFeedPayload,
  pruneYouTubeParsedText,
  type RewriteOptions,
} from '../../../api/YouTube/prune.ts';
import { addBounded } from '../../../shared/bounded.ts';
import { isYouTubePremiumUser } from './playerShield.ts';
import type { Realm, YouTubeHookContext } from './types.ts';

const nativeFnToString = Function.prototype.toString;
const noop = (): undefined => undefined;

// Wraps built-ins via Proxy so function .name, .length, and native-looking toString() remain intact.
export function proxyApply<T extends (...args: never[]) => unknown>(
  target: T,
  handler: (original: T, thisArg: ThisParameterType<T>, args: Parameters<T>) => ReturnType<T>,
): T {
  return new Proxy(target, { apply: handler });
}

function trapWindowProperty(name: string, transform: (value: unknown) => unknown): void {
  const scope = window as unknown as Record<string, unknown>;
  let current: unknown = name in scope ? transform(scope[name]) : undefined;

  try {
    Object.defineProperty(window, name, {
      configurable: true,
      enumerable: true,
      get() {
        return current;
      },
      set(next: unknown) {
        current = transform(next);
      },
    });
  } catch {
    if (current !== undefined) scope[name] = current;
  }
}

function isAbnormalityCallback(fn: unknown): boolean {
  if (typeof fn !== 'function') return false;
  try {
    return nativeFnToString.call(fn).includes('onAbnormalityDetected');
  } catch {
    // Non-callable or revoked proxy.
    return false;
  }
}

// Neutralizes YouTube's async onAbnormalityDetected check (which swaps the visible player to
// "Something went wrong. Please try again later." even while video audio continues playing).
export function installYouTubePromiseGuard(realm: Realm, ctx: YouTubeHookContext): void {
  const nativeThen = realm.Promise?.prototype?.then;
  if (typeof nativeThen !== 'function') return;

  realm.Promise.prototype.then = proxyApply(nativeThen, (target, thisArg, args) => {
    if (ctx.getConfig().video) {
      if (isAbnormalityCallback(args[0])) args[0] = noop;
      if (isAbnormalityCallback(args[1])) args[1] = noop;
    }
    return Reflect.apply(target, thisArg, args);
  });
}

export function installYouTubeJsonParseHook(realm: Realm, ctx: YouTubeHookContext): void {
  const nativeParse = realm.JSON.parse;

  realm.JSON.parse = proxyApply(nativeParse, (target, thisArg, args) => {
    const parsed = Reflect.apply(target, thisArg, args);
    const raw = args[0];
    // Skip scanning entire feeds for a player profile. A reviver can return arbitrary objects.
    if (
      typeof raw === 'string' &&
      (typeof args[1] === 'function' || mayHaveYouTubePlayerProfile(parsed)) &&
      raw.includes('"videoDetails"')
    ) {
      ctx.onProfile(parsed);
    }
    if (pruneYouTubeParsedText(parsed, ctx.getConfig())) {
      ctx.onBlocked({ source: 'banners' });
    }
    return parsed;
  });

  const nativeStringify = realm.JSON.stringify;
  realm.JSON.stringify = proxyApply(nativeStringify, (target, thisArg, args) => {
    if (ctx.getConfig().video && ctx.recoveryMode !== 'plain') {
      const videoId = readRequestedVideoId(args[0]);
      const tagged = ctx.isVideoAllowed(videoId) ? args[0] : withNoAdsRequest(args[0]);
      if (tagged !== args[0] && !isYouTubePremiumUser()) {
        args[0] = tagged;
        if (videoId) addBounded(ctx.adFreeVideos, videoId, 32);
      } else if (videoId) {
        ctx.adFreeVideos.delete(videoId);
      }
    }
    return Reflect.apply(target, thisArg, args);
  });
}

export function rewriteOptions(ctx: YouTubeHookContext): RewriteOptions {
  return {
    ...ctx.getConfig(),
    allowsAds: ctx.allowsAds,
    adFreeVideos: ctx.adFreeVideos,
    activeVideoId: ctx.activeVideoId?.(),
    creditedAdIds: ctx.creditedAdIds,
  };
}

export function installYouTubeInitialDataHook(ctx: YouTubeHookContext): void {
  const clean = (value: unknown, player: boolean): unknown => {
    if (!value || typeof value !== 'object') return value;
    if (player) ctx.onProfile(value);
    const options = rewriteOptions(ctx);
    const { source, savedSec } = pruneYouTubeDynamicObject(value, { ...options, banners: false });
    if (player && source) {
      const profile = extractYouTubePlayerProfile(value);
      if (profile) {
        ctx.initialAdVideoId = profile.id;
        addBounded(ctx.adFreeVideos, profile.id, 32);
      }
    }
    if (source) ctx.onBlocked({ source, savedSec });
    if (options.banners) {
      const feed = player ? pruneYouTubeParsedText(value, options) : pruneYouTubeFeedPayload(value);
      if (feed) ctx.onBlocked({ source: 'banners' });
    }
    return value;
  };

  trapWindowProperty('ytInitialPlayerResponse', (value) => clean(value, true));
  trapWindowProperty('ytInitialData', (value) => clean(value, false));
  installYouTubePromiseGuard(window, ctx);
  installYouTubeJsonParseHook(window, ctx);
}
