import { setBounded } from '../../shared/bounded.ts';
import { fetchKickChannel } from './channel.ts';

export interface LiveAdSource {
  address: string;
  playlist: string;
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
    return { address: base.href, playlist: absolutizePlaylist(body, base) };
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
    resolve: (url: URL, deadline: AbortSignal) => T | undefined | Promise<T | undefined>,
  ): Promise<T | undefined> => {
    if (signal.aborted || !/^[a-z0-9_-]{1,100}$/u.test(channel)) return undefined;

    const deadline = AbortSignal.any([signal, AbortSignal.timeout(4_500)]);
    try {
      const cached = cachedAddresses.get(channel);
      if (cached && cached.expiresAt > Date.now()) {
        const result = await resolve(cached.url, deadline);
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

      const result = await resolve(url, deadline);
      if (deadline.aborted || !result) return undefined;
      // IVS needs fresh SERVER-TIME values, so cache only the address.
      setBounded(cachedAddresses, channel, { url, expiresAt: Date.now() + 30_000 }, 8);
      return result;
    } catch {
      return undefined;
    }
  };
}

export function createLiveAdSource(request: typeof fetch, loadChannel = fetchKickChannel) {
  const lookup = createLiveChannelLookup(request, loadChannel);
  return (channel: string, signal: AbortSignal): Promise<LiveAdSource | undefined> =>
    lookup(channel, signal, (url, deadline) => fetchMaster(url, request, deadline));
}
