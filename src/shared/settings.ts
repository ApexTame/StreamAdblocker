import { isYouTubeCreatorId } from '../platforms/YouTube/channel.ts';
import { api } from './api.ts';
import { parsePausedUntil } from './pause.ts';
import type { PlatformId } from './platforms.ts';

type PlatformFlags = Record<PlatformId, boolean>;

type KickSettings = {
  live: boolean;
  vod: boolean;
  endStream: boolean;
  banners: boolean;
  indicator: boolean;
  whitelist: string[];
};

type PeacockSettings = {
  vod: boolean;
  live: boolean;
  indicator: boolean;
};

type YouTubeSettings = {
  video: boolean;
  banners: boolean;
  indicator: boolean;
  /** Creator channel IDs, because video URLs do not name the channel. */
  whitelist: string[];
};

export type Settings = {
  platforms: PlatformFlags;
  stream: boolean;
  display: boolean;
  indicator: boolean;
  whitelist: string[];
  kick: KickSettings;
  peacock: PeacockSettings;
  youtube: YouTubeSettings;
  /** When blocking resumes on each site, or 0 while it is not paused. */
  pausedUntil: Record<PlatformId, number>;
};

const DEFAULT_PLATFORMS: PlatformFlags = {
  twitch: true,
  kick: true,
  peacock: true,
  youtube: true,
};

const DEFAULT_KICK: KickSettings = {
  live: true,
  vod: true,
  endStream: true,
  banners: true,
  indicator: false,
  whitelist: [],
};

const DEFAULT_PEACOCK: PeacockSettings = {
  vod: true,
  live: true,
  indicator: false,
};

const DEFAULT_YOUTUBE: YouTubeSettings = {
  video: true,
  banners: true,
  indicator: false,
  whitelist: [],
};

const defaults: Settings = {
  platforms: DEFAULT_PLATFORMS,
  stream: true,
  display: true,
  indicator: false,
  whitelist: [],
  kick: DEFAULT_KICK,
  peacock: DEFAULT_PEACOCK,
  youtube: DEFAULT_YOUTUBE,
  pausedUntil: platformNumbers(undefined, parsePausedUntil),
};

export type PlatformTotals = Record<PlatformId, number>;

export interface PlatformStats {
  blocked: PlatformTotals;
  timeSaved: PlatformTotals;
}

const TOTAL_BLOCKED_KEY = 'totalBlocked';
export const BLOCKED_BY_PLATFORM_KEY = 'blockedByPlatform';
export const TIME_SAVED_BY_PLATFORM_KEY = 'timeSavedByPlatform';
const MAX_TOTAL_SAVED_SEC = 1e12;

export function sanitizeCount(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

export function sanitizeDuration(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0
    ? Math.min(MAX_TOTAL_SAVED_SEC, Math.round(raw * 1_000) / 1_000)
    : 0;
}

function platformNumbers(raw: unknown, read: (value: unknown) => number): PlatformTotals {
  const values = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    twitch: read(values.twitch),
    kick: read(values.kick),
    peacock: read(values.peacock),
    youtube: read(values.youtube),
  };
}

export function parsePlatformDurations(raw: unknown): PlatformTotals {
  return platformNumbers(raw, sanitizeDuration);
}

export function parsePlatformTotals(raw: unknown, legacyTotal?: unknown): PlatformTotals {
  // Older profiles have a single Twitch counter.
  return platformNumbers(
    typeof raw === 'object' && raw !== null ? raw : { twitch: legacyTotal },
    sanitizeCount,
  );
}

export type AllowListIndex = WeakMap<readonly string[], ReadonlySet<string>>;

function parseList(
  raw: unknown,
  site: 'twitch' | 'kick' | 'youtube',
  index?: AllowListIndex,
): string[] | undefined {
  if (!Array.isArray(raw)) return;
  const pattern = site === 'kick' ? /^[a-zA-Z0-9_-]{1,100}$/ : /^\w{1,25}$/;
  const members = new Set<string>();
  for (const name of raw) {
    if (site === 'youtube') {
      if (!isYouTubeCreatorId(name)) return;
      members.add(name);
    } else {
      if (typeof name !== 'string' || !pattern.test(name)) return;
      members.add(name.toLowerCase());
    }
  }
  const list = [...members];
  if (list.length) index?.set(list, members);
  return list;
}

function parseOptions<T extends Record<string, boolean | string[]>>(
  raw: unknown = {},
  defaults: T,
  site?: 'kick' | 'youtube',
  index?: AllowListIndex,
): T | undefined {
  if (typeof raw !== 'object' || raw === null) return;
  const result = { ...defaults };
  const fields: Record<string, boolean | string[]> = result;
  for (const [key, fallback] of Object.entries(defaults)) {
    const value = (raw as Record<string, unknown>)[key] ?? fallback;
    if (typeof fallback === 'boolean') {
      if (typeof value !== 'boolean') return;
      fields[key] = value;
    } else {
      const list = site && parseList(value, site, index);
      if (!list) return;
      fields[key] = list;
    }
  }
  return result;
}

export function parseSettings(value: unknown, index?: AllowListIndex): Settings | undefined {
  if (typeof value !== 'object' || value === null) return;
  const candidate = value as Record<string, unknown>;
  const { stream, display, indicator } = candidate;
  if (typeof stream !== 'boolean' || typeof display !== 'boolean' || typeof indicator !== 'boolean')
    return;
  const whitelist = parseList(candidate.whitelist, 'twitch', index);
  const platforms = parseOptions(candidate.platforms, DEFAULT_PLATFORMS);
  const kick = parseOptions(candidate.kick, DEFAULT_KICK, 'kick', index);
  const peacock = parseOptions(candidate.peacock, DEFAULT_PEACOCK);
  const youtube = parseOptions(candidate.youtube, DEFAULT_YOUTUBE, 'youtube', index);
  if (!whitelist || !platforms || !kick || !peacock || !youtube) return;
  return {
    platforms,
    stream,
    display,
    indicator,
    whitelist,
    kick,
    peacock,
    youtube,
    pausedUntil: platformNumbers(candidate.pausedUntil, parsePausedUntil),
  };
}

/** A storage event only needs validation for the keys it supplies. Pauses can also expire. */
export function parseSettingsChange(
  current: Settings,
  changes: Partial<Record<keyof Settings, unknown>>,
): Settings | undefined {
  const parsed = parseSettings({ ...defaults, pausedUntil: current.pausedUntil, ...changes });
  if (!parsed) return;
  const next = { ...current, pausedUntil: parsed.pausedUntil };
  for (const key of Object.keys(changes) as (keyof Settings)[]) {
    Object.assign(next, { [key]: parsed[key] });
  }
  return next;
}

/** Badges ignore notifications. Pages compare lists separately so shared switches stay cheap. */
export function settingsKey(
  settings: Settings,
  id: PlatformId,
  scope: 'badge' | 'controls',
): string {
  const { platforms, pausedUntil, stream, display, indicator, whitelist } = settings;
  const own = id === 'twitch' ? { stream, display, indicator, whitelist } : settings[id];
  const options =
    scope === 'badge' ? { ...own, indicator: undefined } : { ...own, whitelist: undefined };
  return JSON.stringify([platforms[id], pausedUntil[id], options]);
}

/** Whether a platform's banner styles apply, or undefined where it has none. */
export function usesBannerStyles(settings: Settings, id: PlatformId): boolean | undefined {
  if (id === 'twitch') return settings.platforms.twitch && settings.display;
  if (id === 'youtube') return settings.platforms.youtube && settings.youtube.banners;
  return undefined;
}

/** Pages can request just their keys. Other sites retain empty lists and default options. */
export async function readSettings(
  keys?: (keyof Settings)[],
  onInvalid?: () => void,
  index?: AllowListIndex,
): Promise<Settings> {
  const values = await api.storage.local.get(keys ?? defaults);
  const settings = parseSettings({ ...defaults, ...values }, index);
  if (settings) return settings;
  onInvalid?.();
  return structuredClone(defaults);
}

export async function readPlatformStats(): Promise<PlatformStats> {
  const values = await api.storage.local.get({
    [BLOCKED_BY_PLATFORM_KEY]: null,
    [TOTAL_BLOCKED_KEY]: 0,
    [TIME_SAVED_BY_PLATFORM_KEY]: null,
  });
  return {
    blocked: parsePlatformTotals(values[BLOCKED_BY_PLATFORM_KEY], values[TOTAL_BLOCKED_KEY]),
    timeSaved: parsePlatformDurations(values[TIME_SAVED_BY_PLATFORM_KEY]),
  };
}

export async function writePlatformStats(
  blocked?: PlatformTotals,
  timeSaved?: PlatformTotals,
): Promise<void> {
  const update: Record<string, PlatformTotals> = {};
  if (blocked) update[BLOCKED_BY_PLATFORM_KEY] = blocked;
  if (timeSaved) update[TIME_SAVED_BY_PLATFORM_KEY] = timeSaved;
  if (Object.keys(update).length > 0) await api.storage.local.set(update);
}
