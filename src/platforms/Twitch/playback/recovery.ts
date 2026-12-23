import type { Activity, BlockSource } from '../../../shared/types.ts';
import { isHdQuality, type BackupPool, type BackupResult } from './backups.ts';
import {
  alignLive,
  archiveWindow,
  blankAdSegments,
  detectAds,
  isCleanBackup,
  resolveMedia,
  stripAdMarkers,
  type BlankUriRegistrar,
  type Variant,
} from './hls.ts';

const RECOVERY_DEADLINE_MS = 2800;
const HD_PROBE_DEADLINE_MS = 1500;
const HD_UPGRADE_INTERVAL_MS = 10_000;
const HD_UPGRADE_DEADLINE_MS = 1800;
const HD_UPGRADE_MAX_AGE_MS = 3000;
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

interface PendingHdUpgrade {
  result: BackupResult;
  fetchedAt: number;
}

export interface RecoveryOptions {
  request: typeof fetch;
  channel: string;
  target: Variant;
  pool: BackupPool;
  onBlankUri: BlankUriRegistrar;
  onActivity?: ((event: Activity) => void) | undefined;
}

// Per-rendition playlist recovery state machine.
// Preserves continuous sequence numbering across ad breaks, strictly prioritizes
// real-time HD live backups -> real-time low-latency live bridge (with non-blocking
// HD live upgrade) -> emergency HD live archive -> format-matched blank fallback,
// so live latency stays in sync with chat while recovering HD as soon as clean.
export function recovery({
  request,
  channel,
  target,
  pool,
  onBlankUri,
  onActivity,
}: RecoveryOptions) {
  const timeline: { offset?: number; discontinuity?: number } = {};
  let activeBackup: Variant | undefined;
  let activeCandidateId: string | undefined;
  let archiveState: { base: number; newest: number } | undefined;
  let lastAd = 0;
  let cleanCount = 0;
  let active = false;
  let generation = 0;
  let breakEpoch = 0;
  let changed = false;
  let remainingSec: number | undefined;
  let lastSeq: number | undefined;
  let advancedAt = 0;
  let lastHdUpgradeAt = 0;
  let pendingHdUpgrade: PendingHdUpgrade | undefined;
  let inflightHdUpgrade: Promise<PendingHdUpgrade | undefined> | undefined;

  function clearBreakState() {
    breakEpoch++;
    activeBackup = undefined;
    activeCandidateId = undefined;
    archiveState = undefined;
    pendingHdUpgrade = undefined;
    if (active) onActivity?.({ id: channel, state: 'idle' });
    active = false;
  }

  function isAdvancing(aligned: string): boolean {
    const end = lastSequence(aligned);
    return (
      lastSeq === undefined ||
      end === undefined ||
      end > lastSeq ||
      (end === lastSeq && Date.now() - advancedAt < advanceStallMs(aligned))
    );
  }

  async function pollVariant(
    variant: Variant,
    candidateId: string | undefined,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    try {
      const response = await request(variant.url, {
        signal,
        credentials: 'omit',
        cache: 'no-store',
      });
      if (!response.ok) {
        if (candidateId) pool.invalidateCandidate(candidateId, false);
        return;
      }

      const body = await response.text();
      if (!body || body.includes('#EXT-X-ENDLIST')) {
        if (candidateId) pool.invalidateCandidate(candidateId, false);
        return;
      }
      if (!isCleanBackup(body)) {
        if (candidateId) pool.invalidateCandidate(candidateId, true);
        return;
      }

      const clean = resolveMedia(body, variant.url);
      if (!clean) return;

      const aligned = alignLive(clean, timeline, true);
      if (!isAdvancing(aligned)) {
        if (candidateId) pool.invalidateCandidate(candidateId, false);
        return;
      }

      return aligned;
    } catch {
      return;
    }
  }

  function recordOutput(text: string, source?: BlockSource, quality?: string) {
    const now = Date.now();
    const end = lastSequence(text);

    if (end !== undefined) {
      if (lastSeq !== end) advancedAt = now;
      lastSeq = end;
    }

    if (source) {
      changed = true;
      active = true;
      onActivity?.({
        id: channel,
        state: 'blocking',
        source,
        ...(quality ? { quality } : {}),
        ...(remainingSec !== undefined ? { remainingSec } : {}),
      });
    }
  }

  function isFreshForSwitch(aligned: string): boolean {
    const end = lastSequence(aligned);
    return lastSeq === undefined || end === undefined || end >= lastSeq - BACKUP_SWITCH_LAG_SEGS;
  }

  function acceptBackup(found: BackupResult): string | undefined {
    const clean = resolveMedia(found.body, found.variant.url);
    if (!clean) return;

    const aligned = alignLive(clean, timeline, true);
    if (!isFreshForSwitch(aligned)) return;

    activeBackup = found.variant;
    activeCandidateId = found.candidateId;
    archiveState = undefined;
    recordOutput(aligned, 'backup', qualityTag(found.variant));
    return aligned;
  }

  function acceptArchive(
    native: string,
    archive: { url: string; body: string; variant: Variant },
  ): string | undefined {
    const nextSeq = (lastSeq ?? lastSequence(native) ?? 0) + 1;
    const windowed = archiveWindow(
      archive.body,
      archive.url,
      archiveState?.base ?? null,
      nextSeq,
      archiveState?.newest ?? null,
    );
    if (!windowed) return;

    archiveState = { base: windowed.base, newest: windowed.newest };
    activeBackup = undefined;
    activeCandidateId = undefined;
    recordOutput(windowed.text, 'archive', 'Archive');
    return windowed.text;
  }

  function applyPendingUpgrade(upgrade: PendingHdUpgrade): string | undefined {
    if (Date.now() - upgrade.fetchedAt > HD_UPGRADE_MAX_AGE_MS) return;
    return acceptBackup(upgrade.result);
  }

  // Runs live HD upgrade probes concurrently without blocking active bridge/archive polls,
  // and never "upgrades" a real-time live stream into a delayed DVR archive.
  function startHdUpgradeProbe(): Promise<PendingHdUpgrade | undefined> | undefined {
    const now = Date.now();
    if (inflightHdUpgrade || now - lastHdUpgradeAt < HD_UPGRADE_INTERVAL_MS)
      return inflightHdUpgrade;
    lastHdUpgradeAt = now;

    const epoch = breakEpoch;
    const budget = AbortSignal.timeout(HD_UPGRADE_DEADLINE_MS);
    const task = (async (): Promise<PendingHdUpgrade | undefined> => {
      const hdFound = await pool
        .fetchCleanBackup(target, budget, { tier: 'hd', forceFresh: true })
        .catch(() => undefined);

      if (!active || epoch !== breakEpoch) return undefined;

      const resolved: PendingHdUpgrade | undefined = hdFound
        ? { result: hdFound, fetchedAt: Date.now() }
        : undefined;

      if (resolved) pendingHdUpgrade = resolved;
      return resolved;
    })().finally(() => {
      if (inflightHdUpgrade === task) inflightHdUpgrade = undefined;
    });

    inflightHdUpgrade = task;
    return task;
  }

  return async (body: string, playlistUrl: string, signal?: AbortSignal | null) => {
    const current = ++generation;
    const detection = detectAds(body);
    const now = Date.now();
    remainingSec = detection.remainingSec;

    if (detection.kind === 'none') {
      const native = alignLive(body, timeline, changed);
      const end = lastSequence(native);
      if (end !== undefined) {
        if (lastSeq !== end) advancedAt = now;
        lastSeq = end;
      }

      if (++cleanCount >= 3 && now - lastAd >= 6000) {
        clearBreakState();
      }

      return native;
    }

    if (detection.kind === 'marked_live') {
      const native = alignLive(body, timeline, changed);
      // Ad metadata over live segments (CSAI or pre-announced break): strip ad markers
      // without registering live prefetch URLs as blanks so playback never starves pre-break.
      const cleaned = stripAdMarkers(native);

      if (detection.stitched || detection.activeMarker) {
        lastAd = now;
        cleanCount = 0;
        pool.prewarm();
        recordOutput(cleaned, 'csai', qualityTag(target));
      } else {
        const end = lastSequence(cleaned);
        if (end !== undefined) {
          if (lastSeq !== end) advancedAt = now;
          lastSeq = end;
        }
      }

      return cleaned;
    }

    // Once the ad break has ended and clean live segments are trailing in the rolling
    // window, trim stale leading ad segments FIRST and then alignLive so #EXT-X-MEDIA-SEQUENCE
    // matches #EXT-X-TWITCH-LIVE-SEQUENCE (which identifies the first live segment, not ad #0).
    if (
      detection.trailingLiveOnly &&
      ((!activeBackup && !archiveState) || detection.liveSegments >= 3)
    ) {
      const trimmedRaw = blankAdSegments(body, playlistUrl, onBlankUri);
      const trimmed = alignLive(trimmedRaw, timeline, changed);
      const end = lastSequence(trimmed);
      if (end !== undefined) {
        if (lastSeq !== end) advancedAt = now;
        lastSeq = end;
      }
      if (++cleanCount >= 2) {
        clearBreakState();
      }
      return trimmed;
    }

    // Do not seed timeline.offset from a dirty pre-roll starting at mseq=0 (ad #0),
    // where EXT-X-TWITCH-LIVE-SEQUENCE identifies the first live segment rather than index 0.
    const isZeroBasedAd = /^#EXT-X-MEDIA-SEQUENCE:0(?:\r?$)/m.test(body);
    const native =
      timeline.offset !== undefined || !isZeroBasedAd ? alignLive(body, timeline, changed) : body;

    // SSAI ad break detected.
    lastAd = now;
    cleanCount = 0;

    const deadline = AbortSignal.timeout(RECOVERY_DEADLINE_MS);
    const limited = signal ? AbortSignal.any([signal, deadline]) : deadline;

    // 1. Fast path: reuse a working backup rendition; if it is a low-res bridge,
    // promote any ready HD live upgrade immediately and probe for HD live in the
    // background without stalling the active bridge poll.
    if (activeBackup) {
      if (!isHdQuality(activeBackup, target)) {
        if (pendingHdUpgrade) {
          const ready = pendingHdUpgrade;
          pendingHdUpgrade = undefined;
          const upgraded = applyPendingUpgrade(ready);
          if (upgraded) return upgraded;
        }

        const upgradeTask = startHdUpgradeProbe();
        const text = await pollVariant(activeBackup, activeCandidateId, limited);
        signal?.throwIfAborted();

        // If the background HD probe already resolved before or alongside the bridge poll,
        // promote immediately; otherwise return the bridge playlist without waiting.
        if (upgradeTask && pendingHdUpgrade && current === generation) {
          const ready = pendingHdUpgrade;
          pendingHdUpgrade = undefined;
          const upgraded = applyPendingUpgrade(ready);
          if (upgraded) return upgraded;
        }

        if (text && current === generation) {
          archiveState = undefined;
          recordOutput(text, 'backup', qualityTag(activeBackup));
          return text;
        }

        if (current === generation) {
          activeBackup = undefined;
          activeCandidateId = undefined;
        }
      } else {
        const text = await pollVariant(activeBackup, activeCandidateId, limited);
        signal?.throwIfAborted();

        if (text && current === generation) {
          archiveState = undefined;
          recordOutput(text, 'backup', qualityTag(activeBackup));
          return text;
        }

        if (current === generation) {
          activeBackup = undefined;
          activeCandidateId = undefined;
        }
      }
    }

    // 1b. Active emergency archive fast path: keep polling archive without blocking
    // every poll on synchronous HD probes, and snap back to real-time HD live as soon
    // as a background HD probe succeeds.
    if (archiveState && !limited.aborted && current === generation) {
      if (pendingHdUpgrade) {
        const ready = pendingHdUpgrade;
        pendingHdUpgrade = undefined;
        const upgraded = applyPendingUpgrade(ready);
        if (upgraded) return upgraded;
      }

      const upgradeTask = startHdUpgradeProbe();
      const archive = await pool.fetchArchivePlaylist(target, limited).catch(() => undefined);
      signal?.throwIfAborted();

      if (upgradeTask && pendingHdUpgrade && current === generation) {
        const ready = pendingHdUpgrade;
        pendingHdUpgrade = undefined;
        const upgraded = applyPendingUpgrade(ready);
        if (upgraded) return upgraded;
      }

      if (archive && current === generation) {
        const accepted = acceptArchive(native, archive);
        if (accepted) return accepted;
      }

      if (current === generation) archiveState = undefined;
    }

    // 2. Cold start / failover: strictly prioritize real-time HD live backups first,
    // then real-time low-latency live bridge (keeping ~3-4s latency in sync with chat),
    // and reserve delayed HD live archive (10s DVR chunks) as an emergency net before blank.
    if (!limited.aborted && current === generation) {
      const hdBudget = AbortSignal.any([limited, AbortSignal.timeout(HD_PROBE_DEADLINE_MS)]);
      const hdFound = await pool
        .fetchCleanBackup(target, hdBudget, { tier: 'hd' })
        .catch(() => undefined);
      signal?.throwIfAborted();

      if (hdFound && current === generation) {
        const accepted = acceptBackup(hdFound);
        if (accepted) return accepted;
      }

      if (!limited.aborted && current === generation) {
        const fallbackFound = await pool
          .fetchCleanBackup(target, limited, { tier: 'fallback' })
          .catch(() => undefined);
        signal?.throwIfAborted();

        if (fallbackFound && current === generation) {
          lastHdUpgradeAt = Date.now();
          const accepted = acceptBackup(fallbackFound);
          if (accepted) return accepted;
        }
      }

      if (!limited.aborted && current === generation) {
        const archive = await pool.fetchArchivePlaylist(target, limited).catch(() => undefined);
        signal?.throwIfAborted();

        if (archive && current === generation) {
          lastHdUpgradeAt = Date.now();
          const accepted = acceptArchive(native, archive);
          if (accepted) return accepted;
        }
      }
    }

    signal?.throwIfAborted();

    // 3. Last-resort fallback: blank ad segment URIs so zero commercials ever render.
    const blanked = blankAdSegments(native, playlistUrl, onBlankUri);
    if (current === generation) {
      recordOutput(blanked, 'blank');
    }

    return blanked;
  };
}
