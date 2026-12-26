import { formatChannelName, formatStatCount } from '../../shared/format.ts';
import { UNTIL_RESUMED } from '../../shared/pause.ts';
import { getPlatformInfo } from '../../shared/platforms.ts';
import { pauseMinutesLeft } from './pause.ts';
import type { ActiveTab } from './usePopupState.ts';

export interface TabSummary {
  tone?: 'alert';
  text: string;
}

type SummarizedTab = Pick<ActiveTab, 'platform' | 'channel' | 'status'>;

function nameOf({ platform, channel, status }: SummarizedTab): string {
  const name = channel && formatChannelName(status?.displayName ?? channel);
  return name || getPlatformInfo(platform).name;
}

/** One plain sentence for what is happening on the current tab. */
export function summarizeTab(
  tab: SummarizedTab | undefined,
  on: boolean,
  pausedUntil = 0,
): TabSummary {
  if (!tab) return { text: on ? 'Works on the sites below' : 'Ads can show on the sites below' };
  const { status } = tab;
  const name = nameOf(tab);
  if (status?.state === 'subscribed') return { text: `No ads to block on ${name}` };
  if (!on) return { text: `Ads can show on ${name}` };
  if (pausedUntil === UNTIL_RESUMED) return { text: 'Until you turn it back on' };
  if (pausedUntil > 0) return { text: `Resumes in ${pauseMinutesLeft(pausedUntil)} min` };
  if (!status) return { text: 'Checking this tab…' };
  if (status.adPlaying) return { tone: 'alert', text: 'Ad playing' };
  if (status.state === 'blocking') return { text: 'Blocking an ad now' };
  if (status.blocked <= 0) return { text: `No ads so far on ${name}` };
  const label = status.blocked === 1 ? 'ad blocked' : 'ads blocked';
  return { text: `${formatStatCount(status.blocked)} ${label} on ${name}` };
}
