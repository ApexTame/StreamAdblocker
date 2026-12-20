import { api } from './api.ts';
import type { PlatformId } from './platforms.ts';

type PlatformFlags = Record<PlatformId, boolean>;

export type KickSettings = {
  live: boolean;
  vod: boolean;
  endStream: boolean;
  banners: boolean;
  indicator: boolean;
  whitelist: string[];
};

export type PeacockSettings = {
  vod: boolean;
  live: boolean;
  indicator: boolean;
};

export type YouTubeSettings = {
  video: boolean;
  banners: boolean;
  indicator: boolean;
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
};

export type PlatformTotals = Record<PlatformId, number>;

const TOTAL_BLOCKED_KEY = 'totalBlocked';
const BLOCKED_BY_PLATFORM_KEY = 'blockedByPlatform';

function sanitizeCount(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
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
  // Legacy single totalBlocked only tracked Twitch before Kick, Peacock, and YouTube were added.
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

function parseKickSettings(value: unknown): KickSettings | undefined {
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
    whitelist: [...new Set(whitelist.map((name) => name.toLowerCase()))],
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

function parseYouTubeSettings(value: unknown): YouTubeSettings | undefined {
  if (value === undefined) return { ...DEFAULT_YOUTUBE };
  if (typeof value !== 'object' || value === null) return;
  const candidate = value as Record<string, unknown>;
  const video = candidate.video ?? DEFAULT_YOUTUBE.video;
  const banners = candidate.banners ?? DEFAULT_YOUTUBE.banners;
  const indicator = candidate.indicator ?? DEFAULT_YOUTUBE.indicator;
  if (
    typeof video !== 'boolean' ||
    typeof banners !== 'boolean' ||
    typeof indicator !== 'boolean'
  ) {
    return;
  }
  return { video, banners, indicator };
}

export function parseSettings(value: unknown): Settings | undefined {
  if (typeof value !== 'object' || value === null) return;
  const candidate = value as Record<string, unknown>;
  const { stream, display, indicator, whitelist } = candidate;
  const platforms = parsePlatforms(candidate.platforms);
  const kick = parseKickSettings(candidate.kick);
  const peacock = parsePeacockSettings(candidate.peacock);
  const youtube = parseYouTubeSettings(candidate.youtube);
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
    whitelist: [...new Set(whitelist.map((name) => name.toLowerCase()))],
    kick,
    peacock,
    youtube,
  };
}

export async function readSettings(): Promise<Settings> {
  const values = await api.storage.local.get(defaults);
  return (
    parseSettings(values) ?? {
      ...defaults,
      platforms: { ...DEFAULT_PLATFORMS },
      kick: { ...DEFAULT_KICK, whitelist: [] },
      peacock: { ...DEFAULT_PEACOCK },
      youtube: { ...DEFAULT_YOUTUBE },
    }
  );
}

export async function readPlatformTotals(): Promise<PlatformTotals> {
  const values = await api.storage.local.get({
    [BLOCKED_BY_PLATFORM_KEY]: undefined,
    [TOTAL_BLOCKED_KEY]: 0,
  });
  return parsePlatformTotals(values[BLOCKED_BY_PLATFORM_KEY], values[TOTAL_BLOCKED_KEY]);
}

export async function writePlatformTotal(platform: PlatformId, count: number): Promise<void> {
  const totals = await readPlatformTotals();
  totals[platform] = Math.max(0, Math.floor(count));
  await api.storage.local.set({ [BLOCKED_BY_PLATFORM_KEY]: totals });
}
