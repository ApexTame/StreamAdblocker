import { api } from './api.ts';
import { formatResolution } from './format.ts';
import {
  allowBanners,
  parsePausedUntil,
  readPauseHint,
  savePauseHint,
  UNTIL_RESUMED,
} from './pause.ts';
import type { PlatformId } from './platforms.ts';
import {
  parseSettings,
  readSettings,
  sanitizeDuration,
  settingsKey,
  usesBannerStyles,
  type Settings,
} from './settings.ts';
import {
  isAdKind,
  isResolution,
  sanitizeSavedSec,
  STATUS_PORT,
  type Activity,
  type AdCounts,
  type AdKind,
  type LiveBlocking,
} from './types.ts';

interface BadgeReport {
  blocked: number;
  delta: number;
  savedSec?: number;
  state: 'ready' | 'blocking' | 'subscribed';
  subscribed?: boolean;
  creatorId?: string | undefined;
}

async function sendToBackground(message: object): Promise<unknown> {
  try {
    return await api.runtime.sendMessage(message);
  } catch {
    // Ignore when extension context reloads.
  }
}

export function reportTabBadge(report: BadgeReport): void {
  if (window === window.top) void sendToBackground({ type: 'badge', ...report });
}

let requestsAllowed: boolean | undefined;

function revokeAllowance(): void {
  requestsAllowed = undefined;
  void sendToBackground({ type: 'channelRequests', allowed: false, leaving: true });
}

// A channel exception belongs to the current document, even if it enters the back/forward cache.
export function allowChannelRequests(allowed: boolean): void {
  if (requestsAllowed === allowed) return;
  requestsAllowed = allowed;
  if (allowed) window.addEventListener('pagehide', revokeAllowance, { once: true });
  else window.removeEventListener('pagehide', revokeAllowance);
  const message = { type: 'channelRequests', allowed };
  void sendToBackground(message).then(async (ok) => {
    if (ok === true || requestsAllowed !== allowed) return;
    if ((await sendToBackground(message)) !== true && requestsAllowed === allowed) {
      requestsAllowed = undefined;
    }
  });
}

export function watchNavigation(onNavigate: () => void, onRestore: () => void): void {
  window.addEventListener('pageshow', (event) => {
    onNavigate();
    // Browsers clear the badge on navigation, including back to a page kept in memory.
    if (event.persisted) onRestore();
  });
  window.addEventListener('popstate', onNavigate);
  window.navigation?.addEventListener('currententrychange', onNavigate);
}

interface TabStats {
  channel: string | undefined;
  state: 'ready' | 'blocking';
  blocked: number;
  savedSec: number;
  kinds: AdCounts;
  live?: LiveBlocking | undefined;
}

const BLOCKING_IDLE_MS = 6_000;
// Playlist-derived estimates move in whole segments, so only a larger shift (such as a
// chained ad break) moves an existing countdown.
const LIVE_COUNTDOWN_DRIFT_MS = 8_000;

export function readPlaybackResolution(root: ParentNode = document): string | undefined {
  let bestHeight = 0;
  let bestScore = -1;
  for (const video of root.querySelectorAll('video')) {
    const width = video.videoWidth;
    const height = video.videoHeight;
    const effective = width > 0 && width < height ? width : height;
    if (!(effective > 0)) continue;
    const playing = !video.paused && !video.ended;
    const area = video.clientWidth * video.clientHeight;
    const score = (playing ? 1e12 : 0) + (area > 0 ? area * 1e4 : 0) + effective;
    if (score > bestScore) {
      bestScore = score;
      bestHeight = effective;
    }
  }
  return formatResolution(bestHeight);
}

export function nextLiveBlocking(
  current: LiveBlocking | undefined,
  activity: Activity,
  now = Date.now(),
): LiveBlocking | undefined {
  if (activity.state !== 'blocking') return undefined;
  const sameSource = !activity.source || !current?.source || activity.source === current.source;
  const source = activity.source ?? current?.source;
  const adType = activity.adType ?? (sameSource ? current?.adType : undefined);
  let endsAt = source === 'banners' ? undefined : current?.endsAt;
  if (activity.remainingSec !== undefined && source !== 'banners') {
    const nextEnd = Math.round(now + activity.remainingSec * 1_000);
    if (endsAt === undefined || Math.abs(nextEnd - endsAt) > LIVE_COUNTDOWN_DRIFT_MS) {
      endsAt = nextEnd;
    }
  }
  const streamResolution =
    source === 'blank' || source === 'banners'
      ? undefined
      : (activity.resolution ?? (isResolution(activity.quality) ? activity.quality : undefined));
  if (!source && !adType && !streamResolution && endsAt === undefined) return undefined;
  return {
    ...(source ? { source } : {}),
    ...(adType ? { adType } : {}),
    ...(streamResolution ? { resolution: streamResolution } : {}),
    ...(endsAt !== undefined ? { endsAt } : {}),
  };
}

/** Prefers the actual decoded <video> resolution over stream-reported metadata. */
export function resolveLiveBlocking(
  live: LiveBlocking | undefined,
  root: ParentNode = document,
): LiveBlocking | undefined {
  if (!live) return undefined;
  if (live.source === 'blank' || live.source === 'banners') return live;
  const actual = readPlaybackResolution(root);
  return actual ? { ...live, resolution: actual } : live;
}

/** Counts blocked ads for the current channel or video and starts over when it changes. */
export function createTabTracker(
  readChannel: () => string | undefined,
  report: (stats: TabStats, delta: number, savedDelta: number) => void,
): {
  current: () => TabStats;
  sync: () => string | undefined;
  report: () => void;
  count: (kind?: AdKind, savedSec?: number) => void;
  addSavedTime: (savedSec: number) => void;
  record: (activity: Activity) => void;
} {
  const fresh = (channel?: string): TabStats => ({
    channel,
    state: 'ready',
    blocked: 0,
    savedSec: 0,
    kinds: {},
  });
  let stats = fresh(readChannel());
  let idleTimer: number | undefined;

  function settle(): void {
    window.clearTimeout(idleTimer);
    if (stats.state === 'ready' && !stats.live) return;
    stats.state = 'ready';
    stats.live = undefined;
    report(stats, 0, 0);
  }

  function count(kind?: AdKind, savedSec = 0): void {
    const added = sanitizeSavedSec(savedSec);
    stats.blocked += 1;
    if (added > 0) stats.savedSec = sanitizeDuration(stats.savedSec + added);
    if (kind) stats.kinds[kind] = (stats.kinds[kind] ?? 0) + 1;
    report(stats, 1, added);
  }

  function addSavedTime(savedSec: number): void {
    const added = sanitizeSavedSec(savedSec);
    if (added <= 0) return;
    stats.savedSec = sanitizeDuration(stats.savedSec + added);
    report(stats, 0, added);
  }

  return {
    current: () => stats,
    sync() {
      const channel = readChannel();
      if (stats.channel !== channel) {
        window.clearTimeout(idleTimer);
        stats = fresh(channel);
        report(stats, 0, 0);
      }
      return channel;
    },
    report: () => report(stats, 0, 0),
    count,
    addSavedTime,
    record(activity) {
      if (activity.state !== 'blocking') {
        settle();
        return;
      }
      stats.state = 'blocking';
      stats.live = nextLiveBlocking(stats.live, activity);
      count(
        isAdKind(activity.source) ? activity.source : undefined,
        sanitizeSavedSec(activity.savedSec),
      );
      window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(settle, BLOCKING_IDLE_MS);
    },
  };
}

/** Hands the page its settings, and tells it while blocking is paused. */
export function createSettingsWatcher(
  platform: PlatformId,
  onSettings: (settings: Settings, paused: boolean) => void,
  onPauseChange: () => void,
): {
  pushCached: () => void;
  /** Whether the page script runs here, which it does not in pages opened while it was off. */
  hooked: () => boolean;
} {
  let latest: Settings | undefined;
  let latestKey = '';
  let pausedUntil = readPauseHint();
  let paused = false;
  let hooked = false;
  // Styles are registered at load or requested once per document. A failure permits a retry.
  let stylesRequested: boolean | undefined;
  let resumeTimer: number | undefined;

  function applyBannerStyles(): void {
    const wanted = latest && usesBannerStyles(latest, platform);
    allowBanners(paused || wanted === false);
    if (wanted === undefined) return;
    stylesRequested ??= wanted;
    if (!wanted || stylesRequested) return;
    stylesRequested = true;
    void sendToBackground({ type: 'styles' }).then((inserted) => {
      stylesRequested = inserted === true;
    });
  }

  function applyPause(pushSettings = false): void {
    const until = parsePausedUntil(pausedUntil);
    window.clearTimeout(resumeTimer);
    // Timers cannot wait that long, and only the viewer ends such a pause.
    if (until > 0 && until !== UNTIL_RESUMED) {
      resumeTimer = window.setTimeout(applyPause, until - Date.now());
    }
    savePauseHint(until);
    const next = until > 0;
    const changed = paused !== next;
    paused = next;
    applyBannerStyles();
    if (latest && (changed || pushSettings)) onSettings(latest, paused);
    if (changed) onPauseChange();
  }

  function apply(next: Settings): void {
    const key = settingsKey(next, platform);
    const relevant = key !== latestKey;
    latest = next;
    latestKey = key;
    if (!relevant) return;
    pausedUntil = next.pausedUntil[platform];
    applyPause(true);
  }

  async function refresh(): Promise<void> {
    apply(await readSettings());
  }

  applyPause();
  window.addEventListener('pageshow', (event) => {
    // A page kept in memory misses every change made while another page was open.
    if (event.persisted) void refresh();
  });

  void refresh();
  // Every open tab hears every save, so they take the new values from it instead of all reading
  // the storage again, and stay idle when it is about something else.
  api.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    const current = latest;
    if (!current) {
      void refresh();
      return;
    }
    const changed = Object.entries(changes).filter(([name]) => name in current);
    if (changed.length === 0) return;
    const next = parseSettings({
      ...current,
      ...Object.fromEntries(changed.map(([name, { newValue }]) => [name, newValue])),
    });
    if (next) apply(next);
    else void refresh();
  });

  return {
    hooked: () => hooked,
    pushCached() {
      hooked = true;
      if (latest) onSettings(latest, paused);
      else void refresh();
    },
  };
}

const POPUP_CHECK_MS = 1_000;
const LIVE_UPDATE_MS = 200;

/** Answers the popup, and while it is open also tells it when the page shows something else. */
export function serveStatus(
  read: () => object,
  hooked: () => boolean,
  /** Loads what the page does not show yet, if anything. */
  complete: () => Promise<unknown> | undefined = () => undefined,
): () => void {
  const activePorts = new Set<() => void>();

  api.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== api.runtime.id) return;
    if (message?.type === 'hooked') {
      reply(hooked());
      return;
    }
    if (message?.type !== 'counters') return;
    const current = read();
    const pending = complete();
    if (!pending) {
      reply(current);
      return;
    }
    void pending.then(() => reply(read()));
    return true;
  });

  api.runtime.onConnect.addListener((port) => {
    if (port.sender?.id !== api.runtime.id || port.name !== STATUS_PORT) return;
    let last = JSON.stringify(read());
    let timer: number | undefined;
    const check = (): void => {
      timer = undefined;
      const next = JSON.stringify(read());
      if (next === last) return;
      last = next;
      port.postMessage(true);
    };
    const schedule = (delay = POPUP_CHECK_MS): void => {
      timer ??= window.setTimeout(check, delay);
    };
    const notify = (): void => schedule(LIVE_UPDATE_MS);
    const onVideo = (event: Event): void => {
      if ((event.target as { tagName?: string } | null)?.tagName === 'VIDEO') notify();
    };
    const observer = new MutationObserver(() => schedule(POPUP_CHECK_MS));
    observer.observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
      attributeFilter: ['src'],
    });
    document.addEventListener('resize', onVideo, true);
    document.addEventListener('loadedmetadata', onVideo, true);
    activePorts.add(notify);
    port.onDisconnect.addListener(() => {
      activePorts.delete(notify);
      document.removeEventListener('resize', onVideo, true);
      document.removeEventListener('loadedmetadata', onVideo, true);
      observer.disconnect();
      window.clearTimeout(timer);
    });
  });

  return () => {
    for (const notify of activePorts) notify();
  };
}
