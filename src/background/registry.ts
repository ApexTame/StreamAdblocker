import { isTrustedKickAvatarUrl } from '../platforms/Kick/channel.ts';
import { isTrustedPeacockAvatarUrl } from '../platforms/Peacock/channel.ts';
import { isTrustedAvatarUrl as isTrustedTwitchAvatarUrl } from '../platforms/Twitch/channel.ts';
import { isTrustedYouTubeAvatarUrl } from '../platforms/YouTube/channel.ts';
import type { PlatformId } from '../shared/platforms.ts';
import { usesBannerStyles, type AllowListIndex, type Settings } from '../shared/settings.ts';

interface ScriptEntry {
  enabled: boolean;
  definition: chrome.scripting.RegisteredContentScript;
}

export interface PlatformHandler {
  id: PlatformId;
  matches: string[];
  maxNameLength: number;
  isTrustedAvatar: (url: string) => boolean;
  isActive: (settings: Settings, includeDisplay?: boolean) => boolean;
  isWhitelisted: (settings: Settings, channel?: string) => boolean;
}

// Only the background keeps the sets used to deduplicate lists. Edits replace the list,
// so a pending badge read or a rolled-back save still sees its own membership.
export const badgeLists: AllowListIndex = new WeakMap();

function isAllowed(list: readonly string[], key?: string): boolean {
  if (!key || !list.length) return false;
  return badgeLists.get(list)?.has(key) ?? list.includes(key);
}

export const PLATFORM_REGISTRY: Record<PlatformId, PlatformHandler> = {
  twitch: {
    id: 'twitch',
    matches: ['https://*.twitch.tv/*'],
    maxNameLength: 50,
    isTrustedAvatar: isTrustedTwitchAvatarUrl,
    isActive: (settings, includeDisplay = true) =>
      settings.platforms.twitch &&
      (includeDisplay ? settings.stream || settings.display : settings.stream),
    isWhitelisted: (settings, channel) => isAllowed(settings.whitelist, channel),
  },
  kick: {
    id: 'kick',
    matches: ['https://*.kick.com/*'],
    maxNameLength: 100,
    isTrustedAvatar: isTrustedKickAvatarUrl,
    isActive(settings) {
      if (!settings.platforms.kick) return false;
      const { live, vod, endStream, banners } = settings.kick;
      return live || vod || endStream || banners;
    },
    isWhitelisted: (settings, channel) => isAllowed(settings.kick.whitelist, channel),
  },
  peacock: {
    id: 'peacock',
    matches: ['https://*.peacocktv.com/*'],
    maxNameLength: 100,
    isTrustedAvatar: isTrustedPeacockAvatarUrl,
    isActive: (settings) =>
      settings.platforms.peacock && (settings.peacock.vod || settings.peacock.live),
    isWhitelisted: () => false,
  },
  youtube: {
    id: 'youtube',
    matches: ['https://*.youtube.com/*', 'https://*.youtube-nocookie.com/*'],
    maxNameLength: 100,
    isTrustedAvatar: isTrustedYouTubeAvatarUrl,
    isActive: (settings) =>
      settings.platforms.youtube && (settings.youtube.video || settings.youtube.banners),
    isWhitelisted: (settings, creatorId) => isAllowed(settings.youtube.whitelist, creatorId),
  },
};

export const PLATFORM_HANDLERS: readonly PlatformHandler[] = Object.values(PLATFORM_REGISTRY);

export function platformScripts(handler: PlatformHandler, settings: Settings): ScriptEntry[] {
  const { id, matches } = handler;
  const base = { matches, allFrames: true, runAt: 'document_start' } as const;
  const scripts: ScriptEntry[] = [
    {
      // The Twitch bridge must also be able to pause display-only filtering.
      enabled: handler.isActive(settings),
      definition: {
        ...base,
        id: id === 'twitch' ? 'bridge' : id + '-bridge',
        js: [`content/${id}-bridge.js`],
      },
    },
    {
      enabled: handler.isActive(settings, false),
      definition: {
        ...base,
        id: id === 'twitch' ? 'stream' : id + '-page',
        js: [`content/${id}-page.js`],
        world: 'MAIN',
      },
    },
  ];
  const banners = usesBannerStyles(settings, id);
  if (banners !== undefined) {
    scripts.push({
      enabled: banners,
      definition: {
        ...base,
        id: id === 'twitch' ? 'display' : id + '-display',
        css: [`assets/${id}.css`],
      },
    });
  }
  return scripts;
}
