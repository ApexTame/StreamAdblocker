import type { GqlHeaders } from '../../../api/Twitch/gql.ts';
import { filterPlaylists, type TrackMeta } from '../playback/playback.ts';
import { WORKER_SENTINEL } from './compat.ts';

const workerScope = globalThis as unknown as Record<symbol, boolean | undefined>;
const workerGuard = Symbol.for(WORKER_SENTINEL);

if (!workerScope[workerGuard]) {
  workerScope[workerGuard] = true;

  const send = globalThis.postMessage as (message: unknown, transfer?: Transferable[]) => void;

  const askPage = <T>(payload: Record<string, unknown>, timeout = 2500): Promise<T | undefined> =>
    new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel();
      const finish = (value?: T) => {
        clearTimeout(timer);
        port1.close();
        resolve(value);
      };
      const timer = setTimeout(() => finish(undefined), timeout);
      port1.onmessage = (event) => finish(event.data as T | undefined);
      try {
        send(payload, [port2]);
      } catch {
        finish(undefined);
      }
    });

  let whitelist = new Set<string>();
  let paused = false;
  let gqlHeaders: GqlHeaders = {};

  globalThis.addEventListener(
    'message',
    (event) => {
      const state = (event as MessageEvent).data?.twitchAdblockerState;
      if (!state || typeof state !== 'object') return;
      event.stopImmediatePropagation();
      if (typeof state.paused === 'boolean') paused = state.paused;
      if (Array.isArray(state.whitelist)) {
        whitelist = new Set(
          state.whitelist.filter((item: unknown): item is string => typeof item === 'string'),
        );
      }
      if (state.gqlHeaders && typeof state.gqlHeaders === 'object') {
        gqlHeaders = { ...gqlHeaders, ...(state.gqlHeaders as GqlHeaders) };
      }
    },
    true,
  );

  const nativeFetch = globalThis.fetch.bind(globalThis);

  globalThis.fetch = filterPlaylists(nativeFetch, {
    isWhitelisted: (channel) => paused || whitelist.has(channel),
    isPaused: () => paused,
    getGqlHeaders: () => gqlHeaders,
    gqlTransport: async (body, headers, signal) => {
      if (signal?.aborted) return undefined;
      return askPage<{ status: number; body: string }>(
        { twitchAdblockerGql: { body, headers } },
        2800,
      );
    },
    lookup: (key) => askPage<TrackMeta>({ twitchAdblockerPlaylist: key }, 250),
    onActivity: (activity) => send({ twitchAdblockerActivity: activity }),
    onAdBlocked: (kind) => send({ twitchAdblockerAdBlocked: { kind } }),
  });
}
