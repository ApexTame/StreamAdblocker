import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { channelFromUrl, platformFromUrl } from '../../platforms/urls.ts';
import { api } from '../../shared/api.ts';
import { PLATFORMS, type PlatformId } from '../../shared/platforms.ts';
import {
  readPlatformTotals,
  readSettings,
  type PlatformTotals,
  type Settings,
} from '../../shared/settings.ts';
import type { TabStatus } from '../../shared/types.ts';
import { readPause } from './pause.ts';

export interface ActiveTab {
  id: number;
  platform: PlatformId;
  channel: string | undefined;
  status?: TabStatus | undefined;
}

/** Whose pages have to be loaded again before a change applies to them. */
export type ReloadTarget = PlatformId | 'all';

const EMPTY_TOTALS: PlatformTotals = { twitch: 0, kick: 0, peacock: 0, youtube: 0 };

function useActiveTab(settings?: Settings) {
  const [tab, setTab] = useState<ActiveTab>();
  const [totals, setTotals] = useState<PlatformTotals>();

  useEffect(() => {
    if (!settings) return;
    // Reading again also keeps the time left of a pause up to date.
    const paused = PLATFORMS.some(({ id }) => readPause(settings, id) > 0);
    let closed = false;
    let timer: number;

    async function refresh() {
      let current: ActiveTab | undefined;
      let nextTotals: PlatformTotals;
      try {
        const [[active], storedTotals] = await Promise.all([
          api.tabs.query({ active: true, currentWindow: true }),
          readPlatformTotals(),
        ]);
        nextTotals = { ...storedTotals };
        if (closed) return;
        setTotals((previous) => previous ?? storedTotals);
        const url = active?.url ?? '';
        const platform = platformFromUrl(url);
        if (active?.id !== undefined && platform) {
          // Status can wait on a profile lookup, so reserve the tab's row before it resolves.
          const pending: ActiveTab = { id: active.id, platform, channel: undefined };
          setTab((previous) => previous ?? pending);
          const status: TabStatus | undefined = await api.runtime.sendMessage({
            type: 'status',
            tabId: active.id,
          });
          current = {
            id: active.id,
            platform,
            channel: channelFromUrl(platform, url),
            status,
          };
          if (status?.totalBlocked !== undefined) {
            nextTotals[platform] = status.totalBlocked;
          }
        }
      } catch {
        nextTotals = await readPlatformTotals().catch(() => EMPTY_TOTALS);
      }
      if (closed) return;
      setTab(current);
      setTotals(nextTotals);
      if (current || paused) {
        timer = window.setTimeout(refresh, 2000);
      }
    }

    void refresh();
    return () => {
      closed = true;
      window.clearTimeout(timer);
    };
  }, [settings]);

  return { tab, totals };
}

export function usePopupState() {
  const [settings, setSettings] = useState<Settings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [changed, setChanged] = useState<ReloadTarget>();
  const { tab, totals } = useActiveTab(settings);

  useEffect(() => {
    readSettings().then(setSettings, () => setError('Could not load settings.'));
  }, []);

  async function save(next: Settings, reloadTarget?: ReloadTarget) {
    if (busy) return;
    const focused = document.activeElement;
    setBusy(true);
    setError('');
    try {
      if ((await api.runtime.sendMessage(next)) !== true) throw new Error('Save failed');
      setSettings(next);
      if (reloadTarget) setChanged(reloadTarget);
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
