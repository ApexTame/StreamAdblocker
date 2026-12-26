export type PeacockPlayoutKind = 'vod' | 'live';
export type PeacockAdEndpointKind = 'vam' | 'mediatailor' | 'freewheel';

function parseUrl(raw: string): URL | undefined {
  try {
    return new URL(
      raw,
      typeof location !== 'undefined' ? location.href : 'https://www.peacocktv.com',
    );
  } catch {
    return undefined;
  }
}

export function isPeacockBrowserConfigUrl(raw: string): boolean {
  const url = parseUrl(raw);
  if (!url || url.protocol !== 'https:') return false;
  return (
    url.hostname.endsWith('.cdn.peacocktv.com') &&
    url.pathname.endsWith('/peacock/browser/browser-config.json')
  );
}

export function classifyPeacockPlayoutUrl(raw: string): PeacockPlayoutKind | undefined {
  const url = parseUrl(raw);
  if (!url || url.protocol !== 'https:') return undefined;
  if (!url.hostname.endsWith('.ovp.peacocktv.com')) return undefined;
  const path = url.pathname.toLowerCase();
  // Never interfere with non-monetized hover/background preview trailers.
  if (path.includes('/play-preview/')) return undefined;
  if (path.endsWith('/video/playouts/vod')) return 'vod';
  if (path.endsWith('/video/playouts/live') || path.endsWith('/video/playouts/event')) {
    return 'live';
  }
  return undefined;
}

export function classifyPeacockAdUrl(raw: string): PeacockAdEndpointKind | undefined {
  const url = parseUrl(raw);
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) return undefined;
  const host = url.hostname.toLowerCase();
  const path = url.pathname.toLowerCase();

  if (host === 'video-ads-module.ad-tech.nbcuni.com') {
    return 'vam';
  }
  if (
    host.endsWith('.ssai.peacocktv.com') ||
    (host.endsWith('.cdn.peacocktv.com') && path.startsWith('/dai/'))
  ) {
    return 'mediatailor';
  }
  if (
    host === 'fwmrm.net' ||
    host.endsWith('.fwmrm.net') ||
    host === 'pubads.g.doubleclick.net' ||
    host === 'imasdk.googleapis.com'
  ) {
    return 'freewheel';
  }
  return undefined;
}
