import { parsePausedUntil } from '../../shared/pause.ts';
import type { PlatformId } from '../../shared/platforms.ts';
import type { Settings } from '../../shared/settings.ts';

/** When blocking resumes on a site, or 0 while it is not paused. */
export function readPause(settings: Settings, id: PlatformId): number {
  return parsePausedUntil(settings.pausedUntil[id]);
}

export function setPause(settings: Settings, id: PlatformId, until: number): Settings {
  return { ...settings, pausedUntil: { ...settings.pausedUntil, [id]: until } };
}

export function pauseMinutesLeft(until: number): number {
  return Math.max(1, Math.ceil((until - Date.now()) / 60_000));
}
