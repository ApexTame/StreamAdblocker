import { setBounded } from '../../../shared/bounded.ts';
import type { Activity } from '../../../shared/types.ts';
import { createAdCreditLedger, type AdCreditLedger } from './adBreak.ts';
import { createBackupPool, type BackupCandidate, type BackupPool } from './backups.ts';
import { blankSegmentResponse, createBlankRegistry } from './blank.ts';
import {
  adHost,
  isCsaiOrVodAd,
  type GqlHeaders,
  type GqlTransport,
} from '../../../api/Twitch/gql.ts';
import {
  isPlaylistHost,
  playlistKey,
  streamFromUrl,
  variants,
  type Variant,
} from './hls/manifest.ts';
import { recovery } from './recovery.ts';

function replaceBody(response: Response, text: string) {
  const headers = new Headers(response.headers);
  for (const header of ['content-length', 'content-encoding', 'etag', 'content-range'])
    headers.delete(header);
  const result = new Response(text, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
  for (const name of ['url', 'type', 'redirected'] as const) {
    Object.defineProperty(result, name, { value: response[name] });
  }
  return result;
}

export interface TrackMeta {
  channel: string;
  target: Variant;
  masterUrl: string;
}

export type Catalog = Map<string, TrackMeta>;

interface ChannelSession {
  controller: AbortController;
  pool?: BackupPool;
  filters: WeakMap<TrackMeta, ReturnType<typeof recovery>>;
  ledger: AdCreditLedger;
}

export interface PlaybackOptions {
  catalog?: Catalog;
  isWhitelisted?: (channel: string) => boolean;
  prepareChannel?: (channel: string) => Promise<void>;
  isPaused?: () => boolean;
  getChannel?: () => string | undefined;
  /** Whether the page is about this channel, instead of only previewing it. */
  isCurrentChannel?: (channel: string) => boolean;
  getGqlHeaders?: () => GqlHeaders;
  hasSession?: () => boolean;
  gqlTransport?: GqlTransport;
  lookup?: (key: string) => Promise<TrackMeta | undefined>;
  getPathname?: () => string;
  onActivity?: (event: Activity) => void;
  onAdBlocked?: (kind: 'csai') => void;
  candidates?: readonly BackupCandidate[];
}

export function filterPlaylists(
  request: typeof fetch,
  {
    catalog: tracks = new Map(),
    isWhitelisted = () => false,
    prepareChannel,
    isPaused = () => false,
    getChannel,
    isCurrentChannel = () => true,
    getGqlHeaders = () => ({}),
    hasSession,
    gqlTransport,
    lookup,
    getPathname = () => '',
    onActivity,
    onAdBlocked,
    candidates,
  }: PlaybackOptions = {},
): typeof fetch & { reset: (channel?: string) => void } {
  const sessions = new Map<string, ChannelSession>();
  const blanks = createBlankRegistry();
  let revision = 0;
  let lastChannel: string | undefined;
  let nextPoll = 0;

  function reset(channel?: string) {
    blanks.clear(channel);
    if (channel) {
      sessions.get(channel)?.controller.abort();
      sessions.delete(channel);
      return;
    }
    revision++;
    lastChannel = undefined;
    for (const session of sessions.values()) session.controller.abort();
    sessions.clear();
  }

  function getSession(channel: string): ChannelSession {
    const session = sessions.get(channel) ?? {
      controller: new AbortController(),
      filters: new WeakMap(),
      ledger: createAdCreditLedger(),
    };
    sessions.delete(channel);
    sessions.set(channel, session);
    if (sessions.size > 24) reset(sessions.keys().next().value!);
    return session;
  }

  const bypassed = (channel?: string) => isPaused() || Boolean(channel && isWhitelisted(channel));

  function getPool(channel: string, masterUrl?: string): BackupPool {
    const session = getSession(channel);
    if (!session.pool) {
      session.pool = createBackupPool({
        request,
        channel,
        masterUrl,
        getHeaders: getGqlHeaders,
        hasSession,
        prewarmSignal: session.controller.signal,
        gqlTransport,
        candidates,
      });
    } else if (masterUrl) {
      session.pool.setMasterUrl(masterUrl);
    }
    return session.pool;
  }

  function remember(key: string, track: TrackMeta) {
    setBounded(tracks, key, track, 160);
  }

  async function playlistBody(response: Response) {
    if (response.status !== 200) return;
    const text = await response
      .clone()
      .text()
      .catch(() => undefined);
    if (text?.startsWith('#EXTM3U')) return text;
  }

  async function handlePlaylistFetch(
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    raw: string,
    url: URL,
  ): Promise<Response> {
    const stream = streamFromUrl(url);
    if (stream) {
      const generation = getSession(stream.id).controller.signal;
      if (prepareChannel) await prepareChannel(stream.id);
      if (!generation.aborted) lastChannel = stream.id;
      const whitelisted = generation.aborted || bypassed(stream.id);

      // Strip parent_domains when using embed page tokens so Usher accepts the master request.
      let nextInput = input;
      if (!whitelisted && url.searchParams.has('parent_domains')) {
        const cleaned = new URL(raw);
        cleaned.searchParams.delete('parent_domains');
        nextInput = input instanceof Request ? new Request(cleaned.href, input) : cleaned.href;
      }

      const response = await request(nextInput, init);
      const body = await playlistBody(response);
      if (!body) return response;
      const canPrepare = !generation.aborted && !whitelisted && !bypassed(stream.id);

      if (stream.pbp) {
        if (canPrepare) getPool(stream.id).registerPbpMaster(body, response.url || raw);
        return response;
      }

      const masterUrl = response.url || raw;
      for (const variant of variants(body, masterUrl)) {
        const media = new URL(variant.url);
        if (!isPlaylistHost(media.hostname) || media.hostname === url.hostname) continue;
        const key = playlistKey(media);
        if (!generation.aborted || !tracks.has(key))
          remember(key, { channel: stream.id, target: variant, masterUrl });
      }
      // A preview still finds backups on demand if an ad plays.
      if (canPrepare && isCurrentChannel(stream.id)) getPool(stream.id, masterUrl).prewarm();
      return response;
    }

    if (url.hostname === 'usher.ttvnw.net') return request(input, init);
    const poll = ++nextPoll;
    const key = playlistKey(url);
    let track = tracks.get(key);
    if (!track && lookup) {
      const beforeLookup = revision;
      const meta = await lookup(key).catch(() => undefined);
      if (meta && beforeLookup === revision) {
        track = tracks.get(key) ?? meta;
      }
    }
    if (!track) return request(input, init);
    remember(key, track);
    const { channel, target, masterUrl } = track;
    const { filters, controller, ledger } = getSession(channel);
    const generation = controller.signal;
    if (prepareChannel) await prepareChannel(channel);
    if (generation.aborted) return request(input, init);
    lastChannel = channel;
    if (bypassed(channel)) return request(input, init);

    const response = await request(input, init);
    const body = await playlistBody(response);
    const current = () => !generation.aborted && tracks.get(key) === track && !bypassed(channel);
    if (!body || !current()) return response;

    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    try {
      let filter = filters.get(track);
      if (!filter) {
        filter = recovery({
          request,
          channel,
          target,
          pool: getPool(channel, masterUrl),
          ledger,
          onBlankUri: (uri, format) => {
            if (current()) blanks.add(uri, channel, format);
          },
          onActivity: (activity) => {
            if (current()) onActivity?.(activity);
          },
        });
        filters.set(track, filter);
      }
      const text = await filter(
        poll,
        body,
        response.url || raw,
        signal ? AbortSignal.any([signal, generation]) : generation,
      );
      signal?.throwIfAborted();
      return text === body || !current() ? response : replaceBody(response, text);
    } catch {
      signal?.throwIfAborted();
      return response;
    }
  }

  // Keep non-playlist media segments and IVS bandwidth probes on a direct synchronous passthrough.
  const filteredFetch: typeof fetch = (input, init) => {
    const raw = input instanceof Request ? input.url : String(input);

    const blank = blanks.get(raw);
    if (blank || isCsaiOrVodAd(adHost(raw), getPathname)) {
      if (bypassed(blank?.channel ?? (getChannel ? getChannel() : lastChannel))) {
        if (blank) blanks.clear(blank.channel);
        return request(input, init);
      }
      if (blank) return Promise.resolve(blankSegmentResponse(blank.format));
      onAdBlocked?.('csai');
      return Promise.resolve(new Response('', { status: 200 }));
    }

    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    if (!/\.m3u8(?:[?#]|$)/i.test(raw) || !URL.canParse(raw) || method !== 'GET') {
      return request(input, init);
    }

    const url = new URL(raw);
    if (
      url.protocol !== 'https:' ||
      url.port ||
      url.username ||
      url.password ||
      !isPlaylistHost(url.hostname)
    ) {
      return request(input, init);
    }

    return handlePlaylistFetch(input, init, raw, url);
  };
  return Object.assign(filteredFetch, { reset });
}
