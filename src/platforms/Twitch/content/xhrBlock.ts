import { adHost, type AdHost } from '../../../api/Twitch/gql.ts';
import { dispatchXhrEvents, overrideXhr } from '../../../shared/xhr.ts';

interface CsaiXhrOptions {
  shouldBlock: (host: AdHost) => boolean;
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
  const requests = new WeakMap<XMLHttpRequest, { host: AdHost; restore?: () => void }>();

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
    const previous = requests.get(this);
    previous?.restore?.();
    const host = adHost(String(url));
    if (host) requests.set(this, { host });
    else if (previous) requests.delete(this);

    return nativeOpen.call(this, method, url, async ?? true, username ?? null, password ?? null);
  };

  XMLHttpRequest.prototype.send = function (body?: Document | XMLHttpRequestBodyInit | null) {
    const request = requests.get(this);
    if (request?.restore) throw new DOMException('Request already sent', 'InvalidStateError');
    if (!request || !shouldBlock(request.host)) return nativeSend.call(this, body);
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
