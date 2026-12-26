import { asRecord } from '../../shared/record.ts';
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
}

export interface DynamicPruneOutcome {
  prunedCount: number;
  source?: 'video' | 'banners';
}

export interface RewriteOutcome {
  text: string;
  prunedCount: number;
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

function pruneVideo(
  payload: unknown,
  options: RewriteOptions,
  player = true,
  shorts = true,
): PruneResult {
  let prunedCount = 0;
  let changed = false;
  // A get_watch or PBJ batch can contain videos from different creators.
  for (const entry of Array.isArray(payload) ? payload : [payload]) {
    const record = asRecord(entry);
    if (!record || options.allowsAds?.(record)) continue;
    if (player) {
      for (const response of [record, asRecord(record.playerResponse)]) {
        if (!response) continue;
        if (keepRefusedVideo(response)) changed = true;
        if (removeForcedMute(response, options.adFreeVideos)) changed = true;
      }
      prunedCount += pruneCompiledRules(record, PLAYER_PRUNE_RULES).prunedCount;
    }
    if (shorts) prunedCount += pruneCompiledRules(record, SHORTS_PRUNE_RULES).prunedCount;
  }
  return { changed: changed || prunedCount > 0, prunedCount };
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

  const videoPruned = options.video ? pruneVideo(payload, options).prunedCount : 0;
  let feedPruned = 0;

  if (options.banners && ((url && isYouTubeFeedApiUrl(url, base)) || hasFeedMarker(payload))) {
    feedPruned = pruneYouTubeFeedPayload(payload).prunedCount;
  }

  const total = videoPruned + feedPruned;
  if (total === 0) return { prunedCount: 0 };
  return { prunedCount: total, source: videoPruned ? 'video' : 'banners' };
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

  const { changed, prunedCount } = pruneVideo(parsed, options, wantPlayer, wantShorts);
  if (!changed) return undefined;

  return { text: prefix + JSON.stringify(parsed), prunedCount };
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
