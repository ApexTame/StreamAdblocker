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
const COOLDOWN_MS = 10_000;
const MAX_CONCURRENT_PROBES = 4;
const HD_MIN_HEIGHT = 720;
const PREROLL_CUTOFF_MS = 60;
const BETTER_HD_GRACE_MS = 160;

type BackupTier = 'all' | 'hd' | 'fallback';

interface BackupFetchOptions {
  tier?: BackupTier;
  deadline?: AbortSignal;
  forceFresh?: boolean;
  pendingUrl?: string | undefined;
  canSwitch?: (body: string) => boolean;
}

interface MasterLoad {
  signal: AbortSignal | null | undefined;
  task: Promise<Variant[] | undefined>;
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
  invalidateCandidate(candidateId: string, cooldown?: boolean): void;
  fetchCleanBackup(
    target: Variant,
    signal?: AbortSignal | null,
    options?: BackupFetchOptions,
  ): Promise<BackupResult | undefined>;
  fetchArchivePlaylist(
    target: Variant,
    signal?: AbortSignal | null,
  ): Promise<{ url: string; body: string; variant?: Variant } | undefined>;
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

async function raceCandidates(
  candidates: readonly BackupCandidate[],
  target: Variant,
  signal: AbortSignal | null | undefined,
  deadline: AbortSignal | undefined,
  run: (candidate: BackupCandidate, signal: AbortSignal) => Promise<BackupResult | undefined>,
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
      controller.abort();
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

    const count = Math.min(MAX_CONCURRENT_PROBES, candidates.length);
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
  let archiveCache: { variants: Variant[]; fetchedAt: number } | { missUntil: number } | undefined;
  let inflightArchive: MasterLoad | undefined;

  const masters = new Map<string, { variants: Variant[]; fetchedAt: number }>();
  const inflightMasters = new Map<string, MasterLoad>();
  const startedSessions = new WeakSet<Variant[]>();
  const cooldowns = new Map<string, number>();

  async function fetchText(url: string, signal?: AbortSignal | null): Promise<string | undefined> {
    try {
      const response = await request(url, {
        credentials: 'omit',
        cache: 'no-store',
        signal: signal ?? null,
      });
      if (!response.ok) return;
      return await response.text();
    } catch {
      return;
    }
  }

  // Twitch holds the first playlist of a new session while it picks a pre-roll. Cancelling
  // that request often leaves the session on live video. A session without an ad answers sooner.
  async function startSession(url: string, signal: AbortSignal): Promise<string | undefined> {
    const cutoff = AbortSignal.timeout(PREROLL_CUTOFF_MS);
    const body = await fetchText(url, AbortSignal.any([signal, cutoff]));
    return body === undefined && cutoff.aborted && !signal.aborted ? fetchText(url, signal) : body;
  }

  async function loadMaster(
    candidate: BackupCandidate,
    signal?: AbortSignal | null,
    forceFresh = false,
  ): Promise<Variant[] | undefined> {
    if (signal?.aborted) return;
    if (!forceFresh) {
      const running = inflightMasters.get(candidate.id);
      if (running && !running.signal?.aborted) return running.task;
      const cached = masters.get(candidate.id);
      if (cached && Date.now() - cached.fetchedAt < MASTER_TTL_MS) {
        return cached.variants;
      }
    }

    const ownsLoad = () => inflightMasters.get(candidate.id)?.task === task;
    const task: MasterLoad['task'] = (async () => {
      const access = await fetchAccessToken(request, channel, candidate, getHeaders(), {
        transport: gqlTransport,
        signal,
      });
      if (!access || signal?.aborted || !ownsLoad()) return;

      const url = buildUsherUrl(channel, access, masterUrl);
      const body = await fetchText(url, signal);
      if (!body?.startsWith('#EXTM3U') || signal?.aborted || !ownsLoad()) return;

      const parsed = parseMediaVariants(body, url);
      if (!parsed.length) return;

      masters.set(candidate.id, { variants: parsed, fetchedAt: Date.now() });
      return parsed;
    })().finally(() => {
      if (ownsLoad()) inflightMasters.delete(candidate.id);
    });

    inflightMasters.set(candidate.id, { signal, task });
    return task;
  }

  async function tryCandidate(
    candidate: BackupCandidate,
    target: Variant,
    signal: AbortSignal,
    options: BackupFetchOptions,
  ): Promise<BackupResult | undefined> {
    const hadCached =
      !options.forceFresh && (masters.has(candidate.id) || inflightMasters.has(candidate.id));
    const list = await loadMaster(candidate, signal, options.forceFresh);
    if (!list || signal.aborted) return;

    const match = closestVariant(list, target);
    if (!match || match.url === options.pendingUrl) return;
    if (options.tier === 'hd' && !isHdQuality(match, target)) return;

    const started = startedSessions.has(list);
    startedSessions.add(list);
    const body = await (started ? fetchText : startSession)(match.url, signal);
    if (signal.aborted || masters.get(candidate.id)?.variants !== list) return;
    if (body && !body.includes('#EXT-X-ENDLIST')) {
      try {
        const clean = resolveMedia(body, match.url);
        if (clean && (!options.canSwitch || options.canSwitch(clean))) {
          cooldowns.delete(candidate.id);
          return { candidateId: candidate.id, variant: match, body: clean };
        }
      } catch {
        // Untrusted segment, map or prefetch URIs disqualify only this candidate.
      }
    }

    masters.delete(candidate.id);
    const dirty = body && !isCleanBackup(body);
    // Twitch can tie mid-roll ads to the cached Usher play_session_id.
    if (hadCached && (!dirty || candidate.hd)) {
      return tryCandidate(candidate, target, signal, { ...options, forceFresh: true });
    }
    if (dirty) cooldowns.set(candidate.id, Date.now() + COOLDOWN_MS);
  }

  async function loadArchiveMaster(signal?: AbortSignal | null): Promise<Variant[] | undefined> {
    const now = Date.now();

    if (archiveCache) {
      if ('variants' in archiveCache && now - archiveCache.fetchedAt < ARCHIVE_TTL_MS) {
        return archiveCache.variants;
      }
      if ('missUntil' in archiveCache && now < archiveCache.missUntil) {
        return;
      }
    }

    if (signal?.aborted) return;
    if (inflightArchive && !inflightArchive.signal?.aborted) return inflightArchive.task;

    const task = (async () => {
      const headers = getHeaders();
      const gqlOpts = { transport: gqlTransport, signal };

      const vodId = await fetchLiveArchiveId(request, channel, headers, gqlOpts);
      if (signal?.aborted) return;
      if (vodId === null) archiveCache = { missUntil: Date.now() + ARCHIVE_MISS_TTL_MS };
      if (!vodId) return;

      const access = await fetchVodAccessToken(request, vodId, headers, gqlOpts);
      if (!access || signal?.aborted) return;

      const url = buildVodUsherUrl(vodId, access, masterUrl);
      const body = await fetchText(url, signal);
      if (!body?.startsWith('#EXTM3U') || signal?.aborted) return;

      const parsed = parseMediaVariants(body, url);
      if (!parsed.length) return;

      archiveCache = { variants: parsed, fetchedAt: Date.now() };
      return parsed;
    })().finally(() => {
      if (inflightArchive?.task === task) inflightArchive = undefined;
    });

    inflightArchive = { signal, task };
    return task;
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

  function prewarmHd(): void {
    const warm = orderedCandidates('hd').slice(0, 3);
    const bridge = orderedCandidates('fallback')[0];
    if (bridge) warm.push(bridge);
    for (const candidate of warm) {
      void loadMaster(candidate, prewarmSignal).catch(() => {});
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
          inflightMasters.delete('picture-by-picture@web');
          startedSessions.add(parsed); // The player that loaded this master also polls it.
          masters.set('picture-by-picture@web', { variants: parsed, fetchedAt: Date.now() });
        }
      }

      prewarmHd();
    },

    prewarm: prewarmHd,

    invalidateCandidate(candidateId: string, cooldown = false) {
      masters.delete(candidateId);
      inflightMasters.delete(candidateId);
      if (pinned === candidateId) pinned = undefined;
      if (cooldown) cooldowns.set(candidateId, Date.now() + COOLDOWN_MS);
    },

    async fetchCleanBackup(
      target: Variant,
      signal?: AbortSignal | null,
      options: BackupFetchOptions = {},
    ) {
      const list = orderedCandidates(options.tier, options.forceFresh);
      const winner = await raceCandidates(
        list,
        target,
        signal,
        options.deadline,
        (candidate, probeSignal) => tryCandidate(candidate, target, probeSignal, options),
      );
      if (
        winner &&
        isHdQuality(winner.variant, target) &&
        list.some((item) => item.hd && item.id === winner.candidateId)
      ) {
        pinned = winner.candidateId;
      }
      return winner;
    },

    async fetchArchivePlaylist(target: Variant, signal?: AbortSignal | null) {
      const list = await loadArchiveMaster(signal);
      if (!list || signal?.aborted) return;

      const match = closestVariant(list, target);
      if (!match) return;

      const body = await fetchText(match.url, signal);
      if (signal?.aborted) return;
      if (!body?.startsWith('#EXTM3U')) {
        if (archiveCache && 'variants' in archiveCache && archiveCache.variants === list)
          archiveCache = undefined;
        return;
      }

      return { url: match.url, body, variant: match };
    },
  };
}
