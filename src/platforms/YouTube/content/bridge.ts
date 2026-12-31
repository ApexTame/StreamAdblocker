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
import { createWhitelistUpdate } from '../../../shared/pageSettings.ts';
import { isRecord } from '../../../shared/record.ts';
import { isActivity, sanitizeSavedSec } from '../../../shared/types.ts';
import { isTrustedYouTubeAvatarUrl, isYouTubeCreatorId, youtubeIdFromUrl } from '../channel.ts';

type OwnerSelector = [container: string, descendant: string];

const OWNER_NAME_SELECTORS: OwnerSelector[] = [
  ['#owner', 'ytd-watch-metadata :scope ytd-channel-name a'],
  ['#channel-name', 'ytd-video-owner-renderer :scope a'],
  ['#channel-name', '#owner :scope a'],
  ['#channel-name', '#upload-info :scope a'],
  ['#channel-name', 'ytd-reel-player-header-renderer :scope a'],
  ['ytd-channel-name', 'ytd-watch-metadata :scope yt-formatted-string'],
  ['ytd-channel-name', 'a'],
];

const OWNER_AVATAR_SELECTORS: OwnerSelector[] = [
  ['#owner', 'ytd-watch-metadata :scope #avatar img'],
  ['#avatar', 'ytd-video-owner-renderer :scope img'],
  ['#owner', ':scope #avatar img'],
  ['ytd-video-owner-renderer', 'img'],
  ['ytd-reel-player-header-renderer', 'img'],
  ['#channel-header-container', 'img#img'],
  ['yt-decorated-avatar-view-model', 'img'],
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

const whitelistUpdate = createWhitelistUpdate();
const settingsWatcher = createSettingsWatcher(
  'youtube',
  (settings, paused, includeList) => {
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
          ...whitelistUpdate(settings.youtube.whitelist, includeList),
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

// YouTube repeats IDs. Keep every container in document order and use item() so
// a match near the top doesn't force the browser to count the entire collection.
function* ownerElements<T extends Element>(selectors: OwnerSelector[]): Generator<T> {
  for (const [container, descendant] of selectors) {
    const roots = container.startsWith('#')
      ? document.querySelectorAll(container)
      : document.getElementsByTagName(container);
    for (let i = 0; ; i++) {
      const root = roots.item(i);
      if (!root) break;
      if (root.closest('[hidden]')) continue;
      yield* root.querySelectorAll<T>(descendant);
    }
  }
}

function readYouTubeDisplayName(id: string): string | undefined {
  const cached = knownAuthors.get(id);
  if (cached) return cached;

  for (const el of ownerElements(OWNER_NAME_SELECTORS)) {
    const text = el.textContent?.trim();
    if (text && text.length <= 100) return text;
  }

  // YouTube leaves the previous video's author metadata outside the hidden watch page.
  if (location.pathname === '/watch' || location.pathname === '/watch/') {
    for (const link of document.getElementsByTagName('link')) {
      if (!link.matches('span[itemprop="author"] link[itemprop="name"]')) continue;
      if (link.closest('[hidden]')) continue;
      const microdata = link.getAttribute('content')?.trim();
      if (microdata && microdata.length <= 100) return microdata;
      break;
    }
  }

  return cleanYouTubeTabTitle(document.title);
}

function readYouTubeAvatar(): string | undefined {
  for (const img of ownerElements<HTMLImageElement>(OWNER_AVATAR_SELECTORS)) {
    if (img.src && isTrustedYouTubeAvatarUrl(img.src)) return img.src;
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

serveStatus((badgeOnly) => {
  const id = tracker.sync();
  return {
    ...tracker.current(),
    creatorId: currentCreator(),
    adPlaying: false,
    ...(badgeOnly ? {} : readYouTubeChannelInfo(id)),
  };
}, settingsWatcher.hooked);
