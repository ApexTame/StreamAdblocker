import { parsePausedUntil, UNTIL_RESUMED } from '../../shared/pause.ts';
import { PLATFORMS, type PlatformId } from '../../shared/platforms.ts';
import type { Settings } from '../../shared/settings.ts';

/** When blocking resumes on a site, or 0 while it is not paused. */
export function readPause(settings: Settings, id: PlatformId): number {
  return parsePausedUntil(settings.pausedUntil[id]);
}

export function setPause(settings: Settings, id: PlatformId, until: number): Settings {
  return { ...settings, pausedUntil: { ...settings.pausedUntil, [id]: until } };
}

const MINUTE_MS = 60_000;

export function pauseMinutesLeft(until: number): number {
  return Math.max(1, Math.ceil((until - Date.now()) / MINUTE_MS));
}

/** How long until the minutes left of any pause change, or undefined while none counts down. */
export function nextPauseChange(settings: Settings): number | undefined {
  const waits = PLATFORMS.map(({ id }) => readPause(settings, id))
    .filter((until) => until > 0 && until !== UNTIL_RESUMED)
    .map((until) => (until - Date.now()) % MINUTE_MS || MINUTE_MS);
  return waits.length ? Math.min(...waits) + 1 : undefined;
}
