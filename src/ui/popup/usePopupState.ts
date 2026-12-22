import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { isKickUrl, kickChannelFromUrl } from '../../platforms/Kick/channel.ts';
import { isPeacockUrl, peacockAssetFromUrl } from '../../platforms/Peacock/channel.ts';
import { channelFromUrl, isTwitchUrl } from '../../platforms/Twitch/channel.ts';
import { isYouTubeUrl, youtubeIdFromUrl } from '../../platforms/YouTube/channel.ts';
import { api } from '../../shared/api.ts';
import type { PlatformId } from '../../shared/platforms.ts';
import {
  readPlatformTotals,
  readSettings,
  type PlatformTotals,
  type Settings,
} from '../../shared/settings.ts';
import type { TabStatus } from '../../shared/types.ts';

export interface ActiveTab {
  id: number;
  platform: PlatformId;
  channel: string | undefined;
  status?: TabStatus | undefined;
}

const EMPTY_TOTALS: PlatformTotals = { twitch: 0, kick: 0, peacock: 0, youtube: 0 };

function useActiveTab(settings?: Settings) {
  const [tab, setTab] = useState<ActiveTab>();
  const [totals, setTotals] = useState<PlatformTotals>();

  useEffect(() => {
    if (!settings) return;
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
        const platform: PlatformId | undefined = isTwitchUrl(url)
          ? 'twitch'
          : isKickUrl(url)
            ? 'kick'
            : isPeacockUrl(url)
              ? 'peacock'
              : isYouTubeUrl(url)
                ? 'youtube'
                : undefined;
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
            channel:
              platform === 'twitch'
                ? channelFromUrl(url)
                : platform === 'kick'
                  ? kickChannelFromUrl(url)
                  : platform === 'peacock'
                    ? peacockAssetFromUrl(url)
                    : youtubeIdFromUrl(url),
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
      if (current) {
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
  const [changedPlatform, setChangedPlatform] = useState<PlatformId>();
  const { tab, totals } = useActiveTab(settings);

  useEffect(() => {
    readSettings().then(setSettings, () => setError('Could not load settings.'));
  }, []);

  async function save(next: Settings, reloadTarget?: PlatformId) {
    if (busy) return;
    const focused = document.activeElement;
    setBusy(true);
    setError('');
    try {
      if ((await api.runtime.sendMessage(next)) !== true) throw new Error('Save failed');
      setSettings(next);
      if (reloadTarget) setChangedPlatform(reloadTarget);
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
    changedPlatform,
    save,
    reload,
  };
}
