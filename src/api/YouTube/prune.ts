import { classifyYouTubeRequest, isYouTubeFeedApiUrl } from './endpoints.ts';
import { compilePruneRules, type ObjectPruneResult, pruneCompiledRules } from './objectPrune.ts';

// Never prune adBreakHeartbeatParams or auxiliaryUi's bkaEnforcementMessageViewModel. YouTube
// compares responses with a signed copy, and a missing enforcement message makes it replace the
// video with an error, which playlists then skip after 5 seconds.
const PLAYER_PRUNE_RULES = compilePruneRules([
  {
    anyRequiredPaths: ['adPlacements', 'playerAds', 'adSlots'],
    paths: ['adPlacements', 'playerAds', 'adSlots'],
  },
  {
    anyRequiredPaths: ['playerResponse', '[].playerResponse'],
    paths: [
      'playerResponse.adPlacements',
      'playerResponse.playerAds',
      'playerResponse.adSlots',
      '[].playerResponse.adPlacements',
      '[].playerResponse.playerAds',
      '[].playerResponse.adSlots',
    ],
  },
  {
    anyRequiredPaths: ['endpoint.watchEndpoint.unserializedPrefetchData.playerResponse'],
    paths: [
      'endpoint.watchEndpoint.unserializedPrefetchData.playerResponse.adPlacements',
      'endpoint.watchEndpoint.unserializedPrefetchData.playerResponse.playerAds',
      'endpoint.watchEndpoint.unserializedPrefetchData.playerResponse.adSlots',
    ],
  },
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

const FEED_STRIP_KEYS = new Set(['companionSlots', 'playerCompanionAds', 'adSlots']);

const FEED_MARKER_KEYS = [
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
] as const;

// Fast text checks so responses without ads skip parsing and re-serialization entirely.
const PLAYER_MARKER_RE = /adPlacements|playerAds|adSlots|muteOnStart|answer\/3037019/;
const SHORTS_MARKER_RE = /adClientParams|adSlotRenderer/;

const ANTI_ADBLOCK_HELP_URL = 'https://support.google.com/youtube/answer/3037019';
const XSSI_PREFIX = /^\)\]\}'\r?\n/;
const MAX_DEPTH = 24;
const nativeJsonParse = JSON.parse;

export type PruneResult = ObjectPruneResult;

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
  quality?: 'Video' | 'Shorts';
}

export interface RewriteOutcome {
  text: string;
  prunedCount: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function pruneYouTubePlayerPayload(payload: unknown): PruneResult {
  return pruneCompiledRules(payload, PLAYER_PRUNE_RULES);
}

export function pruneYouTubeShortsPayload(payload: unknown): PruneResult {
  return pruneCompiledRules(payload, SHORTS_PRUNE_RULES);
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

function pruneFeedNode(node: object, depth: number): number {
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
        prunedCount += pruneFeedNode(item, depth + 1);
      }
    }
    if (write !== node.length) node.length = write;
    return prunedCount;
  }

  const rec = node as Record<string, unknown>;
  for (const key in rec) {
    const value = rec[key];
    if (!value || typeof value !== 'object') continue;
    if (FEED_STRIP_KEYS.has(key)) {
      prunedCount += Array.isArray(value) ? value.length : 1;
      delete rec[key];
    } else if (depth < MAX_DEPTH) {
      prunedCount += pruneFeedNode(value, depth + 1);
    }
  }
  return prunedCount;
}

// Removes sponsored ad slots, mastheads, and companion ad panels from browse/search/next/ytInitialData.
// Feeds hold tens of thousands of objects, so this walks them once without allocating.
export function pruneYouTubeFeedPayload(payload: unknown): PruneResult {
  const prunedCount = payload && typeof payload === 'object' ? pruneFeedNode(payload, 0) : 0;
  return { changed: prunedCount > 0, prunedCount };
}

function hasFeedMarker(value: unknown): boolean {
  if (Array.isArray(value)) return value.some((item) => hasFeedMarker(item));
  const rec = asRecord(value);
  return rec ? FEED_MARKER_KEYS.some((key) => key in rec) : false;
}

// Prunes feed ads from JSON text the page parses itself, which is how YouTube reads its feeds.
// Player ad keys must survive here: YouTube parses bait player responses and treats any
// missing key as proof of an ad blocker. Real ones are cleaned when they are fetched.
export function pruneYouTubeParsedText(payload: unknown, options: RewriteOptions): PruneResult {
  if (!options.banners || !hasFeedMarker(payload)) return { changed: false, prunedCount: 0 };
  return pruneYouTubeFeedPayload(payload);
}

// Unified dynamic pruner for network payloads so even renamed or cached YouTube API responses
// are cleaned without hardcoding every URL path.
export function pruneYouTubeDynamicObject(
  payload: unknown,
  options: RewriteOptions,
  url?: string,
  base?: string,
): DynamicPruneOutcome {
  if (!payload || typeof payload !== 'object' || (!options.video && !options.banners)) {
    return { prunedCount: 0 };
  }

  let videoPruned = 0;
  let shortsPruned = 0;
  let feedPruned = 0;

  if (options.video && !options.allowsAds?.(payload)) {
    keepRefusedVideos(payload);
    removeForcedMute(payload, options.adFreeVideos);
    videoPruned = pruneYouTubePlayerPayload(payload).prunedCount;
    shortsPruned = pruneYouTubeShortsPayload(payload).prunedCount;
  }

  if (options.banners && ((url && isYouTubeFeedApiUrl(url, base)) || hasFeedMarker(payload))) {
    feedPruned = pruneYouTubeFeedPayload(payload).prunedCount;
  }

  const total = videoPruned + shortsPruned + feedPruned;
  if (total === 0) return { prunedCount: 0 };

  if (videoPruned > 0 || shortsPruned > 0) {
    return {
      prunedCount: total,
      source: 'video',
      quality: shortsPruned > 0 && videoPruned === 0 ? 'Shorts' : 'Video',
    };
  }

  return { prunedCount: total, source: 'banners' };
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

  const prefixMatch = XSSI_PREFIX.exec(rawText);
  const prefix = prefixMatch ? prefixMatch[0] : '';
  const bodyText = prefix ? rawText.slice(prefix.length) : rawText;

  let parsed: unknown;
  try {
    parsed = nativeJsonParse(bodyText);
  } catch {
    return undefined;
  }

  let prunedCount = 0;
  const allowed = wantPlayer && Boolean(options.allowsAds?.(parsed));
  const keptRefused = wantPlayer && !allowed && keepRefusedVideos(parsed);
  const unmuted = wantPlayer && removeForcedMute(parsed, options.adFreeVideos);
  if (wantPlayer && !allowed) prunedCount += pruneYouTubePlayerPayload(parsed).prunedCount;
  if (wantShorts) prunedCount += pruneYouTubeShortsPayload(parsed).prunedCount;
  if (prunedCount === 0 && !keptRefused && !unmuted) return undefined;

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

function playerResponses(payload: unknown): Record<string, unknown>[] {
  return (Array.isArray(payload) ? payload : [payload]).flatMap((entry) => {
    const record = asRecord(entry);
    const nested = asRecord(record?.playerResponse);
    return [record, nested].filter((response) => response !== undefined);
  });
}

// YouTube tells the player to start muted when a video is requested without ads.
function removeForcedMute(payload: unknown, adFreeVideos?: ReadonlySet<string>): boolean {
  let changed = false;
  for (const response of playerResponses(payload)) {
    const videoId = asRecord(response.videoDetails)?.videoId;
    const audio = asRecord(asRecord(response.playerConfig)?.audioConfig);
    if (typeof videoId !== 'string' || !adFreeVideos?.has(videoId) || !audio?.muteOnStart) continue;
    delete audio.muteOnStart;
    changed = true;
  }
  return changed;
}

// A playlist skips a video YouTube refused after 5 seconds, even when the player recovers it
// first. This is YouTube's own switch for staying on the video.
export function keepRefusedVideos(payload: unknown): boolean {
  let changed = false;
  for (const response of playerResponses(payload)) {
    const status = asRecord(response.playabilityStatus);
    if (!status || !isAntiAdblockPlayabilityError(response)) continue;
    const skip = asRecord(status.skip);
    status.skip = {
      ...skip,
      playabilityErrorSkipConfig: {
        ...asRecord(skip?.playabilityErrorSkipConfig),
        skipOnPlayabilityError: false,
      },
    };
    changed = true;
  }
  return changed;
}
