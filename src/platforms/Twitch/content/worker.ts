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
  let ready!: () => void;
  const initialized = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const startupTimer = setTimeout(ready, 250);
  let revision = -1;
  let bypass = true;
  let vod = false;
  let hasSession = false;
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
    if (!isRecord(data) || data.revision !== revision) return;
    const { channel, allowed } = data;
    if (!isChannelName(channel) || typeof allowed !== 'boolean') return;
    filtered.reset(channel);
    setBounded(policies, channel, allowed, 128);
  }

  globalThis.addEventListener(
    'message',
    (event) => {
      const { data, ports } = event as MessageEvent<unknown>;
      if (!isRecord(data) || !isRecord(data.twitchAdblockerState)) return;
      event.stopImmediatePropagation();
      const state = data.twitchAdblockerState;
      if (
        typeof state.bypass !== 'boolean' ||
        typeof state.vod !== 'boolean' ||
        typeof state.hasSession !== 'boolean' ||
        typeof state.revision !== 'number' ||
        !Number.isSafeInteger(state.revision) ||
        state.revision < revision
      )
        return;
      if (!bridge) {
        bridge = ports[0];
        if (!bridge) return;
        bridge.onmessage = updatePolicy;
      }
      clearTimeout(startupTimer);
      ready();
      if (revision !== state.revision || bypass !== state.bypass) {
        filtered.reset();
        policies = new Map();
      }
      revision = state.revision;
      bypass = state.bypass;
      vod = state.vod;
      hasSession = state.hasSession;
    },
    true,
  );
  globalThis.fetch = (input, init) =>
    bridge ? filtered(input, init) : initialized.then(() => filtered(input, init));
}
