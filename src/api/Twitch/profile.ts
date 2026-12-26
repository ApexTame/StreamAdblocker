import { isChannelName, isTrustedAvatarUrl } from '../../platforms/Twitch/channel.ts';
import type { ChannelProfile } from '../../shared/channelProfiles.ts';
import { postGql } from './gql.ts';

export interface GqlChannelInfo extends ChannelProfile {
  channel: string;
  subscribed?: boolean;
}

interface ChannelProfileLookupResponse {
  data?: {
    user?: {
      displayName?: unknown;
      profileImageURL?: unknown;
    } | null;
  };
}

export async function fetchTwitchChannelProfile(
  request: typeof fetch,
  channel: string,
  signal?: AbortSignal,
): Promise<ChannelProfile | undefined> {
  const login = channel.trim().toLowerCase();
  if (!isChannelName(login)) return undefined;

  const query = `query { user(login: ${JSON.stringify(login)}) { displayName profileImageURL(width: 70) } }`;
  const answer = (await postGql(request, { query }, {}, { anonymous: true, signal })) as
    ChannelProfileLookupResponse | undefined;
  const user = answer?.data?.user;
  if (!user || typeof user !== 'object') return undefined;

  const avatar =
    typeof user.profileImageURL === 'string' && isTrustedAvatarUrl(user.profileImageURL)
      ? user.profileImageURL
      : undefined;
  const rawName = typeof user.displayName === 'string' ? user.displayName.trim() : '';
  const displayName = rawName.length > 0 && rawName.length <= 50 ? rawName : undefined;

  if (!avatar && !displayName) return undefined;
  return {
    ...(avatar ? { avatar } : {}),
    ...(displayName ? { displayName } : {}),
  };
}

function mergeChannelInfo(
  map: Map<string, GqlChannelInfo>,
  channel: string,
  patch: Partial<Omit<GqlChannelInfo, 'channel'>>,
): void {
  const existing = map.get(channel) ?? { channel };
  if (patch.avatar && !existing.avatar) existing.avatar = patch.avatar;
  if (patch.displayName && !existing.displayName) existing.displayName = patch.displayName;
  if (patch.subscribed === true) {
    existing.subscribed = true;
  } else if (patch.subscribed === false && existing.subscribed === undefined) {
    existing.subscribed = false;
  }
  map.set(channel, existing);
}

function inspectTokenPayload(raw: unknown, out: Map<string, GqlChannelInfo>): void {
  if (typeof raw !== 'string' || !raw) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object') return;
  const token = parsed as { channel?: unknown; hide_ads?: unknown };
  if (!isChannelName(token.channel)) return;
  // Only treat hide_ads: true as positive subscription proof; embed/PbP/anonymous tokens carry hide_ads: false.
  if (token.hide_ads === true) {
    mergeChannelInfo(out, token.channel.toLowerCase(), { subscribed: true });
  }
}

function walkGqlNode(node: unknown, out: Map<string, GqlChannelInfo>, depth: number): void {
  if (depth > 6 || !node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkGqlNode(item, out, depth + 1);
    return;
  }

  const record = node as Record<string, unknown>;

  if (record.streamPlaybackAccessToken && typeof record.streamPlaybackAccessToken === 'object') {
    const pat = record.streamPlaybackAccessToken as { value?: unknown };
    inspectTokenPayload(pat.value, out);
  }

  if (isChannelName(record.login)) {
    const channel = record.login.toLowerCase();
    const patch: Partial<Omit<GqlChannelInfo, 'channel'>> = {};

    if (typeof record.profileImageURL === 'string' && isTrustedAvatarUrl(record.profileImageURL)) {
      patch.avatar = record.profileImageURL;
    }
    if (typeof record.displayName === 'string') {
      const trimmed = record.displayName.trim();
      if (trimmed.length > 0 && trimmed.length <= 50) {
        patch.displayName = trimmed;
      }
    }
    if (record.self && typeof record.self === 'object' && 'subscriptionBenefit' in record.self) {
      const benefit = (record.self as { subscriptionBenefit?: unknown }).subscriptionBenefit;
      patch.subscribed = Boolean(benefit && typeof benefit === 'object');
    }

    if (
      patch.avatar !== undefined ||
      patch.displayName !== undefined ||
      patch.subscribed !== undefined
    ) {
      mergeChannelInfo(out, channel, patch);
    }
  }

  for (const key of [
    'data',
    'user',
    'channel',
    'channelOwner',
    'broadcaster',
    'owner',
    'video',
    'stream',
  ]) {
    if (key in record) {
      walkGqlNode(record[key], out, depth + 1);
    }
  }
}

export function inspectGqlResponse(payload: unknown): GqlChannelInfo[] {
  const found = new Map<string, GqlChannelInfo>();
  walkGqlNode(payload, found, 0);
  return [...found.values()];
}
