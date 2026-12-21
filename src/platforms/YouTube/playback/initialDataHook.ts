import { extractYouTubePlayerProfile } from '../../../api/YouTube/profile.ts';
import {
  hasYouTubeAdMarkers,
  pruneYouTubeDynamicObject,
  pruneYouTubeFeedPayload,
  pruneYouTubePlayerPayload,
  pruneYouTubeShortsPayload,
} from '../../../api/YouTube/prune.ts';
import type { YouTubeHookContext, YouTubeRecoveryMode } from './types.ts';

const nativeFnToString = Function.prototype.toString;
const noop = (): undefined => undefined;
const abnormalityFnCache = new WeakMap<object, boolean>();

// Wraps built-ins via Proxy so function .name, .length, and native-looking toString() remain intact.
export function proxyApply<T extends (...args: never[]) => unknown>(
  target: T,
  handler: (original: T, thisArg: ThisParameterType<T>, args: Parameters<T>) => ReturnType<T>,
): T {
  return new Proxy(target, {
    apply(fn, thisArg, argArray) {
      return handler(fn as T, thisArg as ThisParameterType<T>, argArray as Parameters<T>);
    },
  });
}

function trapWindowProperty(
  realm: Window,
  name: string,
  transform: (value: unknown) => unknown,
): void {
  const scope = realm as unknown as Record<string, unknown>;
  let current: unknown = name in scope ? transform(scope[name]) : undefined;

  try {
    Object.defineProperty(realm, name, {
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
  const cached = abnormalityFnCache.get(fn);
  if (cached !== undefined) return cached;
  let matched = false;
  try {
    matched = nativeFnToString.call(fn).includes('onAbnormalityDetected');
  } catch {
    // Non-callable or revoked proxy; leave matched false.
  }
  abnormalityFnCache.set(fn, matched);
  return matched;
}

// Neutralizes YouTube's async onAbnormalityDetected check (which swaps the visible player to
// "Something went wrong. Please try again later." even while video audio continues playing).
export function installYouTubePromiseGuard(realm: Window, ctx: YouTubeHookContext): void {
  const realmGlobal = realm as unknown as typeof globalThis;
  const nativeThen = realmGlobal.Promise?.prototype?.then;
  if (typeof nativeThen !== 'function') return;

  realmGlobal.Promise.prototype.then = proxyApply(nativeThen, (target, thisArg, args) => {
    if (ctx.getConfig().video) {
      if (isAbnormalityCallback(args[0])) args[0] = noop;
      if (isAbnormalityCallback(args[1])) args[1] = noop;
    }
    return Reflect.apply(target, thisArg, args);
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// Applies bounded client fallback tags to outbound /youtubei/v1/player payloads only
// when recovery mode is active after an anti-adblock UNPLAYABLE response or stall.
function applyRecoveryTags(value: unknown, mode: YouTubeRecoveryMode): void {
  const root = asRecord(value);
  if (!root || !('playbackContext' in root) || !('context' in root)) return;

  const client = asRecord(asRecord(root.context)?.client);
  if (client) {
    if (
      mode === 'channel' &&
      (client.clientName === 'WEB' || client.clientName === 'WEB_EMBEDDED_PLAYER')
    ) {
      client.clientScreen = 'CHANNEL';
    } else if (mode === 'oaeb') {
      root.params = 'oAEBogYBLg';
    } else if (mode === 'eafg') {
      root.params = 'eAFgAQ';
    }
  }

  const contentContext = asRecord(asRecord(root.playbackContext)?.contentPlaybackContext);
  if (contentContext && typeof contentContext.referer === 'string') {
    contentContext.referer = contentContext.referer.replace(/(?:#reloadxhr)?$/, '#reloadxhr');
  }
}

export function installYouTubeJsonParseHook(realm: Window, ctx: YouTubeHookContext): void {
  const realmGlobal = realm as unknown as typeof globalThis;
  const nativeParse = realmGlobal.JSON.parse;

  realmGlobal.JSON.parse = proxyApply(nativeParse, (target, thisArg, args) => {
    const parsed = Reflect.apply(target, thisArg, args);
    const raw = args[0];
    if (typeof raw === 'string' && raw.includes('"videoDetails"')) {
      const profile = extractYouTubePlayerProfile(parsed);
      if (profile?.displayName) {
        ctx.onProfile?.({ id: profile.id, displayName: profile.displayName });
      }
    }
    if (typeof raw === 'string' && !hasYouTubeAdMarkers(raw)) return parsed;

    const outcome = pruneYouTubeDynamicObject(parsed, ctx.getConfig());
    if (outcome.source) {
      ctx.onBlocked({
        source: outcome.source,
        ...(outcome.quality ? { quality: outcome.quality } : {}),
      });
    }
    return parsed;
  });

  const nativeStringify = realmGlobal.JSON.stringify;
  realmGlobal.JSON.stringify = proxyApply(nativeStringify, (target, thisArg, args) => {
    const mode = ctx.getRecoveryMode();
    if (mode && ctx.getConfig().video && args[0] && typeof args[0] === 'object') {
      applyRecoveryTags(args[0], mode);
    }
    return Reflect.apply(target, thisArg, args);
  });
}

// Intercepts ytInitialPlayerResponse, ytInitialData, JSON.parse, JSON.stringify, and
// Promise.prototype.then in the main world at document_start so ads and anti-adblock
// abnormality overlays are neutralized before YouTube schedules them.
export function installYouTubeInitialDataHook(
  ctx: YouTubeHookContext,
  realm: Window = window,
): void {
  const cleanPlayer = (value: unknown): unknown => {
    const profile = extractYouTubePlayerProfile(value);
    if (profile?.displayName) {
      ctx.onProfile?.({ id: profile.id, displayName: profile.displayName });
    }
    const config = ctx.getConfig();
    if (!config.video || !value || typeof value !== 'object') return value;
    const { changed } = pruneYouTubePlayerPayload(value);
    if (changed) ctx.onBlocked({ source: 'video', quality: 'Video' });
    return value;
  };

  const cleanInitialData = (value: unknown): unknown => {
    const config = ctx.getConfig();
    if (!value || typeof value !== 'object') return value;
    if (config.video) {
      const shorts = pruneYouTubeShortsPayload(value);
      if (shorts.changed) ctx.onBlocked({ source: 'video', quality: 'Shorts' });
    }
    if (config.banners) {
      const feed = pruneYouTubeFeedPayload(value);
      if (feed.changed) ctx.onBlocked({ source: 'banners' });
    }
    return value;
  };

  trapWindowProperty(realm, 'ytInitialPlayerResponse', cleanPlayer);
  trapWindowProperty(realm, 'ytInitialData', cleanInitialData);
  installYouTubePromiseGuard(realm, ctx);
  installYouTubeJsonParseHook(realm, ctx);
}
