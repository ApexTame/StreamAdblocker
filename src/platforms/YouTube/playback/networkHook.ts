import {
  classifyYouTubeRequest,
  isYouTubeChatOrLogUrl,
  type YouTubeRequestKind,
} from '../../../api/YouTube/endpoints.ts';
import {
  pruneYouTubeDynamicObject,
  rewriteYouTubeJsonText,
  type RewriteOptions,
} from '../../../api/YouTube/prune.ts';
import { createJsonObjectRewriter } from '../../../api/YouTube/watchStream.ts';
import { dispatchXhrEvents, overrideXhr } from '../../../shared/xhr.ts';
import { youtubeIdFromUrl } from '../channel.ts';
import {
  installYouTubeJsonParseHook,
  installYouTubePromiseGuard,
  proxyApply,
} from './initialDataHook.ts';
import type { YouTubeHookContext, YouTubeRuntimeConfig } from './types.ts';

const STRIP_RESPONSE_HEADERS = ['content-length', 'content-encoding', 'etag', 'content-range'];
const hookedRealms = new WeakSet<Window>();

function replaceResponseBody(realm: Window, response: Response, body: BodyInit): Response {
  const realmGlobal = realm as unknown as typeof globalThis;
  const headers = new realmGlobal.Headers(response.headers);
  for (const name of STRIP_RESPONSE_HEADERS) headers.delete(name);

  const rebuilt = new realmGlobal.Response(body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
  // Native clone copies the internal response, not the metadata restored on the wrapper.
  const { url, type, redirected } = response;
  function preserveMetadata(copy: Response): Response {
    const clone = proxyApply(copy.clone, (target, thisArg, args) => {
      const result = Reflect.apply(target, thisArg, args);
      return thisArg === copy ? preserveMetadata(result) : result;
    });
    return Object.defineProperties(copy, {
      url: { value: url },
      type: { value: type },
      redirected: { value: redirected },
      clone: { value: clone },
    });
  }
  return preserveMetadata(rebuilt);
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

const REWRITTEN_KINDS = new Set<YouTubeRequestKind>(['player', 'watch', 'shorts', 'api']);

function shouldBlockAd(kind: YouTubeRequestKind, config: YouTubeRuntimeConfig): boolean {
  return kind === 'videoAd' ? config.video : kind === 'ad' && (config.video || config.banners);
}

interface XhrRequest {
  url: string;
  kind: YouTubeRequestKind;
  cleanup?: () => void;
}

const requests = new WeakMap<XMLHttpRequest, XhrRequest>();

function resetXhr(xhr: XMLHttpRequest): void {
  requests.get(xhr)?.cleanup?.();
  requests.delete(xhr);
}

function setResponse(
  xhr: XMLHttpRequest,
  request: XhrRequest,
  text: string,
  blocked = false,
): boolean {
  try {
    request.cleanup = overrideXhr(xhr, {
      response: { get: () => text },
      responseText: { get: () => text },
      ...(blocked && { readyState: { value: 4 }, status: { value: 200 } }),
    });
    return true;
  } catch {
    // Some iframe realms freeze XHR properties.
    return false;
  }
}

function rewriteOptions(ctx: YouTubeHookContext): RewriteOptions {
  return {
    ...ctx.getConfig(),
    allowsAds: ctx.allowsAds,
    adFreeVideos: ctx.adFreeVideos,
    activeVideoId: ctx.activeVideoId?.(),
    creditedAdIds: ctx.creditedAdIds,
  };
}

function cleanResponse(parsed: unknown, url: string, ctx: YouTubeHookContext): unknown {
  ctx.onProfile(parsed);
  const { source, savedSec } = pruneYouTubeDynamicObject(
    parsed,
    rewriteOptions(ctx),
    url,
    location.href,
  );
  if (source) {
    ctx.onBlocked({
      source,
      ...(savedSec ? { savedSec } : {}),
    });
  }
  return parsed;
}

function attachXhrRewrite(xhr: XMLHttpRequest, request: XhrRequest, ctx: YouTubeHookContext): void {
  const onReady = () => {
    if (xhr.readyState !== 4 || requests.get(xhr) !== request) return;
    xhr.removeEventListener('readystatechange', onReady, { capture: true });
    if (xhr.status < 200 || xhr.status >= 300 || !isNetworkUrl(xhr.responseURL)) return;
    if (xhr.responseType === 'json') {
      cleanResponse(xhr.response, xhr.responseURL, ctx);
      return;
    }
    if (xhr.responseType !== '' && xhr.responseType !== 'text') return;
    const rewritten = rewriteYouTubeJsonText(
      xhr.responseText,
      request.url,
      rewriteOptions(ctx),
      location.href,
    );
    if (!rewritten) return;
    const { text, prunedCount, savedSec } = rewritten;
    if (setResponse(xhr, request, text) && prunedCount > 0) {
      ctx.onBlocked({
        source: 'video',
        ...(savedSec ? { savedSec } : {}),
      });
    }
  };
  xhr.addEventListener('readystatechange', onReady, true);
  request.cleanup = () => xhr.removeEventListener('readystatechange', onReady, { capture: true });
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
    const kind = config.video || config.banners ? classifyYouTubeRequest(rawUrl, base) : 'none';

    if (shouldBlockAd(kind, config) && !ctx.isVideoAllowed(youtubeIdFromUrl(base))) {
      ctx.onBlocked({ source: config.video ? 'video' : 'banners' });
      return new realmGlobal.Response('', { status: 200 });
    }

    const response = await Reflect.apply(target, thisArg ?? realm, args);
    if (
      !config.video ||
      !ctx.getConfig().video ||
      !REWRITTEN_KINDS.has(kind) ||
      !response.ok ||
      !isNetworkUrl(response.url) ||
      // Leave chat polls and logging to the JSON hooks without draining a clone before fetch resolves.
      (kind === 'api' && !response.redirected && isYouTubeChatOrLogUrl(response.url))
    ) {
      return response;
    }

    let reported = false;
    const rewrite = (original: string): string | undefined => {
      const rewritten = rewriteYouTubeJsonText(original, rawUrl, rewriteOptions(ctx), base);
      if (rewritten && rewritten.prunedCount > 0) {
        if (!reported) {
          reported = true;
          ctx.onBlocked({
            source: 'video',
            ...(rewritten.savedSec ? { savedSec: rewritten.savedSec } : {}),
          });
        } else if (rewritten.savedSec) {
          ctx.onBlocked({ source: 'video', savedSec: rewritten.savedSec, timeOnly: true });
        }
      }
      return rewritten?.text;
    };

    if (kind === 'watch' && response.body) {
      return replaceResponseBody(
        realm,
        response,
        streamRewrittenBody(realm, response.body, rewrite),
      );
    }

    const text = await response
      .clone()
      .text()
      .catch(() => undefined);
    if (!text) return response;

    const rewritten = rewrite(text);
    return rewritten === undefined ? response : replaceResponseBody(realm, response, rewritten);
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
    return promise.then((parsed: unknown) => cleanResponse(parsed, responseUrl, ctx));
  });
}

function installXhrHook(realm: Window, ctx: YouTubeHookContext): void {
  const realmGlobal = realm as unknown as typeof globalThis;
  const xhrProto = realmGlobal.XMLHttpRequest?.prototype;
  if (!xhrProto) return;

  const isXhr = (value: unknown): value is XMLHttpRequest =>
    value instanceof realmGlobal.XMLHttpRequest || value instanceof XMLHttpRequest;

  xhrProto.open = proxyApply(xhrProto.open, (target, thisArg, args) => {
    if (isXhr(thisArg)) {
      resetXhr(thisArg);
      const url = String(args[1]);
      const kind = classifyYouTubeRequest(url, location.href);
      if (kind !== 'none') requests.set(thisArg, { url, kind });
    }
    // Native open resets prior requests and permits headers even for a synthetic reply.
    Reflect.apply(target, thisArg, args);
  });

  xhrProto.abort = proxyApply(xhrProto.abort, (target, thisArg, args) => {
    if (isXhr(thisArg)) resetXhr(thisArg);
    Reflect.apply(target, thisArg, args);
  });

  xhrProto.send = proxyApply(xhrProto.send, (target, thisArg, args) => {
    const request = isXhr(thisArg) && requests.get(thisArg);
    if (request) {
      const config = ctx.getConfig();
      if (request.kind === 'ad' || request.kind === 'videoAd') {
        if (request.cleanup) {
          throw new realmGlobal.DOMException('Request already sent', 'InvalidStateError');
        }
        if (
          shouldBlockAd(request.kind, config) &&
          !ctx.isVideoAllowed(youtubeIdFromUrl(location.href)) &&
          setResponse(thisArg, request, '', true)
        ) {
          ctx.onBlocked({ source: config.video ? 'video' : 'banners' });
          queueMicrotask(() =>
            dispatchXhrEvents(thisArg, () => requests.get(thisArg) === request, realmGlobal),
          );
          return;
        }
      } else if (
        !request.cleanup &&
        ((config.video && REWRITTEN_KINDS.has(request.kind)) ||
          (config.banners && thisArg.responseType === 'json'))
      ) {
        attachXhrRewrite(thisArg, request, ctx);
      }
    }
    Reflect.apply(target, thisArg, args);
  });
}

function installRealmNetworkHooks(realm: Window, ctx: YouTubeHookContext): void {
  installFetchHook(realm, ctx);
  installResponseJsonHook(realm, ctx);
  installXhrHook(realm, ctx);
}

function inspectAppendedNode(node: unknown, ctx: YouTubeHookContext): void {
  if (!(node instanceof HTMLIFrameElement)) return;
  try {
    // Reading contentWindow can initialize a sandboxed realm we cannot access. Check the
    // current document, since even an external src can start with a same-origin about:blank.
    const childWin = node.contentDocument?.defaultView;
    if (!childWin || hookedRealms.has(childWin)) return;
    hookedRealms.add(childWin);
    installYouTubePromiseGuard(childWin, ctx);
    installYouTubeJsonParseHook(childWin, ctx);
    installRealmNetworkHooks(childWin, ctx);
  } catch {
    // Ignore cross-origin or torn-down iframe realms.
  }
}

// Guards against YouTube creating a hidden about:blank/same-origin iframe to grab unpatched
// fetch/XHR/JSON.parse/Response built-ins.
function installIframeBypassGuard(ctx: YouTubeHookContext): void {
  function hook<K extends 'appendChild' | 'insertBefore'>(method: K) {
    Node.prototype[method] = proxyApply(Node.prototype[method], (target, thisArg, args) => {
      const result = Reflect.apply(target, thisArg, args);
      inspectAppendedNode(result, ctx);
      return result;
    });
  }
  hook('appendChild');
  hook('insertBefore');
}

export function installYouTubeNetworkHook(ctx: YouTubeHookContext): void {
  if (hookedRealms.has(window)) return;
  hookedRealms.add(window);
  installRealmNetworkHooks(window, ctx);
  installIframeBypassGuard(ctx);
}
