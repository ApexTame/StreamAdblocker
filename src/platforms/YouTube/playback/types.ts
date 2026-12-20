export interface YouTubeRuntimeConfig {
  video: boolean;
  banners: boolean;
  indicator: boolean;
}

export interface YouTubeBlockEvent {
  source: 'video' | 'banners';
  quality?: string;
}

export type YouTubeRecoveryMode = 'channel' | 'oaeb' | 'eafg';

export interface YouTubeHookContext {
  getConfig: () => YouTubeRuntimeConfig;
  onBlocked: (event: YouTubeBlockEvent) => void;
  getRecoveryMode: () => YouTubeRecoveryMode | undefined;
  setRecoveryMode: (mode: YouTubeRecoveryMode | undefined) => void;
}
