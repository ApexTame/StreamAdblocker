export type BlockSource =
  | 'backup'
  | 'archive'
  | 'blank'
  | 'csai'
  | 'embed'
  | 'live'
  | 'vod'
  | 'endStream'
  | 'banners'
  | 'video';

const AD_KINDS = ['video', 'live', 'vod', 'endStream', 'banners'] as const;

/** What a switch in the popup blocks. */
export type AdKind = (typeof AD_KINDS)[number];

export type AdCounts = Partial<Record<AdKind, number>>;

export type ProtectionState =
  'off' | 'ready' | 'blocking' | 'whitelisted' | 'subscribed' | 'paused';

export interface Activity {
  id: string;
  state: 'blocking' | 'idle';
  source?: BlockSource;
  quality?: string;
  remainingSec?: number;
}

export interface AdBlockedEvent {
  kind: 'csai';
  id?: string;
}

/** An open popup connects to its tab under this name, to hear when the page changes. */
export const STATUS_PORT = 'status';

export interface TabStatus {
  state: ProtectionState;
  adPlaying: boolean;
  blocked: number;
  /** How much of it each switch blocked. */
  kinds: AdCounts;
  /** YouTube creator behind the current video, used by the allow list. */
  creatorId?: string | undefined;
  avatar?: string | undefined;
  displayName?: string | undefined;
}

const sources = new Set<string>([
  'backup',
  'archive',
  'blank',
  'csai',
  'embed',
  'live',
  'vod',
  'endStream',
  'banners',
  'video',
]);

export function isAdKind(value: unknown): value is AdKind {
  return AD_KINDS.some((kind) => kind === value);
}

export function readAdCounts(value: unknown): AdCounts {
  if (typeof value !== 'object' || value === null) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      ([kind, count]) => isAdKind(kind) && Number.isSafeInteger(count) && count > 0,
    ),
  );
}

export function isActivity(value: unknown): value is Activity {
  if (typeof value !== 'object' || value === null) return false;
  if (
    !('id' in value) ||
    typeof value.id !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(value.id)
  ) {
    return false;
  }
  if (!('state' in value) || (value.state !== 'blocking' && value.state !== 'idle')) {
    return false;
  }
  if ('source' in value && value.source !== undefined) {
    if (typeof value.source !== 'string' || !sources.has(value.source)) return false;
  }
  if ('quality' in value && value.quality !== undefined) {
    if (typeof value.quality !== 'string' || !/^[A-Za-z0-9]{1,12}$/.test(value.quality)) {
      return false;
    }
  }
  if ('remainingSec' in value && value.remainingSec !== undefined) {
    if (!Number.isFinite(value.remainingSec) || Number(value.remainingSec) < 0) return false;
  }
  return true;
}

export function isAdBlockedEvent(value: unknown): value is AdBlockedEvent {
  if (typeof value !== 'object' || value === null || !('kind' in value)) return false;
  if ((value as { kind: unknown }).kind !== 'csai') return false;
  if ('id' in value && (value as { id: unknown }).id !== undefined) {
    const id = (value as { id: unknown }).id;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) return false;
  }
  return true;
}
