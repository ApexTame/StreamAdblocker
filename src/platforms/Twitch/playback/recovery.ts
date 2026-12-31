import { untilAborted } from '../../../shared/abort.ts';
import type { Activity } from '../../../shared/types.ts';
import {
  createAdCreditLedger,
  createBreakTracker,
  type AdCreditContext,
  type AdCreditLedger,
  type BlockingOutput,
} from './adBreak.ts';
import { isHdQuality, type BackupPool, type BackupResult } from './backups.ts';
import {
  blankAdSegments,
  detectAds,
  isCleanBackup,
  stripAdMarkers,
  type BlankUriRegistrar,
} from './hls/ads.ts';
import type { Variant } from './hls/manifest.ts';
import { alignLive, archiveWindow, resolveMedia } from './hls/rewrite.ts';
import {
  createUpgradeScheduler,
  ALTERNATE_PROBE_DELAY_MS,
  HD_PROBE_DEADLINE_MS,
  RECOVERY_DEADLINE_MS,
} from './upgrades.ts';

const MIN_ADVANCE_STALL_MS = 4500;
const MAX_ADVANCE_STALL_MS = 12_000;
const ADVANCE_STALL_MARGIN_MS = 2500;
const BACKUP_SWITCH_LAG_SEGS = 2;
const ARCHIVE_WINDOW_SIZE = 2;
const MAX_ARCHIVE_CACHE_CHARS = 1_048_576;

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

interface ArchiveState {
  recordingId: string | undefined;
  first: number;
  base: number;
  newest: number;
  advancedAt: number;
  playing: boolean;
  cached?: { url: string; body: string; window: NonNullable<ReturnType<typeof archiveWindow>> };
}

interface Poll {
  id: number;
  result?: Promise<string>;
  controller?: AbortController;
  onUpgrade?: () => void;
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
  const breaks = createBreakTracker(ledger, channel, onActivity);
  const timeline: Parameters<typeof alignLive>[1] = {};
  let activeBackup: Pick<BackupResult, 'variant' | 'candidateId'> | undefined;
  let archiveState: ArchiveState | undefined;
  let latest: Poll;
  let blankTimeouts = 0;
  let hasRewritten = false;
  let lastSeq: number | undefined;
  let advancedAt = 0;

  const retained: { hd?: AbortController; fallback?: AbortController } = {};
  const upgrades = createUpgradeScheduler({
    pool,
    target,
    canSwitch,
    retainUntil,
    notify: () => latest.onUpgrade?.(),
  });

  function retainUntil(tier: 'hd' | 'fallback', signal: AbortSignal | null | undefined) {
    const controller = (retained[tier] ??= new AbortController());
    return signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  }

  function release(tier: 'hd' | 'fallback') {
    retained[tier]?.abort();
    delete retained[tier];
  }

  function clearBreakState() {
    upgrades.cancel();
    release('hd');
    release('fallback');
    activeBackup = undefined;
    archiveState = undefined;
    breaks.end(latest.id);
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

  function recordOutput(text: string, block?: BlockingOutput) {
    const source = block?.source;
    if (source !== 'blank') {
      blankTimeouts = 0;
      if (!activeBackup && !archiveState?.playing) upgrades.cancel();
    }
    // Keep the DVR cursor across brief returns to live so old chunks cannot replay.
    if (archiveState?.playing && source !== 'archive') {
      archiveState.playing = false;
      delete archiveState.cached;
      advancedAt = Date.now();
    }
    const end = lastSequence(text);
    if (end !== undefined) {
      if (lastSeq !== end) advancedAt = Date.now();
      lastSeq = end;
    }

    if (block) {
      hasRewritten = true;
      breaks.report(latest.id, block);
    }
    return text;
  }

  function acceptBackup(
    found: BackupResult,
    switching: boolean,
    credit: AdCreditContext,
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
    if (isHdQuality(found.variant, target)) release('hd');
    release('fallback');
    if (switching) {
      upgrades.cancel();
      upgrades.switched();
      activeBackup = { variant: found.variant, candidateId: found.candidateId };
    }

    Object.assign(timeline, next);
    return recordOutput(aligned, { source: 'backup', variant: found.variant, credit });
  }

  function acceptArchive(
    native: string,
    {
      url,
      body,
      variant,
      recordingId,
    }: { url: string; body: string; variant?: Variant; recordingId?: string },
    credit: AdCreditContext,
  ): string | undefined {
    if (body.includes('#EXT-X-ENDLIST')) return;
    const nextSeq = Math.max(lastSeq ?? lastSequence(native) ?? 0, archiveState?.newest ?? 0) + 1;
    if (recordingId !== archiveState?.recordingId) archiveState = undefined;
    const cached = archiveState?.cached;
    const windowed =
      cached?.url === url && cached.body === body
        ? cached.window
        : archiveWindow(body, url, archiveState ?? null, nextSeq, ARCHIVE_WINDOW_SIZE);
    if (!windowed || (lastSeq !== undefined && windowed.newest < lastSeq)) return;
    if (
      archiveState &&
      !isAdvancing(windowed.text, windowed.newest, archiveState.newest, archiveState.advancedAt)
    )
      return;

    if (!archiveState?.playing) upgrades.switched();
    archiveState = {
      recordingId,
      playing: true,
      first: windowed.first,
      base: windowed.base,
      newest: windowed.newest,
      advancedAt: archiveState?.newest === windowed.newest ? archiveState.advancedAt : Date.now(),
    };
    // A catch-up window spans extra chunks. The same EVENT playlist must shrink on the next poll.
    const count = windowed.newest - windowed.base - windowed.first + 1;
    if (
      Number.isSafeInteger(windowed.newest) &&
      count <= ARCHIVE_WINDOW_SIZE &&
      body.length + url.length + windowed.text.length <= MAX_ARCHIVE_CACHE_CHARS
    ) {
      archiveState.cached = { url, body, window: windowed };
    }
    return recordOutput(windowed.text, { source: 'archive', variant, credit });
  }

  function consumeUpgrade(credit: AdCreditContext): string | undefined {
    const ready = upgrades.take();
    if (!ready) return;
    if (
      !activeBackup &&
      !archiveState?.playing &&
      (ready.signal.aborted || !pool.hasCachedMaster(ready.result))
    )
      return;
    return acceptBackup(ready.result, true, credit);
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

    // TWITCH-LIVE-SEQUENCE identifies the first live segment after leading ads.
    const trailing =
      detection.kind === 'ssai' &&
      detection.trailingLiveOnly &&
      ((!activeBackup && !archiveState?.playing) || detection.liveSegments >= 3);
    if (trailing) {
      breaks.observeLive(current.id);
      const trimmed = blankAdSegments(body, playlistUrl, onBlankUri, detection);
      if (breaks.finishLive(true, now)) clearBreakState();
      return recordOutput(alignLive(trimmed, timeline, hasRewritten, lastSeq));
    }

    if (detection.kind !== 'ssai') {
      const native = alignLive(body, timeline, hasRewritten, lastSeq);
      const cleaned =
        detection.kind === 'marked_live' ? stripAdMarkers(native, detection.stitched) : native;
      if (detection.stitched || detection.activeMarker) {
        breaks.observeAd(current.id, now, detection);
        pool.prewarm();
        return recordOutput(cleaned, { source: 'csai', variant: target, credit });
      }
      breaks.observeLive(current.id);
      if (breaks.finishLive(false, now)) clearBreakState();
      return recordOutput(cleaned);
    }

    // Twitch can start at zero even when joining an in-progress mid-roll.
    const isZeroBasedAd = /^#EXT-X-MEDIA-SEQUENCE:0(?:\r?$)/m.test(body);
    const canSeed = !breaks.active && !isZeroBasedAd && detection.firstRollType !== 'preroll';
    breaks.observeAd(current.id, now, detection);
    // The native window seeds media numbering, but its ad boundaries only
    // belong on the output timeline if we actually serve the blank fallback.
    const nativeTimeline = { ...timeline };
    const native =
      timeline.offset !== undefined || canSeed
        ? alignLive(body, nativeTimeline, hasRewritten, lastSeq)
        : body;
    if (nativeTimeline.offset !== undefined) timeline.offset = nativeTimeline.offset;

    const controller = new AbortController();
    current.controller = controller;
    const cancelled = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    const deadline = AbortSignal.timeout(RECOVERY_DEADLINE_MS);
    const limited = AbortSignal.any([cancelled, deadline]);
    const backup = activeBackup;
    const fromArchive = !!archiveState?.playing;
    let receivedUpgrade = false;
    let archiveRequest: ReturnType<BackupPool['fetchArchivePlaylist']> | undefined;
    let archiveTimer: ReturnType<typeof setTimeout> | undefined;

    function prepareArchive() {
      if (!fromArchive && !limited.aborted) {
        archiveRequest ??= pool
          .fetchArchivePlaylist(target, limited, retainUntil('fallback', signal))
          .catch(() => undefined);
      }
    }

    // Let the first HD search settle before preparing DVR. Live video keeps the full deadline.
    function scheduleArchive() {
      const delay = now + HD_PROBE_DEADLINE_MS - Date.now();
      if (delay > 0) archiveTimer = setTimeout(prepareArchive, delay);
      else prepareArchive();
    }

    async function raceUpgrade(reading: Promise<unknown>) {
      if (!upgrades.ready) {
        const ready = new Promise<void>((resolve) => {
          current.onUpgrade = resolve;
        });
        await Promise.race([reading, ready]);
        delete current.onUpgrade;
      }
      if (cancelled.aborted || current !== latest || !upgrades.ready) return;
      // DVR also probes lower renditions. Give the alternate HD search its usual chance.
      if (fromArchive && upgrades.ready.variant.height < target.height) return;
      receivedUpgrade = true;
      const upgraded = consumeUpgrade(credit);
      if (upgraded) controller.abort();
      return upgraded;
    }

    async function pollCurrent() {
      const reading = backup
        ? untilAborted(pollVariant(backup.variant, limited), limited).catch(() => undefined)
        : pool
            .fetchArchivePlaylist(target, limited, retainUntil('fallback', signal))
            .catch(() => undefined);

      // A slow DVR or bridge poll can otherwise start another search while HD is ready.
      if (upgrades.running && (!backup || !isHdQuality(backup.variant, target))) {
        const upgraded = await raceUpgrade(reading);
        if (upgraded) return upgraded;
      }
      const polled = await reading;
      if (cancelled.aborted || current !== latest) return;
      let accepted = consumeUpgrade(credit);
      if (!accepted && polled && !limited.aborted) {
        accepted = backup
          ? acceptBackup({ ...backup, body: polled.body }, false, credit)
          : acceptArchive(native, polled, credit);
      }
      if (accepted) {
        upgrades.recordRead(Date.now() - now);
        controller.abort();
        return accepted;
      }
      if (backup) {
        const text = polled?.body;
        pool.invalidateCandidate(
          backup.candidateId,
          limited.aborted || (!!text && !isCleanBackup(text)),
          backup.variant,
        );
        activeBackup = undefined;
      }
      upgrades.cancel();
    }

    async function findLive() {
      if (limited.aborted) return;
      // The first timeout can just be a cold master. After two, even a prepared
      // playlist may not fit its share of the poll. Without a master, overlapping
      // the searches would just repeat the same refused requests.
      const retry = blankTimeouts >= 2 && pool.hasCachedMaster();
      const hdDeadline = retry
        ? deadline
        : AbortSignal.any([deadline, AbortSignal.timeout(HD_PROBE_DEADLINE_MS)]);
      // After a refusal with no recording, an HD master can arrive during the fallback
      // search. Read its playlist now without opening another session or delaying fallback.
      const resume =
        !backup &&
        !fromArchive &&
        pool.hasArchiveMiss() &&
        pool.hasRecentRefusal() &&
        !pool.hasCachedMaster();
      function finishHd() {
        // Another rendition can invalidate the result while fallback is still pending.
        if (!limited.aborted && current === latest && !upgrades.ready && !receivedUpgrade)
          upgrades.start('resume', signal);
      }
      function search(tier: 'hd' | 'fallback') {
        return pool
          .fetchCleanBackup(target, cancelled, {
            tier,
            retainUntil: retainUntil(tier, signal),
            deadline: tier === 'hd' ? hdDeadline : deadline,
            ...(resume && tier === 'hd' && { onLateMaster: finishHd }),
            canSwitch,
            pendingUrl: activeBackup?.variant.url,
          })
          .catch(() => undefined);
      }
      const hd = search('hd');
      let fallback = retry ? search('fallback') : undefined;
      if (retry) prepareArchive();
      let hdTimedOut = false;
      for (const tier of ['hd', 'fallback'] as const) {
        if (tier === 'fallback' && !fallback) {
          if (limited.aborted) return;
          if (!backup && !fromArchive) scheduleArchive();
          fallback = search('fallback');
          if (resume && hdTimedOut) {
            if (pool.hasCachedMaster()) finishHd();
            const upgraded = await raceUpgrade(fallback);
            if (upgraded) return upgraded;
          }
        }
        const found = await (tier === 'hd' ? hd : fallback);
        if (tier === 'hd') hdTimedOut = hdDeadline.aborted;
        if (cancelled.aborted || current !== latest) return;
        if (!found) continue;
        const accepted = acceptBackup(found, true, credit);
        if (accepted) {
          controller.abort();
          // The HD search can time out while its sessions are still loading. Finish it
          // behind the live bridge, keeping the cooldown for sessions that returned ads.
          if (hdTimedOut && !isHdQuality(found.variant, target)) upgrades.start('resume', signal);
          return accepted;
        }
      }
      prepareArchive();
    }

    let live: string | undefined;
    const ready = consumeUpgrade(credit);
    if (ready) return ready;
    if (backup || fromArchive) {
      if (backup) scheduleArchive();
      if (fromArchive || (backup && !isHdQuality(backup.variant, target)))
        upgrades.start(fromArchive ? 'archive' : 'fresh', signal);

      // Start looking elsewhere after a slow response, but keep the current stream usable.
      const alternateDelay =
        fromArchive && pool.hasRecentRefusal() ? HD_PROBE_DEADLINE_MS : ALTERNATE_PROBE_DELAY_MS;
      let timer: ReturnType<typeof setTimeout>;
      const delay = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), alternateDelay);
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
      upgrades.cancel();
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
    Object.assign(timeline, nativeTimeline);
    blankTimeouts = deadline.aborted ? blankTimeouts + 1 : 0;
    const blank = blankAdSegments(native, playlistUrl, onBlankUri, detection);
    return recordOutput(blank, { source: 'blank', credit });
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
