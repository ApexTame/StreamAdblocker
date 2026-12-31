import { isChannelName, isTrustedAvatarUrl } from '../../platforms/Twitch/channel.ts';
import type { ChannelProfile } from '../../shared/channelProfiles.ts';
import { isRecord } from '../../shared/record.ts';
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

export function readTwitchProfile(avatar: unknown, name: unknown): ChannelProfile {
  const profile: ChannelProfile = {};
  if (typeof avatar === 'string' && isTrustedAvatarUrl(avatar)) profile.avatar = avatar;
  const displayName = typeof name === 'string' ? name.trim() : '';
  if (displayName && displayName.length <= 50) profile.displayName = displayName;
  return profile;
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

  const profile = readTwitchProfile(user.profileImageURL, user.displayName);
  if (profile.avatar || profile.displayName) return profile;
}

function mergeChannelInfo(
  map: Map<string, GqlChannelInfo>,
  channel: string,
  patch: Partial<Omit<GqlChannelInfo, 'channel'>>,
): void {
  const existing = map.get(channel) ?? { channel };
  if (patch.avatar && !existing.avatar) existing.avatar = patch.avatar;
  if (patch.displayName && !existing.displayName) existing.displayName = patch.displayName;
  if (patch.subscribed !== undefined) existing.subscribed ||= patch.subscribed;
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
  if (!isRecord(parsed) || !isChannelName(parsed.channel)) return;
  // Only treat hide_ads: true as positive subscription proof; embed/PbP/anonymous tokens carry hide_ads: false.
  if (parsed.hide_ads === true) {
    mergeChannelInfo(out, parsed.channel.toLowerCase(), { subscribed: true });
  }
}

function walkGqlNode(node: unknown, out: Map<string, GqlChannelInfo>, depth: number): void {
  if (depth > 6) return;
  if (Array.isArray(node)) {
    for (const item of node) walkGqlNode(item, out, depth + 1);
    return;
  }

  if (!isRecord(node)) return;
  if (isRecord(node.streamPlaybackAccessToken)) {
    inspectTokenPayload(node.streamPlaybackAccessToken.value, out);
  }

  if (isChannelName(node.login)) {
    const channel = node.login.toLowerCase();
    const patch: Partial<GqlChannelInfo> = readTwitchProfile(
      node.profileImageURL,
      node.displayName,
    );
    if (node.self && typeof node.self === 'object' && 'subscriptionBenefit' in node.self) {
      const benefit = node.self.subscriptionBenefit;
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
    if (key in node) {
      walkGqlNode(node[key], out, depth + 1);
    }
  }
}

export function inspectGqlResponse(payload: unknown): GqlChannelInfo[] {
  const found = new Map<string, GqlChannelInfo>();
  walkGqlNode(payload, found, 0);
  return [...found.values()];
}
