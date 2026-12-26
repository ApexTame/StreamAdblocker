import { dispatchXhrEvents, overrideXhr } from '../../../shared/xhr.ts';

interface CsaiXhrOptions {
  shouldBlock: (url: string) => boolean;
  onBlocked: () => void;
}

export interface NativeXhrMethods {
  nativeOpen: typeof XMLHttpRequest.prototype.open;
  nativeSend: typeof XMLHttpRequest.prototype.send;
}

export function installCsaiXhrBlocker({
  shouldBlock,
  onBlocked,
}: CsaiXhrOptions): NativeXhrMethods {
  const { open: nativeOpen, send: nativeSend, abort } = XMLHttpRequest.prototype;
  const requests = new WeakMap<XMLHttpRequest, { url: string; restore?: () => void }>();

  XMLHttpRequest.prototype.abort = function () {
    requests.get(this)?.restore?.();
    requests.delete(this);
    abort.call(this);
  };

  XMLHttpRequest.prototype.open = function (
    method: string,
    url: string | URL,
    async?: boolean,
    username?: string | null,
    password?: string | null,
  ) {
    requests.get(this)?.restore?.();
    requests.set(this, { url: String(url) });

    return nativeOpen.call(this, method, url, async ?? true, username ?? null, password ?? null);
  };

  XMLHttpRequest.prototype.send = function (body?: Document | XMLHttpRequestBodyInit | null) {
    const request = requests.get(this);
    if (request?.restore) throw new DOMException('Request already sent', 'InvalidStateError');
    if (!request || !shouldBlock(request.url)) return nativeSend.call(this, body);
    request.restore = overrideXhr(this, {
      readyState: { value: 4 },
      status: { value: 200 },
      statusText: { value: 'OK' },
      response: { value: '' },
      responseText: { value: '' },
    });
    onBlocked();
    queueMicrotask(() => dispatchXhrEvents(this, () => requests.get(this) === request));
  };

  return { nativeOpen, nativeSend };
}
