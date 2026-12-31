import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  extractGqlHeaders,
  fetchAccessToken,
  headersWithoutDeviceId,
  postGql,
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
import { recovery } from '../src/platforms/Twitch/playback/recovery.ts';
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

function recordings(available: boolean, id = '999') {
  const edges = available ? [{ node: { id, status: 'RECORDING' } }] : [];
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
    master: playlist('native'),
    recording: '999',
    native: windowAt(10) as string | Promise<string>,
    token: tokenResponse,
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
          return Response.json(recordings(state.archiveAvailable, state.recording));
        }
        return state.token(body.variables);
      }
      if (url.hostname === 'usher.ttvnw.net') {
        if (url.pathname.startsWith('/vod/')) return new Response(playlist('archive'));
        const sig = url.searchParams.get('sig') ?? '';
        if (sig === 'sig-site-android') return new Response(firstMaster);
        if (sig === 'sig-embed-web') return new Response(playlist('backup2'));
        return new Response(state.master);
      }
      if (url.href.startsWith(cdn + 'native')) return new Response(await state.native);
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

for (const change of ['quality', 'master'] as const) {
  test('a ' + change + ' switch during a break still ends it once', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 10_000 });
    const { fetch, state, events, poll } = fixture();
    const second = cdn + 'native720.m3u8';
    state.master +=
      '\n' + playlist('native720').replace('#EXTM3U\n', '').replace('1920x1080', '1280x720');
    await fetch(master);
    for (let i = 0; i < 3; i++) await fetch(second);
    state.native = ad(11);
    await poll();
    if (change === 'master') await fetch(master);
    else t.mock.timers.tick(6_000);
    const next = change === 'master' ? media : second;
    const idleAt = change === 'master' ? 16 : 15;
    state.native = windowAt(12);
    await fetch(next);
    assert.equal(events.at(-1)?.state, 'blocking');
    for (let n = 14; n <= 17; n++) {
      t.mock.timers.tick(2_000);
      state.native = windowAt(n);
      await fetch(next);
      assert.equal(events.at(-1)?.state, n < idleAt ? 'blocking' : 'idle');
    }
    assert.deepEqual(
      events.map((e) => e.state),
      ['blocking', 'idle'],
    );
    state.native = ad(18);
    state.backupBody = () => windowAt(18);
    await fetch(next);
    assert.equal(events.at(-1)?.state, 'blocking');
  });
}

test('a late response from a previous rendition cannot reopen an ended break', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 10_000 });
  const { fetch, state, events, poll } = fixture();
  state.master +=
    '\n' + playlist('native720').replace('#EXTM3U\n', '').replace('1920x1080', '1280x720');
  await fetch(master);
  state.native = ad(11);
  await poll();
  const pending = gate();
  state.native = pending.wait.then(() => ad(12));
  const late = poll();
  for (let n = 13; n <= 15; n++) {
    t.mock.timers.tick(2_000);
    state.native = windowAt(n);
    await fetch(cdn + 'native720.m3u8');
  }
  assert.equal(events.at(-1)?.state, 'idle');
  pending.open();
  await late;
  assert.deepEqual(
    events.map((event) => event.state),
    ['blocking', 'idle'],
  );
});

test('a polled rendition stays in the catalog across preview masters', async () => {
  const { fetch, state, poll } = fixture();
  await fetch(master);
  for (let n = 0; n < 32; n++) {
    await poll();
    state.master = Array.from({ length: 5 }, (_, i) => playlist('preview' + n + '-' + i)).join(
      '\n',
    );
    await fetch(master.replace('demo.', 'preview.'));
  }
  state.native = ad(11);
  assert.equal(await poll(), windowAt(11));
});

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

const timedOut = () => new DOMException('Timed out', 'TimeoutError');

function mockPlaybackDeadlines(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const timer = new AbortController();
    setTimeout(() => timer.abort(timedOut()), ms);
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
  const late = gate();
  let activeSignal: AbortSignal | null | undefined;
  state.backupBody = async (name, signal) => {
    if (name === 'backup2') return ad(12);
    activeSignal = signal;
    await late.wait;
    return windowAt(12);
  };
  backupRequests.length = 0;
  const pending = poll();
  await setImmediate();
  for (const ms of [1000, 1500, 300]) {
    t.mock.timers.tick(ms);
    await setImmediate();
  }
  assert.equal(activeSignal?.aborted, true);
  assert.ok((await Promise.race([pending, setImmediate('still waiting')])).includes(cdn + '2.ts'));
  late.open();
  await setImmediate();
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

test('a restarted recording replaces the ended archive and starts a fresh cursor', async () => {
  const { fetch, state, events, poll } = fixture();
  state.archiveAvailable = true;
  state.native = ad(11);
  state.backupBody = () => ad(11);
  await fetch(master);
  assert.match(await poll(), /2\.ts/);
  assert.equal(events.at(-1)?.source, 'archive');
  state.archiveBody += '\n#EXT-X-ENDLIST';
  state.native = ad(14);
  await poll();
  assert.equal(events.at(-1)?.source, 'blank');
  state.recording = '1000';
  state.native = ad(15);
  state.archiveBody = '#EXTM3U\n#EXTINF:10,\nnew.ts';
  const next = await poll();
  assert.equal(state.archiveRequests, 2);
  assert.equal(events.at(-1)?.source, 'archive');
  assert.match(next, /#EXT-X-MEDIA-SEQUENCE:15\n/);
  assert.match(next, /new\.ts/);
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

test('GQL capture follows current device headers and rewrites only a copy', () => {
  const request = new Request('https://gql.twitch.tv/gql', { headers: { 'Device-ID': 'alias' } });
  const headers = new Headers({ 'X-Device-Id': 'primary', 'Device-ID': 'fallback' });
  assert.deepEqual(extractGqlHeaders(request, { headers }), { 'X-Device-Id': 'primary' });
  assert.equal(headersWithoutDeviceId(request, { headers }).has('X-Device-Id'), false);
  assert.equal(headers.get('X-Device-Id'), 'primary');
  headers.delete('X-Device-Id');
  assert.deepEqual(extractGqlHeaders(request, { headers }), { 'X-Device-Id': 'fallback' });
  assert.equal(headersWithoutDeviceId(request).has('Device-ID'), false);
  assert.deepEqual(extractGqlHeaders(request), { 'X-Device-Id': 'alias' });
});

test('blocks edge.ads.twitch.tv everywhere and amazon-adsystem.com on VOD pages', async () => {
  let path = '/demo';
  const native = Promise.resolve(new Response('native'));
  const fetch = filterPlaylists(() => native, { getPathname: () => path });
  const amazon = 'https://aax.amazon-adsystem.com/e/dtb/bid';
  assert.equal(await (await fetch('https://edge.ads.twitch.tv/v1/ad')).text(), '');
  assert.equal(fetch(amazon), native);
  path = '/videos/12345';
  assert.equal(await (await fetch(amazon)).text(), '');
  assert.equal(fetch('https://gql.twitch.tv/gql'), native);
});

test('clean Twitch requests skip URL and route reads without missing disguised ad hosts', async (t) => {
  const native = Promise.resolve(new Response('segment'));
  const getPathname = t.mock.fn(() => '/videos/12345');
  const fetch = filterPlaylists(() => native, { getPathname });
  const parse = t.mock.method(globalThis, 'URL');
  assert.equal(fetch('https://test.ttvnw.net/v1/segment/1.ts'), native);
  assert.equal(fetch('https://vod.cloudfront.net/edge.ads.twitch.tv/1.ts'), native);
  assert.equal(fetch('https://spade.twitch.tv/track'), native);
  assert.equal(fetch('https://example.org/edge.ads.twitch.tv'), native);
  assert.equal(fetch('/api/events'), native);
  assert.equal(parse.mock.callCount(), 0);
  assert.equal(getPathname.mock.callCount(), 0);

  for (const url of [
    'https://EDGE.ADS.TWITCH.TV/1.ts',
    '//edge.ads.twitch.tv/1.ts',
    '/\\edge.ads.twitch.tv/1.ts',
    'https://www.twitch.tv@edge.ads.twitch.tv/1.ts',
    'https://sub.edge.ads.twitch.tv/1.ts',
    'https://test.ttvnw.net.edge.ads.twitch.tv/1.ts',
    'https://test.ttvnw.net@aax.amazon-adsystem.com/1.ts',
    'https://%65dge.ads.twitch.tv/1.ts',
    'https://edge.%61ds.twitch.tv/1.ts',
  ]) {
    assert.equal(await (await fetch(url)).text(), '');
  }
  assert.equal(getPathname.mock.callCount(), 1);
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

test('archiveWindow resolves and checks every URL it serves, and only those', () => {
  const base = 'https://vod.cloudfront.net/abc/index-dvr.m3u8';
  const evil = 'https://example.org/x';
  const build = (uris: string[], { key = 'k', map = 'init.mp4', partKey = 'p' } = {}) =>
    [
      '#EXTM3U',
      `#EXT-X-SESSION-KEY:METHOD=AES-128,URI="${key}"`,
      `#EXT-X-MAP:URI="${map}"`,
      ...uris.flatMap((uri) => [
        `#EXT-X-KEY:METHOD=AES-128,URI="${partKey}"`,
        '#EXTINF:10.000,',
        uri,
      ]),
    ].join('\n');
  const uris = Array.from({ length: 50 }, (_, i) => `${i}.mp4`);
  const served = (body: string) =>
    archiveWindow(body, base, null, 50)
      ?.text.match(/https:[^"\n]+/g)
      ?.map((url) => url.slice(31));

  const newest = ['k', 'init.mp4', 'p', '48.mp4', 'p', '49.mp4'];
  assert.deepEqual(served(build(uris)), newest);
  assert.deepEqual(served(build([evil, 'http://[', ...uris.slice(2)])), newest);

  assert.equal(served(build([...uris.slice(0, 48), evil, '49.mp4'])), undefined);
  assert.equal(served(build([...uris.slice(0, 49), 'http://['])), undefined);
  assert.equal(served(build(uris, { key: evil })), undefined);
  assert.equal(served(build(uris, { map: evil })), undefined);
  assert.equal(served(build(uris, { partKey: evil })), undefined);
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

// Counts the token requests of each search with the real candidate list.
function outageFixture() {
  const state = {
    tokens: 0,
    refuseToken: (() => undefined) as (anonymous: boolean, body: string) => Response | undefined,
    refuseMaster: () => false,
    body: windowAt(12),
  };
  const pool = createBackupPool({
    channel: 'demo',
    getHeaders: () => ({ Authorization: 'OAuth test' }),
    request: async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 'gql.twitch.tv') {
        state.tokens++;
        const anonymous = !new Headers(init?.headers).has('authorization');
        const refusal = state.refuseToken(anonymous, String(init?.body));
        return refusal ?? tokenResponse(JSON.parse(String(init?.body)).variables);
      }
      if (url.hostname === 'usher.ttvnw.net') {
        return new Response(playlist('backup1'), { status: state.refuseMaster() ? 403 : 200 });
      }
      return new Response(state.body);
    },
  });
  const search = async (forceFresh = false) => {
    state.tokens = 0;
    const found = await pool.fetchCleanBackup(target, null, { forceFresh });
    return { tokens: state.tokens, body: found?.body };
  };
  return { pool, state, search };
}

test('only fast refusals hold off another prewarm for that candidate', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const { pool, state } = outageFixture();
  const warm = async () => {
    state.tokens = 0;
    pool.prewarm();
    await setImmediate();
    return state.tokens;
  };
  state.refuseToken = (anonymous) => {
    if (anonymous) return new Response('', { status: 429 });
    throw new TypeError('Failed to fetch');
  };
  assert.equal(await warm(), 4);
  assert.equal(await warm(), 2, 'the offline candidates are still tried');

  state.refuseToken = () => undefined;
  state.refuseMaster = () => true;
  assert.equal(await warm(), 2);
  t.mock.timers.tick(29_999);
  assert.equal(await warm(), 0, 'both token and master refusals count');
  t.mock.timers.tick(1);
  assert.equal(await warm(), 4);

  t.mock.timers.tick(30_000);
  const slowMaster = warm();
  t.mock.timers.tick(500);
  assert.equal(await slowMaster, 4);
  state.refuseMaster = () => false;
  state.refuseToken = () => new Response('', { status: 503 });
  const slowToken = warm();
  t.mock.timers.tick(250);
  assert.equal(await slowToken, 4, 'a slow master can be prepared again right away');
  state.refuseToken = () => undefined;
  assert.equal(await warm(), 4, 'a slow token can be prepared again right away');
  assert.equal(await warm(), 0, 'clean masters stay cached');
});

for (const kind of ['token', 'master'] as const) {
  test(`an outage of every ${kind} halves the search until Twitch recovers`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
    const { pool, state, search } = outageFixture();
    const refuse = () => {
      if (kind === 'token') state.refuseToken = () => new Response('', { status: 503 });
      else state.refuseMaster = () => true;
    };
    refuse();
    assert.equal((await search()).tokens, 14, 'every candidate is asked once');
    assert.equal((await search()).tokens, 7);
    assert.equal((await search()).tokens, 7);
    assert.equal((await search(true)).tokens, 14, 'a periodic upgrade tries every backup');
    assert.equal(pool.hasCachedMaster(), false);
    assert.equal(pool.hasRecentRefusal(), true);
    t.mock.timers.tick(30_000);
    assert.equal(pool.hasRecentRefusal(), false);
    assert.equal((await search()).tokens, 14, 'an old outage cannot narrow a later break');

    state.refuseToken = () => undefined;
    state.refuseMaster = () => false;
    assert.equal((await search()).body, windowAt(12), 'recovery is used in the same search');
    assert.equal(pool.hasCachedMaster(), true);
    assert.equal(pool.hasRecentRefusal(), false);

    state.body = ad(12);
    await search();
    refuse();
    t.mock.timers.tick(10_000);
    assert.equal((await search()).tokens, 14, 'a recovery forgets the refusals before it');
  });
}

test('a partial recovery is found in one search per session type and two per candidate', async () => {
  const refusal = () => new Response('', { status: 503 });
  for (const recovered of [true, false]) {
    for (const searches of [1, 2]) {
      const { state, search } = outageFixture();
      state.refuseToken = refusal;
      for (let i = 0; i < searches; i++) await search();
      state.refuseToken = (anonymous) => (anonymous === recovered ? undefined : refusal());
      assert.equal((await search()).body, windowAt(12));
    }
  }
  for (let recovered = 0; recovered < 14; recovered++) {
    const { state, search } = outageFixture();
    const asked: string[] = [];
    state.refuseToken = (anonymous, body) => {
      const { playerType, platform } = JSON.parse(body).variables;
      const id = [playerType, platform, anonymous].join();
      if (!asked.includes(id)) asked.push(id);
      return asked.length === 14 && id === asked[recovered] ? undefined : refusal();
    };
    await search();
    const bodies = [(await search()).body, (await search()).body];
    assert.ok(bodies.includes(windowAt(12)));
  }
});

test('slow refusals cannot keep the last HD backup out of every search', async (t) => {
  mockPlaybackDeadlines(t);
  for (const [delay, upgrade] of [
    [400, false],
    [500, false],
    [800, false],
    [500, true],
  ] as const) {
    let outage = true;
    const pool = createBackupPool({
      channel: 'demo',
      getHeaders: () => ({}),
      candidates: Array.from({ length: 11 }, (_, i) => ({
        ...hd,
        id: String(i),
        platform: String(i),
      })),
      request: async (input, init) => {
        if (outage) return new Response('', { status: 503 });
        const url = new URL(String(input));
        await new Promise<void>((resolve) => {
          setTimeout(resolve, delay);
          init?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        init?.signal?.throwIfAborted();
        if (url.hostname === 'gql.twitch.tv')
          return tokenResponse(JSON.parse(String(init?.body)).variables);
        if (url.hostname === 'usher.ttvnw.net') {
          return url.searchParams.get('sig') === 'sig-site-10'
            ? new Response(playlist('last'))
            : new Response('', { status: 503 });
        }
        return new Response(windowAt(12));
      },
    });

    await pool.fetchCleanBackup(target, null, { tier: 'hd' });
    outage = false;
    let winner;
    for (let poll = 0; poll < 4 && !winner; poll++) {
      const search = pool.fetchCleanBackup(target, null, {
        tier: 'hd',
        deadline: AbortSignal.timeout(upgrade ? 2800 : 1500),
        ...(upgrade && { forceFresh: true, newSessionUntil: Date.now() + 1800 }),
      });
      for (let ms = 0; ms < 3000; ms += 100) {
        t.mock.timers.tick(100);
        await setImmediate();
      }
      winner = await search;
      if (upgrade) t.mock.timers.tick(7000);
    }
    assert.equal(winner?.candidateId, '10', `${delay} ms per request, upgrade ${upgrade}`);
  }
});

test('missing answers and partial refusals never narrow the search', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const offline = outageFixture();
  offline.state.refuseToken = () => new Response('', { status: 503 });
  assert.equal((await offline.search()).tokens, 14);
  offline.state.refuseToken = () => {
    throw new TypeError('Failed to fetch');
  };
  assert.equal((await offline.search()).tokens, 7);
  assert.equal((await offline.search()).tokens, 14);
  assert.equal((await offline.search()).tokens, 14);
  assert.equal(offline.pool.hasRecentRefusal(), false);

  const partial = outageFixture();
  partial.state.body = ad(12);
  partial.state.refuseToken = (anonymous) =>
    anonymous ? new Response('', { status: 503 }) : undefined;
  assert.equal((await partial.search()).tokens, 14);
  assert.equal((await partial.search()).tokens, 7, 'only the cooldown of dirty streams applies');
});

test('a token falls back to the full query unless Twitch is unavailable or limits requests', async () => {
  const missing = { errors: [{ message: 'PersistedQueryNotFound' }] };
  for (const relay of [false, true]) {
    for (const [status, expected] of [
      [200, { token: 'full', signature: 'sig' }],
      [400, { token: 'full', signature: 'sig' }],
      [403, { token: 'full', signature: 'sig' }],
      [500, { token: 'full', signature: 'sig' }],
      [429, null],
      [503, null],
    ] as const) {
      let calls = 0;
      const request: typeof fetch = async (_input, init) => {
        calls++;
        if (!JSON.parse(String(init?.body)).query) return Response.json(missing, { status });
        return Response.json({
          data: { streamPlaybackAccessToken: { value: 'full', signature: 'sig' } },
        });
      };
      // The page answers the worker with the parsed result.
      const transport = async (body: string) => ({
        status: 200,
        body: JSON.stringify(await postGql(request, JSON.parse(body), {}, {})),
      });
      const token = await fetchAccessToken(request, 'demo', hd, {}, relay ? { transport } : {});
      assert.deepEqual(token, expected);
      assert.equal(calls, expected ? 2 : 1);
    }
  }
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
        if (lookups === 3) {
          controller.abort();
          assert.equal(init?.signal?.aborted, true, 'a cancelled poll cancels its load');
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

// Every request waits until the test answers it.
function slowFixture(candidates = [hd], ignoreAbort = false) {
  const reset = new AbortController();
  const open: { kind: string; signal: AbortSignal; answer: (body?: string) => void }[] = [];
  const sent: string[] = [];
  const recordingIds: string[] = [];
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const body = String(init?.body ?? '');
    const vod = url.pathname.startsWith('/vod/') || body.includes('"isVod":true');
    const master = url.hostname === 'usher.ttvnw.net';
    const kind = body.includes('videos(')
      ? 'lookup'
      : (vod ? 'vod-' : '') + (body ? 'token' : master ? 'master' : 'media');
    sent.push(kind);
    if (kind === 'vod-token') recordingIds.push(JSON.parse(body).variables.vodID);
    const signal = init!.signal!;
    const answers: Record<string, () => Response> = {
      lookup: () => Response.json(recordings(true)),
      token: () => tokenResponse(hd),
      'vod-token': () => Response.json(vodToken),
      master: () => new Response(playlist('session' + sent.length)),
      'vod-master': () => new Response(playlist('archive')),
      media: () => new Response(windowAt(12)),
    };
    return new Promise((resolve, reject) => {
      if (!ignoreAbort) signal.addEventListener('abort', () => reject(signal.reason));
      open.push({
        kind,
        signal,
        answer: (text) => resolve(text ? new Response(text) : answers[kind]!()),
      });
    });
  };
  const pool = createBackupPool({
    channel: 'demo',
    getHeaders: () => ({}),
    hasSession: () => true,
    candidates,
    prewarmSignal: reset.signal,
    request,
  });
  const answer = async (kind: string, body?: string) => {
    for (let i = 0; i < 100 && !open.length; i++) await setImmediate();
    const next = open.shift();
    assert.equal(next?.kind, kind);
    next?.answer(body);
    await setImmediate();
  };
  return { pool, open, sent, answer, reset, request, recordingIds };
}

test('a search that runs out of time leaves its load to the next search', async () => {
  const { pool, open, sent, answer, reset } = slowFixture();
  const search = () => {
    const cancel = new AbortController();
    const deadline = new AbortController();
    const result = pool.fetchCleanBackup(target, cancel.signal, { deadline: deadline.signal });
    return { cancel, result, expire: () => deadline.abort(timedOut()) };
  };

  const first = search();
  await answer('token');
  first.expire();
  assert.equal(await first.result, undefined);
  assert.equal(open[0]?.signal.aborted, false);

  const second = search();
  assert.deepEqual(sent, ['token', 'master']);
  await answer('master');
  await answer('media');
  assert.equal((await second.result)?.body, windowAt(12));
  assert.deepEqual(sent, ['token', 'master', 'media']);

  pool.invalidateCandidate(hd.id);
  const cancelled = search();
  cancelled.cancel.abort();
  assert.equal(await cancelled.result, undefined);
  assert.equal(open.shift()?.signal.aborted, true);

  const abandoned = search();
  abandoned.expire();
  assert.equal(await abandoned.result, undefined);
  assert.equal(open[0]?.signal.aborted, false);
  reset.abort();
  assert.equal(open[0]?.signal.aborted, true, 'a reset ends the loads that searches left behind');
});

test('a cancelled search stops the loads it inherited unless another search needs them', async () => {
  const { pool, open, sent, answer } = slowFixture([hd], true);
  for (let i = 0; i < 5; i++) {
    const deadline = new AbortController();
    const live = pool.fetchCleanBackup(target, null, { deadline: deadline.signal });
    const archive = pool.fetchArchivePlaylist(target, deadline.signal);
    deadline.abort(timedOut());
    await Promise.all([live, archive]);
  }
  assert.deepEqual(sent, ['token', 'lookup']);
  const cancel = new AbortController();
  const live = pool.fetchCleanBackup(target, cancel.signal);
  const archive = pool.fetchArchivePlaylist(target, cancel.signal);
  const other = pool.fetchCleanBackup(target);
  cancel.abort();
  await Promise.all([live, archive]);
  assert.deepEqual(
    open.map(({ signal }) => signal.aborted),
    [false, true],
  );
  await answer('token');
  await answer('lookup');
  assert.deepEqual(sent, ['token', 'lookup', 'master'], 'a late lookup cannot start a token');
  await answer('master');
  await answer('media');
  assert.equal((await other)?.body, windowAt(12));
});

test('a winning search stops a losing token inherited from an earlier deadline', async () => {
  const { pool, open, sent, answer } = slowFixture([hd, { ...hd, id: 'second' }], true);
  const deadline = new AbortController();
  const first = pool.fetchCleanBackup(target, null, { deadline: deadline.signal });
  deadline.abort(timedOut());
  await first;
  const second = pool.fetchCleanBackup(target);
  await answer('token');
  const losing = open.shift()!;
  await answer('master');
  await answer('media');
  assert.equal((await second)?.candidateId, hd.id);
  assert.equal(losing.signal.aborted, true);
  losing.answer();
  await setImmediate();
  assert.deepEqual(sent, ['token', 'token', 'master', 'media']);
});

test('each rendition keeps its own deadline handoff until it rejoins or goes idle', async () => {
  const other = { ...target, height: 720 };
  for (const idle of [target, other]) {
    const { pool, sent, open, answer } = slowFixture([hd], true);
    const poll = (variant: typeof target) => {
      const deadline = new AbortController();
      const owner = new AbortController();
      const live = pool.fetchCleanBackup(variant, null, {
        deadline: deadline.signal,
        retainUntil: owner.signal,
      });
      const archive = pool.fetchArchivePlaylist(variant, deadline.signal, owner.signal);
      return { owner, deadline, done: Promise.all([live, archive]) };
    };
    const first = poll(target);
    const second = poll(other);
    first.deadline.abort(timedOut());
    second.deadline.abort(timedOut());
    await Promise.all([first.done, second.done]);
    (idle === target ? first : second).owner.abort();
    assert.deepEqual(sent, ['token', 'lookup']);
    assert.ok(open.every(({ signal }) => !signal.aborted));

    const remaining = idle === target ? other : target;
    const cancel = new AbortController();
    const live = pool.fetchCleanBackup(remaining, cancel.signal);
    const archive = pool.fetchArchivePlaylist(remaining, cancel.signal);
    (idle === target ? second : first).owner.abort();
    assert.ok(open.every(({ signal }) => !signal.aborted));
    cancel.abort();
    await Promise.all([live, archive]);
    assert.ok(open.every(({ signal }) => signal.aborted));
    await answer('token');
    await answer('lookup');
    assert.deepEqual(sent, ['token', 'lookup']);
  }
});

test('a cancelled HD refresh cannot interrupt a prewarm, another rendition or a fresh session', async (t) => {
  mockPlaybackDeadlines(t);
  for (const mode of ['prewarm', 'other', 'upgrade', 'shared']) {
    const { pool, sent, answer, open } = slowFixture();
    if (mode === 'prewarm') pool.prewarm();
    const active = pool.fetchCleanBackup(target, null, { forceFresh: mode === 'upgrade' });
    const cancel = new AbortController();
    const joined = mode === 'shared' && pool.fetchCleanBackup(target, cancel.signal);
    const other = mode === 'other' ? { ...target, height: 720 } : target;
    const fresh = pool.fetchCleanBackup(other, cancel.signal, { forceFresh: true });
    cancel.abort();
    assert.equal(await fresh, undefined);
    if (joined) assert.equal(await joined, undefined);
    assert.deepEqual(sent, ['token']);
    assert.equal(open[0]?.signal.aborted, false);
    for (const kind of ['token', 'master', 'media']) await answer(kind);
    assert.equal((await active)?.variant.height, 1080);
  }
});

test('a dirty active playlist cannot invalidate a replacement master for another rendition', async (t) => {
  mockPlaybackDeadlines(t);
  for (const ready of [false, true]) {
    const { pool, request, open, sent, answer } = slowFixture();
    const poll = recovery({ pool, request, target, channel: 'demo', onBlankUri: () => {} });
    const first = poll(1, ad(10), media);
    for (const kind of ['token', 'master', 'media']) await answer(kind);
    assert.equal(await first, windowAt(12));

    const refresh = pool.fetchCleanBackup({ ...target, height: 720 }, null, { forceFresh: true });
    await answer('token');
    if (ready) await answer('master');
    const pending = open.shift()!;
    const second = poll(2, ad(12), media);
    await answer('media', ad(12));
    assert.equal(pending.signal.aborted, false);
    pending.answer();
    if (!ready) await answer('media', windowAt(13));
    await answer('media', windowAt(13));
    assert.equal((await refresh)?.variant.height, 1080);
    assert.equal(await second, windowAt(13));
    assert.ok(!sent.includes('lookup'));
  }
});

test('a session kept from an unfinished search is used once instead of replaced', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const { pool, sent, answer } = slowFixture();
  const expire = async (forceFresh: boolean, ...kinds: string[]) => {
    const deadline = new AbortController();
    const result = pool.fetchCleanBackup(target, null, { deadline: deadline.signal, forceFresh });
    for (const kind of kinds) await answer(kind);
    deadline.abort(timedOut());
    assert.equal(await result, undefined);
  };
  await expire(true, 'token');
  await answer('master');

  const upgrade = pool.fetchCleanBackup(target, null, { forceFresh: true });
  await setImmediate();
  assert.deepEqual(sent, ['token', 'master', 'media']);
  await answer('media', ad(10));
  assert.equal(await upgrade, undefined);
  assert.equal(sent.length, 3);
  assert.equal(await pool.fetchCleanBackup(target), undefined, 'the ad starts a cooldown');
  assert.equal(sent.length, 3);

  // A session that was clean before can be tied to a new ad, so it is still replaced at once.
  t.mock.timers.tick(10_000);
  const clean = pool.fetchCleanBackup(target);
  for (const kind of ['token', 'master', 'media']) await answer(kind);
  const previous = await clean;
  assert.ok(previous);
  assert.equal(previous.body, windowAt(12));
  assert.ok(pool.hasCachedMaster(previous));
  const next = pool.fetchCleanBackup(target);
  await setImmediate();
  await answer('media', ad(12));
  for (const kind of ['token', 'master', 'media']) await answer(kind);
  assert.equal((await next)?.body, windowAt(12));
  assert.equal(
    pool.hasCachedMaster(previous),
    false,
    'the same backup now has a different session',
  );
});

test('an HD upgrade can finish a session after the window for new ones closes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const { pool, sent, answer } = slowFixture();
  const options = { forceFresh: true, newSessionUntil: Date.now() + 1800 };
  const first = pool.fetchCleanBackup(target, null, options);
  await answer('token');
  t.mock.timers.tick(1800);
  await answer('master');
  await answer('media', ad(10));
  assert.equal(await first, undefined);
  const next = pool.fetchCleanBackup(target, null, options);
  assert.deepEqual(sent, ['token', 'master', 'media']);
  assert.equal(await next, undefined);
});

test('an upgrade interrupted during its first playlist can finish on the next probe', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const { pool, sent, answer, open } = slowFixture();
  const deadline = new AbortController();
  const first = pool.fetchCleanBackup(target, null, {
    forceFresh: true,
    deadline: deadline.signal,
  });
  await answer('token');
  await answer('master');
  assert.equal(open.shift()?.kind, 'media');
  deadline.abort(timedOut());
  assert.equal(await first, undefined);

  t.mock.timers.tick(10_000);
  const next = pool.fetchCleanBackup(target, null, { forceFresh: true });
  await answer('media');
  assert.equal((await next)?.body, windowAt(12));
  assert.deepEqual(sent, ['token', 'master', 'media', 'media']);
});

test('a recording that loads slower than one poll is ready for a later poll', async () => {
  const { pool, open, sent, answer } = slowFixture();
  const poll = () => {
    const deadline = new AbortController();
    const result = pool.fetchArchivePlaylist(target, deadline.signal);
    return { result, expire: () => deadline.abort(timedOut()) };
  };
  const first = poll();
  await answer('lookup');
  first.expire();
  assert.equal(await first.result, undefined, 'the poll does not wait past its deadline');
  assert.equal(open[0]?.signal.aborted, false);

  const second = poll();
  await answer('vod-token');
  await answer('vod-master');
  await answer('media');
  assert.equal((await second.result)?.body, windowAt(12));
  assert.deepEqual(sent, ['lookup', 'vod-token', 'vod-master', 'media']);
});

test('a poll that joined a hung recording load starts another while it has time', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { pool, open, sent, answer } = slowFixture();
  const deadline = new AbortController();
  const first = pool.fetchArchivePlaylist(target, deadline.signal);
  t.mock.timers.tick(1300);
  deadline.abort(timedOut());
  assert.equal(await first, undefined);

  const second = pool.fetchArchivePlaylist(target, new AbortController().signal);
  t.mock.timers.tick(1500);
  assert.equal(open.shift()?.signal.aborted, true);
  await setImmediate();
  assert.deepEqual(sent, ['lookup', 'lookup']);
  for (const kind of ['lookup', 'vod-token', 'vod-master', 'media']) await answer(kind);
  assert.equal((await second)?.body, windowAt(12));
});

test('simultaneous DVR callers share a failed lookup and allow the next poll to retry', async () => {
  let requests = 0;
  const pool = createBackupPool({
    channel: 'demo',
    getHeaders: () => ({}),
    request: async () => {
      requests++;
      return Response.error();
    },
  });
  const poll = () => pool.fetchArchivePlaylist(target);
  assert.deepEqual(await Promise.all([poll(), poll(), poll()]), [undefined, undefined, undefined]);
  assert.equal(requests, 1);
  assert.equal(await poll(), undefined);
  assert.equal(requests, 2);
});

test('the DVR deadline releases a poll even if the playlist answers late', async () => {
  const { pool, sent, answer, open } = slowFixture([], true);
  const deadline = new AbortController();
  const first = pool.fetchArchivePlaylist(target, deadline.signal);
  for (const kind of ['lookup', 'vod-token', 'vod-master']) await answer(kind);
  const stale = open.shift()!;
  deadline.abort(timedOut());
  assert.equal(await Promise.race([first, setImmediate('still waiting')]), undefined);
  assert.equal(stale.signal.aborted, true);
  const second = pool.fetchArchivePlaylist(target);
  stale.answer('invalid');
  await answer('media');
  assert.equal((await second)?.body, windowAt(12));
  assert.deepEqual(sent, ['lookup', 'vod-token', 'vod-master', 'media', 'media']);
});

test('a hung DVR step releases a waiting poll and retries only fresh access for the same recording', async (t) => {
  mockPlaybackDeadlines(t);
  const { pool, open, sent, answer, recordingIds } = slowFixture([hd], true);
  const deadline = new AbortController();
  const first = pool.fetchArchivePlaylist(target, deadline.signal);
  await answer('lookup');
  await answer('vod-token');
  t.mock.timers.tick(1300);
  deadline.abort(timedOut());
  assert.equal(await first, undefined);

  const stale = open.shift()!;
  const second = pool.fetchArchivePlaylist(target);
  t.mock.timers.tick(1500);
  await setImmediate();
  assert.equal(stale.signal.aborted, true);
  assert.deepEqual(sent, ['lookup', 'vod-token', 'vod-master', 'vod-token']);
  assert.deepEqual(recordingIds, ['999', '999']);
  stale.answer();
  await answer('vod-token');
  await answer('vod-master');
  await answer('media');
  assert.equal((await second)?.body, windowAt(12));
});

test('a timed-out DVR token cannot keep an old recording ID alive indefinitely', async (t) => {
  mockPlaybackDeadlines(t);
  const { pool, open, sent, answer, reset } = slowFixture();
  const first = pool.fetchArchivePlaylist(target);
  await answer('lookup');
  t.mock.timers.tick(2800);
  await first;
  assert.equal(open.shift()?.signal.aborted, true);
  const retry = pool.fetchArchivePlaylist(target);
  t.mock.timers.tick(2800);
  await retry;
  t.mock.timers.tick(10_000);
  const after = pool.fetchArchivePlaylist(target);
  assert.deepEqual(sent, ['lookup', 'vod-token', 'vod-token', 'lookup']);
  reset.abort();
  await after;
});

test('searches that time out leave at most one load per backup, and none for long', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const backups = Array.from({ length: 14 }, (_, i) => ({ ...hd, id: String(i), hd: i < 10 }));
  const { pool, open, sent, reset } = slowFixture(backups);
  const alive = () => open.filter(({ signal }) => !signal.aborted).length;
  const poll = async (forceFresh: boolean) => {
    const deadline = new AbortController();
    const options = { deadline: deadline.signal, forceFresh };
    const searches = (['hd', 'fallback'] as const).map((tier) =>
      pool.fetchCleanBackup(target, null, { ...options, tier }),
    );
    searches.push(pool.fetchArchivePlaylist(target, deadline.signal).then(() => undefined));
    deadline.abort(timedOut());
    await Promise.all(searches);
  };
  pool.prewarm();
  await poll(false);
  const kept = alive();
  assert.equal(kept, 4 + 4 + 1, 'the first HD and fallback probes and the recording');
  for (let i = 0; i < 10; i++) {
    await poll(false);
    assert.equal(sent.length, kept, 'a later search joins the loads that are still running');
  }
  for (let i = 0; i < 10; i++) {
    await poll(true);
    assert.equal(alive(), kept, 'a replaced load ends');
  }
  t.mock.timers.tick(2800);
  assert.equal(alive(), 0);

  await poll(false);
  assert.equal(alive(), kept);
  reset.abort();
  assert.equal(alive(), 0);
  await setImmediate();
  await poll(false);
  assert.equal(alive(), 0, 'nothing stays running after a reset');
});

test('a load that was given up cannot bring back an old session', async () => {
  const { pool, open, sent, answer } = slowFixture([bridge]);
  const leave = async () => {
    const deadline = new AbortController();
    const result = pool.fetchCleanBackup(target, null, { deadline: deadline.signal });
    deadline.abort(timedOut());
    assert.equal(await result, undefined);
    return open.shift()!.signal;
  };
  const invalidated = await leave();
  pool.invalidateCandidate(bridge.id);
  assert.equal(invalidated.aborted, true);

  const outdated = await leave();
  pool.registerPbpMaster(playlist('player'), master + '&fast_bread=true');
  assert.equal(outdated.aborted, true);
  await setImmediate();
  const found = pool.fetchCleanBackup(target);
  await setImmediate();
  await answer('media');
  assert.equal((await found)?.variant.url, cdn + 'player.m3u8');
  assert.deepEqual(sent, ['token', 'token', 'media']);
});

test('loads that finish after a break leave live video and the badge alone', async (t) => {
  mockPlaybackDeadlines(t);
  const { open, answer, request } = slowFixture();
  const events: Activity[] = [];
  let native = windowAt(10);
  const fetch = filterPlaylists(
    async (input, init) => {
      const url = String(input);
      if (url.startsWith(origin) && !init?.signal) return new Response(playlist('native'));
      return url.startsWith(media) ? new Response(native) : request(input, init);
    },
    { candidates: [hd], onActivity: (event) => events.push(event) },
  );
  const poll = async () => (await fetch(media)).text();
  await fetch(master);
  await poll();
  native = ad(11);
  const during = poll();
  await setImmediate();
  t.mock.timers.tick(1000);
  await answer('token');
  t.mock.timers.tick(500);
  await setImmediate();
  t.mock.timers.tick(1300);
  await during;
  assert.equal(events.at(-1)?.source, 'blank');
  assert.deepEqual(
    open.map(({ kind, signal }) => [kind, signal.aborted]),
    [
      ['master', false],
      ['lookup', false],
    ],
  );

  native = windowAt(12);
  const seen = events.length;
  const live = await poll();
  for (const kind of ['master', 'lookup', 'vod-token', 'vod-master']) await answer(kind);
  assert.equal(await poll(), live);
  assert.ok(live.includes('/12.ts'));
  assert.equal(events.length, seen);
  assert.equal(open.length, 0);
});

test('a cancelled poll or an idle player stops the recording left behind at the deadline', async (t) => {
  mockPlaybackDeadlines(t);
  for (const cancel of [false, true]) {
    const { open, answer, request, sent } = slowFixture([], true);
    const events: Activity[] = [];
    let native = ad(11);
    const fetch = filterPlaylists(
      async (input, init) => {
        if (String(input).startsWith(origin)) return new Response(playlist('native'));
        if (String(input) === media) return new Response(native);
        return request(input, init);
      },
      { candidates: [], onActivity: (event) => events.push(event) },
    );
    const controller = new AbortController();
    await fetch(master);
    const pending = fetch(media, { signal: controller.signal });
    await setImmediate();
    t.mock.timers.tick(2500);
    await answer('lookup');
    t.mock.timers.tick(300);
    await pending;
    assert.equal(events.at(-1)?.source, 'blank');
    assert.equal(open[0]?.signal.aborted, false);

    if (cancel) {
      controller.abort();
    } else {
      native = windowAt(12);
      await fetch(media);
      t.mock.timers.tick(2200);
      await answer('vod-token');
      await fetch(media);
      assert.equal(
        open[0]?.signal.aborted,
        false,
        'a short clean gap can still need the recording',
      );
      t.mock.timers.tick(1000);
      await fetch(media);
      assert.equal(events.at(-1)?.state, 'idle');
    }
    assert.equal(open[0]?.signal.aborted, true);
    const before = sent.length;
    open[0]?.answer();
    await setImmediate();
    assert.equal(sent.length, before);
  }
});

test('a prepared load that hangs is dropped, but a slow one has time for every step', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { pool, open, answer } = slowFixture();
  pool.prewarm();
  t.mock.timers.tick(2000);
  await answer('token');
  t.mock.timers.tick(2000);
  assert.equal(open[0]?.signal.aborted, false);
  t.mock.timers.tick(800);
  assert.equal(open.shift()?.signal.aborted, true);
  await setImmediate();

  const search = pool.fetchCleanBackup(target);
  for (const kind of ['token', 'master', 'media']) await answer(kind);
  assert.equal((await search)?.body, windowAt(12));
});

function pictureByPictureFixture(heights: readonly (480 | 720 | 1080)[], extraHd = 0) {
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
    token: tokenResponse,
    archiveAvailable: true,
    native: ad(10),
    beforeAuthMaster: async (signal?: AbortSignal | null) => signal?.throwIfAborted(),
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
          return Response.json(recordings(state.archiveAvailable));
        }
        if (body.variables.platform === 'ps4') {
          const headers = new Headers(init?.headers);
          anonHeaderNames.push(Object.keys(sessionHeaders).filter((name) => headers.has(name)));
        }
        return state.token(body.variables);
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
        if (sig === 'sig-site-android') {
          await state.beforeAuthMaster(init?.signal);
          return new Response(playlist('hd-auth'));
        }
        return new Response(playlist('native'));
      }

      if (url.href.startsWith(media)) return new Response(state.native);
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
        ...Array.from({ length: extraHd }, (_, i) => ({ ...hd, id: String(i) })),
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

for (const timing of [
  'during fallback',
  'fallback first',
  'dirty HD',
  'superseded',
  'aborted',
  'after blank',
  'after clean',
  'expired',
  'cancelled',
]) {
  test(`a late HD master after refusals without a recording (${timing})`, async (t) => {
    mockPlaybackDeadlines(t);
    const { fetch, state, events, poll } = pictureByPictureFixture([480]);
    state.archiveAvailable = false;
    const refused = () => new Response('', { status: 503 });
    state.token = refused;
    await fetch(master);
    await poll();
    assert.equal(events.at(-1)?.source, 'blank');

    const masterReady = gate();
    const mediaReady = gate();
    const fallback = gate();
    let fallbackSignal: AbortSignal | null | undefined;
    let tokens = 0;
    let reads = 0;
    state.token = (variables) => {
      tokens++;
      return variables.platform === 'ps4' ? refused() : tokenResponse(variables);
    };
    state.beforeAuthMaster = async () => masterReady.wait;
    state.beforePbp = async (signal) => {
      fallbackSignal = signal;
      await fallback.wait;
    };
    state.authBody = async (signal) => {
      reads++;
      await mediaReady.wait;
      signal?.throwIfAborted();
      return timing === 'dirty HD' ? ad(12) : windowAt(12);
    };
    const controller = new AbortController();
    const retry = fetch(media, { signal: controller.signal }).then((response) => response.text());
    await setImmediate();
    t.mock.timers.tick(1500);
    await setImmediate();
    assert.deepEqual(state.pbpRequests, [480]);
    masterReady.open();
    await setImmediate();
    assert.equal(reads, 1, 'read HD while the fallback is still pending');
    assert.equal(fallbackSignal?.aborted, false);
    const attempts = tokens;
    if (timing === 'during fallback') {
      mediaReady.open();
      assert.equal(await Promise.race([retry, setImmediate('still waiting')]), windowAt(12));
      assert.equal(fallbackSignal.aborted, true);
      assert.equal(events.at(-1)?.resolution, '1080p');
      fallback.open();
    } else if (timing === 'fallback first' || timing === 'dirty HD') {
      if (timing === 'dirty HD') mediaReady.open();
      await setImmediate();
      assert.equal(fallbackSignal.aborted, false);
      fallback.open();
      assert.equal(await Promise.race([retry, setImmediate('still waiting')]), windowAt(11));
      assert.equal(events.at(-1)?.resolution, '480p');
      mediaReady.open();
    } else if (timing === 'superseded' || timing === 'aborted') {
      if (timing === 'aborted') {
        controller.abort();
        await assert.rejects(retry, { name: 'AbortError' });
      } else {
        state.native = windowAt(13);
        assert.equal(await poll(), windowAt(13));
        assert.equal(await retry, windowAt(13));
      }
      assert.equal(fallbackSignal.aborted, true);
      mediaReady.open();
      fallback.open();
      await setImmediate();
      assert.deepEqual(
        events.map((event) => event.source),
        ['blank'],
      );
    } else {
      t.mock.timers.tick(1300);
      await retry;
      assert.equal(events.at(-1)?.source, 'blank');
      fallback.open();
      mediaReady.open();
      await setImmediate();
      if (timing === 'after clean') {
        state.native = windowAt(13);
        await poll();
        state.native = ad(14);
      }
      if (timing === 'expired') t.mock.timers.tick(3001);
      if (timing === 'cancelled') controller.abort();
      state.authBody = async () => windowAt(15);
      assert.equal(await poll(), timing === 'after blank' ? windowAt(12) : windowAt(15));
    }
    if (timing === 'during fallback' || timing === 'after blank') assert.equal(tokens, attempts);
    assert.equal(state.archiveRequests, 1);
  });
}

for (const winner of ['HD', '480p', 'archive', 'cancel']) {
  test(`slow playlists share the poll after two blank timeouts (${winner})`, async (t) => {
    mockPlaybackDeadlines(t);
    const { fetch, state, events, poll } = pictureByPictureFixture([480]);
    const pending: AbortSignal[] = [];
    const hang = async (signal?: AbortSignal | null): Promise<never> => {
      pending.push(signal!);
      await once(signal!, 'abort');
      throw signal!.reason;
    };
    const tick = async (ms: number) => {
      t.mock.timers.tick(ms);
      await setImmediate();
    };
    state.hdAnonDirty = true;
    state.authBody = state.beforePbp = state.beforeArchive = hang;
    await fetch(master);
    for (let i = 0; i < 2; i++) {
      const first = poll();
      await setImmediate();
      assert.equal(state.pbpRequests.length, i, 'HD gets a head start on the first two polls');
      await tick(1500);
      await tick(1300);
      await first;
      assert.equal(events.at(-1)?.source, 'blank');
    }
    assert.ok(pending.every((signal) => signal.aborted));
    pending.length = 0;

    const slow = async (signal?: AbortSignal | null) => {
      await new Promise<void>((resolve) => setTimeout(resolve, 1350));
      signal?.throwIfAborted();
    };
    if (winner !== 'cancel') state.beforeArchive = slow;
    if (winner === 'HD' || winner === '480p') state.beforePbp = slow;
    if (winner === 'HD') {
      state.authBody = async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 1700));
        return windowAt(12);
      };
    }
    const controller = new AbortController();
    const retry = fetch(media, { signal: controller.signal });
    await setImmediate();
    if (winner === 'cancel') {
      assert.equal(pending.length, 3);
      controller.abort();
      await assert.rejects(retry, { name: 'AbortError' });
      assert.ok(pending.every((signal) => signal.aborted));
      assert.equal(events.length, 2);
      return;
    }

    await tick(1350);
    await tick(150);
    assert.equal(events.length, 2, 'a ready fallback must wait for HD');
    await tick(200);
    await tick(1100);
    assert.equal(events.length, 3, 'the poll must finish by its deadline');
    const text = await (await retry).text();
    if (winner === 'archive') {
      assert.ok(text.includes(cdn + '1.ts'));
      assert.equal(events.at(-1)?.source, 'archive');
    } else {
      assert.equal(text, windowAt(winner === 'HD' ? 12 : 11));
      assert.equal(events.at(-1)?.quality, winner);
    }
  });
}

for (const height of [1080, 720] as const) {
  test(`keeps the ${height}p picture-by-picture rendition without probing for an HD upgrade`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 20_000 });
    const { fetch, state, events, poll, sessionCount } = pictureByPictureFixture(
      height === 1080 ? [480, 720, 1080] : [480, 720],
    );
    state.hdAnonDirty = true;
    await fetch(master);
    assert.equal(await poll(), windowAt(11));
    assert.equal(events.at(-1)?.source, 'backup');
    assert.equal(events.at(-1)?.quality, 'HD');

    const sessions = sessionCount();
    const authMaster = t.mock.fn(state.beforeAuthMaster);
    state.beforeAuthMaster = authMaster;
    t.mock.timers.tick(11_000);
    state.pbpSeq++;
    assert.equal(await poll(), windowAt(12));
    await setImmediate();
    assert.equal(authMaster.mock.callCount(), 0);
    assert.equal(sessionCount(), sessions);
    assert.deepEqual(state.pbpRequests, [height, height]);
    assert.equal(events.at(-1)?.quality, 'HD');
    assert.equal(events.at(-1)?.resolution, `${height}p`);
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

test('a 480p bridge finishes a slow HD load without reopening dirty sessions', async (t) => {
  mockPlaybackDeadlines(t);
  const { fetch, state, events, poll, sessionCount } = pictureByPictureFixture([480]);
  const masterReady = gate();
  let masters = 0;
  state.beforeAuthMaster = () => {
    masters++;
    return masterReady.wait;
  };
  state.authBody = async () => windowAt(12);
  state.hdAnonDirty = true;
  await fetch(master);
  const first = poll();
  await setImmediate();
  const dirtySessions = sessionCount();
  t.mock.timers.tick(1500);
  assert.equal(await first, windowAt(11));
  assert.equal(events.at(-1)?.quality, '480p');

  masterReady.open();
  await setImmediate();
  assert.equal(await poll(), windowAt(12));
  assert.equal(events.at(-1)?.resolution, '1080p');
  assert.deepEqual(state.pbpRequests, [480]);
  assert.equal(masters, 1);
  assert.equal(sessionCount(), dirtySessions);
});

test('a slow fresh HD session can finish while the player keeps polling 480p', async (t) => {
  mockPlaybackDeadlines(t);
  const { fetch, state, events, poll, sessionCount } = pictureByPictureFixture([480]);
  state.hdAnonDirty = true;
  await fetch(master);
  assert.equal(await poll(), windowAt(11));
  const dirtySessions = sessionCount();
  const ready = gate();
  state.beforeAuthMaster = () => ready.wait;
  state.authBody = async () => windowAt(14);
  t.mock.timers.tick(10_000);
  state.pbpSeq++;
  assert.equal(await poll(), windowAt(12));
  t.mock.timers.tick(2000);
  state.pbpSeq++;
  assert.equal(await poll(), windowAt(13));
  assert.equal(events.at(-1)?.quality, '480p');
  ready.open();
  await setImmediate();
  assert.equal(await poll(), windowAt(14));
  assert.equal(events.at(-1)?.resolution, '1080p');
  assert.equal(sessionCount(), dirtySessions + 1);
});

test('a ready HD upgrade releases a hung 480p poll before it starts another search', async (t) => {
  mockPlaybackDeadlines(t);
  const { fetch, state, events, poll, sessionCount } = pictureByPictureFixture([480]);
  state.hdAnonDirty = true;
  await fetch(master);
  assert.equal(await poll(), windowAt(11));

  const ready = gate();
  state.beforeAuthMaster = () => ready.wait;
  state.authBody = async () => windowAt(14);
  let bridgeSignal: AbortSignal | null | undefined;
  state.beforePbp = async (signal) => {
    bridgeSignal = signal;
    await once(signal!, 'abort');
    throw signal!.reason;
  };
  t.mock.timers.tick(10_000);
  const pending = poll();
  await setImmediate();
  const sessions = sessionCount();
  assert.equal(bridgeSignal?.aborted, false);
  t.mock.timers.tick(900);
  ready.open();
  await setImmediate();
  assert.equal(bridgeSignal.aborted, true);
  assert.equal(await pending, windowAt(14));
  assert.equal(events.at(-1)?.resolution, '1080p');
  t.mock.timers.tick(2000);
  await setImmediate();
  assert.equal(sessionCount(), sessions);
  assert.equal(state.archiveRequests, 0);
});

test('after a slow live poll a short HD search can finish the first playlist', async (t) => {
  mockPlaybackDeadlines(t);
  const { fetch, state, events, poll } = pictureByPictureFixture([480]);
  state.hdAnonDirty = true;
  await fetch(master);
  assert.equal(await poll(), windowAt(11));

  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  // The first upgrade already gets a longer search. Keep it dirty.
  await tick(10_000);
  state.pbpSeq++;
  assert.equal(await poll(), windowAt(12));
  await setImmediate();

  const current = gate();
  state.beforePbp = () => current.wait;
  state.pbpSeq++;
  const slow = poll();
  await setImmediate();
  await tick(1100);
  current.open();
  assert.equal(await slow, windowAt(13));

  await tick(8900);
  const masterReady = gate();
  state.beforeAuthMaster = () => masterReady.wait;
  let attempts = 0;
  state.authBody = async (signal) => {
    if (++attempts === 1) {
      await once(signal!, 'abort');
      throw signal!.reason;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 1200));
    signal?.throwIfAborted();
    return windowAt(15);
  };
  state.pbpSeq++;
  assert.equal(await poll(), windowAt(14));
  await tick(2500);
  masterReady.open();
  await setImmediate();
  await tick(60);
  await tick(1200);
  assert.equal(await poll(), windowAt(15));
  assert.equal(events.at(-1)?.resolution, '1080p');
  assert.deepEqual(state.pbpRequests, [480, 480, 480, 480]);
});

test('a slow HD search reaches the last candidate while 480p keeps playing', async (t) => {
  mockPlaybackDeadlines(t);
  const { fetch, state, events, poll } = pictureByPictureFixture([480], 9);
  state.hdAnonDirty = true;
  await fetch(master);
  assert.equal(await poll(), windowAt(11));

  let calls = 0;
  state.beforeAuthMaster = () => new Promise((resolve) => setTimeout(resolve, 2400));
  state.authBody = async () => (++calls === 10 ? windowAt(16) : ad(10));
  t.mock.timers.tick(10_000);
  for (const seq of [12, 13, 14]) {
    state.pbpSeq = seq;
    assert.equal(await poll(), windowAt(seq));
    assert.equal(events.at(-1)?.quality, '480p');
    await setImmediate();
    t.mock.timers.tick(2400);
    await setImmediate();
  }
  assert.equal(await poll(), windowAt(16));
  assert.equal(events.at(-1)?.resolution, '1080p');
  assert.equal(calls, 10);
});

test('hung playlists release HD slots, and only one search per minute goes further', async (t) => {
  mockPlaybackDeadlines(t);
  const { fetch, state, poll } = pictureByPictureFixture([480], 9);
  state.hdAnonDirty = true;
  await fetch(master);
  assert.equal(await poll(), windowAt(11));

  let starts = 0;
  let pending = 0;
  state.beforeAuthMaster = async () => {
    starts++;
  };
  state.authBody = async (signal) => {
    pending++;
    await once(signal!, 'abort');
    pending--;
    throw signal!.reason;
  };
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  const origin = Date.now();
  const startAt = async (seconds: number) => {
    await tick(origin + seconds * 1000 - Date.now());
    assert.equal(pending, 0);
    starts = 0;
    state.pbpSeq++;
    assert.equal(await poll(), windowAt(state.pbpSeq));
    await setImmediate();
    await tick(60);
    assert.equal(pending, 4);
    await tick(2800 - 60);
    return { masters: starts, pending };
  };
  assert.deepEqual(await startAt(10), { masters: 8, pending: 4 });
  // The short search retries the interrupted playlists without replacing their masters.
  assert.deepEqual(await startAt(20), { masters: 0, pending: 0 });
  assert.deepEqual(await startAt(70), { masters: 8, pending: 4 });
  fetch.reset();
  await tick(0);
  assert.equal(pending, 0);
  await tick(10_000);
  assert.equal(starts, 8);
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

async function refusedArchive(t: TestContext) {
  mockPlaybackDeadlines(t);
  const fixture = pictureByPictureFixture([480], 4);
  const { fetch, state, events, poll } = fixture;
  const refused = () => new Response('', { status: 503 });
  state.token = (vars) => (vars.isVod ? tokenResponse(vars) : refused());
  await fetch(master);
  await poll();
  assert.equal(events.at(-1)?.source, 'archive');
  state.token = (vars) => (vars.platform === 'ps4' ? refused() : tokenResponse(vars));
  return fixture;
}

for (const outcome of ['HD', 'reset']) {
  test(`a slow DVR poll releases without another search on ${outcome}`, async (t) => {
    const { fetch, state, events, poll } = await refusedArchive(t);
    const ready = gate();
    const token = state.token;
    let starts = 0;
    state.token = (vars) => {
      starts++;
      return token(vars);
    };
    state.beforeAuthMaster = () => ready.wait;
    state.authBody = async () => windowAt(20);
    const archive = gate();
    let archiveSignal: AbortSignal | null | undefined;
    state.beforeArchive = (signal) => {
      archiveSignal = signal;
      return archive.wait;
    };
    t.mock.timers.tick(10_000);
    const pending = poll();
    await setImmediate();
    assert.equal(archiveSignal?.aborted, false);
    const sessions = starts;
    t.mock.timers.tick(900);
    if (outcome === 'reset') fetch.reset();
    ready.open();
    await setImmediate();
    assert.equal(archiveSignal.aborted, true);
    assert.equal(await pending, outcome === 'reset' ? state.native : windowAt(20));
    archive.open();
    t.mock.timers.tick(10_000);
    await setImmediate();
    assert.equal(starts, sessions);
    assert.deepEqual(
      events.map((e) => e.source),
      outcome === 'reset' ? ['archive'] : ['archive', 'backup'],
    );
    if (outcome === 'HD') assert.equal(events.at(-1)?.resolution, '1080p');
    assert.deepEqual(state.pbpRequests, []);
  });
}

test('a pending 480p bridge cannot preempt HD during a slow DVR poll', async (t) => {
  const { state, events, poll } = await refusedArchive(t);
  state.token = (vars) =>
    vars.playerType === 'picture-by-picture'
      ? tokenResponse(vars)
      : new Response('', { status: 503 });
  state.pbpSeq = 20;
  const archive = gate();
  state.beforeArchive = () => archive.wait;
  t.mock.timers.tick(10_000);
  const pending = poll();
  await setImmediate();
  assert.deepEqual(state.pbpRequests, [480]);
  assert.equal(events.at(-1)?.source, 'archive');
  state.token = tokenResponse;
  state.hdAnonDirty = true;
  state.authBody = async () => windowAt(21);
  t.mock.timers.tick(1500);
  await setImmediate();
  archive.open();
  assert.equal(await pending, windowAt(21));
  assert.equal(events.at(-1)?.resolution, '1080p');
});

test('DVR keeps playing while a later HD session recovers from refused tokens', async (t) => {
  const { state, events, poll } = await refusedArchive(t);
  let starts = 0;
  state.beforeAuthMaster = async () => {
    const index = starts++;
    await new Promise((resolve) => setTimeout(resolve, 2100));
    if (index < 4) throw new TypeError('Failed to fetch');
  };
  state.authBody = async () => windowAt(20);
  state.beforeArchive = () => new Promise((resolve) => setTimeout(resolve, 1200));
  t.mock.timers.tick(2000);
  const current = poll();
  await setImmediate();
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(starts, 0, 'an ordinary archive poll does not reopen refused sessions');
  t.mock.timers.tick(200);
  await current;
  t.mock.timers.tick(6800);
  const upgrade = poll();
  await setImmediate();
  assert.equal(starts, 4);
  t.mock.timers.tick(1200);
  await upgrade;
  assert.equal(events.at(-1)?.source, 'archive');
  t.mock.timers.tick(900);
  await setImmediate();
  assert.equal(starts, 5);
  t.mock.timers.tick(2100);
  await setImmediate();
  assert.equal(await poll(), windowAt(20));
  assert.equal(events.at(-1)?.resolution, '1080p');
  assert.deepEqual(state.pbpRequests, []);
});

test('a hung HD retry from DVR still leaves time for a slow live fallback', async (t) => {
  const { state, events, poll } = await refusedArchive(t);
  state.pbpSeq = 20;
  state.authBody = async (signal) => {
    await once(signal!, 'abort');
    throw signal!.reason;
  };
  state.beforePbp = async (signal) => {
    if (state.pbpRequests.length === 1) {
      await once(signal!, 'abort');
      throw signal!.reason;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  };
  t.mock.timers.tick(10_000);
  await poll();
  assert.equal(events.at(-1)?.source, 'archive');
  t.mock.timers.tick(60);
  await setImmediate();
  t.mock.timers.tick(6140);
  await setImmediate();
  assert.deepEqual(state.pbpRequests, [480]);
  t.mock.timers.tick(60);
  await setImmediate();
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(await poll(), windowAt(20));
  assert.equal(events.at(-1)?.source, 'backup');
  assert.equal(events.at(-1)?.quality, '480p');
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

test('marked live polls limit refused prewarms without delaying a real HD search', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const { fetch, state, events, poll } = fixture();
  let tokens = 0;
  state.token = () => {
    tokens++;
    return new Response('', { status: 503 });
  };
  await fetch(master);
  await setImmediate();
  t.mock.timers.tick(120_000);
  tokens = 0;
  state.native = windowAt(10).replace('#EXTINF:', '#EXT-X-DATERANGE:ID="stitched-ad-1"\n#EXTINF:');
  for (let i = 0; i < 45; i++) {
    t.mock.timers.tick(2000);
    assert.equal(await poll(), windowAt(10));
    await setImmediate();
  }
  assert.equal(tokens, 6, 'each of two candidates is retried three times in 90 seconds');
  fetch.reset('demo');
  await poll();
  await setImmediate();
  assert.equal(tokens, 8, 'a new session can prewarm immediately');

  state.token = tokenResponse;
  state.native = ad(11);
  state.backupBody = () => windowAt(11);
  assert.equal(await poll(), windowAt(11));
  assert.equal(events.at(-1)?.source, 'backup');
  assert.equal(events.at(-1)?.quality, 'HD');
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
  const retries = t.mock.method(state, 'token');
  state.backupBody = (name) => (name === 'backup1' ? ad(101) : makeLongWindow(102));
  backupRequests.length = 0;
  assert.equal(await poll(), makeLongWindow(102));
  assert.deepEqual(backupRequests, ['backup1', 'backup2']);

  assert.equal(retries.mock.callCount(), 0);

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
