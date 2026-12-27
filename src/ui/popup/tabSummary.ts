import { formatChannelName, formatDuration, formatStatCount } from '../../shared/format.ts';
import { UNTIL_RESUMED } from '../../shared/pause.ts';
import { getPlatformInfo } from '../../shared/platforms.ts';
import { pauseMinutesLeft } from './pause.ts';
import { canTogglePower, type PowerTab, type PowerTarget } from './power.ts';

export interface TabSummary {
  tone?: 'alert';
  text: string;
  detail?: string;
}

function nameOf({ platform, channel, status }: PowerTab): string {
  const name = channel && formatChannelName(status?.displayName ?? channel);
  return name || getPlatformInfo(platform).name;
}

export function summarizeTab(tab: PowerTarget, on: boolean, pausedUntil = 0): TabSummary {
  if (tab === 'all') {
    return { text: on ? 'Works on the sites below' : 'Ads can show on the sites below' };
  }
  if (tab === null || tab?.status === null) return { text: 'Could not check this tab' };
  if (!tab?.status) return { text: 'Checking this tab…' };
  const { status } = tab;
  const name = nameOf(tab);
  if (status.state === 'subscribed') return { text: `No ads to block on ${name}` };
  if (!canTogglePower(tab)) return { text: 'YouTube creator unavailable' };
  if (!on) return { text: `Ads can show on ${name}` };
  if (pausedUntil === UNTIL_RESUMED) return { text: 'Until you turn it back on' };
  if (pausedUntil > 0) return { text: `Resumes in ${pauseMinutesLeft(pausedUntil)} min` };
  if (status.adPlaying) return { tone: 'alert', text: 'Ad playing' };
  if (status.state === 'blocking') return { text: 'Blocking an ad now' };
  if (status.blocked <= 0) return { text: `No ads so far on ${name}` };
  const label = status.blocked === 1 ? 'ad blocked' : 'ads blocked';
  const saved = formatDuration(status.savedSec ?? 0);
  return {
    text: `${formatStatCount(status.blocked)} ${label} on ${name}`,
    ...(saved ? { detail: `${saved} saved` } : {}),
  };
}
