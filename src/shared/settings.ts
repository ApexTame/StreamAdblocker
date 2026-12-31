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
  pausedUntil: parsePausedSites(undefined),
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

export function parsePlatformDurations(raw: unknown): PlatformTotals {
  if (typeof raw === 'object' && raw !== null) {
    const candidate = raw as Record<string, unknown>;
    return {
      twitch: sanitizeDuration(candidate.twitch),
      kick: sanitizeDuration(candidate.kick),
      peacock: sanitizeDuration(candidate.peacock),
      youtube: sanitizeDuration(candidate.youtube),
    };
  }
  return { twitch: 0, kick: 0, peacock: 0, youtube: 0 };
}

export function parsePlatformTotals(raw: unknown, legacyTotal?: unknown): PlatformTotals {
  if (typeof raw === 'object' && raw !== null) {
    const candidate = raw as Record<string, unknown>;
    return {
      twitch: sanitizeCount(candidate.twitch),
      kick: sanitizeCount(candidate.kick),
      peacock: sanitizeCount(candidate.peacock),
      youtube: sanitizeCount(candidate.youtube),
    };
  }
  // The legacy total has no per-site breakdown. Preserve it in the original Twitch counter.
  return {
    twitch: sanitizeCount(legacyTotal),
    kick: 0,
    peacock: 0,
    youtube: 0,
  };
}

function parsePlatforms(value: unknown): PlatformFlags | undefined {
  if (value === undefined) return { ...DEFAULT_PLATFORMS };
  if (typeof value !== 'object' || value === null) return;
  const candidate = value as Record<string, unknown>;
  const twitch = candidate.twitch ?? DEFAULT_PLATFORMS.twitch;
  const kick = candidate.kick ?? DEFAULT_PLATFORMS.kick;
  const peacock = candidate.peacock ?? DEFAULT_PLATFORMS.peacock;
  const youtube = candidate.youtube ?? DEFAULT_PLATFORMS.youtube;
  if (
    typeof twitch !== 'boolean' ||
    typeof kick !== 'boolean' ||
    typeof peacock !== 'boolean' ||
    typeof youtube !== 'boolean'
  ) {
    return;
  }
  return { twitch, kick, peacock, youtube };
}

export type AllowListIndex = WeakMap<readonly string[], ReadonlySet<string>>;

function uniqueList(values: string[], index?: AllowListIndex): string[] {
  const members = new Set(values);
  const list = [...members];
  if (list.length) index?.set(list, members);
  return list;
}

function parseKickSettings(value: unknown, index?: AllowListIndex): KickSettings | undefined {
  if (value === undefined) return { ...DEFAULT_KICK, whitelist: [] };
  if (typeof value !== 'object' || value === null) return;
  const candidate = value as Record<string, unknown>;
  const live = candidate.live ?? DEFAULT_KICK.live;
  const vod = candidate.vod ?? DEFAULT_KICK.vod;
  const endStream = candidate.endStream ?? DEFAULT_KICK.endStream;
  const banners = candidate.banners ?? DEFAULT_KICK.banners;
  const indicator = candidate.indicator ?? DEFAULT_KICK.indicator;
  const whitelist = candidate.whitelist ?? [];
  if (
    typeof live !== 'boolean' ||
    typeof vod !== 'boolean' ||
    typeof endStream !== 'boolean' ||
    typeof banners !== 'boolean' ||
    typeof indicator !== 'boolean' ||
    !Array.isArray(whitelist) ||
    !whitelist.every((name) => typeof name === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(name))
  ) {
    return;
  }
  return {
    live,
    vod,
    endStream,
    banners,
    indicator,
    whitelist: uniqueList(
      whitelist.map((name) => name.toLowerCase()),
      index,
    ),
  };
}

function parsePeacockSettings(value: unknown): PeacockSettings | undefined {
  if (value === undefined) return { ...DEFAULT_PEACOCK };
  if (typeof value !== 'object' || value === null) return;
  const candidate = value as Record<string, unknown>;
  const vod = candidate.vod ?? DEFAULT_PEACOCK.vod;
  const live = candidate.live ?? DEFAULT_PEACOCK.live;
  const indicator = candidate.indicator ?? DEFAULT_PEACOCK.indicator;
  if (typeof vod !== 'boolean' || typeof live !== 'boolean' || typeof indicator !== 'boolean') {
    return;
  }
  return { vod, live, indicator };
}

function parseYouTubeSettings(value: unknown, index?: AllowListIndex): YouTubeSettings | undefined {
  if (value === undefined) return { ...DEFAULT_YOUTUBE, whitelist: [] };
  if (typeof value !== 'object' || value === null) return;
  const candidate = value as Record<string, unknown>;
  const video = candidate.video ?? DEFAULT_YOUTUBE.video;
  const banners = candidate.banners ?? DEFAULT_YOUTUBE.banners;
  const indicator = candidate.indicator ?? DEFAULT_YOUTUBE.indicator;
  const whitelist = candidate.whitelist ?? [];
  if (
    typeof video !== 'boolean' ||
    typeof banners !== 'boolean' ||
    typeof indicator !== 'boolean' ||
    !Array.isArray(whitelist) ||
    !whitelist.every(isYouTubeCreatorId)
  ) {
    return;
  }
  return { video, banners, indicator, whitelist: uniqueList(whitelist, index) };
}

function parsePausedSites(value: unknown): Settings['pausedUntil'] {
  const candidate = (typeof value === 'object' && value !== null ? value : {}) as Record<
    string,
    unknown
  >;
  return {
    twitch: parsePausedUntil(candidate.twitch),
    kick: parsePausedUntil(candidate.kick),
    peacock: parsePausedUntil(candidate.peacock),
    youtube: parsePausedUntil(candidate.youtube),
  };
}

export function parseSettings(value: unknown, index?: AllowListIndex): Settings | undefined {
  if (typeof value !== 'object' || value === null) return;
  const candidate = value as Record<string, unknown>;
  const { stream, display, indicator, whitelist } = candidate;
  const platforms = parsePlatforms(candidate.platforms);
  const kick = parseKickSettings(candidate.kick, index);
  const peacock = parsePeacockSettings(candidate.peacock);
  const youtube = parseYouTubeSettings(candidate.youtube, index);
  if (
    !platforms ||
    !kick ||
    !peacock ||
    !youtube ||
    typeof stream !== 'boolean' ||
    typeof display !== 'boolean' ||
    typeof indicator !== 'boolean' ||
    !Array.isArray(whitelist) ||
    !whitelist.every((name) => typeof name === 'string' && /^\w{1,25}$/.test(name))
  ) {
    return;
  }
  return {
    platforms,
    stream,
    display,
    indicator,
    whitelist: uniqueList(
      whitelist.map((name) => name.toLowerCase()),
      index,
    ),
    kick,
    peacock,
    youtube,
    pausedUntil: parsePausedSites(candidate.pausedUntil),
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
  scope: 'page' | 'badge' | 'controls' = 'page',
): string {
  const { platforms, pausedUntil, stream, display, indicator, whitelist } = settings;
  const own = id === 'twitch' ? { stream, display, indicator, whitelist } : settings[id];
  let options: object = own;
  if (scope === 'badge') options = { ...own, indicator: undefined };
  if (scope === 'controls') options = { ...own, whitelist: undefined };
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
  const candidate: Record<string, unknown> = { ...defaults };
  for (const key of keys ?? Object.keys(defaults)) {
    if (Object.hasOwn(values, key)) candidate[key] = values[key];
  }
  const settings = parseSettings(candidate, index);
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
