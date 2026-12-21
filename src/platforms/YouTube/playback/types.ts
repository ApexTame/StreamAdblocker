export interface YouTubeRuntimeConfig {
  video: boolean;
  banners: boolean;
}

export interface YouTubeBlockEvent {
  source: 'video' | 'banners';
  quality?: string;
}

export type YouTubeRecoveryMode = 'channel' | 'oaeb' | 'eafg';

export interface YouTubeHookContext {
  getConfig: () => YouTubeRuntimeConfig;
  onBlocked: (event: YouTubeBlockEvent) => void;
  onProfile?: (profile: { id: string; displayName: string }) => void;
  getRecoveryMode: () => YouTubeRecoveryMode | undefined;
  setRecoveryMode: (mode: YouTubeRecoveryMode | undefined) => void;
}
