import { extractYouTubePlayerProfile } from '../../../api/YouTube/profile.ts';
import { setBounded } from '../../../shared/bounded.ts';
import { savePageCache } from '../../../shared/pageCache.ts';
import { readPauseHint } from '../../../shared/pause.ts';
import { asRecord, isRecord } from '../../../shared/record.ts';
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

const DEFAULT_CONFIG = { video: true, banners: true };
const PAUSED_CONFIG = { video: false, banners: false };

function readCachedConfig(): YouTubeRuntimeConfig {
  try {
    const raw = window.localStorage.getItem(CONFIG_CACHE_KEY);
    if (!raw) return DEFAULT_CONFIG;
    const parsed = asRecord(JSON.parse(raw));
    return {
      video: typeof parsed?.video === 'boolean' ? parsed.video : DEFAULT_CONFIG.video,
      banners: typeof parsed?.banners === 'boolean' ? parsed.banners : DEFAULT_CONFIG.banners,
    };
  } catch {
    return DEFAULT_CONFIG;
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
    reportedId: '',
    reportedAt: { video: -Infinity, banners: -Infinity },
  };

  function reportBlocked(event: YouTubeBlockEvent): void {
    if (state.paused || !state.config[event.source]) return;
    const id = youtubeIdFromUrl(location.href) ?? 'youtube';
    const now = performance.now();
    const savedSec = event.savedSec && event.savedSec > 0 ? event.savedSec : undefined;
    // Deduplicate simultaneous player JSON prune + ad-request blocks for the same video load.
    if (state.reportedId !== id) {
      state.reportedId = id;
      state.reportedAt = { video: -Infinity, banners: -Infinity };
    }
    const withinDedup = now - state.reportedAt[event.source] < 2_500;
    if (withinDedup || event.timeOnly) {
      if (savedSec !== undefined) {
        window.postMessage(
          { youtubeAdblockerTimeSaved: { id, source: event.source, savedSec } },
          location.origin,
        );
      }
      return;
    }
    state.reportedAt[event.source] = now;

    const activity: Activity = {
      id,
      state: 'blocking',
      source: event.source,
      ...(event.adType ? { adType: event.adType } : {}),
      ...(savedSec !== undefined ? { savedSec } : {}),
    };
    window.postMessage({ youtubeAdblockerActivity: activity }, location.origin);
  }

  const creators = new Map<string, string>();

  function readProfile(payload: unknown) {
    const profile = extractYouTubePlayerProfile(payload);
    if (profile?.creatorId) setBounded(creators, profile.id, profile.creatorId, 64);
    return profile;
  }

  const hookContext: YouTubeHookContext = {
    getConfig: () => (state.paused ? PAUSED_CONFIG : state.config),
    allowsAds: (payload) => {
      if (state.allowedCreators.size === 0) return false;
      const creatorId = readProfile(payload)?.creatorId;
      return creatorId !== undefined && state.allowedCreators.has(creatorId);
    },
    hasAllowedCreators: () => state.allowedCreators.size > 0,
    isVideoAllowed: (videoId) => {
      const creatorId = videoId === undefined ? undefined : creators.get(videoId);
      return creatorId !== undefined && state.allowedCreators.has(creatorId);
    },
    adFreeVideos: new Set(),
    activeVideoId: () => youtubeIdFromUrl(location.href),
    creditedAdIds: new Set(),
    onBlocked: reportBlocked,
    onProfile: (payload) => {
      const profile = readProfile(payload);
      if (profile) window.postMessage({ youtubeAdblockerProfile: profile }, location.origin);
    },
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
  const shield = location.pathname.startsWith('/live_chat')
    ? undefined
    : startYouTubePlayerShield(hookContext);
  if (shield) {
    window.addEventListener('pagehide', (event) => {
      if (!event.persisted) shield.stop();
    });
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin || !isRecord(event.data))
      return;
    const next = event.data.youtubeAdblockerSettings;
    if (
      !isRecord(next) ||
      typeof next.paused !== 'boolean' ||
      typeof next.video !== 'boolean' ||
      typeof next.banners !== 'boolean' ||
      !Array.isArray(next.whitelist) ||
      !next.whitelist.every(isYouTubeCreatorId)
    )
      return;
    const allowed = new Set(next.whitelist);
    // Allowing a creator mid-video applies from the next load instead of restarting it.
    if (
      state.settingsReceived &&
      (allowed.size !== state.allowedCreators.size ||
        next.whitelist.some((id) => !state.allowedCreators.has(id)))
    ) {
      hookContext.adFreeVideos.clear();
    }
    state.allowedCreators = allowed;
    state.settingsReceived = true;
    const previous = hookContext.getConfig();
    state.paused = next.paused;
    state.config = { video: next.video, banners: next.banners };
    const current = hookContext.getConfig();
    if (!current.video) state.recoveryMode = undefined;
    if (previous.video !== current.video || previous.banners !== current.banners) shield?.refresh();
    savePageCache(CONFIG_CACHE_KEY, state.config);
  });

  window.postMessage({ youtubeAdblockerGetSettings: true }, location.origin);
}

const youtubeScope = window as unknown as Record<symbol, boolean | undefined>;
if (!youtubeScope[PAGE_GUARD]) {
  youtubeScope[PAGE_GUARD] = true;
  installYouTubePage();
}
