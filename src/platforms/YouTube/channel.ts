const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);

export function isYouTubeUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && YOUTUBE_HOSTS.has(url.hostname.toLowerCase());
}

export function youtubeIdFromUrl(value: string): string | undefined {
  if (!isYouTubeUrl(value)) return undefined;
  const url = new URL(value);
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
  const host = url.hostname.toLowerCase();
  return (
    host === 'yt3.ggpht.com' ||
    host.endsWith('.ggpht.com') ||
    host === 'yt3.googleusercontent.com' ||
    host === 'i.ytimg.com' ||
    host.endsWith('.ytimg.com')
  );
}
