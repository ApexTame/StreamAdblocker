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

// Fast substring check so media chunks, thumbnails, fonts, and blobs skip URL parsing.
const RELEVANT_URL_RE =
  /youtubei\/|\/watch|\/playlist|\/pagead\/|\/api\/stats\/ads|\/ptracking|\/get_midroll_info|initplayback|doubleclick|googlesyndication|googletagservices|googleadservices|adservice\.google|imasdk\.googleapis/i;

export type YouTubeRequestKind = 'ad' | 'player' | 'shorts' | 'feed' | 'watch' | 'api' | 'none';

function parseUrl(raw: string, base = 'https://www.youtube.com/'): URL | undefined {
  if (!RELEVANT_URL_RE.test(raw) || !URL.canParse(raw, base)) return undefined;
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

// Single-pass classifier used on hot fetch/XHR paths so each URL is parsed at most once.
export function classifyYouTubeRequest(raw: string, base?: string): YouTubeRequestKind {
  const url = parseUrl(raw, base);
  if (!url) return 'none';

  const host = url.hostname.toLowerCase();
  if (isAdDomain(host)) return 'ad';

  const path = url.pathname;
  if (
    (host === 'googlevideo.com' || host.endsWith('.googlevideo.com')) &&
    path === '/initplayback' &&
    url.searchParams.has('oad')
  ) {
    return 'ad';
  }

  if (!YOUTUBE_API_HOSTS.has(host)) return 'none';

  if (
    path.startsWith('/pagead/') ||
    path.startsWith('/api/stats/ads') ||
    path.startsWith('/ptracking') ||
    path.startsWith('/get_midroll_info')
  ) {
    return 'ad';
  }

  if (path === '/youtubei/v1/get_watch') return 'watch';

  if (
    path === '/youtubei/v1/player' ||
    path === '/youtubei/v1/resolve_url' ||
    (path === '/watch' && url.searchParams.has('pbj')) ||
    (path === '/playlist' && url.searchParams.has('list') && url.searchParams.has('pbj'))
  ) {
    return 'player';
  }

  if (
    path === '/youtubei/v1/reel/reel_watch_sequence' ||
    path === '/youtubei/v1/reel/reel_item_watch'
  ) {
    return 'shorts';
  }

  if (
    path === '/youtubei/v1/browse' ||
    path === '/youtubei/v1/next' ||
    path === '/youtubei/v1/search'
  ) {
    return 'feed';
  }

  // Renamed or new API paths still get their ad payloads pruned.
  if (path.startsWith('/youtubei/v1/')) return 'api';

  return 'none';
}

export function isYouTubePlayerApiUrl(raw: string, base?: string): boolean {
  const kind = classifyYouTubeRequest(raw, base);
  return kind === 'player' || kind === 'watch';
}

export function isYouTubeShortsApiUrl(raw: string, base?: string): boolean {
  return classifyYouTubeRequest(raw, base) === 'shorts';
}

export function isYouTubeFeedApiUrl(raw: string, base?: string): boolean {
  const kind = classifyYouTubeRequest(raw, base);
  return kind === 'feed' || kind === 'watch';
}

export function isYouTubeAdRequestUrl(raw: string, base?: string): boolean {
  return classifyYouTubeRequest(raw, base) === 'ad';
}
