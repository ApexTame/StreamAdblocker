import { setBounded } from '../../../shared/bounded.ts';
import { isRecord } from '../../../shared/record.ts';
import { isChannelName } from '../channel.ts';
import { filterPlaylists, type TrackMeta } from '../playback/playback.ts';
import { WORKER_SENTINEL } from './compat.ts';

const workerScope = globalThis as unknown as Record<symbol, boolean | undefined>;
const workerGuard = Symbol.for(WORKER_SENTINEL);

function isTrack(value: unknown): value is TrackMeta {
  if (!isRecord(value) || !isRecord(value.target)) return false;
  const { channel, masterUrl, target } = value;
  return (
    isChannelName(channel) &&
    typeof masterUrl === 'string' &&
    typeof target.url === 'string' &&
    typeof target.codec === 'string' &&
    typeof target.group === 'string' &&
    Number.isFinite(target.height) &&
    Number.isFinite(target.fps)
  );
}

if (!workerScope[workerGuard]) {
  workerScope[workerGuard] = true;

  let bridge: MessagePort | undefined;
  // A classic worker can issue its first fetch before processing its first message.
  let connect!: () => void;
  const connected = new Promise<void>((resolve) => {
    connect = resolve;
  });
  let startupTimer = setTimeout(connect, 250);
  let ready!: () => void;
  const seeded = new Promise<void>((resolve) => {
    ready = resolve;
  });
  let revision = -1;
  let bypass = true;
  let vod = false;
  let hasSession = false;
  let currentChannel: string | undefined;
  let policies = new Map<string, boolean>();

  function askPage(
    payload: object,
    timeout: number,
    signal?: AbortSignal | null,
  ): Promise<unknown> {
    const page = bridge;
    if (!page || signal?.aborted) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel();
      const finish = (value?: unknown) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        port1.close();
        resolve(value);
      };
      const cancel = () => {
        port1.postMessage('cancel');
        finish();
      };
      const timer = setTimeout(cancel, timeout);
      signal?.addEventListener('abort', cancel, { once: true });
      port1.onmessage = (event) => finish(event.data);
      try {
        page.postMessage({ ...payload, revision }, [port2]);
      } catch {
        port2.close();
        finish();
      }
    });
  }

  const filtered = filterPlaylists(globalThis.fetch.bind(globalThis), {
    isPaused: () => bypass,
    prepareChannel: async (channel) => {
      if (bypass || policies.has(channel)) return;
      const cache = policies;
      const allowed = await askPage({ channel }, 250);
      if (typeof allowed === 'boolean' && !cache.has(channel))
        setBounded(cache, channel, allowed, 128);
    },
    isWhitelisted: (channel) => policies.get(channel) !== false,
    isCurrentChannel: (channel) => channel === currentChannel,
    getPathname: () => (vod ? '/videos/0' : ''),
    hasSession: () => hasSession,
    gqlTransport: (body, anonymous, signal) => askPage({ body, anonymous }, 2800, signal),
    lookup: async (key) => {
      const result = await askPage({ key }, 250);
      return isTrack(result) ? result : undefined;
    },
    onActivity: (activity) => bridge?.postMessage({ activity, revision }),
    onAdBlocked: (kind) => bridge?.postMessage({ kind, revision }),
  });

  function updatePolicy({ data }: MessageEvent<unknown>) {
    if (!isRecord(data)) return;
    const { channel, allowed } = data;
    if (typeof allowed === 'boolean') {
      if (data.revision !== revision || !isChannelName(channel)) return;
      filtered.reset(channel);
      setBounded(policies, channel, allowed, 128);
      return;
    }
    if (
      typeof data.bypass !== 'boolean' ||
      typeof data.vod !== 'boolean' ||
      typeof data.hasSession !== 'boolean' ||
      typeof data.revision !== 'number' ||
      !Number.isSafeInteger(data.revision) ||
      data.revision < revision ||
      (channel !== undefined && !isChannelName(channel))
    )
      return;
    if (revision !== data.revision || bypass !== data.bypass) {
      filtered.reset();
      policies = new Map();
    }
    revision = data.revision;
    bypass = data.bypass;
    vod = data.vod;
    hasSession = data.hasSession;
    currentChannel = channel;
    // The player can request its first playlist while the page is too busy to answer a policy query.
    if (channel) setBounded(policies, channel, bypass, 128);
    clearTimeout(startupTimer);
    ready();
  }

  globalThis.addEventListener(
    'message',
    (event) => {
      const { data, ports } = event as MessageEvent<unknown>;
      if (!isRecord(data) || data.twitchAdblockerInit !== true) return;
      event.stopImmediatePropagation();
      if (bridge || !ports[0]) return;
      bridge = ports[0];
      bridge.onmessage = updatePolicy;
      // A slow importScripts can exhaust the connection timeout before the port's first message.
      clearTimeout(startupTimer);
      startupTimer = setTimeout(ready, 250);
      connect();
    },
    true,
  );
  globalThis.fetch = (input, init) => {
    if (revision >= 0) return filtered(input, init);
    return connected.then(() => (bridge ? seeded : undefined)).then(() => filtered(input, init));
  };
}
