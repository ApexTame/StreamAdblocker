import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { channelFromUrl, platformFromUrl } from '../../platforms/urls.ts';
import { api } from '../../shared/api.ts';
import type { PlatformId } from '../../shared/platforms.ts';
import {
  BLOCKED_BY_PLATFORM_KEY,
  parsePlatformTotals,
  readPlatformTotals,
  readSettings,
  type PlatformTotals,
  type Settings,
} from '../../shared/settings.ts';
import { STATUS_PORT, type TabStatus } from '../../shared/types.ts';
import { nextPauseChange } from './pause.ts';
import { findReloadTarget, type ReloadTarget } from './reload.ts';

export interface ActiveTab {
  id: number;
  platform: PlatformId;
  channel: string | undefined;
  status?: TabStatus | undefined;
}

function useActiveTab(settings?: Settings) {
  const [tab, setTab] = useState<ActiveTab>();
  const [totals, setTotals] = useState<PlatformTotals>();

  useEffect(() => {
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      const change = area === 'local' ? changes[BLOCKED_BY_PLATFORM_KEY] : undefined;
      if (change) setTotals(parsePlatformTotals(change.newValue));
    };
    api.storage.onChanged.addListener(onChanged);
    readPlatformTotals().then(
      // A count that changed in the meantime is newer than this one.
      (stored) => setTotals((current) => current ?? stored),
      () => setTotals((current) => current ?? parsePlatformTotals(undefined)),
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
    let pageId: number | undefined;

    // The page answers on this port when it shows something else, such as another name.
    function listenTo(tabId: number) {
      if (page && pageId === tabId) return;
      page?.disconnect();
      const port = api.tabs.connect(tabId, { name: STATUS_PORT, frameId: 0 });
      page = port;
      pageId = tabId;
      port.onMessage.addListener(refresh);
      port.onDisconnect.addListener(() => {
        // Reading the error marks it as expected: pages opened before the extension never answer.
        void api.runtime.lastError;
        if (page === port) page = undefined;
      });
    }

    async function load() {
      const [active] = await api.tabs.query({ active: true, currentWindow: true });
      const id = active?.id;
      const url = active?.url ?? '';
      const platform = platformFromUrl(url);
      if (closed) return;
      activeId = id;
      if (id === undefined || !platform) {
        setTab(undefined);
        return;
      }
      // Status can wait on a profile lookup, so reserve the tab's row before it resolves.
      setTab((previous) => previous ?? { id, platform, channel: undefined });
      listenTo(id);
      const status: TabStatus | undefined = await api.runtime.sendMessage({
        type: 'status',
        tabId: id,
      });
      if (!closed) setTab({ id, platform, channel: channelFromUrl(platform, url), status });
    }

    // Changes during a load count for one more load after it.
    async function refresh() {
      outdated = true;
      if (loading) return;
      loading = true;
      while (outdated && !closed) {
        outdated = false;
        await load().catch(() => {
          if (!closed) setTab(undefined);
        });
      }
      loading = false;
    }

    const onReport = (message: unknown, sender: chrome.runtime.MessageSender) => {
      if (sender.id !== api.runtime.id || sender.tab?.id !== activeId) return;
      if ((message as { type?: unknown } | null)?.type === 'badge') void refresh();
    };
    const onUpdated = (tabId: number, { url, status }: chrome.tabs.OnUpdatedInfo) => {
      if (tabId === activeId && (url || status === 'complete')) void refresh();
    };
    const onActivated = () => void refresh();

    api.runtime.onMessage.addListener(onReport);
    api.tabs.onUpdated.addListener(onUpdated);
    api.tabs.onActivated.addListener(onActivated);
    void refresh();
    return () => {
      closed = true;
      page?.disconnect();
      api.runtime.onMessage.removeListener(onReport);
      api.tabs.onUpdated.removeListener(onUpdated);
      api.tabs.onActivated.removeListener(onActivated);
    };
  }, [settings]);

  return { tab, totals };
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
  const [settings, setSettings] = useState<Settings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [changed, setChanged] = useState<ReloadTarget>();
  const { tab, totals } = useActiveTab(settings);
  usePauseClock(settings);

  useEffect(() => {
    readSettings().then(
      (stored) => {
        setOpened(stored);
        setSettings(stored);
      },
      () => setError('Could not load settings.'),
    );
  }, []);

  // Most changes reach open pages at once, so only ask for a reload where one is needed.
  useEffect(() => {
    if (!opened || !settings || opened === settings) return;
    let outdated = false;
    findReloadTarget(opened, settings, tab).then(
      (target) => {
        if (!outdated) setChanged(target);
      },
      () => {},
    );
    return () => {
      outdated = true;
    };
  }, [opened, settings, tab]);

  async function save(next: Settings) {
    if (busy) return;
    const focused = document.activeElement;
    setBusy(true);
    setError('');
    try {
      if ((await api.runtime.sendMessage(next)) !== true) throw new Error('Save failed');
      setSettings(next);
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
      await api.tabs.reload(tab.id);
      window.close();
    } catch {
      setError('Reload the tab to apply changes.');
    }
  }

  return {
    settings,
    tab,
    totals,
    busy,
    error,
    changed,
    save,
    reload,
  };
}
