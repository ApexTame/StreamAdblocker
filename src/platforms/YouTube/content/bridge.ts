import { cleanYouTubeTabTitle } from '../../../api/YouTube/profile.ts';
import { api } from '../../../shared/api.ts';
import { setBounded } from '../../../shared/bounded.ts';
import {
  createIdleTimer,
  createSettingsWatcher,
  reportTabBadge,
  watchNavigation,
} from '../../../shared/bridge.ts';
import { isActivity, type BlockSource } from '../../../shared/types.ts';
import { isTrustedYouTubeAvatarUrl, isYouTubeCreatorId, youtubeIdFromUrl } from '../channel.ts';

interface YouTubeTabStats {
  channel: string | undefined;
  state: 'ready' | 'blocking';
  source: BlockSource | undefined;
  blocked: number;
}

const OWNER_NAME_SELECTORS = [
  'ytd-watch-metadata #owner ytd-channel-name a',
  'ytd-video-owner-renderer #channel-name a',
  '#owner #channel-name a',
  '#upload-info #channel-name a',
  'ytd-reel-player-header-renderer #channel-name a',
  'ytd-watch-metadata ytd-channel-name yt-formatted-string',
  'ytd-channel-name a',
];

const OWNER_AVATAR_SELECTORS = [
  'ytd-watch-metadata #owner #avatar img',
  'ytd-video-owner-renderer #avatar img',
  '#owner #avatar img',
  'ytd-video-owner-renderer img',
  'ytd-reel-player-header-renderer img',
  '#channel-header-container img#img',
  'yt-decorated-avatar-view-model img',
];

const fresh = (channel?: string): YouTubeTabStats => ({
  channel,
  state: 'ready',
  source: undefined,
  blocked: 0,
});

let stats: YouTubeTabStats = fresh(youtubeIdFromUrl(location.href));
const knownAuthors = new Map<string, string>();
const knownCreators = new Map<string, string>();
let allowedCreators: readonly string[] = [];

const currentCreator = () => (stats.channel ? knownCreators.get(stats.channel) : undefined);

const reportBadge = (delta = 0) => {
  const creatorId = currentCreator();
  reportTabBadge({
    blocked: stats.blocked,
    delta,
    state: stats.state,
    creatorId,
    allowRequests: creatorId !== undefined && allowedCreators.includes(creatorId),
  });
};

const idle = createIdleTimer(6_000, () => {
  if (stats.state !== 'ready') {
    stats.state = 'ready';
    stats.source = undefined;
    reportBadge(0);
  }
});

reportBadge(0);

function syncVideo(): string | undefined {
  const id = youtubeIdFromUrl(location.href);
  if (stats.channel !== id) {
    idle.cancel();
    stats = fresh(id);
    reportBadge(0);
  }
  return id;
}

const settingsWatcher = createSettingsWatcher((settings) => {
  syncVideo();
  const active = settings.platforms.youtube;
  const creatorId = currentCreator();
  const wasAllowed = creatorId !== undefined && allowedCreators.includes(creatorId);
  allowedCreators = settings.youtube.whitelist;
  if (creatorId && allowedCreators.includes(creatorId) !== wasAllowed) reportBadge(0);
  window.postMessage(
    {
      youtubeAdblockerSettings: {
        video: active && settings.youtube.video,
        banners: active && settings.youtube.banners,
        whitelist: settings.youtube.whitelist,
      },
    },
    location.origin,
  );
});

watchNavigation(syncVideo, reportBadge);
document.addEventListener('yt-navigate-finish', syncVideo);

window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== location.origin || !event.data) return;

  if (event.data.youtubeAdblockerGetSettings === true) {
    settingsWatcher.pushCached();
    return;
  }

  const profile = event.data.youtubeAdblockerProfile;
  if (
    profile &&
    typeof profile === 'object' &&
    typeof profile.id === 'string' &&
    /^[a-zA-Z0-9_-]{6,32}$/.test(profile.id)
  ) {
    syncVideo();
    const trimmed = typeof profile.displayName === 'string' ? profile.displayName.trim() : '';
    if (trimmed && trimmed.length <= 100) {
      setBounded(knownAuthors, profile.id, trimmed, 64, stats.channel);
    }
    if (isYouTubeCreatorId(profile.creatorId)) {
      const isNew = knownCreators.get(profile.id) !== profile.creatorId;
      setBounded(knownCreators, profile.id, profile.creatorId, 64, stats.channel);
      if (isNew && profile.id === stats.channel && allowedCreators.includes(profile.creatorId)) {
        reportBadge(0);
      }
    }
    return;
  }

  const activity = event.data.youtubeAdblockerActivity;
  if (!isActivity(activity)) return;
  syncVideo();

  if (activity.state === 'blocking') {
    stats.blocked += 1;
    stats.state = 'blocking';
    stats.source = activity.source;
    reportBadge(1);
    idle.arm();
  } else {
    idle.cancel();
    const changed = stats.state !== 'ready';
    stats.state = 'ready';
    stats.source = undefined;
    if (changed) reportBadge(0);
  }
});

function readYouTubeDisplayName(id: string): string | undefined {
  const cached = knownAuthors.get(id);
  if (cached) return cached;

  for (const selector of OWNER_NAME_SELECTORS) {
    for (const el of document.querySelectorAll<HTMLElement>(selector)) {
      const text = el.textContent?.trim();
      if (text && text.length <= 100) return text;
    }
  }

  const microdata = document
    .querySelector<HTMLLinkElement>('span[itemprop="author"] link[itemprop="name"]')
    ?.getAttribute('content')
    ?.trim();
  if (microdata && microdata.length <= 100) return microdata;

  return cleanYouTubeTabTitle(document.title);
}

function readYouTubeAvatar(): string | undefined {
  for (const selector of OWNER_AVATAR_SELECTORS) {
    for (const img of document.querySelectorAll<HTMLImageElement>(selector)) {
      if (img.src && isTrustedYouTubeAvatarUrl(img.src)) return img.src;
    }
  }
  return undefined;
}

function readYouTubeChannelInfo(id?: string): { avatar?: string; displayName?: string } {
  if (!id) return {};
  const displayName = readYouTubeDisplayName(id);
  const avatar = readYouTubeAvatar();
  return {
    ...(avatar ? { avatar } : {}),
    ...(displayName ? { displayName } : {}),
  };
}

api.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== api.runtime.id || message?.type !== 'counters') return;
  const id = syncVideo();
  reply({
    ...stats,
    creatorId: currentCreator(),
    backups: 0,
    adPlaying: false,
    ...readYouTubeChannelInfo(id),
  });
});
