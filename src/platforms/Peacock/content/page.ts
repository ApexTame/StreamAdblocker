import { savePageCache } from '../../../shared/pageCache.ts';
import { readPauseHint } from '../../../shared/pause.ts';
import { asRecord, isRecord } from '../../../shared/record.ts';
import type { Activity } from '../../../shared/types.ts';
import { peacockAssetFromUrl } from '../channel.ts';
import { installPeacockCvsdkHook } from '../playback/cvsdkHook.ts';
import { installPeacockNetworkHook } from '../playback/networkHook.ts';
import type { PeacockBlockEvent, PeacockRuntimeConfig } from '../playback/types.ts';

const PAGE_GUARD = Symbol.for('streamAdblocker.peacockPage.v1');
const CONFIG_CACHE_KEY = 'ta_peacock_settings_cache';

const DEFAULT_CONFIG = { vod: true, live: true };
const PAUSED_CONFIG = { vod: false, live: false };

function readConfig(value: unknown): PeacockRuntimeConfig | undefined {
  const config = asRecord(value);
  if (typeof config?.vod !== 'boolean' || typeof config.live !== 'boolean') return undefined;
  return { vod: config.vod, live: config.live };
}

function readCachedConfig(): PeacockRuntimeConfig {
  try {
    const raw = window.localStorage.getItem(CONFIG_CACHE_KEY);
    return raw ? (readConfig(JSON.parse(raw)) ?? DEFAULT_CONFIG) : DEFAULT_CONFIG;
  } catch {
    return DEFAULT_CONFIG;
  }
}

function installPeacockPage(): void {
  const state = {
    config: readCachedConfig(),
    paused: readPauseHint() > 0,
    lastTitle: '',
    lastReportedAt: { vod: -Infinity, live: -Infinity },
  };

  function reportBlocked(event: PeacockBlockEvent): void {
    if (state.lastTitle !== location.pathname) {
      state.lastTitle = location.pathname;
      state.lastReportedAt = { vod: -Infinity, live: -Infinity };
    }
    const now = performance.now();
    // Deduplicate simultaneous OVP playout + CVSDK adsDisabled hits for the same playback start.
    if (now - state.lastReportedAt[event.source] < 3_000) return;
    state.lastReportedAt[event.source] = now;

    const activity: Activity = {
      id: peacockAssetFromUrl(location.href) ?? 'peacock',
      state: 'blocking',
      source: event.source,
    };
    window.postMessage(
      { peacockAdblockerActivity: activity, path: location.pathname },
      location.origin,
    );
  }

  const hookContext = {
    getConfig: () => (state.paused ? PAUSED_CONFIG : state.config),
    onBlocked: reportBlocked,
  };

  installPeacockCvsdkHook(hookContext);
  installPeacockNetworkHook(hookContext);

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin || !isRecord(event.data)) {
      return;
    }
    const next = asRecord(event.data.peacockAdblockerSettings);
    if (typeof next?.paused !== 'boolean') return;
    const config = readConfig(next);
    if (!config) return;
    state.paused = next.paused;
    state.config = config;
    savePageCache(CONFIG_CACHE_KEY, config);
  });

  window.postMessage({ peacockAdblockerGetSettings: true }, location.origin);
}

const peacockScope = window as unknown as Record<symbol, boolean | undefined>;
if (!peacockScope[PAGE_GUARD]) {
  peacockScope[PAGE_GUARD] = true;
  installPeacockPage();
}
