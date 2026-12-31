import { setBounded } from './bounded.ts';

export interface ChannelProfile {
  avatar?: string;
  displayName?: string;
}

export function createChannelProfiles({
  current,
  load,
  limit,
  retryMs,
}: {
  current: () => string | undefined;
  load: (channel: string) => Promise<ChannelProfile | undefined>;
  limit: number;
  retryMs: number;
}) {
  const profiles = new Map<string, ChannelProfile>();
  const pending = new Map<string, Promise<void>>();
  const retryAt = new Map<string, number>();

  function merge(channel: string, avatar?: string, displayName?: string): ChannelProfile {
    const profile = profiles.get(channel) ?? {};
    if (
      (avatar && avatar !== profile.avatar) ||
      (displayName && displayName !== profile.displayName)
    ) {
      if (avatar) profile.avatar = avatar;
      if (displayName) profile.displayName = displayName;
      setBounded(profiles, channel, profile, limit, current());
    }
    return profile;
  }

  function refresh(field: keyof ChannelProfile = 'avatar'): Promise<void> | undefined {
    const channel = current();
    if (!channel || profiles.get(channel)?.[field] || (retryAt.get(channel) ?? 0) > Date.now())
      return;
    const existing = pending.get(channel);
    if (existing) return existing;

    const request = load(channel)
      .then((profile) => {
        if (profile) merge(channel, profile.avatar, profile.displayName);
      })
      .catch(() => undefined)
      .finally(() => {
        pending.delete(channel);
        const cached = profiles.get(channel);
        if (!cached?.avatar || !cached.displayName) {
          setBounded(retryAt, channel, Date.now() + retryMs, limit, current());
        }
      });
    pending.set(channel, request);
    return request;
  }

  return { get: (channel: string) => profiles.get(channel), merge, refresh };
}
