import type { PeacockPlayoutKind } from '../../../api/Peacock/endpoints.ts';
import { readPageCache, savePageCache } from '../../../shared/pageCache.ts';
import { readPauseHint } from '../../../shared/pause.ts';
import { asRecord, isRecord } from '../../../shared/record.ts';
import type { Activity } from '../../../shared/types.ts';
import { peacockAssetFromUrl } from '../channel.ts';
import { installPeacockCvsdkHook } from '../playback/cvsdkHook.ts';
import { installPeacockNetworkHook } from '../playback/networkHook.ts';
import type { PeacockRuntimeConfig } from '../playback/types.ts';

const PAGE_GUARD = Symbol.for('streamAdblocker.peacockPage.v1');
const CONFIG_CACHE_KEY = 'ta_peacock_settings_cache';

const DEFAULT_CONFIG = { vod: true, live: true };
const PAUSED_CONFIG = { vod: false, live: false };

function readConfig(config: Record<string, unknown> | undefined): PeacockRuntimeConfig | undefined {
  if (typeof config?.vod !== 'boolean' || typeof config.live !== 'boolean') return undefined;
  return { vod: config.vod, live: config.live };
}

function installPeacockPage(): void {
  const state = {
    config: readConfig(readPageCache(CONFIG_CACHE_KEY)) ?? DEFAULT_CONFIG,
    paused: readPauseHint() > 0,
    lastTitle: '',
    lastReportedAt: { vod: -Infinity, live: -Infinity },
  };

  function reportBlocked(source: PeacockPlayoutKind): void {
    if (state.lastTitle !== location.pathname) {
      state.lastTitle = location.pathname;
      state.lastReportedAt = { vod: -Infinity, live: -Infinity };
    }
    const now = performance.now();
    // Deduplicate simultaneous OVP playout + CVSDK adsDisabled hits for the same playback start.
    if (now - state.lastReportedAt[source] < 3_000) return;
    state.lastReportedAt[source] = now;

    const activity: Activity = {
      id: peacockAssetFromUrl(location.href) ?? 'peacock',
      state: 'blocking',
      source,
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
