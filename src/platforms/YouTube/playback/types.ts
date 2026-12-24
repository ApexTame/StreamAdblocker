export interface YouTubeRuntimeConfig {
  video: boolean;
  banners: boolean;
}

export interface YouTubeBlockEvent {
  source: 'video' | 'banners';
  quality?: string;
}

// 'plain' sends player requests untouched, in case YouTube stops accepting the no-ads request.
export type YouTubeRecoveryMode = 'noAds' | 'plain';

export interface YouTubeHookContext {
  getConfig: () => YouTubeRuntimeConfig;
  /** Videos last requested without ads. */
  adFreeVideos: Set<string>;
  onBlocked: (event: YouTubeBlockEvent) => void;
  onProfile?: (profile: { id: string; displayName: string }) => void;
  getRecoveryMode: () => YouTubeRecoveryMode | undefined;
  setRecoveryMode: (mode: YouTubeRecoveryMode | undefined) => void;
  /** Video whose ads were removed from the page's inline player response. */
  getInitialAdVideoId: () => string | undefined;
  setInitialAdVideoId: (videoId: string) => void;
}
