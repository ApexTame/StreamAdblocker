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
  type PopupChange,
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
export type PowerAction = 'on' | 'off' | 'resume';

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

/** A disabled or paused site needs more than a change to its allow list. */
export function canChangeChannel(settings: Settings, platform: PlatformId): boolean {
  return isPlatformBlocking(settings, platform) && !readPause(settings, platform);
}

export function powerChange(
  settings: Settings,
  tab: PowerTarget,
  action: PowerAction,
): PopupChange | undefined {
  if (!tab || !canTogglePower(tab)) return;
  const on = action !== 'off';
  if (tab === 'all') return { type: 'blocking', platform: tab, on };
  const { platform } = tab;
  if (action === 'resume') return { type: 'pause', platform, until: 0 };
  const key = keyOf(tab);
  if (!key) return { type: 'blocking', platform, on };
  if (!canChangeChannel(settings, platform)) return;
  return { type: 'channel', platform, key, allowed: !on };
}

/** A platform whose filters are all off would still block nothing. */
function turnOnPlatform(settings: Settings, id: PlatformId): Settings {
  const enabled = settings.platforms[id] ? settings : setPlatformEnabled(settings, id, true);
  if (isPlatformBlocking(enabled, id)) return enabled;
  return platformOptions(enabled, id).reduce(
    (next, { notice }, index) => (notice ? next : platformOptions(next, id)[index]!.set(true)),
    enabled,
  );
}

export function setPlatformPower(
  settings: Settings,
  platform: PlatformId | 'all',
  on: boolean,
): Settings {
  let next = settings;
  for (const { id } of PLATFORMS) {
    if (platform !== 'all' && platform !== id) continue;
    if (on) next = turnOnPlatform(next, id);
    else if (next.platforms[id]) next = setPlatformEnabled(next, id, false);
    if ((on || platform !== 'all') && next.pausedUntil[id]) next = setPause(next, id, 0);
  }
  return next;
}

/** Off means here: the channel if the tab shows one, and otherwise its platform. */
export function setBlockingHere(settings: Settings, on: boolean, tab: PowerTarget): Settings {
  if (!tab || !canTogglePower(tab)) return settings;
  if (tab === 'all') return setPlatformPower(settings, tab, on);
  const { platform } = tab;
  const key = keyOf(tab);
  if (!key) return setPlatformPower(settings, platform, on);
  const next = setPause(on ? turnOnPlatform(settings, platform) : settings, platform, 0);
  return setChannelAllowed(next, platform, key, !on);
}
