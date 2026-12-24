import {
  isKickUrl,
  isTrustedKickAvatarUrl,
  kickChannelFromUrl,
} from '../platforms/Kick/channel.ts';
import {
  isPeacockUrl,
  isTrustedPeacockAvatarUrl,
  peacockAssetFromUrl,
} from '../platforms/Peacock/channel.ts';
import {
  channelFromUrl as twitchChannelFromUrl,
  isTrustedAvatarUrl as isTrustedTwitchAvatarUrl,
  isTwitchUrl,
} from '../platforms/Twitch/channel.ts';
import {
  isTrustedYouTubeAvatarUrl,
  isYouTubeUrl,
  youtubeIdFromUrl,
} from '../platforms/YouTube/channel.ts';
import type { PlatformId } from '../shared/platforms.ts';
import type { Settings } from '../shared/settings.ts';

interface ScriptEntry {
  enabled: boolean;
  definition: chrome.scripting.RegisteredContentScript;
}

export interface PlatformHandler {
  id: PlatformId;
  urlPattern: string;
  maxNameLength: number;
  matchesUrl: (url: string) => boolean;
  channelFromUrl: (url: string) => string | undefined;
  isTrustedAvatar: (url: string) => boolean;
  isActive: (settings: Settings, includeDisplay?: boolean) => boolean;
  isWhitelisted: (settings: Settings, channel?: string) => boolean;
  scripts: (settings: Settings) => ScriptEntry[];
}

export const PLATFORM_REGISTRY: Record<PlatformId, PlatformHandler> = {
  twitch: {
    id: 'twitch',
    urlPattern: 'https://*.twitch.tv/*',
    maxNameLength: 50,
    matchesUrl: isTwitchUrl,
    channelFromUrl: twitchChannelFromUrl,
    isTrustedAvatar: isTrustedTwitchAvatarUrl,
    isActive: (settings, includeDisplay = true) =>
      settings.platforms.twitch &&
      (includeDisplay ? settings.stream || settings.display : settings.stream),
    isWhitelisted: (settings, channel) => Boolean(channel && settings.whitelist.includes(channel)),
    scripts(settings) {
      const stream = settings.platforms.twitch && settings.stream;
      const display = settings.platforms.twitch && settings.display;
      return (['bridge', 'stream', 'display', 'indicator'] as const).map((id) => ({
        enabled: id === 'display' ? display : stream && (id !== 'indicator' || settings.indicator),
        definition: {
          id,
          matches: ['https://*.twitch.tv/*'],
          allFrames: true,
          runAt: 'document_start',
          ...(id === 'bridge' ? { js: ['bridge.js'] } : { css: [`${id}.css`] }),
          ...(id === 'stream' ? { js: ['page.js'], world: 'MAIN' as const } : {}),
        },
      }));
    },
  },
  kick: {
    id: 'kick',
    urlPattern: 'https://*.kick.com/*',
    maxNameLength: 100,
    matchesUrl: isKickUrl,
    channelFromUrl: kickChannelFromUrl,
    isTrustedAvatar: isTrustedKickAvatarUrl,
    isActive(settings) {
      if (!settings.platforms.kick) return false;
      const { live, vod, endStream, banners } = settings.kick;
      return live || vod || endStream || banners;
    },
    isWhitelisted: (settings, channel) =>
      Boolean(channel && settings.kick.whitelist.includes(channel)),
    scripts(settings) {
      const enabled = this.isActive(settings);
      return [
        {
          enabled,
          definition: {
            id: 'kick-bridge',
            matches: ['https://*.kick.com/*'],
            allFrames: true,
            runAt: 'document_start',
            js: ['kick-bridge.js'],
          },
        },
        {
          enabled,
          definition: {
            id: 'kick-page',
            matches: ['https://*.kick.com/*'],
            allFrames: true,
            runAt: 'document_start',
            js: ['kick-page.js'],
            world: 'MAIN',
          },
        },
      ];
    },
  },
  peacock: {
    id: 'peacock',
    urlPattern: 'https://*.peacocktv.com/*',
    maxNameLength: 100,
    matchesUrl: isPeacockUrl,
    channelFromUrl: peacockAssetFromUrl,
    isTrustedAvatar: isTrustedPeacockAvatarUrl,
    isActive: (settings) =>
      settings.platforms.peacock && (settings.peacock.vod || settings.peacock.live),
    isWhitelisted: () => false,
    scripts(settings) {
      const enabled = this.isActive(settings);
      return [
        {
          enabled,
          definition: {
            id: 'peacock-bridge',
            matches: ['https://*.peacocktv.com/*'],
            allFrames: true,
            runAt: 'document_start',
            js: ['peacock-bridge.js'],
          },
        },
        {
          enabled,
          definition: {
            id: 'peacock-page',
            matches: ['https://*.peacocktv.com/*'],
            allFrames: true,
            runAt: 'document_start',
            js: ['peacock-page.js'],
            world: 'MAIN',
          },
        },
      ];
    },
  },
  youtube: {
    id: 'youtube',
    urlPattern: 'https://*.youtube.com/*',
    maxNameLength: 100,
    matchesUrl: isYouTubeUrl,
    channelFromUrl: youtubeIdFromUrl,
    isTrustedAvatar: isTrustedYouTubeAvatarUrl,
    isActive: (settings) =>
      settings.platforms.youtube && (settings.youtube.video || settings.youtube.banners),
    isWhitelisted: (settings, creatorId) =>
      Boolean(creatorId && settings.youtube.whitelist.includes(creatorId)),
    scripts(settings) {
      const enabled = this.isActive(settings);
      const banners = settings.platforms.youtube && settings.youtube.banners;
      const matches = ['https://*.youtube.com/*', 'https://*.youtube-nocookie.com/*'];
      return [
        {
          enabled,
          definition: {
            id: 'youtube-bridge',
            matches,
            allFrames: true,
            runAt: 'document_start',
            js: ['youtube-bridge.js'],
          },
        },
        {
          enabled,
          definition: {
            id: 'youtube-page',
            matches,
            allFrames: true,
            runAt: 'document_start',
            js: ['youtube-page.js'],
            world: 'MAIN',
          },
        },
        {
          enabled: banners,
          definition: {
            id: 'youtube-display',
            matches,
            allFrames: true,
            runAt: 'document_start',
            css: ['youtube-display.css'],
          },
        },
      ];
    },
  },
};

export const PLATFORM_HANDLERS: readonly PlatformHandler[] = Object.values(PLATFORM_REGISTRY);

export function platformFromUrl(url: string): PlatformId | undefined {
  for (const handler of PLATFORM_HANDLERS) {
    if (handler.matchesUrl(url)) return handler.id;
  }
  return undefined;
}
