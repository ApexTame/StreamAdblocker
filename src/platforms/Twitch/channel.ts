export const TWITCH_BASE_URL = 'https://www.twitch.tv/';

const RESERVED_PATHS = new Set([
  'collections',
  'directory',
  'downloads',
  'drops',
  'friends',
  'inventory',
  'jobs',
  'messages',
  'moderator',
  'p',
  'popout',
  'prime',
  'privacy',
  'search',
  'settings',
  'store',
  'subscriptions',
  'team',
  'turbo',
  'videos',
  'wallet',
]);

export function isChannelName(value: unknown): value is string {
  return typeof value === 'string' && /^\w{1,25}$/.test(value);
}

export function isTwitchUrl(value: string): boolean {
  return /^https:\/\/(?:[\w-]+\.)*twitch\.tv\//.test(value);
}

export function channelFromUrl(value: string): string | undefined {
  if (!URL.canParse(value)) return;
  const url = new URL(value);
  if (url.protocol !== 'https:' || !/^(?:(?:www|m|player)\.)?twitch\.tv$/.test(url.host)) return;
  const [, first, second] = url.pathname.toLowerCase().split('/');
  const name =
    url.hostname === 'player.twitch.tv'
      ? url.searchParams.get('channel')?.toLowerCase()
      : first === 'popout' || first === 'moderator'
        ? second
        : first;
  if (isChannelName(name) && !RESERVED_PATHS.has(name)) return name;
}

export function isTrustedAvatarUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === 'https:' &&
    (url.hostname === 'jtvnw.net' || url.hostname.endsWith('.jtvnw.net'))
  );
}
