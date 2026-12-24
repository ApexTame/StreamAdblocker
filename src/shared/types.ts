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

export type ProtectionState = 'off' | 'ready' | 'blocking' | 'whitelisted' | 'subscribed';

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

export interface TabStatus {
  state: ProtectionState;
  source?: BlockSource | undefined;
  adPlaying: boolean;
  blocked: number;
  backups: number;
  totalBlocked: number;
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
