/** The end of a pause that lasts until the viewer resumes blocking. */
export const UNTIL_RESUMED = Number.MAX_SAFE_INTEGER;

/** Longer ends come from a changed clock or broken storage. */
const MAX_PAUSE_MS = 60 * 60_000;

// Both sites leave banners visible during a pause or when banner filtering is off.
const PAUSED_ATTR = 'data-ta-paused';
const HINT_KEY = 'ta_paused_until';

/** The end of a site's pause, or 0 for one that is over or was never valid. */
export function parsePausedUntil(value: unknown): number {
  if (value === UNTIL_RESUMED) return UNTIL_RESUMED;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return 0;
  const remaining = value - Date.now();
  return remaining > 0 && remaining <= MAX_PAUSE_MS ? value : 0;
}

/** Pages load ads before settings arrive, so each site keeps a copy of its pause for the next load. */
export function readPauseHint(): number {
  try {
    return parsePausedUntil(Number(window.localStorage.getItem(HINT_KEY)));
  } catch {
    return 0;
  }
}

export function allowBanners(allowed: boolean): void {
  document.documentElement.toggleAttribute(PAUSED_ATTR, allowed);
}

export function savePauseHint(until: number): void {
  try {
    if (until > 0) window.localStorage.setItem(HINT_KEY, String(until));
    else window.localStorage.removeItem(HINT_KEY);
  } catch {
    // Without storage, the next load waits for the settings instead.
  }
}
