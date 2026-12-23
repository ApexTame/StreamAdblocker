import { formatTime } from './format.ts';
import type { Activity } from './types.ts';

declare const OVERLAY_HTML: string;
declare const OVERLAY_CSS: string;

export const OVERLAY_ATTR = 'data-ta-ad-overlay';

const PLAYER_CONTAINER_SELECTOR = [
  '.video-player__container',
  '[data-a-target="video-player"]',
  '.video-player',
  '.persistent-player',
  '[class*="playback-container"]',
  '[class*="video-player"]',
  '[data-testid*="player"]',
].join(', ');

let styles: CSSStyleSheet | undefined;

function mountOverlay(player: HTMLElement) {
  const host = document.createElement('div');
  host.setAttribute(OVERLAY_ATTR, 'blocking');
  const shadow = host.attachShadow({ mode: 'open' });
  if (!styles) {
    styles = new CSSStyleSheet();
    styles.replaceSync(OVERLAY_CSS);
  }
  shadow.adoptedStyleSheets = [styles];
  // Only the local, build-time React template is inserted here.
  shadow.innerHTML = OVERLAY_HTML;
  const time = shadow.querySelector('time');
  const repositioned = getComputedStyle(player).position === 'static';
  const previousPosition = player.style.position;
  if (repositioned) {
    player.dataset.twitchAdPosition = '';
    player.style.position = 'relative';
  }
  player.append(host);

  return {
    attached: (target?: HTMLElement) => target === player && host.parentElement === player,
    connected: () => host.isConnected && player.isConnected,
    update({ start, end }: { start: number; end: number | undefined }) {
      const now = performance.now();
      const seconds = end === undefined ? (now - start) / 1000 : Math.ceil((end - now) / 1000);
      const text = formatTime(seconds);
      if (time && time.textContent !== text) time.textContent = text;
    },
    remove() {
      host.remove();
      if (repositioned) {
        delete player.dataset.twitchAdPosition;
        player.style.position = previousPosition;
      }
    },
  };
}

function findActivePlayer(): HTMLElement | undefined {
  const fullscreen = document.fullscreenElement;
  let selected: HTMLElement | undefined;
  let area = 0;

  for (const video of document.querySelectorAll('video')) {
    const container =
      fullscreen instanceof HTMLElement && fullscreen.contains(video)
        ? fullscreen
        : (video.closest<HTMLElement>(PLAYER_CONTAINER_SELECTOR) ?? video.parentElement);
    if (!container) continue;
    const rect = container.getBoundingClientRect();
    const size = rect.width * rect.height;
    if (size > area) {
      selected = container;
      area = size;
    }
  }
  return selected;
}

export interface AdShield {
  report(activity: Activity): void;
  setEnabled(value: boolean): void;
  clear(): void;
}

interface AdShieldOptions {
  currentId?: () => string | undefined;
  fallbackId?: string;
  ttlMs?: number;
  readCssEnabled?: boolean;
}

const OVERLAY_TICK_MS = 1_000;
// Playlist-derived estimates move in whole segments, so only a larger change (a chained ad
// break) moves a running countdown.
const COUNTDOWN_DRIFT_MS = 8_000;

export function createAdShield({
  currentId,
  fallbackId,
  ttlMs = 6_000,
  readCssEnabled = false,
}: AdShieldOptions = {}): AdShield {
  let enabled: boolean | undefined = readCssEnabled ? undefined : false;
  let activity: { id: string; start: number; end: number | undefined; expires: number } | undefined;
  let overlay: ReturnType<typeof mountOverlay> | undefined;
  let timer: number | undefined;

  function isEnabled(): boolean {
    if (enabled !== undefined) return enabled;
    if (!readCssEnabled || !document.documentElement) return false;
    return (
      getComputedStyle(document.documentElement).getPropertyValue('--ta-show-badge').trim() === '1'
    );
  }

  function hideOverlay() {
    window.clearInterval(timer);
    timer = undefined;
    overlay?.remove();
    overlay = undefined;
  }

  function clear() {
    hideOverlay();
    activity = undefined;
  }

  function matchesRoute(id: string): boolean {
    if (!currentId) return true;
    const current = currentId();
    if (!current) return Boolean(fallbackId && id === fallbackId);
    return id === fallbackId || current === id;
  }

  function sync(relocate = false) {
    if (!activity || performance.now() > activity.expires || !matchesRoute(activity.id)) {
      clear();
      return;
    }
    if (!isEnabled()) {
      hideOverlay();
      return;
    }
    if (!relocate && overlay?.connected()) {
      overlay.update(activity);
      return;
    }
    const player = findActivePlayer();
    if (!player) {
      overlay?.remove();
      overlay = undefined;
      return;
    }
    if (!overlay?.attached(player)) {
      overlay?.remove();
      overlay = mountOverlay(player);
    }
    overlay.update(activity);
  }

  const relocate = () => sync(true);
  const tick = () => sync(false);

  window.addEventListener('pagehide', clear);
  window.addEventListener('popstate', relocate);
  document.addEventListener('fullscreenchange', relocate);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') relocate();
  });
  window.navigation?.addEventListener('currententrychange', relocate);

  return {
    setEnabled(value: boolean) {
      if (enabled === value) return;
      enabled = value;
      if (!value) {
        hideOverlay();
      } else if (activity) {
        if (timer === undefined) timer = window.setInterval(tick, OVERLAY_TICK_MS);
        relocate();
      }
    },
    report(event: Activity) {
      if (!matchesRoute(event.id)) return;
      if (event.state !== 'blocking') {
        if (activity?.id === event.id) clear();
        return;
      }
      const now = performance.now();
      const previous = activity?.id === event.id ? activity : undefined;
      let end = previous?.end;
      if (event.remainingSec !== undefined) {
        const next = now + event.remainingSec * 1_000;
        if (end === undefined || Math.abs(next - end) > COUNTDOWN_DRIFT_MS) end = next;
      }
      activity = {
        id: event.id,
        start: previous?.start ?? now,
        end,
        expires: now + ttlMs,
      };
      if (isEnabled()) {
        if (timer === undefined) timer = window.setInterval(tick, OVERLAY_TICK_MS);
        sync(false);
      }
    },
    clear,
  };
}
