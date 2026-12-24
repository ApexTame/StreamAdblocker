import { api } from './api.ts';
import { readSettings, type Settings } from './settings.ts';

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

export function createIdleTimer(
  delayMs: number,
  onIdle: () => void,
): {
  arm: () => void;
  cancel: () => void;
} {
  let timer: number | undefined;
  return {
    arm() {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = undefined;
        onIdle();
      }, delayMs);
    },
    cancel() {
      window.clearTimeout(timer);
      timer = undefined;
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
