import type { BackupPool, BackupResult } from './backups.ts';
import type { Variant } from './hls/manifest.ts';

export const RECOVERY_DEADLINE_MS = 2800;
export const ALTERNATE_PROBE_DELAY_MS = 1000;
export const HD_PROBE_DEADLINE_MS = 1500;
const UPGRADE_INTERVAL_MS = 10_000;
const FULL_UPGRADE_INTERVAL_MS = 60_000;
const FULL_UPGRADE_DEADLINE_MS = 9000;
const FULL_HD_WINDOW_MS = FULL_UPGRADE_DEADLINE_MS - RECOVERY_DEADLINE_MS;
const HD_SESSION_WINDOW_MS = 1800;
const UPGRADE_MAX_AGE_MS = 3000;

interface PendingUpgrade {
  result: BackupResult;
  fetchedAt: number;
  signal: AbortSignal;
}

interface UpgradeOptions {
  pool: BackupPool;
  target: Variant;
  canSwitch: (body: string) => boolean;
  retainUntil: (tier: 'hd' | 'fallback', signal: AbortSignal | null | undefined) => AbortSignal;
  notify: () => void;
}

export function createUpgradeScheduler({
  pool,
  target,
  canSwitch,
  retainUntil,
  notify,
}: UpgradeOptions) {
  let lastUpgradeAt = 0;
  let slowPlaylist = false;
  let nextFullUpgradeAt = 0;
  let pendingUpgrade: PendingUpgrade | undefined;
  let probe: AbortController | undefined;

  function cancel() {
    probe?.abort();
    probe = undefined;
    pendingUpgrade = undefined;
  }

  function start(mode: 'resume' | 'fresh' | 'archive', signal: AbortSignal | null | undefined) {
    const now = Date.now();
    if (probe || (mode !== 'resume' && now - lastUpgradeAt < UPGRADE_INTERVAL_MS)) return;
    lastUpgradeAt = now;
    const controller = new AbortController();
    probe = controller;
    const cancelled = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    // On slow links the same first four sessions can consume every upgrade window.
    // Occasionally let the search reach the rest, keeping each probe on its usual budget.
    const fullSearch = mode === 'fresh' && now >= nextFullUpgradeAt;
    if (fullSearch) nextFullUpgradeAt = now + FULL_UPGRADE_INTERVAL_MS;
    // DVR keeps playing during a retry. Give slow HD sessions time to reach their
    // first playlist and reserve a full recovery window for low-latency live video.
    const fromArchive = mode === 'archive';
    const retry = fromArchive && pool.hasRecentRefusal();
    // On a slow link the token and master can consume the entire probe. Leave time
    // for the playlist without extending the window for opening new sessions.
    const upgradeMs = RECOVERY_DEADLINE_MS + (slowPlaylist ? HD_PROBE_DEADLINE_MS : 0);
    const deadline = AbortSignal.timeout(
      fullSearch || retry ? FULL_UPGRADE_DEADLINE_MS : upgradeMs,
    );
    const archiveHdMs = retry ? FULL_HD_WINDOW_MS : HD_PROBE_DEADLINE_MS;
    const sessionWindow = fullSearch
      ? FULL_HD_WINDOW_MS
      : retry
        ? RECOVERY_DEADLINE_MS
        : HD_SESSION_WINDOW_MS;
    void (async () => {
      let result = await pool
        .fetchCleanBackup(target, cancelled, {
          tier: 'hd',
          retainUntil: retainUntil('hd', signal),
          deadline: fromArchive ? AbortSignal.timeout(archiveHdMs) : deadline,
          newSessionUntil: mode === 'resume' ? now : now + sessionWindow,
          ...(fullSearch ? { candidateTimeoutMs: RECOVERY_DEADLINE_MS } : {}),
          forceFresh: mode !== 'resume',
          canSwitch,
        })
        .catch(() => undefined);
      if (fromArchive && !result && !cancelled.aborted && !deadline.aborted) {
        result = await pool
          .fetchCleanBackup(target, cancelled, {
            tier: 'fallback',
            retainUntil: retainUntil('fallback', signal),
            deadline,
            forceFresh: true,
            canSwitch,
          })
          .catch(() => undefined);
      }
      if (result && !cancelled.aborted && probe === controller) {
        pendingUpgrade = { result, fetchedAt: Date.now(), signal: cancelled };
        notify();
      }
    })().finally(() => {
      if (probe === controller) probe = undefined;
    });
  }

  return {
    start,
    cancel,
    get running() {
      return !!probe;
    },
    get ready() {
      return pendingUpgrade?.result;
    },
    take() {
      const ready = pendingUpgrade;
      pendingUpgrade = undefined;
      if (ready && Date.now() - ready.fetchedAt <= UPGRADE_MAX_AGE_MS) return ready;
    },
    switched() {
      lastUpgradeAt = Date.now();
      slowPlaylist = false;
    },
    recordRead(elapsedMs: number) {
      slowPlaylist = elapsedMs >= ALTERNATE_PROBE_DELAY_MS;
    },
  };
}
