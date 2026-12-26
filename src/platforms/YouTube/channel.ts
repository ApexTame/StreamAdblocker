const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);

export function isYouTubeHost(hostname: string): boolean {
  return YOUTUBE_HOSTS.has(hostname);
}

function parseYouTubeUrl(value: string): URL | undefined {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === 'https:' && isYouTubeHost(url.hostname) ? url : undefined;
}

export function isYouTubeUrl(value: string): boolean {
  return parseYouTubeUrl(value) !== undefined;
}

export function youtubeIdFromUrl(value: string): string | undefined {
  const url = parseYouTubeUrl(value);
  if (!url) return undefined;
  const path = url.pathname;

  if (path === '/watch' || path === '/watch/') {
    const id = url.searchParams.get('v')?.trim() ?? '';
    return /^[a-zA-Z0-9_-]{6,32}$/.test(id) ? id : undefined;
  }

  const videoMatch = /^\/(?:shorts|live|embed|v)\/([a-zA-Z0-9_-]{6,32})(?:[/?#]|$)/.exec(path);
  if (videoMatch?.[1]) return videoMatch[1];

  const handleMatch = /^\/@([a-zA-Z0-9_.-]{1,64})(?:\/|$)/.exec(path);
  if (handleMatch?.[1]) return handleMatch[1].replace(/\./g, '_');

  const channelMatch = /^\/(?:channel|c|user)\/([a-zA-Z0-9_-]{1,64})(?:\/|$)/.exec(path);
  if (channelMatch?.[1]) return channelMatch[1];

  return undefined;
}

export function isYouTubeCreatorId(value: unknown): value is string {
  return typeof value === 'string' && /^UC[a-zA-Z0-9_-]{22}$/.test(value);
}

export function isTrustedYouTubeAvatarUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.protocol !== 'https:') return false;
  const host = url.hostname;
  return (
    host.endsWith('.ggpht.com') ||
    host === 'yt3.googleusercontent.com' ||
    host.endsWith('.ytimg.com')
  );
}
