import type { Activity } from '../../../shared/types.ts';
import { createBackupPool, type BackupCandidate, type BackupPool } from './backups.ts';
import { blankSegmentResponse, createBlankRegistry } from './blank.ts';
import { isCsaiOrVodAdUrl, type GqlHeaders, type GqlTransport } from '../../../api/Twitch/gql.ts';
import { isPlaylistHost, playlistKey, streamFromUrl, variants, type Variant } from './hls.ts';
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

type TrackEntry = {
  channel: string;
  target: Variant;
  masterUrl: string;
  filter: ReturnType<typeof recovery>;
};

export type Catalog = Map<string, TrackEntry>;

export interface TrackMeta {
  channel: string;
  target: Variant;
  masterUrl: string;
}

export interface PlaybackOptions {
  catalog?: Catalog;
  isWhitelisted?: (channel: string) => boolean;
  isPaused?: () => boolean;
  getGqlHeaders?: () => GqlHeaders;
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
    isPaused = () => false,
    getGqlHeaders = () => ({}),
    gqlTransport,
    lookup,
    getPathname = () => '',
    onActivity,
    onAdBlocked,
    candidates,
  }: PlaybackOptions = {},
): typeof fetch {
  const pools = new Map<string, BackupPool>();
  const blanks = createBlankRegistry();

  function getPool(channel: string, masterUrl?: string): BackupPool {
    let pool = pools.get(channel);
    if (!pool) {
      pool = createBackupPool({
        request,
        channel,
        masterUrl,
        getHeaders: getGqlHeaders,
        gqlTransport,
        candidates,
      });
      pools.set(channel, pool);
      if (pools.size > 24) pools.delete(pools.keys().next().value!);
    } else if (masterUrl) {
      pool.setMasterUrl(masterUrl);
    }
    return pool;
  }

  function remember(key: string, channel: string, target: Variant, masterUrl: string) {
    tracks.delete(key);
    const pool = getPool(channel, masterUrl);
    const entry: TrackEntry = {
      channel,
      target,
      masterUrl,
      filter: recovery({
        request,
        channel,
        target,
        pool,
        onBlankUri: (uri, format) => blanks.add(uri, format),
        onActivity,
      }),
    };
    tracks.set(key, entry);
    if (tracks.size > 160) tracks.delete(tracks.keys().next().value!);
    return entry;
  }

  async function handlePlaylistFetch(
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    raw: string,
    url: URL,
  ): Promise<Response> {
    const stream = streamFromUrl(url);
    if (stream) {
      const whitelisted = isWhitelisted(stream.id);

      // Strip parent_domains when using embed page tokens so Usher accepts the master request.
      let nextInput = input;
      if (!whitelisted && url.searchParams.has('parent_domains')) {
        const cleaned = new URL(raw);
        cleaned.searchParams.delete('parent_domains');
        nextInput = input instanceof Request ? new Request(cleaned.href, input) : cleaned.href;
      }

      const response = await request(nextInput, init);
      if (response.status !== 200) return response;
      const body = await response
        .clone()
        .text()
        .catch(() => undefined);
      if (!body?.startsWith('#EXTM3U')) return response;

      if (stream.pbp) {
        if (!whitelisted) getPool(stream.id).registerPbpMaster(body, response.url || raw);
        return response;
      }

      const masterUrl = response.url || raw;
      const pool = getPool(stream.id, masterUrl);
      for (const variant of variants(body, masterUrl)) {
        const media = new URL(variant.url);
        if (!isPlaylistHost(media.hostname) || media.hostname === url.hostname) continue;
        remember(playlistKey(media), stream.id, variant, masterUrl);
      }
      if (!whitelisted) pool.prewarm();
      return response;
    }

    if (url.hostname === 'usher.ttvnw.net') return request(input, init);
    const key = playlistKey(url);
    let track = tracks.get(key);
    if (!track && lookup) {
      const meta = await lookup(key).catch(() => undefined);
      if (meta && !isWhitelisted(meta.channel)) {
        track = remember(key, meta.channel, meta.target, meta.masterUrl);
      }
    }
    if (!track || isWhitelisted(track.channel)) return request(input, init);

    const response = await request(input, init);
    if (response.status !== 200) return response;
    const body = await response
      .clone()
      .text()
      .catch(() => undefined);
    if (!body?.startsWith('#EXTM3U')) return response;

    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    try {
      const text = await track.filter(body, response.url || raw, signal);
      signal?.throwIfAborted();
      return text === body ? response : replaceBody(response, text);
    } catch {
      signal?.throwIfAborted();
      return response;
    }
  }

  // Keep non-playlist media segments and IVS bandwidth probes on a direct synchronous passthrough.
  return (input, init) => {
    const raw = input instanceof Request ? input.url : String(input);

    const blankFormat = blanks.get(raw);
    if (blankFormat) {
      return Promise.resolve(blankSegmentResponse(raw, blankFormat));
    }

    if (!isPaused() && isCsaiOrVodAdUrl(raw, getPathname())) {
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
}
