const ASSET_SLUGS = new Set(['tv', 'movies', 'sports', 'news', 'channels']);

function parsePeacockUrl(value: string): URL | undefined {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (url.protocol !== 'https:') return undefined;
  return url.hostname === 'peacocktv.com' || url.hostname.endsWith('.peacocktv.com')
    ? url
    : undefined;
}

export function isPeacockUrl(value: string): boolean {
  return parsePeacockUrl(value) !== undefined;
}

export function isTrustedPeacockAvatarUrl(value: string): boolean {
  return parsePeacockUrl(value)?.hostname === 'imageservice.disco.peacocktv.com';
}

export function peacockAssetFromUrl(value: string): string | undefined {
  const url = parsePeacockUrl(value);
  if (!url) return undefined;

  const parts = url.pathname
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean);

  if (parts[0]?.toLowerCase() !== 'watch') return undefined;

  // /watch/asset/tv/law-and-order-special-victims-unit/7323295882704556112
  if (parts[1]?.toLowerCase() === 'asset') {
    const candidate = parts[2] && ASSET_SLUGS.has(parts[2].toLowerCase()) ? parts[3] : parts[2];
    if (candidate && /^[a-zA-Z0-9_-]{1,100}$/.test(candidate)) {
      return candidate.toLowerCase();
    }
  }

  // /watch/playback/vod/... or /watch/playback/live/...
  if (parts[1]?.toLowerCase() === 'playback') {
    const id = parts[3] ?? parts[2];
    if (id && /^[a-zA-Z0-9_-]{1,100}$/.test(id)) {
      return id.toLowerCase();
    }
    return 'playback';
  }

  return undefined;
}
