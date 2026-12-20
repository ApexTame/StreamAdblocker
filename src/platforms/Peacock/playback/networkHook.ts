import {
  classifyPeacockAdUrl,
  classifyPeacockPlayoutUrl,
  isPeacockBrowserConfigUrl,
  type PeacockAdEndpointKind,
} from '../../../api/Peacock/endpoints.ts';
import {
  rewritePeacockBrowserConfig,
  rewritePeacockPlayout,
} from '../../../api/Peacock/playout.ts';
import {
  shouldBlockPeacockKind,
  type PeacockBlockEvent,
  type PeacockRuntimeConfig,
} from './types.ts';

const EMPTY_VMAP =
  '<?xml version="1.0" encoding="UTF-8"?><vmap:VMAP xmlns:vmap="http://www.iab.net/videosuite/vmap" version="1.0"/>';
const PEACOCK_RELEVANT_URL_RE =
  /playouts\/|browser-config\.json|nbcuni\.com|ssai\.peacocktv\.com|\/dai\/|fwmrm\.net|doubleclick\.net|imasdk\.googleapis\.com/i;
const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

interface NetworkHookContext {
  getConfig: () => PeacockRuntimeConfig;
  onBlocked: (event: PeacockBlockEvent) => void;
}

function getRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function activeBlocking(config: PeacockRuntimeConfig): boolean {
  return config.vod || config.live;
}

function adResponseSpec(kind: PeacockAdEndpointKind): {
  status: number;
  statusText: string;
  body: string;
  contentType: string;
} {
  if (kind === 'freewheel') {
    return { status: 200, statusText: 'OK', body: EMPTY_VMAP, contentType: 'application/xml' };
  }
  // VAM 204 triggers CVSDK's clean COPPA/no-ad failover; MediaTailor 204 falls back to clean origin CDN.
  return { status: 204, statusText: 'No Content', body: '', contentType: 'text/plain' };
}

function decodeXhrText(raw: unknown, responseType: XMLHttpRequestResponseType): string | undefined {
  if (typeof raw === 'string') return raw;
  if (responseType === 'arraybuffer' && raw instanceof ArrayBuffer) {
    return textDecoder.decode(raw);
  }
  if (responseType === 'json' && raw !== null && typeof raw === 'object') {
    try {
      return JSON.stringify(raw);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function encodeXhrValue(text: string, responseType: XMLHttpRequestResponseType): unknown {
  if (responseType === 'arraybuffer') {
    return textEncoder.encode(text).buffer;
  }
  if (responseType === 'json') {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  return text;
}

function installSyntheticXhr(
  xhr: XMLHttpRequest,
  url: string,
  spec: { status: number; statusText: string; body: string; contentType: string },
): void {
  const makeResponse = () => {
    if (xhr.responseType === 'arraybuffer') {
      return textEncoder.encode(spec.body).buffer;
    }
    if (xhr.responseType === 'json') {
      return null;
    }
    return spec.body;
  };

  Object.defineProperties(xhr, {
    readyState: { configurable: true, get: () => XMLHttpRequest.DONE },
    status: { configurable: true, get: () => spec.status },
    statusText: { configurable: true, get: () => spec.statusText },
    responseURL: { configurable: true, get: () => url },
    response: { configurable: true, get: makeResponse },
    responseText: { configurable: true, get: () => spec.body },
  });

  xhr.getAllResponseHeaders = () => `content-type: ${spec.contentType}\r\n`;
  xhr.getResponseHeader = (name: string) =>
    name.toLowerCase() === 'content-type' ? spec.contentType : null;

  queueMicrotask(() => {
    xhr.dispatchEvent(new Event('readystatechange'));
    xhr.dispatchEvent(new ProgressEvent('load'));
    xhr.dispatchEvent(new ProgressEvent('loadend'));
  });
}

export function installPeacockNetworkHook(ctx: NetworkHookContext): void {
  const nativeFetch = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = getRequestUrl(input);
    if (!PEACOCK_RELEVANT_URL_RE.test(url)) return nativeFetch(input, init);
    const config = ctx.getConfig();

    const adKind = classifyPeacockAdUrl(url);
    if (adKind && activeBlocking(config)) {
      const spec = adResponseSpec(adKind);
      ctx.onBlocked({ source: config.vod ? 'vod' : 'live', quality: 'HD' });
      return new Response(spec.status === 204 ? null : spec.body, {
        status: spec.status,
        statusText: spec.statusText,
        headers: { 'content-type': spec.contentType },
      });
    }

    const playoutKind = classifyPeacockPlayoutUrl(url);
    const isBrowserConfig = isPeacockBrowserConfigUrl(url);

    const response = await nativeFetch(input, init);
    if (!response.ok) return response;

    if (playoutKind && shouldBlockPeacockKind(config, playoutKind)) {
      const text = await response.clone().text();
      const rewritten = rewritePeacockPlayout(text, { blockAds: true });
      if (rewritten.blocked) {
        ctx.onBlocked({ source: playoutKind, quality: 'HD' });
        const headers = new Headers(response.headers);
        headers.delete('content-length');
        return new Response(rewritten.text, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
      return response;
    }

    if (isBrowserConfig && config.vod && config.live) {
      const text = await response.clone().text();
      const rewritten = rewritePeacockBrowserConfig(text);
      if (rewritten.modified) {
        const headers = new Headers(response.headers);
        headers.delete('content-length');
        return new Response(rewritten.text, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
    }

    return response;
  };

  // Peacock's CoreVideoSdk sends OVP playouts, browser-config, VAM, and MediaTailor over XHR
  // with responseType = "arraybuffer".
  const nativeOpen = XMLHttpRequest.prototype.open;
  const nativeSend = XMLHttpRequest.prototype.send;
  const responseDesc = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'response');
  const responseTextDesc = Object.getOwnPropertyDescriptor(
    XMLHttpRequest.prototype,
    'responseText',
  );
  const xhrUrls = new WeakMap<XMLHttpRequest, string>();

  XMLHttpRequest.prototype.open = function (
    method: string,
    url: string | URL,
    async?: boolean,
    username?: string | null,
    password?: string | null,
  ) {
    xhrUrls.set(this, typeof url === 'string' ? url : url.href);
    return nativeOpen.call(this, method, url, async ?? true, username, password);
  };

  XMLHttpRequest.prototype.send = function (body?: Document | XMLHttpRequestBodyInit | null) {
    const url = xhrUrls.get(this) ?? '';
    if (!PEACOCK_RELEVANT_URL_RE.test(url)) return nativeSend.call(this, body);
    const config = ctx.getConfig();

    const adKind = classifyPeacockAdUrl(url);
    if (adKind && activeBlocking(config)) {
      const spec = adResponseSpec(adKind);
      ctx.onBlocked({ source: config.vod ? 'vod' : 'live', quality: 'HD' });
      installSyntheticXhr(this, url, spec);
      return;
    }

    const playoutKind = classifyPeacockPlayoutUrl(url);
    const shouldRewritePlayout = Boolean(
      playoutKind && shouldBlockPeacockKind(config, playoutKind),
    );
    const shouldRewriteConfig = isPeacockBrowserConfigUrl(url) && config.vod && config.live;

    if (
      (shouldRewritePlayout || shouldRewriteConfig) &&
      responseDesc?.get &&
      responseTextDesc?.get
    ) {
      const rawResponseGet = responseDesc.get;
      const rawTextGet = responseTextDesc.get;
      let cachedText: string | undefined;
      let processed = false;

      const resolveRewritten = (xhr: XMLHttpRequest): string | undefined => {
        if (processed) return cachedText;
        if (xhr.readyState !== XMLHttpRequest.DONE || xhr.status < 200 || xhr.status >= 300) {
          return undefined;
        }
        processed = true;
        const raw =
          xhr.responseType === '' || xhr.responseType === 'text'
            ? rawTextGet.call(xhr)
            : rawResponseGet.call(xhr);
        const text = decodeXhrText(raw, xhr.responseType);
        if (!text) return undefined;

        if (shouldRewritePlayout && playoutKind) {
          const rewritten = rewritePeacockPlayout(text, { blockAds: true });
          if (rewritten.blocked) {
            ctx.onBlocked({ source: playoutKind, quality: 'HD' });
            cachedText = rewritten.text;
          }
        } else if (shouldRewriteConfig) {
          const rewritten = rewritePeacockBrowserConfig(text);
          if (rewritten.modified) {
            cachedText = rewritten.text;
          }
        }
        return cachedText;
      };

      Object.defineProperty(this, 'response', {
        configurable: true,
        get() {
          const rewritten = resolveRewritten(this);
          if (rewritten !== undefined) {
            return encodeXhrValue(rewritten, this.responseType);
          }
          return rawResponseGet.call(this);
        },
      });

      Object.defineProperty(this, 'responseText', {
        configurable: true,
        get() {
          const rewritten = resolveRewritten(this);
          if (rewritten !== undefined) return rewritten;
          return rawTextGet.call(this);
        },
      });
    }

    return nativeSend.call(this, body);
  };
}
