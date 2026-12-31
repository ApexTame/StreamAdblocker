import { isTrustedKickAvatarUrl } from '../platforms/Kick/channel.ts';
import { isTrustedPeacockAvatarUrl } from '../platforms/Peacock/channel.ts';
import { isTrustedAvatarUrl as isTrustedTwitchAvatarUrl } from '../platforms/Twitch/channel.ts';
import { isTrustedYouTubeAvatarUrl } from '../platforms/YouTube/channel.ts';
import { isPlatformBlocking } from '../ui/popup/options.ts';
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
}

// Only the background keeps the sets used to deduplicate lists. Edits replace the list,
// so a pending badge read or a rolled-back save still sees its own membership.
export const badgeLists: AllowListIndex = new WeakMap();

export const PLATFORM_REGISTRY: Record<PlatformId, PlatformHandler> = {
  twitch: {
    id: 'twitch',
    matches: ['https://*.twitch.tv/*'],
    maxNameLength: 50,
    isTrustedAvatar: isTrustedTwitchAvatarUrl,
  },
  kick: {
    id: 'kick',
    matches: ['https://*.kick.com/*'],
    maxNameLength: 100,
    isTrustedAvatar: isTrustedKickAvatarUrl,
  },
  peacock: {
    id: 'peacock',
    matches: ['https://*.peacocktv.com/*'],
    maxNameLength: 100,
    isTrustedAvatar: isTrustedPeacockAvatarUrl,
  },
  youtube: {
    id: 'youtube',
    matches: ['https://*.youtube.com/*', 'https://*.youtube-nocookie.com/*'],
    maxNameLength: 100,
    isTrustedAvatar: isTrustedYouTubeAvatarUrl,
  },
};

export const PLATFORM_HANDLERS: readonly PlatformHandler[] = Object.values(PLATFORM_REGISTRY);

export function platformScripts(handler: PlatformHandler, settings: Settings): ScriptEntry[] {
  const { id, matches } = handler;
  const base = { matches, allFrames: true, runAt: 'document_start' } as const;
  const scripts: ScriptEntry[] = [
    {
      // The Twitch bridge must also be able to pause display-only filtering.
      enabled: isPlatformBlocking(settings, id),
      definition: {
        ...base,
        id: id === 'twitch' ? 'bridge' : id + '-bridge',
        js: [`content/${id}-bridge.js`],
      },
    },
    {
      enabled: isPlatformBlocking(settings, id, false),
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
