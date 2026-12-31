import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { api } from '../../shared/api.ts';
import { isRecord } from '../../shared/record.ts';
import {
  BLOCKED_BY_PLATFORM_KEY,
  parsePlatformDurations,
  parsePlatformTotals,
  readPlatformStats,
  readSettings,
  sanitizeDuration,
  TIME_SAVED_BY_PLATFORM_KEY,
  type PlatformTotals,
  type Settings,
} from '../../shared/settings.ts';
import { readAdCounts, STATUS_PORT, type TabStatus } from '../../shared/types.ts';
import type { PopupChange } from './options.ts';
import { nextPauseChange } from './pause.ts';
import {
  powerChange,
  sameTarget,
  targetForTab,
  type PopupTarget,
  type PowerAction,
} from './power.ts';
import { findReloadTarget, type ReloadTarget } from './reload.ts';

export type PopupAction = PopupChange | { type: 'power'; intent: PowerAction };

function readStatus(value: unknown): TabStatus | null {
  if (!isRecord(value)) return null;
  const { state, blocked, adPlaying, creatorId, displayName, avatar } = value;
  if (
    (state !== 'off' &&
      state !== 'ready' &&
      state !== 'blocking' &&
      state !== 'whitelisted' &&
      state !== 'subscribed' &&
      state !== 'paused') ||
    typeof blocked !== 'number' ||
    !Number.isSafeInteger(blocked) ||
    blocked < 0 ||
    typeof adPlaying !== 'boolean'
  ) {
    return null;
  }
  const savedSec = sanitizeDuration(value.savedSec);
  return {
    state,
    blocked,
    ...(savedSec > 0 ? { savedSec } : {}),
    adPlaying,
    kinds: readAdCounts(value.kinds),
    creatorId: typeof creatorId === 'string' ? creatorId : undefined,
    displayName: typeof displayName === 'string' ? displayName : undefined,
    avatar: typeof avatar === 'string' ? avatar : undefined,
    profilePending: value.profilePending === true,
  };
}

function askStatus(tabId: number, quick: boolean): Promise<TabStatus | null> {
  return api.runtime.sendMessage({ type: 'status', tabId, quick }).then(readStatus, () => null);
}

async function isCurrent(target: PopupTarget): Promise<boolean> {
  const [active] = await api.tabs.query({ active: true, currentWindow: true });
  return sameTarget(target, targetForTab(active));
}

function useActiveTab(settings?: Settings) {
  const [target, setTarget] = useState<PopupTarget>();
  const [totals, setTotals] = useState<PlatformTotals>();
  const [timeSaved, setTimeSaved] = useState<PlatformTotals>();

  useEffect(() => {
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== 'local') return;
      const blockedChange = changes[BLOCKED_BY_PLATFORM_KEY];
      if (blockedChange) setTotals(parsePlatformTotals(blockedChange.newValue));
      const timeChange = changes[TIME_SAVED_BY_PLATFORM_KEY];
      if (timeChange) setTimeSaved(parsePlatformDurations(timeChange.newValue));
    };
    api.storage.onChanged.addListener(onChanged);
    readPlatformStats().then(
      // A stat that changed in the meantime is newer than this one.
      (stored) => {
        setTotals((current) => current ?? stored.blocked);
        setTimeSaved((current) => current ?? stored.timeSaved);
      },
      () => {
        setTotals((current) => current ?? parsePlatformTotals(undefined));
        setTimeSaved((current) => current ?? parsePlatformDurations(undefined));
      },
    );
    return () => api.storage.onChanged.removeListener(onChanged);
  }, []);

  useEffect(() => {
    if (!settings) return;
    let closed = false;
    let loading = false;
    let outdated = false;
    let activeId: number | undefined;
    let page: chrome.runtime.Port | undefined;
    let lookup: PopupTarget;

    function disconnect() {
      page?.disconnect();
      page = undefined;
    }

    // The page answers on this port when it shows something else, such as another name.
    function listenTo(tabId: number) {
      const port = api.tabs.connect(tabId, { name: STATUS_PORT, frameId: 0 });
      page = port;
      port.onMessage.addListener(refresh);
      port.onDisconnect.addListener(() => {
        // Reading the error marks it as expected: pages opened before the extension never answer.
        void api.runtime.lastError;
        if (page === port) page = undefined;
      });
    }

    async function load() {
      const [active] = await api.tabs.query({ active: true, currentWindow: true });
      if (closed || outdated) return;
      const tab = targetForTab(active);
      const switched = activeId !== active?.id;
      activeId = active?.id;
      if (!sameTarget(lookup, tab)) lookup = undefined;
      if (!tab || tab === 'all') {
        disconnect();
        setTarget(tab);
        return;
      }
      if (switched) disconnect();
      setTarget((previous) => (sameTarget(previous, tab) ? previous : tab));
      if (!page) listenTo(tab.id);
      const status = await askStatus(tab.id, true);
      if (closed || outdated) return;
      setTarget({ ...tab, status });

      // The slow reply can be seconds out of date. Read the cached profile with fresh
      // counters and permissions, without retrying a failed lookup on every update.
      if (!status?.profilePending) {
        lookup = undefined;
      } else if (!lookup) {
        lookup = tab;
        void askStatus(tab.id, false).then(() => {
          if (!closed && lookup === tab) void refresh();
        });
      }
    }

    // Changes during a load count for one more load after it.
    async function refresh() {
      outdated = true;
      if (loading) return;
      loading = true;
      while (outdated && !closed) {
        outdated = false;
        await load().catch(() => {
          if (!closed && !outdated) setTarget(null);
        });
      }
      loading = false;
    }

    const onReport = (message: unknown, sender: chrome.runtime.MessageSender) => {
      if (activeId === undefined || sender.id !== api.runtime.id || sender.tab?.id !== activeId)
        return;
      if (isRecord(message) && message.type === 'badge') void refresh();
    };
    const navigate = (activation?: chrome.tabs.OnActivatedInfo) => {
      if (activation) activeId = activation.tabId;
      setTarget(undefined);
      lookup = undefined;
      disconnect();
      void refresh();
    };
    const onUpdated = (tabId: number, { url, status }: chrome.tabs.OnUpdatedInfo) => {
      if (activeId !== undefined && tabId !== activeId) return;
      if (url || status === 'loading') navigate();
      else if (status === 'complete') void refresh();
    };

    api.runtime.onMessage.addListener(onReport);
    api.tabs.onUpdated.addListener(onUpdated);
    api.tabs.onActivated.addListener(navigate);
    void refresh();
    return () => {
      closed = true;
      disconnect();
      api.runtime.onMessage.removeListener(onReport);
      api.tabs.onUpdated.removeListener(onUpdated);
      api.tabs.onActivated.removeListener(navigate);
    };
  }, [settings]);

  return { target, totals, timeSaved };
}

/** Renders again whenever the time left of a pause reads differently. */
function usePauseClock(settings?: Settings) {
  const [now, setNow] = useState(0);
  useEffect(() => {
    const next = settings && nextPauseChange(settings);
    if (next === undefined) return;
    const timer = window.setTimeout(() => setNow(Date.now()), next);
    return () => window.clearTimeout(timer);
  }, [settings, now]);
}

export function usePopupState() {
  const [opened, setOpened] = useState<Settings>();
  const [saved, setSaved] = useState<Settings>();
  const settings = saved ?? opened;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [changed, setChanged] = useState<ReloadTarget>();
  const { target, totals, timeSaved } = useActiveTab(settings);
  const tab = target && target !== 'all' ? target : undefined;
  const id = tab?.id;
  const url = tab?.url;
  const creatorId = tab?.status?.creatorId;
  usePauseClock(settings);

  useEffect(() => {
    readSettings().then(setOpened, () => setError('Could not load settings.'));
  }, []);

  // Most changes reach open pages at once, so only ask for a reload where one is needed.
  useEffect(() => {
    if (!opened || !saved) return;
    let revision = 0;
    let notice: ReloadTarget | undefined;
    const check = async () => {
      const current = ++revision;
      setChanged(undefined);
      const next = await findReloadTarget(opened, saved, { id, url, creatorId }).catch(
        () => undefined,
      );
      if (current !== revision) return;
      notice = next;
      setChanged(next);
    };
    const recheck = (tabId: number) => {
      if (notice?.pages.has(tabId)) void check();
    };
    const updated = (tabId: number, info: chrome.tabs.OnUpdatedInfo) => {
      if (info.status === 'complete' || info.url) recheck(tabId);
    };
    void check();
    api.tabs.onUpdated.addListener(updated);
    api.tabs.onRemoved.addListener(recheck);
    return () => {
      revision++;
      api.tabs.onUpdated.removeListener(updated);
      api.tabs.onRemoved.removeListener(recheck);
    };
  }, [opened, saved, id, url, creatorId]);

  async function save(next: Settings, action: PopupAction) {
    if (busy || !settings) return;
    const focused = document.activeElement;
    setBusy(true);
    setError('');
    try {
      let message: Settings | PopupChange;
      if (action.type === 'power') {
        if (!(await isCurrent(target))) {
          setError('The active tab changed. Try again.');
          return;
        }
        message = powerChange(settings, target, action.intent) ?? next;
      } else {
        message = action;
      }
      if ((await api.runtime.sendMessage(message)) !== true) throw new Error('Save failed');
      setSaved(next);
    } catch {
      setError('Could not save settings. Try again.');
    } finally {
      // Browsers drop focus from a control once it is disabled, so hand it back after saving.
      flushSync(() => setBusy(false));
      if (document.activeElement === document.body && focused instanceof HTMLElement) {
        focused.focus({ preventScroll: true });
      }
    }
  }

  async function reload() {
    if (!tab) return;
    try {
      if (!(await isCurrent(tab))) return;
      await api.tabs.reload(tab.id);
      window.close();
    } catch {
      setError('Reload the tab to apply changes.');
    }
  }

  return {
    settings,
    target,
    totals,
    timeSaved,
    busy,
    error,
    changed: changed?.platform,
    save,
    reload: tab && changed?.pages.get(tab.id) === tab.url ? reload : undefined,
  };
}
