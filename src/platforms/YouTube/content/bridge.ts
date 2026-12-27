import { cleanYouTubeTabTitle } from '../../../api/YouTube/profile.ts';
import { createCardNotification } from '../../../shared/cardNotification.ts';
import { setBounded } from '../../../shared/bounded.ts';
import {
  allowChannelRequests,
  createSettingsWatcher,
  createTabTracker,
  reportTabBadge,
  serveStatus,
  watchNavigation,
} from '../../../shared/bridge.ts';
import { isRecord } from '../../../shared/record.ts';
import { isActivity, sanitizeSavedSec } from '../../../shared/types.ts';
import { isTrustedYouTubeAvatarUrl, isYouTubeCreatorId, youtubeIdFromUrl } from '../channel.ts';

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

const knownAuthors = new Map<string, string>();
const knownCreators = new Map<string, string>();
let allowedCreators: readonly string[] = [];

const card = createCardNotification();
const tracker = createTabTracker(
  () => youtubeIdFromUrl(location.href),
  ({ channel, blocked, state }, delta, savedSec) => {
    const creatorId = channel ? knownCreators.get(channel) : undefined;
    card.update(blocked, delta);
    allowChannelRequests(creatorId !== undefined && allowedCreators.includes(creatorId));
    reportTabBadge({
      blocked,
      delta,
      ...(savedSec > 0 ? { savedSec } : {}),
      state,
      creatorId,
    });
  },
);
tracker.report();

function currentCreator(): string | undefined {
  const { channel } = tracker.current();
  return channel ? knownCreators.get(channel) : undefined;
}

const settingsWatcher = createSettingsWatcher(
  'youtube',
  (settings, paused) => {
    tracker.sync();
    const active = settings.platforms.youtube;
    const creatorId = currentCreator();
    const wasAllowed = creatorId !== undefined && allowedCreators.includes(creatorId);
    allowedCreators = settings.youtube.whitelist;
    if (creatorId && allowedCreators.includes(creatorId) !== wasAllowed) tracker.report();
    const video = active && settings.youtube.video;
    const banners = active && settings.youtube.banners;
    card.setEnabled(settings.youtube.indicator && !paused && (video || banners));
    window.postMessage(
      {
        youtubeAdblockerSettings: {
          paused,
          video,
          banners,
          whitelist: settings.youtube.whitelist,
        },
      },
      location.origin,
    );
  },
  tracker.report,
);

watchNavigation(tracker.sync, tracker.report);
document.addEventListener('yt-navigate-finish', tracker.sync);

window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== location.origin || !isRecord(event.data)) return;

  if (event.data.youtubeAdblockerGetSettings === true) {
    settingsWatcher.pushCached();
    return;
  }

  const profile = event.data.youtubeAdblockerProfile;
  if (
    isRecord(profile) &&
    typeof profile.id === 'string' &&
    /^[a-zA-Z0-9_-]{6,32}$/.test(profile.id)
  ) {
    const channel = tracker.sync();
    const trimmed = typeof profile.displayName === 'string' ? profile.displayName.trim() : '';
    if (trimmed && trimmed.length <= 100) {
      setBounded(knownAuthors, profile.id, trimmed, 64, channel);
    }
    if (isYouTubeCreatorId(profile.creatorId)) {
      const isNew = knownCreators.get(profile.id) !== profile.creatorId;
      setBounded(knownCreators, profile.id, profile.creatorId, 64, channel);
      if (isNew && profile.id === channel) {
        tracker.report();
      }
    }
    return;
  }

  const timeSaved = event.data.youtubeAdblockerTimeSaved;
  if (
    isRecord(timeSaved) &&
    (timeSaved.source === 'video' || timeSaved.source === 'banners') &&
    timeSaved.id === (tracker.sync() ?? 'youtube')
  ) {
    tracker.addSavedTime(sanitizeSavedSec(timeSaved.savedSec));
    return;
  }

  const activity = event.data.youtubeAdblockerActivity;
  if (
    !isActivity(activity) ||
    activity.state !== 'blocking' ||
    (activity.source !== 'video' && activity.source !== 'banners') ||
    activity.id !== (tracker.sync() ?? 'youtube')
  )
    return;
  tracker.record(activity);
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

serveStatus(() => {
  const id = tracker.sync();
  return {
    ...tracker.current(),
    creatorId: currentCreator(),
    adPlaying: false,
    ...readYouTubeChannelInfo(id),
  };
}, settingsWatcher.hooked);
