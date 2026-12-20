import { useEffect, useState } from 'react';
import { isKickUrl, kickChannelFromUrl } from '../../platforms/Kick/channel.ts';
import { isPeacockUrl, peacockAssetFromUrl } from '../../platforms/Peacock/channel.ts';
import { channelFromUrl, isTwitchUrl } from '../../platforms/Twitch/channel.ts';
import { isYouTubeUrl, youtubeIdFromUrl } from '../../platforms/YouTube/channel.ts';
import { api } from '../../shared/api.ts';
import type { PlatformId } from '../../shared/platforms.ts';
import {
  readPlatformTotals,
  readSettings,
  type KickSettings,
  type PeacockSettings,
  type PlatformTotals,
  type Settings,
  type YouTubeSettings,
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
  const [totals, setTotals] = useState<PlatformTotals>(EMPTY_TOTALS);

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
    if (busy) return false;
    setBusy(true);
    setError('');
    try {
      if ((await api.runtime.sendMessage(next)) !== true) throw new Error('Save failed');
      setSettings(next);
      if (reloadTarget) setChangedPlatform(reloadTarget);
      return true;
    } catch {
      setError('Could not save settings. Try again.');
      return false;
    } finally {
      setBusy(false);
    }
  }

  function update(patch: Partial<Settings>) {
    if (!settings) return Promise.resolve(false);
    const next: Settings = {
      ...settings,
      ...patch,
      platforms: patch.platforms
        ? { ...settings.platforms, ...patch.platforms }
        : settings.platforms,
      kick: patch.kick ? { ...settings.kick, ...patch.kick } : settings.kick,
      peacock: patch.peacock ? { ...settings.peacock, ...patch.peacock } : settings.peacock,
      youtube: patch.youtube ? { ...settings.youtube, ...patch.youtube } : settings.youtube,
    };
    const needsTwitchReload =
      patch.stream !== undefined || patch.display !== undefined || patch.whitelist !== undefined;
    return save(next, needsTwitchReload ? 'twitch' : undefined);
  }

  function updateKick(patch: Partial<KickSettings>) {
    if (!settings) return Promise.resolve(false);
    const next: Settings = {
      ...settings,
      kick: { ...settings.kick, ...patch },
    };
    const needsKickReload =
      patch.live !== undefined ||
      patch.vod !== undefined ||
      patch.endStream !== undefined ||
      patch.banners !== undefined ||
      patch.whitelist !== undefined;
    return save(next, needsKickReload ? 'kick' : undefined);
  }

  function updatePeacock(patch: Partial<PeacockSettings>) {
    if (!settings) return Promise.resolve(false);
    const next: Settings = {
      ...settings,
      peacock: { ...settings.peacock, ...patch },
    };
    const needsPeacockReload = patch.vod !== undefined || patch.live !== undefined;
    return save(next, needsPeacockReload ? 'peacock' : undefined);
  }

  function updateYouTube(patch: Partial<YouTubeSettings>) {
    if (!settings) return Promise.resolve(false);
    const next: Settings = {
      ...settings,
      youtube: { ...settings.youtube, ...patch },
    };
    const needsYouTubeReload = patch.video !== undefined || patch.banners !== undefined;
    return save(next, needsYouTubeReload ? 'youtube' : undefined);
  }

  function togglePlatform(id: PlatformId, enabled: boolean) {
    if (!settings) return Promise.resolve(false);
    const next: Settings = {
      ...settings,
      platforms: { ...settings.platforms, [id]: enabled },
    };
    return save(next, id);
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
    update,
    updateKick,
    updatePeacock,
    updateYouTube,
    togglePlatform,
    reload,
  };
}
