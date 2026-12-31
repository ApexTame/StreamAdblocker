import { api } from './api.ts';
import {
  allowBanners,
  parsePausedUntil,
  readPauseHint,
  savePauseHint,
  UNTIL_RESUMED,
} from './pause.ts';
import type { PlatformId } from './platforms.ts';
import {
  parseSettingsChange,
  readSettings,
  sanitizeDuration,
  settingsKey,
  usesBannerStyles,
  type Settings,
} from './settings.ts';
import {
  isAdKind,
  sanitizeSavedSec,
  STATUS_PORT,
  type Activity,
  type AdCounts,
  type AdKind,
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
}

const BLOCKING_IDLE_MS = 6_000;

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
    if (stats.state === 'ready') return;
    stats.state = 'ready';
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
      count(
        isAdKind(activity.source) ? activity.source : undefined,
        sanitizeSavedSec(activity.savedSec),
      );
      window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(settle, BLOCKING_IDLE_MS);
    },
  };
}

// Twitch predates the per-site objects and stores its options at the top level.
const TWITCH_KEYS = ['stream', 'display', 'indicator', 'whitelist'] as const;
type PageSettings<Id extends PlatformId> = Pick<
  Settings,
  'platforms' | 'pausedUntil' | (Id extends 'twitch' ? (typeof TWITCH_KEYS)[number] : Id)
>;

function pageSettingKeys(id: PlatformId): (keyof Settings)[] {
  return ['platforms', 'pausedUntil', ...(id === 'twitch' ? TWITCH_KEYS : [id])];
}

function samePageList(previous: Settings, next: Settings, id: PlatformId): boolean {
  if (id === 'peacock') return true;
  const before = id === 'twitch' ? previous.whitelist : previous[id].whitelist;
  const after = id === 'twitch' ? next.whitelist : next[id].whitelist;
  return (
    before === after ||
    (before.length === after.length && before.every((value, i) => value === after[i]))
  );
}

/** Hands the page its settings, and tells it while blocking is paused. */
export function createSettingsWatcher<Id extends PlatformId>(
  platform: Id,
  onSettings: (settings: PageSettings<Id>, paused: boolean, includeList: boolean) => void,
  onPauseChange: () => void,
): {
  pushCached: () => void;
  /** Whether the page script runs here, which it does not in pages opened while it was off. */
  hooked: () => boolean;
} {
  const keys = pageSettingKeys(platform);
  const reusesList = platform === 'twitch' || platform === 'youtube';
  let latest: Settings | undefined;
  let latestKey = '';
  let pending: Promise<Settings> | undefined;
  let retryRequested = false;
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

  function applyPause(pushSettings?: 'full' | 'controls'): void {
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
    if (latest && (changed || pushSettings)) {
      onSettings(latest, paused, pushSettings === 'full');
    }
    if (changed) onPauseChange();
  }

  function apply(next: Settings): void {
    const key = settingsKey(next, platform, 'controls');
    const sameControls = key === latestKey;
    const sameList = latest && (sameControls || reusesList) && samePageList(latest, next, platform);
    latest = next;
    latestKey = key;
    if (sameControls && sameList) return;
    pausedUntil = next.pausedUntil[platform];
    applyPause(sameList ? 'controls' : 'full');
  }

  async function refresh(): Promise<void> {
    // A restore or recovery needs a fresh list, even for requests made during the read.
    if (reusesList && latest) {
      latest = undefined;
      retryRequested = true;
    }
    const read = readSettings(keys);
    pending = read;
    const next = await read.catch(() => undefined);
    if (pending !== read) return;
    pending = undefined;
    const retry = retryRequested;
    retryRequested = false;
    if (next) apply(next);
    else if (retry) void refresh();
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
    if (area !== 'local' || !keys.some((key) => Object.hasOwn(changes, key))) return;
    const current = latest;
    // A pending restore or recovery may include changes missing from the cached settings.
    if (!current || pending) {
      // The first read can already include this save, which came after the page got its styles.
      if (!latestKey) stylesRequested = false;
      void refresh();
      return;
    }
    const candidate: Partial<Record<keyof Settings, unknown>> = {};
    for (const key of keys) {
      if (Object.hasOwn(changes, key)) candidate[key] = changes[key]?.newValue;
    }
    const next = parseSettingsChange(current, candidate);
    if (next) apply(next);
    else void refresh();
  });

  return {
    hooked: () => hooked,
    pushCached() {
      hooked = true;
      if (latest) onSettings(latest, paused, true);
      // The startup read already pushes settings. Retry once if it fails with a page waiting.
      else if (pending) retryRequested = true;
      else void refresh();
    },
  };
}

const POPUP_CHECK_MS = 1_000;
const NOTIFY_MS = 200;

/** Answers the popup, and while it is open also tells it when the page shows something else. */
export function serveStatus(
  read: (badgeOnly?: boolean) => object,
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
    const badgeOnly = message.badgeOnly === true;
    const current = read(badgeOnly);
    const pending = badgeOnly ? undefined : complete();
    if (!pending) {
      reply(current);
      return;
    }
    if (message.quick === true) {
      reply({ ...current, profilePending: true });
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
    const notify = (): void => schedule(NOTIFY_MS);
    const observer = new MutationObserver(() => schedule(POPUP_CHECK_MS));
    observer.observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
      attributeFilter: ['src'],
    });
    activePorts.add(notify);
    port.onDisconnect.addListener(() => {
      activePorts.delete(notify);
      observer.disconnect();
      window.clearTimeout(timer);
    });
  });

  return () => {
    for (const notify of activePorts) notify();
  };
}
