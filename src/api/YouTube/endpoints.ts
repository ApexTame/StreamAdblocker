const YOUTUBE_API_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);

const AD_HOSTS = new Set([
  'doubleclick.net',
  'googleads.g.doubleclick.net',
  'ad.doubleclick.net',
  'static.doubleclick.net',
  'pubads.g.doubleclick.net',
  'securepubads.g.doubleclick.net',
  'pagead2.googlesyndication.com',
  'tpc.googlesyndication.com',
  'googlesyndication.com',
  'googletagservices.com',
  'googleadservices.com',
  'adservice.google.com',
  'imasdk.googleapis.com',
]);

function parseUrl(raw: string, base = 'https://www.youtube.com/'): URL | undefined {
  if (!URL.canParse(raw, base)) return undefined;
  return new URL(raw, base);
}

function isAdDomain(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (AD_HOSTS.has(lower)) return true;
  return (
    lower.endsWith('.doubleclick.net') ||
    lower.endsWith('.googlesyndication.com') ||
    lower.endsWith('.googleadservices.com')
  );
}

export function isYouTubePlayerApiUrl(raw: string, base?: string): boolean {
  const url = parseUrl(raw, base);
  if (!url || !YOUTUBE_API_HOSTS.has(url.hostname.toLowerCase())) return false;
  const path = url.pathname;
  return (
    path === '/youtubei/v1/player' ||
    path === '/youtubei/v1/get_watch' ||
    path === '/youtubei/v1/resolve_url' ||
    (path === '/watch' && url.searchParams.has('pbj')) ||
    (path === '/playlist' && url.searchParams.has('list') && url.searchParams.has('pbj'))
  );
}

export function isYouTubeShortsApiUrl(raw: string, base?: string): boolean {
  const url = parseUrl(raw, base);
  if (!url || !YOUTUBE_API_HOSTS.has(url.hostname.toLowerCase())) return false;
  return (
    url.pathname === '/youtubei/v1/reel/reel_watch_sequence' ||
    url.pathname === '/youtubei/v1/reel/reel_item_watch'
  );
}

export function isYouTubeFeedApiUrl(raw: string, base?: string): boolean {
  const url = parseUrl(raw, base);
  if (!url || !YOUTUBE_API_HOSTS.has(url.hostname.toLowerCase())) return false;
  return (
    url.pathname === '/youtubei/v1/browse' ||
    url.pathname === '/youtubei/v1/next' ||
    url.pathname === '/youtubei/v1/search' ||
    url.pathname === '/youtubei/v1/get_watch'
  );
}

export function isYouTubeAdRequestUrl(raw: string, base?: string): boolean {
  const url = parseUrl(raw, base);
  if (!url) return false;
  const host = url.hostname.toLowerCase();

  if (isAdDomain(host)) return true;

  if (YOUTUBE_API_HOSTS.has(host)) {
    const path = url.pathname;
    if (
      path.startsWith('/pagead/') ||
      path.startsWith('/api/stats/ads') ||
      path.startsWith('/ptracking') ||
      path.startsWith('/get_midroll_info')
    ) {
      return true;
    }
  }

  // Matches uBlock Origin's ad-only initplayback marker (&oad=) without touching real media.
  if (
    (host === 'googlevideo.com' || host.endsWith('.googlevideo.com')) &&
    url.pathname === '/initplayback' &&
    url.searchParams.has('oad')
  ) {
    return true;
  }

  return false;
}
