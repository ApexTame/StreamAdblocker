import {
  formatChannelName,
  formatDuration,
  formatStatCount,
  formatTime,
} from '../../shared/format.ts';
import { UNTIL_RESUMED } from '../../shared/pause.ts';
import { getPlatformInfo } from '../../shared/platforms.ts';
import type { AdType, BlockSource, LiveBlocking } from '../../shared/types.ts';
import { pauseMinutesLeft } from './pause.ts';
import { canTogglePower, type PowerTab, type PowerTarget } from './power.ts';

export interface TabSummary {
  tone?: 'alert';
  text: string;
  detail?: string;
}

export interface LiveDetails {
  adType?: string;
  method?: string;
  resolution?: string;
  remaining?: string;
}

const AD_TYPE_LABELS: Record<AdType, string> = {
  preroll: 'Pre-roll ad',
  midroll: 'Mid-roll ad',
  commercial: 'Commercial',
  csai: 'Client-side ad',
  ssai: 'Stitched ad',
  shorts: 'Shorts ad',
};

const SOURCE_AD_LABELS: Record<BlockSource, string> = {
  backup: 'Stream ad',
  archive: 'Stream ad',
  blank: 'Stream ad',
  embed: 'Commercial',
  csai: 'Client-side ad',
  live: 'Live ad',
  vod: 'VOD ad',
  video: 'Video ad',
  endStream: 'End-of-stream ad',
  banners: 'Banner ad',
};

const SOURCE_METHOD_LABELS: Partial<Record<BlockSource, string>> = {
  backup: 'Live backup',
  archive: 'Archive',
  blank: 'Blank fallback',
  embed: 'Clean stream',
  csai: 'Stripped',
};

const SECOND_MS = 1_000;

/** How long until the seconds left of a live ad countdown change, or undefined while none ticks. */
export function nextLiveTick(endsAt?: number, now = Date.now()): number | undefined {
  if (endsAt === undefined) return undefined;
  const remaining = endsAt - now;
  if (remaining <= 0) return undefined;
  return (remaining % SECOND_MS || SECOND_MS) + 1;
}

export function describeLiveBlocking(
  live: LiveBlocking | undefined,
  now = Date.now(),
): LiveDetails | undefined {
  if (!live) return undefined;
  const adType = live.adType
    ? AD_TYPE_LABELS[live.adType]
    : live.source
      ? SOURCE_AD_LABELS[live.source]
      : undefined;

  let method = live.source ? SOURCE_METHOD_LABELS[live.source] : undefined;
  if (!method && live.adType === 'preroll' && (live.source === 'live' || live.source === 'vod')) {
    method = live.source === 'vod' ? 'VOD' : 'Live';
  } else if (!method && live.adType === 'ssai' && live.source === 'video') {
    method = 'Skipped';
  }

  const resolution = live.resolution;
  let remaining: string | undefined;
  if (live.endsAt !== undefined) {
    const seconds = Math.ceil((live.endsAt - now) / SECOND_MS);
    remaining = seconds > 0 ? `${formatTime(seconds)} left` : 'Ending…';
  }

  if (!adType && !method && !resolution && !remaining) return undefined;
  return {
    ...(adType ? { adType } : {}),
    ...(method ? { method } : {}),
    ...(resolution ? { resolution } : {}),
    ...(remaining ? { remaining } : {}),
  };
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
