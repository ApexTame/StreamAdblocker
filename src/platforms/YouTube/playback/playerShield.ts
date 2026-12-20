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
const RECOVERY_MODES: readonly YouTubeRecoveryMode[] = ['channel', 'oaeb', 'eafg'];

interface YouTubePlayerElement extends HTMLElement {
  getStatsForNerds?: () => { debug_info?: unknown } | undefined;
  getProgressState?: () => { current?: unknown; duration?: unknown } | undefined;
  getPlayerResponse?: () => unknown;
  seekTo?: (seconds: number, allowSeekAhead?: boolean) => void;
  loadVideoById?: (videoId: string, startSeconds?: number) => void;
}

function isSsapAdActive(player: YouTubePlayerElement): boolean {
  try {
    const debugInfo = player.getStatsForNerds?.()?.debug_info;
    return typeof debugInfo === 'string' && debugInfo.startsWith('SSAP, AD');
  } catch {
    return false;
  }
}

function readProgressDuration(player: YouTubePlayerElement): number | undefined {
  try {
    const state = player.getProgressState?.();
    return typeof state?.duration === 'number' &&
      Number.isFinite(state.duration) &&
      state.duration > 0
      ? state.duration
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
  const text = errorEl.textContent ?? '';
  return text.includes('Something went wrong. Please try again later.');
}

// Lightweight fallback for server-side/SSAP ads, anti-adblock enforcement dialogs, and
// YouTube's abnormality error screen ("Something went wrong. Please try again later.").
// Uses a passive MutationObserver with zero idle polling and restores mute state on exit.
export function startYouTubePlayerShield(ctx: YouTubeHookContext): () => void {
  let savedMuted: boolean | undefined;
  let handledEnforcement = false;
  let recoveryVideoId = '';
  let recoveryAttempt = 0;
  let lastReloadAt = 0;

  const dismissEnforcement = (): void => {
    const enforcement = document.querySelector('ytd-enforcement-message-view-model');
    if (!enforcement) {
      handledEnforcement = false;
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
    if (!handledEnforcement) {
      handledEnforcement = true;
      const video = document.querySelector<HTMLVideoElement>('#movie_player video');
      if (video?.paused) void video.play().catch(() => undefined);
    }
  };

  // Unmasks the playing video if YouTube's abnormality handler flips ytd-watch-flexy to
  // player-unavailable / #error-screen while the <video> stream is still alive underneath.
  const unmaskHiddenPlayer = (
    player: YouTubePlayerElement,
    video: HTMLVideoElement | null,
  ): void => {
    const flexy = document.querySelector('ytd-watch-flexy');
    const errorScreen = document.querySelector<HTMLElement>(
      'yt-playability-error-supported-renderers#error-screen, #error-screen',
    );
    const inPlayerError = player.querySelector<HTMLElement>('.ytp-error');
    const videoAlive = Boolean(
      video && (video.currentTime > 0 || (!video.paused && video.readyState >= 2)),
    );

    const shouldHideError = (el: HTMLElement | null): boolean =>
      el !== null && (videoAlive || isAntiAdblockErrorOverlay(el));

    const hideErrorScreen = shouldHideError(errorScreen);
    const hideInPlayerError = shouldHideError(inPlayerError);

    // Restore previously hidden error containers if the user navigates to a genuine error.
    if (errorScreen && !hideErrorScreen && errorScreen.style.display === 'none') {
      errorScreen.style.display = '';
    }
    if (inPlayerError && !hideInPlayerError && inPlayerError.style.display === 'none') {
      inPlayerError.style.display = '';
    }

    const errorScreenVisible =
      hideErrorScreen &&
      errorScreen !== null &&
      errorScreen.style.display !== 'none' &&
      getComputedStyle(errorScreen).display !== 'none';
    const inPlayerErrorVisible =
      hideInPlayerError &&
      inPlayerError !== null &&
      inPlayerError.style.display !== 'none' &&
      getComputedStyle(inPlayerError).display !== 'none';

    const hadUnavailableAttr = Boolean(flexy?.hasAttribute('player-unavailable'));
    if (hadUnavailableAttr && (videoAlive || hideErrorScreen || hideInPlayerError)) {
      flexy?.removeAttribute('player-unavailable');
    }

    if (errorScreenVisible || inPlayerErrorVisible || (hadUnavailableAttr && videoAlive)) {
      if (hideErrorScreen && errorScreen) errorScreen.style.display = 'none';
      if (hideInPlayerError && inPlayerError) inPlayerError.style.display = 'none';
      for (const selector of [
        '#player-container-outer',
        '#cinematics-container',
        '#ytd-player > #container',
      ]) {
        const el = document.querySelector<HTMLElement>(selector);
        if (el) el.style.visibility = 'visible';
      }
      if (video?.paused && video.readyState >= 2) {
        void video.play().catch(() => undefined);
      }
      ctx.onBlocked({ source: 'video', quality: 'Recovered' });
    }
  };

  const recoverUnplayableResponse = (
    player: YouTubePlayerElement,
    video: HTMLVideoElement | null,
  ): void => {
    let response: unknown;
    try {
      response = player.getPlayerResponse?.();
    } catch {
      return;
    }

    const videoId = readPlayerVideoId(response);
    if (!videoId) return;

    if (videoId !== recoveryVideoId) {
      recoveryVideoId = videoId;
      recoveryAttempt = 0;
      ctx.setRecoveryMode(undefined);
    }

    if (video && !video.paused && video.currentTime > 0.5) {
      ctx.setRecoveryMode(undefined);
      return;
    }

    if (!isAntiAdblockPlayabilityError(response)) return;

    const now = performance.now();
    if (now - lastReloadAt < 1_500 || recoveryAttempt >= RECOVERY_MODES.length) {
      ctx.setRecoveryMode(undefined);
      return;
    }

    const nextMode = RECOVERY_MODES[recoveryAttempt++];
    lastReloadAt = now;
    ctx.setRecoveryMode(nextMode);
    try {
      player.loadVideoById?.(videoId, readStartSeconds(response));
      ctx.onBlocked({ source: 'video', quality: 'Recovered' });
    } catch {
      // Ignore player reload errors if the player element is transitioning.
    }
  };

  const inspectPlayer = (): void => {
    const config = ctx.getConfig();
    if (config.banners) dismissEnforcement();
    if (!config.video) return;

    const player = document.getElementById('movie_player') as YouTubePlayerElement | null;
    if (!player) return;

    const video = player.querySelector<HTMLVideoElement>('video.html5-main-video, video');
    unmaskHiddenPlayer(player, video);
    recoverUnplayableResponse(player, video);

    const adClass =
      player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting');
    const ssapAd = !adClass && isSsapAdActive(player);
    const adActive = adClass || ssapAd;

    if (!adActive) {
      if (video && savedMuted !== undefined) {
        video.muted = savedMuted;
        savedMuted = undefined;
      }
      if (config.banners) {
        const closeBtn = player.querySelector<HTMLElement>(OVERLAY_CLOSE_SELECTOR);
        if (closeBtn) closeBtn.click();
      }
      return;
    }

    if (video) {
      if (savedMuted === undefined) savedMuted = video.muted;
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

    const skip = player.querySelector<HTMLElement>(SKIP_BUTTON_SELECTOR);
    if (skip) skip.click();

    ctx.onBlocked({ source: 'video', quality: ssapAd ? 'SSAP' : 'Skipped' });
  };

  let scheduled = false;
  const scheduleInspect = (): void => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      inspectPlayer();
    });
  };

  const observer = new MutationObserver(scheduleInspect);
  const attach = (): void => {
    const target = document.documentElement ?? document;
    observer.observe(target, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['class', 'player-unavailable'],
    });
    inspectPlayer();
  };

  if (document.documentElement) {
    attach();
  } else {
    document.addEventListener('DOMContentLoaded', attach, { once: true });
  }

  return () => {
    observer.disconnect();
    ctx.setRecoveryMode(undefined);
    const video = document.querySelector<HTMLVideoElement>('#movie_player video');
    if (video && savedMuted !== undefined) {
      video.muted = savedMuted;
      savedMuted = undefined;
    }
  };
}
