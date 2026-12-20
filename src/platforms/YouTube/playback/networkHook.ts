import {
  isYouTubeAdRequestUrl,
  isYouTubeFeedApiUrl,
  isYouTubePlayerApiUrl,
  isYouTubeShortsApiUrl,
} from '../../../api/YouTube/endpoints.ts';
import { pruneYouTubeDynamicObject, rewriteYouTubeJsonText } from '../../../api/YouTube/prune.ts';
import {
  installYouTubeJsonParseHook,
  installYouTubePromiseGuard,
  proxyApply,
} from './initialDataHook.ts';
import type { YouTubeHookContext } from './types.ts';

function replaceResponseText(realm: Window, response: Response, text: string): Response {
  const realmGlobal = realm as unknown as typeof globalThis;
  const headers = new realmGlobal.Headers(response.headers);
  for (const name of ['content-length', 'content-encoding', 'etag', 'content-range']) {
    headers.delete(name);
  }
  const rebuilt = new realmGlobal.Response(text, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
  for (const key of ['url', 'type', 'redirected'] as const) {
    Object.defineProperty(rebuilt, key, { value: response[key] });
  }
  return rebuilt;
}

function shouldInspectUrl(url: string, video: boolean, banners: boolean, base: string): boolean {
  return (
    (video && (isYouTubePlayerApiUrl(url, base) || isYouTubeShortsApiUrl(url, base))) ||
    (banners && isYouTubeFeedApiUrl(url, base))
  );
}

const hookedRealms = new WeakSet<Window>();

function installRealmNetworkHooks(realm: Window, ctx: YouTubeHookContext): void {
  const realmGlobal = realm as unknown as typeof globalThis;
  const nativeFetch = realm.fetch;

  if (typeof nativeFetch === 'function') {
    realm.fetch = proxyApply(nativeFetch, async (target, thisArg, args) => {
      const [input] = args;
      const rawUrl =
        input instanceof realmGlobal.Request || input instanceof Request
          ? input.url
          : String(input);
      const config = ctx.getConfig();
      const base = location.href;

      if ((config.video || config.banners) && isYouTubeAdRequestUrl(rawUrl, base)) {
        ctx.onBlocked({ source: config.video ? 'video' : 'banners' });
        return new realmGlobal.Response('', { status: 200 });
      }

      const response = await Reflect.apply(target, thisArg ?? realm, args);
      if (!response.ok || !shouldInspectUrl(rawUrl, config.video, config.banners, base)) {
        return response;
      }

      const text = await response
        .clone()
        .text()
        .catch(() => undefined);
      if (!text) return response;

      const rewritten = rewriteYouTubeJsonText(text, rawUrl, config, base);
      if (!rewritten) return response;

      ctx.onBlocked({
        source: rewritten.source,
        ...(rewritten.source === 'video' ? { quality: 'Video' } : {}),
      });
      return replaceResponseText(realm, response, rewritten.text);
    });
  }

  // Mirrors uBlock Origin Lite's Response.prototype.json hook so cached, cloned, or
  // newly-renamed YouTube endpoints are pruned dynamically when parsed via response.json().
  if (realmGlobal.Response?.prototype?.json) {
    const nativeResponseJson = realmGlobal.Response.prototype.json;
    realmGlobal.Response.prototype.json = proxyApply(
      nativeResponseJson,
      (target, thisArg, args) => {
        const promise = Reflect.apply(target, thisArg, args);
        const responseUrl =
          thisArg &&
          typeof thisArg === 'object' &&
          'url' in thisArg &&
          typeof thisArg.url === 'string'
            ? thisArg.url
            : '';
        return promise.then((parsed: unknown) => {
          const outcome = pruneYouTubeDynamicObject(
            parsed,
            ctx.getConfig(),
            responseUrl,
            location.href,
          );
          if (outcome.source) {
            ctx.onBlocked({
              source: outcome.source,
              ...(outcome.quality ? { quality: outcome.quality } : {}),
            });
          }
          return parsed;
        });
      },
    );
  }

  const xhrProto = realmGlobal.XMLHttpRequest?.prototype;
  if (!xhrProto) return;

  const nativeOpen = xhrProto.open;
  const nativeSend = xhrProto.send;
  const xhrUrls = new WeakMap<XMLHttpRequest, string>();
  const xhrBlocked = new WeakSet<XMLHttpRequest>();

  const isXhr = (value: unknown): value is XMLHttpRequest =>
    value instanceof realmGlobal.XMLHttpRequest || value instanceof XMLHttpRequest;

  xhrProto.open = proxyApply(nativeOpen, (target, thisArg, args) => {
    if (!isXhr(thisArg)) {
      Reflect.apply(target, thisArg, args);
      return;
    }
    const rawUrl = String(args[1]);
    xhrUrls.set(thisArg, rawUrl);
    const config = ctx.getConfig();
    if ((config.video || config.banners) && isYouTubeAdRequestUrl(rawUrl, location.href)) {
      xhrBlocked.add(thisArg);
      return;
    }
    xhrBlocked.delete(thisArg);
    Reflect.apply(target, thisArg, args);
  });

  xhrProto.send = proxyApply(nativeSend, (target, thisArg, args) => {
    if (!isXhr(thisArg)) {
      Reflect.apply(target, thisArg, args);
      return;
    }
    if (xhrBlocked.has(thisArg)) {
      xhrBlocked.delete(thisArg);
      const config = ctx.getConfig();
      ctx.onBlocked({ source: config.video ? 'video' : 'banners' });
      try {
        Object.defineProperty(thisArg, 'readyState', { configurable: true, value: 4 });
        Object.defineProperty(thisArg, 'status', { configurable: true, value: 200 });
        Object.defineProperty(thisArg, 'responseText', { configurable: true, value: '' });
        Object.defineProperty(thisArg, 'response', { configurable: true, value: '' });
      } catch {
        // Ignore if properties cannot be redefined.
      }
      queueMicrotask(() => {
        thisArg.dispatchEvent(new realmGlobal.Event('readystatechange'));
        thisArg.dispatchEvent(new realmGlobal.ProgressEvent('load'));
        thisArg.dispatchEvent(new realmGlobal.ProgressEvent('loadend'));
      });
      return;
    }

    const rawUrl = xhrUrls.get(thisArg) ?? '';
    const config = ctx.getConfig();
    if (shouldInspectUrl(rawUrl, config.video, config.banners, location.href)) {
      thisArg.addEventListener(
        'readystatechange',
        () => {
          if (thisArg.readyState !== 4 || thisArg.status < 200 || thisArg.status >= 300) return;
          if (thisArg.responseType !== '' && thisArg.responseType !== 'text') return;
          const original = thisArg.responseText;
          if (!original) return;
          const rewritten = rewriteYouTubeJsonText(
            original,
            rawUrl,
            ctx.getConfig(),
            location.href,
          );
          if (!rewritten) return;
          try {
            Object.defineProperty(thisArg, 'responseText', {
              configurable: true,
              value: rewritten.text,
            });
            Object.defineProperty(thisArg, 'response', {
              configurable: true,
              value: rewritten.text,
            });
            ctx.onBlocked({
              source: rewritten.source,
              ...(rewritten.source === 'video' ? { quality: 'Video' } : {}),
            });
          } catch {
            // Leave response untouched if the browser freezes XHR properties.
          }
        },
        true,
      );
    }

    Reflect.apply(target, thisArg, args);
  });
}

function hookSubRealm(childWin: Window, ctx: YouTubeHookContext): void {
  if (hookedRealms.has(childWin)) return;
  hookedRealms.add(childWin);
  try {
    installYouTubePromiseGuard(childWin, ctx);
    installYouTubeJsonParseHook(childWin, ctx);
    installRealmNetworkHooks(childWin, ctx);
  } catch {
    // Ignore cross-origin or torn-down iframe realms.
  }
}

function inspectAppendedNode(node: unknown, ctx: YouTubeHookContext): void {
  if (!(node instanceof HTMLIFrameElement)) return;
  try {
    const childWin = node.contentWindow;
    if (childWin) hookSubRealm(childWin, ctx);
  } catch {
    // Cross-origin iframe; browser enforces isolation.
  }
}

// Guards against YouTube creating a hidden about:blank/same-origin iframe to grab unpatched
// fetch/XHR/JSON.parse/Response built-ins (inspired by uAssets trusted-prevent-dom-bypass).
function installIframeBypassGuard(ctx: YouTubeHookContext): void {
  const nativeAppendChild = Node.prototype.appendChild;
  Node.prototype.appendChild = proxyApply(nativeAppendChild, (target, thisArg, args) => {
    const result = Reflect.apply(target, thisArg, args);
    inspectAppendedNode(result, ctx);
    return result;
  });

  const nativeInsertBefore = Node.prototype.insertBefore;
  Node.prototype.insertBefore = proxyApply(nativeInsertBefore, (target, thisArg, args) => {
    const result = Reflect.apply(target, thisArg, args);
    inspectAppendedNode(result, ctx);
    return result;
  });
}

// Wraps fetch, Response.prototype.json, XMLHttpRequest, and same-origin iframe realms
// to dynamically block YouTube ad endpoints and prune ad objects before playback.
export function installYouTubeNetworkHook(ctx: YouTubeHookContext): void {
  if (hookedRealms.has(window)) return;
  hookedRealms.add(window);
  installRealmNetworkHooks(window, ctx);
  installIframeBypassGuard(ctx);
}
