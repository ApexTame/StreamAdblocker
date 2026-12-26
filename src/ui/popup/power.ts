import { PLATFORMS, type PlatformId } from '../../shared/platforms.ts';
import type { Settings } from '../../shared/settings.ts';
import {
  allowListKey,
  isChannelAllowed,
  isPlatformBlocking,
  platformOptions,
  setChannelAllowed,
  setPlatformEnabled,
} from './options.ts';
import type { ActiveTab } from './usePopupState.ts';

export type PowerTab = Pick<ActiveTab, 'platform' | 'channel' | 'status'>;

const keyOf = ({ platform, channel, status }: PowerTab) =>
  allowListKey(platform, channel, status?.creatorId);

export function isBlockingHere(settings: Settings, tab?: PowerTab): boolean {
  if (!tab) return PLATFORMS.some(({ id }) => settings.platforms[id]);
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
export function setBlockingHere(settings: Settings, on: boolean, tab?: PowerTab): Settings {
  if (!tab) {
    return PLATFORMS.reduce((next, { id }) => setPlatformEnabled(next, id, on), settings);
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
