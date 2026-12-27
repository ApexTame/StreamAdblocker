export const KICK_BASE_URL = 'https://kick.com';

export type KickRoute =
  | { kind: 'channel'; channelSlug: string }
  | { kind: 'vod'; channelSlug: string; videoId: string }
  | { kind: 'clip'; channelSlug: string; clipId: string }
  | { kind: 'event'; channelSlug: string; eventId: string }
  | { kind: 'popout'; channelSlug: string }
  | { kind: 'dashboard'; channelSlug: '' }
  | { kind: 'unknown'; channelSlug: '' };

const IGNORED_ROUTES = new Set([
  '',
  'browse',
  'categories',
  'category',
  'dashboard',
  'following',
  'messages',
  'search',
  'subscriptions',
]);

const UNKNOWN_ROUTE: KickRoute = { kind: 'unknown', channelSlug: '' };

export function isKickUrl(value: string): boolean {
  return /^https:\/\/(?:[\w-]+\.)*kick\.com\//.test(value);
}

export function normalizeKickChannelSlug(value: string): string | undefined {
  let channel = value.trim().toLowerCase();

  if (/^(?:https?:\/\/)?(?:www\.)?kick\.com\//u.test(channel)) {
    try {
      const url = new URL(channel.startsWith('http') ? channel : `https://${channel}`);
      channel = url.pathname.split('/')[1] ?? '';
    } catch {
      return undefined;
    }
  }

  channel = channel.replace(/^@/u, '');
  return /^[a-z0-9_-]{1,100}$/u.test(channel) ? channel : undefined;
}

export function getKickRoute(pathname: string, search = '', hostname = 'kick.com'): KickRoute {
  if (hostname === 'dashboard.kick.com') {
    return { kind: 'dashboard', channelSlug: '' };
  }

  if (pathname === '/' || pathname === '') return UNKNOWN_ROUTE;

  const [first = '', second = '', third = ''] = pathname.split('/').filter(Boolean);

  if (first === 'popout' && second && third === 'chat') {
    return { kind: 'popout', channelSlug: second };
  }

  if (first === 'events') {
    const channelSlug = search ? (new URLSearchParams(search).get('c')?.trim() ?? '') : '';
    return second && channelSlug ? { kind: 'event', channelSlug, eventId: second } : UNKNOWN_ROUTE;
  }

  if (first === 'clip' && second) {
    return { kind: 'clip', channelSlug: '', clipId: second };
  }

  if (first && second === 'videos' && third) {
    return { kind: 'vod', channelSlug: first, videoId: third };
  }

  if (first && second === 'clips' && third) {
    return { kind: 'clip', channelSlug: first, clipId: third };
  }

  const clipId = search ? new URLSearchParams(search).get('clip') : null;
  if (first && clipId) {
    return { kind: 'clip', channelSlug: first, clipId };
  }

  if (!IGNORED_ROUTES.has(first)) {
    return { kind: 'channel', channelSlug: first };
  }

  return UNKNOWN_ROUTE;
}

export function kickChannelFromUrl(value: string): string | undefined {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (url.protocol !== 'https:' || !/^(?:(?:www|player)\.)?kick\.com$/.test(url.host)) {
    return undefined;
  }
  const route = getKickRoute(url.pathname, url.search, url.hostname);
  return route.channelSlug ? normalizeKickChannelSlug(route.channelSlug) : undefined;
}

export function isTrustedKickAvatarUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === 'https:' && (url.hostname === 'kick.com' || url.hostname.endsWith('.kick.com'))
  );
}

export function resolveKickAvatarUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.startsWith('//')
    ? `https:${trimmed}`
    : trimmed.startsWith('/')
      ? `${KICK_BASE_URL}${trimmed}`
      : trimmed;
  return isTrustedKickAvatarUrl(normalized) ? normalized : undefined;
}
