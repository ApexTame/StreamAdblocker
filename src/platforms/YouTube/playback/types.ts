export type Realm = Window & typeof globalThis;

export interface YouTubeRuntimeConfig {
  video: boolean;
  banners: boolean;
}

export interface YouTubeBlockEvent {
  source: 'video' | 'banners';
  savedSec?: number | undefined;
  timeOnly?: boolean;
}

// 'plain' sends player requests untouched, in case YouTube stops accepting the no-ads request.
export type YouTubeRecoveryMode = 'noAds' | 'plain';

export interface YouTubeHookContext {
  getConfig: () => YouTubeRuntimeConfig;
  /** Records the creator of a player payload and tells whether the viewer allows its ads. */
  allowsAds: (payload: unknown) => boolean;
  hasAllowedCreators: () => boolean;
  isVideoAllowed: (videoId: string | undefined) => boolean;
  /** Videos last requested without ads, or stripped of them, instead of loaded normally. */
  adFreeVideos: Set<string>;
  activeVideoId?: () => string | undefined;
  /** Bounded set of video+ad keys whose durations were already credited. */
  creditedAdIds?: Set<string>;
  onBlocked: (event: YouTubeBlockEvent) => void;
  onProfile: (payload: unknown) => void;
  recoveryMode: YouTubeRecoveryMode | undefined;
  /** Video whose ads were removed from the page's inline player response. */
  initialAdVideoId: string | undefined;
}
