import { addBounded } from '../../../shared/bounded.ts';
import { formatResolution } from '../../../shared/format.ts';
import type { Activity, AdType, BlockSource } from '../../../shared/types.ts';
import { isHdQuality, type BackupPool, type BackupResult } from './backups.ts';
import {
  alignLive,
  archiveWindow,
  blankAdSegments,
  detectAds,
  isCleanBackup,
  resolveMedia,
  stripAdMarkers,
  type AdDetection,
  type BlankUriRegistrar,
  type Variant,
} from './hls.ts';

const RECOVERY_DEADLINE_MS = 2800;
const HD_PROBE_DEADLINE_MS = 1500;
const UPGRADE_INTERVAL_MS = 10_000;
const HD_UPGRADE_DEADLINE_MS = 1800;
const UPGRADE_MAX_AGE_MS = 3000;
const MIN_ADVANCE_STALL_MS = 4500;
const MAX_ADVANCE_STALL_MS = 12_000;
const ADVANCE_STALL_MARGIN_MS = 2500;
const BACKUP_SWITCH_LAG_SEGS = 2;

function lastSequence(text: string): number | undefined {
  const first = /^#EXT-X-MEDIA-SEQUENCE:(\d+)/m.exec(text);
  const count = text.match(/^#EXTINF:/gm)?.length;
  if (first && count) return Number(first[1]) + count - 1;
}

// Adapts stall detection to the stream's actual segment length (e.g. 4.167s / TARGETDURATION:6
// streams naturally hold the same media sequence for 4–6s between segment rolls).
function advanceStallMs(text: string): number {
  const target = /^#EXT-X-TARGETDURATION:(\d+(?:\.\d+)?)/m.exec(text);
  let maxSec = target ? Number(target[1]) : 0;
  if (!(maxSec > 0)) {
    for (const match of text.matchAll(/^#EXTINF:(\d+(?:\.\d+)?),/gm)) {
      const sec = Number(match[1]);
      if (sec > maxSec) maxSec = sec;
    }
  }
  if (!(maxSec > 0)) return MIN_ADVANCE_STALL_MS;
  return Math.max(
    MIN_ADVANCE_STALL_MS,
    Math.min(MAX_ADVANCE_STALL_MS, Math.ceil(maxSec * 1000) + ADVANCE_STALL_MARGIN_MS),
  );
}

function qualityTag(variant?: Variant): string {
  if (!variant?.height) return 'HD';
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
  let uncovered = 0;
  let cursor = start;
  let mergeStart = start;
  let mergeEnd = end;
  const next: Array<[number, number]> = [];
  let inserted = false;

  for (const [rStart, rEnd] of ranges) {
    if (rEnd < start - 1) {
      next.push([rStart, rEnd]);
      continue;
    }
    if (rStart > end + 1) {
      if (!inserted) {
        next.push([mergeStart, mergeEnd]);
        inserted = true;
      }
      next.push([rStart, rEnd]);
      continue;
    }
    if (rStart > cursor) uncovered += Math.min(rStart, end) - cursor;
    if (rEnd > cursor) cursor = Math.min(rEnd, end);
    mergeStart = Math.min(mergeStart, rStart);
    mergeEnd = Math.max(mergeEnd, rEnd);
  }
  if (cursor < end) uncovered += end - cursor;
  if (!inserted) next.push([mergeStart, mergeEnd]);
  if (next.length > 64) next.splice(0, next.length - 64);
  ranges.length = 0;
  ranges.push(...next);
  return uncovered;
}

export interface AdCreditLedger {
  seenSegments: Set<string>;
  seenPlannedIds: Set<string>;
  creditedRanges: Array<[number, number]>;
}

export function createAdCreditLedger(): AdCreditLedger {
  return {
    seenSegments: new Set(),
    seenPlannedIds: new Set(),
    creditedRanges: [],
  };
}

interface AdCreditContext {
  detection: AdDetection;
  playlistUrl: string;
}

interface PendingUpgrade {
  result: BackupResult;
  fetchedAt: number;
}

interface Poll {
  id: number;
  result?: Promise<string>;
  controller?: AbortController;
}

export interface RecoveryOptions {
  request: typeof fetch;
  channel: string;
  target: Variant;
  pool: BackupPool;
  ledger?: AdCreditLedger;
  onBlankUri: BlankUriRegistrar;
  onActivity?: ((event: Activity) => void) | undefined;
}

// Keep the sequence timeline across breaks. Prefer HD live, then low-latency live,
// then delayed DVR, probing for real-time upgrades without blocking the current poll.
export function recovery({
  request,
  channel,
  target,
  pool,
  ledger = createAdCreditLedger(),
  onBlankUri,
  onActivity,
}: RecoveryOptions) {
  const timeline: { offset?: number; discontinuity?: number } = {};
  let activeBackup: Pick<BackupResult, 'variant' | 'candidateId'> | undefined;
  let archiveState:
    { base: number; newest: number; advancedAt: number; playing: boolean } | undefined;
  let lastAd = 0;
  let cleanCount = 0;
  let active = false;
  let latest: Poll;
  let changed = false;
  let seenLive = false;
  let breakAdType: AdType | undefined;
  let remainingSec: number | undefined;
  let lastSeq: number | undefined;
  let advancedAt = 0;
  let lastUpgradeAt = 0;
  let pendingUpgrade: PendingUpgrade | undefined;
  let probe: AbortController | undefined;

  function cancelUpgrade() {
    probe?.abort();
    probe = undefined;
    pendingUpgrade = undefined;
  }

  function clearBreakState() {
    cancelUpgrade();
    activeBackup = undefined;
    archiveState = undefined;
    breakAdType = undefined;
    if (active) onActivity?.({ id: channel, state: 'idle' });
    active = false;
  }

  function consumeAdDurations(
    { detection, playlistUrl }: AdCreditContext,
    source: BlockSource,
  ): number {
    let total = 0;
    if (detection.kind === 'ssai') {
      for (const seg of detection.adMedia) {
        let addedSec = 0;
        if (seg.time !== undefined) {
          addedSec =
            claimTimeRange(ledger.creditedRanges, seg.time, seg.time + seg.duration * 1_000) /
            1_000;
        } else {
          const key = adSegmentKey(seg.uri, playlistUrl);
          if (!ledger.seenSegments.has(key)) {
            addBounded(ledger.seenSegments, key, 1_024);
            addedSec = seg.duration;
          }
        }
        // Blank fallback does not deliver stream video during the break, so it saves no viewing time.
        if (source !== 'blank' && addedSec > 0) total += addedSec;
      }
      return total;
    }
    if (detection.kind === 'marked_live' && !detection.stitched && detection.activeMarker) {
      for (const marker of detection.plannedAds) {
        if (marker.start !== undefined && marker.end !== undefined) {
          const addedSec = claimTimeRange(ledger.creditedRanges, marker.start, marker.end) / 1_000;
          if (addedSec > 0) total += addedSec;
        } else if (!ledger.seenPlannedIds.has(marker.id)) {
          addBounded(ledger.seenPlannedIds, marker.id, 256);
          total += marker.duration;
        }
      }
    }
    return total;
  }

  function isAdvancing(
    text: string,
    end: number | undefined,
    previous = lastSeq,
    since = advancedAt,
  ): boolean {
    return (
      previous === undefined ||
      end === undefined ||
      end > previous ||
      (end === previous && Date.now() - since < advanceStallMs(text))
    );
  }

  async function pollVariant(variant: Variant, signal: AbortSignal) {
    const response = await request(variant.url, {
      signal,
      credentials: 'omit',
      cache: 'no-store',
    });
    if (response.ok) return { url: variant.url, body: await response.text() };
  }

  function recordOutput(
    text: string,
    source?: BlockSource,
    quality?: string,
    resolution?: string,
    credit?: AdCreditContext,
  ) {
    const end = lastSequence(text);
    if (end !== undefined) {
      if (lastSeq !== end) advancedAt = Date.now();
      lastSeq = end;
    }

    if (source) {
      changed = true;
      active = true;
      const savedSec = credit ? consumeAdDurations(credit, source) : 0;
      onActivity?.({
        id: channel,
        state: 'blocking',
        source,
        ...(breakAdType ? { adType: breakAdType } : {}),
        ...(quality ? { quality } : {}),
        ...(resolution ? { resolution } : {}),
        ...(remainingSec !== undefined ? { remainingSec } : {}),
        ...(savedSec > 0 ? { savedSec } : {}),
      });
    }
    return text;
  }

  function acceptBackup(
    found: BackupResult,
    switching = true,
    credit?: AdCreditContext,
  ): string | undefined {
    if (found.body.includes('#EXT-X-ENDLIST')) return;
    let clean: string | undefined;
    try {
      clean = resolveMedia(found.body, found.variant.url);
    } catch {
      return;
    }
    if (!clean) return;

    const next = { ...timeline };
    const aligned = alignLive(clean, next, true);
    const end = lastSequence(aligned);
    if (switching) {
      if (lastSeq !== undefined && end !== undefined && end < lastSeq - BACKUP_SWITCH_LAG_SEGS)
        return;
      cancelUpgrade();
      lastUpgradeAt = Date.now();
      activeBackup = { variant: found.variant, candidateId: found.candidateId };
      archiveState = undefined;
    } else if (!isAdvancing(aligned, end)) {
      return;
    }

    Object.assign(timeline, next);
    return recordOutput(
      aligned,
      'backup',
      qualityTag(found.variant),
      formatResolution(found.variant.height),
      credit,
    );
  }

  function acceptArchive(
    native: string,
    archive: { url: string; body: string; variant?: Variant },
    credit?: AdCreditContext,
  ): string | undefined {
    if (archive.body.includes('#EXT-X-ENDLIST')) return;
    const nextSeq = (lastSeq ?? lastSequence(native) ?? 0) + 1;
    const windowed = archiveWindow(
      archive.body,
      archive.url,
      archiveState?.base ?? null,
      nextSeq,
      archiveState?.newest ?? null,
    );
    if (!windowed || (lastSeq !== undefined && windowed.newest < lastSeq)) return;
    if (
      archiveState &&
      !isAdvancing(windowed.text, windowed.newest, archiveState.newest, archiveState.advancedAt)
    )
      return;

    if (!archiveState?.playing) lastUpgradeAt = Date.now();
    archiveState = {
      playing: true,
      base: windowed.base,
      newest: windowed.newest,
      advancedAt: archiveState?.newest === windowed.newest ? archiveState.advancedAt : Date.now(),
    };
    return recordOutput(
      windowed.text,
      'archive',
      'Archive',
      archive.variant ? formatResolution(archive.variant.height) : undefined,
      credit,
    );
  }

  function consumeUpgrade(credit?: AdCreditContext): string | undefined {
    const ready = pendingUpgrade;
    pendingUpgrade = undefined;
    if (ready && Date.now() - ready.fetchedAt <= UPGRADE_MAX_AGE_MS) {
      return acceptBackup(ready.result, true, credit);
    }
  }

  function startUpgradeProbe(fromArchive: boolean, signal?: AbortSignal | null) {
    const now = Date.now();
    if (probe || now - lastUpgradeAt < UPGRADE_INTERVAL_MS) return;
    lastUpgradeAt = now;
    const controller = new AbortController();
    probe = controller;
    const budget = AbortSignal.any([
      controller.signal,
      ...(signal ? [signal] : []),
      AbortSignal.timeout(fromArchive ? RECOVERY_DEADLINE_MS : HD_UPGRADE_DEADLINE_MS),
    ]);
    void (async () => {
      const hdBudget = fromArchive
        ? AbortSignal.any([budget, AbortSignal.timeout(HD_PROBE_DEADLINE_MS)])
        : budget;
      let result = await pool
        .fetchCleanBackup(target, hdBudget, { tier: 'hd', forceFresh: true })
        .catch(() => undefined);
      if (fromArchive && !result && !budget.aborted) {
        result = await pool
          .fetchCleanBackup(target, budget, { tier: 'fallback', forceFresh: true })
          .catch(() => undefined);
      }
      if (result && !budget.aborted && probe === controller) {
        pendingUpgrade = { result, fetchedAt: Date.now() };
      }
    })().finally(() => {
      if (probe === controller) probe = undefined;
    });
  }

  async function recover(
    current: Poll,
    body: string,
    playlistUrl: string,
    signal?: AbortSignal | null,
  ): Promise<string> {
    const detection = detectAds(body);
    const credit: AdCreditContext = { detection, playlistUrl };
    const now = Date.now();
    remainingSec = detection.remainingSec;

    if (detection.kind !== 'ssai') {
      const native = alignLive(body, timeline, changed);
      const cleaned = detection.kind === 'marked_live' ? stripAdMarkers(native) : native;
      if (detection.stitched || detection.activeMarker) {
        lastAd = now;
        cleanCount = 0;
        breakAdType = detection.rollType ?? breakAdType ?? 'csai';
        pool.prewarm();
        return recordOutput(
          cleaned,
          'csai',
          qualityTag(target),
          formatResolution(target.height),
          credit,
        );
      }
      seenLive = true;
      if (++cleanCount >= 3 && now - lastAd >= 6000) clearBreakState();
      return recordOutput(cleaned);
    }

    // TWITCH-LIVE-SEQUENCE identifies the first live segment after leading ads.
    if (
      detection.trailingLiveOnly &&
      ((!activeBackup && !archiveState?.playing) || detection.liveSegments >= 3)
    ) {
      seenLive = true;
      const trimmed = blankAdSegments(body, playlistUrl, onBlankUri, detection);
      if (++cleanCount >= 2) clearBreakState();
      return recordOutput(alignLive(trimmed, timeline, changed));
    }

    // A zero-based pre-roll cannot seed the live timeline.
    const isZeroBasedAd = /^#EXT-X-MEDIA-SEQUENCE:0(?:\r?$)/m.test(body);
    breakAdType =
      detection.rollType ??
      breakAdType ??
      (isZeroBasedAd && !seenLive ? 'preroll' : seenLive ? 'midroll' : 'ssai');
    const native =
      timeline.offset !== undefined || !isZeroBasedAd ? alignLive(body, timeline, changed) : body;
    lastAd = now;
    cleanCount = 0;

    current.controller = new AbortController();
    const limited = AbortSignal.any([
      current.controller.signal,
      AbortSignal.timeout(RECOVERY_DEADLINE_MS),
      ...(signal ? [signal] : []),
    ]);
    const backup = activeBackup;
    const fromArchive = !!archiveState?.playing;

    if (backup || fromArchive) {
      const ready = consumeUpgrade(credit);
      if (ready) return ready;
      if (fromArchive || (backup && !isHdQuality(backup.variant, target)))
        startUpgradeProbe(fromArchive, signal);

      const polled = backup
        ? await pollVariant(backup.variant, limited).catch(() => undefined)
        : await pool.fetchArchivePlaylist(target, limited).catch(() => undefined);
      signal?.throwIfAborted();
      if (current !== latest) return latest.result!;
      const upgraded = consumeUpgrade(credit);
      if (upgraded) return upgraded;
      if (backup) {
        const text = polled?.body;
        const accepted = text && acceptBackup({ ...backup, body: text }, false, credit);
        if (accepted) return accepted;
        pool.invalidateCandidate(backup.candidateId, !!text && !isCleanBackup(text));
        activeBackup = undefined;
      } else if (polled) {
        const accepted = acceptArchive(native, polled, credit);
        if (accepted) return accepted;
      }
      cancelUpgrade();
    }

    for (const tier of ['hd', 'fallback'] as const) {
      if (limited.aborted) break;
      const budget =
        tier === 'hd'
          ? AbortSignal.any([limited, AbortSignal.timeout(HD_PROBE_DEADLINE_MS)])
          : limited;
      const found = await pool.fetchCleanBackup(target, budget, { tier }).catch(() => undefined);
      signal?.throwIfAborted();
      if (found && !budget.aborted && current === latest) {
        const accepted = acceptBackup(found, true, credit);
        if (accepted) return accepted;
      }
    }

    if (!fromArchive && !limited.aborted) {
      const archive = await pool.fetchArchivePlaylist(target, limited).catch(() => undefined);
      signal?.throwIfAborted();
      if (archive && !limited.aborted && current === latest) {
        const accepted = acceptArchive(native, archive, credit);
        if (accepted) return accepted;
      }
    }

    if (current !== latest) return latest.result!;
    // Retry live first but keep the DVR cursor so a frozen window cannot be renumbered.
    if (archiveState) archiveState.playing = false;
    return recordOutput(
      blankAdSegments(native, playlistUrl, onBlankUri, detection),
      'blank',
      undefined,
      undefined,
      credit,
    );
  }

  return (id: number, body: string, playlistUrl: string, signal?: AbortSignal | null) => {
    if (signal?.aborted) return Promise.reject(signal.reason);
    // Native playlist responses can arrive out of order. Share the newer output before touching recovery.
    if (latest && id < latest.id) return latest.result!;
    latest?.controller?.abort();
    const current: Poll = { id };
    latest = current;
    current.result = recover(current, body, playlistUrl, signal);
    return current.result;
  };
}
