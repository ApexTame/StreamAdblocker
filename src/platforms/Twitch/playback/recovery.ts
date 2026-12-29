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
const ALTERNATE_PROBE_DELAY_MS = 1000;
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
    | { first: number; base: number; newest: number; advancedAt: number; playing: boolean }
    | undefined;
  let lastAd = 0;
  let cleanCount = 0;
  let active = false;
  let latest: Poll;
  let changed = false;
  let seenLive = false;
  let breakAdType: AdType | undefined;
  let statedAdType: AdType | undefined;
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
    breakAdType = statedAdType = undefined;
    if (active) onActivity?.({ id: channel, state: 'idle' });
    active = false;
  }

  // Remember only what Twitch states, and only until live video returns.
  function updateAdType(detection: AdDetection, fallback: AdType) {
    statedAdType = detection.rollType ?? statedAdType;
    breakAdType = statedAdType ?? fallback;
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
    previous: number | undefined,
    since: number,
    lag = 0,
  ): boolean {
    return (
      previous === undefined ||
      end === undefined ||
      end > previous ||
      (end >= previous - lag &&
        Date.now() - since < (archiveState?.playing ? MAX_ADVANCE_STALL_MS : advanceStallMs(text)))
    );
  }

  // Check before a fast but stale playlist can cancel the other live candidates.
  function canSwitch(body: string): boolean {
    const aligned = alignLive(body, { ...timeline }, true, lastSeq);
    return isAdvancing(aligned, lastSequence(aligned), lastSeq, advancedAt, BACKUP_SWITCH_LAG_SEGS);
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
    // Keep the DVR cursor across brief returns to live so old chunks cannot replay.
    if (archiveState?.playing && source !== 'archive') {
      archiveState.playing = false;
      advancedAt = Date.now();
    }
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
    const aligned = alignLive(clean, next, true, lastSeq);
    const end = lastSequence(aligned);
    const lag = switching ? BACKUP_SWITCH_LAG_SEGS : 0;
    if (!isAdvancing(aligned, end, lastSeq, advancedAt, lag)) return;
    if (switching) {
      cancelUpgrade();
      lastUpgradeAt = Date.now();
      activeBackup = { variant: found.variant, candidateId: found.candidateId };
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
    const nextSeq = Math.max(lastSeq ?? lastSequence(native) ?? 0, archiveState?.newest ?? 0) + 1;
    const windowed = archiveWindow(archive.body, archive.url, archiveState ?? null, nextSeq);
    if (!windowed || (lastSeq !== undefined && windowed.newest < lastSeq)) return;
    if (
      archiveState &&
      !isAdvancing(windowed.text, windowed.newest, archiveState.newest, archiveState.advancedAt)
    )
      return;

    if (!archiveState?.playing) lastUpgradeAt = Date.now();
    archiveState = {
      playing: true,
      first: windowed.first,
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
    const cancelled = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    const deadline = AbortSignal.timeout(
      fromArchive ? RECOVERY_DEADLINE_MS : HD_UPGRADE_DEADLINE_MS,
    );
    void (async () => {
      let result = await pool
        .fetchCleanBackup(target, cancelled, {
          tier: 'hd',
          deadline: fromArchive ? AbortSignal.timeout(HD_PROBE_DEADLINE_MS) : deadline,
          forceFresh: true,
          canSwitch,
        })
        .catch(() => undefined);
      if (fromArchive && !result && !cancelled.aborted && !deadline.aborted) {
        result = await pool
          .fetchCleanBackup(target, cancelled, {
            tier: 'fallback',
            deadline,
            forceFresh: true,
            canSwitch,
          })
          .catch(() => undefined);
      }
      if (result && !cancelled.aborted && probe === controller) {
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
      const native = alignLive(body, timeline, changed, lastSeq);
      const cleaned =
        detection.kind === 'marked_live' ? stripAdMarkers(native, detection.stitched) : native;
      if (detection.stitched || detection.activeMarker) {
        lastAd = now;
        cleanCount = 0;
        updateAdType(detection, detection.stitched ? 'ssai' : 'csai');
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
      statedAdType = undefined;
      if (++cleanCount >= 3 && now - lastAd >= 6000) clearBreakState();
      return recordOutput(cleaned);
    }

    // TWITCH-LIVE-SEQUENCE identifies the first live segment after leading ads.
    if (
      detection.trailingLiveOnly &&
      ((!activeBackup && !archiveState?.playing) || detection.liveSegments >= 3)
    ) {
      seenLive = true;
      statedAdType = undefined;
      const trimmed = blankAdSegments(body, playlistUrl, onBlankUri, detection);
      if (++cleanCount >= 2) clearBreakState();
      return recordOutput(alignLive(trimmed, timeline, changed, lastSeq));
    }

    // Twitch can start at zero even when joining an in-progress mid-roll.
    const isZeroBasedAd = /^#EXT-X-MEDIA-SEQUENCE:0(?:\r?$)/m.test(body);
    const canSeed = !breakAdType && !isZeroBasedAd && detection.firstRollType !== 'preroll';
    updateAdType(detection, seenLive ? 'midroll' : 'ssai');
    const native =
      timeline.offset !== undefined || canSeed ? alignLive(body, timeline, changed) : body;
    lastAd = now;
    cleanCount = 0;

    const controller = new AbortController();
    current.controller = controller;
    const cancelled = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    const deadline = AbortSignal.timeout(RECOVERY_DEADLINE_MS);
    const limited = AbortSignal.any([cancelled, deadline]);
    const backup = activeBackup;
    const fromArchive = !!archiveState?.playing;
    let archiveRequest: ReturnType<BackupPool['fetchArchivePlaylist']> | undefined;
    let archiveTimer: ReturnType<typeof setTimeout> | undefined;

    function prepareArchive() {
      if (!fromArchive && !limited.aborted) {
        archiveRequest ??= pool.fetchArchivePlaylist(target, limited).catch(() => undefined);
      }
    }

    // Let the first HD search settle before preparing DVR. Live video keeps the full deadline.
    function scheduleArchive() {
      const delay = now + HD_PROBE_DEADLINE_MS - Date.now();
      if (delay > 0) archiveTimer = setTimeout(prepareArchive, delay);
      else prepareArchive();
    }

    async function pollCurrent() {
      const polled = backup
        ? await pollVariant(backup.variant, limited).catch(() => undefined)
        : await pool.fetchArchivePlaylist(target, limited).catch(() => undefined);
      if (cancelled.aborted || current !== latest) return;
      let accepted = consumeUpgrade(credit);
      if (!accepted && polled && !limited.aborted) {
        accepted = backup
          ? acceptBackup({ ...backup, body: polled.body }, false, credit)
          : acceptArchive(native, polled, credit);
      }
      if (accepted) {
        controller.abort();
        return accepted;
      }
      if (backup) {
        const text = polled?.body;
        pool.invalidateCandidate(
          backup.candidateId,
          limited.aborted || (!!text && !isCleanBackup(text)),
        );
        activeBackup = undefined;
      }
      cancelUpgrade();
    }

    async function findLive() {
      for (const tier of ['hd', 'fallback'] as const) {
        if (limited.aborted) return;
        if (tier === 'fallback' && !backup && !fromArchive) scheduleArchive();
        const found = await pool
          .fetchCleanBackup(target, cancelled, {
            tier,
            deadline:
              tier === 'hd'
                ? AbortSignal.any([deadline, AbortSignal.timeout(HD_PROBE_DEADLINE_MS)])
                : deadline,
            canSwitch,
            pendingUrl: activeBackup?.variant.url,
          })
          .catch(() => undefined);
        if (!found || cancelled.aborted || current !== latest) continue;
        const accepted = acceptBackup(found, true, credit);
        if (accepted) {
          controller.abort();
          return accepted;
        }
      }
      prepareArchive();
    }

    let live: string | undefined;
    if (backup || fromArchive) {
      const ready = consumeUpgrade(credit);
      if (ready) return ready;
      if (backup) scheduleArchive();
      if (fromArchive || (backup && !isHdQuality(backup.variant, target)))
        startUpgradeProbe(fromArchive, signal);

      // Start looking elsewhere after a slow response, but keep the current stream usable.
      let timer: ReturnType<typeof setTimeout>;
      const delay = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ALTERNATE_PROBE_DELAY_MS);
      });
      const activePoll = pollCurrent();
      const first = await Promise.race([activePoll, delay]);
      clearTimeout(timer!);
      if (first === null) {
        const alternate = findLive();
        live = await Promise.race([activePoll, alternate]);
        if (!live) live = (await activePoll) ?? (await alternate);
      } else {
        live = first ?? (await findLive());
      }
    } else {
      live = await findLive();
    }
    clearTimeout(archiveTimer);

    signal?.throwIfAborted();
    if (current !== latest) return latest.result!;
    if (live) return live;
    if (archiveRequest) {
      const archive = await archiveRequest;
      signal?.throwIfAborted();
      if (archive && current === latest) {
        const accepted = acceptArchive(native, archive, credit);
        if (accepted) return accepted;
      }
    }

    if (current !== latest) return latest.result!;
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
