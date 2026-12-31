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

  const parts = url.pathname.split('/').filter(Boolean);

  if (parts[0]?.toLowerCase() !== 'watch') return undefined;

  const section = parts[1]?.toLowerCase();
  if (section !== 'asset' && section !== 'playback') return undefined;

  let id = parts[2];
  if (section === 'playback') id = parts[3] ?? id;
  else if (id && ASSET_SLUGS.has(id.toLowerCase())) id = parts[3];
  if (id && /^[a-zA-Z0-9_-]{1,100}$/.test(id)) return id.toLowerCase();
  return section === 'playback' ? 'playback' : undefined;
}
