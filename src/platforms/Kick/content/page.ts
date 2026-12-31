import { isFreshLiveMaster } from '../../../api/Kick/liveSource.ts';
import { createPlayerNotification } from '../../../shared/playerNotification.ts';
import { savePageCache } from '../../../shared/pageCache.ts';
import { readPauseHint } from '../../../shared/pause.ts';
import { asRecord } from '../../../shared/record.ts';
import {
  MAX_AD_DURATION_SEC,
  sanitizeSavedSec,
  type Activity,
  type AdType,
} from '../../../shared/types.ts';
import { getKickRoute, kickChannelFromUrl, normalizeKickChannelSlug } from '../channel.ts';
import { installKickPlaybackInterceptor } from '../playback/playbackInterceptor.ts';
import {
  DISABLED_KICK_PREFERENCES,
  hasKickBlockingEnabled,
  KICK_WORKER_PROTOCOL,
  resolveKickPolicy,
  type KickAdKind,
  type KickPreferences,
  type KickWorkerReport,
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
  try {
    const raw = window.localStorage.getItem(CACHE_KEY);
    const parsed = raw && asRecord(JSON.parse(raw));
    return parsed ? normalizePreferences(parsed) : defaultKickPreferences();
  } catch {
    return defaultKickPreferences();
  }
}

function preferencesEqual(left: KickPreferences, right: KickPreferences): boolean {
  return (
    left.live === right.live &&
    left.vod === right.vod &&
    left.endStream === right.endStream &&
    left.banners === right.banners &&
    left.indicator === right.indicator &&
    left.whitelist.length === right.whitelist.length &&
    left.whitelist.every((channel, index) => channel === right.whitelist[index])
  );
}

function isValidWorkerReport(value: unknown): value is KickWorkerReport {
  if (!value || typeof value !== 'object') return false;
  const report = value as Partial<KickWorkerReport>;
  return (
    report.name === KICK_WORKER_PROTOCOL &&
    (report.kind === 'vod' || report.kind === 'live') &&
    (report.preroll === undefined || typeof report.preroll === 'boolean') &&
    typeof report.channel === 'string' &&
    report.channel.length <= 100 &&
    Array.isArray(report.segments) &&
    report.segments.length > 0 &&
    report.segments.length <= 4_096 &&
    report.segments.every(
      (segment) =>
        segment &&
        typeof segment.id === 'string' &&
        segment.id.length > 0 &&
        segment.id.length <= 2_048 &&
        !/[?#]/u.test(segment.id) &&
        Number.isFinite(segment.duration) &&
        segment.duration > 0 &&
        segment.duration <= MAX_AD_DURATION_SEC &&
        (segment.offset === undefined ||
          (typeof segment.offset === 'number' &&
            Number.isFinite(segment.offset) &&
            segment.offset >= 0)) &&
        (segment.preroll === undefined || typeof segment.preroll === 'boolean'),
    )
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
  private active = false;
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

    this.active = true;
    this.lastConfiguration = JSON.stringify(initial);
    workers.add(this);
    this.addEventListener('message', this.handleMessage);
    this.addEventListener('error', this.release, { once: true });
  }

  synchronize(): void {
    if (!this.active) return;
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
    const message = event.data as { name?: string } | null;
    if (!message || message.name !== KICK_WORKER_PROTOCOL) return;
    event.stopImmediatePropagation();

    if (!this.active || !isValidWorkerReport(message)) return;
    if (!policy(message.channel)[message.kind]) return;
    // Live #EXT-X-GAP skips segments without replacing live video, and VOD mid-rolls may never be
    // reached, so credit only leading VOD pre-rolls immediately skipped at startup.
    const savedSec =
      message.kind === 'vod'
        ? message.segments.reduce(
            (sum, segment) => sum + (segment.preroll ? segment.duration : 0),
            0,
          )
        : 0;
    reportBlocked(message.kind, message.channel, message.preroll ? 'preroll' : undefined, savedSec);
  };

  private readonly release = (): void => {
    this.active = false;
    workers.delete(this);
    this.removeEventListener('message', this.handleMessage);
    this.removeEventListener('error', this.release);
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
  return watchReactComponents<Record<string, unknown>, null>({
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
  const { dispose } = startKickNativeBlocker(window, policy, reportBlocked);
  const stopPlayerSync = watchPlayers();
  stopPageWatchers = () => {
    dispose();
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
  notification.clear();
});

window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== location.origin || !event.data) return;
  const incoming = asRecord(event.data.kickAdblockerSettings);
  if (!incoming) return;
  const saved = normalizePreferences(incoming);

  // Other tabs read the same cache, so it never holds a pause.
  savePageCache(CACHE_KEY, saved);
  const next = incoming.paused === true ? DISABLED_KICK_PREFERENCES : saved;
  const changed = !preferencesEqual(next, preferences);
  preferences = next;
  notification.setEnabled(next.indicator && (next.live || next.vod));

  if (changed) {
    syncPlaybackSignal(true);
    syncPageWatchers();
  }
  syncWorkers();
});

window.postMessage({ kickAdblockerGetSettings: true }, location.origin);
if (!hasKickBlockingEnabled(preferences)) {
  preferences = { ...DISABLED_KICK_PREFERENCES };
}
