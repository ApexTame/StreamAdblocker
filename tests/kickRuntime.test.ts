import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { installKickPlaybackInterceptor } from '../src/platforms/Kick/playback/playbackInterceptor.ts';
import {
  KICK_WORKER_PROTOCOL,
  type KickWorkerReport,
} from '../src/platforms/Kick/playback/types.ts';
import { startKickNativeBlocker } from '../src/platforms/Kick/player/nativeBlocker.ts';
import { installGlobals, mockBridge } from './browser.ts';

const vodMedia = 'https://stream.kick.com/media/hls/main.m3u8';
const preRoll =
  '#EXTM3U\n#EXTINF:3,\nhttps://doubleclick.net/ad.ts\n#EXTINF:4,\nprogram.ts\n#EXT-X-ENDLIST';
const entry = 'https://player.live-video.net/amazon-ivs-worker.js';
const active = { channel: 'demo', blockLiveAds: true, blockVodAds: true };
const paused = { ...active, blockLiveAds: false, blockVodAds: false };

async function startWorker(t: TestContext, request: typeof fetch, settings = active) {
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
  settings = active,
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

test('a paused IVS worker resumes and respects later allow-list changes with 101 saved entries', async (t) => {
  const location = new URL('https://kick.com/demo');
  const { read, send } = await startWorker(t, async () => new Response(preRoll), paused);
  const document = new EventTarget();
  const page = Object.assign(new EventTarget(), {
    location,
    document,
    fetch,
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
  await import('../src/platforms/Kick/content/page.ts');
  const player = new window.Worker(entry);
  try {
    const whitelist = Array.from({ length: 101 }, (_, i) => 'viewer' + i);
    const save = () =>
      postFromPage(page, { kickAdblockerSettings: { live: true, vod: true, whitelist } });
    assert.equal(await read(vodMedia), preRoll);
    save();
    assert.doesNotMatch(await read(vodMedia), /doubleclick/u);
    whitelist[100] = 'demo';
    save();
    assert.equal(await read(vodMedia), preRoll);
    location.pathname = '/next';
    page.dispatchEvent(new Event('popstate'));
    assert.doesNotMatch(await read(vodMedia), /doubleclick/u);
  } finally {
    player.terminate();
    page.dispatchEvent(new Event('pagehide'));
  }
});

test('Kick retries incomplete profiles and ignores late reports after navigation', async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const { messages, location, read, post } = mockBridge(t, 'https://kick.com/demo');
  let lookups = 0;
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    lookups++;
    const slug = input.split('/').at(-1);
    return Response.json({
      id: 1,
      user_id: 2,
      slug,
      user: { username: slug, profile_pic: lookups === 2 ? '/images/user/avatar.webp' : null },
    });
  });
  await import('../src/platforms/Kick/content/bridge.ts');
  assert.equal((await read()).displayName, 'demo');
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
      `../../../../segment/abc123/production-kick-vod/sess-1/${rendition}/0`,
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
  assert.equal(vodWorker.reports[0]?.segments[0]?.preroll, true);
  assert.equal(vodWorker.reports[0]?.preroll, true);

  // Native ad player teardown reports remaining seconds from active manager and caps outliers.
  const nativeReports: Array<[string, string, string | undefined, number | undefined]> = [];
  let destroyed = 0;
  const fiber = {
    type: (props: { enabled: boolean }) => props.enabled,
    memoizedProps: {
      config: { position: 'preroll', contentType: 'live', targeting: { creator_name: 'demo' } },
      enabled: true,
      contentVolume: 1,
      controlLabels: {},
    },
    memoizedState: {
      memoizedState: {
        current: {
          destroy: () => {
            destroyed++;
          },
          getRemainingTime: () => 22.5,
          setVolume() {},
        },
      },
      next: null,
    },
    stateNode: null,
    child: null,
    sibling: null,
  };
  const doc = Object.assign(new EventTarget(), {
    hidden: false,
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
  assert.equal(destroyed, 1);
  assert.deepEqual(nativeReports, [['live', 'demo', 'preroll', 22.5]]);
});
