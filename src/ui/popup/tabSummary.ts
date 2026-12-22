import { formatStatCount } from '../../shared/format.ts';
import type { TabStatus } from '../../shared/types.ts';

export interface TabSummary {
  tone: 'on' | 'idle' | 'warn' | 'alert';
  text: string;
}

interface TabProtection {
  blocking: boolean;
  allowed: boolean;
}

/** One plain sentence for what is happening on the current tab. */
export function summarizeTab(
  status: TabStatus | undefined,
  { blocking, allowed }: TabProtection,
): TabSummary {
  if (!blocking) return { tone: 'idle', text: 'Blocking is off' };
  if (!status) return { tone: 'idle', text: 'Checking this tab…' };
  if (status.state === 'subscribed') return { tone: 'idle', text: 'Subscribed, nothing to block' };
  if (allowed) return { tone: 'warn', text: 'Ads allowed here' };
  if (status.adPlaying) return { tone: 'alert', text: 'Ad playing' };
  if (status.state === 'off') return { tone: 'idle', text: 'Blocking is off' };
  if (status.state === 'blocking') return { tone: 'on', text: 'Blocking an ad now' };
  if (status.blocked <= 0) return { tone: 'on', text: 'No ads so far' };
  return {
    tone: 'on',
    text: status.blocked === 1 ? '1 ad blocked' : `${formatStatCount(status.blocked)} ads blocked`,
  };
}
