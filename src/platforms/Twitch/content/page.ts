import {
  extractGqlHeaders,
  headersWithoutDeviceId,
  isCsaiOrVodAdUrl,
  rewritePageTokenRequest,
  type GqlHeaders,
} from '../../../api/Twitch/gql.ts';
import { inspectGqlResponse } from '../../../api/Twitch/profile.ts';
import { addBounded, setBounded } from '../../../shared/bounded.ts';
import { createAdShield } from '../../../shared/overlay.ts';
import { readPauseHint } from '../../../shared/pause.ts';
import type { Activity } from '../../../shared/types.ts';
import { channelFromUrl } from '../channel.ts';
import { filterPlaylists, type Catalog } from '../playback/playback.ts';
import { startGapJumper } from '../player/continuity.ts';
import { PAGE_SENTINEL } from './compat.ts';
import { installHermesObserver } from './hermesHook.ts';
import { installWorkerHook } from './workerHook.ts';
import { installCsaiXhrBlocker } from './xhrBlock.ts';

declare const WORKER_SOURCE: string;

const pageScope = window as unknown as Record<symbol, boolean | undefined>;
const pageGuard = Symbol.for(PAGE_SENTINEL);

async function readBodyText(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<string | undefined> {
  if (typeof init?.body === 'string') return init.body;
  if (input instanceof Request) {
    try {
      return await input.clone().text();
    } catch {
      return;
    }
  }
}

function installTwitchPage(): void {
  const catalog: Catalog = new Map();
  const capturedHeaders: GqlHeaders = {};
  const rewrittenChannels = new Set<string>();
  const subscribedChannels = new Set<string>();
  const channelProfiles = new Map<string, { avatar?: string; displayName?: string }>();
  const shield = createAdShield({
    currentId: () => channelFromUrl(location.href),
    ttlMs: 12_000,
  });

  let whitelist = new Set<string>();
  let paused = readPauseHint() > 0;
  let recoveryChannel: string | undefined;
  let needsPostBreakCatchUp = false;
  let catchUpUntil = 0;

  const isBypassed = (channel: string) =>
    paused || whitelist.has(channel) || subscribedChannels.has(channel);
  const currentChannelBypassed = () => {
    if (paused) return true;
    const channel = channelFromUrl(location.href);
    return Boolean(channel && isBypassed(channel));
  };

  function reportAdBlocked(kind: 'csai'): void {
    if (currentChannelBypassed()) return;
    const id = channelFromUrl(location.href);
    window.postMessage(
      { twitchAdblockerAdBlocked: { kind, ...(id ? { id } : {}) } },
      location.origin,
    );
  }

  const hermes = installHermesObserver({
    getChannel: () => channelFromUrl(location.href),
    shouldTrack: (channel) => !isBypassed(channel) && rewrittenChannels.has(channel),
    onActivity: reportActivity,
  });

  function reportActivity(activity: Activity): void {
    if (activity.source && activity.source !== 'embed') hermes.clear(false);
    // Only schedule one-shot post-break live catch-up after delayed archive or blank fallbacks,
    // never during active playback or normal real-time live backups (seeking IVS causes buffering).
    if (
      activity.state === 'blocking' &&
      (activity.source === 'archive' || activity.source === 'blank')
    ) {
      recoveryChannel = activity.id;
      needsPostBreakCatchUp = true;
      catchUpUntil = 0;
    } else if (activity.state === 'idle' && activity.id === recoveryChannel) {
      if (needsPostBreakCatchUp) {
        catchUpUntil = Date.now() + 10_000;
        needsPostBreakCatchUp = false;
      }
    }
    shield.report(activity);
    window.postMessage({ twitchAdblockerActivity: activity }, location.origin);
  }

  const nativeFetch = window.fetch.bind(window);
  const xhr = installCsaiXhrBlocker({
    shouldBlock: (url) => isCsaiOrVodAdUrl(url, location.pathname) && !currentChannelBypassed(),
    onBlocked: () => reportAdBlocked('csai'),
  });

  const workerHook = installWorkerHook({
    workerSource: WORKER_SOURCE,
    nativeFetch,
    xhr,
    catalog,
    buildStateMessage: () => ({
      twitchAdblockerState: {
        paused,
        whitelist: [...new Set([...whitelist, ...subscribedChannels])],
        gqlHeaders: { ...capturedHeaders },
      },
    }),
    onActivity: reportActivity,
    onAdBlocked: reportAdBlocked,
  });

  function setSubscribed(channel: string, subscribed: boolean, notifyBridge = true): void {
    const had = subscribedChannels.has(channel);
    if (subscribed === had) {
      if (subscribed) addBounded(subscribedChannels, channel, 128, channelFromUrl(location.href));
      return;
    }
    if (subscribed) {
      addBounded(subscribedChannels, channel, 128, channelFromUrl(location.href));
      rewrittenChannels.delete(channel);
      hermes.clearIfChannel(channel, true);
      shield.report({ id: channel, state: 'idle' });
    } else {
      subscribedChannels.delete(channel);
    }
    workerHook.broadcastState();
    if (notifyBridge) {
      window.postMessage({ twitchAdblockerSubStatus: { channel, subscribed } }, location.origin);
    }
  }

  function processGqlPayload(payload: unknown): void {
    const activeChannel = channelFromUrl(location.href);
    for (const info of inspectGqlResponse(payload)) {
      if (info.avatar || info.displayName) {
        const prev = channelProfiles.get(info.channel);
        const avatar = info.avatar ?? prev?.avatar;
        const displayName = info.displayName ?? prev?.displayName;
        const next = {
          ...(avatar ? { avatar } : {}),
          ...(displayName ? { displayName } : {}),
        };
        setBounded(channelProfiles, info.channel, next, 128, activeChannel);
        if (next.avatar !== prev?.avatar || next.displayName !== prev?.displayName) {
          window.postMessage(
            { twitchAdblockerProfile: { channel: info.channel, ...next } },
            location.origin,
          );
        }
      }
      if (typeof info.subscribed === 'boolean') {
        setSubscribed(info.channel, info.subscribed);
      }
    }
  }

  function mergeCapturedHeaders(found: GqlHeaders): void {
    let changed = false;
    for (const [key, value] of Object.entries(found)) {
      if (value && capturedHeaders[key] !== value) {
        capturedHeaders[key] = value;
        changed = true;
      }
    }
    if (changed) workerHook.broadcastState();
  }

  const playlistFetch = filterPlaylists(nativeFetch, {
    catalog,
    isWhitelisted: isBypassed,
    isPaused: () => paused,
    getGqlHeaders: () => capturedHeaders,
    getPathname: () => location.pathname,
    onActivity: reportActivity,
    onAdBlocked: reportAdBlocked,
  });

  const RELEVANT_GQL_RESPONSE_RE =
    /ChannelShell|UseLive|VideoPlayer|PlaybackAccessToken|ChannelAvatar|ChannelRoot|UserProfile|subscriptionBenefit|profileImageURL/;

  function shouldObserveGqlRequest(bodyText?: string): boolean {
    return !bodyText || RELEVANT_GQL_RESPONSE_RE.test(bodyText);
  }

  function observeGqlResponse(response: Response, bodyText?: string): Response {
    if (!shouldObserveGqlRequest(bodyText)) return response;
    void response
      .clone()
      .json()
      .then(processGqlPayload)
      .catch(() => {});
    return response;
  }

  async function handleGqlFetch(
    parsed: URL,
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response | undefined> {
    if (parsed.hostname !== 'gql.twitch.tv') return;

    if (parsed.pathname === '/integrity') {
      const response = await nativeFetch(input, init);
      void response
        .clone()
        .json()
        .then((json: { token?: unknown }) => {
          if (typeof json?.token === 'string' && json.token) {
            mergeCapturedHeaders({ 'Client-Integrity': json.token });
          }
        })
        .catch(() => {});
      return response;
    }

    if (parsed.pathname !== '/gql') return;

    mergeCapturedHeaders(extractGqlHeaders(input, init));
    const text = await readBodyText(input, init);
    if (!text) return observeGqlResponse(await nativeFetch(input, init));

    const rewritten = rewritePageTokenRequest(text, isBypassed);
    if (!rewritten) return observeGqlResponse(await nativeFetch(input, init), text);

    const activeChannel = channelFromUrl(location.href);
    for (const channel of rewritten.channels) {
      addBounded(rewrittenChannels, channel, 64, activeChannel);
    }

    const headers = headersWithoutDeviceId(input, init);
    const response =
      input instanceof Request
        ? await nativeFetch(new Request(input, { ...init, headers, body: rewritten.body }))
        : await nativeFetch(input, { ...init, headers, body: rewritten.body });
    return observeGqlResponse(response, text);
  }

  window.fetch = async (input, init) => {
    const raw = input instanceof Request ? input.url : String(input);
    if (isCsaiOrVodAdUrl(raw, location.pathname) && !currentChannelBypassed()) {
      reportAdBlocked('csai');
      return new Response('', { status: 200 });
    }
    if (raw.includes('gql.twitch.tv') && URL.canParse(raw, location.href)) {
      const gqlResponse = await handleGqlFetch(new URL(raw, location.href), input, init);
      if (gqlResponse) return gqlResponse;
    }
    return playlistFetch(input, init);
  };

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin || !event.data) return;

    const domSub = event.data.twitchAdblockerDomSub;
    if (
      domSub &&
      typeof domSub === 'object' &&
      typeof domSub.channel === 'string' &&
      /^\w{1,25}$/.test(domSub.channel) &&
      typeof domSub.subscribed === 'boolean'
    ) {
      setSubscribed(domSub.channel.toLowerCase(), domSub.subscribed, false);
      return;
    }

    const incoming = event.data.twitchAdblockerSettings;
    if (!incoming || typeof incoming !== 'object') return;

    if (typeof incoming.indicator === 'boolean') {
      shield.setEnabled(incoming.indicator);
    }

    // Turning the video filter off stops it here too, and it can come back without a reload.
    const nextPaused = incoming.paused === true || incoming.stream === false;
    if (nextPaused !== paused) {
      paused = nextPaused;
      const current = channelFromUrl(location.href);
      if (paused) hermes.clear(false);
      if (paused && current) reportActivity({ id: current, state: 'idle' });
      workerHook.broadcastState();
    }

    if (Array.isArray(incoming.whitelist)) {
      whitelist = new Set(
        incoming.whitelist.filter((item: unknown): item is string => typeof item === 'string'),
      );
      const current = channelFromUrl(location.href);
      if (current && isBypassed(current)) hermes.clearIfChannel(current, true);
      workerHook.broadcastState();
    }
  });

  const stopGapJumper = startGapJumper({
    shouldCatchUp: () => {
      if (catchUpUntil <= Date.now()) return false;
      const channel = channelFromUrl(location.href);
      return Boolean(channel && channel === recoveryChannel && !isBypassed(channel));
    },
    onCatchUp: () => {
      catchUpUntil = 0;
    },
  });
  window.addEventListener('popstate', hermes.syncRoute);
  window.navigation?.addEventListener('currententrychange', hermes.syncRoute);
  window.addEventListener('pagehide', (event) => {
    // The browser may show a page it keeps in memory again, and then blocking has to go on.
    if (event.persisted) return;
    stopGapJumper();
    hermes.clear(false);
    workerHook.dispose();
  });
  window.postMessage({ twitchAdblockerGetSettings: true }, location.origin);
}

if (!pageScope[pageGuard]) {
  pageScope[pageGuard] = true;
  installTwitchPage();
}
