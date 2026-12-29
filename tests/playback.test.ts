import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  extractGqlHeaders,
  headersWithoutDeviceId,
  isCsaiOrVodAdUrl,
  rewritePageTokenRequest,
} from '../src/api/Twitch/gql.ts';
import { isHermesHost, parseCommercialEvent } from '../src/api/Twitch/hermes.ts';
import { fetchTwitchChannelProfile, inspectGqlResponse } from '../src/api/Twitch/profile.ts';
import { createBackupPool } from '../src/platforms/Twitch/playback/backups.ts';
import { blankSegmentResponse } from '../src/platforms/Twitch/playback/blank.ts';
import {
  archiveWindow,
  blankAdSegments,
  detectAds,
  isCleanBackup,
  playlistKey,
  resolveMedia,
  streamFromUrl,
} from '../src/platforms/Twitch/playback/hls.ts';
import { filterPlaylists } from '../src/platforms/Twitch/playback/playback.ts';
import { isActivity, type Activity } from '../src/shared/types.ts';

const origin = 'https://usher.ttvnw.net/api/v2/channel/hls/';
const cdn = 'https://test.playlist.ttvnw.net/v1/playlist/';
const master = origin + 'demo.m3u8?token=private&sig=private&parent_domains=twitch.tv';
const media = cdn + 'native.m3u8';
const target = { url: media, codec: 'avc', height: 1080, fps: 60, group: '1080p60' };
const hd = { id: 'site@android', playerType: 'site', platform: 'android', hd: true };
const bridge = {
  id: 'picture-by-picture@web',
  playerType: 'picture-by-picture',
  platform: 'web',
  hd: false,
};

const vodToken = { data: { videoPlaybackAccessToken: { value: 'vodtok', signature: 'vodsig' } } };

function recordings(available: boolean) {
  const edges = available ? [{ node: { id: '999', status: 'RECORDING' } }] : [];
  return { data: { user: { videos: { edges } } } };
}

function tokenResponse(variables: { playerType: string; platform: string; isVod?: boolean }) {
  if (variables.isVod) return Response.json(vodToken);
  const { playerType, platform } = variables;
  return Response.json({
    data: {
      streamPlaybackAccessToken: {
        value: JSON.stringify({ player_type: playerType }),
        signature: 'sig-' + playerType + '-' + platform,
      },
    },
  });
}

const playlist = (name: string) =>
  '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1920x1080,CODECS="avc1.4d40",FRAME-RATE=60\n' +
  cdn +
  name +
  '.m3u8';
const windowAt = (n: number, title = 'live') =>
  `#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:${n}\n#EXTINF:2,${title}\nhttps://test.ttvnw.net/${n}.ts`;
const ad = (n: number) => windowAt(n, 'Amazon|ad-' + n);

function fixture(firstMaster = playlist('backup1')) {
  const events: Activity[] = [];
  const backupRequests: string[] = [];
  const nativeSegments: string[] = [];
  const state = {
    native: windowAt(10) as string | Promise<string>,
    backupBody: (name: string, signal?: AbortSignal | null): string | Promise<string> => {
      signal?.throwIfAborted();
      return windowAt(name === 'backup1' ? 11 : 12);
    },
    archiveAvailable: false,
    archiveRequests: 0,
    archiveBody: [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-PLAYLIST-TYPE:EVENT',
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-TWITCH-ELAPSED-SECS:0.000',
      '#EXTINF:10.000,',
      '0.ts',
      '#EXTINF:10.000,',
      '1.ts',
      '#EXTINF:10.000,',
      '2.ts',
    ].join('\n'),
    whitelisted: false,
    paused: false,
  };

  const fetch = filterPlaylists(
    async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 'gql.twitch.tv') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.query?.includes('videos(')) {
          state.archiveRequests++;
          return Response.json(recordings(state.archiveAvailable));
        }
        return tokenResponse(body.variables);
      }
      if (url.hostname === 'usher.ttvnw.net') {
        if (url.pathname.startsWith('/vod/')) return new Response(playlist('archive'));
        const sig = url.searchParams.get('sig') ?? '';
        if (sig === 'sig-site-android') return new Response(firstMaster);
        if (sig === 'sig-embed-web') return new Response(playlist('backup2'));
        return new Response(playlist('native'));
      }
      if (url.href.startsWith(media)) return new Response(await state.native);
      if (url.href.startsWith(cdn + 'archive')) return new Response(state.archiveBody);
      if (url.href.startsWith(cdn + 'backup')) {
        const name = url.pathname.split('/').at(-1)!.split('.')[0]!;
        backupRequests.push(name);
        return new Response(await state.backupBody(name, init?.signal));
      }
      if (url.pathname.endsWith('.ts') || url.hostname === 'edge.ads.twitch.tv') {
        nativeSegments.push(url.pathname);
        return new Response('native');
      }
      return new Response('not found', { status: 404 });
    },
    {
      isWhitelisted: () => state.whitelisted,
      isPaused: () => state.paused,
      getGqlHeaders: () => ({ Authorization: 'OAuth test-token' }),
      candidates: [hd, { id: 'embed@web', playerType: 'embed', platform: 'web', hd: true }],
      onActivity: (event) => events.push(event),
    },
  );

  return {
    fetch,
    state,
    events,
    backupRequests,
    nativeSegments,
    poll: async () => (await fetch(media)).text(),
  };
}

test('three ads, a clean gap, and a dirty backup all stay clean and return to idle', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 10_000 });
  const { fetch, state, events, poll, backupRequests } = fixture();
  await fetch(master);
  assert.equal(await poll(), windowAt(10));

  state.native = ad(11);
  assert.equal(await poll(), windowAt(11));
  assert.equal(events.at(-1)?.state, 'blocking');
  assert.equal(events.at(-1)?.source, 'backup');

  t.mock.timers.tick(2_000);
  state.native = windowAt(12);
  assert.equal(await poll(), windowAt(12));
  assert.equal(events.at(-1)?.state, 'blocking');

  backupRequests.length = 0;
  state.native = ad(13);
  state.backupBody = (name) => (name === 'backup1' ? ad(13) : windowAt(13));
  assert.equal(await poll(), windowAt(13));
  assert.deepEqual(backupRequests, ['backup1', 'backup2']);

  fetch.reset('preview');
  backupRequests.length = 0;
  state.native = ad(14);
  state.backupBody = () => windowAt(14);
  assert.equal(await poll(), windowAt(14));
  assert.deepEqual(backupRequests, ['backup2']);

  for (const [index, advance] of [2000, 2000, 1999, 1].entries()) {
    t.mock.timers.tick(advance);
    state.native = windowAt(15 + index);
    assert.equal(await poll(), state.native);
    assert.equal(events.at(-1)?.state, index === 3 ? 'idle' : 'blocking');
  }
  assert.equal(events.filter((event) => event.state === 'idle').length, 1);
});

test('an untrusted HD segment disqualifies only that candidate', async () => {
  const { fetch, state, events, poll, backupRequests } = fixture();
  state.native = ad(11);
  state.backupBody = (name) =>
    name === 'backup1' ? windowAt(11).replace('test.ttvnw.net', 'foreign.example') : windowAt(12);
  await fetch(master);
  assert.equal(await poll(), windowAt(12));
  assert.ok(backupRequests.includes('backup1'));
  assert.equal(events.at(-1)?.source, 'backup');
});

test('ad prefetches and partial segments are removed before the first full ad segment', async () => {
  const { fetch, state, events, poll, backupRequests } = fixture();
  await fetch(master);
  const live = [
    windowAt(10),
    '#EXT-X-PART:DURATION=0.5,URI="https://test.ttvnw.net/live/part.m4s"',
    '#EXT-X-TWITCH-PREFETCH:https://test.ttvnw.net/live/11.ts?next=/stitched/preview',
  ].join('\n');
  const hints = [
    '#EXT-X-TWITCH-PREFETCH:https://test.ttvnw.net/adsquared/11.ts',
    '#EXT-X-PART:DURATION=0.5,URI="/stitched-ad/part.m4s"',
    '#EXT-X-PRELOAD-HINT:TYPE=PART,URI="stitched/next.m4s"',
  ].join('\n');
  state.native = live + '\n' + hints;
  assert.equal(await poll(), live);
  assert.deepEqual(backupRequests, []);
  assert.equal(events.length, 0);

  state.native = ad(11);
  state.backupBody = () => live + '\n' + hints;
  assert.equal(await poll(), live);
  assert.equal(events.at(-1)?.source, 'backup');
});

test('an unconfirmed prefetch during a blank fallback cannot blank the returning live stream', async () => {
  const { fetch, state, poll, events } = fixture();
  await fetch(master);
  const next = 'https://test.ttvnw.net/12.ts';
  state.native = ad(11) + '\n#EXT-X-TWITCH-PREFETCH:' + next;
  state.backupBody = () => ad(11);
  assert.doesNotMatch(await poll(), /PREFETCH/);
  assert.equal(events.at(-1)?.source, 'blank');
  state.native = windowAt(12);
  assert.equal(await poll(), state.native);
  assert.equal(await (await fetch(next)).text(), 'native');
});

test('opaque hints wait for live media after a discontinuity on native and backup streams', async () => {
  const { fetch, state, poll, events } = fixture();
  await fetch(master);
  const boundary = windowAt(10) + '\n#EXT-X-DISCONTINUITY';
  const hint = '\n#EXT-X-TWITCH-PREFETCH:https://test.ttvnw.net/opaque.ts';
  state.native = boundary + hint;
  assert.equal(await poll(), boundary);
  assert.equal(events.length, 0);
  state.native = boundary.replace('#EXTM3U', '#EXTM3U\n#EXT-X-DATERANGE:ID="stitched-ad-1"') + hint;
  assert.equal(await poll(), boundary);

  state.native = ad(11);
  state.backupBody = () => boundary + hint;
  assert.equal(await poll(), boundary);
  state.native = boundary + '\n#EXTINF:2,live\nhttps://test.ttvnw.net/11.ts' + hint;
  assert.equal(await poll(), state.native);
});

test('an old HD window cannot win the race against a current HD stream', async () => {
  const { fetch, state, events, poll } = fixture();
  await fetch(master);
  await poll();

  state.native = ad(11);
  state.backupBody = (name) => (name === 'backup1' ? windowAt(6) : windowAt(11));
  assert.equal(await poll(), windowAt(11));
  assert.equal(events.at(-1)?.source, 'backup');
});

test('a lagging prewarmed HD session gets a fresh master before falling back', async () => {
  const { fetch, state, poll, backupRequests } = fixture();
  await fetch(master);
  await poll();
  state.native = ad(11);
  let stale = true;
  state.backupBody = (name) => {
    if (name === 'backup2') return ad(11);
    if (!stale) return windowAt(11);
    stale = false;
    return windowAt(6);
  };
  assert.equal(await poll(), windowAt(11));
  assert.equal(backupRequests.filter((name) => name === 'backup1').length, 2);
});

test('a frozen HD playlist cannot win again after its stall deadline', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 20_000 });
  const { fetch, state, events, poll } = fixture();
  await fetch(master);
  state.native = ad(11);
  state.backupBody = () => windowAt(11);
  assert.equal(await poll(), windowAt(11));

  t.mock.timers.tick(5_000);
  state.native = ad(14);
  state.backupBody = async (name) => {
    if (name === 'backup1') return windowAt(11);
    await setImmediate();
    return windowAt(14);
  };
  assert.equal(await poll(), windowAt(14));
  assert.equal(events.at(-1)?.source, 'backup');
});

function mockPlaybackDeadlines(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const timer = new AbortController();
    setTimeout(() => timer.abort(), ms);
    return timer.signal;
  });
}

test('the HD deadline keeps a ready 720p stream while cancellation discards it', async (t) => {
  mockPlaybackDeadlines(t);
  for (const cancel of [false, true]) {
    const { fetch, state, events } = fixture(playlist('backup1').replace('1920x1080', '1280x720'));
    await fetch(master);
    state.native = ad(11);
    state.backupBody = async (name, signal) => {
      if (name === 'backup1') {
        await new Promise<void>((resolve) => setTimeout(resolve, 1400));
        return windowAt(11);
      }
      await once(signal!, 'abort');
      throw signal!.reason;
    };
    const controller = new AbortController();
    const pending = fetch(media, { signal: controller.signal });
    await setImmediate();
    t.mock.timers.tick(1400);
    await setImmediate();
    assert.equal(events.length, 0);
    if (cancel) {
      controller.abort();
      await assert.rejects(pending, { name: 'AbortError' });
      assert.equal(events.length, 0);
    } else {
      t.mock.timers.tick(100);
      assert.equal(await (await pending).text(), windowAt(11));
      assert.equal(events.at(-1)?.resolution, '720p');
    }
    assert.equal(state.archiveRequests, 0);
  }
});

test('a hung active playlist leaves time for another HD stream in the same poll', async (t) => {
  const { fetch, state, events, poll } = fixture();
  await fetch(master);
  state.native = ad(11);
  assert.equal(await poll(), windowAt(11));
  mockPlaybackDeadlines(t);
  const started = gate();
  const switching = gate();
  state.native = ad(12);
  state.backupBody = async (name, signal) => {
    if (name === 'backup2') {
      switching.open();
      await new Promise<void>((resolve) => setTimeout(resolve, 800));
      signal?.throwIfAborted();
      return windowAt(12);
    }
    started.open();
    await once(signal!, 'abort');
    throw signal!.reason;
  };
  const pending = poll();
  await started.wait;
  t.mock.timers.tick(1000);
  await switching.wait;
  t.mock.timers.tick(800);
  assert.equal(await pending, windowAt(12));
  assert.equal(events.at(-1)?.source, 'backup');
});

test('a hung backup gives way to the archive without duplicating or retrying the request', async (t) => {
  const { fetch, state, events, poll, backupRequests } = fixture();
  await fetch(master);
  state.native = ad(11);
  assert.equal(await poll(), windowAt(11));
  mockPlaybackDeadlines(t);
  state.archiveAvailable = true;
  state.native = ad(12);
  state.backupBody = async (name, signal) => {
    if (name === 'backup2') return ad(12);
    await once(signal!, 'abort');
    throw signal!.reason;
  };
  backupRequests.length = 0;
  const pending = poll();
  await setImmediate();
  for (const ms of [1000, 1500, 300]) {
    t.mock.timers.tick(ms);
    await setImmediate();
  }
  assert.ok((await pending).includes(cdn + '2.ts'));
  assert.equal(backupRequests.filter((name) => name === 'backup1').length, 1);
  backupRequests.length = 0;
  state.native = ad(13);
  state.archiveBody += '\n#EXTINF:10,\n3.ts';
  assert.ok((await poll()).includes(cdn + '3.ts'));
  assert.deepEqual(backupRequests, []);
  assert.deepEqual(
    events.map((event) => event.source),
    ['backup', 'archive', 'archive'],
  );
});

test('a slow winner from the previous break cannot hold up a faster HD stream', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 20_000 });
  const { fetch, state, poll, events } = fixture();
  await fetch(master);
  state.native = ad(11);
  assert.equal(await poll(), windowAt(11));
  for (const seq of [12, 13, 14]) {
    t.mock.timers.tick(2000);
    state.native = windowAt(seq);
    await poll();
  }
  assert.equal(events.at(-1)?.state, 'idle');
  state.native = ad(15);
  state.backupBody = async (name) => {
    if (name === 'backup2') return windowAt(15);
    await setImmediate();
    return windowAt(14);
  };
  assert.equal(await poll(), windowAt(15));
});

test('an older native ad response cannot supersede a newer clean playlist', async () => {
  const { fetch, state, events, poll, backupRequests } = fixture();
  await fetch(master);
  const release = gate();
  state.native = release.wait.then(() => ad(11));
  state.backupBody = () => ad(11);
  const stale = poll();
  state.native = windowAt(11);
  assert.equal(await poll(), state.native);
  release.open();
  assert.equal(await stale, state.native);
  assert.deepEqual(backupRequests, []);
  assert.deepEqual(events, []);
  assert.equal(await (await fetch('https://test.ttvnw.net/11.ts')).text(), 'native');
});

test('a superseded ad poll cannot blank a URI reused by native playback', async () => {
  const { fetch, state, events, poll, nativeSegments } = fixture();
  const started = gate();
  const release = gate();
  state.native = ad(11);
  state.backupBody = async () => {
    started.open();
    await release.wait;
    return ad(11);
  };
  await fetch(master);
  const stale = poll();
  await started.wait;
  state.native = windowAt(11);
  assert.equal(await poll(), state.native);
  release.open();
  assert.equal(await stale, state.native);
  assert.deepEqual(events, []);
  assert.equal(await (await fetch('https://test.ttvnw.net/11.ts')).text(), 'native');
  assert.deepEqual(nativeSegments, ['/11.ts']);
});

test('falls back to live recording archive when every live backup has ads', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 20_000 });
  const { fetch, state, events, poll } = fixture();
  state.archiveAvailable = true;
  await fetch(master);
  await poll();
  state.native = ad(11);
  state.backupBody = () => ad(11);
  const result = await poll();
  assert.equal(detectAds(result).kind, 'none');
  assert.deepEqual(
    result.split('\n').filter((line) => line.startsWith('https:')),
    [cdn + '1.ts', cdn + '2.ts'],
  );
  assert.ok(!result.includes('#EXT-X-PLAYLIST-TYPE:EVENT'));
  assert.equal(events.at(-1)?.source, 'archive');

  t.mock.timers.tick(30_000);
  state.native = ad(26);
  state.backupBody = () => ad(26);
  assert.notEqual(await poll(), result);
  assert.equal(events.at(-1)?.source, 'blank');
  state.native = ad(27);
  await poll();
  assert.equal(events.at(-1)?.source, 'blank');
});

test('an ended recording cannot serve as a live archive', async () => {
  const { fetch, state, events, poll } = fixture();
  state.archiveAvailable = true;
  state.archiveBody += '\n#EXT-X-ENDLIST';
  state.native = ad(11);
  state.backupBody = () => ad(11);
  await fetch(master);
  await poll();
  assert.equal(events.at(-1)?.source, 'blank');
});

for (const mode of ['paused', 'whitelisted'] as const) {
  test(
    mode + ' playback delivers previously blanked segments and CSAI requests natively',
    async () => {
      const { fetch, state, poll, nativeSegments, events } = fixture();
      const segment = 'https://test.ttvnw.net/11.ts';
      const csai = 'https://edge.ads.twitch.tv/v1/ad';
      state.native = ad(11);
      state.backupBody = () => ad(11);
      await fetch(master);
      assert.ok((await poll()).includes(segment));
      assert.equal(events.at(-1)?.source, 'blank');
      const blank = await fetch(segment);
      assert.equal(blank.status, 200);
      assert.equal(blank.headers.get('content-type'), 'video/mp2t');
      assert.equal(new Uint8Array(await blank.arrayBuffer())[0], 0x47);
      assert.equal(await (await fetch(csai)).text(), '');
      assert.deepEqual(nativeSegments, []);
      state[mode] = true;
      assert.equal(await (await fetch(segment)).text(), 'native');
      assert.equal(await (await fetch(csai)).text(), 'native');
      assert.deepEqual(nativeSegments, ['/11.ts', '/v1/ad']);
      state[mode] = false;
      assert.equal(await (await fetch(csai)).text(), '');
      assert.equal(await (await fetch(segment)).text(), 'native');
    },
  );
}

test('removing a channel from the whitelist resumes filtering without a new master', async () => {
  const { fetch, state, poll, events, backupRequests } = fixture();
  state.whitelisted = true;
  state.native = ad(5);
  await fetch(master);
  assert.equal(await poll(), ad(5));
  assert.equal(events.length, 0);
  assert.equal(backupRequests.length, 0);
  state.whitelisted = false;
  assert.equal(await poll(), windowAt(11));
  assert.equal(events.at(-1)?.source, 'backup');
});

test('live master recognition excludes VODs and unrelated origins', () => {
  assert.deepEqual(streamFromUrl(new URL(master)), { id: 'demo', pbp: false });
  assert.equal(streamFromUrl(new URL('https://usher.ttvnw.net/vod/1234.m3u8')), undefined);
  assert.equal(streamFromUrl(new URL('https://example.com/channel/hls/demo.m3u8')), undefined);
});

test('rewrites live page PlaybackAccessToken to embed without device id, skipping whitelisted and PbP', () => {
  const rewrite = (overrides: object) => {
    const variables = {
      isLive: true,
      isVod: false,
      login: 'demo',
      playerType: 'site',
      ...overrides,
    };
    return rewritePageTokenRequest(
      JSON.stringify({ operationName: 'PlaybackAccessToken', variables }),
      (channel) => channel === 'allowed',
    );
  };
  const live = rewrite({});
  assert.ok(live);
  assert.equal(JSON.parse(live.body).variables.playerType, 'embed');
  const headers = headersWithoutDeviceId('https://gql.twitch.tv/gql', {
    headers: {
      Authorization: 'OAuth tok',
      'Device-ID': 'alias',
      'X-Device-Id': 'dev-1',
      'Client-Session-Id': 'sess-1',
    },
  });
  assert.deepEqual([...headers], [['authorization', 'OAuth tok']]);

  for (const override of [
    { login: 'allowed' },
    { playerType: 'picture-by-picture' },
    { isLive: false },
    { isVod: true },
    { login: '' },
  ]) {
    assert.equal(rewrite(override), undefined);
  }
  assert.equal(
    rewritePageTokenRequest('{"operationName":"PlaybackAccessToken"', () => false),
    undefined,
  );
});

test('replacement headers cannot inherit omitted request credentials', () => {
  const request = new Request('https://gql.twitch.tv/gql', {
    headers: { Authorization: 'OAuth old', 'Device-ID': 'old' },
  });
  const replacement = { headers: { 'Client-Version': '2' } };
  assert.deepEqual(Object.keys(extractGqlHeaders(request, replacement)), ['Client-Version']);
  assert.deepEqual([...headersWithoutDeviceId(request, replacement).keys()], ['client-version']);
  assert.deepEqual(Object.keys(extractGqlHeaders(request, { headers: {} })), []);
});

test('blocks edge.ads.twitch.tv everywhere and amazon-adsystem.com on VOD pages', () => {
  assert.equal(isCsaiOrVodAdUrl('https://edge.ads.twitch.tv/v1/ad', '/demo'), true);
  assert.equal(isCsaiOrVodAdUrl('https://aax.amazon-adsystem.com/e/dtb/bid', '/demo'), false);
  assert.equal(
    isCsaiOrVodAdUrl('https://aax.amazon-adsystem.com/e/dtb/bid', '/videos/12345'),
    true,
  );
  assert.equal(isCsaiOrVodAdUrl('https://gql.twitch.tv/gql', '/videos/12345'), false);
});

test('archiveWindow turns a recording EVENT playlist into a rolling live window', () => {
  const dvr = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-PLAYLIST-TYPE:EVENT',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-TWITCH-ELAPSED-SECS:0.000',
    '#EXT-X-MAP:URI="init-0.mp4"',
    '#EXTINF:10.000,',
    '0.mp4',
    '#EXTINF:10.000,',
    '1.mp4',
    '#EXTINF:10.000,',
    '2.mp4',
  ].join('\n');
  const first = archiveWindow(dvr, 'https://vod.cloudfront.net/abc/index-dvr.m3u8', null, 50);
  assert.ok(first);
  assert.match(first.text, /^#EXT-X-MEDIA-SEQUENCE:50$/m);
  assert.match(first.text, /^#EXT-X-TWITCH-ELAPSED-SECS:10\.000$/m);
  assert.match(first.text, /URI="https:\/\/vod\.cloudfront\.net\/abc\/init-0\.mp4"/);
  assert.ok(first.text.includes('https://vod.cloudfront.net/abc/1.mp4'));
  assert.ok(first.text.includes('https://vod.cloudfront.net/abc/2.mp4'));
  assert.ok(!first.text.includes('/0.mp4'));
  assert.ok(!first.text.includes('#EXT-X-PLAYLIST-TYPE'));
  assert.ok(first.text.includes('#EXT-X-START:TIME-OFFSET=-4.0,PRECISE=NO'));
});

test('poll query parameters match their rendition and ad detection classifies SSAI vs marked live', () => {
  assert.equal(playlistKey(new URL(media + '?session=one&_HLS_msn=22')), media);
  const other = 'https://video-weaver.test.hls.ttvnw.net/live.m3u8?variant=source';
  assert.equal(playlistKey(new URL(other + '&_HLS_msn=22&_HLS_part=3&_HLS_skip=YES#tip')), other);
  assert.notEqual(playlistKey(new URL(other)), playlistKey(new URL(other + '&track=2')));
  assert.notEqual(playlistKey(new URL(media)), playlistKey(new URL(cdn + 'other.m3u8')));

  assert.equal(
    detectAds(
      '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad"\n#EXTINF:2,live\nhttps://a.ttvnw.net/1.ts',
    ).kind,
    'marked_live',
  );
  assert.equal(
    detectAds(
      '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad"\n#EXTINF:2,Amazon|2\nhttps://a.ttvnw.net/1.ts',
    ).kind,
    'ssai',
  );
  assert.equal(
    detectAds(
      '#EXT-X-DATERANGE:CLASS="twitch-session"\n#EXTINF:2,live\nhttps://t.ttvnw.net/adsfan.ts',
    ).kind,
    'none',
  );
});

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

test('default prewarm includes anonymous and authenticated HD alongside the live bridge', async () => {
  const warm: string[] = [];
  const ready = gate();
  const modes: string[] = [];
  const pool = createBackupPool({
    channel: 'demo',
    masterUrl: master + '&fast_bread=false',
    getHeaders: () => ({ Authorization: 'OAuth test' }),
    request: async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 'usher.ttvnw.net') {
        if (url.searchParams.get('sig') === 'sig-picture-by-picture-web') {
          modes.push(...url.searchParams.getAll('fast_bread'));
          ready.open();
        }
        return new Response(playlist('warm'));
      }
      const { variables } = JSON.parse(String(init?.body));
      const session = new Headers(init?.headers).has('authorization') ? 'auth' : 'anon';
      warm.push(variables.playerType === 'picture-by-picture' ? 'bridge' : session);
      return tokenResponse(variables);
    },
  });
  pool.prewarm();
  await ready.wait;
  assert.deepEqual(warm.sort(), ['anon', 'anon', 'auth', 'bridge']);
  assert.deepEqual(modes, ['true']);
});

test('a late master cannot overwrite the fresh session in the backup cache', async () => {
  const started = gate();
  const release = gate();
  let masters = 0;
  const pool = createBackupPool({
    channel: 'demo',
    getHeaders: () => ({}),
    candidates: [hd],
    request: async (input) => {
      const url = new URL(String(input));
      if (url.hostname === 'gql.twitch.tv') return tokenResponse(hd);
      if (url.hostname === 'usher.ttvnw.net') {
        if (++masters === 1) {
          started.open();
          await release.wait;
          return new Response(playlist('stale'));
        }
        return new Response(playlist('fresh'));
      }
      return new Response(windowAt(url.href === cdn + 'fresh.m3u8' ? 12 : 11));
    },
  });
  const older = pool.fetchCleanBackup(target);
  await started.wait;
  const fresh = await pool.fetchCleanBackup(target, undefined, { forceFresh: true });
  assert.equal(fresh?.body, windowAt(12));
  release.open();
  await older;
  assert.equal((await pool.fetchCleanBackup(target))?.body, windowAt(12));
  assert.equal(masters, 2);
});

// Twitch holds the first playlist of a new session and answers with an ad, unless that request
// is cancelled in time.
function newSessionFixture(t: TestContext, candidate = hd) {
  const requests: string[] = [];
  const ads = new Set<string>();
  const state = { sessions: 0, starts: 0, preroll: true, live: true, onFirst: () => {} };
  let cutoff: AbortController | undefined;
  t.mock.method(AbortSignal, 'timeout', () => {
    state.starts++;
    cutoff = new AbortController();
    return cutoff.signal;
  });
  const pool = createBackupPool({
    channel: 'demo',
    getHeaders: () => ({}),
    candidates: [candidate],
    request: async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 'gql.twitch.tv') return tokenResponse(candidate);
      if (url.hostname === 'usher.ttvnw.net') {
        return new Response(playlist('session' + ++state.sessions));
      }
      const first = !requests.includes(url.href);
      requests.push(url.href);
      if (first && state.preroll) {
        state.onFirst();
        cutoff?.abort();
        if (!init?.signal?.aborted || !state.live) ads.add(url.href);
        init?.signal?.throwIfAborted();
      }
      return new Response(ads.has(url.href) ? ad(0) : windowAt(12));
    },
  });
  const search = async (signal?: AbortSignal) =>
    (await pool.fetchCleanBackup(target, signal))?.body;
  return { pool, state, requests, search };
}

for (const [name, candidate] of [
  ['HD', hd],
  ['fallback', bridge],
] as const) {
  test(`a pre-roll on every new session cannot block ${name} live video`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 20_000 });
    const session = (n: number) => cdn + 'session' + n + '.m3u8';
    const fresh = newSessionFixture(t, candidate);
    assert.equal(await fresh.search(), windowAt(12));
    assert.deepEqual(fresh.requests, [session(1), session(1)]);
    assert.equal(await fresh.search(), windowAt(12));
    assert.equal(fresh.requests.length, 3);
    assert.equal(fresh.state.starts, 1, 'a session is only started once');

    const prepared = newSessionFixture(t, candidate);
    prepared.pool.prewarm();
    await setImmediate();
    assert.equal(prepared.state.sessions, 1);
    assert.equal(await prepared.search(), windowAt(12));
    assert.deepEqual(prepared.requests, [session(1), session(1)]);

    // The replacement for an expired session is new as well.
    t.mock.timers.tick(4 * 60 * 1000);
    assert.equal(await prepared.search(), windowAt(12));
    assert.deepEqual(prepared.requests.slice(2), [session(2), session(2)]);
  });
}

test('starting a session never repeats a needless request', async (t) => {
  const quick = newSessionFixture(t);
  quick.state.preroll = false;
  assert.equal(await quick.search(), windowAt(12));
  assert.equal(quick.requests.length, 1);

  const cancelled = newSessionFixture(t);
  const search = new AbortController();
  cancelled.state.onFirst = () => search.abort();
  assert.equal(await cancelled.search(search.signal), undefined);
  assert.equal(cancelled.requests.length, 1);

  const dirty = newSessionFixture(t);
  dirty.state.live = false;
  assert.equal(await dirty.search(), undefined);
  assert.equal(await dirty.search(), undefined);
  assert.equal(dirty.requests.length, 2, 'the cooldown still applies');
});

test('a forced probe bypasses a cooldown but only a clean result clears it', async () => {
  let available = false;
  const pool = createBackupPool({
    channel: 'demo',
    getHeaders: () => ({}),
    candidates: [hd],
    request: async (input) => {
      const url = new URL(String(input));
      if (url.hostname === 'gql.twitch.tv') return available ? tokenResponse(hd) : Response.error();
      if (url.hostname === 'usher.ttvnw.net') return new Response(playlist('backup1'));
      return new Response(windowAt(12));
    },
  });
  pool.invalidateCandidate(hd.id, true);
  const fresh = () => pool.fetchCleanBackup(target, undefined, { forceFresh: true });
  assert.equal(await fresh(), undefined);
  available = true;
  assert.equal(await pool.fetchCleanBackup(target), undefined);
  assert.equal((await fresh())?.body, windowAt(12));
  assert.equal((await pool.fetchCleanBackup(target))?.body, windowAt(12));
});

test('only confirmed archive absence suppresses an immediate retry', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 20_000 });
  const controller = new AbortController();
  let lookups = 0;
  const pool = createBackupPool({
    channel: 'demo',
    getHeaders: () => ({}),
    gqlTransport: async (body) => {
      if (!body.includes('videos(')) return { status: 200, body: JSON.stringify(vodToken) };
      lookups++;
      if (lookups === 1) return;
      return { status: 200, body: JSON.stringify(recordings(lookups > 2)) };
    },
    request: async (input, init) => {
      if (new URL(String(input)).hostname === 'usher.ttvnw.net') {
        if (init?.signal === controller.signal) {
          controller.abort();
          return Response.error();
        }
        return new Response(playlist('archive'));
      }
      return new Response(windowAt(20));
    },
  });
  assert.equal(await pool.fetchArchivePlaylist(target), undefined);
  assert.equal(await pool.fetchArchivePlaylist(target), undefined);
  assert.equal(lookups, 2);
  t.mock.timers.tick(119_999);
  assert.equal(await pool.fetchArchivePlaylist(target), undefined);
  assert.equal(lookups, 2);
  t.mock.timers.tick(1);
  assert.equal(await pool.fetchArchivePlaylist(target, controller.signal), undefined);
  assert.ok(controller.signal.aborted);
  assert.equal((await pool.fetchArchivePlaylist(target))?.body, windowAt(20));
  assert.equal(lookups, 4);
});

function pictureByPictureFixture(heights: readonly (480 | 720 | 1080)[]) {
  const events: Activity[] = [];
  const anonSessions = new Set<string>();
  const sessionHeaders = {
    Authorization: 'OAuth user-session',
    'X-Device-Id': 'dev-123',
    'Device-ID': 'alias',
    'Client-Session-Id': 'sess-456',
    'Client-Integrity': 'integrity-789',
  };
  const anonHeaderNames: string[][] = [];
  const state = {
    authBody: async (signal?: AbortSignal | null) => {
      signal?.throwIfAborted();
      return ad(10);
    },
    hdAnonDirty: false,
    hdAnonFirstSessionDirty: false,
    pbpDirty: false,
    beforePbp: async (signal?: AbortSignal | null) => signal?.throwIfAborted(),
    pbpSeq: 11,
    pbpRequests: [] as number[],
    archiveRequests: 0,
    beforeArchive: async (signal?: AbortSignal | null) => signal?.throwIfAborted(),
  };

  const widths = { 480: 852, 720: 1280, 1080: 1920 };
  const pbpMaster = [
    '#EXTM3U',
    ...heights.flatMap((height) => [
      `#EXT-X-STREAM-INF:RESOLUTION=${widths[height]}x${height},CODECS="avc1.4d40",FRAME-RATE=60`,
      `${cdn}pbp${height}.m3u8`,
    ]),
  ].join('\n');

  const fetch = filterPlaylists(
    async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 'gql.twitch.tv') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.query?.includes('videos(')) {
          state.archiveRequests++;
          return Response.json(recordings(true));
        }
        if (body.variables.platform === 'ps4') {
          const headers = new Headers(init?.headers);
          anonHeaderNames.push(Object.keys(sessionHeaders).filter((name) => headers.has(name)));
        }
        return tokenResponse(body.variables);
      }

      if (url.hostname === 'usher.ttvnw.net') {
        if (url.pathname.startsWith('/vod/')) return new Response(playlist('archive'));
        const sig = url.searchParams.get('sig');
        if (sig === 'sig-picture-by-picture-web') {
          return url.searchParams.get('fast_bread') === 'true'
            ? new Response(pbpMaster)
            : Response.error();
        }
        if (sig === 'sig-site-ps4') {
          const session = url.searchParams.get('play_session_id');
          if (!session) return Response.error();
          anonSessions.add(session);
          const stale =
            state.hdAnonFirstSessionDirty && session === anonSessions.values().next().value;
          return new Response(playlist(stale ? 'hd-stale' : 'hd-anon'));
        }
        if (sig === 'sig-site-android') return new Response(playlist('hd-auth'));
        return new Response(playlist('native'));
      }

      if (url.href.startsWith(media)) return new Response(ad(10));
      if (url.href.startsWith(cdn + 'hd-auth')) {
        return new Response(await state.authBody(init?.signal));
      }
      if (url.href.startsWith(cdn + 'hd-stale')) return new Response(ad(10));
      if (url.href.startsWith(cdn + 'hd-anon')) {
        return new Response(state.hdAnonDirty ? ad(10) : windowAt(10));
      }
      const pbp = /\/pbp(\d+)\.m3u8$/.exec(url.pathname);
      if (pbp) {
        state.pbpRequests.push(Number(pbp[1]));
        await state.beforePbp(init?.signal);
        return new Response(state.pbpDirty ? ad(state.pbpSeq) : windowAt(state.pbpSeq));
      }
      if (url.href.startsWith(cdn + 'archive')) {
        await state.beforeArchive(init?.signal);
        return new Response(
          '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:10,\n0.ts\n#EXTINF:10,\n1.ts',
        );
      }
      return new Response('not found', { status: 404 });
    },
    {
      getGqlHeaders: () => ({ ...sessionHeaders }),
      candidates: [
        hd,
        { id: 'site@ps4:anon', playerType: 'site', platform: 'ps4', hd: true, anonymous: true },
        bridge,
      ],
      onActivity: (event) => events.push(event),
    },
  );

  return {
    fetch,
    state,
    events,
    anonHeaderNames,
    sessionCount: () => anonSessions.size,
    poll: async () => (await fetch(media)).text(),
  };
}

test('a hung live fallback leaves a prepared recording available at the recovery deadline', async (t) => {
  const { fetch, state, events, poll } = pictureByPictureFixture([480]);
  mockPlaybackDeadlines(t);
  state.hdAnonDirty = true;
  state.authBody = async (signal) => {
    await once(signal!, 'abort');
    throw signal!.reason;
  };
  state.beforePbp = async (signal) => {
    await once(signal!, 'abort');
    throw signal!.reason;
  };
  state.beforeArchive = async (signal) => {
    await new Promise<void>((resolve) => setTimeout(resolve, 600));
    signal?.throwIfAborted();
  };
  await fetch(master);
  const pending = poll();
  await setImmediate();
  t.mock.timers.tick(1500);
  await setImmediate();
  assert.deepEqual(state.pbpRequests, [480]);
  t.mock.timers.tick(1299);
  await setImmediate();
  assert.equal(events.length, 0);
  t.mock.timers.tick(1);
  assert.ok((await pending).includes(cdn + '1.ts'));
  assert.equal(events.at(-1)?.source, 'archive');
  assert.equal(state.archiveRequests, 1);
});

test('a slow live fallback still wins over a ready recording and cancels further work', async (t) => {
  const { fetch, state, events, poll } = pictureByPictureFixture([480]);
  mockPlaybackDeadlines(t);
  state.hdAnonDirty = true;
  const live = gate();
  state.beforePbp = () => live.wait;
  let archiveSignal: AbortSignal | null | undefined;
  state.beforeArchive = async (signal) => {
    archiveSignal = signal;
  };
  await fetch(master);
  const pending = poll();
  await setImmediate();
  t.mock.timers.tick(1800);
  await setImmediate();
  assert.equal(state.archiveRequests, 1);
  assert.equal(archiveSignal?.aborted, false);
  assert.equal(events.length, 0);
  live.open();
  assert.equal(await pending, windowAt(11));
  assert.equal(archiveSignal.aborted, true);
  assert.equal(events.at(-1)?.source, 'backup');
});

for (const height of [1080, 720] as const) {
  test(`keeps the ${height}p picture-by-picture rendition when the master also offers 480p`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 20_000 });
    const { fetch, state, events, poll } = pictureByPictureFixture(
      height === 1080 ? [480, 720, 1080] : [480, 720],
    );
    state.hdAnonDirty = true;
    await fetch(master);
    assert.equal(await poll(), windowAt(11));
    assert.equal(events.at(-1)?.source, 'backup');
    assert.equal(events.at(-1)?.quality, 'HD');

    t.mock.timers.tick(11_000);
    state.pbpSeq++;
    assert.equal(await poll(), windowAt(12));
    assert.deepEqual(state.pbpRequests, [height, height]);
    assert.equal(events.at(-1)?.quality, 'HD');
    assert.equal(state.archiveRequests, 0);
  });
}

test('retries a stale anonymous session before using picture-by-picture', async () => {
  const { fetch, state, events, anonHeaderNames, sessionCount, poll } = pictureByPictureFixture([
    480, 1080,
  ]);
  state.hdAnonFirstSessionDirty = true;
  await fetch(master);

  assert.equal(await poll(), windowAt(10));
  assert.deepEqual(state.pbpRequests, []);
  assert.equal(events.at(-1)?.quality, 'HD');
  assert.equal(sessionCount(), 2);
  assert.deepEqual(anonHeaderNames, [[], []]);
});

test('uses a 480p-only live fallback ahead of the archive and returns to HD when clean', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 20_000 });
  const { fetch, state, events, poll, sessionCount } = pictureByPictureFixture([480]);
  await fetch(master + '&fast_bread=false');
  assert.equal(await poll(), windowAt(10));
  assert.equal(events.at(-1)?.source, 'backup');
  assert.equal(events.at(-1)?.quality, 'HD');
  assert.equal(events.at(-1)?.resolution, '1080p');

  state.hdAnonDirty = true;
  assert.equal(await poll(), windowAt(11));
  assert.equal(events.at(-1)?.source, 'backup');
  assert.equal(events.at(-1)?.quality, '480p');
  assert.equal(events.at(-1)?.resolution, '480p');

  const release = gate();
  const finished = gate();
  const probing = gate();
  state.authBody = async (signal) => {
    probing.open();
    signal?.addEventListener('abort', finished.open, { once: true });
    await release.wait;
    return windowAt(14);
  };
  const sessions = sessionCount();
  t.mock.timers.tick(9_999);
  state.pbpSeq = 12;
  assert.equal(await poll(), windowAt(12));
  assert.equal(sessionCount(), sessions);
  t.mock.timers.tick(1);
  state.pbpSeq = 13;
  assert.equal(await poll(), windowAt(13));
  await probing.wait;
  assert.equal(sessionCount(), sessions + 1);
  assert.equal(events.at(-1)?.quality, '480p');
  release.open();
  await finished.wait;
  assert.equal(await poll(), windowAt(14));
  assert.deepEqual(state.pbpRequests, [480, 480, 480]);
  assert.equal(state.archiveRequests, 0);
  assert.equal(events.at(-1)?.source, 'backup');
  assert.equal(events.at(-1)?.quality, 'HD');
  assert.equal(events.at(-1)?.resolution, '1080p');
});

test('a stalled archive gives way to a newly clean low-latency bridge when HD is dirty', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 20_000 });
  const { fetch, state, events, poll } = pictureByPictureFixture([480]);
  state.hdAnonDirty = true;
  state.pbpDirty = true;
  await fetch(master);
  await poll();
  assert.equal(events.at(-1)?.source, 'archive');
  state.pbpDirty = false;
  state.pbpSeq = 25;
  t.mock.timers.tick(30_000);
  assert.equal(await poll(), windowAt(25));
  assert.equal(events.at(-1)?.quality, '480p');
  assert.equal(events.at(-1)?.source, 'backup');
});

test('non-stitched active ad markers over live video strip cleanly and emit HD blocking activity', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 30_000 });
  const { fetch, state, events, poll } = fixture();
  await fetch(master);
  await poll();

  state.native =
    '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:20\n#EXT-X-DATERANGE:ID="ad-1",CLASS="twitch-maf-ad",SCTE35-OUT=0x01\n#EXTINF:2,live\nhttps://test.ttvnw.net/20.ts';
  const cleaned = await poll();
  assert.equal(cleaned, windowAt(20));
  assert.equal(events.at(-1)?.state, 'blocking');
  assert.equal(events.at(-1)?.source, 'csai');
  assert.equal(events.at(-1)?.quality, 'HD');

  for (let i = 1; i <= 3; i++) {
    t.mock.timers.tick(3_000);
    const live = windowAt(20 + i);
    state.native = live.replace('#EXTINF:', '#EXT-X-CUE-IN\n#EXTINF:');
    assert.equal(await poll(), live);
    assert.equal(events.at(-1)?.state, i < 3 ? 'blocking' : 'idle');
  }
  assert.deepEqual(
    events.map((event) => event.state),
    ['blocking', 'idle'],
  );
});

const finishedPreroll =
  '#EXT-X-DATERANGE:ID="stitched-ad-old",START-DATE="2026-01-01T00:00:00Z",DURATION=30,X-TV-TWITCH-AD-ROLL-TYPE="PREROLL"';
const liveSource =
  '#EXT-X-DATERANGE:ID="return",CLASS="twitch-stream-source",START-DATE="2026-01-01T00:00:30Z",X-TV-TWITCH-STREAM-SOURCE="live"';

test('a finished stitched break cannot displace live footage or keep the badge active', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 20_000 });
  const { fetch, state, poll, events, backupRequests } = fixture();
  await fetch(master);
  const timed = (n: number, title: string) =>
    windowAt(n, title).replace(
      '#EXTINF:',
      `#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:${n}Z\n#EXTINF:`,
    );
  const marked = (body: string) => body.replace('#EXTM3U', '#EXTM3U\n' + finishedPreroll);

  const live = timed(30, 'live');
  state.native = marked(live);
  assert.equal(await poll(), live);
  assert.equal(events.length, 0);
  assert.equal(isCleanBackup(state.native), true);

  const prefetch = '\n#EXT-X-TWITCH-PREFETCH:https://test.ttvnw.net/next.ts';
  state.native = live + '\n' + finishedPreroll + prefetch;
  assert.equal(await poll(), live + prefetch);
  assert.equal(resolveMedia(state.native, media), live + prefetch);
  const pending = live + '\n#EXT-X-DATERANGE:ID="stitched-ad-next"' + prefetch;
  assert.equal(
    blankAdSegments(pending, media, () => assert.fail()),
    live,
  );

  state.native = marked(timed(32, 'Amazon|new-ad'));
  state.backupBody = () => windowAt(32);
  assert.equal(await poll(), windowAt(32));
  assert.equal(events.at(-1)?.source, 'backup');
  assert.equal(events.at(-1)?.adType, 'midroll');
  backupRequests.length = 0;
  for (const n of [34, 36, 38]) {
    t.mock.timers.tick(2_000);
    const program = timed(n, 'program').replace('#EXTINF:', liveSource + '\n#EXTINF:');
    state.native = marked(program);
    assert.equal(await poll(), program);
  }
  assert.deepEqual(backupRequests, []);
  assert.deepEqual(
    events.map((event) => event.state),
    ['blocking', 'idle'],
  );
});

test('a live source at the end of a stitched ad protects the first returning segment', async () => {
  const { fetch, state, poll, events } = fixture();
  await fetch(master);
  state.backupBody = () => ad(29);
  const next = 'https://test.ttvnw.net/30.ts';
  const body = [
    '#EXTM3U',
    '#EXT-X-MEDIA-SEQUENCE:28',
    finishedPreroll,
    '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:28Z',
    '#EXTINF:2,Amazon|ad',
    'https://test.ttvnw.net/28.ts',
    '#EXT-X-DISCONTINUITY',
    liveSource,
    '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:30Z',
    '#EXTINF:2,program',
    next,
  ].join('\n');
  state.native = body;
  assert.deepEqual(detectAds(body).adSegments, [0]);
  const cleaned = await poll();
  assert.match(cleaned, /^#EXT-X-MEDIA-SEQUENCE:29$/m);
  assert.ok(cleaned.includes(next));
  assert.equal(await (await fetch(next)).text(), 'native');
  assert.equal(events.length, 0);
  assert.deepEqual(detectAds(body.replace('program', 'Amazon|new')).adSegments, [0, 1]);
  assert.deepEqual(detectAds(body.replace(liveSource, '')).adSegments, [0, 1]);
});

test('an upcoming midroll does not blank the live segments between two breaks', () => {
  const returned = [
    '#EXTM3U',
    finishedPreroll,
    liveSource,
    '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:30Z',
    '#EXTINF:2,program',
    '30.ts',
    '#EXTINF:2,program',
    '32.ts',
  ].join('\n');
  const midroll =
    '#EXT-X-DATERANGE:ID="stitched-ad-new",START-DATE="2026-01-01T00:00:34Z",X-TV-TWITCH-AD-ROLL-TYPE="MIDROLL"';
  for (const duration of [',DURATION=15', ',PLANNED-DURATION=15', '']) {
    const body = [
      returned,
      midroll + duration,
      '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:33.999Z',
      '#EXTINF:2,program',
      '34.ts',
    ].join('\n');
    const detection = detectAds(body);
    assert.equal(detection.rollType, 'midroll');
    assert.deepEqual(detection.adSegments, [2]);
    assert.deepEqual(detectAds(body.replace(finishedPreroll, '')).adSegments, [2]);
    assert.deepEqual(detectAds(body.replace(liveSource, '')).adSegments, [0, 1, 2]);
    const blanks: string[] = [];
    blankAdSegments(body, media, (uri) => blanks.push(uri));
    assert.deepEqual(blanks, [cdn + '34.ts']);
  }
});

test('stitched markers remain effective during a pod and when segment timing is unknown', () => {
  const marker = finishedPreroll;
  const program = '#EXTINF:2,program\nhttps://test.ttvnw.net/1.ts';
  const live = program.replace('program', 'live');
  const at = (sec: number) => `#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:${sec}Z`;
  const detect = (...lines: string[]) => detectAds(['#EXTM3U', ...lines].join('\n'));
  const pod = marker + ',X-TV-TWITCH-AD-POD-FILLED-DURATION="90",X-TV-TWITCH-AD-POD-POSITION="0"';
  assert.equal(detect(pod, at(40), program).remainingSec, 48);
  assert.equal(detect(pod, at(40), program).kind, 'ssai');
  assert.equal(detect(pod, at(40), live).stitched, true);
  assert.equal(detect(pod.replace('POSITION="0"', 'POSITION=0'), at(40), live).remainingSec, 48);
  for (const position of [
    '',
    ',X-TV-TWITCH-AD-POD-POSITION=1',
    ',X-TV-TWITCH-AD-POD-POSITION="1"',
  ]) {
    const later = detect(pod.replace(',X-TV-TWITCH-AD-POD-POSITION="0"', position), at(40), live);
    assert.equal(later.stitched, false);
    assert.equal(later.remainingSec, undefined);
  }
  assert.equal(detect(marker, at(30), live, pod.replace('PREROLL', 'MIDROLL')).rollType, 'midroll');
  assert.equal(detect(marker).stitched, true);
  assert.equal(detect(marker, live, at(30), live).stitched, true);
  assert.equal(
    detect(marker.replace('DURATION=30', 'PLANNED-DURATION=30'), at(30), live).stitched,
    true,
  );
  assert.equal(detect(marker + ',END-DATE="2026-01-01T00:00:45Z"', at(30), live).stitched, true);
  assert.equal(detect(marker, program).kind, 'ssai');
  assert.equal(detect(marker, at(30), program).kind, 'ssai');
  assert.equal(detect(marker, liveSource.replace('30Z', '29Z'), at(30), program).kind, 'ssai');
  assert.equal(detect(marker, liveSource.replace('"live"', '"ad"'), at(30), live).kind, 'ssai');
  assert.equal(detect(marker, at(28), program, at(30), program).stitched, true);
  assert.equal(detect(marker, at(30), program, '#EXT-X-CUE-OUT:15').activeMarker, true);
  assert.equal(detect(marker, at(30), program.replace('1.ts', 'adsquared/1.ts')).kind, 'ssai');
});

test('reports the time left in an ad break from Twitch pod metadata', async () => {
  const at = (sec: number) => new Date(Date.UTC(2026, 0, 1) + sec * 1000).toISOString();
  const pod = (position: number, start: number, filled: number) =>
    `#EXT-X-DATERANGE:ID="stitched-ad-${start}",CLASS="twitch-stitched-ad",START-DATE="${at(start)}",DURATION=30.235,` +
    `X-TV-TWITCH-AD-POD-FILLED-DURATION="${filled}",X-TV-TWITCH-AD-POD-POSITION="${position}"`;
  const segment = (start: number, title: string) =>
    `#EXT-X-PROGRAM-DATE-TIME:${at(start)}\n#EXTINF:2.000,${title}\nhttps://a.ttvnw.net/${start}.ts`;
  const left = (...lines: string[]) => detectAds(['#EXTM3U', ...lines].join('\n')).remainingSec;

  // Announced ahead of the first ad segment, then counted against the playlist's newest segment.
  assert.equal(left(segment(96, 'live'), pod(0, 100, 180)), 182);
  assert.equal(left(pod(0, 100, 180), segment(100, 'Amazon|1')), 178);
  // Later ads repeat the pod length and must not extend it.
  assert.equal(left(pod(0, 100, 180), pod(1, 130, 180), segment(130, 'Amazon|2')), 148);
  // A chained pod does extend it, and a finished one reports nothing.
  assert.equal(left(pod(0, 100, 30), pod(0, 130, 60), segment(130, 'Amazon|2')), 58);
  assert.equal(left(pod(0, 100, 30), segment(130, 'live')), undefined);
  assert.equal(
    left(
      `#EXT-X-DATERANGE:ID="slot",CLASS="twitch-maf-ad",START-DATE="${at(100)}",PLANNED-DURATION=60.000`,
      segment(100, 'live'),
    ),
    58,
  );
  // Without pod metadata or segment times the length is unknown.
  assert.equal(detectAds(ad(20)).remainingSec, undefined);
  assert.equal(left(pod(0, 100, 180), '#EXTINF:2,Amazon|1\nhttps://a.ttvnw.net/1.ts'), undefined);

  const { fetch, state, events, poll } = fixture();
  await (await fetch(master)).text();
  state.native = [
    '#EXTM3U',
    '#EXT-X-MEDIA-SEQUENCE:20',
    pod(0, 100, 180),
    segment(100, 'Amazon|1'),
  ].join('\n');
  await poll();
  assert.equal(events.at(-1)?.state, 'blocking');
  assert.equal(events.at(-1)?.remainingSec, 178);
  assert.equal(events.at(-1)?.resolution, '1080p');
  assert.equal(isActivity(events.at(-1)), true);
  assert.equal(isActivity({ id: 'demo', state: 'blocking', remainingSec: Number.NaN }), false);
  assert.equal(isActivity({ id: 'demo', state: 'blocking', remainingSec: '178' }), false);

  const withRoll = (roll: string) =>
    `#EXTM3U\n#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",X-TV-TWITCH-AD-ROLL-TYPE="${roll}"\n#EXTINF:2,Amazon|1\nhttps://a.ttvnw.net/1.ts`;
  assert.equal(detectAds(withRoll('PREROLL')).rollType, 'preroll');
  assert.equal(detectAds(withRoll('MIDROLL')).rollType, 'midroll');
});

const second = (sec: number) => new Date(Date.UTC(2026, 0, 1) + sec * 1000).toISOString();
const adMarker = (start: number, roll = '', extra = ',DURATION=30.235') =>
  `#EXT-X-DATERANGE:ID="stitched-ad-${start}",CLASS="twitch-stitched-ad",START-DATE="${second(start)}"` +
  extra +
  (roll && `,X-TV-TWITCH-AD-ROLL-TYPE="${roll}"`);
const segmentAt = (start: number, title = 'Amazon|1') =>
  `#EXT-X-PROGRAM-DATE-TIME:${second(start)}\n#EXTINF:2.000,${title}\nhttps://test.ttvnw.net/${start}.ts`;
const rollOf = (...lines: string[]) => detectAds(['#EXTM3U', ...lines].join('\n')).rollType;

test('the ad type comes from the marker of the ad that is playing', () => {
  const upcoming = adMarker(130, 'MIDROLL');
  const playing = adMarker(100, 'PREROLL');
  for (const markers of [
    [upcoming, playing],
    [playing, upcoming],
  ]) {
    assert.equal(rollOf(...markers, segmentAt(110)), 'preroll');
    assert.equal(rollOf(...markers, segmentAt(128), segmentAt(131)), 'midroll');
  }

  // Twitch keeps a finished pre-roll marker listed, and a new session can overlap two breaks.
  const open = adMarker(100, 'PREROLL', '');
  assert.equal(rollOf(open, adMarker(300, 'MIDROLL'), segmentAt(302)), 'midroll');
  assert.equal(rollOf(adMarker(105, 'MIDROLL'), playing, segmentAt(110)), 'midroll');
  assert.equal(rollOf(open, adMarker(300), segmentAt(302)), undefined);
  assert.equal(rollOf(playing, segmentAt(200)), undefined);
  assert.equal(rollOf(upcoming, segmentAt(110)), undefined);

  // A pod can outlast its first ad before Twitch lists the marker of the next one.
  const pod =
    ',DURATION=30,X-TV-TWITCH-AD-POD-FILLED-DURATION="120",X-TV-TWITCH-AD-POD-POSITION="0"';
  assert.equal(rollOf(adMarker(100, 'MIDROLL', pod), segmentAt(140)), 'midroll');

  // Without times, the markers have to agree.
  const untimed = '#EXTINF:2,Amazon|1\nhttps://test.ttvnw.net/1.ts';
  assert.equal(rollOf(playing, untimed), 'preroll');
  assert.equal(rollOf(playing, upcoming, untimed), undefined);

  // Before the first ad segment, the announced break names the type.
  assert.equal(rollOf(segmentAt(126, 'live'), upcoming), 'midroll');
  assert.equal(rollOf(playing, segmentAt(130, 'live'), adMarker(134, 'MIDROLL')), 'midroll');
  assert.equal(rollOf(open, segmentAt(126, 'live'), upcoming), 'preroll');
  assert.equal(rollOf(adMarker(100, '', ''), segmentAt(126, 'live'), upcoming), undefined);
});

test('reads every roll type Twitch can state, quoted or not', () => {
  assert.equal(rollOf(adMarker(100, 'POSTROLL'), segmentAt(100)), 'postroll');
  assert.equal(rollOf(adMarker(100, 'midroll'), segmentAt(100)), 'midroll');
  assert.equal(
    rollOf(adMarker(100, 'PREROLL').replace('"PREROLL"', 'PREROLL'), segmentAt(100)),
    'preroll',
  );
  for (const other of ['OTHER', 'PREROLL-2']) {
    assert.equal(rollOf(adMarker(100, other), segmentAt(100)), undefined);
  }
});

const nativeWindow = (seq: number, ...lines: string[]) =>
  ['#EXTM3U', `#EXT-X-MEDIA-SEQUENCE:${seq}`, ...lines].join('\n');

test('an ad without a stated type is only called a mid-roll after live video', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 50_000 });
  const { fetch, state, events, poll } = fixture();
  const typeOf = async (body: string) => {
    state.native = body;
    await poll();
    return events.at(-1)?.adType;
  };
  await fetch(master);
  // A session that starts at zero can also have joined during a mid-roll.
  assert.equal(await typeOf(nativeWindow(0, segmentAt(98, 'live'), adMarker(100))), 'ssai');
  assert.equal(await typeOf(nativeWindow(0, segmentAt(100))), 'ssai');
  assert.equal(await typeOf(nativeWindow(0, adMarker(100, 'MIDROLL'), segmentAt(102))), 'midroll');
  // The stated type outlives a poll that lacks it.
  assert.equal(await typeOf(nativeWindow(0, segmentAt(104))), 'midroll');

  t.mock.timers.tick(20_000);
  for (let i = 0; i < 3; i++) await typeOf(nativeWindow(20 + i, segmentAt(140 + i * 2, 'live')));
  assert.equal(events.at(-1)?.state, 'idle');
  assert.equal(await typeOf(nativeWindow(23, segmentAt(146))), 'midroll');
});

test('a stated type does not outlive the live video that follows it', async () => {
  const { fetch, state, events, poll } = fixture();
  await fetch(master);
  const typeOf = async (body: string) => {
    state.native = body;
    await poll();
    return events.at(-1)?.adType;
  };
  assert.equal(await typeOf(nativeWindow(1, adMarker(100, 'PREROLL'), segmentAt(102))), 'preroll');
  // One clean poll is too short to end the break.
  await typeOf(nativeWindow(20, segmentAt(140, 'live')));
  assert.equal(await typeOf(nativeWindow(21, segmentAt(142))), 'midroll');
  assert.ok(events.every((event) => event.state === 'blocking'));
});

test('naming a break after its playing ad leaves the live timeline where it was', async () => {
  const markers = [adMarker(100, 'PREROLL', ''), adMarker(130, 'MIDROLL')];
  const start = async (listed: string[]) => {
    const { fetch, state, events, poll } = fixture();
    await fetch(master);
    const live = '#EXT-X-TWITCH-LIVE-SEQUENCE:5';
    state.native = nativeWindow(20, live, ...listed, segmentAt(131));
    state.backupBody = () => nativeWindow(5, live, segmentAt(131, 'live'));
    const sequence = /MEDIA-SEQUENCE:(\d+)/.exec(await poll())?.[1];
    return [events.at(-1)?.adType, sequence];
  };
  assert.deepEqual(await start(markers), ['midroll', '5']);
  assert.deepEqual(await start([...markers].reverse()), ['midroll', '20']);
});

test('the ad type follows a break without counting it again or restarting its countdown', async () => {
  const { fetch, state, events, poll } = fixture();
  await fetch(master);
  const pod = (filled: number) =>
    `,DURATION=30,X-TV-TWITCH-AD-POD-FILLED-DURATION="${filled}",X-TV-TWITCH-AD-POD-POSITION="0"`;
  const markers = [adMarker(100, 'PREROLL', pod(30)), adMarker(130, 'MIDROLL', pod(60))];
  const report = async (seq: number, ...lines: string[]) => {
    state.native = nativeWindow(seq, ...lines);
    state.backupBody = () => windowAt(20 + seq);
    await poll();
    const { state: phase, adType, remainingSec, savedSec } = events.at(-1)!;
    return [phase, adType, remainingSec, savedSec];
  };
  // Marker-only polls have no stated type until Twitch lists one.
  assert.deepEqual(await report(1, '#EXT-X-CUE-OUT:90', segmentAt(98, 'live')), [
    'blocking',
    'csai',
    undefined,
    undefined,
  ]);
  assert.deepEqual(await report(2, segmentAt(100)), ['blocking', 'ssai', undefined, 2]);
  assert.deepEqual(await report(3, ...markers, segmentAt(128)), ['blocking', 'preroll', 60, 2]);
  assert.deepEqual(await report(4, ...markers, segmentAt(128), segmentAt(130)), [
    'blocking',
    'midroll',
    58,
    2,
  ]);
  assert.deepEqual(await report(4, ...markers, segmentAt(128), segmentAt(130)), [
    'blocking',
    'midroll',
    58,
    undefined,
  ]);
  assert.ok(events.every((event) => event.state === 'blocking'));
});

test('parseCommercialEvent extracts Hermes/PubSub ad break durations and ignores unrelated messages', () => {
  assert.equal(isHermesHost('wss://hermes.twitch.tv/v1?clientId=abc'), true);
  assert.equal(isHermesHost('wss://irc-ws.chat.twitch.tv/'), false);

  const hermes = JSON.stringify({
    type: 'notification',
    notification: {
      subscription: { id: 'sub-1' },
      type: 'pubsub',
      pubsub: JSON.stringify({ type: 'commercial', length: 180, scheduled: true }),
    },
  });
  assert.deepEqual(parseCommercialEvent(hermes), { durationSec: 180, subscriptionId: 'sub-1' });

  const clamped = JSON.stringify({ type: 'commercial', length: 999 });
  assert.deepEqual(parseCommercialEvent(clamped), { durationSec: 300 });
  assert.deepEqual(parseCommercialEvent(JSON.stringify({ type: 'commercial', length: 5 })), {
    durationSec: 5,
  });

  assert.equal(
    parseCommercialEvent(
      JSON.stringify({
        type: 'notification',
        notification: { pubsub: '{"type":"viewcount","viewers":100}' },
      }),
    ),
    undefined,
  );
  assert.equal(parseCommercialEvent('{"type":"commercial"'), undefined);
  assert.equal(
    parseCommercialEvent(
      JSON.stringify({ type: 'notification', notification: { pubsub: '{"type":"commercial"' } }),
    ),
    undefined,
  );
  assert.equal(parseCommercialEvent('{"type":"commercial_preview","length":30}'), undefined);
});

test('inspectGqlResponse extracts subscription status, display name, and trusted avatars from GQL payloads', () => {
  const silentAvatar =
    'https://static-cdn.jtvnw.net/user-default-pictures-uv/silent-profile_image-70x70.png';
  const batch = [
    {
      data: {
        user: {
          login: 'silent',
          displayName: 'Silent',
          profileImageURL: silentAvatar,
          self: { subscriptionBenefit: { id: 'sub-1', tier: '1000' } },
        },
      },
    },
    {
      data: {
        streamPlaybackAccessToken: {
          value: JSON.stringify({ channel: 'turbo_chan', hide_ads: true }),
          signature: 'sig',
        },
      },
    },
    {
      data: {
        streamPlaybackAccessToken: {
          value: JSON.stringify({ channel: 'silent', hide_ads: false }),
          signature: 'sig',
        },
      },
    },
    {
      data: {
        user: {
          login: 'unsubbed',
          displayName: 'Unsubbed',
          profileImageURL: 'https://evil.example/avatar.png',
          self: { subscriptionBenefit: null },
        },
      },
    },
  ];

  assert.deepEqual(inspectGqlResponse(batch), [
    { channel: 'silent', avatar: silentAvatar, displayName: 'Silent', subscribed: true },
    { channel: 'turbo_chan', subscribed: true },
    { channel: 'unsubbed', displayName: 'Unsubbed', subscribed: false },
  ]);
  // A token with hide_ads: false alone must not mark a channel as unsubscribed.
  assert.deepEqual(
    inspectGqlResponse({
      data: {
        streamPlaybackAccessToken: {
          value: JSON.stringify({ channel: 'silent', hide_ads: false }),
          signature: 'sig',
        },
      },
    }),
    [],
  );
});

test('fetchTwitchChannelProfile fetches trusted avatar and display name from public GQL', async () => {
  const avatar = 'https://static-cdn.jtvnw.net/jtv_user_pictures/silent-profile_image-70x70.png';
  const profile = await fetchTwitchChannelProfile(async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string };
    assert.ok(body.query?.includes('user(login: "silent")'));
    assert.equal(init?.credentials, 'omit');
    return Response.json({ data: { user: { displayName: 'Silent', profileImageURL: avatar } } });
  }, 'Silent');
  assert.deepEqual(profile, { avatar, displayName: 'Silent' });

  const untrusted = await fetchTwitchChannelProfile(
    async () =>
      Response.json({
        data: {
          user: { displayName: 'Bad', profileImageURL: 'https://evil.example/avatar.png' },
        },
      }),
    'bad',
  );
  assert.deepEqual(untrusted, { displayName: 'Bad' });
});

test('blankAdSegments trims stale leading prerolls, strips EXT-X-START, and serves format-matched blanks', async () => {
  const base = 'https://use12.playlist.ttvnw.net/v1/playlist/demo.m3u8';
  const transition = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-START:TIME-OFFSET=0.000',
    '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad"',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:2.000,Amazon|ad1',
    'https://cdn.cloudfront.hls.ttvnw.net/v1/segment/ad1.ts',
    '#EXTINF:2.000,Amazon|ad2',
    'https://cdn.cloudfront.hls.ttvnw.net/v1/segment/ad2.ts',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:2.000,live',
    'https://cdn.cloudfront.hls.ttvnw.net/v1/segment/live0.ts',
    '#EXTINF:2.000,live',
    'https://cdn.cloudfront.hls.ttvnw.net/v1/segment/live1.ts',
  ].join('\n');

  const detected = detectAds(transition);
  assert.equal(detected.kind, 'ssai');
  assert.equal(detected.trailingLiveOnly, true);
  assert.equal(detected.liveSegments, 2);

  const blanks: string[] = [];
  const trimmed = blankAdSegments(transition, base, (uri) => blanks.push(uri));
  assert.deepEqual(blanks, []);
  assert.equal(trimmed.includes('#EXT-X-START:'), false);
  assert.match(trimmed, /^#EXT-X-MEDIA-SEQUENCE:2$/m);
  assert.match(trimmed, /^#EXT-X-DISCONTINUITY-SEQUENCE:1$/m);
  assert.deepEqual(
    trimmed.split('\n').filter((line) => line.startsWith('https:')),
    [
      'https://cdn.cloudfront.hls.ttvnw.net/v1/segment/live0.ts',
      'https://cdn.cloudfront.hls.ttvnw.net/v1/segment/live1.ts',
    ],
  );

  const tsBlank = blankSegmentResponse(
    'https://cdn.cloudfront.hls.ttvnw.net/v1/segment/CuIC_extensionless_token',
  );
  assert.equal(tsBlank.headers.get('content-type'), 'video/mp2t');
  const tsBytes = new Uint8Array(await tsBlank.arrayBuffer());
  assert.equal(tsBytes.length, 376);
  assert.equal(tsBytes[0], 0x47);
  assert.equal(tsBytes[188], 0x47);

  const mp4Blank = blankSegmentResponse('https://cdn.cloudfront.hls.ttvnw.net/v1/segment/ad1.m4s');
  assert.equal(mp4Blank.headers.get('content-type'), 'video/mp4');
  const mp4 = Buffer.from(await mp4Blank.arrayBuffer());
  assert.equal(mp4.toString('ascii', 4, 8), 'ftyp');
  const nextBox = mp4.readUInt32BE(0);
  assert.equal(mp4.toString('ascii', nextBox + 4, nextBox + 8), 'moov');
  assert.ok(nextBox + mp4.readUInt32BE(nextBox) <= mp4.length);

  const mappedFormats: Array<[string, string | undefined]> = [];
  const mappedAd = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-MAP:URI="https://cdn.cloudfront.hls.ttvnw.net/v1/segment/init_token"',
    '#EXTINF:2.000,Amazon|ad1',
    'https://cdn.cloudfront.hls.ttvnw.net/v1/segment/frag_token',
  ].join('\n');
  blankAdSegments(mappedAd, base, (uri, fmt) => mappedFormats.push([uri, fmt]));
  assert.deepEqual(mappedFormats, [
    ['https://cdn.cloudfront.hls.ttvnw.net/v1/segment/frag_token', 'mp4'],
    ['https://cdn.cloudfront.hls.ttvnw.net/v1/segment/init_token', 'mp4'],
  ]);
});

test('a failed HD probe frees its slot while the other three requests are still pending', async (t) => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const release = gate();
  const started: string[] = [];
  const pending: AbortSignal[] = [];
  const pool = createBackupPool({
    channel: 'demo',
    getHeaders: () => ({}),
    candidates: ['slow1', 'slow2', 'slow3', 'failed', 'winner', 'unused'].map((id) => ({
      ...hd,
      id,
      platform: id,
    })),
    request: async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 'gql.twitch.tv') {
        const { variables } = JSON.parse(String(init?.body));
        const id = variables.platform;
        started.push(id);
        if (id === 'failed') {
          await release.wait;
          throw new Error('Unavailable');
        }
        if (id.startsWith('slow')) {
          const signal = init!.signal!;
          pending.push(signal);
          await once(signal, 'abort');
          signal.throwIfAborted();
        }
        return tokenResponse(variables);
      }
      if (url.hostname === 'usher.ttvnw.net') return new Response(playlist('fast'));
      return new Response(windowAt(10));
    },
  });
  const search = pool.fetchCleanBackup(target, controller.signal, { tier: 'hd' });
  assert.deepEqual(started, ['slow1', 'slow2', 'slow3', 'failed']);
  release.open();
  await setImmediate();
  assert.deepEqual(started, ['slow1', 'slow2', 'slow3', 'failed', 'winner']);
  const winner = await search;
  assert.equal(winner?.candidateId, 'winner');
  assert.equal(winner?.variant.height, 1080);
  assert.equal(
    pending.every((signal) => signal.aborted),
    true,
  );
});

test('a full-target HD winner aborts the other probe while its token is pending', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let slowSignal: AbortSignal | null | undefined;
  const pool = createBackupPool({
    request: async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 'gql.twitch.tv') {
        const { variables } = JSON.parse(String(init?.body));
        if (variables.playerType === 'slow-hd') {
          slowSignal = init?.signal;
          assert.ok(slowSignal);
          await once(slowSignal, 'abort');
          slowSignal.throwIfAborted();
        }
        return tokenResponse(variables);
      }
      if (url.hostname === 'usher.ttvnw.net') return new Response(playlist('fast'));
      return new Response(windowAt(10));
    },
    channel: 'demo',
    getHeaders: () => ({}),
    candidates: [hd, { id: 'slow@web', playerType: 'slow-hd', platform: 'web', hd: true }],
  });
  const winner = await pool.fetchCleanBackup(target, undefined, { tier: 'hd' });
  assert.equal(winner?.candidateId, hd.id);
  assert.equal(slowSignal?.aborted, true);
});

test('keeps 4s-segment HD backups active past 4.5s, aligns discontinuity-sequence across breaks, and rotates off dirty pinned backups without retrying them', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 50_000 });
  const makeLongWindow = (seq: number, live = seq, dseq?: number) =>
    [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:6',
      `#EXT-X-MEDIA-SEQUENCE:${seq}`,
      ...(dseq !== undefined ? [`#EXT-X-DISCONTINUITY-SEQUENCE:${dseq}`] : []),
      `#EXT-X-TWITCH-LIVE-SEQUENCE:${live}`,
      '#EXTINF:4.167,live',
      `https://test.ttvnw.net/${live}.ts`,
    ].join('\n');

  const { fetch, state, poll, backupRequests } = fixture();
  state.native = makeLongWindow(100);
  state.backupBody = (name) => makeLongWindow(name === 'backup1' ? 101 : 102);
  await fetch(master);
  assert.equal(await poll(), state.native);

  state.native = ad(101);
  assert.equal(await poll(), makeLongWindow(101));

  t.mock.timers.tick(5_500);
  backupRequests.length = 0;
  assert.equal(await poll(), makeLongWindow(101));
  assert.deepEqual(backupRequests, ['backup1']);

  t.mock.timers.tick(2_000);
  state.backupBody = (name) => (name === 'backup1' ? ad(101) : makeLongWindow(102));
  backupRequests.length = 0;
  assert.equal(await poll(), makeLongWindow(102));
  assert.deepEqual(backupRequests, ['backup1', 'backup2']);

  // IVS must not see the native discontinuity jump when it returns from the backup.
  t.mock.timers.tick(7_000);
  state.native = makeLongWindow(118, 103, 2);
  assert.equal(await poll(), makeLongWindow(103));
});

test('Twitch recovery counts known SSAI segment and planned CSAI durations once and excludes blank fallback', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const { fetch, state, events, poll } = fixture();
  await fetch(master);
  await poll();

  const at = (sec: number) => new Date(Date.UTC(2026, 0, 1) + sec * 1000).toISOString();
  const seg = (n: number, startSec: number, duration = 2, title = `Amazon|ad-${n}`) =>
    `#EXT-X-PROGRAM-DATE-TIME:${at(startSec)}\n#EXTINF:${duration},${title}\nhttps://test.ttvnw.net/${n}.ts`;
  const stitchedHeader = `#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:20\n#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="${at(40)}",DURATION=30,X-TV-TWITCH-AD-POD-FILLED-DURATION="30",X-TV-TWITCH-AD-POD-POSITION="0"`;

  // Pre-announced stitched marker over live video does not double-count before SSAI segments arrive.
  state.native = `${stitchedHeader}\n${seg(19, 38, 2, 'live')}`;
  await poll();
  assert.equal(events.at(-1)?.source, 'csai');
  assert.equal(events.at(-1)?.savedSec, undefined);

  // Rolling SSAI window counts each unique ad segment once across polls.
  state.backupBody = () => windowAt(21);
  state.native = `${stitchedHeader}\n${seg(20, 40, 2)}\n${seg(21, 42, 2)}`;
  await poll();
  assert.equal(events.at(-1)?.source, 'backup');
  assert.equal(events.at(-1)?.savedSec, 4);

  state.native = `${stitchedHeader}\n${seg(20, 40, 2)}\n${seg(21, 42, 2)}\n${seg(22, 44, 4.167)}`;
  state.backupBody = () => windowAt(22);
  await poll();
  assert.equal(events.at(-1)?.savedSec, 4.167);

  // Blank fallback marks segments handled without crediting time saved, even if backup returns next poll.
  state.backupBody = () => ad(23);
  state.native = `${stitchedHeader}\n${seg(22, 44, 4.167)}\n${seg(23, 48.167, 2)}`;
  await poll();
  assert.equal(events.at(-1)?.source, 'blank');
  assert.equal(events.at(-1)?.savedSec, undefined);

  t.mock.timers.tick(10_000);
  state.backupBody = () => windowAt(24);
  state.native = `${stitchedHeader}\n${seg(23, 48.167, 2)}\n${seg(24, 50.167, 2)}`;
  await poll();
  assert.equal(events.at(-1)?.source, 'backup');
  assert.equal(events.at(-1)?.savedSec, 2);

  // Ending the break clears seen segments so a future break can credit again.
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(3_000);
    state.native = windowAt(30 + i);
    await poll();
  }
  assert.equal(events.at(-1)?.state, 'idle');

  // Non-stitched twitch-maf-ad with PLANNED-DURATION merges overlapping ranges and avoids SSAI double-credit.
  state.native = [
    '#EXTM3U',
    '#EXT-X-MEDIA-SEQUENCE:40',
    `#EXT-X-DATERANGE:ID="maf-1",CLASS="twitch-maf-ad",START-DATE="${at(200)}",PLANNED-DURATION=60.000`,
    `#EXT-X-DATERANGE:ID="maf-2",CLASS="twitch-maf-ad",START-DATE="${at(200)}",PLANNED-DURATION=60.000`,
    `#EXT-X-DATERANGE:ID="maf-3",CLASS="twitch-maf-ad",START-DATE="${at(230)}",PLANNED-DURATION=60.000`,
    '#EXTINF:2,live',
    'https://test.ttvnw.net/40.ts',
  ].join('\n');
  await poll();
  assert.equal(events.at(-1)?.source, 'csai');
  assert.equal(events.at(-1)?.savedSec, 90);
  await poll();
  assert.equal(events.at(-1)?.source, 'csai');
  assert.equal(events.at(-1)?.savedSec, undefined);

  // SSAI segments inside an already-credited planned range do not double-count.
  state.backupBody = () => windowAt(42);
  state.native = `#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:41\n#EXT-X-PROGRAM-DATE-TIME:${at(210)}\n#EXTINF:2,Amazon|ad-41\nhttps://test.ttvnw.net/41.ts`;
  await poll();
  assert.equal(events.at(-1)?.source, 'backup');
  assert.equal(events.at(-1)?.savedSec, undefined);
});

test('Twitch does not recount ad segments across quality switches, master reloads, or short clean gaps', async () => {
  const events: Activity[] = [];
  const at = (sec: number) => new Date(Date.UTC(2026, 0, 1) + sec * 1000).toISOString();
  const seg = (n: number, quality: string, title = `Amazon|ad-${n}`) =>
    `#EXT-X-PROGRAM-DATE-TIME:${at(n * 2)}\n#EXTINF:2,${title}\nhttps://test.ttvnw.net/${quality}/${n}.ts`;
  const multiMaster = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:RESOLUTION=1920x1080,CODECS="avc1.4d40",FRAME-RATE=60',
    cdn + 'native1080.m3u8',
    '#EXT-X-STREAM-INF:RESOLUTION=1280x720,CODECS="avc1.4d40",FRAME-RATE=60',
    cdn + 'native720.m3u8',
  ].join('\n');
  let body1080 = '';
  let body720 = '';
  let backupSeq = 20;

  const fetch = filterPlaylists(
    async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 'gql.twitch.tv') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        return tokenResponse(body.variables);
      }
      if (url.hostname === 'usher.ttvnw.net') {
        if (url.searchParams.get('sig') === 'sig-site-android') {
          return new Response(
            [
              '#EXTM3U',
              '#EXT-X-STREAM-INF:RESOLUTION=1920x1080,CODECS="avc1.4d40",FRAME-RATE=60',
              cdn + 'b1080.m3u8',
              '#EXT-X-STREAM-INF:RESOLUTION=1280x720,CODECS="avc1.4d40",FRAME-RATE=60',
              cdn + 'b720.m3u8',
            ].join('\n'),
          );
        }
        return new Response(multiMaster);
      }
      if (url.href === cdn + 'native1080.m3u8') return new Response(body1080);
      if (url.href === cdn + 'native720.m3u8') return new Response(body720);
      if (url.href.startsWith(cdn + 'b')) return new Response(windowAt(backupSeq++));
      return new Response('not found', { status: 404 });
    },
    {
      candidates: [hd],
      onActivity: (event) => events.push(event),
    },
  );

  const credited = () => events.reduce((sum, event) => sum + (event.savedSec ?? 0), 0);
  await fetch(master);

  // 6s break on 1080p, switch to 720p, then reload master: still 6s total.
  body1080 = `#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:10\n${seg(10, '1080')}\n${seg(11, '1080')}\n${seg(12, '1080')}`;
  body720 = `#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:10\n${seg(10, '720')}\n${seg(11, '720')}\n${seg(12, '720')}`;
  await (await fetch(cdn + 'native1080.m3u8')).text();
  assert.equal(credited(), 6);
  await (await fetch(cdn + 'native720.m3u8')).text();
  assert.equal(credited(), 6);
  await fetch(master + '&reload=1');
  await (await fetch(cdn + 'native1080.m3u8')).text();
  assert.equal(credited(), 6);

  // Short clean gap (two trailing-live polls trigger clearBreakState) followed by a new 2s ad
  // while the old 6s segments are still in the window must total 8s, not 14s.
  const trailing = [
    '#EXTM3U',
    '#EXT-X-MEDIA-SEQUENCE:10',
    seg(10, '1080'),
    seg(11, '1080'),
    seg(12, '1080'),
    seg(13, '1080', 'live'),
    seg(14, '1080', 'live'),
    seg(15, '1080', 'live'),
  ].join('\n');
  body1080 = trailing;
  await (await fetch(cdn + 'native1080.m3u8')).text();
  await (await fetch(cdn + 'native1080.m3u8')).text();
  body1080 = `${trailing}\n${seg(16, '1080')}`;
  await (await fetch(cdn + 'native1080.m3u8')).text();
  assert.equal(credited(), 8);
});
