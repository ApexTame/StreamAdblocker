import {
  createLiveChannelLookup,
  fetchMaster,
  isCleanMaster,
  isDirectLiveMaster,
  isFreshLiveMaster,
  isTrustedLivePlaylistUrl,
  liveMasterFingerprint,
} from '../../../api/Kick/liveSource.ts';
import { addBounded, setBounded } from '../../../shared/bounded.ts';
import { asRecord } from '../../../shared/record.ts';
import { areVodPrerolls, rewriteKickAds } from '../playback/playlist.ts';
import {
  KICK_AD_DOMAINS,
  KICK_WORKER_PROTOCOL,
  replaceResponseBody,
  type BlockedAdSegment,
  type KickWorkerReport,
  type KickWorkerSettings,
} from '../playback/types.ts';

interface KickWorkerInit {
  entry: string;
  settings: KickWorkerSettings;
  isModule: boolean;
}

interface ChannelCheck {
  path: Promise<string | undefined>;
  expiresAt: number;
  verify?: () => Promise<void>;
}

type KickWorkerScope = typeof globalThis & {
  __TA_KICK_INIT__?: KickWorkerInit;
  importScripts?: (...urls: string[]) => void;
  postMessage: (
    message: KickWorkerReport | { name: typeof KICK_WORKER_PROTOCOL; entryFailed: true },
  ) => void;
};

const scope = globalThis as KickWorkerScope;
const initConfig = scope.__TA_KICK_INIT__;
delete scope.__TA_KICK_INIT__;

if (initConfig) {
  const { entry, settings: initialSettings, isModule } = initConfig;
  const nativeFetch = scope.fetch.bind(scope);
  const lookup = createLiveChannelLookup(nativeFetch);

  const state = { settings: initialSettings, ready: false };
  const pendingMessages: MessageEventInit[] = [];
  const reportedIds = new Set<string>();
  const separateAudioPaths = new Set<string>();
  const liveMediaPaths = new Map<string, string>();
  let channelCheck: ChannelCheck | undefined;
  let cancellation = new AbortController();

  const pageVerified = async (url: URL): Promise<boolean> => {
    const fingerprint = await liveMasterFingerprint(state.settings.channel, url);
    const hint = state.settings.verifiedMaster;
    return isFreshLiveMaster(hint) && fingerprint === hint.fingerprint;
  };

  const startChannelCheck = (directMaster?: URL): ChannelCheck => {
    const request = new AbortController();
    const signal = AbortSignal.any([cancellation.signal, request.signal]);
    const path = lookup(state.settings.channel, signal, (url) => url.pathname);
    const check: ChannelCheck = { path, expiresAt: Infinity };
    if (directMaster) {
      // IVS can already be waiting on the channel lookup when /playback confirms its master.
      const verified = new Promise<string>((resolve) => {
        check.verify = async () => {
          if ((await pageVerified(directMaster)) && channelCheck === check && check.verify) {
            resolve(directMaster.pathname);
            request.abort();
          }
        };
      });
      check.path = Promise.race([path, verified]);
    }
    void check.path.then((result) => {
      delete check.verify;
      if (!result) check.expiresAt = Date.now() + 30_000;
    });
    return check;
  };

  const mediaPath = (url: URL): string => url.origin + url.pathname;

  const recordTracks = (body: string, base: string, masterPath?: string): void => {
    const separate = /#EXT-X-MEDIA:[^\n]*\bTYPE=AUDIO\b|#EXT-X-STREAM-INF:[^\n]*\bAUDIO=/u.test(
      body,
    );
    if (!masterPath && !separate) return;

    const record = (reference: string): void => {
      const path = mediaPath(new URL(reference, base));
      if (masterPath) setBounded(liveMediaPaths, path, masterPath, 256);
      if (separate) addBounded(separateAudioPaths, path, 256);
    };
    for (const line of body.split('\n')) {
      const text = line.trim();
      if (!text) continue;
      if (!text.startsWith('#')) record(text);
      else if (/^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF):/u.test(text)) {
        const uri = /\bURI="([^"]+)"/u.exec(text)?.[1];
        if (uri) record(uri);
      }
    }
  };

  const isVodPlaylistUrl = (url: URL): boolean =>
    /^production-kick-vod[.-]/u.test(url.hostname) ||
    url.hostname === 'stream.kick.com' ||
    (url.hostname === 'web.kick.com' && url.pathname === '/api/v1/stream/manifest.m3u8') ||
    (url.hostname.endsWith('.cloudfront.net') &&
      /^\/v1\/(?:master|manifest)\/[^/]+\/production-kick-vod/u.test(url.pathname));

  const isValidSettings = (value: unknown): value is KickWorkerSettings => {
    const next = asRecord(value);
    if (!next) return false;
    return (
      typeof next.blockLiveAds === 'boolean' &&
      typeof next.blockVodAds === 'boolean' &&
      typeof next.channel === 'string' &&
      (next.channel === '' ? !next.blockLiveAds : /^[a-z0-9_-]{1,100}$/u.test(next.channel))
    );
  };

  scope.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const { settings } = state;
    const activeSignal = cancellation.signal;
    const url = new URL(input instanceof Request ? input.url : String(input), entry);
    const response = await nativeFetch(input instanceof Request ? input : url.href, init);

    if (activeSignal.aborted || !response.ok || !/\.m3u8$/iu.test(url.pathname)) {
      return response;
    }

    try {
      const isLivePlaylist = settings.channel && isTrustedLivePlaylistUrl(url);
      const isVodPlaylist = settings.blockVodAds && isVodPlaylistUrl(url);
      if (!isLivePlaylist && !isVodPlaylist) return response;
      const path = mediaPath(url);
      if (isLivePlaylist && !settings.blockLiveAds && liveMediaPaths.has(path)) return response;
      const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const stale = () => callerSignal?.aborted || activeSignal.aborted;
      const body = await response.clone().text();
      const source = response.url || url.href;
      if (stale()) return response;

      if (body.includes('#EXT-X-STREAM-INF:')) {
        if (isVodPlaylist) {
          recordTracks(body, source);
          return response;
        }
        const base = new URL(source);
        if (!isTrustedLivePlaylistUrl(base) || base.pathname !== url.pathname) return response;

        // IVS can keep fetching the same media paths across a pause without reloading the master.
        if (!settings.blockLiveAds || isCleanMaster(body)) {
          if (settings.blockLiveAds) {
            const direct = isDirectLiveMaster(url, response);
            const matches =
              direct &&
              isFreshLiveMaster(state.settings.verifiedMaster) &&
              (await pageVerified(url));
            if (stale()) return response;
            channelCheck = matches
              ? { path: Promise.resolve(url.pathname), expiresAt: Infinity }
              : startChannelCheck(direct ? url : undefined);
          }
          recordTracks(body, source, url.pathname);
          return response;
        }
        const signal = callerSignal ? AbortSignal.any([callerSignal, activeSignal]) : activeSignal;
        const master = await lookup(settings.channel, signal, (address, deadline) =>
          address.pathname === url.pathname
            ? fetchMaster(address, nativeFetch, deadline)
            : undefined,
        );
        if (stale() || !master || new URL(master.address).pathname !== url.pathname)
          return response;
        recordTracks(master.playlist, master.address, url.pathname);
        channelCheck = { path: Promise.resolve(url.pathname), expiresAt: Infinity };
        return replaceResponseBody(response, master.playlist, 'application/vnd.apple.mpegurl');
      }

      const masterPath = isLivePlaylist && settings.blockLiveAds && liveMediaPaths.get(path);
      if (!isVodPlaylist && !masterPath) return response;
      const preserveTimeline =
        separateAudioPaths.has(path) ||
        (source !== url.href && separateAudioPaths.has(mediaPath(new URL(source, entry))));
      const adResult = rewriteKickAds(body, source, KICK_AD_DOMAINS, preserveTimeline);
      if (adResult.playlist === body) return response;
      if (masterPath) {
        if (!channelCheck || Date.now() >= channelCheck.expiresAt)
          channelCheck = startChannelCheck();
        if ((await channelCheck.path) !== masterPath || stale()) return response;
      }
      const replacement = replaceResponseBody(
        response,
        adResult.playlist,
        'application/vnd.apple.mpegurl',
      );
      const segmentKey = (segment: BlockedAdSegment): string => {
        if (!isVodPlaylist) return segment.id;
        // Rendition paths differ across VOD quality switches, so deduplicate by timeline position.
        return `vod:${Math.round(segment.offset)}:${Math.round(segment.duration)}`;
      };
      const freshSegments = adResult.segments.filter(
        (segment) => !reportedIds.has(segmentKey(segment)),
      );

      if (freshSegments.length) {
        for (const segment of freshSegments) addBounded(reportedIds, segmentKey(segment), 4_096);
        if (
          freshSegments.length > 4_096 ||
          freshSegments.some(
            ({ id, offset }) =>
              !id || id.length > 2_048 || /[?#]/u.test(id) || !Number.isFinite(offset),
          )
        )
          return replacement;
        // Live gaps and unreached VOD mid-rolls do not save viewing time.
        const savedSec = isVodPlaylist
          ? freshSegments.reduce(
              (sum, segment) => sum + (segment.preroll ? segment.duration : 0),
              0,
            )
          : 0;
        scope.postMessage({
          name: KICK_WORKER_PROTOCOL,
          kind: isVodPlaylist ? 'vod' : 'live',
          channel: settings.channel,
          savedSec,
          ...(isVodPlaylist && areVodPrerolls(freshSegments) ? { preroll: true } : {}),
        });
      }

      return replacement;
    } catch {
      return response;
    }
  };

  scope.addEventListener('message', (event: MessageEvent<unknown>) => {
    const message = asRecord(event.data);
    if (message?.name === KICK_WORKER_PROTOCOL) {
      event.stopImmediatePropagation();
      if (!isValidSettings(message.settings)) return;
      if (message.routeChanged === true || message.settings.channel !== state.settings.channel) {
        liveMediaPaths.clear();
        separateAudioPaths.clear();
        reportedIds.clear();
      } else if (
        isFreshLiveMaster(message.settings.verifiedMaster) &&
        message.settings.blockLiveAds === state.settings.blockLiveAds &&
        message.settings.blockVodAds === state.settings.blockVodAds
      ) {
        // A page verification can arrive while the same player's master is in flight.
        state.settings = message.settings;
        void channelCheck?.verify?.();
        return;
      }
      state.settings = message.settings;
      channelCheck = undefined;
      cancellation.abort();
      cancellation = new AbortController();
      return;
    }

    if (!state.ready) {
      event.stopImmediatePropagation();
      pendingMessages.push({
        data: event.data,
        origin: event.origin,
        lastEventId: event.lastEventId,
        ports: [...event.ports],
      });
    }
  });

  const loadEntry = isModule
    ? () => import(/* @vite-ignore */ entry)
    : () => {
        scope.importScripts?.(entry);
      };

  Promise.resolve()
    .then(loadEntry)
    .then(() => {
      state.ready = true;
      for (const message of pendingMessages.splice(0)) {
        scope.dispatchEvent(new MessageEvent('message', message));
      }
    })
    .catch((error: unknown) => {
      if (!state.ready) scope.postMessage({ name: KICK_WORKER_PROTOCOL, entryFailed: true });
      pendingMessages
        .splice(0)
        .forEach((message) => message.ports?.forEach((port) => port.close()));
      setTimeout(() => {
        throw error;
      });
    });
}
