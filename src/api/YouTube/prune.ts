import { isYouTubeFeedApiUrl, isYouTubePlayerApiUrl, isYouTubeShortsApiUrl } from './endpoints.ts';
import { type ObjectPruneResult, type PruneRule, pruneObjectPaths } from './objectPrune.ts';

// Declarative YouTube prune rules modeled after uBlock Origin Lite's json-prune/object-prune filters.
// Intentionally preserves adBreakHeartbeatParams (uAssets leaves it intact to avoid player integrity checks).
const PLAYER_PRUNE_RULES: readonly PruneRule[] = [
  {
    anyRequiredPaths: [
      'adPlacements',
      'playerAds',
      'adSlots',
      'auxiliaryUi.messageRenderers.bkaEnforcementMessageViewModel',
    ],
    paths: [
      'adPlacements',
      'playerAds',
      'adSlots',
      'auxiliaryUi.messageRenderers.bkaEnforcementMessageViewModel',
    ],
  },
  {
    anyRequiredPaths: ['playerResponse', '[].playerResponse'],
    paths: [
      'playerResponse.adPlacements',
      'playerResponse.playerAds',
      'playerResponse.adSlots',
      'playerResponse.auxiliaryUi.messageRenderers.bkaEnforcementMessageViewModel',
      '[].playerResponse.adPlacements',
      '[].playerResponse.playerAds',
      '[].playerResponse.adSlots',
      '[].playerResponse.auxiliaryUi.messageRenderers.bkaEnforcementMessageViewModel',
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
];

const SHORTS_PRUNE_RULES: readonly PruneRule[] = [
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
];

const FEED_TOP_PRUNE_RULES: readonly PruneRule[] = [
  {
    anyRequiredPaths: ['engagementPanels', '[].response.engagementPanels'],
    paths: [
      'engagementPanels.[-].engagementPanelSectionListRenderer.targetId',
      '[].response.engagementPanels.[-].engagementPanelSectionListRenderer.targetId',
    ],
    matchValue: (value) => value === 'engagement-panel-ads',
  },
  {
    anyRequiredPaths: ['companionSlots', 'playerCompanionAds', 'adSlots'],
    paths: ['companionSlots', 'playerCompanionAds', 'adSlots'],
  },
];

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

const FEED_STRIP_KEYS = ['companionSlots', 'playerCompanionAds', 'adSlots'] as const;

const FEED_MARKER_KEYS = [
  'contents',
  'engagementPanels',
  'onResponseReceivedActions',
  'onResponseReceivedEndpoints',
  'companionSlots',
  'playerCompanionAds',
  'response',
] as const;

const MAX_DEPTH = 24;
const nativeJsonParse = JSON.parse;

export type PruneResult = ObjectPruneResult;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function pruneYouTubePlayerPayload(payload: unknown): PruneResult {
  return pruneObjectPaths(payload, PLAYER_PRUNE_RULES);
}

export function pruneYouTubeShortsPayload(payload: unknown): PruneResult {
  return pruneObjectPaths(payload, SHORTS_PRUNE_RULES);
}

function isFeedAdObject(value: unknown): boolean {
  const rec = asRecord(value);
  if (!rec) return false;

  for (const key of Object.keys(rec)) {
    if (FEED_AD_KEYS.has(key)) return true;
  }

  const richItem = asRecord(rec.richItemRenderer);
  const richContent = asRecord(richItem?.content);
  if (richContent) {
    for (const key of Object.keys(richContent)) {
      if (FEED_AD_KEYS.has(key)) return true;
    }
  }

  const panel = asRecord(rec.engagementPanelSectionListRenderer);
  if (panel?.targetId === 'engagement-panel-ads') return true;

  return false;
}

// Removes sponsored ad slots, mastheads, and companion ad panels from browse/search/next/ytInitialData.
export function pruneYouTubeFeedPayload(payload: unknown): PruneResult {
  let prunedCount = pruneObjectPaths(payload, FEED_TOP_PRUNE_RULES).prunedCount;
  const seen = new WeakSet<object>();

  const walk = (node: unknown, depth: number): void => {
    if (depth > MAX_DEPTH || !node || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      let write = 0;
      for (let read = 0; read < node.length; read++) {
        const item = node[read];
        if (isFeedAdObject(item)) {
          prunedCount += 1;
          continue;
        }
        node[write++] = item;
        walk(item, depth + 1);
      }
      if (write !== node.length) node.length = write;
      return;
    }

    const rec = node as Record<string, unknown>;
    for (const key of FEED_STRIP_KEYS) {
      if (key in rec && rec[key] !== undefined) {
        const value = rec[key];
        const count = Array.isArray(value) ? value.length : value ? 1 : 0;
        delete rec[key];
        if (count > 0) prunedCount += count;
      }
    }

    for (const value of Object.values(rec)) {
      if (value && typeof value === 'object') walk(value, depth + 1);
    }
  };

  walk(payload, 0);
  return { changed: prunedCount > 0, prunedCount };
}

export interface RewriteOptions {
  video: boolean;
  banners: boolean;
}

export interface DynamicPruneOutcome {
  prunedCount: number;
  source?: 'video' | 'banners';
  quality?: 'Video' | 'Shorts';
}

function hasFeedMarker(value: unknown): boolean {
  if (Array.isArray(value)) return value.some((item) => hasFeedMarker(item));
  const rec = asRecord(value);
  if (!rec) return false;
  return FEED_MARKER_KEYS.some((key) => key in rec);
}

// Unified dynamic pruner used by JSON.parse and Response.prototype.json hooks so even
// renamed or cached YouTube API payloads are cleaned without hardcoding every URL path.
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

  if (options.video) {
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

export interface RewriteOutcome {
  text: string;
  prunedCount: number;
  source: 'video' | 'banners';
}

const XSSI_PREFIX = /^\)\]\}'\r?\n/;

export function rewriteYouTubeJsonText(
  rawText: string,
  url: string,
  options: RewriteOptions,
  base?: string,
): RewriteOutcome | undefined {
  const wantPlayer = options.video && isYouTubePlayerApiUrl(url, base);
  const wantShorts = options.video && isYouTubeShortsApiUrl(url, base);
  const wantFeed = options.banners && isYouTubeFeedApiUrl(url, base);
  if (!wantPlayer && !wantShorts && !wantFeed) return undefined;

  const prefixMatch = XSSI_PREFIX.exec(rawText);
  const prefix = prefixMatch ? prefixMatch[0] : '';
  const bodyText = prefix ? rawText.slice(prefix.length) : rawText;

  let parsed: unknown;
  try {
    parsed = nativeJsonParse(bodyText);
  } catch {
    return undefined;
  }

  let videoPruned = 0;
  let feedPruned = 0;

  if (wantPlayer) {
    videoPruned += pruneYouTubePlayerPayload(parsed).prunedCount;
  }
  if (wantShorts) {
    videoPruned += pruneYouTubeShortsPayload(parsed).prunedCount;
  }
  if (wantFeed) {
    feedPruned += pruneYouTubeFeedPayload(parsed).prunedCount;
  }

  const total = videoPruned + feedPruned;
  if (total === 0) return undefined;

  return {
    text: prefix + JSON.stringify(parsed),
    prunedCount: total,
    source: videoPruned > 0 ? 'video' : 'banners',
  };
}

const ANTI_ADBLOCK_HELP_URL = 'https://support.google.com/youtube/answer/3037019';

// Matches YouTube's UNPLAYABLE anti-adblock error payload (while excluding real captchas).
export function isAntiAdblockPlayabilityError(playerResponse: unknown): boolean {
  const root = asRecord(playerResponse);
  const status = asRecord(root?.playabilityStatus);
  if (status?.status !== 'UNPLAYABLE') return false;

  const errorScreen = asRecord(status.errorScreen);
  if (!errorScreen) return false;

  const errorMsg = asRecord(errorScreen.playerErrorMessageRenderer);
  if (errorMsg?.playerCaptchaViewModel) return false;

  const interstitial = asRecord(errorScreen.playerInterstitialRenderer);
  const interstitialContent = asRecord(interstitial?.content);
  const interstitialVm = asRecord(interstitialContent?.interstitialViewModel);
  const interstitialDesc = asRecord(interstitialVm?.description);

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
