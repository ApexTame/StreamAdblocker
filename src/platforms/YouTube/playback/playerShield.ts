import { isAntiAdblockPlayabilityError } from '../../../api/YouTube/prune.ts';
import { asRecord } from '../../../shared/record.ts';
import { MAX_AD_DURATION_SEC } from '../../../shared/types.ts';
import type { YouTubeHookContext, YouTubeRecoveryMode } from './types.ts';

const SKIP_BUTTON_SELECTOR = [
  '.ytp-skip-ad-button',
  '.ytp-ad-skip-button',
  '.ytp-ad-skip-button-modern',
  '.videoAdUiSkipButton',
].join(', ');

const OVERLAY_CLOSE_SELECTOR = '.ytp-ad-overlay-close-button';
const ANTI_ADBLOCK_HELP_SELECTOR = 'a[href*="support.google.com/youtube/answer/3037019"]';
const CAPTCHA_SELECTOR = 'yt-player-captcha-view-model, [class*="captcha"]';
const FLEXY_SELECTOR = 'ytd-watch-flexy';
const ENFORCEMENT_SELECTOR = 'ytd-enforcement-message-view-model';
const MAX_ADDED_ELEMENTS = 32;
const LOCAL_SEARCH_BUDGET = 2_048;
const PLAYER_VISIBLE_SELECTORS = [
  '#player-container-outer',
  '#cinematics-container',
  '#ytd-player > #container',
] as const;

const RECOVERY_MODES: readonly YouTubeRecoveryMode[] = ['noAds', 'plain'];
const COALESCE_DELAY_MS = 180;
const SSAP_CHECK_INTERVAL_MS = 600;
const ENFORCEMENT_SEARCH_INTERVAL_MS = 1_000;
const RELOAD_COOLDOWN_MS = 1_500;
const STALL_TRIGGER_MS = 3_000;
// The inline response cannot be requested without ads, so its server hold is expected.
const INITIAL_AD_STALL_TRIGGER_MS = 0;

interface YouTubePlayerElement extends HTMLElement {
  getStatsForNerds?: () =>
    { debug_info?: unknown; buffer_health_seconds?: unknown; resolution?: unknown } | undefined;
  getProgressState?: () => { current?: unknown; duration?: unknown } | undefined;
  getPlayerStateObject?: () => { isBuffering?: unknown } | undefined;
  getPlayerResponse?: () => unknown;
  seekTo?: (seconds: number, allowSeekAhead?: boolean) => void;
  loadVideoById?: (videoId: string, startSeconds?: number) => void;
}

interface ShieldState {
  player: YouTubePlayerElement | null;
  video: HTMLVideoElement | null;
  flexy: Element | null;
  errorScreen: HTMLElement | null;
  flexySearchDue: boolean;
  remainingSearchElements: number;
  enforcementMissing: boolean;
  enforcementSearchDue: boolean;
  lastEnforcementSearchAt: number;
  activeAd: 'class' | 'ssap' | undefined;
  reportedAdKey: string | undefined;
  hiddenErrors: Map<HTMLElement, string>;
  handledEnforcement: boolean;
  recoveryVideoId: string;
  recoveryAttempt: number;
  stallStartedAt: number;
  lastReloadAt: number;
  reloadWaitUntil: number;
  lastSsapCheckAt: number;
  microtaskPending: boolean;
  coalesceTimer: number | undefined;
  coalesceDue: number;
}

function createShieldState(): ShieldState {
  return {
    player: null,
    video: null,
    flexy: null,
    errorScreen: null,
    flexySearchDue: true,
    remainingSearchElements: LOCAL_SEARCH_BUDGET,
    enforcementMissing: false,
    enforcementSearchDue: true,
    lastEnforcementSearchAt: Number.NEGATIVE_INFINITY,
    activeAd: undefined,
    reportedAdKey: undefined,
    hiddenErrors: new Map(),
    handledEnforcement: false,
    recoveryVideoId: '',
    recoveryAttempt: 0,
    stallStartedAt: 0,
    lastReloadAt: Number.NEGATIVE_INFINITY,
    reloadWaitUntil: 0,
    lastSsapCheckAt: Number.NEGATIVE_INFINITY,
    microtaskPending: false,
    coalesceTimer: undefined,
    coalesceDue: 0,
  };
}

function hasAdClass(player: Element | null): boolean {
  return Boolean(
    player?.classList.contains('ad-showing') || player?.classList.contains('ad-interrupting'),
  );
}

// Watches attributes on these three elements only. YouTube toggles classes across the whole
// page on every hover and seek, so a subtree-wide attribute filter is far too noisy.
function trackPlayerElements(state: ShieldState, observer: MutationObserver): void {
  const player = document.getElementById('movie_player') as YouTubePlayerElement | null;
  if (player !== state.player) {
    state.player = player;
    state.activeAd = undefined;
    state.reportedAdKey = undefined;
    state.lastSsapCheckAt = Number.NEGATIVE_INFINITY;
    if (player) observer.observe(player, { attributeFilter: ['class'] });
  }
  const errorScreen = document.getElementById('error-screen');
  if (errorScreen !== state.errorScreen) {
    state.errorScreen = errorScreen;
    if (errorScreen) observer.observe(errorScreen, { attributeFilter: ['class', 'hidden'] });
  }
  if (state.flexy ? !state.flexy.isConnected : state.flexySearchDue) {
    state.flexy = document.querySelector(FLEXY_SELECTOR);
    if (state.flexy) observer.observe(state.flexy, { attributeFilter: ['player-unavailable'] });
  }
  state.flexySearchDue = false;
}

function readPlayerResponse(player: YouTubePlayerElement): unknown {
  try {
    return player.getPlayerResponse?.();
  } catch {
    return undefined;
  }
}

function readProgressDuration(player: YouTubePlayerElement): number | undefined {
  try {
    const progress = player.getProgressState?.();
    return typeof progress?.duration === 'number' &&
      Number.isFinite(progress.duration) &&
      progress.duration > 0
      ? progress.duration
      : undefined;
  } catch {
    return undefined;
  }
}

function readPlayerVideoId(playerResponse: unknown): string | undefined {
  const id = asRecord(asRecord(playerResponse)?.videoDetails)?.videoId;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

function readContentSeconds(playerResponse: unknown): number | undefined {
  const details = asRecord(asRecord(playerResponse)?.videoDetails);
  const seconds = Number(details?.lengthSeconds);
  return seconds > 0 ? seconds : undefined;
}

// Finds where the ad ends. A stitched (SSAP) ad shares one <video> with the content, so its
// duration covers both and seeking there would end the whole video and advance the playlist.
function readAdEnd(
  player: YouTubePlayerElement,
  video: HTMLVideoElement,
  ssapAd: boolean,
  content: number | undefined,
): number | undefined {
  const adEnd =
    !ssapAd && Number.isFinite(video.duration) && video.duration > 0
      ? video.duration
      : readProgressDuration(player);
  if (adEnd === undefined || content === undefined) return adEnd;
  const isContentEnd = ssapAd ? adEnd >= content - 1 : Math.abs(adEnd - content) <= 1;
  return isContentEnd ? undefined : adEnd;
}

function readStartSeconds(playerResponse: unknown): number {
  const config = asRecord(asRecord(playerResponse)?.playerConfig);
  const start = asRecord(config?.playbackStartConfig)?.startSeconds;
  if (typeof start === 'number' && Number.isFinite(start) && start >= 0) return start;
  const param = new URLSearchParams(location.search).get('t');
  const parts = param?.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s?)?$/i);
  if (!parts) return 0;
  const parsed = Number(parts[1] ?? 0) * 3600 + Number(parts[2] ?? 0) * 60 + Number(parts[3] ?? 0);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function hasCaptcha(response: unknown): boolean {
  const status = asRecord(asRecord(response)?.playabilityStatus);
  const screen = asRecord(status?.errorScreen);
  return Boolean(asRecord(screen?.playerErrorMessageRenderer)?.playerCaptchaViewModel);
}

function isAntiAdblockErrorOverlay(errorEl: Element): boolean {
  if (errorEl.querySelector(ANTI_ADBLOCK_HELP_SELECTOR)) return true;
  return (errorEl.textContent ?? '').includes('Something went wrong. Please try again later.');
}

// YouTube keeps an empty [hidden] #error-screen in the page during normal playback. Checking
// that first avoids getComputedStyle, which forces a full style recalculation.
function isElementVisible(el: HTMLElement | null): boolean {
  return (
    el !== null &&
    !el.hidden &&
    el.style.display !== 'none' &&
    getComputedStyle(el).display !== 'none'
  );
}

function checkSsapAd(
  player: YouTubePlayerElement,
  video: HTMLVideoElement | null,
  state: ShieldState,
): boolean | undefined {
  if (!video || video.ended) return false;
  if (video.paused) return undefined;
  const now = performance.now();
  if (now - state.lastSsapCheckAt < SSAP_CHECK_INTERVAL_MS) return undefined;
  state.lastSsapCheckAt = now;
  try {
    const debugInfo = player.getStatsForNerds?.()?.debug_info;
    return typeof debugInfo === 'string' && debugInfo.startsWith('SSAP, AD');
  } catch {
    return false;
  }
}

function invalidatePageTags(state: ShieldState): void {
  state.flexySearchDue = true;
  state.enforcementMissing = false;
}

function mayAddPageTag(node: Element, state: ShieldState): boolean {
  if (node.localName === FLEXY_SELECTOR) return true;
  if (!node.firstElementChild) return false;
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
  for (let i = 0; i < MAX_ADDED_ELEMENTS; i++) {
    const child = walker.nextNode() as Element | null;
    if (!child) return false;
    if (child.localName === FLEXY_SELECTOR || child.localName === ENFORCEMENT_SELECTOR) return true;
  }

  // Probe one index before reading length. Huge inserts and repeated moves share
  // a single budget until the next coalesced check can search the document.
  const descendants = node.getElementsByTagName('*');
  if (descendants.item(state.remainingSearchElements)) return true;
  state.remainingSearchElements -= descendants.length;
  return Boolean(node.querySelector(FLEXY_SELECTOR) || node.querySelector(ENFORCEMENT_SELECTOR));
}

function inspectMutations(records: readonly MutationRecord[], state: ShieldState): boolean {
  let urgent = false;
  let previousAddition: Node | undefined;
  for (const record of records) {
    if (record.type === 'attributes') {
      if (record.target !== state.player || hasAdClass(state.player) || state.activeAd === 'class')
        urgent = true;
      continue;
    }
    state.enforcementSearchDue = true;
    const { addedNodes } = record;
    for (let i = 0; i < addedNodes.length; i++) {
      const node = addedNodes[i] as Element;
      if (node === previousAddition) continue;
      previousAddition = node;
      const { localName } = node;
      if (localName === ENFORCEMENT_SELECTOR || localName === 'tp-yt-paper-dialog') {
        invalidatePageTags(state);
        state.lastEnforcementSearchAt = Number.NEGATIVE_INFINITY;
        return true;
      }
      if ((!state.flexySearchDue || state.enforcementMissing) && mayAddPageTag(node, state)) {
        invalidatePageTags(state);
      }
      if (
        localName === 'yt-playability-error-supported-renderers' ||
        localName === 'yt-player-captcha-view-model' ||
        (localName === 'div' && node.className.includes('ytp-error'))
      ) {
        urgent = true;
      }
    }
  }
  return urgent;
}

// Searching all of a long YouTube page is slow, so unrelated DOM changes share one search per
// second. Dialogs and enforcement elements themselves always trigger one at once.
function dismissEnforcement(state: ShieldState): void {
  const now = performance.now();
  if (now - state.lastEnforcementSearchAt < ENFORCEMENT_SEARCH_INTERVAL_MS) return;
  state.lastEnforcementSearchAt = now;
  state.enforcementSearchDue = false;
  if (state.enforcementMissing) return;
  const enforcement = document.querySelector(ENFORCEMENT_SELECTOR);
  if (!enforcement) {
    state.enforcementMissing = true;
    state.handledEnforcement = false;
    return;
  }
  const dialog = enforcement.closest('tp-yt-paper-dialog, ytd-popup-container');
  if (dialog instanceof HTMLElement) {
    dialog.style.display = 'none';
    dialog.remove();
  } else {
    enforcement.remove();
  }
  for (const backdrop of document.querySelectorAll('tp-yt-iron-overlay-backdrop')) {
    backdrop.remove();
  }
  if (!state.handledEnforcement) {
    state.handledEnforcement = true;
    const { video } = state;
    if (video?.paused) void video.play().catch(() => undefined);
  }
}

function hideError(state: ShieldState, error: HTMLElement): void {
  state.hiddenErrors.set(error, error.style.display);
  error.style.display = 'none';
}

function restoreErrors(
  state: ShieldState,
  keepScreen?: HTMLElement | null,
  keepInner?: HTMLElement | null,
): void {
  for (const [error, display] of state.hiddenErrors) {
    if (error === keepScreen || error === keepInner) continue;
    if (error.style.display === 'none') error.style.display = display;
    state.hiddenErrors.delete(error);
  }
}

// Unmasks the playing video if YouTube's abnormality handler flips ytd-watch-flexy to
// player-unavailable / #error-screen while the <video> stream is still alive underneath.
function unmaskHiddenPlayer(
  inPlayerError: HTMLElement | null,
  video: HTMLVideoElement | null,
  state: ShieldState,
  ctx: YouTubeHookContext,
): void {
  const { flexy, errorScreen } = state;
  const hadUnavailableAttr = Boolean(flexy?.hasAttribute('player-unavailable'));
  if (!errorScreen && !inPlayerError && !hadUnavailableAttr) return restoreErrors(state);

  const videoAlive = Boolean(video && !video.paused && !video.ended && video.readyState >= 2);
  const hideErrorScreen =
    errorScreen !== null && (videoAlive || isAntiAdblockErrorOverlay(errorScreen));
  const hideInPlayerError =
    inPlayerError !== null && (videoAlive || isAntiAdblockErrorOverlay(inPlayerError));

  restoreErrors(
    state,
    hideErrorScreen ? errorScreen : null,
    hideInPlayerError ? inPlayerError : null,
  );

  const errorScreenVisible = hideErrorScreen && isElementVisible(errorScreen);
  const inPlayerErrorVisible = hideInPlayerError && isElementVisible(inPlayerError);

  if (hadUnavailableAttr && (videoAlive || hideErrorScreen || hideInPlayerError)) {
    flexy?.removeAttribute('player-unavailable');
  }

  if (!errorScreenVisible && !inPlayerErrorVisible && !(hadUnavailableAttr && videoAlive)) return;

  if (errorScreenVisible) hideError(state, errorScreen);
  if (inPlayerErrorVisible) hideError(state, inPlayerError);
  for (const selector of PLAYER_VISIBLE_SELECTORS) {
    const el = document.querySelector<HTMLElement>(selector);
    if (el) el.style.visibility = 'visible';
  }
  if (video?.paused && video.readyState >= 2) {
    void video.play().catch(() => undefined);
  }
  ctx.onBlocked({ source: 'video' });
}

export function isYouTubePremiumUser(): boolean {
  const masthead = document.getElementById('masthead');
  return masthead?.getAttribute('logo-type') === 'YOUTUBE_PREMIUM_LOGO';
}

function isPlayerBuffering(player: YouTubePlayerElement): boolean {
  try {
    return player.getPlayerStateObject?.()?.isBuffering === true;
  } catch {
    return false;
  }
}

function hasEmptyBuffer(player: YouTubePlayerElement): boolean {
  try {
    const stats = player.getStatsForNerds?.();
    return stats?.buffer_health_seconds === '0.00 s' && stats?.resolution === '0x0';
  } catch {
    return false;
  }
}

// Returns true while recovery still needs another look without waiting for a page change.
function recoverUnplayableResponse(
  player: YouTubePlayerElement,
  response: unknown,
  videoId: string | undefined,
  video: HTMLVideoElement | null,
  state: ShieldState,
  ctx: YouTubeHookContext,
): boolean {
  if (!videoId || isYouTubePremiumUser()) return false;

  if (videoId !== state.recoveryVideoId) {
    state.recoveryVideoId = videoId;
    state.recoveryAttempt = 0;
    state.reloadWaitUntil = 0;
    state.stallStartedAt = 0;
    ctx.setRecoveryMode(undefined);
  }

  if (video && !video.paused && video.currentTime > 0.5) {
    state.stallStartedAt = 0;
    ctx.setRecoveryMode(undefined);
    return false;
  }

  const now = performance.now();
  const isUnplayable = isAntiAdblockPlayabilityError(response);
  const buffering = !isUnplayable && isPlayerBuffering(player);
  const stalled = buffering && hasEmptyBuffer(player);
  if (stalled) {
    if (state.stallStartedAt === 0) state.stallStartedAt = now;
  } else {
    state.stallStartedAt = 0;
  }
  const stallTrigger =
    state.recoveryAttempt === 0 && videoId === ctx.getInitialAdVideoId()
      ? INITIAL_AD_STALL_TRIGGER_MS
      : STALL_TRIGGER_MS;
  const stallExpired = stalled && now - state.stallStartedAt >= stallTrigger;

  const attemptsLeft = state.recoveryAttempt < RECOVERY_MODES.length;
  if (!isUnplayable && !stallExpired) return buffering && attemptsLeft;

  // Keep the mode while a reload is pending, because its request goes out a moment later.
  if (now - state.lastReloadAt < RELOAD_COOLDOWN_MS) return true;
  if (!attemptsLeft) {
    ctx.setRecoveryMode(undefined);
    return false;
  }

  if (typeof player.loadVideoById !== 'function') {
    // The player API can attach after the error screen. Bound polling while it initializes.
    if (!state.reloadWaitUntil) state.reloadWaitUntil = now + RELOAD_COOLDOWN_MS;
    ctx.setRecoveryMode(undefined);
    return now < state.reloadWaitUntil;
  }

  state.reloadWaitUntil = 0;
  const nextMode = RECOVERY_MODES[state.recoveryAttempt++];
  state.lastReloadAt = now;
  state.stallStartedAt = 0;
  ctx.setRecoveryMode(nextMode);
  try {
    player.loadVideoById(videoId, readStartSeconds(response));
    ctx.onBlocked({ source: 'video' });
  } catch {
    // Ignore player reload errors if the player element is transitioning.
  }
  return true;
}

function adInstanceKey(
  video: HTMLVideoElement | null,
  ssapAd: boolean,
  adEnd: number | undefined,
): string | undefined {
  if (adEnd === undefined) return undefined;
  const src = video?.currentSrc || video?.src || '';
  return `${ssapAd ? 'ssap' : 'class'}:${src}:${Math.round(adEnd * 10)}`;
}

function skipActiveAd(
  player: YouTubePlayerElement,
  video: HTMLVideoElement | null,
  ssapAd: boolean,
  response: unknown,
): { adKey: string | undefined; savedSec: number | undefined } {
  let adEnd: number | undefined;
  let savedSec: number | undefined;
  if (video) {
    adEnd = readAdEnd(player, video, ssapAd, readContentSeconds(response));
    if (adEnd !== undefined && ssapAd) {
      try {
        const current = player.getProgressState?.()?.current;
        if (
          typeof current === 'number' &&
          Number.isFinite(current) &&
          adEnd - current > 1 &&
          typeof player.seekTo === 'function'
        ) {
          player.seekTo(adEnd, true);
          savedSec = adEnd - current;
        }
      } catch {
        // Ignore player seek errors if the internal API is mid-transition.
      }
    } else if (adEnd !== undefined && video.currentTime < adEnd - 0.1) {
      const skipped = adEnd - Math.max(0, video.currentTime);
      video.currentTime = adEnd;
      savedSec = skipped;
    }
  }

  player.querySelector<HTMLElement>(SKIP_BUTTON_SELECTOR)?.click();
  return {
    adKey: adInstanceKey(video, ssapAd, adEnd),
    savedSec:
      savedSec !== undefined &&
      Number.isFinite(savedSec) &&
      savedSec > 0 &&
      savedSec <= MAX_AD_DURATION_SEC
        ? savedSec
        : undefined,
  };
}

// Returns true when an ad or recovery is in progress and needs a follow-up check.
function inspectPlayer(state: ShieldState, ctx: YouTubeHookContext): boolean {
  const config = ctx.getConfig();
  const { player, errorScreen } = state;
  const video = player?.querySelector<HTMLVideoElement>('video.html5-main-video, video') ?? null;
  if (video !== state.video) state.lastSsapCheckAt = Number.NEGATIVE_INFINITY;
  state.video = video;
  const checkEnforcement = (config.video || config.banners) && state.enforcementSearchDue;
  if (!config.video || !player) {
    restoreErrors(state);
    state.activeAd = undefined;
    state.reportedAdKey = undefined;
    if (!checkEnforcement) return false;
  }
  const response = player && readPlayerResponse(player);
  const inPlayerError = player?.querySelector<HTMLElement>('.ytp-error') ?? null;
  if (
    hasCaptcha(response) ||
    errorScreen?.querySelector(CAPTCHA_SELECTOR) ||
    inPlayerError?.querySelector(CAPTCHA_SELECTOR)
  ) {
    restoreErrors(state);
    state.enforcementSearchDue = false;
    state.activeAd = undefined;
    state.reportedAdKey = undefined;
    ctx.setRecoveryMode(undefined);
    return false;
  }
  const videoId = readPlayerVideoId(response);
  const allowed = ctx.allowsAds(response);
  const pendingCreator = !videoId && ctx.hasAllowedCreators();
  if (checkEnforcement) {
    if (allowed || pendingCreator) state.enforcementSearchDue = false;
    else dismissEnforcement(state);
  }
  if (!player || !config.video) return false;
  if (pendingCreator) return hasAdClass(player);
  if (allowed) {
    restoreErrors(state);
    state.activeAd = undefined;
    state.reportedAdKey = undefined;
    ctx.setRecoveryMode(undefined);
    // The creator is only known once the video has loaded, so load it again with its ads.
    if (videoId && typeof player.loadVideoById === 'function' && ctx.adFreeVideos.delete(videoId)) {
      try {
        player.loadVideoById(videoId, readStartSeconds(response));
      } catch {
        // Ignore player reload errors if the player element is transitioning.
      }
    }
    return false;
  }
  unmaskHiddenPlayer(inPlayerError, video, state, ctx);
  const recovering = recoverUnplayableResponse(player, response, videoId, video, state, ctx);

  const adClass = hasAdClass(player);
  const ssapAd = !adClass && checkSsapAd(player, video, state);

  // A throttled sample is neither a clean transition nor permission to seek stale progress.
  if (ssapAd === undefined && state.activeAd === 'ssap') return recovering || !video?.paused;
  if (adClass || ssapAd) {
    const entering = !state.activeAd;
    state.activeAd = adClass ? 'class' : 'ssap';
    const { adKey, savedSec: skippedSec } = skipActiveAd(player, video, !adClass, response);
    const savedSec = adKey !== undefined && adKey !== state.reportedAdKey ? skippedSec : undefined;
    if (savedSec !== undefined && adKey !== undefined) state.reportedAdKey = adKey;
    if (entering || savedSec !== undefined) {
      ctx.onBlocked({
        source: 'video',
        ...(savedSec !== undefined ? { savedSec } : {}),
        ...(!entering ? { timeOnly: true } : {}),
      });
    }
    return true;
  }

  state.activeAd = undefined;
  state.reportedAdKey = undefined;
  if (config.banners) {
    player.querySelector<HTMLElement>(OVERLAY_CLOSE_SELECTOR)?.click();
  }
  return recovering;
}

// Once a video plays, or without a player, changes elsewhere on the page say nothing about it.
function isPlayerSettled({ player, video }: ShieldState): boolean {
  return !player || (video !== null && video.isConnected && video.currentTime > 0.5);
}

function isPageChange(records: readonly MutationRecord[], { player }: ShieldState): boolean {
  return records.every(({ type, target }) => type === 'childList' && !player?.contains(target));
}

export function startYouTubePlayerShield(ctx: YouTubeHookContext): {
  refresh: () => void;
  stop: () => void;
} {
  const state = createShieldState();
  let stopped = false;

  const clearScheduled = (): void => {
    if (state.coalesceTimer === undefined) return;
    clearTimeout(state.coalesceTimer);
    state.coalesceTimer = undefined;
  };

  // Runs once at the earliest time asked for.
  const schedule = (earliest = 0): void => {
    if (stopped || state.microtaskPending) return;
    const now = performance.now();
    const due = Math.max(now + COALESCE_DELAY_MS, earliest);
    if (state.coalesceTimer !== undefined) {
      if (state.coalesceDue <= due) return;
      clearScheduled();
    }
    state.coalesceDue = due;
    state.coalesceTimer = window.setTimeout(() => {
      state.coalesceTimer = undefined;
      run();
    }, due - now);
  };

  const scheduleEnforcementSearch = (): void => {
    if (!state.enforcementSearchDue || isIdle()) return;
    schedule(state.lastEnforcementSearchAt + ENFORCEMENT_SEARCH_INTERVAL_MS);
  };

  const run = (): void => {
    state.remainingSearchElements = LOCAL_SEARCH_BUDGET;
    trackPlayerElements(state, observer);
    if (inspectPlayer(state, ctx)) {
      schedule(state.activeAd === 'ssap' ? state.lastSsapCheckAt + SSAP_CHECK_INTERVAL_MS : 0);
    } else scheduleEnforcementSearch();
  };

  const isIdle = (): boolean => {
    const { video, banners } = ctx.getConfig();
    return !video && !banners;
  };

  const runSoon = (): void => {
    clearScheduled();
    if (state.microtaskPending) return;
    state.microtaskPending = true;
    queueMicrotask(() => {
      state.microtaskPending = false;
      if (!stopped) run();
    });
  };

  const observer = new MutationObserver((records) => {
    const newPlayer = document.getElementById('movie_player') !== state.player;
    // A new player is followed even while idle, because filters can come back at any time.
    if (isIdle()) {
      invalidatePageTags(state);
      state.enforcementSearchDue = true;
      if (newPlayer) runSoon();
      return;
    }
    if (inspectMutations(records, state) || newPlayer) runSoon();
    else if (isPlayerSettled(state) && isPageChange(records, state)) scheduleEnforcementSearch();
    else schedule();
  });

  // Fires several times a second, and a settled video only needs the check for stitched ads.
  const onTimeUpdate = (): void => {
    if (isIdle()) return;
    schedule(isPlayerSettled(state) ? state.lastSsapCheckAt + SSAP_CHECK_INTERVAL_MS : 0);
  };

  const onNavigate = (): void => {
    state.activeAd = undefined;
    state.reportedAdKey = undefined;
    state.lastSsapCheckAt = Number.NEGATIVE_INFINITY;
    state.flexy = null;
    invalidatePageTags(state);
    runSoon();
  };

  const attach = (): void => {
    observer.observe(document.documentElement ?? document, { subtree: true, childList: true });
    document.addEventListener('yt-navigate-finish', onNavigate);
    // Stitched (SSAP) ads start without any page change, so playback itself drives that check.
    document.addEventListener('timeupdate', onTimeUpdate, true);
    run();
  };

  if (document.documentElement) {
    attach();
  } else {
    document.addEventListener('DOMContentLoaded', attach, { once: true });
  }

  const stop = (): void => {
    stopped = true;
    observer.disconnect();
    document.removeEventListener('DOMContentLoaded', attach);
    document.removeEventListener('yt-navigate-finish', onNavigate);
    document.removeEventListener('timeupdate', onTimeUpdate, true);
    clearScheduled();
    restoreErrors(state);
    ctx.setRecoveryMode(undefined);
  };
  return { refresh: runSoon, stop };
}
