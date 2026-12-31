import {
  buildUsherUrl,
  buildVodUsherUrl,
  fetchAccessToken,
  fetchLiveArchiveId,
  fetchVodAccessToken,
  hasSessionHeaders,
  type GqlHeaders,
  type GqlTransport,
} from '../../../api/Twitch/gql.ts';
import { closestVariant, isCleanBackup, resolveMedia, variants, type Variant } from './hls.ts';

export interface BackupCandidate {
  id: string;
  playerType: string;
  platform: string;
  hd: boolean;
  anonymous?: boolean;
}

// Twitch can tie ad state to the authenticated session.
const BACKUP_CANDIDATES: readonly BackupCandidate[] = [
  { id: 'embed@web:anon', playerType: 'embed', platform: 'web', anonymous: true, hd: true },
  { id: 'site@ps4:anon', playerType: 'site', platform: 'ps4', anonymous: true, hd: true },
  { id: 'site@android:anon', playerType: 'site', platform: 'android', anonymous: true, hd: true },
  { id: 'site@ios:anon', playerType: 'site', platform: 'ios', anonymous: true, hd: true },
  { id: 'embed@web', playerType: 'embed', platform: 'web', hd: true },
  { id: 'site@android', playerType: 'site', platform: 'android', hd: true },
  { id: 'site@ios', playerType: 'site', platform: 'ios', hd: true },
  { id: 'site@ps5:anon', playerType: 'site', platform: 'ps5', anonymous: true, hd: true },
  { id: 'popout@web:anon', playerType: 'popout', platform: 'web', anonymous: true, hd: true },
  { id: 'popout@web', playerType: 'popout', platform: 'web', hd: true },
  { id: 'channel_home_live@web', playerType: 'channel_home_live', platform: 'web', hd: true },
  { id: 'picture-by-picture@web', playerType: 'picture-by-picture', platform: 'web', hd: false },
  { id: 'autoplay@android', playerType: 'autoplay', platform: 'android', hd: false },
  {
    id: 'autoplay@android:anon',
    playerType: 'autoplay',
    platform: 'android',
    anonymous: true,
    hd: false,
  },
];

const MASTER_TTL_MS = 4 * 60 * 1000;
const ARCHIVE_TTL_MS = 15 * 60 * 1000;
const ARCHIVE_MISS_TTL_MS = 2 * 60 * 1000;
const ARCHIVE_RETRY_MS = 15_000;
const PREWARM_RETRY_MS = 30_000;
const FAST_PREWARM_STEP_MS = 200;
const COOLDOWN_MS = 10_000;
const LOAD_STEP_TIMEOUT_MS = 2800;
const NEW_SESSION_MS = 15_000;
const REFUSAL_TTL_MS = 30_000;
const MAX_CONCURRENT_PROBES = 4;
const HD_MIN_HEIGHT = 720;
const PREROLL_CUTOFF_MS = 60;
const BETTER_HD_GRACE_MS = 160;

type BackupTier = 'all' | 'hd' | 'fallback';

interface BackupFetchOptions {
  tier?: BackupTier;
  deadline?: AbortSignal;
  retainUntil?: AbortSignal;
  newSessionUntil?: number;
  candidateTimeoutMs?: number;
  forceFresh?: boolean;
  pendingUrl?: string | undefined;
  canSwitch?: (body: string) => boolean;
  onLateMaster?: () => void;
}

interface LoadClient {
  target: Variant;
  signal: AbortSignal | null | undefined;
  retainUntil: AbortSignal | undefined;
  forceFresh?: boolean | undefined;
}

interface MasterLoad {
  signal: AbortSignal;
  abort: () => void;
  join: (client: LoadClient) => void;
  canReplace: (target: Variant) => boolean;
  task: Promise<Variant[] | undefined>;
}

interface Master {
  variants: Variant[];
  fetchedAt: number;
  /** A search loaded this session and has not read a clean playlist from it yet. */
  untested: boolean;
}

export interface BackupResult {
  candidateId: string;
  variant: Variant;
  body: string;
}

export interface BackupPool {
  setMasterUrl(url: string): void;
  registerPbpMaster(body: string, url: string): void;
  prewarm(): void;
  hasCachedMaster(backup?: BackupResult): boolean;
  hasArchiveMiss(): boolean;
  hasRecentRefusal(): boolean;
  invalidateCandidate(candidateId: string, cooldown?: boolean, failed?: Variant): void;
  fetchCleanBackup(
    target: Variant,
    signal?: AbortSignal | null,
    options?: BackupFetchOptions,
  ): Promise<BackupResult | undefined>;
  fetchArchivePlaylist(
    target: Variant,
    signal?: AbortSignal | null,
    retainUntil?: AbortSignal,
  ): Promise<{ url: string; body: string; variant?: Variant; recordingId?: string } | undefined>;
}

export interface BackupPoolOptions {
  request: typeof fetch;
  channel: string;
  masterUrl?: string | undefined;
  getHeaders: () => GqlHeaders;
  hasSession?: (() => boolean) | undefined;
  prewarmSignal?: AbortSignal;
  gqlTransport?: GqlTransport | undefined;
  candidates?: readonly BackupCandidate[] | undefined;
}

export function isHdQuality(variant: Variant, target: Variant): boolean {
  if (!target.height || target.height < HD_MIN_HEIGHT) return true;
  return variant.height >= HD_MIN_HEIGHT;
}

function parseMediaVariants(body: string, url: string): Variant[] {
  return variants(body, url).filter((item) => new URL(item.url).hostname !== 'usher.ttvnw.net');
}

function pickBestResult(results: BackupResult[], target: Variant) {
  return results.sort((a, b) => {
    const aHd = Number(isHdQuality(a.variant, target));
    const bHd = Number(isHdQuality(b.variant, target));
    if (bHd !== aHd) return bHd - aHd;

    const aDist = Math.abs(a.variant.height - target.height);
    const bDist = Math.abs(b.variant.height - target.height);
    if (aDist !== bDist) return aDist - bDist;

    return b.variant.height - a.variant.height || b.variant.fps - a.variant.fps;
  })[0];
}

export function untilAborted<T>(
  task: Promise<T>,
  signal?: AbortSignal | null,
): Promise<T | undefined> {
  if (!signal) return task;
  return new Promise((resolve, reject) => {
    const abort = () => resolve(undefined);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function raceCandidates(
  candidates: readonly BackupCandidate[],
  target: Variant,
  signal: AbortSignal | null | undefined,
  deadline: AbortSignal | undefined,
  run: (candidate: BackupCandidate, signal: AbortSignal) => Promise<BackupResult | undefined>,
  concurrency: number,
): Promise<BackupResult | undefined> {
  if (candidates.length === 0 || signal?.aborted || deadline?.aborted) return undefined;

  const controller = new AbortController();
  const probeSignal = controller.signal;

  return new Promise<BackupResult | undefined>((resolve) => {
    const results: BackupResult[] = [];
    let next = 0;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (winner: BackupResult | undefined) => {
      if (controller.signal.aborted) return;
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      controller.abort(winner ? undefined : deadline?.reason);
      resolve(winner);
    };

    const complete = () => finish(pickBestResult(results, target));
    // A deadline ends the grace period. A cancelled poll must discard every result.
    deadline?.addEventListener('abort', complete, { signal: probeSignal });
    signal?.addEventListener('abort', () => finish(undefined), { signal: probeSignal });

    // Replace failed probes immediately. Once a stream is usable, only the probes
    // already in flight get a brief chance to match the requested rendition.
    async function probe() {
      while (!probeSignal.aborted && !results.length && next < candidates.length) {
        const result = await run(candidates[next++]!, probeSignal).catch(() => undefined);
        if (probeSignal.aborted || !result) continue;
        results.push(result);
        if (isHdQuality(result.variant, target) && result.variant.height >= target.height) {
          return complete();
        }
        graceTimer ??= setTimeout(complete, BETTER_HD_GRACE_MS);
      }
    }

    const count = Math.min(concurrency, candidates.length);
    void Promise.all(Array.from({ length: count }, probe)).then(complete);
  });
}

export function createBackupPool({
  request,
  channel,
  masterUrl: initialMaster,
  getHeaders,
  hasSession = () => hasSessionHeaders(getHeaders()),
  prewarmSignal,
  gqlTransport,
  candidates = BACKUP_CANDIDATES,
}: BackupPoolOptions): BackupPool {
  let masterUrl = initialMaster;
  let pinned: string | undefined;
  let archiveCache:
    | { variants: Variant[]; fetchedAt: number; recordingId: string }
    | { missUntil: number }
    | undefined;
  let inflightArchive: MasterLoad | undefined;
  let archiveRetry: { id: string; until: number } | undefined;

  const masters = new Map<string, Master>();
  const prewarmRetryAt = new Map<string, number>();
  const inflightMasters = new Map<string, MasterLoad>();
  const startedSessions = new WeakSet<Variant[]>();
  const cooldowns = new Map<string, number>();
  const refusals = new Map<string, number>();
  let refusedTurn = 0;
  let hdRetry: { next: BackupCandidate | undefined; until: number } | undefined;

  // Null means that the server refused the request, undefined that no answer arrived.
  async function fetchText(
    url: string,
    signal?: AbortSignal | null,
  ): Promise<string | null | undefined> {
    try {
      const response = await request(url, {
        credentials: 'omit',
        cache: 'no-store',
        signal: signal ?? null,
      });
      if (!response.ok) return null;
      return await response.text();
    } catch {
      return;
    }
  }

  // Twitch holds the first playlist of a new session while it picks a pre-roll. Cancelling
  // that request often leaves the session on live video. A session without an ad answers sooner.
  async function startSession(url: string, signal: AbortSignal) {
    const cutoff = AbortSignal.timeout(PREROLL_CUTOFF_MS);
    const body = await fetchText(url, AbortSignal.any([signal, cutoff]));
    return body === undefined && cutoff.aborted && !signal.aborted ? fetchText(url, signal) : body;
  }

  // Each rendition has its own recovery loop. Its next poll takes over only its own
  // unfinished work, even if two renditions hit their deadlines in the opposite order.
  function startLoad(
    first: LoadClient | undefined,
    run: (signal: AbortSignal, nextStep: (onTimeout?: () => void) => void) => MasterLoad['task'],
  ): MasterLoad {
    const load = new AbortController();
    const listeners = new AbortController();
    const signal = prewarmSignal ? AbortSignal.any([load.signal, prewarmSignal]) : load.signal;
    const abort = () => load.abort();
    const clients = new Map<Variant, { waiters: number; detach?: () => void }>();
    function join({ target, signal: client, retainUntil }: LoadClient) {
      if (!first) return; // The prewarm owns this load until it finishes or the channel resets.
      const owner = clients.get(target) ?? { waiters: 0 };
      clients.set(target, owner);
      owner.detach?.();
      owner.waiters++;
      const leave = () => {
        clients.delete(target);
        if (!clients.size) abort();
      };
      client?.addEventListener(
        'abort',
        () => {
          if (--owner.waiters) return;
          if (client.reason?.name !== 'TimeoutError' || retainUntil?.aborted) return leave();
          if (retainUntil) {
            owner.detach = () => retainUntil.removeEventListener('abort', leave);
            retainUntil.addEventListener('abort', leave, { once: true, signal: listeners.signal });
          }
        },
        { once: true, signal: listeners.signal },
      );
    }
    if (first) join(first);
    function canReplace(target: Variant) {
      const owner = clients.get(target);
      return !!owner && clients.size === 1 && owner.waiters <= 1 && !first?.forceFresh;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const nextStep = (onTimeout?: () => void) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!signal.aborted) onTimeout?.();
        abort();
      }, LOAD_STEP_TIMEOUT_MS);
    };
    nextStep();
    const task = untilAborted(run(signal, nextStep), signal).finally(() => {
      clearTimeout(timer);
      listeners.abort();
    });
    return { signal, abort, join, canReplace, task };
  }

  // The current search opened this session, so another new one is unlikely to do better.
  function newSession(candidateId: string): Master | undefined {
    const cached = masters.get(candidateId);
    if (cached?.untested && Date.now() - cached.fetchedAt < NEW_SESSION_MS) return cached;
  }

  async function loadMaster(
    candidate: BackupCandidate,
    client?: LoadClient,
    newSessionUntil?: number,
  ): Promise<Variant[] | undefined> {
    if (client?.signal?.aborted || prewarmSignal?.aborted) return;
    const forceFresh = client?.forceFresh;
    const startedAt = Date.now();
    let steps = 1;
    if (forceFresh) {
      // The last deadline may have interrupted the first playlist of this fresh session.
      const untested = newSession(candidate.id);
      if (untested) return untested.variants;
    }
    const running = inflightMasters.get(candidate.id);
    if (running && !running.signal.aborted && (!forceFresh || !running.canReplace(client.target))) {
      if (client) running.join(client);
      return running.task;
    }
    if (!forceFresh) {
      const cached = masters.get(candidate.id);
      if (cached && startedAt - cached.fetchedAt < MASTER_TTL_MS) {
        return cached.variants;
      }
    }
    if (newSessionUntil !== undefined && Date.now() >= newSessionUntil) return;

    running?.abort();
    const failed = (signal: AbortSignal, refused: boolean) => {
      if (signal.aborted) return;
      if (!refused) {
        refusals.delete(candidate.id);
        return;
      }
      refusals.set(candidate.id, Date.now() + REFUSAL_TTL_MS);
      if (!forceFresh) masters.delete(candidate.id);
      // On slow links a cold token, master and playlist can miss the HD search deadline.
      if (!client && Date.now() - startedAt <= steps * FAST_PREWARM_STEP_MS) {
        prewarmRetryAt.set(candidate.id, startedAt + PREWARM_RETRY_MS);
      }
    };
    const load = startLoad(client, async (signal, nextStep) => {
      const access = await fetchAccessToken(request, channel, candidate, getHeaders(), {
        transport: gqlTransport,
        signal,
      }).catch(() => undefined);
      if (!access) failed(signal, access === null);
      if (!access || signal.aborted) return;

      nextStep();
      steps++;
      const url = buildUsherUrl(channel, access, masterUrl);
      const body = await fetchText(url, signal);
      if (body === null || body === undefined) failed(signal, body === null);
      if (!body?.startsWith('#EXTM3U') || signal.aborted) return;

      const parsed = parseMediaVariants(body, url);
      if (!parsed.length) return;

      prewarmRetryAt.delete(candidate.id);
      masters.set(candidate.id, { variants: parsed, fetchedAt: Date.now(), untested: !!client });
      refusals.clear();
      return parsed;
    });
    inflightMasters.set(candidate.id, load);
    try {
      return await load.task;
    } finally {
      if (inflightMasters.get(candidate.id) === load) inflightMasters.delete(candidate.id);
    }
  }

  async function tryCandidate(
    candidate: BackupCandidate,
    target: Variant,
    signal: AbortSignal,
    options: BackupFetchOptions,
  ): Promise<BackupResult | undefined> {
    if (options.candidateTimeoutMs)
      signal = AbortSignal.any([signal, AbortSignal.timeout(options.candidateTimeoutMs)]);
    const list = await loadMaster(
      candidate,
      { target, signal, retainUntil: options.retainUntil, forceFresh: options.forceFresh },
      options.newSessionUntil,
    );
    if (!list) return;
    if (signal.aborted) {
      if (signal.reason?.name === 'TimeoutError' && masters.get(candidate.id)?.variants === list)
        options.onLateMaster?.();
      return;
    }

    const match = closestVariant(list, target);
    if (!match || match.url === options.pendingUrl) return;
    if (options.tier === 'hd' && !isHdQuality(match, target)) return;

    const session = newSession(candidate.id);
    const started = startedSessions.has(list);
    startedSessions.add(list);
    const body = await (started ? fetchText : startSession)(match.url, signal);
    if (signal.aborted || masters.get(candidate.id)?.variants !== list) return;
    if (body && !body.includes('#EXT-X-ENDLIST')) {
      try {
        const clean = resolveMedia(body, match.url);
        if (clean && (!options.canSwitch || options.canSwitch(clean))) {
          cooldowns.delete(candidate.id);
          if (session) session.untested = false;
          return { candidateId: candidate.id, variant: match, body: clean };
        }
      } catch {
        // Untrusted segment, map or prefetch URIs disqualify only this candidate.
      }
    }

    masters.delete(candidate.id);
    const dirty = body && !isCleanBackup(body);
    // Twitch can tie mid-roll ads to the cached Usher play_session_id.
    if (!options.forceFresh && !session && (!dirty || candidate.hd)) {
      return tryCandidate(candidate, target, signal, { ...options, forceFresh: true });
    }
    if (dirty) cooldowns.set(candidate.id, Date.now() + COOLDOWN_MS);
  }

  async function loadArchiveMaster(client: LoadClient): Promise<Variant[] | undefined> {
    if (client.signal?.aborted || prewarmSignal?.aborted) return;
    const now = Date.now();

    if (archiveCache) {
      if ('variants' in archiveCache && now - archiveCache.fetchedAt < ARCHIVE_TTL_MS) {
        return archiveCache.variants;
      }
      if ('missUntil' in archiveCache && now < archiveCache.missUntil) {
        return;
      }
    }

    // A later poll can outlive a hung step. An immediate failure is shared by all callers.
    if (inflightArchive && !inflightArchive.signal.aborted) {
      const running = inflightArchive;
      running.join(client);
      const list = await running.task.catch(() => undefined);
      return running.signal.aborted ? loadArchiveMaster(client) : list;
    }

    const load = startLoad(client, async (signal, nextStep) => {
      const headers = getHeaders();
      const gqlOpts = { transport: gqlTransport, signal };

      const retry = archiveRetry && now < archiveRetry.until ? archiveRetry : undefined;
      archiveRetry = undefined;
      const vodId = retry?.id ?? (await fetchLiveArchiveId(request, channel, headers, gqlOpts));
      if (signal.aborted) return;
      if (vodId === null) archiveCache = { missUntil: Date.now() + ARCHIVE_MISS_TTL_MS };
      if (!vodId) return;

      // If a later step hangs, retry with only the recording ID. Always request fresh access.
      const recording = retry ?? { id: vodId, until: Date.now() + ARCHIVE_RETRY_MS };
      const keepRecording = () => {
        archiveRetry = recording;
      };
      nextStep(keepRecording);
      const access = await fetchVodAccessToken(request, vodId, headers, gqlOpts);
      if (!access || signal.aborted) return;

      nextStep(keepRecording);
      const url = buildVodUsherUrl(vodId, access, masterUrl);
      const body = await fetchText(url, signal);
      if (!body?.startsWith('#EXTM3U') || signal.aborted) return;

      const parsed = parseMediaVariants(body, url);
      if (!parsed.length) return;

      archiveCache = { variants: parsed, fetchedAt: Date.now(), recordingId: vodId };
      return parsed;
    });
    inflightArchive = load;
    try {
      return await load.task;
    } finally {
      if (inflightArchive === load) inflightArchive = undefined;
    }
  }

  function orderedCandidates(tier: BackupTier = 'all', ignoreCooldown = false): BackupCandidate[] {
    const now = Date.now();
    const session = hasSession();

    const eligible = candidates.filter((candidate) => {
      if (tier === 'hd' && !candidate.hd) return false;
      if (tier === 'fallback' && candidate.hd) return false;
      if (candidate.anonymous && !session) return false;

      const until = cooldowns.get(candidate.id);
      if (until && until > now) return ignoreCooldown;

      cooldowns.delete(candidate.id);
      return true;
    });

    const pinnedIndex = eligible.findIndex((candidate) => candidate.id === pinned);
    if (pinnedIndex > 0) eligible.unshift(...eligible.splice(pinnedIndex, 1));
    // Keep both session types in the warm set and the first HD probes.
    if (session && tier === 'hd') {
      const opposite = eligible.findIndex((item) => !!item.anonymous !== !!eligible[0]?.anonymous);
      if (opposite > 2) eligible.splice(2, 0, ...eligible.splice(opposite, 1));
    }
    return eligible;
  }

  function everyCandidateRefused(): boolean {
    const session = hasSession();
    const now = Date.now();
    return candidates.every(
      ({ id, anonymous }) =>
        (anonymous && !session) || ((refusals.get(id) ?? 0) > now && !masters.has(id)),
    );
  }

  function prewarmHd(): void {
    const warm = orderedCandidates('hd').slice(0, 3);
    const bridge = orderedCandidates('fallback')[0];
    if (bridge) warm.push(bridge);
    const now = Date.now();
    for (const candidate of warm) {
      if ((prewarmRetryAt.get(candidate.id) ?? 0) > now) continue;
      void loadMaster(candidate).catch(() => {});
    }
  }

  return {
    setMasterUrl(url: string) {
      masterUrl = url;
    },

    registerPbpMaster(body: string, url: string) {
      // Twitch may request a delayed PBP master just before a mid-roll.
      const lowLatency =
        URL.canParse(url) && new URL(url).searchParams.get('fast_bread') === 'true';
      if (lowLatency) {
        const parsed = parseMediaVariants(body, url);
        if (parsed.length) {
          inflightMasters.get('picture-by-picture@web')?.abort();
          startedSessions.add(parsed); // The player that loaded this master also polls it.
          masters.set('picture-by-picture@web', {
            variants: parsed,
            fetchedAt: Date.now(),
            untested: false,
          });
        }
      }

      prewarmHd();
    },

    prewarm: prewarmHd,

    hasArchiveMiss() {
      return !!archiveCache && 'missUntil' in archiveCache && Date.now() < archiveCache.missUntil;
    },

    hasCachedMaster(backup) {
      if (backup) return !!masters.get(backup.candidateId)?.variants.includes(backup.variant);
      return masters.size > 0 || Boolean(archiveCache && 'variants' in archiveCache);
    },

    hasRecentRefusal() {
      const now = Date.now();
      for (const until of refusals.values()) if (until > now) return true;
      return false;
    },

    invalidateCandidate(candidateId: string, cooldown = false, failed?: Variant) {
      if (failed && !masters.get(candidateId)?.variants.includes(failed)) return;
      masters.delete(candidateId);
      if (pinned === candidateId) pinned = undefined;
      const running = inflightMasters.get(candidateId);
      if (failed && running && !running.signal.aborted) return;
      running?.abort();
      if (cooldown) cooldowns.set(candidateId, Date.now() + COOLDOWN_MS);
    },

    async fetchCleanBackup(
      target: Variant,
      signal?: AbortSignal | null,
      options: BackupFetchOptions = {},
    ) {
      let list = orderedCandidates(options.tier, options.forceFresh);
      let concurrency = MAX_CONCURRENT_PROBES;
      if (hdRetry && Date.now() >= hdRetry.until) hdRetry = undefined;
      // During a total outage, rapid retries alternate halves at half the concurrency.
      // Upgrade probes are already spaced out. Skipping a candidate costs a whole upgrade interval.
      if (!hdRetry?.next && !options.forceFresh && list.length > 1 && everyCandidateRefused()) {
        concurrency /= 2;
        if (options.tier !== 'fallback') refusedTurn = 1 - refusedTurn;
        list = list.filter((_, index) => index % 2 === refusedTurn);
      }
      // Slow refusals can consume every HD deadline in the same slots. Finish prepared
      // or running sessions first, then resume with the first candidate we couldn't start.
      if (options.tier === 'hd' && hdRetry) {
        const start = hdRetry.next ? list.indexOf(hdRetry.next) : -1;
        if (start > 0) list.push(...list.splice(0, start));
        const priority = ({ id }: BackupCandidate) =>
          newSession(id) ? 2 : Number(inflightMasters.has(id));
        list.sort((a, b) => priority(b) - priority(a));
      }
      let tried = 0;
      const winner = await raceCandidates(
        list,
        target,
        signal,
        options.deadline,
        (candidate, probeSignal) => {
          // Upgrade probes can finish existing sessions after the window for new ones closes.
          if (options.newSessionUntil === undefined || Date.now() < options.newSessionUntil)
            tried++;
          return tryCandidate(candidate, target, probeSignal, options);
        },
        concurrency,
      );
      if (options.tier === 'hd' && !signal?.aborted) {
        hdRetry =
          !winner && tried > 0 && (tried < list.length || options.deadline?.aborted)
            ? { next: list[tried], until: Date.now() + REFUSAL_TTL_MS }
            : undefined;
      }
      if (
        winner &&
        isHdQuality(winner.variant, target) &&
        list.some((item) => item.hd && item.id === winner.candidateId)
      ) {
        pinned = winner.candidateId;
      }
      return winner;
    },

    async fetchArchivePlaylist(
      target: Variant,
      signal?: AbortSignal | null,
      retainUntil?: AbortSignal,
    ) {
      const list = await untilAborted(loadArchiveMaster({ target, signal, retainUntil }), signal);
      if (!list || signal?.aborted) return;

      const match = closestVariant(list, target);
      if (!match) return;

      const body = await untilAborted(fetchText(match.url, signal), signal);
      if (
        signal?.aborted ||
        !archiveCache ||
        !('variants' in archiveCache) ||
        archiveCache.variants !== list
      )
        return;
      if (!body?.startsWith('#EXTM3U') || body.includes('#EXT-X-ENDLIST')) {
        archiveCache = undefined;
        return;
      }

      return { url: match.url, body, variant: match, recordingId: archiveCache.recordingId };
    },
  };
}
