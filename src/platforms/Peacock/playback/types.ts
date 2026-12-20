import type { PeacockPlayoutKind } from '../../../api/Peacock/endpoints.ts';
import type { BlockSource } from '../../../shared/types.ts';

export interface PeacockRuntimeConfig {
  vod: boolean;
  live: boolean;
}

export interface PeacockBlockEvent {
  source: Extract<BlockSource, 'vod' | 'live'>;
  quality?: string;
}

export function shouldBlockPeacockKind(
  config: PeacockRuntimeConfig,
  kind: PeacockPlayoutKind,
): boolean {
  return kind === 'live' ? config.live : config.vod;
}

export function playoutKindFromSessionType(type: unknown): PeacockPlayoutKind | undefined {
  if (typeof type !== 'string') return undefined;
  const normalized = type.toLowerCase();
  if (normalized === 'vod' || normalized === 'clip' || normalized === 'fer') return 'vod';
  if (normalized === 'live' || normalized === 'singleliveevent') return 'live';
  return undefined;
}
