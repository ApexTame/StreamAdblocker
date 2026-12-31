import type { PeacockPlayoutKind } from '../../../api/Peacock/endpoints.ts';

export interface PeacockRuntimeConfig {
  vod: boolean;
  live: boolean;
}

export interface PeacockHookContext {
  getConfig: () => PeacockRuntimeConfig;
  onBlocked: (source: PeacockPlayoutKind) => void;
  session?: { href: string; kind: PeacockPlayoutKind };
}

export function playoutKindFromSessionType(type: unknown): PeacockPlayoutKind | undefined {
  if (typeof type !== 'string') return undefined;
  const normalized = type.toLowerCase();
  if (normalized === 'vod' || normalized === 'clip' || normalized === 'fer') return 'vod';
  if (normalized === 'live' || normalized === 'singleliveevent') return 'live';
  return undefined;
}
