import { isRecord } from './record.ts';

const AD_KINDS = ['video', 'live', 'vod', 'endStream', 'banners'] as const;
const BLOCK_SOURCES = ['backup', 'archive', 'blank', 'csai', 'embed', ...AD_KINDS] as const;
const AD_TYPES = ['preroll', 'midroll', 'commercial', 'csai', 'ssai', 'shorts'] as const;
const sources = new Set<string>(BLOCK_SOURCES);
const adTypes = new Set<string>(AD_TYPES);
const RESOLUTION_RE = /^(?:\d{2,4}p|HD)$/;
const MAX_LIVE_REMAINING_MS = 15 * 60_000;
export const MAX_AD_DURATION_SEC = 600;
const MAX_SAVED_SEC = 1_800;

export type BlockSource = (typeof BLOCK_SOURCES)[number];

export type AdType = (typeof AD_TYPES)[number];

/** What a switch in the popup blocks. */
export type AdKind = (typeof AD_KINDS)[number];

export type AdCounts = Partial<Record<AdKind, number>>;

export type ProtectionState =
  'off' | 'ready' | 'blocking' | 'whitelisted' | 'subscribed' | 'paused';

export interface Activity {
  id: string;
  state: 'blocking' | 'idle';
  source?: BlockSource;
  adType?: AdType;
  quality?: string;
  resolution?: string;
  remainingSec?: number;
  /** Known ad duration (seconds) saved by this event. */
  savedSec?: number;
}

export interface LiveBlocking {
  source?: BlockSource;
  adType?: AdType;
  resolution?: string;
  /** Wall-clock time (epoch ms) when the current ad break ends, if the site reports it. */
  endsAt?: number;
}

interface AdBlockedEvent {
  kind: 'csai';
  id?: string;
}

/** An open popup connects to its tab under this name, to hear when the page changes. */
export const STATUS_PORT = 'status';

export interface TabStatus {
  state: ProtectionState;
  adPlaying: boolean;
  blocked: number;
  /** Known ad time (seconds) saved on this tab. */
  savedSec?: number | undefined;
  /** How much of it each switch blocked. */
  kinds: AdCounts;
  /** Active blocking details shown in the popup while an ad is being blocked. */
  live?: LiveBlocking | undefined;
  /** YouTube creator behind the current video, used by the allow list. */
  creatorId?: string | undefined;
  avatar?: string | undefined;
  displayName?: string | undefined;
}

export function isAdKind(value: unknown): value is AdKind {
  return AD_KINDS.some((kind) => kind === value);
}

export function isResolution(value: unknown): value is string {
  return typeof value === 'string' && RESOLUTION_RE.test(value);
}

export function readAdCounts(value: unknown): AdCounts {
  if (typeof value !== 'object' || value === null) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      ([kind, count]) => isAdKind(kind) && Number.isSafeInteger(count) && count > 0,
    ),
  );
}

export function readLiveBlocking(value: unknown, now = Date.now()): LiveBlocking | undefined {
  if (!isRecord(value)) return undefined;
  const source =
    typeof value.source === 'string' && sources.has(value.source)
      ? (value.source as BlockSource)
      : undefined;
  const adType =
    typeof value.adType === 'string' && adTypes.has(value.adType)
      ? (value.adType as AdType)
      : undefined;
  const resolution = isResolution(value.resolution) ? value.resolution : undefined;
  const rawEndsAt = value.endsAt;
  const endsAt =
    typeof rawEndsAt === 'number' &&
    Number.isSafeInteger(rawEndsAt) &&
    rawEndsAt > 0 &&
    rawEndsAt >= now - MAX_LIVE_REMAINING_MS &&
    rawEndsAt <= now + MAX_LIVE_REMAINING_MS
      ? rawEndsAt
      : undefined;
  if (!source && !adType && !resolution && endsAt === undefined) return undefined;
  return {
    ...(source ? { source } : {}),
    ...(adType ? { adType } : {}),
    ...(resolution ? { resolution } : {}),
    ...(endsAt !== undefined ? { endsAt } : {}),
  };
}

function isActivityId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
}

export function sanitizeSavedSec(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(MAX_SAVED_SEC, Math.round(value * 1_000) / 1_000);
}

export function isActivity(value: unknown): value is Activity {
  if (!isRecord(value) || !isActivityId(value.id)) return false;
  const { state, source, adType, quality, resolution, remainingSec, savedSec } = value;
  return (
    (state === 'blocking' || state === 'idle') &&
    (source === undefined || (typeof source === 'string' && sources.has(source))) &&
    (adType === undefined || (typeof adType === 'string' && adTypes.has(adType))) &&
    (quality === undefined ||
      (typeof quality === 'string' && /^[A-Za-z0-9]{1,12}$/.test(quality))) &&
    (resolution === undefined || isResolution(resolution)) &&
    (remainingSec === undefined ||
      (typeof remainingSec === 'number' && Number.isFinite(remainingSec) && remainingSec >= 0)) &&
    (savedSec === undefined ||
      (typeof savedSec === 'number' && Number.isFinite(savedSec) && savedSec >= 0))
  );
}

export function isAdBlockedEvent(value: unknown): value is AdBlockedEvent {
  return (
    isRecord(value) && value.kind === 'csai' && (value.id === undefined || isActivityId(value.id))
  );
}
