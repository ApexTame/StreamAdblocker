import { setBounded } from '../../shared/bounded.ts';
import { asRecord } from '../../shared/record.ts';
import { fetchKickChannel } from './channel.ts';

const LIVE_CHANNEL_TTL_MS = 30_000;

export interface VerifiedLiveMaster {
  fingerprint: string;
  expiresAt: number;
}

export interface LiveAdSource {
  address: string;
  playlist: string;
  redirected: boolean;
}

export function isFreshLiveMaster(value: unknown): value is VerifiedLiveMaster {
  const hint = asRecord(value);
  const now = Date.now();
  return (
    typeof hint?.fingerprint === 'string' &&
    typeof hint.expiresAt === 'number' &&
    Number.isSafeInteger(hint.expiresAt) &&
    hint.expiresAt > now &&
    hint.expiresAt <= now + LIVE_CHANNEL_TTL_MS
  );
}

// IVS adds its own query to the same channel master. Keep the address out of worker settings.
export async function liveMasterFingerprint(
  channel: string,
  url: URL,
): Promise<string | undefined> {
  try {
    const data = new TextEncoder().encode(`${channel}\n${url.origin}${url.pathname}`);
    const digest = await crypto.subtle.digest('SHA-256', data);
    return btoa(String.fromCharCode(...new Uint8Array(digest)));
  } catch {
    return undefined;
  }
}

export function isDirectLiveMaster(url: URL, response: Response): boolean {
  // Fetch omits the fragment from response.url, but the request's query must still match.
  const final = response.url || url.href;
  return !response.redirected && (final === url.href || final === url.href.split('#', 1)[0]);
}

export function isTrustedLivePlaylistUrl(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    /(?:^|\.)live-video\.net$/u.test(url.hostname) &&
    url.pathname.endsWith('.m3u8')
  );
}

function absolutizePlaylist(body: string, base: URL): string {
  return body
    .split(/\r?\n/u)
    .map((line) => {
      if (!line.trim()) return line;
      if (!line.startsWith('#')) return new URL(line.trim(), base).href;
      return line.replace(
        /\bURI="([^"]+)"/gu,
        (_match, uri: string) => `URI="${new URL(uri, base).href}"`,
      );
    })
    .join('\n');
}

export async function fetchMaster(
  url: URL,
  request: typeof fetch,
  signal: AbortSignal,
): Promise<LiveAdSource | undefined> {
  try {
    const response = await request(url.href, { signal, cache: 'no-store' });
    const base = new URL(response.url || url.href);
    if (!response.ok || !isTrustedLivePlaylistUrl(base)) return undefined;

    const body = await response.text();
    if (signal.aborted || !isCleanMaster(body)) return undefined;
    return {
      address: base.href,
      playlist: absolutizePlaylist(body, base),
      redirected: !isDirectLiveMaster(url, response),
    };
  } catch {
    return undefined;
  }
}

export function isCleanMaster(body: string): boolean {
  return (
    /^#EXTM3U(?:\r?\n|$)/u.test(body) &&
    body.includes('#EXT-X-STREAM-INF:') &&
    !/#EXT-X-CUE-OUT|stitched-ad/iu.test(body)
  );
}

export function createLiveChannelLookup(
  request: typeof fetch,
  loadChannel: typeof fetchKickChannel = fetchKickChannel,
) {
  const cachedAddresses = new Map<string, { url: URL; expiresAt: number }>();

  return async <T>(
    channel: string,
    signal: AbortSignal,
    resolve: (
      url: URL,
      deadline: AbortSignal,
      expiresAt: number,
    ) => T | undefined | Promise<T | undefined>,
  ): Promise<T | undefined> => {
    if (signal.aborted || !/^[a-z0-9_-]{1,100}$/u.test(channel)) return undefined;

    const deadline = AbortSignal.any([signal, AbortSignal.timeout(4_500)]);
    try {
      const cached = cachedAddresses.get(channel);
      if (cached && cached.expiresAt > Date.now()) {
        const result = await resolve(cached.url, deadline, cached.expiresAt);
        if (deadline.aborted) return undefined;
        if (result) return result;
        if (cachedAddresses.get(channel) === cached) cachedAddresses.delete(channel);
      }

      const data = await loadChannel(channel, deadline, 'no-store', request);
      if (
        deadline.aborted ||
        data.slug.toLowerCase() !== channel ||
        !data.livestream ||
        typeof data.playback_url !== 'string'
      ) {
        return undefined;
      }
      const url = new URL(data.playback_url);
      if (!isTrustedLivePlaylistUrl(url)) return undefined;

      const expiresAt = Date.now() + LIVE_CHANNEL_TTL_MS;
      const result = await resolve(url, deadline, expiresAt);
      if (deadline.aborted || !result) return undefined;
      // IVS needs fresh SERVER-TIME values, so cache only the address.
      setBounded(cachedAddresses, channel, { url, expiresAt }, 8);
      return result;
    } catch {
      return undefined;
    }
  };
}

export function createLiveAdSource(request: typeof fetch, loadChannel = fetchKickChannel) {
  const lookup = createLiveChannelLookup(request, loadChannel);
  return (channel: string, signal: AbortSignal) =>
    lookup(channel, signal, async (url, deadline, expiresAt) => {
      const master = await fetchMaster(url, request, deadline);
      if (!master) return undefined;
      const fingerprint = master.redirected ? undefined : await liveMasterFingerprint(channel, url);
      return { ...master, verification: fingerprint ? { fingerprint, expiresAt } : undefined };
    });
}
