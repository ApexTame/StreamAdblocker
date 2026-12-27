import { addBounded } from '../../shared/bounded.ts';
import { asRecord } from '../../shared/record.ts';
import { MAX_AD_DURATION_SEC } from '../../shared/types.ts';
import { classifyYouTubeRequest, isYouTubeFeedApiUrl } from './endpoints.ts';
import {
  compilePruneRules,
  type ObjectPruneResult as PruneResult,
  pruneCompiledRules,
} from './objectPrune.ts';

// Never prune adBreakHeartbeatParams or auxiliaryUi's bkaEnforcementMessageViewModel. YouTube
// compares responses with a signed copy, and a missing enforcement message makes it replace the
// video with an error, which playlists then skip after 5 seconds.
const PLAYER_AD_KEYS = ['adPlacements', 'playerAds', 'adSlots'];
const PLAYER_PRUNE_RULES = compilePruneRules([
  { paths: PLAYER_AD_KEYS },
  ...['playerResponse', 'endpoint.watchEndpoint.unserializedPrefetchData.playerResponse'].map(
    (prefix) => ({
      anyRequiredPaths: [prefix],
      paths: PLAYER_AD_KEYS.map((key) => `${prefix}.${key}`),
    }),
  ),
]);

const SHORTS_PRUNE_RULES = compilePruneRules([
  {
    anyRequiredPaths: ['entries', 'reelWatchSequenceResponse.entries'],
    paths: [
      'entries.[-].command.reelWatchEndpoint.adClientParams.isAd',
      'reelWatchSequenceResponse.entries.[-].command.reelWatchEndpoint.adClientParams.isAd',
    ],
    matchValue: (value) => value === true,
  },
  {
    anyRequiredPaths: ['entries', 'reelWatchSequenceResponse.entries'],
    paths: ['entries.[-].adSlotRenderer', 'reelWatchSequenceResponse.entries.[-].adSlotRenderer'],
  },
]);

const FEED_AD_KEYS = new Set([
  'adSlotRenderer',
  'promotedSparklesWebRenderer',
  'promotedSparklesTextSearchRenderer',
  'promotedVideoRenderer',
  'compactPromotedVideoRenderer',
  'displayAdRenderer',
  'inFeedAdLayoutRenderer',
  'bannerPromoRenderer',
  'primetimePromoRenderer',
  'videoMastheadAdV3Renderer',
  'statementBannerRenderer',
  'brandVideoSingletonRenderer',
  'actionCompanionAdRenderer',
  'companionAdRenderer',
]);

// Player and Shorts payloads can share a response with a feed. Even their nested
// adSlotRenderers must survive banner-only filtering and page-made JSON probes.
const PLAYER_KEYS = new Set([
  'playerResponse',
  'adPlacements',
  'playerAds',
  'adBreakHeartbeatParams',
  'auxiliaryUi',
  'entries',
  'reelWatchSequenceResponse',
]);

const FEED_MARKER_KEYS = new Set([
  'contents',
  'continuationContents',
  'engagementPanels',
  'onResponseReceivedActions',
  'onResponseReceivedCommands',
  'onResponseReceivedEndpoints',
  'companionSlots',
  'playerCompanionAds',
  'response',
  'watchNextResponse',
]);

// Fast text checks so responses without ads skip parsing and re-serialization entirely.
const PLAYER_MARKER_RE = /adPlacements|playerAds|adSlots|muteOnStart|answer\/3037019/;
const SHORTS_MARKER_RE = /adClientParams|adSlotRenderer/;

const ANTI_ADBLOCK_HELP_URL = 'https://support.google.com/youtube/answer/3037019';
const XSSI_PREFIX = /^\)\]\}'\r?\n/;
const MAX_DEPTH = 24;
const nativeJsonParse = JSON.parse;

export interface RewriteOptions {
  video: boolean;
  banners: boolean;
  /** True for player payloads whose creator the viewer allows ads for. */
  allowsAds?: (payload: unknown) => boolean;
  /** Videos whose player response was requested without ads. */
  adFreeVideos?: ReadonlySet<string>;
  /** Active video ID on the page; when set, only matching responses credit time saved. */
  activeVideoId?: string | undefined;
  /** Bounded set of already-credited video+ad keys across repeated player responses. */
  creditedAdIds?: Set<string> | undefined;
}

export interface DynamicPruneOutcome {
  prunedCount: number;
  source?: 'video' | 'banners';
  savedSec?: number;
}

export interface RewriteOutcome {
  text: string;
  prunedCount: number;
  savedSec?: number;
}

function hasAnyFeedAdKey(rec: Record<string, unknown>): boolean {
  for (const key in rec) {
    if (FEED_AD_KEYS.has(key)) return true;
  }
  return false;
}

function isFeedAdObject(value: unknown): boolean {
  const rec = asRecord(value);
  if (!rec) return false;
  if (hasAnyFeedAdKey(rec)) return true;

  const richContent = asRecord(asRecord(rec.richItemRenderer)?.content);
  if (richContent && hasAnyFeedAdKey(richContent)) return true;

  const panel = asRecord(rec.engagementPanelSectionListRenderer);
  return panel?.targetId === 'engagement-panel-ads';
}

function pruneFeedNode(node: object, depth: number, inFeed: boolean): number {
  let prunedCount = 0;
  if (Array.isArray(node)) {
    let write = 0;
    for (let read = 0; read < node.length; read++) {
      const item: unknown = node[read];
      if (isFeedAdObject(item)) {
        prunedCount += 1;
        continue;
      }
      if (write !== read) node[write] = item;
      write += 1;
      if (depth < MAX_DEPTH && item && typeof item === 'object') {
        prunedCount += pruneFeedNode(item, depth + 1, inFeed);
      }
    }
    if (write !== node.length) node.length = write;
    return prunedCount;
  }

  const rec = node as Record<string, unknown>;
  for (const key in rec) {
    const value = rec[key];
    if (!value || typeof value !== 'object') continue;
    if (PLAYER_KEYS.has(key) || (key === 'adSlots' && !inFeed)) continue;
    if (key === 'companionSlots' || key === 'playerCompanionAds' || key === 'adSlots') {
      prunedCount += Array.isArray(value) ? value.length : 1;
      delete rec[key];
    } else if (depth < MAX_DEPTH) {
      prunedCount += pruneFeedNode(value, depth + 1, inFeed || FEED_MARKER_KEYS.has(key));
    }
  }
  return prunedCount;
}

// Feeds hold tens of thousands of objects, so this walks them once without allocating.
export function pruneYouTubeFeedPayload(payload: unknown): PruneResult {
  const prunedCount = payload && typeof payload === 'object' ? pruneFeedNode(payload, 0, false) : 0;
  return { changed: prunedCount > 0, prunedCount };
}

function hasFeedMarker(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasFeedMarker);
  const rec = asRecord(value);
  if (rec) {
    for (const key of FEED_MARKER_KEYS) if (key in rec) return true;
  }
  return false;
}

// Prunes feed ads from JSON text the page parses itself, which is how YouTube reads its feeds.
// Player ad keys must survive here: YouTube parses bait player responses and treats any
// missing key as proof of an ad blocker. Real ones are cleaned when they are fetched.
export function pruneYouTubeParsedText(payload: unknown, options: RewriteOptions): PruneResult {
  if (!options.banners || !hasFeedMarker(payload)) return { changed: false, prunedCount: 0 };
  return pruneYouTubeFeedPayload(payload);
}

function parsePositiveSeconds(value: unknown, scale = 1): number | undefined {
  const raw = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  const seconds = raw * scale;
  return Number.isFinite(seconds) && seconds > 0 && seconds <= MAX_AD_DURATION_SEC
    ? seconds
    : undefined;
}

function stringProp(rec: Record<string, unknown>, key: string): string | undefined {
  const value = rec[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

interface AdDurationState {
  videoId: string | undefined;
  seenIds: Set<string>;
  creditedAdIds: Set<string> | undefined;
  anonIndex: number;
}

function claimAdDuration(
  state: AdDurationState,
  seconds: number | undefined,
  skipOffsetSec: number | undefined,
  ids: readonly (string | undefined)[],
): number {
  if (seconds === undefined) return 0;
  // Cap skippable ads at their mandatory wait before the skip button appears.
  const effective = skipOffsetSec !== undefined ? Math.min(seconds, skipOffsetSec) : seconds;
  if (!(effective > 0)) return 0;

  const knownIds = ids.filter((id): id is string => Boolean(id));
  const keys =
    knownIds.length > 0 ? knownIds : [`anon:${state.anonIndex++}:${Math.round(effective * 10)}`];
  for (const key of keys) {
    const scoped = state.videoId ? `${state.videoId}:${key}` : key;
    if (state.seenIds.has(key) || state.creditedAdIds?.has(scoped)) return 0;
  }
  for (const key of keys) {
    state.seenIds.add(key);
    if (state.creditedAdIds) {
      addBounded(state.creditedAdIds, state.videoId ? `${state.videoId}:${key}` : key, 256);
    }
  }
  return effective;
}

function extractAdDurationFromPlayerResponse(
  value: unknown,
  state: AdDurationState,
  skipOffsetSec: number | undefined,
  fallbackId?: string,
): number {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    if (!value.includes('lengthSeconds')) return 0;
    try {
      parsed = nativeJsonParse(value);
    } catch {
      return 0;
    }
  }
  const details = asRecord(asRecord(parsed)?.videoDetails);
  if (!details) return 0;
  return claimAdDuration(state, parsePositiveSeconds(details.lengthSeconds), skipOffsetSec, [
    stringProp(details, 'videoId'),
    fallbackId,
  ]);
}

function collectAdDurations(
  node: unknown,
  state: AdDurationState,
  depth = 0,
  contextId?: string,
  inVideoAd = false,
): number {
  if (depth > MAX_DEPTH || !node || typeof node !== 'object') return 0;
  if (Array.isArray(node)) {
    let total = 0;
    for (const item of node) {
      total += collectAdDurations(item, state, depth + 1, undefined, inVideoAd);
    }
    return total;
  }

  const rec = node as Record<string, unknown>;
  const meta = asRecord(rec.adLayoutMetadata);
  const nodeId =
    stringProp(rec, 'externalVideoId') ??
    stringProp(rec, 'adVideoId') ??
    stringProp(rec, 'videoId') ??
    stringProp(rec, 'layoutId') ??
    (meta && stringProp(meta, 'layoutId')) ??
    contextId;
  const skipOffsetSec = parsePositiveSeconds(rec.skipOffsetMilliseconds, 1 / 1_000);

  let total = 0;
  let creditedHere = false;
  const credit = (seconds: number | undefined, id?: string): boolean => {
    const added = claimAdDuration(state, seconds, skipOffsetSec, [id, nodeId]);
    if (added <= 0) return false;
    total += added;
    creditedHere = true;
    return true;
  };

  if ('playerResponse' in rec) {
    const sec = extractAdDurationFromPlayerResponse(
      rec.playerResponse,
      state,
      skipOffsetSec,
      nodeId,
    );
    if (sec > 0) {
      total += sec;
      creditedHere = true;
    }
  }
  if (!creditedHere && 'videoDetails' in rec) {
    const details = asRecord(rec.videoDetails);
    if (details) {
      credit(parsePositiveSeconds(details.lengthSeconds), stringProp(details, 'videoId'));
    }
  }
  if (!creditedHere && typeof rec.playerVars === 'string') {
    const raw = rec.playerVars;
    if (raw.includes('player_response') || raw.includes('length_seconds')) {
      const params = new URLSearchParams(raw);
      const nested = params.get('player_response');
      if (nested) {
        const sec = extractAdDurationFromPlayerResponse(nested, state, skipOffsetSec, nodeId);
        if (sec > 0) {
          total += sec;
          creditedHere = true;
        }
      }
      if (!creditedHere) {
        const id = params.get('video_id') ?? params.get('ad_id') ?? undefined;
        credit(parsePositiveSeconds(params.get('length_seconds')), id);
      }
    }
  }
  if (!creditedHere) {
    const explicit =
      parsePositiveSeconds(rec.adDurationSeconds) ??
      parsePositiveSeconds(rec.adDurationMs, 1 / 1_000) ??
      (inVideoAd ? parsePositiveSeconds(rec.lengthSeconds) : undefined);
    credit(explicit);
  }

  for (const key in rec) {
    if (key === 'playerResponse' || key === 'videoDetails') continue;
    const value = rec[key];
    if (!value || typeof value !== 'object') continue;
    const childIsVideoAd = key === 'instreamVideoAdRenderer' || key === 'videoAdRenderer';
    total += collectAdDurations(value, state, depth + 1, nodeId, childIsVideoAd);
  }
  return total;
}

function extractPlayerAdDurationSec(
  response: Record<string, unknown>,
  options: RewriteOptions,
): number {
  const details = asRecord(response.videoDetails);
  const videoId = details ? stringProp(details, 'videoId') : undefined;
  if (options.activeVideoId !== undefined && videoId !== options.activeVideoId) return 0;
  const state: AdDurationState = {
    videoId,
    seenIds: new Set(),
    creditedAdIds: options.creditedAdIds,
    anonIndex: 0,
  };
  let total = 0;
  for (const key of PLAYER_AD_KEYS) {
    if (key in response) total += collectAdDurations(response[key], state);
  }
  return total;
}

function pruneVideo(
  payload: unknown,
  options: RewriteOptions,
  player = true,
  shorts = true,
): PruneResult & { savedSec: number } {
  let prunedCount = 0;
  let savedSec = 0;
  let changed = false;
  // A get_watch or PBJ batch can contain videos from different creators.
  for (const entry of Array.isArray(payload) ? payload : [payload]) {
    const record = asRecord(entry);
    if (!record || options.allowsAds?.(record)) continue;
    if (player) {
      for (const response of [record, asRecord(record.playerResponse)]) {
        if (!response) continue;
        savedSec += extractPlayerAdDurationSec(response, options);
        if (keepRefusedVideo(response)) changed = true;
        if (removeForcedMute(response, options.adFreeVideos)) changed = true;
      }
      prunedCount += pruneCompiledRules(record, PLAYER_PRUNE_RULES).prunedCount;
    }
    if (shorts) prunedCount += pruneCompiledRules(record, SHORTS_PRUNE_RULES).prunedCount;
  }
  return { changed: changed || prunedCount > 0, prunedCount, savedSec };
}

export function pruneYouTubeDynamicObject(
  payload: unknown,
  options: RewriteOptions,
  url?: string,
  base?: string,
): DynamicPruneOutcome {
  if (!payload || typeof payload !== 'object' || (!options.video && !options.banners)) {
    return { prunedCount: 0 };
  }

  const video = options.video ? pruneVideo(payload, options) : { prunedCount: 0, savedSec: 0 };
  let feedPruned = 0;

  if (options.banners && ((url && isYouTubeFeedApiUrl(url, base)) || hasFeedMarker(payload))) {
    feedPruned = pruneYouTubeFeedPayload(payload).prunedCount;
  }

  const total = video.prunedCount + feedPruned;
  if (total === 0) return { prunedCount: 0 };
  return {
    prunedCount: total,
    source: video.prunedCount ? 'video' : 'banners',
    ...(video.savedSec > 0 ? { savedSec: video.savedSec } : {}),
  };
}

// Cleans player and Shorts responses before the page reads them. Feeds are not handled here:
// parsing and rebuilding their text would repeat the work of the JSON.parse and Response.json hooks.
export function rewriteYouTubeJsonText(
  rawText: string,
  url: string,
  options: RewriteOptions,
  base?: string,
): RewriteOutcome | undefined {
  if (!options.video) return undefined;
  const kind = classifyYouTubeRequest(url, base);
  const wantPlayer =
    (kind === 'player' || kind === 'watch' || kind === 'api') && PLAYER_MARKER_RE.test(rawText);
  const wantShorts = (kind === 'shorts' || kind === 'api') && SHORTS_MARKER_RE.test(rawText);
  if (!wantPlayer && !wantShorts) return undefined;

  const prefix = XSSI_PREFIX.exec(rawText)?.[0] ?? '';

  let parsed: unknown;
  try {
    parsed = nativeJsonParse(rawText.slice(prefix.length));
  } catch {
    return undefined;
  }

  const { changed, prunedCount, savedSec } = pruneVideo(parsed, options, wantPlayer, wantShorts);
  if (!changed) return undefined;

  return {
    text: prefix + JSON.stringify(parsed),
    prunedCount,
    ...(savedSec > 0 ? { savedSec } : {}),
  };
}

// Matches YouTube's UNPLAYABLE anti-adblock error payload (while excluding real captchas).
export function isAntiAdblockPlayabilityError(playerResponse: unknown): boolean {
  const status = asRecord(asRecord(playerResponse)?.playabilityStatus);
  if (status?.status !== 'UNPLAYABLE') return false;

  const errorScreen = asRecord(status.errorScreen);
  if (!errorScreen) return false;

  const errorMsg = asRecord(errorScreen.playerErrorMessageRenderer);
  if (errorMsg?.playerCaptchaViewModel) return false;

  const interstitialDesc = asRecord(
    asRecord(
      asRecord(asRecord(errorScreen.playerInterstitialRenderer)?.content)?.interstitialViewModel,
    )?.description,
  );
  const runs =
    asRecord(errorMsg?.subreason)?.runs ??
    interstitialDesc?.commandRuns ??
    errorMsg?.reason ??
    errorScreen;

  try {
    const serialized = JSON.stringify(runs);
    return (
      typeof serialized === 'string' &&
      serialized.includes(ANTI_ADBLOCK_HELP_URL) &&
      serialized.includes('WEB_PAGE_TYPE_UNKNOWN')
    );
  } catch {
    return false;
  }
}

// YouTube tells the player to start muted when a video is requested without ads.
function removeForcedMute(
  response: Record<string, unknown>,
  adFreeVideos?: ReadonlySet<string>,
): boolean {
  const videoId = asRecord(response.videoDetails)?.videoId;
  const audio = asRecord(asRecord(response.playerConfig)?.audioConfig);
  if (typeof videoId !== 'string' || !adFreeVideos?.has(videoId) || !audio?.muteOnStart)
    return false;
  delete audio.muteOnStart;
  return true;
}

// A playlist skips a video YouTube refused after 5 seconds, even when the player recovers it
// first. This is YouTube's own switch for staying on the video.
function keepRefusedVideo(response: Record<string, unknown>): boolean {
  const status = asRecord(response.playabilityStatus);
  if (!status || !isAntiAdblockPlayabilityError(response)) return false;
  const skip = asRecord(status.skip);
  status.skip = {
    ...skip,
    playabilityErrorSkipConfig: {
      ...asRecord(skip?.playabilityErrorSkipConfig),
      skipOnPlayabilityError: false,
    },
  };
  return true;
}
