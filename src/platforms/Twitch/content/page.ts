import {
  extractGqlHeaders,
  headersWithoutDeviceId,
  isCsaiOrVodAd,
  rewritePageTokenRequest,
  VOD_PATH,
  type GqlHeaders,
} from '../../../api/Twitch/gql.ts';
import { inspectGqlResponse } from '../../../api/Twitch/profile.ts';
import { addBounded, setBounded } from '../../../shared/bounded.ts';
import { createPageSettingsReader } from '../../../shared/pageSettings.ts';
import { createPlayerNotification } from '../../../shared/playerNotification.ts';
import { readPauseHint } from '../../../shared/pause.ts';
import { isRecord } from '../../../shared/record.ts';
import type { Activity } from '../../../shared/types.ts';
import { channelFromUrl, isChannelName } from '../channel.ts';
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
  if (init?.body != null) return typeof init.body === 'string' ? init.body : undefined;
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
  const playbackPolicies = new Map<string, boolean>();
  const channelProfiles = new Map<string, { avatar?: string; displayName?: string }>();
  const notification = createPlayerNotification({
    currentId: () => channelFromUrl(location.href),
    ttlMs: 12_000,
  });

  let whitelist = new Set<string>();
  let paused = readPauseHint() > 0;
  let revision = 0;
  let route = channelFromUrl(location.href);
  let bypass = paused;
  let catchUp: { channel: string; until?: number } | undefined;
  let hermesOverlapDebt: { channel: string; sec: number } | undefined;

  const isBypassed = (channel: string) =>
    paused || whitelist.has(channel) || subscribedChannels.has(channel);
  function playbackBypassed(channel: string): boolean {
    const allowed = isBypassed(channel);
    if (!playbackPolicies.has(channel)) setBounded(playbackPolicies, channel, allowed, 160, route);
    return allowed;
  }
  const currentChannelBypassed = () => {
    if (paused) return true;
    if (!whitelist.size && !subscribedChannels.size) return false;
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

  const clearHermes = installHermesObserver({
    getChannel: () => channelFromUrl(location.href),
    shouldTrack: (channel) => !isBypassed(channel) && rewrittenChannels.has(channel),
    onActivity: reportActivity,
  });

  function reportActivity(activity: Activity): void {
    if (
      activity.id !== channelFromUrl(location.href) ||
      (activity.state === 'blocking' && isBypassed(activity.id))
    )
      return;
    let outgoing = activity;
    if (activity.source && activity.source !== 'embed') {
      const alreadyCredited = clearHermes();
      if (alreadyCredited > 0) {
        hermesOverlapDebt = {
          channel: activity.id,
          sec:
            (hermesOverlapDebt?.channel === activity.id ? hermesOverlapDebt.sec : 0) +
            alreadyCredited,
        };
      }
      if (
        activity.savedSec &&
        activity.savedSec > 0 &&
        hermesOverlapDebt?.channel === activity.id &&
        hermesOverlapDebt.sec > 0
      ) {
        const overlap = Math.min(activity.savedSec, hermesOverlapDebt.sec);
        hermesOverlapDebt.sec -= overlap;
        const remaining = activity.savedSec - overlap;
        outgoing = { ...activity };
        if (remaining > 0) outgoing.savedSec = remaining;
        else delete outgoing.savedSec;
      }
    } else if (activity.state === 'idle' && hermesOverlapDebt?.channel === activity.id) {
      hermesOverlapDebt = undefined;
    }
    // Seeking IVS during real-time playback can cause buffering.
    if (
      outgoing.state === 'blocking' &&
      (outgoing.source === 'archive' || outgoing.source === 'blank')
    ) {
      catchUp = { channel: outgoing.id };
    } else if (outgoing.state === 'idle' && catchUp?.channel === outgoing.id) {
      catchUp.until ??= Date.now() + 10_000;
    }
    notification.report(outgoing);
    window.postMessage({ twitchAdblockerActivity: outgoing }, location.origin);
  }

  const nativeFetch = window.fetch.bind(window);
  const getPathname = () => location.pathname;
  const xhr = installCsaiXhrBlocker({
    shouldBlock: (host) => isCsaiOrVodAd(host, getPathname) && !currentChannelBypassed(),
    onBlocked: () => reportAdBlocked('csai'),
  });

  const workerHook = installWorkerHook({
    workerSource: WORKER_SOURCE,
    nativeFetch,
    xhr,
    catalog,
    headers: capturedHeaders,
    isBypassed: playbackBypassed,
    getState: () => ({
      bypass: currentChannelBypassed(),
      vod: VOD_PATH.test(location.pathname),
      revision,
    }),
    onActivity: reportActivity,
    onAdBlocked: reportAdBlocked,
  });

  function syncPolicy() {
    const nextRoute = channelFromUrl(location.href);
    const nextBypass = currentChannelBypassed();
    const changed = route !== nextRoute || bypass !== nextBypass;
    if (changed) {
      revision++;
      playbackPolicies.clear();
      playlistFetch.reset();
      route = nextRoute;
      bypass = nextBypass;
      catchUp = undefined;
      hermesOverlapDebt = undefined;
      clearHermes();
      notification.clear();
      if (bypass && route) reportActivity({ id: route, state: 'idle' });
    } else {
      for (const [channel, previous] of playbackPolicies) {
        const allowed = isBypassed(channel);
        if (allowed === previous) continue;
        playbackPolicies.set(channel, allowed);
        playlistFetch.reset(channel);
        workerHook.updatePolicy(channel, allowed);
      }
    }
    workerHook.broadcastState();
  }

  function setSubscribed(channel: string, subscribed: boolean, notifyBridge = true): void {
    if (subscribed) {
      const known = subscribedChannels.has(channel);
      addBounded(subscribedChannels, channel, 128, channelFromUrl(location.href));
      if (known) return;
      rewrittenChannels.delete(channel);
    } else if (!subscribedChannels.delete(channel)) return;
    syncPolicy();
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
    isWhitelisted: playbackBypassed,
    isPaused: () => paused,
    getChannel: () => channelFromUrl(location.href),
    isCurrentChannel: (channel) => channel === channelFromUrl(location.href),
    getGqlHeaders: () => capturedHeaders,
    getPathname,
    onActivity: reportActivity,
    onAdBlocked: reportAdBlocked,
  });

  const RELEVANT_GQL_RESPONSE_RE =
    /ChannelShell|UseLive|VideoPlayer|PlaybackAccessToken|ChannelAvatar|ChannelRoot|UserProfile|subscriptionBenefit|profileImageURL/;

  function observeGqlResponse(response: Response, bodyText?: string): Response {
    if (bodyText && !RELEVANT_GQL_RESPONSE_RE.test(bodyText)) return response;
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

    // Firefox before 147 has no event for in-page navigation, but a new page starts with a query.
    if (!window.navigation && route !== channelFromUrl(location.href)) syncPolicy();

    const signal =
      init?.signal === undefined && input instanceof Request ? input.signal : init?.signal;
    if (signal?.aborted) return nativeFetch(input, init);
    mergeCapturedHeaders(extractGqlHeaders(input, init));
    const text = await readBodyText(input, init);
    // The caller can cancel and reuse init while the body is read. Check before enabling Hermes.
    signal?.throwIfAborted();
    const rewritten = text && rewritePageTokenRequest(text, isBypassed);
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
    if (raw.includes('gql.twitch.tv') && URL.canParse(raw, location.href)) {
      const gqlResponse = await handleGqlFetch(new URL(raw, location.href), input, init);
      if (gqlResponse) return gqlResponse;
    }
    return playlistFetch(input, init);
  };

  const settings = createPageSettingsReader(
    { twitchAdblockerGetSettings: true },
    isChannelName,
    'indicator',
    'stream',
  );
  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin || !isRecord(event.data))
      return;

    const domSub = event.data.twitchAdblockerDomSub;
    if (
      isRecord(domSub) &&
      isChannelName(domSub.channel) &&
      typeof domSub.subscribed === 'boolean'
    ) {
      setSubscribed(domSub.channel.toLowerCase(), domSub.subscribed, false);
      return;
    }

    const incoming = settings.read(event.data.twitchAdblockerSettings);
    if (!incoming) return;

    paused = incoming.paused || !incoming.stream;
    if (incoming.whitelist) {
      whitelist = new Set(incoming.whitelist.map((channel) => channel.toLowerCase()));
    }
    syncPolicy();
    notification.setEnabled(incoming.indicator);
  });

  const stopGapJumper = startGapJumper({
    isBypassed: currentChannelBypassed,
    shouldCatchUp: () =>
      !!catchUp?.until &&
      catchUp.until > Date.now() &&
      catchUp.channel === channelFromUrl(location.href),
    onCatchUp: () => {
      catchUp = undefined;
    },
  });
  window.addEventListener('popstate', syncPolicy);
  window.navigation?.addEventListener('currententrychange', syncPolicy);
  window.addEventListener('pagehide', (event) => {
    // The browser may show a page it keeps in memory again, and then blocking has to go on.
    if (event.persisted) return;
    stopGapJumper();
    playlistFetch.reset();
    clearHermes();
    workerHook.dispose();
  });
  settings.requestFull();
}

if (!pageScope[pageGuard]) {
  pageScope[pageGuard] = true;
  installTwitchPage();
}
