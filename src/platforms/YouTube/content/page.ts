import { createAdShield } from '../../../shared/overlay.ts';
import type { Activity } from '../../../shared/types.ts';
import { youtubeIdFromUrl } from '../channel.ts';
import { installYouTubeInitialDataHook } from '../playback/initialDataHook.ts';
import { installYouTubeNetworkHook } from '../playback/networkHook.ts';
import { startYouTubePlayerShield } from '../playback/playerShield.ts';
import type {
  YouTubeBlockEvent,
  YouTubeRecoveryMode,
  YouTubeRuntimeConfig,
} from '../playback/types.ts';

const PAGE_GUARD = Symbol.for('streamAdblocker.youtubePage.v1');
const CONFIG_CACHE_KEY = 'ta_youtube_settings_cache';

const DEFAULT_CONFIG: YouTubeRuntimeConfig = {
  video: true,
  banners: true,
  indicator: false,
};

function readCachedConfig(): YouTubeRuntimeConfig {
  try {
    const raw = window.localStorage.getItem(CONFIG_CACHE_KEY);
    if (!raw) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(raw) as Partial<YouTubeRuntimeConfig>;
    return {
      video: typeof parsed.video === 'boolean' ? parsed.video : DEFAULT_CONFIG.video,
      banners: typeof parsed.banners === 'boolean' ? parsed.banners : DEFAULT_CONFIG.banners,
      indicator:
        typeof parsed.indicator === 'boolean' ? parsed.indicator : DEFAULT_CONFIG.indicator,
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function writeCachedConfig(config: YouTubeRuntimeConfig): void {
  try {
    window.localStorage.setItem(CONFIG_CACHE_KEY, JSON.stringify(config));
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

function installYouTubePage(): void {
  let runtimeConfig: YouTubeRuntimeConfig = readCachedConfig();
  let recoveryMode: YouTubeRecoveryMode | undefined;
  const shield = createAdShield({
    currentId: () => youtubeIdFromUrl(location.href),
    fallbackId: 'youtube',
  });
  shield.setEnabled(runtimeConfig.indicator);

  let lastReportedKey = '';
  let lastReportedAt = 0;

  function reportBlocked(event: YouTubeBlockEvent): void {
    const id = youtubeIdFromUrl(location.href) ?? 'youtube';
    const key = `${id}:${event.source}`;
    const now = performance.now();
    // Deduplicate simultaneous player JSON prune + ad-request blocks for the same video load.
    if (key === lastReportedKey && now - lastReportedAt < 2_500) return;
    lastReportedKey = key;
    lastReportedAt = now;

    const activity: Activity = {
      id,
      state: 'blocking',
      source: event.source,
      ...(event.quality ? { quality: event.quality } : {}),
    };
    if (event.source === 'video') shield.report(activity);
    window.postMessage({ youtubeAdblockerActivity: activity }, location.origin);
  }

  const hookContext = {
    getConfig: () => runtimeConfig,
    onBlocked: reportBlocked,
    getRecoveryMode: () => recoveryMode,
    setRecoveryMode: (mode: YouTubeRecoveryMode | undefined) => {
      recoveryMode = mode;
    },
  };

  installYouTubeInitialDataHook(hookContext);
  installYouTubeNetworkHook(hookContext);
  const stopShield = startYouTubePlayerShield(hookContext);

  function applyIncomingSettings(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) return;
    const next = raw as Partial<YouTubeRuntimeConfig>;
    runtimeConfig = {
      video: typeof next.video === 'boolean' ? next.video : runtimeConfig.video,
      banners: typeof next.banners === 'boolean' ? next.banners : runtimeConfig.banners,
      indicator: typeof next.indicator === 'boolean' ? next.indicator : runtimeConfig.indicator,
    };
    writeCachedConfig(runtimeConfig);
    shield.setEnabled(runtimeConfig.indicator);
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin || !event.data) return;
    if ('youtubeAdblockerSettings' in event.data) {
      applyIncomingSettings(event.data.youtubeAdblockerSettings);
    }
  });

  window.addEventListener('pagehide', () => {
    stopShield();
    shield.clear();
  });
  window.postMessage({ youtubeAdblockerGetSettings: true }, location.origin);
}

const youtubeScope = window as unknown as Record<symbol, boolean | undefined>;
if (!youtubeScope[PAGE_GUARD]) {
  youtubeScope[PAGE_GUARD] = true;
  installYouTubePage();
}
