import { isTrustedKickAvatarUrl } from '../platforms/Kick/channel.ts';
import { isTrustedPeacockAvatarUrl } from '../platforms/Peacock/channel.ts';
import { isTrustedAvatarUrl as isTrustedTwitchAvatarUrl } from '../platforms/Twitch/channel.ts';
import { isTrustedYouTubeAvatarUrl } from '../platforms/YouTube/channel.ts';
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
    isTrustedAvatar: isTrustedTwitchAvatarUrl,
    isActive: (settings, includeDisplay = true) =>
      settings.platforms.twitch &&
      (includeDisplay ? settings.stream || settings.display : settings.stream),
    isWhitelisted: (settings, channel) => Boolean(channel && settings.whitelist.includes(channel)),
    scripts(settings) {
      const enabled = settings.platforms.twitch && settings.stream;
      return [
        {
          // Also pauses the display styles, which stay in open pages until they reload.
          enabled: this.isActive(settings),
          definition: {
            id: 'bridge',
            matches: ['https://*.twitch.tv/*'],
            allFrames: true,
            runAt: 'document_start',
            js: ['content/twitch-bridge.js'],
          },
        },
        {
          enabled,
          definition: {
            id: 'stream',
            matches: ['https://*.twitch.tv/*'],
            allFrames: true,
            runAt: 'document_start',
            js: ['content/twitch-page.js'],
            world: 'MAIN',
          },
        },
        {
          enabled: settings.platforms.twitch && settings.display,
          definition: {
            id: 'display',
            matches: ['https://*.twitch.tv/*'],
            allFrames: true,
            runAt: 'document_start',
            css: ['assets/twitch.css'],
          },
        },
      ];
    },
  },
  kick: {
    id: 'kick',
    urlPattern: 'https://*.kick.com/*',
    maxNameLength: 100,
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
            js: ['content/kick-bridge.js'],
          },
        },
        {
          enabled,
          definition: {
            id: 'kick-page',
            matches: ['https://*.kick.com/*'],
            allFrames: true,
            runAt: 'document_start',
            js: ['content/kick-page.js'],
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
            js: ['content/peacock-bridge.js'],
          },
        },
        {
          enabled,
          definition: {
            id: 'peacock-page',
            matches: ['https://*.peacocktv.com/*'],
            allFrames: true,
            runAt: 'document_start',
            js: ['content/peacock-page.js'],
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
            js: ['content/youtube-bridge.js'],
          },
        },
        {
          enabled,
          definition: {
            id: 'youtube-page',
            matches,
            allFrames: true,
            runAt: 'document_start',
            js: ['content/youtube-page.js'],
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
            css: ['assets/youtube.css'],
          },
        },
      ];
    },
  },
};

export const PLATFORM_HANDLERS: readonly PlatformHandler[] = Object.values(PLATFORM_REGISTRY);
