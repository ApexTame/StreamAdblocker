import { classifyYouTubeRequest, type YouTubeRequestKind } from '../../../api/YouTube/endpoints.ts';
import { pruneYouTubeDynamicObject, rewriteYouTubeJsonText } from '../../../api/YouTube/prune.ts';
import { createJsonObjectRewriter } from '../../../api/YouTube/watchStream.ts';
import { youtubeIdFromUrl } from '../channel.ts';
import {
  installYouTubeJsonParseHook,
  installYouTubePromiseGuard,
  proxyApply,
} from './initialDataHook.ts';
import type { YouTubeHookContext } from './types.ts';

const STRIP_RESPONSE_HEADERS = ['content-length', 'content-encoding', 'etag', 'content-range'];
const hookedRealms = new WeakSet<Window>();
const feedCleanedResponses = new WeakSet<object>();

function replaceResponseBody(realm: Window, response: Response, body: BodyInit): Response {
  const realmGlobal = realm as unknown as typeof globalThis;
  const headers = new realmGlobal.Headers(response.headers);
  for (const name of STRIP_RESPONSE_HEADERS) headers.delete(name);

  const rebuilt = new realmGlobal.Response(body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
  for (const key of ['url', 'type', 'redirected'] as const) {
    Object.defineProperty(rebuilt, key, { value: response[key] });
  }
  return rebuilt;
}

function streamRewrittenBody(
  realm: Window,
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
  rewrite: (text: string) => string | undefined,
): ReadableStream<Uint8Array> {
  const realmGlobal = realm as unknown as typeof globalThis;
  const rewriter = createJsonObjectRewriter(rewrite);
  return body.pipeThrough(
    new realmGlobal.TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        for (const part of rewriter.push(chunk)) controller.enqueue(part);
      },
      flush(controller) {
        for (const part of rewriter.flush()) controller.enqueue(part);
      },
    }),
  );
}

// YouTube's ad-block check builds bait responses with new Response() or a data: URL, and fakes
// the request URL as /youtubei/v1/player. Only the final response URL is reliable.
function isNetworkUrl(url: string): boolean {
  return /^https?:/i.test(url);
}

// The fetch hook already removed feed ads from these, so walking the parsed copy is wasted work.
const FEED_CLEANED_KINDS = new Set<YouTubeRequestKind>(['feed', 'watch', 'api']);

function shouldInspectKind(kind: YouTubeRequestKind, video: boolean, banners: boolean): boolean {
  if (kind === 'watch' || kind === 'api') return video || banners;
  if (kind === 'player' || kind === 'shorts') return video;
  if (kind === 'feed') return banners;
  return false;
}

function classifyRequest(rawUrl: string, ctx: YouTubeHookContext): YouTubeRequestKind {
  const config = ctx.getConfig();
  if (!config.video && !config.banners) return 'none';
  const kind = classifyYouTubeRequest(rawUrl, location.href);
  return kind === 'ad' && ctx.isVideoAllowed(youtubeIdFromUrl(location.href)) ? 'none' : kind;
}

function resolveBlockedXhr(
  xhr: XMLHttpRequest,
  realmGlobal: typeof globalThis,
  ctx: YouTubeHookContext,
): void {
  const config = ctx.getConfig();
  ctx.onBlocked({ source: config.video ? 'video' : 'banners' });
  try {
    Object.defineProperty(xhr, 'readyState', { configurable: true, value: 4 });
    Object.defineProperty(xhr, 'status', { configurable: true, value: 200 });
    Object.defineProperty(xhr, 'responseText', { configurable: true, value: '' });
    Object.defineProperty(xhr, 'response', { configurable: true, value: '' });
  } catch {
    // Ignore if browser freezes XHR properties.
  }
  queueMicrotask(() => {
    xhr.dispatchEvent(new realmGlobal.Event('readystatechange'));
    xhr.dispatchEvent(new realmGlobal.ProgressEvent('load'));
    xhr.dispatchEvent(new realmGlobal.ProgressEvent('loadend'));
  });
}

function attachXhrRewrite(xhr: XMLHttpRequest, rawUrl: string, ctx: YouTubeHookContext): void {
  xhr.addEventListener(
    'readystatechange',
    () => {
      if (xhr.readyState !== 4 || xhr.status < 200 || xhr.status >= 300) return;
      if (!isNetworkUrl(xhr.responseURL)) return;
      if (xhr.responseType !== '' && xhr.responseType !== 'text') return;
      const original = xhr.responseText;
      if (!original) return;
      const rewritten = rewriteYouTubeJsonText(
        original,
        rawUrl,
        { ...ctx.getConfig(), allowsAds: ctx.allowsAds, adFreeVideos: ctx.adFreeVideos },
        location.href,
      );
      if (!rewritten) return;
      try {
        Object.defineProperty(xhr, 'responseText', { configurable: true, value: rewritten.text });
        Object.defineProperty(xhr, 'response', { configurable: true, value: rewritten.text });
        if (rewritten.prunedCount > 0) {
          ctx.onBlocked({
            source: rewritten.source,
            ...(rewritten.source === 'video' ? { quality: 'Video' } : {}),
          });
        }
      } catch {
        // Leave response untouched if XHR properties cannot be redefined.
      }
    },
    true,
  );
}

function installFetchHook(realm: Window, ctx: YouTubeHookContext): void {
  const realmGlobal = realm as unknown as typeof globalThis;
  const nativeFetch = realm.fetch;
  if (typeof nativeFetch !== 'function') return;

  realm.fetch = proxyApply(nativeFetch, async (target, thisArg, args) => {
    const [input] = args;
    const rawUrl =
      input instanceof realmGlobal.Request || input instanceof Request ? input.url : String(input);
    const config = ctx.getConfig();
    const base = location.href;
    const kind = classifyRequest(rawUrl, ctx);

    if (kind === 'ad') {
      ctx.onBlocked({ source: config.video ? 'video' : 'banners' });
      return new realmGlobal.Response('', { status: 200 });
    }

    const response = await Reflect.apply(target, thisArg ?? realm, args);
    if (
      !response.ok ||
      !isNetworkUrl(response.url) ||
      !shouldInspectKind(kind, config.video, config.banners)
    ) {
      return response;
    }

    const markCleaned = (result: Response): Response => {
      if (config.banners && FEED_CLEANED_KINDS.has(kind)) feedCleanedResponses.add(result);
      return result;
    };

    let reported = false;
    const rewrite = (original: string): string | undefined => {
      const rewritten = rewriteYouTubeJsonText(
        original,
        rawUrl,
        { ...config, allowsAds: ctx.allowsAds, adFreeVideos: ctx.adFreeVideos },
        base,
      );
      if (rewritten && rewritten.prunedCount > 0 && !reported) {
        reported = true;
        ctx.onBlocked({
          source: rewritten.source,
          ...(rewritten.source === 'video' ? { quality: 'Video' } : {}),
        });
      }
      return rewritten?.text;
    };

    if (kind === 'watch' && response.body) {
      return markCleaned(
        replaceResponseBody(realm, response, streamRewrittenBody(realm, response.body, rewrite)),
      );
    }

    const text = await response
      .clone()
      .text()
      .catch(() => undefined);
    if (!text) return response;

    const rewritten = rewrite(text);
    return markCleaned(
      rewritten === undefined ? response : replaceResponseBody(realm, response, rewritten),
    );
  });
}

function installResponseJsonHook(realm: Window, ctx: YouTubeHookContext): void {
  const realmGlobal = realm as unknown as typeof globalThis;
  const nativeResponseJson = realmGlobal.Response?.prototype?.json;
  if (typeof nativeResponseJson !== 'function') return;

  // Hook Response.prototype.json so cached or newly-renamed YouTube endpoints are pruned
  // dynamically when parsed via response.json().
  realmGlobal.Response.prototype.json = proxyApply(nativeResponseJson, (target, thisArg, args) => {
    const promise = Reflect.apply(target, thisArg, args);
    const responseUrl =
      thisArg && typeof thisArg === 'object' && 'url' in thisArg && typeof thisArg.url === 'string'
        ? thisArg.url
        : '';
    if (!isNetworkUrl(responseUrl)) return promise;
    const feedCleaned = feedCleanedResponses.has(thisArg as object);
    return promise.then((parsed: unknown) => {
      ctx.onProfile(parsed);
      const config = ctx.getConfig();
      const outcome = pruneYouTubeDynamicObject(
        parsed,
        {
          video: config.video,
          banners: config.banners && !feedCleaned,
          allowsAds: ctx.allowsAds,
          adFreeVideos: ctx.adFreeVideos,
        },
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
  });
}

function installXhrHook(realm: Window, ctx: YouTubeHookContext): void {
  const realmGlobal = realm as unknown as typeof globalThis;
  const xhrProto = realmGlobal.XMLHttpRequest?.prototype;
  if (!xhrProto) return;

  const xhrUrls = new WeakMap<XMLHttpRequest, { url: string; kind: YouTubeRequestKind }>();
  const xhrBlocked = new WeakSet<XMLHttpRequest>();
  const isXhr = (value: unknown): value is XMLHttpRequest =>
    value instanceof realmGlobal.XMLHttpRequest || value instanceof XMLHttpRequest;

  xhrProto.open = proxyApply(xhrProto.open, (target, thisArg, args) => {
    if (!isXhr(thisArg)) {
      Reflect.apply(target, thisArg, args);
      return;
    }
    const rawUrl = String(args[1]);
    const kind = classifyRequest(rawUrl, ctx);
    xhrUrls.set(thisArg, { url: rawUrl, kind });
    if (kind === 'ad') {
      xhrBlocked.add(thisArg);
      return;
    }
    xhrBlocked.delete(thisArg);
    Reflect.apply(target, thisArg, args);
  });

  xhrProto.send = proxyApply(xhrProto.send, (target, thisArg, args) => {
    if (!isXhr(thisArg)) {
      Reflect.apply(target, thisArg, args);
      return;
    }
    if (xhrBlocked.has(thisArg)) {
      xhrBlocked.delete(thisArg);
      resolveBlockedXhr(thisArg, realmGlobal, ctx);
      return;
    }
    const entry = xhrUrls.get(thisArg);
    const config = ctx.getConfig();
    if (entry && shouldInspectKind(entry.kind, config.video, config.banners)) {
      attachXhrRewrite(thisArg, entry.url, ctx);
    }
    Reflect.apply(target, thisArg, args);
  });
}

function installRealmNetworkHooks(realm: Window, ctx: YouTubeHookContext): void {
  installFetchHook(realm, ctx);
  installResponseJsonHook(realm, ctx);
  installXhrHook(realm, ctx);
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
    if (node.contentWindow) hookSubRealm(node.contentWindow, ctx);
  } catch {
    // Cross-origin iframe; browser enforces isolation.
  }
}

// Guards against YouTube creating a hidden about:blank/same-origin iframe to grab unpatched
// fetch/XHR/JSON.parse/Response built-ins.
function installIframeBypassGuard(ctx: YouTubeHookContext): void {
  Node.prototype.appendChild = proxyApply(Node.prototype.appendChild, (target, thisArg, args) => {
    const result = Reflect.apply(target, thisArg, args);
    inspectAppendedNode(result, ctx);
    return result;
  });

  Node.prototype.insertBefore = proxyApply(Node.prototype.insertBefore, (target, thisArg, args) => {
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
