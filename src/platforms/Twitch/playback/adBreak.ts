import { addBounded } from '../../../shared/bounded.ts';
import { formatResolution } from '../../../shared/format.ts';
import type { Activity, AdType } from '../../../shared/types.ts';
import type { AdDetection } from './hls/ads.ts';
import type { Variant } from './hls/manifest.ts';

function qualityTag(variant: Variant): string {
  if (!variant.height) return 'HD';
  return variant.height >= 720 ? 'HD' : `${variant.height}p`;
}

function adSegmentKey(uri: string, base: string): string {
  if (URL.canParse(uri, base)) {
    const resolved = new URL(uri, base);
    return `${resolved.origin}${resolved.pathname}`;
  }
  return uri;
}

/** Merges [start, end] into sorted disjoint ranges and returns only the newly covered ms. */
function claimTimeRange(ranges: Array<[number, number]>, start: number, end: number): number {
  if (!(end > start)) return 0;
  let first = 0;
  while (first < ranges.length && ranges[first]![1] < start - 1) first++;

  let cursor = start;
  let uncovered = 0;
  let next = first;
  const merged: [number, number] = [start, end];
  while (next < ranges.length && ranges[next]![0] <= end + 1) {
    const [from, to] = ranges[next++]!;
    if (from > cursor) uncovered += Math.min(from, end) - cursor;
    cursor = Math.min(end, Math.max(cursor, to));
    merged[0] = Math.min(merged[0], from);
    merged[1] = Math.max(merged[1], to);
  }
  ranges.splice(first, next - first, merged);
  if (ranges.length > 64) ranges.shift();
  return uncovered + (end - cursor);
}

export interface AdCreditLedger {
  lastAdPoll: number;
  lastAdAt: number;
  idlePoll: number;
  blocking: boolean;
  seenSegments: Set<string>;
  seenPlannedIds: Set<string>;
  creditedRanges: Array<[number, number]>;
}

export function createAdCreditLedger(): AdCreditLedger {
  return {
    lastAdPoll: -1,
    lastAdAt: 0,
    idlePoll: -1,
    blocking: false,
    seenSegments: new Set(),
    seenPlannedIds: new Set(),
    creditedRanges: [],
  };
}

export interface AdCreditContext {
  detection: AdDetection;
  playlistUrl: string;
}

export interface BlockingOutput {
  source: 'backup' | 'archive' | 'blank' | 'csai';
  credit: AdCreditContext;
  variant?: Variant | undefined;
}

function consumeAdDurations(
  ledger: AdCreditLedger,
  { detection, playlistUrl }: AdCreditContext,
  source: BlockingOutput['source'],
): number {
  let total = 0;
  for (const seg of detection.adMedia) {
    if (seg.time !== undefined) {
      total +=
        claimTimeRange(ledger.creditedRanges, seg.time, seg.time + seg.duration * 1_000) / 1_000;
    } else {
      const key = adSegmentKey(seg.uri, playlistUrl);
      if (ledger.seenSegments.has(key)) continue;
      addBounded(ledger.seenSegments, key, 1_024);
      total += seg.duration;
    }
  }
  // Remember blanked segments for later polls, but no stream video was delivered.
  if (source === 'blank') return 0;
  if (detection.stitched) return total;
  for (const marker of detection.plannedAds) {
    if (marker.start !== undefined && marker.end !== undefined) {
      total += claimTimeRange(ledger.creditedRanges, marker.start, marker.end) / 1_000;
    } else if (!ledger.seenPlannedIds.has(marker.id)) {
      addBounded(ledger.seenPlannedIds, marker.id, 256);
      total += marker.duration;
    }
  }
  return total;
}

// Clean streaks and roll hints belong to one rendition. The channel ledger orders
// observations and counts ad time across simultaneous renditions.
export function createBreakTracker(
  ledger: AdCreditLedger,
  channel: string,
  onActivity: ((event: Activity) => void) | undefined,
) {
  let cleanCount = 0;
  let lastCleanPoll = -1;
  let seenLive = false;
  let adType: AdType | undefined;
  let statedType: AdType | undefined;

  function observeAd(id: number, now: number, detection: AdDetection) {
    if (id > ledger.lastAdPoll) {
      ledger.lastAdPoll = id;
      ledger.lastAdAt = now;
    }
    cleanCount = 0;
    statedType = detection.rollType ?? statedType;
    if (detection.kind === 'ssai') adType = statedType ?? (seenLive ? 'midroll' : 'ssai');
    else adType = statedType ?? (detection.stitched ? 'ssai' : 'csai');
  }

  // Registering a blank can start another poll before finishLive increments the streak.
  function observeLive(id: number) {
    if (lastCleanPoll < ledger.lastAdPoll) cleanCount = 0;
    lastCleanPoll = id;
    seenLive = true;
    statedType = undefined;
  }

  function finishLive(trailing: boolean, now: number): boolean {
    cleanCount++;
    return trailing ? cleanCount >= 2 : cleanCount >= 3 && now - ledger.lastAdAt >= 6000;
  }

  function end(id: number) {
    adType = statedType = undefined;
    if (id <= ledger.lastAdPoll || id <= ledger.idlePoll) return;
    ledger.idlePoll = id;
    if (ledger.blocking) {
      ledger.blocking = false;
      onActivity?.({ id: channel, state: 'idle' });
    }
  }

  function report(id: number, { source, credit, variant }: BlockingOutput) {
    if (id <= ledger.idlePoll) return;
    ledger.blocking = true;
    const remainingSec = credit.detection.remainingSec;
    const savedSec = consumeAdDurations(ledger, credit, source);
    const quality = source === 'archive' ? 'Archive' : variant && qualityTag(variant);
    const resolution = variant && formatResolution(variant.height);
    onActivity?.({
      id: channel,
      state: 'blocking',
      source,
      ...(adType ? { adType } : {}),
      ...(quality ? { quality } : {}),
      ...(resolution ? { resolution } : {}),
      ...(remainingSec !== undefined ? { remainingSec } : {}),
      ...(savedSec > 0 ? { savedSec } : {}),
    });
  }

  return {
    observeAd,
    observeLive,
    finishLive,
    end,
    report,
    get active() {
      return adType !== undefined;
    },
  };
}
