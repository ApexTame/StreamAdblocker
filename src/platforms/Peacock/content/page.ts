import { readPauseHint } from '../../../shared/pause.ts';
import type { Activity } from '../../../shared/types.ts';
import { peacockAssetFromUrl } from '../channel.ts';
import { installPeacockCvsdkHook } from '../playback/cvsdkHook.ts';
import { installPeacockNetworkHook } from '../playback/networkHook.ts';
import type { PeacockBlockEvent, PeacockRuntimeConfig } from '../playback/types.ts';

const PAGE_GUARD = Symbol.for('streamAdblocker.peacockPage.v1');
const CONFIG_CACHE_KEY = 'ta_peacock_settings_cache';

const DEFAULT_CONFIG: PeacockRuntimeConfig = {
  vod: true,
  live: true,
};

const PAUSED_CONFIG: PeacockRuntimeConfig = {
  vod: false,
  live: false,
};

function readCachedConfig(): PeacockRuntimeConfig {
  try {
    const raw = window.localStorage.getItem(CONFIG_CACHE_KEY);
    if (!raw) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(raw) as Partial<PeacockRuntimeConfig>;
    return {
      vod: typeof parsed.vod === 'boolean' ? parsed.vod : DEFAULT_CONFIG.vod,
      live: typeof parsed.live === 'boolean' ? parsed.live : DEFAULT_CONFIG.live,
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function writeCachedConfig(config: PeacockRuntimeConfig): void {
  try {
    window.localStorage.setItem(CONFIG_CACHE_KEY, JSON.stringify(config));
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

function installPeacockPage(): void {
  const state = {
    config: readCachedConfig(),
    paused: readPauseHint() > 0,
    lastReportedKey: '',
    lastReportedAt: 0,
  };

  function reportBlocked(event: PeacockBlockEvent): void {
    const id = peacockAssetFromUrl(location.href) ?? 'peacock';
    const key = `${id}:${event.source}`;
    const now = performance.now();
    // Deduplicate simultaneous OVP playout + CVSDK adsDisabled hits for the same playback start.
    if (key === state.lastReportedKey && now - state.lastReportedAt < 3_000) return;
    state.lastReportedKey = key;
    state.lastReportedAt = now;

    const activity: Activity = {
      id,
      state: 'blocking',
      source: event.source,
      ...(event.quality ? { quality: event.quality } : {}),
    };
    window.postMessage({ peacockAdblockerActivity: activity }, location.origin);
  }

  const hookContext = {
    getConfig: () => (state.paused ? PAUSED_CONFIG : state.config),
    onBlocked: reportBlocked,
  };

  installPeacockCvsdkHook(hookContext);
  installPeacockNetworkHook(hookContext);

  function applyIncomingSettings(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) return;
    const next = raw as Partial<PeacockRuntimeConfig> & { paused?: unknown };
    state.paused = next.paused === true;
    state.config = {
      vod: typeof next.vod === 'boolean' ? next.vod : state.config.vod,
      live: typeof next.live === 'boolean' ? next.live : state.config.live,
    };
    writeCachedConfig(state.config);
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin || !event.data) return;
    if ('peacockAdblockerSettings' in event.data) {
      applyIncomingSettings(event.data.peacockAdblockerSettings);
    }
  });

  window.postMessage({ peacockAdblockerGetSettings: true }, location.origin);
}

const peacockScope = window as unknown as Record<symbol, boolean | undefined>;
if (!peacockScope[PAGE_GUARD]) {
  peacockScope[PAGE_GUARD] = true;
  installPeacockPage();
}
