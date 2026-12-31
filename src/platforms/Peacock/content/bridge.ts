import { createCardNotification } from '../../../shared/cardNotification.ts';
import {
  createSettingsWatcher,
  createTabTracker,
  reportTabBadge,
  serveStatus,
  watchNavigation,
} from '../../../shared/bridge.ts';
import { isRecord } from '../../../shared/record.ts';
import { isActivity } from '../../../shared/types.ts';
import { isTrustedPeacockAvatarUrl, peacockAssetFromUrl } from '../channel.ts';
import type { PeacockRuntimeConfig } from '../playback/types.ts';

const card = createCardNotification();
const tracker = createTabTracker(
  () => peacockAssetFromUrl(location.href),
  ({ blocked, state }, delta) => {
    card.update(blocked, delta);
    reportTabBadge({ blocked, delta, state });
  },
);
tracker.report();

let policy: (PeacockRuntimeConfig & { paused: boolean }) | undefined;

const settingsWatcher = createSettingsWatcher(
  'peacock',
  (settings, paused) => {
    tracker.sync();
    const active = settings.platforms.peacock;
    policy = { paused, vod: active && settings.peacock.vod, live: active && settings.peacock.live };
    card.setEnabled(settings.peacock.indicator && !paused && (policy.vod || policy.live));
    window.postMessage({ peacockAdblockerSettings: policy }, location.origin);
  },
  tracker.report,
);

watchNavigation(tracker.sync, tracker.report);

window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== location.origin || !isRecord(event.data)) return;

  if (event.data.peacockAdblockerGetSettings === true) {
    settingsWatcher.pushCached();
    return;
  }

  const activity = event.data.peacockAdblockerActivity;
  if (
    !isActivity(activity) ||
    activity.state !== 'blocking' ||
    (activity.source !== 'vod' && activity.source !== 'live') ||
    event.data.path !== location.pathname ||
    (policy && (policy.paused || !policy[activity.source]))
  ) {
    return;
  }
  if (activity.id !== (tracker.sync() ?? 'peacock')) return;
  tracker.record(activity);
});

function readPeacockTitleInfo(asset?: string): { avatar?: string; displayName?: string } {
  if (!asset) return {};

  let displayName: string | undefined;
  const rawTitle = document.title.replace(/\s*[-|–]\s*Peacock\s*$/i, '').trim();
  if (rawTitle && rawTitle.toLowerCase() !== 'peacock' && rawTitle.length <= 100) {
    displayName = rawTitle;
  }

  let avatar: string | undefined;
  for (const img of document.querySelectorAll<HTMLImageElement>(
    'img[src*="imageservice.disco.peacocktv.com"]',
  )) {
    if (isTrustedPeacockAvatarUrl(img.src)) {
      avatar = img.src;
      break;
    }
  }

  return {
    ...(avatar ? { avatar } : {}),
    ...(displayName ? { displayName } : {}),
  };
}

serveStatus((badgeOnly) => {
  const asset = tracker.sync();
  return {
    ...tracker.current(),
    adPlaying: false,
    ...(badgeOnly ? {} : readPeacockTitleInfo(asset)),
  };
}, settingsWatcher.hooked);
