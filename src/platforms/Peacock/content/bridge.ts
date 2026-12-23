import { api } from '../../../shared/api.ts';
import {
  createIdleTimer,
  createSettingsWatcher,
  reportTabBadge,
  watchNavigation,
} from '../../../shared/bridge.ts';
import { isActivity, type BlockSource } from '../../../shared/types.ts';
import { isTrustedPeacockAvatarUrl, peacockAssetFromUrl } from '../channel.ts';

interface PeacockTabStats {
  channel: string | undefined;
  state: 'ready' | 'blocking';
  source: BlockSource | undefined;
  blocked: number;
}

const fresh = (channel?: string): PeacockTabStats => ({
  channel,
  state: 'ready',
  source: undefined,
  blocked: 0,
});

let stats: PeacockTabStats = fresh(peacockAssetFromUrl(location.href));

const reportBadge = (delta = 0) =>
  reportTabBadge({ blocked: stats.blocked, delta, state: stats.state });

const idle = createIdleTimer(6_000, () => {
  if (stats.state !== 'ready') {
    stats.state = 'ready';
    stats.source = undefined;
    reportBadge(0);
  }
});

reportBadge(0);

function syncAsset(): string | undefined {
  const asset = peacockAssetFromUrl(location.href);
  if (stats.channel !== asset) {
    idle.cancel();
    stats = fresh(asset);
    reportBadge(0);
  }
  return asset;
}

const settingsWatcher = createSettingsWatcher((settings) => {
  syncAsset();
  const active = settings.platforms.peacock;
  window.postMessage(
    {
      peacockAdblockerSettings: {
        vod: active && settings.peacock.vod,
        live: active && settings.peacock.live,
      },
    },
    location.origin,
  );
});

watchNavigation(syncAsset, reportBadge);

window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== location.origin || !event.data) return;

  if (event.data.peacockAdblockerGetSettings === true) {
    settingsWatcher.pushCached();
    return;
  }

  const activity = event.data.peacockAdblockerActivity;
  if (!isActivity(activity)) return;
  syncAsset();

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
  const asset = syncAsset();
  reply({ ...stats, backups: 0, adPlaying: false, ...readPeacockTitleInfo(asset) });
});
