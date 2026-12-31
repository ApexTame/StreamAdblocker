import { areVodPrerolls, rewriteKickAds } from '../../platforms/Kick/playback/playlist.ts';
import { KICK_AD_DOMAINS, type BlockedAdSegment } from '../../platforms/Kick/playback/types.ts';

function parseDirectVodMaster(value: unknown): URL | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    const isKickVodHost = /^(?:stream\.kick\.com|production-kick-vod[.-][a-z0-9.-]+)$/u.test(
      url.hostname,
    );
    return url.protocol === 'https:' &&
      isKickVodHost &&
      /\/media\/hls\/master\.m3u8$/u.test(url.pathname)
      ? url
      : undefined;
  } catch {
    return undefined;
  }
}

function deriveMasterFromUrl(value: unknown, marker: string): URL | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    const index = url.pathname.indexOf(marker);
    if (index === -1 || url.pathname.endsWith(marker)) return undefined;
    url.pathname = `${url.pathname.slice(0, index)}/media/hls/master.m3u8`;
    return parseDirectVodMaster(url.href);
  } catch {
    return undefined;
  }
}

function isTrustedVodVariantUrl(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    (/(?:^|\.)(?:kick\.com|live-video\.net)$/u.test(url.hostname) ||
      (url.hostname.endsWith('.cloudfront.net') &&
        /^\/v1\/(?:master|manifest)\/[^/]+\/production-kick-vod/u.test(url.pathname)))
  );
}

function acceptVodResponse(
  response: Response,
  signal: AbortSignal,
  trusted: (url: string) => boolean,
): boolean {
  if (!signal.aborted && response.ok && (!response.url || trusted(response.url))) return true;
  void response.body?.cancel().catch(() => undefined);
  return false;
}

const PLAYLIST_HEADER = /^#EXTM3U(?:\r?\n|$)/u;

async function readPlaylist(response: Response): Promise<string> {
  const bytes = await response.arrayBuffer();
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function firstRendition(body: string, base: string): URL | undefined {
  const uri = /^#EXT-X-STREAM-INF:[^\r\n]+\r?\n[ \t]*([^#\s][^\r\n]*)/mu.exec(body)?.[1]?.trim();
  if (!uri || /\s/u.test(uri) || !URL.canParse(uri, base)) return undefined;
  const url = new URL(uri, base);
  return url.protocol === 'https:' ? url : undefined;
}

function hasDuration(line: string): boolean {
  const duration = Number(/^#EXTINF:([^,\r\n]+)/u.exec(line)?.[1]);
  return Number.isFinite(duration) && duration > 0;
}

function createMasterFinder() {
  // The duration and the segment URL may be in different chunks.
  let segment = false;
  return (body: string): URL | undefined => {
    for (const line of body.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (trimmed.startsWith('#EXTINF:')) segment = hasDuration(trimmed);
      if (!trimmed || trimmed.startsWith('#')) continue;
      const candidate = segment && deriveMasterFromUrl(trimmed, '/media/hls/');
      if (candidate) return candidate;
      segment = false;
    }
    return undefined;
  };
}

interface VodVariant {
  playlist: string | Response;
  url: string;
}

async function fetchVodVariantPlaylist(
  masterAddress: string,
  request: typeof fetch,
  signal: AbortSignal,
): Promise<VodVariant | undefined> {
  const url = new URL(masterAddress);
  const isKickPlaylist =
    url.protocol === 'https:' &&
    /(?:^|\.)kick\.com$/u.test(url.hostname) &&
    url.pathname.endsWith('.m3u8');
  if (!isKickPlaylist) return undefined;

  const masterResponse = await request(masterAddress, { signal });
  const trusted = (url: string) => isTrustedVodVariantUrl(new URL(url));
  if (!acceptVodResponse(masterResponse, signal, trusted)) return undefined;

  const masterBody = await readPlaylist(masterResponse);
  if (signal.aborted || !PLAYLIST_HEADER.test(masterBody)) return undefined;
  const base = masterResponse.url || masterAddress;

  if (!masterBody.includes('#EXT-X-STREAM-INF:')) {
    return { playlist: masterBody, url: base };
  }

  const variantUrl = firstRendition(masterBody, base);
  if (!variantUrl || !isTrustedVodVariantUrl(variantUrl)) return undefined;

  const mediaResponse = await request(variantUrl.href, { signal });
  if (!acceptVodResponse(mediaResponse, signal, trusted)) return undefined;

  return { playlist: mediaResponse, url: mediaResponse.url || variantUrl.href };
}

/**
 * Returns every ad before the video, but only the first one found after it and without its real
 * offset. Blocked counts need no more, and parsing a day-long recording would freeze the page.
 */
function readVodAdSegments(body: string, url: string): BlockedAdSegment[] {
  // An open playlist need not have ENDLIST, but its last EXTINF still needs a segment.
  const last = body.slice(body.lastIndexOf('\n#EXTINF') + 1);
  if (!hasDuration(last) || !/\n[ \t]*[^#\s]/u.test(last)) return [];

  const read = (playlist: string): BlockedAdSegment[] =>
    rewriteKickAds(playlist, url, KICK_AD_DOMAINS).segments;

  const video = /^https:\/\/stream\.kick\.com\/.*$/mu.exec(body);
  if (!video) return read(body);

  const videoEnd = video.index + video[0].length;
  const start = body.slice(0, videoEnd);
  const otherAddress = /^(?!#|https:\/\/stream\.kick\.com\/).*\S.*$/gmu;
  otherAddress.lastIndex = videoEnd;
  const other = otherAddress.exec(body);
  if (!other) return read(start);

  // Its duration stands between the previous video address and its own.
  const tagsStart = body.indexOf('\n', body.lastIndexOf('https://stream.kick.com/', other.index));
  const segments = read(start + body.slice(tagsStart, otherAddress.lastIndex));
  return areVodPrerolls(segments) ? read(body) : segments;
}

export interface VodAdSourceResult {
  address: string;
  inspection?: Promise<BlockedAdSegment[]>;
}

async function resolveVariantMaster(
  { playlist, url }: VodVariant,
  signal: AbortSignal,
  validate: (candidate: URL) => Promise<string | undefined>,
): Promise<VodAdSourceResult | undefined> {
  const findMaster = createMasterFinder();
  if (typeof playlist === 'string') {
    const candidate = findMaster(playlist);
    const address = candidate && (await validate(candidate));
    if (address) return { address, inspection: Promise.resolve(readVodAdSegments(playlist, url)) };
    return undefined;
  }

  const decoder = new TextDecoderStream('utf-8', { fatal: true });
  const reader = playlist.body?.pipeThrough(decoder, { signal }).getReader();
  if (!reader) return undefined;
  const chunks: string[] = [];
  const inspect = async (): Promise<BlockedAdSegment[]> => {
    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) return readVodAdSegments(chunks.join(''), url);
        chunks.push(value);
      }
      return [];
    } finally {
      reader.releaseLock();
    }
  };

  // A partial segment URL can still gain a query string in the next chunk.
  let partial = '';
  let first = true;
  let address: string | undefined;
  try {
    while (!signal.aborted) {
      const { done, value = '' } = await reader.read();
      chunks.push(value);
      const end = value.lastIndexOf('\n') + 1;
      if (!done && !end) {
        partial += value;
        continue;
      }
      const lines = partial + value.slice(0, end);
      if (first && !PLAYLIST_HEADER.test(lines)) return undefined;
      first = false;
      const candidate = findMaster(lines);
      if (candidate && !signal.aborted) {
        address = await validate(candidate);
        if (!address) return undefined;
        return { address, inspection: inspect() };
      }
      if (done) return undefined;
      partial = value.slice(end);
    }
    return undefined;
  } finally {
    if (!address) {
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
}

export function createVodAdSource(request: typeof fetch) {
  const cachedMasters = new Map<string, string>();

  const validateAndCache = async (
    candidate: URL,
    cacheKey: string,
    signal: AbortSignal,
  ): Promise<string | undefined> => {
    const response = await request(candidate.href, { signal });
    if (!acceptVodResponse(response, signal, (url) => !!parseDirectVodMaster(url)))
      return undefined;

    const body = await readPlaylist(response);
    if (
      signal.aborted ||
      !PLAYLIST_HEADER.test(body) ||
      !firstRendition(body, response.url || candidate.href)
    ) {
      return undefined;
    }

    // Only reuse unsigned immutable URLs; signed URLs must be resolved fresh.
    if (!candidate.search) {
      cachedMasters.set(cacheKey, candidate.href);
      if (cachedMasters.size > 8) {
        const oldestKey = cachedMasters.keys().next().value;
        if (oldestKey !== undefined) cachedMasters.delete(oldestKey);
      }
    }

    return candidate.href;
  };

  return async (
    channel: string,
    session: Record<string, unknown>,
    playback: Record<string, unknown>,
    routeVideoId: string | undefined,
    signal: AbortSignal,
  ): Promise<VodAdSourceResult | undefined> => {
    signal.throwIfAborted();

    const videoId = typeof session.video_id === 'string' ? session.video_id : routeVideoId;
    if (!videoId || (routeVideoId && videoId !== routeVideoId)) return undefined;

    const directMaster = parseDirectVodMaster(playback.vod);
    if (directMaster) return { address: directMaster.href };

    const cacheKey = `${channel}:${videoId}`;
    const cached = cachedMasters.get(cacheKey);
    if (cached) return { address: cached };

    const directCandidate =
      deriveMasterFromUrl(playback.thumbnail, '/media/thumbnails/') ??
      deriveMasterFromUrl(playback.dvr, '/media/hls/');
    if (directCandidate) {
      const address = await validateAndCache(directCandidate, cacheKey, signal).catch(
        () => undefined,
      );
      if (address) return { address };
    }

    // Ended VODs often omit playback.thumbnail; derive the direct stream.kick.com master from the manifest.
    if (signal.aborted || typeof playback.vod !== 'string') return undefined;
    const variant = await fetchVodVariantPlaylist(playback.vod, request, signal);
    if (!variant || signal.aborted) return undefined;

    const result = await resolveVariantMaster(variant, signal, (candidate) =>
      validateAndCache(candidate, cacheKey, signal),
    );
    if (result?.inspection) {
      result.inspection = result.inspection.catch(() => {
        if (!signal.aborted && cachedMasters.get(cacheKey) === result.address) {
          cachedMasters.delete(cacheKey);
        }
        return [];
      });
    }
    return result;
  };
}

export async function inspectVodAdSegments(
  masterAddress: string,
  request: typeof fetch,
  signal: AbortSignal,
): Promise<BlockedAdSegment[]> {
  const variant = await fetchVodVariantPlaylist(masterAddress, request, signal);
  if (!variant) return [];
  const body =
    typeof variant.playlist === 'string' ? variant.playlist : await readPlaylist(variant.playlist);
  return signal.aborted ? [] : readVodAdSegments(body, variant.url);
}
