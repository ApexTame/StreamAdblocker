import { isFreshLiveMaster } from '../../../api/Kick/liveSource.ts';
import { createPlayerNotification } from '../../../shared/playerNotification.ts';
import { readPageCache, savePageCache } from '../../../shared/pageCache.ts';
import { readPauseHint } from '../../../shared/pause.ts';
import { asRecord } from '../../../shared/record.ts';
import { sanitizeSavedSec, type Activity, type AdType } from '../../../shared/types.ts';
import { getKickRoute, kickChannelFromUrl, normalizeKickChannelSlug } from '../channel.ts';
import { installKickPlaybackInterceptor } from '../playback/playbackInterceptor.ts';
import {
  DISABLED_KICK_PREFERENCES,
  hasKickBlockingEnabled,
  KICK_WORKER_PROTOCOL,
  resolveKickPolicy,
  type KickAdKind,
  type KickPreferences,
  type KickWorkerSettings,
} from '../playback/types.ts';
import { startKickNativeBlocker } from '../player/nativeBlocker.ts';
import { watchReactComponents } from '../player/reactHook.ts';

declare const KICK_WORKER_SOURCE: string;

const CACHE_KEY = 'ta-kick-preferences';
const IVS_WORKER_PATTERN = /(?:amazon[-.]ivs|ivs[^/]*worker|worker[^/]*ivs)/iu;

function defaultKickPreferences(): KickPreferences {
  return {
    live: true,
    vod: true,
    endStream: true,
    banners: true,
    indicator: false,
    whitelist: [],
  };
}

function normalizePreferences(value: Record<string, unknown>): KickPreferences {
  return {
    live: value.live === true,
    vod: value.vod === true,
    endStream: value.endStream === true,
    banners: value.banners === true,
    indicator: value.indicator === true,
    whitelist: Array.isArray(value.whitelist)
      ? value.whitelist.filter((item): item is string => typeof item === 'string')
      : [],
  };
}

function readCachedPreferences(): KickPreferences {
  const parsed = readPageCache(CACHE_KEY);
  return parsed ? normalizePreferences(parsed) : defaultKickPreferences();
}

function blockingPreferencesEqual(left: KickPreferences, right: KickPreferences): boolean {
  return (
    left.live === right.live &&
    left.vod === right.vod &&
    left.endStream === right.endStream &&
    left.banners === right.banners &&
    left.whitelist.length === right.whitelist.length &&
    left.whitelist.every((channel, index) => channel === right.whitelist[index])
  );
}

let preferences = readPauseHint() > 0 ? DISABLED_KICK_PREFERENCES : readCachedPreferences();
let cancellation = new AbortController();
let playbackPath = location.pathname;
let verifiedMaster: KickWorkerSettings['verifiedMaster'];
let stopPageWatchers = (): void => {};
const notification = createPlayerNotification({
  currentId: () => kickChannelFromUrl(location.href),
});
notification.setEnabled(preferences.indicator && (preferences.live || preferences.vod));

const policy = (channel: string) => resolveKickPolicy(preferences, channel);

function reportActivity(activity: Activity): void {
  notification.report(activity);
  window.postMessage({ kickAdblockerActivity: activity }, location.origin);
}

function reportBlocked(
  kind: KickAdKind,
  channel: string,
  adType?: AdType,
  savedSec?: number,
): void {
  const duration = sanitizeSavedSec(savedSec);
  if (kind === 'live' || kind === 'vod') {
    reportActivity({
      id: channel || kickChannelFromUrl(location.href) || 'kick',
      state: 'blocking',
      source: kind,
      ...(adType ? { adType } : {}),
      ...(duration > 0 ? { savedSec: duration } : {}),
    });
  } else {
    window.postMessage(
      {
        kickAdblockerAdBlocked: {
          kind,
          channel,
          ...(kind === 'endStream' && duration > 0 ? { savedSec: duration } : {}),
        },
      },
      location.origin,
    );
  }
}

function buildWorkerSettings(): KickWorkerSettings {
  const route = getKickRoute(location.pathname, location.search, location.hostname);
  const channel = normalizeKickChannelSlug(route.channelSlug) ?? '';
  const current = policy(channel);
  const blockLiveAds = route.kind === 'channel' && !!channel && current.live;
  return {
    blockLiveAds,
    blockVodAds: current.vod,
    channel,
    ...(blockLiveAds && isFreshLiveMaster(verifiedMaster) ? { verifiedMaster } : {}),
  };
}

const NativeWorker = window.Worker;
const workers = new Set<KickPlayerWorker>();
const pendingWorkerRevokes = new Map<string, number>();

function scheduleKickBlobRevoke(url: string): void {
  const timer = window.setTimeout(() => {
    pendingWorkerRevokes.delete(url);
    URL.revokeObjectURL(url);
  }, 10_000);
  pendingWorkerRevokes.set(url, timer);
}

function flushKickBlobRevokes(): void {
  for (const [url, timer] of pendingWorkerRevokes) {
    window.clearTimeout(timer);
    URL.revokeObjectURL(url);
  }
  pendingWorkerRevokes.clear();
}

class KickPlayerWorker extends NativeWorker {
  private lastConfiguration = '';
  private lastPath = location.pathname;

  constructor(source: string | URL, options?: WorkerOptions) {
    const entry = new URL(String(source), location.href).href;
    if (!IVS_WORKER_PATTERN.test(entry)) {
      super(source, options);
      return;
    }

    const initial = buildWorkerSettings();
    const isModule = options?.type === 'module';
    const bootstrap = `self.__TA_KICK_INIT__=${JSON.stringify({ entry, settings: initial, isModule })};\n${KICK_WORKER_SOURCE}`;
    const objectUrl = URL.createObjectURL(new Blob([bootstrap], { type: 'text/javascript' }));

    try {
      super(objectUrl, options);
      scheduleKickBlobRevoke(objectUrl);
    } catch (error) {
      URL.revokeObjectURL(objectUrl);
      throw error;
    }

    this.lastConfiguration = JSON.stringify(initial);
    workers.add(this);
    this.addEventListener('message', this.handleMessage);
  }

  synchronize(): void {
    if (!workers.has(this)) return;
    const next = buildWorkerSettings();
    const serialized = JSON.stringify(next);
    const routeChanged = this.lastPath !== location.pathname;
    if (!routeChanged && this.lastConfiguration === serialized) return;

    this.lastConfiguration = serialized;
    this.lastPath = location.pathname;
    try {
      this.postMessage({ name: KICK_WORKER_PROTOCOL, settings: next, routeChanged });
    } catch {
      this.terminate();
    }
  }

  private readonly handleMessage = (event: MessageEvent<unknown>): void => {
    const message = asRecord(event.data);
    if (!message || message.name !== KICK_WORKER_PROTOCOL) return;
    event.stopImmediatePropagation();

    // A worker can keep playing after an uncaught error. Only a failed import ends startup.
    if (message.entryFailed === true) return this.release();
    const { kind, channel, preroll, savedSec } = message;
    if (
      !workers.has(this) ||
      (kind !== 'vod' && kind !== 'live') ||
      typeof channel !== 'string' ||
      channel.length > 100 ||
      (preroll !== undefined && typeof preroll !== 'boolean') ||
      typeof savedSec !== 'number' ||
      !Number.isFinite(savedSec) ||
      savedSec < 0 ||
      (kind === 'live' && savedSec !== 0) ||
      !policy(channel)[kind]
    )
      return;
    reportBlocked(kind, channel, preroll ? 'preroll' : undefined, savedSec);
  };

  private readonly release = (): void => {
    workers.delete(this);
    this.removeEventListener('message', this.handleMessage);
  };

  override terminate(): void {
    this.release();
    super.terminate();
  }
}

window.Worker = KickPlayerWorker;

// A playback request can precede the navigation callback for its new path.
function syncPlaybackSignal(settingsChanged = false): AbortSignal {
  if (settingsChanged || playbackPath !== location.pathname) {
    playbackPath = location.pathname;
    verifiedMaster = undefined;
    const previous = cancellation;
    cancellation = new AbortController();
    previous.abort();
  }
  return cancellation.signal;
}

function syncWorkers(): void {
  syncPlaybackSignal();
  for (const worker of workers) worker.synchronize();
}

// Resynchronizes reused IVS workers whenever Kick mounts a new video player across SPA navigations.
function watchPlayers(): () => void {
  return watchReactComponents({
    document: window.document,
    identify: (fiber) =>
      fiber.type === 'video' && fiber.memoizedProps?.id === 'video-player'
        ? { key: `${location.pathname}${location.search}`, data: null }
        : null,
    hook: () => {
      syncWorkers();
      return () => undefined;
    },
  });
}

function syncPageWatchers(): void {
  stopPageWatchers();
  stopPageWatchers = () => {};
  if (!hasKickBlockingEnabled(preferences)) return;
  const stopNativeBlocker = startKickNativeBlocker(window, policy, reportBlocked);
  const stopPlayerSync = watchPlayers();
  stopPageWatchers = () => {
    stopNativeBlocker();
    stopPlayerSync();
  };
}

installKickPlaybackInterceptor(window, {
  policy,
  signal: syncPlaybackSignal,
  onLiveMaster: (verification) => {
    verifiedMaster = verification;
    syncWorkers();
  },
  onVodBlocked: (channel, savedSec, preroll) =>
    reportBlocked('vod', channel, preroll ? 'preroll' : undefined, savedSec),
  onProfile: (profile) => {
    window.postMessage({ kickAdblockerProfile: profile }, location.origin);
  },
});

syncPageWatchers();

window.addEventListener('pageshow', syncWorkers);
window.addEventListener('popstate', syncWorkers);
window.navigation?.addEventListener('currententrychange', syncWorkers);
// Without the Navigation API, history writes do not emit popstate.
const restoreHistory: Array<() => void> = [];
if (!window.navigation && window.history) {
  const { history } = window;
  for (const method of ['pushState', 'replaceState'] as const) {
    const original = history[method];
    const wrapped = new Proxy(original, {
      apply(target, receiver, args) {
        const result = Reflect.apply(target, receiver, args);
        syncWorkers();
        return result;
      },
    });
    Reflect.set(history, method, wrapped);
    restoreHistory.push(() => {
      if (history[method] === wrapped) Reflect.set(history, method, original);
    });
  }
}
window.addEventListener('pagehide', (event) => {
  // The browser may show a page it keeps in memory again, and then blocking has to go on.
  if (event.persisted) return;
  cancellation.abort();
  for (const restore of restoreHistory) restore();
  stopPageWatchers();
  flushKickBlobRevokes();
});

window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== location.origin || !event.data) return;
  const incoming = asRecord(event.data.kickAdblockerSettings);
  if (!incoming) return;
  const saved = normalizePreferences(incoming);

  // Other tabs read the same cache, so it never holds a pause.
  savePageCache(CACHE_KEY, saved);
  const next = incoming.paused === true ? DISABLED_KICK_PREFERENCES : saved;
  const changed = !blockingPreferencesEqual(next, preferences);
  preferences = next;
  notification.setEnabled(next.indicator && (next.live || next.vod));

  if (changed) {
    syncPlaybackSignal(true);
    syncPageWatchers();
  }
  syncWorkers();
});

window.postMessage({ kickAdblockerGetSettings: true }, location.origin);
