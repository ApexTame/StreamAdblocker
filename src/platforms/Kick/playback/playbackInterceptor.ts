import { extractKickChannelProfile, type KickChannelProfile } from '../../../api/Kick/channel.ts';
import { createLiveAdSource, type VerifiedLiveMaster } from '../../../api/Kick/liveSource.ts';
import { createVodAdSource, inspectVodAdSegments } from '../../../api/Kick/vodSource.ts';
import { asRecord } from '../../../shared/record.ts';
import { MAX_AD_DURATION_SEC } from '../../../shared/types.ts';
import { getKickRoute, normalizeKickChannelSlug } from '../channel.ts';
import { areVodPrerolls } from './playlist.ts';
import { replaceResponseBody, type BlockedAdSegment, type KickPolicy } from './types.ts';

export interface PlaybackInterceptorOptions {
  policy: (channel: string) => KickPolicy;
  signal: () => AbortSignal;
  onVodBlocked: (channel: string, savedSec: number, preroll: boolean) => void;
  onProfile?: (profile: KickChannelProfile) => void;
  onLiveMaster?: (verification: VerifiedLiveMaster | undefined) => void;
}

const AD_SDK_KEYS = ['ima_sdk', 'google_ads_sdk', 'pal_sdk'] as const;
const PLAYBACK_REWRITE_TIMEOUT_MS = 4_500;
const VOD_SEGMENT_INSPECT_TIMEOUT_MS = 5_000;

// Credit only leading VOD pre-rolls immediately skipped at startup, not unreached mid-rolls.
function sumPrerollDurations(segments: readonly BlockedAdSegment[]): number {
  const seen = new Set<string>();
  let total = 0;
  for (const segment of segments) {
    if (!segment.preroll || seen.has(segment.id)) continue;
    seen.add(segment.id);
    if (
      Number.isFinite(segment.duration) &&
      segment.duration > 0 &&
      segment.duration <= MAX_AD_DURATION_SEC
    ) {
      total += segment.duration;
    }
  }
  return total;
}

export function isKickPlaybackEndpoint(url: URL): boolean {
  return (
    /^(?:web\.)?kick\.com$/u.test(url.hostname) &&
    /^\/api\/v\d+\/stream\/[^/]+\/playback\/?$/u.test(url.pathname)
  );
}

function disableAdSdks(
  payload: Record<string, unknown>,
  playback: Record<string, unknown>,
  session: Record<string, unknown>,
): void {
  const player = asRecord(payload.video_player);
  for (const name of AD_SDK_KEYS) {
    const sdk = asRecord(player?.[name]);
    if (!sdk) continue;
    sdk.initiate_sdk = false;
    sdk.sdk_available = false;
  }
  playback.imasdk = '';
  session.auto_ads_enabled = false;
}

function raceWithAbort(
  task: () => Promise<Response>,
  fallback: Response,
  signal: AbortSignal,
): Promise<Response> {
  if (signal.aborted) return Promise.resolve(fallback);

  return new Promise<Response>((resolve) => {
    const finish = (result: Response): void => {
      signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = (): void => finish(fallback);

    signal.addEventListener('abort', onAbort, { once: true });
    task().then(finish, () => finish(fallback));
  });
}

function kickChannelEndpointSlug(url: URL): string | undefined {
  if (!/^(?:www\.)?kick\.com$/u.test(url.hostname)) return undefined;
  const match = /^\/api\/v[12]\/channels\/([^/]+)\/?$/u.exec(url.pathname);
  if (!match?.[1]) return undefined;
  try {
    return normalizeKickChannelSlug(decodeURIComponent(match[1]));
  } catch {
    return undefined;
  }
}

export function installKickPlaybackInterceptor(
  page: Window,
  options: PlaybackInterceptorOptions,
): void {
  const nativeFetch = page.fetch.bind(page);
  const resolveLiveSource = createLiveAdSource(nativeFetch);
  const resolveVodSource = createVodAdSource(nativeFetch);

  page.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = input instanceof Request ? input.url : String(input);
    // Fast-skip HLS media segments, chat assets, and unrelated endpoints before URL parsing.
    if (!rawUrl.includes('/playback') && !rawUrl.includes('/channels/')) {
      return nativeFetch(input, init);
    }

    const url = new URL(rawUrl, page.location.href);
    const channelApiSlug = options.onProfile ? kickChannelEndpointSlug(url) : undefined;
    if (channelApiSlug) {
      const response = await nativeFetch(input, init);
      if (response.ok) {
        void response
          .clone()
          .json()
          .then((payload) => {
            const profile = extractKickChannelProfile(payload, channelApiSlug);
            if (profile) options.onProfile?.(profile);
          })
          .catch(() => undefined);
      }
      return response;
    }

    if (!isKickPlaybackEndpoint(url)) return nativeFetch(input, init);

    const route = getKickRoute(
      page.location.pathname,
      page.location.search,
      page.location.hostname,
    );
    const routePolicy = options.policy(route.channelSlug);

    if (!routePolicy.live && !routePolicy.vod) return nativeFetch(input, init);

    const activeSignal = options.signal();
    const requestPath = page.location.pathname;
    const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const deadline = (ms: number) =>
      AbortSignal.any([
        activeSignal,
        AbortSignal.timeout(ms),
        ...(callerSignal ? [callerSignal] : []),
      ]);
    const rewriteSignal = deadline(PLAYBACK_REWRITE_TIMEOUT_MS);
    const stillCurrent = () => !activeSignal.aborted && requestPath === page.location.pathname;

    const routeChannel = route.channelSlug.toLowerCase();
    const prefetchedLive =
      route.kind === 'channel' && routePolicy.live && routeChannel
        ? resolveLiveSource(routeChannel, rewriteSignal)
        : undefined;

    const response = await nativeFetch(input, init);
    if (!response.ok || activeSignal.aborted) return response;

    // A stalled response body or source lookup must not delay player startup indefinitely.
    return raceWithAbort(
      async () => {
        const envelope = asRecord(await response.clone().json());
        const payload = asRecord(envelope?.video_session) ? envelope : asRecord(envelope?.data);
        const session = asRecord(payload?.video_session);
        const playback = asRecord(payload?.playback_url);
        if (!payload || !session || !playback) return response;

        const channel =
          typeof session.video_series === 'string'
            ? normalizeKickChannelSlug(session.video_series)
            : undefined;
        // Never apply one channel's policy to another player's playback response.
        if (!channel || channel !== routeChannel) return response;

        const kind =
          route.kind === 'vod' && typeof playback.vod === 'string' && playback.vod
            ? 'vod'
            : session.video_stream_status;
        if (kind !== 'live' && kind !== 'vod') return response;
        if (!options.policy(channel)[kind]) return response;

        // Resolve clean media before disabling SSAI/IMA so failed lookups leave Kick's native playback intact.
        const vodResult =
          kind === 'vod'
            ? await resolveVodSource(
                channel,
                session,
                playback,
                route.kind === 'vod' ? route.videoId : undefined,
                rewriteSignal,
              )
            : undefined;
        const liveResult =
          kind === 'live'
            ? await (prefetchedLive ?? resolveLiveSource(channel, rewriteSignal))
            : undefined;
        const cleanSource = liveResult?.address ?? vodResult?.address;

        if (
          !cleanSource ||
          rewriteSignal.aborted ||
          !stillCurrent() ||
          !options.policy(channel)[kind]
        ) {
          return response;
        }

        const originalJson = JSON.stringify(envelope);
        const previousSource = playback[kind];

        playback[kind] = cleanSource;
        if (kind === 'vod') playback.vod_session = '';
        disableAdSdks(payload, playback, session);

        const nextJson = JSON.stringify(envelope);
        if (liveResult) options.onLiveMaster?.(liveResult.verification);
        if (nextJson === originalJson) return response;

        if (
          kind === 'vod' &&
          typeof previousSource === 'string' &&
          previousSource !== cleanSource
        ) {
          // Count only confirmed ad segments present in the replaced manifest, not disabled SDK flags.
          const inspectSignal = vodResult?.inspection
            ? rewriteSignal
            : deadline(VOD_SEGMENT_INSPECT_TIMEOUT_MS);
          const inspection =
            vodResult?.inspection ??
            inspectVodAdSegments(previousSource, nativeFetch, inspectSignal);
          inspection
            .then((segments) => {
              if (
                segments.length &&
                !inspectSignal.aborted &&
                stillCurrent() &&
                options.policy(channel).vod
              ) {
                options.onVodBlocked(
                  channel,
                  sumPrerollDurations(segments),
                  areVodPrerolls(segments),
                );
              }
            })
            .catch(() => undefined);
        }

        return replaceResponseBody(response, nextJson, 'application/json');
      },
      response,
      rewriteSignal,
    );
  };
}
