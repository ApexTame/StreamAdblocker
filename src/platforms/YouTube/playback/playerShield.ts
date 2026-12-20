import { isAntiAdblockPlayabilityError } from '../../../api/YouTube/prune.ts';
import type { YouTubeHookContext, YouTubeRecoveryMode } from './types.ts';

const SKIP_BUTTON_SELECTOR = [
  '.ytp-skip-ad-button',
  '.ytp-ad-skip-button',
  '.ytp-ad-skip-button-modern',
  '.videoAdUiSkipButton',
].join(', ');

const OVERLAY_CLOSE_SELECTOR = '.ytp-ad-overlay-close-button';
const ANTI_ADBLOCK_HELP_SELECTOR = 'a[href*="support.google.com/youtube/answer/3037019"]';
const ERROR_SCREEN_SELECTOR =
  'yt-playability-error-supported-renderers#error-screen, #error-screen';
const PLAYER_VISIBLE_SELECTORS = [
  '#player-container-outer',
  '#cinematics-container',
  '#ytd-player > #container',
] as const;

const RECOVERY_MODES: readonly YouTubeRecoveryMode[] = ['channel', 'oaeb', 'eafg'];
const COALESCE_DELAY_MS = 180;
const SSAP_CHECK_INTERVAL_MS = 600;
const RELOAD_COOLDOWN_MS = 1_500;
const STALL_TRIGGER_MS = 3_000;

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
  flexy: Element | null;
  savedMuted: boolean | undefined;
  handledEnforcement: boolean;
  recoveryVideoId: string;
  recoveryAttempt: number;
  stallStartedAt: number;
  lastReloadAt: number;
  lastSsapCheckAt: number;
  microtaskPending: boolean;
  coalesceTimer: number | undefined;
}

function createShieldState(): ShieldState {
  return {
    player: null,
    flexy: null,
    savedMuted: undefined,
    handledEnforcement: false,
    recoveryVideoId: '',
    recoveryAttempt: 0,
    stallStartedAt: 0,
    lastReloadAt: 0,
    lastSsapCheckAt: 0,
    microtaskPending: false,
    coalesceTimer: undefined,
  };
}

function getConnectedPlayer(state: ShieldState): YouTubePlayerElement | null {
  if (state.player?.isConnected) return state.player;
  state.player = document.getElementById('movie_player') as YouTubePlayerElement | null;
  return state.player;
}

function getConnectedFlexy(state: ShieldState): Element | null {
  if (state.flexy?.isConnected) return state.flexy;
  state.flexy = document.querySelector('ytd-watch-flexy');
  return state.flexy;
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
  if (!playerResponse || typeof playerResponse !== 'object') return undefined;
  const details = (playerResponse as { videoDetails?: { videoId?: unknown } }).videoDetails;
  return typeof details?.videoId === 'string' && details.videoId.length > 0
    ? details.videoId
    : undefined;
}

function readStartSeconds(playerResponse: unknown): number {
  if (playerResponse && typeof playerResponse === 'object') {
    const start = (
      playerResponse as { playerConfig?: { playbackStartConfig?: { startSeconds?: unknown } } }
    ).playerConfig?.playbackStartConfig?.startSeconds;
    if (typeof start === 'number' && Number.isFinite(start) && start >= 0) return start;
  }
  const param = new URLSearchParams(location.search).get('t');
  const parsed = param ? Number.parseInt(param, 10) : 0;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function isAntiAdblockErrorOverlay(errorEl: Element): boolean {
  if (errorEl.querySelector('yt-player-captcha-view-model, [class*="captcha"]')) return false;
  if (errorEl.querySelector(ANTI_ADBLOCK_HELP_SELECTOR)) return true;
  return (errorEl.textContent ?? '').includes('Something went wrong. Please try again later.');
}

function isElementVisible(el: HTMLElement | null): boolean {
  return el !== null && el.style.display !== 'none' && getComputedStyle(el).display !== 'none';
}

function checkSsapAd(
  player: YouTubePlayerElement,
  video: HTMLVideoElement | null,
  state: ShieldState,
): boolean {
  if (!video || video.ended) return false;
  const now = performance.now();
  if (now - state.lastSsapCheckAt < SSAP_CHECK_INTERVAL_MS) return false;
  state.lastSsapCheckAt = now;
  try {
    const debugInfo = player.getStatsForNerds?.()?.debug_info;
    return typeof debugInfo === 'string' && debugInfo.startsWith('SSAP, AD');
  } catch {
    return false;
  }
}

function isUrgentMutation(records: readonly MutationRecord[]): boolean {
  for (const record of records) {
    if (record.type === 'attributes') {
      const target = record.target;
      if (
        target instanceof HTMLElement &&
        (target.id === 'movie_player' ||
          target.id === 'error-screen' ||
          target.tagName === 'YTD-WATCH-FLEXY')
      ) {
        return true;
      }
      continue;
    }
    for (const node of record.addedNodes) {
      if (!(node instanceof HTMLElement)) continue;
      if (
        node.id === 'movie_player' ||
        node.id === 'error-screen' ||
        node.tagName === 'YTD-WATCH-FLEXY' ||
        node.tagName === 'YTD-ENFORCEMENT-MESSAGE-VIEW-MODEL' ||
        node.tagName === 'YT-PLAYABILITY-ERROR-SUPPORTED-RENDERERS' ||
        node.classList.contains('ytp-error')
      ) {
        return true;
      }
    }
  }
  return false;
}

function dismissEnforcement(state: ShieldState): void {
  const enforcement = document.querySelector('ytd-enforcement-message-view-model');
  if (!enforcement) {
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
    const video = getConnectedPlayer(state)?.querySelector<HTMLVideoElement>('video');
    if (video?.paused) void video.play().catch(() => undefined);
  }
}

// Unmasks the playing video if YouTube's abnormality handler flips ytd-watch-flexy to
// player-unavailable / #error-screen while the <video> stream is still alive underneath.
function unmaskHiddenPlayer(
  player: YouTubePlayerElement,
  video: HTMLVideoElement | null,
  state: ShieldState,
  ctx: YouTubeHookContext,
): void {
  const flexy = getConnectedFlexy(state);
  const errorScreen = document.querySelector<HTMLElement>(ERROR_SCREEN_SELECTOR);
  const inPlayerError = player.querySelector<HTMLElement>('.ytp-error');
  const hadUnavailableAttr = Boolean(flexy?.hasAttribute('player-unavailable'));
  if (!errorScreen && !inPlayerError && !hadUnavailableAttr) return;

  const videoAlive = Boolean(
    video && (video.currentTime > 0 || (!video.paused && video.readyState >= 2)),
  );
  const hideErrorScreen =
    errorScreen !== null && (videoAlive || isAntiAdblockErrorOverlay(errorScreen));
  const hideInPlayerError =
    inPlayerError !== null && (videoAlive || isAntiAdblockErrorOverlay(inPlayerError));

  // Restore previously hidden error containers if the user navigates to a genuine error.
  if (errorScreen && !hideErrorScreen && errorScreen.style.display === 'none') {
    errorScreen.style.display = '';
  }
  if (inPlayerError && !hideInPlayerError && inPlayerError.style.display === 'none') {
    inPlayerError.style.display = '';
  }

  const errorScreenVisible = hideErrorScreen && isElementVisible(errorScreen);
  const inPlayerErrorVisible = hideInPlayerError && isElementVisible(inPlayerError);

  if (hadUnavailableAttr && (videoAlive || hideErrorScreen || hideInPlayerError)) {
    flexy?.removeAttribute('player-unavailable');
  }

  if (!errorScreenVisible && !inPlayerErrorVisible && !(hadUnavailableAttr && videoAlive)) return;

  if (hideErrorScreen && errorScreen) errorScreen.style.display = 'none';
  if (hideInPlayerError && inPlayerError) inPlayerError.style.display = 'none';
  for (const selector of PLAYER_VISIBLE_SELECTORS) {
    const el = document.querySelector<HTMLElement>(selector);
    if (el) el.style.visibility = 'visible';
  }
  if (video?.paused && video.readyState >= 2) {
    void video.play().catch(() => undefined);
  }
  ctx.onBlocked({ source: 'video', quality: 'Recovered' });
}

function isYouTubePremiumUser(): boolean {
  const masthead = document.getElementById('masthead');
  return masthead?.getAttribute('logo-type') === 'YOUTUBE_PREMIUM_LOGO';
}

function isAntiAdblockStall(player: YouTubePlayerElement): boolean {
  try {
    if (player.getPlayerStateObject?.()?.isBuffering !== true) return false;
    const stats = player.getStatsForNerds?.();
    return stats?.buffer_health_seconds === '0.00 s' && stats?.resolution === '0x0';
  } catch {
    return false;
  }
}

function recoverUnplayableResponse(
  player: YouTubePlayerElement,
  video: HTMLVideoElement | null,
  state: ShieldState,
  ctx: YouTubeHookContext,
): void {
  if (isYouTubePremiumUser()) return;
  const response = readPlayerResponse(player);
  const videoId = readPlayerVideoId(response);
  if (!videoId) return;

  if (videoId !== state.recoveryVideoId) {
    state.recoveryVideoId = videoId;
    state.recoveryAttempt = 0;
    state.stallStartedAt = 0;
    ctx.setRecoveryMode(undefined);
  }

  if (video && !video.paused && video.currentTime > 0.5) {
    state.stallStartedAt = 0;
    ctx.setRecoveryMode(undefined);
    return;
  }

  const now = performance.now();
  const isUnplayable = isAntiAdblockPlayabilityError(response);
  const stalled = !isUnplayable && isAntiAdblockStall(player);
  if (stalled) {
    if (state.stallStartedAt === 0) state.stallStartedAt = now;
  } else {
    state.stallStartedAt = 0;
  }
  const stallExpired = stalled && now - state.stallStartedAt >= STALL_TRIGGER_MS;

  if (!isUnplayable && !stallExpired) return;

  if (
    now - state.lastReloadAt < RELOAD_COOLDOWN_MS ||
    state.recoveryAttempt >= RECOVERY_MODES.length
  ) {
    ctx.setRecoveryMode(undefined);
    return;
  }

  const nextMode = RECOVERY_MODES[state.recoveryAttempt++];
  state.lastReloadAt = now;
  state.stallStartedAt = 0;
  ctx.setRecoveryMode(nextMode);
  try {
    player.loadVideoById?.(videoId, readStartSeconds(response));
    ctx.onBlocked({ source: 'video', quality: 'Recovered' });
  } catch {
    // Ignore player reload errors if the player element is transitioning.
  }
}

function skipActiveAd(
  player: YouTubePlayerElement,
  video: HTMLVideoElement | null,
  ssapAd: boolean,
  state: ShieldState,
  ctx: YouTubeHookContext,
): void {
  if (video) {
    if (state.savedMuted === undefined) state.savedMuted = video.muted;
    if (!video.muted) video.muted = true;

    const targetEnd =
      Number.isFinite(video.duration) && video.duration > 0
        ? video.duration
        : readProgressDuration(player);
    if (targetEnd !== undefined && video.currentTime < targetEnd - 0.1) {
      video.currentTime = targetEnd;
      if (ssapAd && typeof player.seekTo === 'function') {
        try {
          player.seekTo(targetEnd, true);
        } catch {
          // Ignore player seek errors if the internal API is mid-transition.
        }
      }
    }
  }

  player.querySelector<HTMLElement>(SKIP_BUTTON_SELECTOR)?.click();
  ctx.onBlocked({ source: 'video', quality: ssapAd ? 'SSAP' : 'Skipped' });
}

function restoreMute(video: HTMLVideoElement | null, state: ShieldState): void {
  if (!video || state.savedMuted === undefined) return;
  video.muted = state.savedMuted;
  state.savedMuted = undefined;
}

function inspectPlayer(state: ShieldState, ctx: YouTubeHookContext): void {
  const config = ctx.getConfig();
  if (config.banners) dismissEnforcement(state);
  if (!config.video) return;

  const player = getConnectedPlayer(state);
  if (!player) return;

  const video = player.querySelector<HTMLVideoElement>('video.html5-main-video, video');
  unmaskHiddenPlayer(player, video, state, ctx);
  recoverUnplayableResponse(player, video, state, ctx);

  const adClass =
    player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting');
  const ssapAd = !adClass && checkSsapAd(player, video, state);

  if (adClass || ssapAd) {
    skipActiveAd(player, video, ssapAd, state, ctx);
    return;
  }

  restoreMute(video, state);
  if (config.banners) {
    player.querySelector<HTMLElement>(OVERLAY_CLOSE_SELECTOR)?.click();
  }
}

// Lightweight fallback for server-side/SSAP ads, anti-adblock enforcement dialogs, and
// YouTube's abnormality error screen ("Something went wrong. Please try again later.").
// Coalesces noisy YouTube SPA mutations and caches connected player elements for low CPU.
export function startYouTubePlayerShield(ctx: YouTubeHookContext): () => void {
  const state = createShieldState();

  const runSoon = (): void => {
    if (state.coalesceTimer !== undefined) {
      clearTimeout(state.coalesceTimer);
      state.coalesceTimer = undefined;
    }
    if (state.microtaskPending) return;
    state.microtaskPending = true;
    queueMicrotask(() => {
      state.microtaskPending = false;
      inspectPlayer(state, ctx);
    });
  };

  const observer = new MutationObserver((records) => {
    if (isUrgentMutation(records)) {
      runSoon();
      return;
    }
    if (state.coalesceTimer !== undefined || state.microtaskPending) return;
    state.coalesceTimer = window.setTimeout(() => {
      state.coalesceTimer = undefined;
      inspectPlayer(state, ctx);
    }, COALESCE_DELAY_MS);
  });

  const onNavigate = (): void => {
    state.player = null;
    state.flexy = null;
    runSoon();
  };

  const attach = (): void => {
    observer.observe(document.documentElement ?? document, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['class', 'player-unavailable'],
    });
    document.addEventListener('yt-navigate-finish', onNavigate);
    inspectPlayer(state, ctx);
  };

  if (document.documentElement) {
    attach();
  } else {
    document.addEventListener('DOMContentLoaded', attach, { once: true });
  }

  return () => {
    observer.disconnect();
    document.removeEventListener('yt-navigate-finish', onNavigate);
    if (state.coalesceTimer !== undefined) {
      clearTimeout(state.coalesceTimer);
      state.coalesceTimer = undefined;
    }
    ctx.setRecoveryMode(undefined);
    restoreMute(getConnectedPlayer(state)?.querySelector<HTMLVideoElement>('video') ?? null, state);
  };
}
