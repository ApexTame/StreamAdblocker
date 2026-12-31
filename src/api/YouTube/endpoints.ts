import { isYouTubeHost } from '../../platforms/YouTube/channel.ts';

const AD_HOSTS = new Set([
  'doubleclick.net',
  'googlesyndication.com',
  'googletagservices.com',
  'googleadservices.com',
  'adservice.google.com',
  'imasdk.googleapis.com',
]);

// Fast substring check so media chunks, thumbnails, fonts, and blobs skip URL parsing.
const RELEVANT_URL_RE =
  /youtubei\/|\/watch|\/playlist|\/pagead\/|\/api\/stats\/ads|\/ptracking|\/get_midroll_info|initplayback|doubleclick|googlesyndication|googletagservices|googleadservices|adservice\.google|imasdk\.googleapis/i;

export type YouTubeRequestKind =
  'ad' | 'videoAd' | 'player' | 'shorts' | 'feed' | 'watch' | 'api' | 'none';

function parseUrl(raw: string, base = 'https://www.youtube.com/'): URL | undefined {
  if (!RELEVANT_URL_RE.test(raw) || !URL.canParse(raw, base)) return undefined;
  return new URL(raw, base);
}

function isAdDomain(host: string): boolean {
  return (
    AD_HOSTS.has(host) ||
    host.endsWith('.doubleclick.net') ||
    host.endsWith('.googlesyndication.com') ||
    host.endsWith('.googleadservices.com')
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
    return 'videoAd';
  }

  if (!isYouTubeHost(host)) return 'none';
  if (path.startsWith('/get_midroll_info')) return 'videoAd';

  if (
    path.startsWith('/pagead/') ||
    path.startsWith('/api/stats/ads') ||
    path.startsWith('/ptracking')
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

export function isYouTubeFeedApiUrl(raw: string, base?: string): boolean {
  const kind = classifyYouTubeRequest(raw, base);
  return kind === 'feed' || kind === 'watch';
}

export function isYouTubeChatOrLogUrl(raw: string): boolean {
  const url = parseUrl(raw);
  if (!url || !isYouTubeHost(url.hostname)) return false;
  return (
    url.pathname === '/youtubei/v1/log_event' ||
    url.pathname === '/youtubei/v1/live_chat/get_live_chat' ||
    url.pathname === '/youtubei/v1/live_chat/get_live_chat_replay'
  );
}
