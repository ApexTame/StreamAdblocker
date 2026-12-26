import { api } from '../../../shared/api.ts';
import {
  createSettingsWatcher,
  createTabTracker,
  reportTabBadge,
  watchNavigation,
} from '../../../shared/bridge.ts';
import { isActivity } from '../../../shared/types.ts';
import { isTrustedPeacockAvatarUrl, peacockAssetFromUrl } from '../channel.ts';

const tracker = createTabTracker(
  () => peacockAssetFromUrl(location.href),
  ({ blocked, state }, delta) => reportTabBadge({ blocked, delta, state }),
);
tracker.report();

const settingsWatcher = createSettingsWatcher(
  'peacock',
  (settings, paused) => {
    tracker.sync();
    const active = settings.platforms.peacock;
    window.postMessage(
      {
        peacockAdblockerSettings: {
          paused,
          vod: active && settings.peacock.vod,
          live: active && settings.peacock.live,
        },
      },
      location.origin,
    );
  },
  tracker.report,
);

watchNavigation(tracker.sync, tracker.report);

window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== location.origin || !event.data) return;

  if (event.data.peacockAdblockerGetSettings === true) {
    settingsWatcher.pushCached();
    return;
  }

  const activity = event.data.peacockAdblockerActivity;
  if (!isActivity(activity)) return;
  tracker.sync();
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

api.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== api.runtime.id || message?.type !== 'counters') return;
  const asset = tracker.sync();
  reply({ ...tracker.current(), backups: 0, adPlaying: false, ...readPeacockTitleInfo(asset) });
});
