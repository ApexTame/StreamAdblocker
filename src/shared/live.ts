import { formatResolution } from './format.ts';
import { isResolution, type Activity, type AdType, type BlockSource } from './types.ts';

export interface LiveBlocking {
  source?: BlockSource;
  adType?: AdType;
  resolution?: string;
  /** When the current ad break ends, if the site reports it, on the clock the caller uses. */
  endsAt?: number;
}

const AD_TYPE_LABELS: Record<AdType, string> = {
  preroll: 'pre-roll ads',
  midroll: 'mid-roll ads',
  commercial: 'commercials',
  csai: 'client-side ads',
  ssai: 'stitched ads',
};

const SOURCE_LABELS: Partial<Record<BlockSource, string>> = {
  backup: 'stream ads',
  archive: 'stream ads',
  blank: 'stream ads',
  embed: 'commercials',
  csai: 'client-side ads',
  live: 'live ads',
  vod: 'VOD ads',
};

// Playlist-derived estimates move in whole segments, so only a larger shift (such as a
// chained ad break) moves an existing countdown.
const LIVE_COUNTDOWN_DRIFT_MS = 8_000;

/** Names the ads for the player notification, such as "Blocking mid-roll ads". */
export function describeBlockedAds({ adType, source }: LiveBlocking = {}): string {
  const label = adType ? AD_TYPE_LABELS[adType] : source && SOURCE_LABELS[source];
  return `Blocking ${label ?? 'ads'}`;
}

export function readPlaybackResolution(root: ParentNode = document): string | undefined {
  let bestHeight = 0;
  let bestScore = -1;
  for (const video of root.querySelectorAll('video')) {
    const width = video.videoWidth;
    const height = video.videoHeight;
    const effective = width > 0 && width < height ? width : height;
    if (!(effective > 0)) continue;
    const playing = !video.paused && !video.ended;
    const area = video.clientWidth * video.clientHeight;
    const score = (playing ? 1e12 : 0) + (area > 0 ? area * 1e4 : 0) + effective;
    if (score > bestScore) {
      bestScore = score;
      bestHeight = effective;
    }
  }
  return formatResolution(bestHeight);
}

export function nextLiveBlocking(
  current: LiveBlocking | undefined,
  activity: Activity,
  now: number,
): LiveBlocking | undefined {
  if (activity.state !== 'blocking') return undefined;
  const sameSource = !activity.source || !current?.source || activity.source === current.source;
  const source = activity.source ?? current?.source;
  const adType = activity.adType ?? (sameSource ? current?.adType : undefined);
  let endsAt = source === 'banners' ? undefined : current?.endsAt;
  if (activity.remainingSec !== undefined && source !== 'banners') {
    const nextEnd = Math.round(now + activity.remainingSec * 1_000);
    if (endsAt === undefined || Math.abs(nextEnd - endsAt) > LIVE_COUNTDOWN_DRIFT_MS) {
      endsAt = nextEnd;
    }
  }
  const streamResolution =
    source === 'blank' || source === 'banners'
      ? undefined
      : (activity.resolution ?? (isResolution(activity.quality) ? activity.quality : undefined));
  if (!source && !adType && !streamResolution && endsAt === undefined) return undefined;
  return {
    ...(source ? { source } : {}),
    ...(adType ? { adType } : {}),
    ...(streamResolution ? { resolution: streamResolution } : {}),
    ...(endsAt !== undefined ? { endsAt } : {}),
  };
}

/** Prefers the actual decoded <video> resolution over stream-reported metadata. */
export function resolveLiveBlocking(
  live: LiveBlocking | undefined,
  root: ParentNode = document,
): LiveBlocking | undefined {
  if (!live) return undefined;
  if (live.source === 'blank' || live.source === 'banners') return live;
  const actual = readPlaybackResolution(root);
  return actual ? { ...live, resolution: actual } : live;
}
