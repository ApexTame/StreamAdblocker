import { formatChannelName, formatStatCount } from '../../shared/format.ts';
import { getPlatformInfo } from '../../shared/platforms.ts';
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
export function summarizeTab(tab: SummarizedTab | undefined, on: boolean): TabSummary {
  if (!tab) return { text: on ? 'Works on the sites below' : 'Ads can show on the sites below' };
  const { status } = tab;
  const name = nameOf(tab);
  if (status?.state === 'subscribed') return { text: 'Subscribed, nothing to block' };
  if (!on) return { text: `Ads can show on ${name}` };
  if (!status) return { text: 'Checking this tab…' };
  if (status.adPlaying) return { tone: 'alert', text: 'Ad playing' };
  if (status.state === 'blocking') return { text: 'Blocking an ad now' };
  if (status.blocked <= 0) return { text: `No ads so far on ${name}` };
  const label = status.blocked === 1 ? 'ad blocked' : 'ads blocked';
  return { text: `${formatStatCount(status.blocked)} ${label} on ${name}` };
}
