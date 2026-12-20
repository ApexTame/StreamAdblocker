import { api } from '../../../shared/api.ts';
import {
  createIdleTimer,
  createSettingsWatcher,
  reportTabBadge,
  watchNavigation,
} from '../../../shared/bridge.ts';
import { isActivity, type BlockSource } from '../../../shared/types.ts';
import { isTrustedYouTubeAvatarUrl, youtubeIdFromUrl } from '../channel.ts';

interface YouTubeTabStats {
  channel: string | undefined;
  state: 'ready' | 'blocking';
  source: BlockSource | undefined;
  blocked: number;
}

const fresh = (channel?: string): YouTubeTabStats => ({
  channel,
  state: 'ready',
  source: undefined,
  blocked: 0,
});

let stats: YouTubeTabStats = fresh(youtubeIdFromUrl(location.href));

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
  window.postMessage(
    {
      youtubeAdblockerSettings: {
        video: active && settings.youtube.video,
        banners: active && settings.youtube.banners,
        indicator: active && settings.youtube.video && settings.youtube.indicator,
      },
    },
    location.origin,
  );
});

watchNavigation(syncVideo);
document.addEventListener('yt-navigate-finish', syncVideo);

window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== location.origin || !event.data) return;

  if (event.data.youtubeAdblockerGetSettings === true) {
    settingsWatcher.pushCached();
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

function readYouTubeChannelInfo(id?: string): { avatar?: string; displayName?: string } {
  if (!id) return {};

  let displayName: string | undefined;
  const ownerLink = document.querySelector<HTMLElement>(
    '#owner #channel-name a, #upload-info #channel-name a, ytd-reel-player-header-renderer #channel-name a, ytd-channel-name a',
  );
  const ownerText = ownerLink?.textContent?.trim();
  if (ownerText && ownerText.length <= 100) {
    displayName = ownerText;
  }

  if (!displayName) {
    const rawTitle = document.title
      .replace(/^\(\d+\)\s*/, '')
      .replace(/\s*[-|–]\s*YouTube\s*$/i, '')
      .trim();
    if (rawTitle && rawTitle.toLowerCase() !== 'youtube' && rawTitle.length <= 100) {
      displayName = rawTitle;
    }
  }

  let avatar: string | undefined;
  for (const img of document.querySelectorAll<HTMLImageElement>(
    '#owner #avatar img, ytd-video-owner-renderer img, #channel-header-container img#img, yt-decorated-avatar-view-model img',
  )) {
    if (img.src && isTrustedYouTubeAvatarUrl(img.src)) {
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
  const id = syncVideo();
  reply({ ...stats, backups: 0, adPlaying: false, ...readYouTubeChannelInfo(id) });
});
