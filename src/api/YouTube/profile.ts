import { isYouTubeCreatorId } from '../../platforms/YouTube/channel.ts';
import { asRecord, isRecord } from '../../shared/record.ts';

export interface YouTubeVideoProfile {
  id: string;
  displayName?: string;
  creatorId?: string;
}

const MAX_DISPLAY_NAME = 100;

function normalizeName(raw: unknown, maxLength = MAX_DISPLAY_NAME): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= maxLength ? trimmed : trimmed.slice(0, maxLength - 1).trimEnd() + '…';
}

export function cleanYouTubeTabTitle(
  rawTitle: string | undefined,
  maxLength = MAX_DISPLAY_NAME,
): string | undefined {
  if (!rawTitle) return undefined;
  const cleaned = rawTitle
    .replace(/^\(\d+\)\s*/, '')
    .replace(/\s*[-|–]\s*YouTube\s*$/i, '')
    .trim();
  if (!cleaned || cleaned.toLowerCase() === 'youtube') return undefined;
  return normalizeName(cleaned, maxLength);
}

export function mayHaveYouTubePlayerProfile(payload: unknown): boolean {
  return (
    Array.isArray(payload) ||
    (isRecord(payload) &&
      ('videoDetails' in payload || 'playerResponse' in payload || 'endpoint' in payload))
  );
}

export function extractYouTubePlayerProfile(payload: unknown): YouTubeVideoProfile | undefined {
  const fromEntry = (entry: unknown): YouTubeVideoProfile | undefined => {
    const rec = asRecord(entry);
    if (!rec) return undefined;
    const watch = asRecord(asRecord(rec.endpoint)?.watchEndpoint);
    const prefetched = asRecord(watch?.unserializedPrefetchData);
    const player = asRecord(rec.playerResponse) ?? asRecord(prefetched?.playerResponse);
    const details = asRecord(rec.videoDetails) ?? asRecord(player?.videoDetails);
    const id = typeof details?.videoId === 'string' ? details.videoId.trim() : '';
    if (!id || !/^[a-zA-Z0-9_-]{6,32}$/.test(id)) return undefined;
    const displayName = normalizeName(details?.author);
    const creatorId = isYouTubeCreatorId(details?.channelId) ? details.channelId : undefined;
    if (!displayName && !creatorId) return undefined;
    return { id, ...(displayName ? { displayName } : {}), ...(creatorId ? { creatorId } : {}) };
  };

  if (Array.isArray(payload)) {
    for (const item of payload) {
      const found = fromEntry(item);
      if (found) return found;
    }
    return undefined;
  }
  return fromEntry(payload);
}

// Public zero-auth oEmbed lookup used by the background worker when a YouTube tab was opened
// before extension reload or before the watch page DOM finished hydrating.
export async function fetchYouTubeOembedProfile(
  fetcher: typeof fetch,
  videoId: string,
  signal?: AbortSignal,
): Promise<{ displayName?: string } | undefined> {
  if (!/^[a-zA-Z0-9_-]{6,32}$/.test(videoId)) return undefined;
  const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
  const endpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`;
  const response = await fetcher(endpoint, {
    credentials: 'omit',
    cache: 'default',
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) return undefined;

  const data = asRecord(await response.json().catch(() => undefined));
  const displayName = normalizeName(data?.author_name);
  return displayName ? { displayName } : undefined;
}
