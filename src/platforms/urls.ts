import type { PlatformId } from '../shared/platforms.ts';
import { isKickUrl, kickChannelFromUrl } from './Kick/channel.ts';
import { isPeacockUrl, peacockAssetFromUrl } from './Peacock/channel.ts';
import { channelFromUrl as twitchChannelFromUrl, isTwitchUrl } from './Twitch/channel.ts';
import { isYouTubeUrl, youtubeIdFromUrl } from './YouTube/channel.ts';

const CHANNEL_READERS: Record<PlatformId, (url: string) => string | undefined> = {
  twitch: twitchChannelFromUrl,
  kick: kickChannelFromUrl,
  peacock: peacockAssetFromUrl,
  youtube: youtubeIdFromUrl,
};

export function platformFromUrl(url: string): PlatformId | undefined {
  if (isTwitchUrl(url)) return 'twitch';
  if (isKickUrl(url)) return 'kick';
  if (isPeacockUrl(url)) return 'peacock';
  if (isYouTubeUrl(url)) return 'youtube';
  return undefined;
}

/** The Twitch or Kick channel, Peacock title, or YouTube video that a URL points to. */
export function channelFromUrl(platform: PlatformId, url: string): string | undefined {
  return CHANNEL_READERS[platform](url);
}
