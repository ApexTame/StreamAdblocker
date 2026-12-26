import { extractYouTubePlayerProfile } from '../../../api/YouTube/profile.ts';
import { setBounded } from '../../../shared/bounded.ts';
import { savePageCache } from '../../../shared/pageCache.ts';
import { readPauseHint } from '../../../shared/pause.ts';
import type { Activity } from '../../../shared/types.ts';
import { isYouTubeCreatorId, youtubeIdFromUrl } from '../channel.ts';
import { installYouTubeInitialDataHook } from '../playback/initialDataHook.ts';
import { installYouTubeNetworkHook } from '../playback/networkHook.ts';
import { startYouTubePlayerShield } from '../playback/playerShield.ts';
import type {
  YouTubeBlockEvent,
  YouTubeHookContext,
  YouTubeRecoveryMode,
  YouTubeRuntimeConfig,
} from '../playback/types.ts';

const PAGE_GUARD = Symbol.for('streamAdblocker.youtubePage.v1');
const CONFIG_CACHE_KEY = 'ta_youtube_settings_cache';

const DEFAULT_CONFIG: YouTubeRuntimeConfig = {
  video: true,
  banners: true,
};

const PAUSED_CONFIG: YouTubeRuntimeConfig = {
  video: false,
  banners: false,
};

function readCachedConfig(): YouTubeRuntimeConfig {
  try {
    const raw = window.localStorage.getItem(CONFIG_CACHE_KEY);
    if (!raw) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(raw) as Partial<YouTubeRuntimeConfig>;
    return {
      video: typeof parsed.video === 'boolean' ? parsed.video : DEFAULT_CONFIG.video,
      banners: typeof parsed.banners === 'boolean' ? parsed.banners : DEFAULT_CONFIG.banners,
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function installYouTubePage(): void {
  const state = {
    config: readCachedConfig(),
    paused: readPauseHint() > 0,
    recoveryMode: undefined as YouTubeRecoveryMode | undefined,
    initialAdVideoId: undefined as string | undefined,
    allowedCreators: new Set<string>(),
    settingsReceived: false,
    lastReportedKey: '',
    lastReportedAt: 0,
  };

  function reportBlocked(event: YouTubeBlockEvent): void {
    const id = youtubeIdFromUrl(location.href) ?? 'youtube';
    const key = `${id}:${event.source}`;
    const now = performance.now();
    // Deduplicate simultaneous player JSON prune + ad-request blocks for the same video load.
    if (key === state.lastReportedKey && now - state.lastReportedAt < 2_500) return;
    state.lastReportedKey = key;
    state.lastReportedAt = now;

    const activity: Activity = {
      id,
      state: 'blocking',
      source: event.source,
      ...(event.quality ? { quality: event.quality } : {}),
    };
    window.postMessage({ youtubeAdblockerActivity: activity }, location.origin);
  }

  const creators = new Map<string, string>();

  function reportProfile(payload: unknown): void {
    const profile = extractYouTubePlayerProfile(payload);
    if (!profile) return;
    if (profile.creatorId) setBounded(creators, profile.id, profile.creatorId, 64);
    window.postMessage({ youtubeAdblockerProfile: profile }, location.origin);
  }

  const hookContext: YouTubeHookContext = {
    getConfig: () => (state.paused ? PAUSED_CONFIG : state.config),
    allowsAds: (payload) => {
      if (state.allowedCreators.size === 0) return false;
      const profile = extractYouTubePlayerProfile(payload);
      if (!profile?.creatorId) return false;
      setBounded(creators, profile.id, profile.creatorId, 64);
      return state.allowedCreators.has(profile.creatorId);
    },
    hasAllowedCreators: () => state.allowedCreators.size > 0,
    isVideoAllowed: (videoId) => {
      const creatorId = videoId === undefined ? undefined : creators.get(videoId);
      return creatorId !== undefined && state.allowedCreators.has(creatorId);
    },
    adFreeVideos: new Set(),
    onBlocked: reportBlocked,
    onProfile: reportProfile,
    getRecoveryMode: () => state.recoveryMode,
    setRecoveryMode: (mode: YouTubeRecoveryMode | undefined) => {
      state.recoveryMode = mode;
    },
    getInitialAdVideoId: () => state.initialAdVideoId,
    setInitialAdVideoId: (videoId: string) => {
      state.initialAdVideoId = videoId;
    },
  };

  installYouTubeInitialDataHook(hookContext);
  installYouTubeNetworkHook(hookContext);
  // Live chat frames never hold a player but add messages constantly.
  if (!location.pathname.startsWith('/live_chat')) {
    const stopShield = startYouTubePlayerShield(hookContext);
    window.addEventListener('pagehide', (event) => {
      // The browser may show a page it keeps in memory again, and then blocking has to go on.
      if (!event.persisted) stopShield();
    });
  }

  function applyIncomingSettings(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) return;
    const next = raw as Partial<YouTubeRuntimeConfig> & {
      whitelist?: unknown;
      paused?: unknown;
    };
    state.paused = next.paused === true;
    if (Array.isArray(next.whitelist)) {
      const allowed = new Set(next.whitelist.filter(isYouTubeCreatorId));
      // Allowing a creator mid-video applies from the next load instead of restarting it.
      if (state.settingsReceived && allowed.size !== state.allowedCreators.size) {
        hookContext.adFreeVideos.clear();
      }
      state.allowedCreators = allowed;
      state.settingsReceived = true;
    }
    state.config = {
      video: typeof next.video === 'boolean' ? next.video : state.config.video,
      banners: typeof next.banners === 'boolean' ? next.banners : state.config.banners,
    };
    if (state.paused || !state.config.video) state.recoveryMode = undefined;
    savePageCache(CONFIG_CACHE_KEY, state.config);
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin || !event.data) return;
    if ('youtubeAdblockerSettings' in event.data) {
      applyIncomingSettings(event.data.youtubeAdblockerSettings);
    }
  });

  window.postMessage({ youtubeAdblockerGetSettings: true }, location.origin);
}

const youtubeScope = window as unknown as Record<symbol, boolean | undefined>;
if (!youtubeScope[PAGE_GUARD]) {
  youtubeScope[PAGE_GUARD] = true;
  installYouTubePage();
}
