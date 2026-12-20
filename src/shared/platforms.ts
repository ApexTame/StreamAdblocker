export type PlatformId = 'twitch' | 'kick' | 'peacock' | 'youtube';

export interface PlatformInfo {
  id: PlatformId;
  name: string;
}

export const PLATFORMS: readonly PlatformInfo[] = [
  { id: 'twitch', name: 'Twitch' },
  { id: 'kick', name: 'Kick' },
  { id: 'peacock', name: 'Peacock' },
  { id: 'youtube', name: 'YouTube' },
];

export function getPlatformInfo(id: PlatformId): PlatformInfo {
  return PLATFORMS.find((platform) => platform.id === id) ?? PLATFORMS[0]!;
}
