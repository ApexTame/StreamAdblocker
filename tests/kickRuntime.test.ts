import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createLiveAdSource } from '../src/api/Kick/liveSource.ts';
import { installKickPlaybackInterceptor } from '../src/platforms/Kick/playback/playbackInterceptor.ts';
import {
  KICK_WORKER_PROTOCOL,
  type KickWorkerReport,
  type KickWorkerSettings,
} from '../src/platforms/Kick/playback/types.ts';
import { startKickNativeBlocker } from '../src/platforms/Kick/player/nativeBlocker.ts';
import { watchReactComponents } from '../src/platforms/Kick/player/reactHook.ts';
import { installGlobals, mockBridge } from './browser.ts';

const vodMedia = 'https://stream.kick.com/media/hls/main.m3u8';
const preRoll =
  '#EXTM3U\n#EXTINF:3,\nhttps://doubleclick.net/ad.ts\n#EXTINF:4,\nprogram.ts\n#EXT-X-ENDLIST';
const entry = 'https://player.live-video.net/amazon-ivs-worker.js';
const active = { channel: 'demo', blockLiveAds: true, blockVodAds: true };
const paused = { ...active, blockLiveAds: false, blockVodAds: false };

async function startWorker(
  t: TestContext,
  request: typeof fetch,
  settings: KickWorkerSettings = active,
) {
  const worker = new EventTarget();
  const reports: KickWorkerReport[] = [];
  installGlobals(t, {
    __TA_KICK_INIT__: { entry, settings, isModule: false },
    addEventListener: worker.addEventListener.bind(worker),
    postMessage: (report: KickWorkerReport) => reports.push(report),
    fetch: request,
  });
  await import('../src/platforms/Kick/content/worker.ts?' + encodeURIComponent(t.name));
  const send = (data: unknown) => worker.dispatchEvent(new MessageEvent('message', { data }));
  return {
    read: async (url: string) => (await fetch(url)).text(),
    send,
    configure: (settings: typeof active, routeChanged = false) =>
      send({ name: KICK_WORKER_PROTOCOL, settings, routeChanged }),
    reports,
  };
}

const base = 'https://test.live-video.net/';
const master = base + 'demo.m3u8';
const media = base + 'main.m3u8';
const body = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000\nmain.m3u8?session=one';
const live = preRoll.replace('\n#EXT-X-ENDLIST', '');
const program = '#EXTM3U\n#EXTINF:4,\nprogram.ts';
const channelApi = 'https://kick.com/api/v2/channels/demo';
const channelData = () =>
  Response.json({ id: 1, user_id: 2, slug: 'demo', playback_url: master, livestream: {} });

const playlists = new Map([
  [master, body],
  [base + 'other.m3u8', body.replace('main', 'other-media')],
  [master + '?dirty', body.replace('#EXTM3U', '#EXTM3U\n#EXT-X-CUE-OUT:20')],
  [media + '?clean', program],
]);

async function startLiveWorker(
  t: TestContext,
  lookup: () => Response | Promise<Response> = channelData,
  settings: KickWorkerSettings = active,
) {
  const requests: string[] = [];
  const worker = await startWorker(
    t,
    async (input) => {
      const url = String(input);
      requests.push(url);
      return url === channelApi ? lookup() : new Response(playlists.get(url) ?? live);
    },
    settings,
  );
  return {
    ...worker,
    count: (url: string) => requests.filter((request) => request === url).length,
  };
}

test('live filtering follows only the channel master, including after replacement', async (t) => {
  const { read, reports, count } = await startLiveWorker(t);
  assert.equal(await read(base + 'other.m3u8'), body.replace('main', 'other-media'));
  assert.equal(await read(base + 'other-media.m3u8'), live);
  assert.equal(await read(master), body);
  assert.equal(count(master), 1);
  assert.match(await read(media + '?session=two'), /#EXT-X-GAP\nhttps:\/\/doubleclick.net\/ad.ts/u);
  assert.equal(reports.length, 1);
  assert.equal(reports[0]?.kind, 'live');
  assert.equal(reports[0]?.channel, 'demo');
  assert.equal(reports[0]?.preroll, undefined);
  const replacement = await read(master + '?dirty');
  assert.equal(replacement, body.replace('main.m3u8', base + 'main.m3u8'));
  assert.equal(count(master), 2);
});

test('a paused live master resumes filtering without a reload and forgets tracks on navigation', async (t) => {
  const { read, reports, configure, count } = await startLiveWorker(t, channelData, paused);

  assert.equal(await read(master), body);
  await read(base + 'other.m3u8');
  assert.equal(await read(media), live);
  assert.equal(count(channelApi), 0);
  configure(active);
  assert.match(await read(media), /#EXT-X-GAP/u);
  assert.equal(count(channelApi), 1);
  assert.equal(await read(base + 'other-media.m3u8'), live);
  configure(active, true);
  assert.equal(await read(media), live);
  assert.equal(reports.length, 1);
});

test('clean IVS playlists pass through while channel verification is pending', async (t) => {
  let confirm!: (response: Response) => void;
  const lookup = new Promise<Response>((resolve) => {
    confirm = resolve;
  });
  const { read, reports, count } = await startLiveWorker(t, () => lookup);
  assert.equal(await read(master), body);
  assert.equal(count(channelApi), 1);
  assert.equal(await read(media + '?clean'), program);
  const ad = read(media);
  confirm(channelData());
  assert.match(await ad, /#EXT-X-GAP/u);
  assert.equal(count(channelApi), 1);
  assert.equal(reports.length, 1);
});

test('late page verification releases waiting IVS media and cancels the duplicate lookup', async (t) => {
  const load = createLiveAdSource(async (url) =>
    String(url) === channelApi ? channelData() : new Response(body),
  );
  const verifiedMaster = (await load(active.channel, new AbortController().signal))?.verification;
  assert.ok(verifiedMaster);
  const lookups: AbortSignal[] = [];
  const { read, send, configure, reports } = await startWorker(t, async (input, init) => {
    if (input !== channelApi) return new Response(input === master ? body : live);
    const signal = init?.signal;
    assert.ok(signal);
    lookups.push(signal);
    return new Promise<Response>((resolve) => {
      signal.addEventListener('abort', () => resolve(new Response(null, { status: 503 })));
    });
  });
  const confirm = () =>
    send({ name: KICK_WORKER_PROTOCOL, settings: { ...active, verifiedMaster } });
  assert.equal(await read(master), body);
  const waiting = read(media);
  await setImmediate();
  confirm();
  assert.match(await waiting, /#EXT-X-GAP/u);
  assert.match(await read(media), /#EXT-X-GAP/u);
  assert.equal(lookups.length, 1);
  assert.equal(lookups[0]?.aborted, true);
  assert.equal(reports.length, 1);

  configure(active, true);
  await read(master);
  const stale = read(media);
  await setImmediate();
  confirm();
  configure(paused);
  assert.equal(await stale, live);
  assert.equal(lookups.length, 2);
  assert.equal(lookups[1]?.aborted, true);
  assert.equal(reports.length, 1);
});

test('the worker retries a failed live lookup and ignores a late result after pausing', async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const { read, configure, reports, count } = await startLiveWorker(t, () => {
    if (count(channelApi) === 1) return new Response(null, { status: 503 });
    if (count(channelApi) === 2) configure({ ...active, blockLiveAds: false });
    return channelData();
  });
  await read(master);
  assert.equal(await read(media), live);
  assert.equal(count(channelApi), 1);
  now += 31_000;
  assert.equal(await read(media), live);
  assert.equal(count(channelApi), 2);
  assert.equal(reports.length, 0);
  configure(active);
  assert.match(await read(media), /#EXT-X-GAP/u);
  assert.equal(reports.length, 1);
});

test('rewritten Kick playlists clone without reading the original response again', async (t) => {
  const source = new Response(preRoll);
  const metadata = { url: vodMedia, redirected: true, type: 'cors' };
  for (const [key, value] of Object.entries(metadata)) {
    Object.defineProperty(source, key, { value, configurable: true });
  }
  const { reports } = await startWorker(t, async () => source);
  const rewritten = await fetch(vodMedia);
  for (const key of Object.keys(metadata)) Reflect.deleteProperty(source, key);

  const copy = rewritten.clone();
  const nested = copy.clone();
  for (const response of [rewritten, copy, nested]) {
    const { url, redirected, type } = response;
    assert.deepEqual({ url, redirected, type }, metadata);
    assert.doesNotMatch(await response.text(), /doubleclick/u);
    assert.throws(() => response.clone(), TypeError);
  }
  assert.equal(reports.length, 1);
});

test('worker resets separate audio on navigation and discards delayed masters from the old route', async (t) => {
  const master = 'https://stream.kick.com/media/hls/master.m3u8';
  const tracks =
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,URI="audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=5000,AUDIO="audio"\nmain.m3u8';
  const late = new Response(tracks);
  const { read, configure, reports } = await startWorker(t, async (input) => {
    if (String(input) === master + '?late') return late;
    return new Response(String(input) === master ? tracks : preRoll);
  });
  await read(master);
  assert.match(await read(vodMedia), /#EXT-X-GAP/u);
  configure({ ...active, blockLiveAds: false });
  assert.match(await read(vodMedia), /#EXT-X-GAP/u);
  assert.equal(reports.length, 0);
  configure(active, true);
  assert.doesNotMatch(await read(vodMedia), /doubleclick/u);
  await read(master);
  t.mock.method(late, 'clone', () => {
    queueMicrotask(() => configure({ ...active, channel: 'next' }));
    return new Response(tracks);
  });
  assert.equal(await read(master + '?late'), tracks);
  const current = await read(vodMedia);
  assert.doesNotMatch(current, /doubleclick/u);
  assert.match(current, /program.ts/u);
  assert.deepEqual(
    reports.map((report) => report.channel),
    ['demo', 'next'],
  );
});

function postFromPage(page: EventTarget, data: unknown) {
  page.dispatchEvent(
    Object.assign(new Event('message'), { source: page, origin: location.origin, data }),
  );
}

async function startPage(t: TestContext, request: typeof fetch, send: (message: unknown) => void) {
  const location = new URL('https://kick.com/demo');
  const document = new EventTarget();
  const page = Object.assign(new EventTarget(), {
    location,
    document,
    fetch: request,
    localStorage: { getItem: () => String(Number.MAX_SAFE_INTEGER), setItem() {} },
    setTimeout: () => 1,
    clearTimeout() {},
    clearInterval() {},
    postMessage() {},
    Worker: class extends EventTarget {
      postMessage = send;
      terminate() {}
    },
  });
  t.after(() => {
    player.terminate();
    page.dispatchEvent(new Event('pagehide'));
  });
  installGlobals(t, {
    window: page,
    document,
    location,
    KICK_WORKER_SOURCE: '',
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
  });
  await import('../src/platforms/Kick/content/page.ts?' + encodeURIComponent(t.name));
  const player = new window.Worker(entry);
  return Object.assign(page, { player });
}

test('failed IVS imports release the page worker without forwarding the failure signal', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  installGlobals(t, {
    importScripts() {
      throw new Error('IVS import failed');
    },
  });
  const { reports } = await startWorker(t, async () => new Response());
  await setImmediate();
  assert.deepEqual(reports, [{ name: KICK_WORKER_PROTOCOL, entryFailed: true }]);
  assert.throws(() => t.mock.timers.tick(1), /IVS import failed/u);
  const send = t.mock.fn();
  const page = await startPage(t, fetch, send);
  const forward = t.mock.fn();
  page.player.addEventListener('message', forward);
  page.player.dispatchEvent(new MessageEvent('message', { data: reports[0]! }));
  postFromPage(page, { kickAdblockerSettings: { live: true, vod: true } });
  assert.equal(forward.mock.callCount(), 0);
  assert.equal(send.mock.callCount(), 0);
});

test('changing only the Kick notification keeps the same filled banner suppressed and counted once', async (t) => {
  const page = await startPage(t, fetch, () => {});
  const frames: FrameRequestCallback[] = [];
  installGlobals(t, {
    Element: class {},
    requestAnimationFrame: (callback: FrameRequestCallback) => frames.push(callback),
  });
  const props = { children: { props: { adUnitPath: '/banner', slotId: 'slot' } } };
  const boundary = {
    props,
    render: () => 'banner',
    forceUpdate() {
      this.render();
    },
  };
  const fiber = { type: class {}, memoizedProps: props, stateNode: boundary };
  Object.assign(page.document, { getElementById: () => null, __reactContainer$test: fiber });
  const filled = { getSlotElementId: () => 'slot', getResponseInformation: () => ({}) };
  Object.assign(page, { googletag: { pubads: () => ({ getSlots: () => [filled] }) } });
  const reports = t.mock.method(page, 'postMessage');
  const save = (indicator: boolean) =>
    postFromPage(page, { kickAdblockerSettings: { live: true, banners: true, indicator } });
  save(false);
  for (const frame of frames.splice(0)) frame(0);
  for (const indicator of [true, false]) {
    save(indicator);
    assert.equal(boundary.render(), null);
    for (const frame of frames.splice(0)) frame(0);
    await Promise.resolve();
    assert.deepEqual(
      reports.mock.calls.map((call) => call.arguments),
      [[{ kickAdblockerAdBlocked: { kind: 'banners', channel: 'demo' } }, location.origin]],
    );
  }
  postFromPage(page, { kickAdblockerSettings: { paused: true } });
  assert.equal(boundary.render(), 'banner');
});

test('an existing IVS worker reuses verification while fetching its own query and playlist', async (t) => {
  const address = master + '?session=one';
  const requested = master + '?session=two#player';
  const api = 'https://kick.com/api/v1/stream/42/playback';
  let lookups = 0;
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const { read, send } = await startWorker(
    t,
    async (input) => {
      if (String(input) === requested) {
        return Object.defineProperty((await pending).clone(), 'url', {
          value: master + '?session=two',
        });
      }
      if (String(input) === channelApi) {
        lookups++;
        return new Response(null, { status: 503 });
      }
      return new Response(live);
    },
    paused,
  );
  const messages: unknown[] = [];
  const page = await startPage(
    t,
    async (input) => {
      if (String(input) === api)
        return Response.json({
          video_session: { video_series: 'demo', video_stream_status: 'live' },
          playback_url: { live: '' },
        });
      if (String(input) === channelApi) {
        lookups++;
        return Response.json({
          id: 1,
          user_id: 2,
          slug: 'demo',
          livestream: {},
          playback_url: address,
        });
      }
      return new Response(body.replace('main', 'preview'));
    },
    (message) => {
      messages.push(message);
      send(message);
    },
  );
  const save = (paused: boolean) =>
    postFromPage(page, { kickAdblockerSettings: { live: true, vod: true, paused } });
  save(false);
  const loading = read(requested);
  assert.equal((await (await page.fetch(api)).json()).playback_url.live, address);
  assert.doesNotMatch(JSON.stringify(messages), /session=|m3u8|EXTM3U/u);
  finish(new Response(body));
  assert.equal(await loading, body);
  assert.match(await read(media), /#EXT-X-GAP/u);
  assert.equal(await read(base + 'preview.m3u8'), live);
  assert.equal(lookups, 1);
  save(true);
  save(false);
  assert.equal(await read(media), live);
  assert.equal(lookups, 2);
  await page.fetch(api);
  await read(requested);
  assert.match(await read(media), /#EXT-X-GAP/u);
  for (const path of ['/next', '/demo']) {
    page.location.pathname = path;
    page.dispatchEvent(new Event('popstate'));
  }
  await read(requested);
  assert.equal(await read(media), live);
  assert.equal(lookups, 3);
});

test('a new worker reuses only a fresh exact master and checks again after expiry', async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const load = createLiveAdSource(async (url) =>
    String(url) === channelApi ? channelData() : new Response(body),
  );
  const signal = new AbortController().signal;
  const verifiedMaster = (await load(active.channel, signal))?.verification;
  assert.ok(verifiedMaster);
  now += 29_000;
  assert.deepEqual((await load(active.channel, signal))?.verification, verifiedMaster);
  const { read, count } = await startLiveWorker(t, () => new Response(null, { status: 503 }), {
    ...active,
    verifiedMaster,
  });
  await read(master);
  assert.match(await read(media), /#EXT-X-GAP/u);
  assert.equal(count(channelApi), 0);
  now += 1000;
  await read(master);
  assert.equal(await read(media), live);
  assert.equal(count(channelApi), 1);
});

test('the worker verifies mismatches, redirects, dirty masters and invalid settings independently', async (t) => {
  const load = createLiveAdSource(async (url) =>
    String(url) === channelApi ? channelData() : new Response(body),
  );
  const hint = (await load(active.channel, new AbortController().signal))?.verification;
  assert.ok(hint);
  let lookups = 0;
  let redirected = false;
  let playlist = body;
  const { read, send } = await startWorker(t, async (input) => {
    if (String(input).startsWith('https://kick.com/api/')) {
      lookups++;
      return new Response(null, { status: 503 });
    }
    if (String(input) === media) return new Response(live);
    return Object.defineProperty(new Response(playlist), 'redirected', { value: redirected });
  });
  const verify = async (url: string, verifiedMaster: unknown = hint, channel = active.channel) => {
    const before = lookups;
    send({ name: KICK_WORKER_PROTOCOL, settings: { ...active, channel, verifiedMaster } });
    assert.equal(await read(url), playlist);
    assert.equal(lookups, before + 1);
    assert.equal(await read(media), live);
  };
  await verify(base + 'other.m3u8');
  await verify(master.replace('test.', 'other.'));
  await verify(master, hint, 'next');
  await verify(master, { ...hint, expiresAt: Number.MAX_SAFE_INTEGER });
  await verify(master, { ...hint, fingerprint: null });
  redirected = true;
  await verify(master);
  redirected = false;
  playlist = body.replace('#EXTM3U', '#EXTM3U\n#EXT-X-CUE-OUT:20');
  await verify(master);
});

test('a paused IVS worker resumes and respects later allow-list changes with 101 saved entries', async (t) => {
  const { read, send } = await startWorker(t, async () => new Response(preRoll), paused);
  const page = await startPage(t, fetch, send);
  const whitelist = Array.from({ length: 101 }, (_, i) => 'viewer' + i);
  const save = () =>
    postFromPage(page, { kickAdblockerSettings: { live: true, vod: true, whitelist } });
  assert.equal(await read(vodMedia), preRoll);
  save();
  assert.doesNotMatch(await read(vodMedia), /doubleclick/u);
  page.player.dispatchEvent(new Event('error'));
  postFromPage(page, { kickAdblockerSettings: { paused: true } });
  assert.equal(await read(vodMedia), preRoll);
  save();
  assert.doesNotMatch(await read(vodMedia), /doubleclick/u);
  whitelist[100] = 'demo';
  save();
  assert.equal(await read(vodMedia), preRoll);
  location.pathname = '/next';
  page.dispatchEvent(new Event('popstate'));
  assert.doesNotMatch(await read(vodMedia), /doubleclick/u);
});

test('Kick retries incomplete profiles and ignores late reports after navigation', async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const { messages, location, read, post } = mockBridge(t, 'https://kick.com/demo');
  let lookups = 0;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => (release = resolve));
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    lookups++;
    await pending;
    const slug = input.split('/').at(-1);
    return Response.json({
      id: 1,
      user_id: 2,
      slug,
      user: { username: slug, profile_pic: lookups === 2 ? '/images/user/avatar.webp' : null },
    });
  });
  await import('../src/platforms/Kick/content/bridge.ts');
  const full = read();
  assert.equal((await read({ quick: true })).profilePending, true);
  release();
  assert.equal((await full).displayName, 'demo');
  assert.equal((await read({ quick: true })).profilePending, undefined);
  assert.equal((await read()).avatar, undefined);
  assert.equal(lookups, 1);
  now += 31_000;
  assert.equal((await read()).avatar, 'https://kick.com/images/user/avatar.webp');
  assert.equal(lookups, 2);

  const ad = (kind: string, channel?: string, savedSec?: number) =>
    post({
      kickAdblockerAdBlocked: {
        kind,
        channel,
        ...(savedSec !== undefined ? { savedSec } : {}),
      },
    });
  location.pathname = '/next';
  ad('banners', 'demo');
  ad('endStream', 'demo');
  ad('endStream');
  assert.equal((await read()).blocked, 0);
  assert.equal((await read()).savedSec, 0);
  assert.equal(
    messages.some(({ delta }) => delta === 1),
    false,
  );
  // Banners never count as saved time, while endStream post-rolls and HLS activities carry known durations.
  ad('banners', 'next', 30);
  ad('endStream', 'next', 15);
  post({ kickAdblockerActivity: { id: 'next', state: 'blocking', source: 'vod', savedSec: 12.5 } });
  // Oversized savedSec (>1800s) is clamped instead of dropping the blocked report.
  post({
    kickAdblockerActivity: { id: 'next', state: 'blocking', source: 'vod', savedSec: 2_400 },
  });
  assert.deepEqual((await read()).kinds, { banners: 1, endStream: 1, vod: 2 });
  assert.equal((await read()).savedSec, 1_827.5);
  assert.deepEqual(
    messages.filter((m) => m.savedSec).map((m) => m.savedSec),
    [15, 12.5, 1_800],
  );
});

test('Kick extracts profiles and skips route and policy reads outside playback', async (t) => {
  const location = new URL('https://kick.com/demo');
  const pathname = t.mock.getter(location, 'pathname');
  const response = Response.json({ user: { username: 'Demo' } });
  const page = { location, fetch: async () => response } as unknown as Window;
  const profiles: string[] = [];
  installKickPlaybackInterceptor(page, {
    policy: () => assert.fail('Unexpected playback policy lookup'),
    signal: assert.fail,
    onVodBlocked: assert.fail,
    onProfile: (profile) => profiles.push(profile.channel),
  });

  for (const url of [
    channelApi,
    channelApi.replace('demo', '%E0'),
    channelApi.replace('demo', 'n%65xt'),
    channelApi + '/messages',
    'https://example.org/playback/event',
  ]) {
    assert.equal(await page.fetch(url), response);
  }
  await setImmediate();
  assert.deepEqual(profiles, ['demo', 'next']);
  assert.equal(pathname.mock.callCount(), 0);
});

test('Kick VOD interceptor and native ad player report known ad durations without guessing', async (t) => {
  const manifestUrl = 'https://web.kick.com/api/v1/stream/manifest.m3u8?init=tok';
  const variantUrl =
    'https://d26yk4zpyhjeeq.cloudfront.net/v1/manifest/abc123/production-kick-vod/sess-1/0.m3u8';
  const cleanMaster = 'https://stream.kick.com/0ad6/ivs/v1/999/2026/media/hls/master.m3u8';
  const playbackUrl = 'https://web.kick.com/api/v1/stream/42/playback';
  const vodReports: Array<[string, number, boolean]> = [];
  let midroll = true;

  const page = {
    location: new URL('https://kick.com/demo/videos/vid-2'),
    fetch: async (input: RequestInfo | URL) => {
      const href = String(input);
      if (href === playbackUrl) {
        return Response.json({
          video_session: { video_series: 'demo', video_stream_status: 'vod', video_id: 'vid-2' },
          playback_url: {
            vod: manifestUrl,
            thumbnail: '',
            imasdk: 'https://imasdk.googleapis.com',
          },
        });
      }
      if (href === manifestUrl) {
        return new Response(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000\n${variantUrl}`);
      }
      if (href === variantUrl) {
        return new Response(
          [
            '#EXTM3U',
            '#EXT-X-VERSION:3',
            '#EXTINF:4.5,',
            '../../../../segment/abc123/production-kick-vod/sess-1/0/0',
            '#EXTINF:3.5,',
            '../../../../segment/abc123/production-kick-vod/sess-1/0/1',
            '#EXTINF:12.5,',
            'https://stream.kick.com/0ad6/ivs/v1/999/2026/media/hls/1080p60/0.ts',
            // Unreached VOD mid-roll after content must not be credited upfront.
            ...(midroll
              ? ['#EXTINF:30.0,', '../../../../segment/abc123/production-kick-vod/sess-1/0/2']
              : []),
          ].join('\n'),
        );
      }
      return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000\n1080p.m3u8');
    },
  } as unknown as Window;

  const controller = new AbortController();
  installKickPlaybackInterceptor(page, {
    policy: () => ({ live: true, vod: true, endStream: true, banners: true }),
    signal: () => controller.signal,
    onVodBlocked: (...report) => vodReports.push(report),
  });

  const rewritten = (await (await page.fetch(playbackUrl)).json()) as {
    playback_url: { vod: string };
  };
  assert.equal(rewritten.playback_url.vod, cleanMaster);
  assert.deepEqual(vodReports, [['demo', 8, false]]);
  // A known clean source is used at once, and the replaced playlist is checked afterwards.
  midroll = false;
  await page.fetch(playbackUrl);
  await setImmediate();
  assert.deepEqual(vodReports.at(-1), ['demo', 8, true]);

  // Worker VOD quality switch (rendition 0 -> rendition 1) must not recount the same ad segments.
  const baseVod =
    'https://d26yk4zpyhjeeq.cloudfront.net/v1/manifest/abc123/production-kick-vod/sess-1/';
  const makeVodVariant = (rendition: number) =>
    [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXTINF:5.0,',
      `../../../../segment/abc123/production-kick-vod/sess-1/${rendition}/0?part=1`,
      '#EXTINF:5.0,',
      `../../../../segment/abc123/production-kick-vod/sess-1/${rendition}/0?part=2`,
      '#EXTINF:12.0,',
      `https://stream.kick.com/0ad6/ivs/v1/999/2026/media/hls/${rendition}/0.ts`,
    ].join('\n');
  const vodWorker = await startWorker(t, async (input) => {
    const href = String(input);
    return new Response(makeVodVariant(href.endsWith('/1.m3u8') ? 1 : 0));
  });
  await vodWorker.read(baseVod + '0.m3u8');
  await vodWorker.read(baseVod + '1.m3u8');
  assert.equal(vodWorker.reports.length, 1);
  assert.equal(vodWorker.reports[0]?.savedSec, 10);
  assert.equal(vodWorker.reports[0]?.preroll, true);

  // Native ad player teardown reports remaining seconds from active manager and caps outliers.
  const nativeReports: Array<[string, string, string | undefined, number | undefined]> = [];
  let destroyed = 0;
  const manager = (remaining: number) => ({
    current: {
      destroy: () => {
        destroyed++;
      },
      getRemainingTime: () => remaining,
      setVolume() {},
    },
  });
  const fiber = {
    type: (props: { enabled: boolean }) => props.enabled,
    memoizedProps: {
      config: { position: 'preroll', contentType: 'live', targeting: { creator_name: 'demo' } },
      enabled: true,
      contentVolume: 1,
      controlLabels: {},
    },
    memoizedState: {
      memoizedState: manager(22.5),
      next: { memoizedState: manager(900), next: null },
    },
    stateNode: null,
    child: null,
    sibling: null,
  };
  const doc = Object.assign(new EventTarget(), {
    hidden: false,
    getElementById: () => null,
    __reactContainer$test: {
      stateNode: {
        current: { child: fiber, sibling: null, memoizedProps: null, type: null, stateNode: null },
      },
    },
    documentElement: {},
  });
  const nativePage = {
    location: new URL('https://kick.com/demo'),
    document: doc,
  } as unknown as Window;
  const rafQueue: FrameRequestCallback[] = [];
  installGlobals(t, {
    Element: class {},
    window: { setTimeout, clearTimeout },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: (callback: FrameRequestCallback) => rafQueue.push(callback),
    cancelAnimationFrame() {},
  });
  const blocker = startKickNativeBlocker(
    nativePage,
    () => ({ live: true, vod: true, endStream: true, banners: true }),
    (kind, channel, adType, savedSec) => nativeReports.push([kind, channel, adType, savedSec]),
  );
  for (const callback of rafQueue.splice(0)) callback(0);
  blocker.dispose();
  assert.equal(destroyed, 2);
  assert.deepEqual(nativeReports, [['live', 'demo', 'preroll', 622.5]]);
});

test('Kick skips only the current chat message list and rescans its siblings after navigation', (t) => {
  const first = {};
  const second = {};
  let messages: object | null = first;
  const firstRow = { type: function FirstRow() {} };
  const secondRow = { type: function SecondRow() {} };
  const player = { type: 'video' };
  const right = { type: 'div', stateNode: second, child: secondRow, sibling: player };
  const left = { type: 'div', stateNode: first, child: firstRow, sibling: right };
  const doc = {
    getElementById: (id: string) => (id === 'chatroom-messages' ? messages : null),
    __reactContainer$test: { stateNode: { current: { child: left } } },
  } as unknown as Document;
  let scan!: FrameRequestCallback;
  installGlobals(t, {
    Element: class {},
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      scan = callback;
      return 1;
    },
  });
  const mounted = new Set<unknown>();
  const stop = watchReactComponents({
    document: doc,
    identify: (fiber) => ({ key: 'match', data: fiber.type }),
    hook: (_fiber, type) => {
      mounted.add(type);
      return () => mounted.delete(type);
    },
  });
  scan(0);
  assert.deepEqual(mounted, new Set([player.type, secondRow.type]));
  messages = second;
  scan(1);
  assert.deepEqual(mounted, new Set([player.type, firstRow.type]));
  messages = null;
  scan(2);
  assert.deepEqual(mounted, new Set([player.type, firstRow.type, secondRow.type]));
  stop();
  assert.equal(mounted.size, 0);
});
