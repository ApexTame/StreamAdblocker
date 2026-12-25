import { api } from './api.ts';
import { readSettings, type Settings } from './settings.ts';
import { isAdKind, type Activity, type AdCounts, type AdKind, type BlockSource } from './types.ts';

export interface BadgeReport {
  blocked: number;
  delta: number;
  state: 'ready' | 'blocking' | 'subscribed';
  subscribed?: boolean;
  creatorId?: string | undefined;
  /** Whether this tab may load ad requests, because its creator is allowed. */
  allowRequests?: boolean;
}

export function reportTabBadge(report: BadgeReport): void {
  // The badge only counts the top frame, so embedded frames must not wake the background.
  if (window !== window.top) return;
  try {
    void api.runtime.sendMessage({ type: 'badge', ...report }).catch(() => {});
  } catch {
    // Ignore when extension context reloads.
  }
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

export interface TabStats {
  channel: string | undefined;
  state: 'ready' | 'blocking';
  source: BlockSource | undefined;
  blocked: number;
  kinds: AdCounts;
}

const BLOCKING_IDLE_MS = 6_000;

/** Counts blocked ads for the current channel or video and starts over when it changes. */
export function createTabTracker(
  readChannel: () => string | undefined,
  report: (stats: TabStats, delta: number) => void,
): {
  current: () => TabStats;
  sync: () => string | undefined;
  report: () => void;
  count: (kind?: AdKind) => void;
  record: (activity: Activity) => void;
} {
  const fresh = (channel?: string): TabStats => ({
    channel,
    state: 'ready',
    source: undefined,
    blocked: 0,
    kinds: {},
  });
  let stats = fresh(readChannel());
  let idleTimer: number | undefined;

  function settle(): void {
    window.clearTimeout(idleTimer);
    if (stats.state === 'ready') return;
    stats.state = 'ready';
    stats.source = undefined;
    report(stats, 0);
  }

  function count(kind?: AdKind): void {
    stats.blocked += 1;
    if (kind) stats.kinds[kind] = (stats.kinds[kind] ?? 0) + 1;
    report(stats, 1);
  }

  return {
    current: () => stats,
    sync() {
      const channel = readChannel();
      if (stats.channel !== channel) {
        window.clearTimeout(idleTimer);
        stats = fresh(channel);
        report(stats, 0);
      }
      return channel;
    },
    report: () => report(stats, 0),
    count,
    record(activity) {
      if (activity.state !== 'blocking') {
        settle();
        return;
      }
      stats.state = 'blocking';
      stats.source = activity.source;
      count(isAdKind(activity.source) ? activity.source : undefined);
      window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(settle, BLOCKING_IDLE_MS);
    },
  };
}

const COUNTER_ONLY_KEYS = new Set(['blockedByPlatform', 'totalBlocked']);

export function createSettingsWatcher(onSettings: (settings: Settings) => void): {
  refresh: () => Promise<void>;
  pushCached: () => void;
} {
  let latest: Settings | undefined;

  async function refresh(): Promise<void> {
    latest = await readSettings();
    onSettings(latest);
  }

  void refresh();
  api.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    // Ignore cross-tab counter updates so blocking on another tab never re-pushes settings.
    const keys = Object.keys(changes);
    if (keys.length > 0 && keys.every((key) => COUNTER_ONLY_KEYS.has(key))) return;
    void refresh();
  });

  return {
    refresh,
    pushCached() {
      if (latest) onSettings(latest);
      else void refresh();
    },
  };
}
