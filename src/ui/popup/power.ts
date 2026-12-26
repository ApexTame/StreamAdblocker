import { channelFromUrl, platformFromUrl } from '../../platforms/urls.ts';
import { PLATFORMS, type PlatformId } from '../../shared/platforms.ts';
import type { Settings } from '../../shared/settings.ts';
import type { TabStatus } from '../../shared/types.ts';
import {
  allowListKey,
  isChannelAllowed,
  isPlatformBlocking,
  platformOptions,
  setChannelAllowed,
  setPlatformEnabled,
} from './options.ts';
import { readPause, setPause } from './pause.ts';

export interface PowerTab {
  platform: PlatformId;
  channel: string | undefined;
  status?: TabStatus | null | undefined;
}

export interface ActiveTab extends PowerTab {
  id: number;
  url: string;
}

export type PopupTarget = ActiveTab | 'all' | null | undefined;
export type PowerTarget = PowerTab | 'all' | null | undefined;

export function targetForTab(
  tab?: Pick<chrome.tabs.Tab, 'id' | 'url' | 'pendingUrl' | 'status'>,
): PopupTarget {
  if (!tab || tab.id === undefined || !Number.isInteger(tab.id) || tab.id < 0) return null;
  if (tab.pendingUrl || tab.status === 'loading') return undefined;
  const { id, url } = tab;
  if (!url || !URL.canParse(url)) return null;
  const platform = platformFromUrl(url);
  return platform ? { id, url, platform, channel: channelFromUrl(platform, url) } : 'all';
}

export function sameTarget(expected: PopupTarget, actual: PopupTarget): boolean {
  if (!expected || !actual) return false;
  if (expected === 'all' || actual === 'all') return expected === actual;
  return expected.id === actual.id && expected.url === actual.url;
}

const keyOf = ({ platform, channel, status }: PowerTab) =>
  allowListKey(platform, channel, status?.creatorId);

export function canTogglePower(target: PowerTarget): boolean {
  if (target === 'all') return true;
  if (!target?.status || target.status.state === 'subscribed') return false;
  return target.platform !== 'youtube' || !target.channel || keyOf(target) !== undefined;
}

export function isBlockingHere(settings: Settings, tab: PowerTarget): boolean {
  if (!tab) return false;
  if (tab === 'all') {
    return PLATFORMS.some(({ id }) => isPlatformBlocking(settings, id) && !readPause(settings, id));
  }
  return (
    isPlatformBlocking(settings, tab.platform) &&
    !isChannelAllowed(settings, tab.platform, keyOf(tab))
  );
}

/** A platform whose filters are all off would still block nothing. */
function turnOnPlatform(settings: Settings, id: PlatformId): Settings {
  const enabled = setPlatformEnabled(settings, id, true);
  if (isPlatformBlocking(enabled, id)) return enabled;
  return platformOptions(enabled, id).reduce(
    (next, { notice }, index) => (notice ? next : platformOptions(next, id)[index]!.set(true)),
    enabled,
  );
}

/** Off means here: the channel if the tab shows one, and otherwise its platform. */
export function setBlockingHere(settings: Settings, on: boolean, tab: PowerTarget): Settings {
  if (!tab || !canTogglePower(tab)) return settings;
  if (tab === 'all') {
    return PLATFORMS.reduce(
      (next, { id }) =>
        on ? setPause(turnOnPlatform(next, id), id, 0) : setPlatformEnabled(next, id, false),
      settings,
    );
  }
  const { platform } = tab;
  const key = keyOf(tab);
  if (on) {
    const next = turnOnPlatform(settings, platform);
    return key ? setChannelAllowed(next, platform, key, false) : next;
  }
  return key
    ? setChannelAllowed(settings, platform, key, true)
    : setPlatformEnabled(settings, platform, false);
}
