import {
  classifyPeacockAdUrl,
  classifyPeacockPlayoutUrl,
  isPeacockBrowserConfigUrl,
  type PeacockAdEndpointKind,
  type PeacockPlayoutKind,
} from '../../../api/Peacock/endpoints.ts';
import {
  rewritePeacockBrowserConfig,
  rewritePeacockPlayout,
} from '../../../api/Peacock/playout.ts';
import { dispatchXhrEvents, overrideXhr } from '../../../shared/xhr.ts';
import type { PeacockHookContext } from './types.ts';

const EMPTY_VMAP =
  '<?xml version="1.0" encoding="UTF-8"?><vmap:VMAP xmlns:vmap="http://www.iab.net/videosuite/vmap" version="1.0"/>';
const PEACOCK_RELEVANT_URL_RE =
  /playouts\/|browser-config\.json|nbcuni\.com|ssai\.peacocktv\.com|\/dai\/|fwmrm\.net|doubleclick\.net|imasdk\.googleapis\.com/i;
// Skip long queries only for plain origin media. Dot segments and escapes can resolve to /dai/.
const ORIGIN_MEDIA_RE =
  /^https:\/\/[\w-]+\.cdn\.peacocktv\.com\/pub\/[\w/-]+\.(?:m4s|mp4|mpd)(?:[?#]|$)/;
const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

function mayIntercept(url: string): boolean {
  return !ORIGIN_MEDIA_RE.test(url) && PEACOCK_RELEVANT_URL_RE.test(url);
}

function getRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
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

function decodePayload(raw: unknown, responseType?: XMLHttpRequestResponseType): unknown {
  if (responseType === 'json') return raw;
  if (responseType === 'arraybuffer' && raw instanceof ArrayBuffer) {
    raw = textDecoder.decode(raw);
  }
  if (typeof raw !== 'string' || !raw) return;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function encodeXhrValue(
  body: string | Record<string, unknown>,
  responseType: XMLHttpRequestResponseType,
): unknown {
  // Synthetic ad responses are either empty or XML.
  if (responseType === 'json') return typeof body === 'string' ? null : body;
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return responseType === 'arraybuffer' ? textEncoder.encode(text).buffer : text;
}

type Rewrite = (
  raw: unknown,
  responseType?: XMLHttpRequestResponseType,
) => Record<string, unknown> | undefined;

interface AdResponse {
  spec: ReturnType<typeof adResponseSpec>;
  source: PeacockPlayoutKind | undefined;
}

// OVP and SDK prefetch may concern a different title. Only trust active playback.
function activeKind(ctx: PeacockHookContext): PeacockPlayoutKind | undefined {
  const session = ctx.session?.href === globalThis.location?.href ? ctx.session?.kind : undefined;
  const route = /^\/watch\/playback\/([^/]+)/i
    .exec(globalThis.location?.pathname)?.[1]
    ?.toLowerCase();
  const kind = route === 'event' ? 'live' : route;
  if (kind !== 'vod' && kind !== 'live') return session;
  return session && session !== kind ? undefined : kind;
}

function intercept(ctx: PeacockHookContext, url: string): Rewrite | AdResponse | undefined {
  const config = ctx.getConfig();
  if (!config.vod && !config.live) return;
  const pathname = globalThis.location?.pathname;
  const ad = classifyPeacockAdUrl(url);
  if (ad) {
    const source = activeKind(ctx);
    if (source ? config[source] : config.vod && config.live) {
      return { spec: adResponseSpec(ad), source };
    }
    return;
  }

  const kind = classifyPeacockPlayoutUrl(url);
  if (kind && config[kind]) {
    return (raw, responseType) => {
      if (globalThis.location?.pathname !== pathname || !ctx.getConfig()[kind]) return;
      const result = rewritePeacockPlayout(decodePayload(raw, responseType));
      if (!result) return;
      ctx.onBlocked({ source: kind });
      return result;
    };
  }
  if (config.vod && config.live && isPeacockBrowserConfigUrl(url)) {
    return (raw, responseType) => {
      const current = ctx.getConfig();
      if (!current.vod || !current.live) return;
      return rewritePeacockBrowserConfig(decodePayload(raw, responseType));
    };
  }
}

function replaceBody(response: Response, text: string): Response {
  const headers = new Headers(response.headers);
  for (const name of [
    'content-length',
    'content-encoding',
    'content-range',
    'etag',
    'last-modified',
    'content-md5',
    'digest',
    'content-digest',
    'repr-digest',
  ]) {
    headers.delete(name);
  }
  const rebuilt = new Response(text, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  const { url, type, redirected } = response;
  function preserveMetadata(target: Response): Response {
    return Object.defineProperties(target, {
      url: { value: url },
      type: { value: type },
      redirected: { value: redirected },
      clone: { value: () => preserveMetadata(Response.prototype.clone.call(target)) },
    });
  }
  return preserveMetadata(rebuilt);
}

interface XhrRequest {
  url: string;
  sync: boolean;
  restore?: () => void;
}

function rewriteXhr(xhr: XMLHttpRequest, request: XhrRequest, rewrite: Rewrite): void {
  const rawResponse = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'response')?.get;
  const rawText = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseText')?.get;
  if (!rawResponse || !rawText) return;
  let processed = false;
  let value: unknown;
  const read = (): unknown => {
    if (
      !processed &&
      xhr.readyState === XMLHttpRequest.DONE &&
      xhr.status >= 200 &&
      xhr.status < 300
    ) {
      processed = true;
      const { responseType } = xhr;
      const updated = rewrite(rawResponse.call(xhr), responseType);
      if (updated) value = encodeXhrValue(updated, responseType);
    }
    return value;
  };

  request.restore = overrideXhr(xhr, {
    response: { get: () => read() ?? rawResponse.call(xhr) },
    responseText: {
      get() {
        if (xhr.responseType && xhr.responseType !== 'text') return rawText.call(xhr);
        return read() ?? rawText.call(xhr);
      },
    },
  });
}

export function installPeacockNetworkHook(ctx: PeacockHookContext): void {
  const nativeFetch = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = getRequestUrl(input);
    const plan = mayIntercept(url) ? intercept(ctx, url) : undefined;
    if (!plan) return nativeFetch(input, init);
    if (typeof plan !== 'function') {
      const { spec, source } = plan;
      if (source) ctx.onBlocked({ source });
      return new Response(spec.status === 204 ? null : spec.body, {
        status: spec.status,
        statusText: spec.statusText,
        headers: { 'content-type': spec.contentType },
      });
    }

    const response = await nativeFetch(input, init);
    if (!response.ok) return response;
    const updated = plan(await response.clone().text());
    return updated ? replaceBody(response, JSON.stringify(updated)) : response;
  };

  const { open, send, abort } = XMLHttpRequest.prototype;
  const requests = new WeakMap<XMLHttpRequest, XhrRequest>();

  function reset(xhr: XMLHttpRequest): void {
    requests.get(xhr)?.restore?.();
    requests.delete(xhr);
  }

  XMLHttpRequest.prototype.abort = function () {
    reset(this);
    return abort.call(this);
  };

  XMLHttpRequest.prototype.open = function (
    method: string,
    url: string | URL,
    async?: boolean,
    username?: string | null,
    password?: string | null,
  ) {
    reset(this);
    const raw = typeof url === 'string' ? url : url.href;
    if (mayIntercept(raw)) requests.set(this, { url: raw, sync: async === false });
    return open.call(this, method, url, async ?? true, username, password);
  };

  XMLHttpRequest.prototype.send = function (body?: Document | XMLHttpRequestBodyInit | null) {
    const request = requests.get(this);
    if (!request) return send.call(this, body);
    if (request.restore) throw new DOMException('Request already sent', 'InvalidStateError');
    const plan = intercept(ctx, request.url);
    if (!plan) return send.call(this, body);
    if (typeof plan === 'function') {
      rewriteXhr(this, request, plan);
      return send.call(this, body);
    }

    const { spec, source } = plan;
    const response = encodeXhrValue(spec.body, this.responseType);
    request.restore = overrideXhr(this, {
      readyState: { value: XMLHttpRequest.DONE },
      status: { value: spec.status },
      statusText: { value: spec.statusText },
      responseURL: { value: request.url },
      response: { value: response },
      ...((!this.responseType || this.responseType === 'text') && {
        responseText: { value: spec.body },
      }),
      getAllResponseHeaders: {
        value: () => `content-type: ${spec.contentType}\r\n`,
      },
      getResponseHeader: {
        value: (name: string) => (name.toLowerCase() === 'content-type' ? spec.contentType : null),
      },
    });

    const href = globalThis.location?.href;
    const complete = () => {
      if (requests.get(this) !== request) return;
      if (source && href === globalThis.location?.href && ctx.getConfig()[source]) {
        ctx.onBlocked({ source });
      }
      dispatchXhrEvents(this, () => requests.get(this) === request);
    };
    if (request.sync) complete();
    else queueMicrotask(complete);
  };
}
