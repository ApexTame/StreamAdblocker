import type { ChannelProfile } from '../../shared/channelProfiles.ts';
import {
  KICK_BASE_URL,
  normalizeKickChannelSlug,
  resolveKickAvatarUrl,
} from '../../platforms/Kick/channel.ts';
import { asRecord } from '../../shared/record.ts';

export interface KickChannelResponse {
  id: number;
  user_id: number;
  slug: string;
  playback_url?: string | null;
  livestream?: {
    session_title?: string;
  } | null;
  user?: {
    username?: string | null;
    profile_pic?: string | null;
  } | null;
}

export interface KickChannelProfile extends ChannelProfile {
  channel: string;
}

export function extractKickChannelProfile(
  payload: unknown,
  fallbackSlug?: string,
): KickChannelProfile | undefined {
  const root = asRecord(payload);
  if (!root) return undefined;
  const data = asRecord(root.data) ?? root;
  const rawSlug = typeof data.slug === 'string' ? data.slug : fallbackSlug;
  const channel = rawSlug ? normalizeKickChannelSlug(rawSlug) : undefined;
  if (!channel) return undefined;

  const user = asRecord(data.user);
  const avatar =
    resolveKickAvatarUrl(user?.profile_pic) ??
    resolveKickAvatarUrl(user?.profile_picture) ??
    resolveKickAvatarUrl(data.profile_pic) ??
    resolveKickAvatarUrl(data.profile_picture);

  const rawName =
    typeof user?.username === 'string'
      ? user.username.trim()
      : typeof data.username === 'string'
        ? data.username.trim()
        : '';
  const displayName = rawName.length > 0 && rawName.length <= 100 ? rawName : undefined;

  if (!avatar && !displayName) return undefined;
  return {
    channel,
    ...(avatar ? { avatar } : {}),
    ...(displayName ? { displayName } : {}),
  };
}

export async function fetchKickChannel(
  slug: string,
  signal?: AbortSignal,
  cache?: RequestCache,
  request: typeof fetch = fetch,
  origin = KICK_BASE_URL,
): Promise<KickChannelResponse> {
  const init: RequestInit = { credentials: 'include' };
  if (signal !== undefined) init.signal = signal;
  if (cache !== undefined) init.cache = cache;

  const baseOrigin = /^https:\/\/(?:www\.)?kick\.com$/u.test(origin) ? origin : KICK_BASE_URL;
  const response = await request(`${baseOrigin}/api/v2/channels/${encodeURIComponent(slug)}`, init);
  if (!response.ok) {
    throw new Error(`Could not load the Kick channel (${response.status}).`);
  }

  const channel = (await response.json()) as Partial<KickChannelResponse> | null;
  if (
    !channel ||
    typeof channel !== 'object' ||
    typeof channel.id !== 'number' ||
    typeof channel.user_id !== 'number' ||
    typeof channel.slug !== 'string'
  ) {
    throw new Error('Kick returned an invalid channel response.');
  }

  return channel as KickChannelResponse;
}
