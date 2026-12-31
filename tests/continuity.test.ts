import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  findGapTarget,
  findLiveCatchUpTarget,
  startGapJumper,
} from '../src/platforms/Twitch/player/continuity.ts';
import type { BackupPool } from '../src/platforms/Twitch/playback/backups.ts';
import { recovery } from '../src/platforms/Twitch/playback/recovery.ts';
import type { Activity } from '../src/shared/types.ts';
import { deferred, installGlobals } from './browser.ts';

const cdn = 'https://test.playlist.ttvnw.net/';
const variant = { url: cdn + 'source.m3u8', height: 1080, fps: 60, codec: 'avc', group: 'source' };
const windowAt = (n: number, live: number, ad = false) =>
  [
    '#EXTM3U',
    `#EXT-X-MEDIA-SEQUENCE:${n}`,
    `#EXT-X-TWITCH-LIVE-SEQUENCE:${live}`,
    ad ? '#EXTINF:2,Amazon|2' : '#EXTINF:2,live',
    cdn + (ad ? 'commercial.ts' : 'program.ts'),
  ].join('\n');

const ranges = (...pairs: [number, number][]): TimeRanges => ({
  length: pairs.length,
  start: (i) => pairs[i]![0],
  end: (i) => pairs[i]![1],
});
const smallGap = ranges([0, 10], [11.5, 20]);

function setup() {
  const state = {
    read: async () => windowAt(1, 500),
    lookups: 0,
    blanks: [] as string[],
  };
  const events: Activity[] = [];
  const pool: BackupPool = {
    setMasterUrl() {},
    registerPbpMaster() {},
    prewarm() {},
    hasCachedMaster: () => true,
    hasArchiveMiss: () => false,
    hasRecentRefusal: () => false,
    invalidateCandidate() {},
    async fetchCleanBackup() {
      state.lookups++;
      const body = await state.read();
      return { candidateId: 'site@android', variant, body };
    },
    async fetchArchivePlaylist() {
      return undefined;
    },
  };
  let nextPoll = 0;
  const poll = recovery({
    request: async () => new Response(await state.read()),
    channel: 'demo',
    target: variant,
    pool,
    onBlankUri: (uri) => state.blanks.push(uri),
    onActivity: (event) => events.push(event),
  });
  return {
    pool,
    state,
    events,
    poll: (body: string, signal?: AbortSignal) =>
      poll(++nextPoll, body, cdn + 'native.m3u8', signal),
  };
}

test('idle releases both HD and fallback loads retained during the break', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 20_000 });
  const { pool, poll, events } = setup();
  const signals = new Map<string, AbortSignal>();
  pool.fetchCleanBackup = async (_, __, options) => {
    if (options?.tier && options.retainUntil) signals.set(options.tier, options.retainUntil);
    return undefined;
  };
  await poll(windowAt(1, 1, true));
  const aborted = () => [signals.get('hd')?.aborted, signals.get('fallback')?.aborted];
  assert.deepEqual(aborted(), [false, false]);
  t.mock.timers.tick(7000);
  for (const n of [2, 3, 4]) await poll(windowAt(n, n));
  assert.equal(events.at(-1)?.state, 'idle');
  assert.deepEqual(aborted(), [true, true]);
});

test('an ad observed during blank registration interrupts the trailing clean streak', async () => {
  const { pool, events } = setup();
  const trailing =
    windowAt(1, 2, true).replace('#EXTINF', '#EXT-X-KEY:METHOD=NONE\n#EXTINF') +
    '\n#EXTINF:2,live\n' +
    cdn +
    'program.ts';
  const marked = windowAt(2, 3) + '\n#EXT-X-CUE-OUT:15';
  let nested: Promise<string> | undefined;
  const poll = recovery({
    request: async () => assert.fail('no backup request expected'),
    channel: 'demo',
    target: variant,
    pool,
    onBlankUri: () => {
      nested ??= poll(2, marked, variant.url);
    },
    onActivity: (event) => events.push(event),
  });
  await poll(1, trailing, variant.url);
  await nested;
  await poll(3, trailing, variant.url);
  assert.deepEqual(
    events.map((event) => event.state),
    ['blocking'],
  );
  await poll(4, trailing, variant.url);
  assert.deepEqual(
    events.map((event) => event.state),
    ['blocking', 'idle'],
  );
});

test('sequence numbers stay continuous across a break, a gap and a second ad', async () => {
  const { state, poll } = setup();
  assert.equal(await poll(windowAt(11, 499)), windowAt(11, 499));
  assert.equal(await poll(windowAt(12, 500, true)), windowAt(12, 500));
  assert.equal(await poll(windowAt(300, 501)), windowAt(13, 501));
  state.read = async () => windowAt(0, 502);
  assert.equal(await poll(windowAt(301, 502, true)), windowAt(14, 502));
  assert.equal(state.lookups, 1);
});

test('overlapping live segments keep their discontinuity when the ad boundary slides out', async () => {
  const { poll, state } = setup();
  function window(first: number, live: number, disc: number, segments: string[]) {
    return [
      '#EXTM3U',
      '#EXT-X-MEDIA-SEQUENCE:' + first,
      '#EXT-X-DISCONTINUITY-SEQUENCE:' + disc,
      '#EXT-X-TWITCH-LIVE-SEQUENCE:' + live,
      ...segments.flatMap((name) => [
        ...(name.startsWith('*') ? ['#EXT-X-DISCONTINUITY'] : []),
        '#EXTINF:2,' + (name.includes('ad') ? 'Amazon|ad' : 'live'),
        cdn + name.replace('*', '') + '.ts',
      ]),
    ].join('\n');
  }
  const history = new Map<string, number>();
  async function check(body: string) {
    const result = await poll(body);
    let index = Number(/DISCONTINUITY-SEQUENCE:(\d+)/.exec(result)?.[1] ?? 0);
    for (const line of result.split('\n')) {
      if (line === '#EXT-X-DISCONTINUITY') index++;
      if (!line.startsWith(cdn)) continue;
      assert.equal(index, history.get(line) ?? index, line);
      history.set(line, index);
    }
  }
  await check(window(100, 100, 0, ['100', '101', '102']));
  state.read = async () => window(7, 103, 0, ['103', '104', '105']);
  await check(window(103, 106, 0, ['*ad1', 'ad2', 'ad3']));
  state.read = async () => window(9, 105, 0, ['105', '106', '107']);
  await check(window(104, 106, 1, ['ad2', 'ad3', '*106']));
  await check(window(105, 106, 1, ['ad3', '*106', '107', '108']));
  await check(window(106, 106, 1, ['*106', '107', '108', '109']));
  await check(window(107, 107, 2, ['107', '108', '109', '*110']));
  await check(window(109, 109, 2, ['109', '*110', '111']));
  await check(window(110, 110, 2, ['*110', '111', '112']));
  await check(window(111, 111, 3, ['111', '112', '113']));
  assert.equal(history.get(cdn + '107.ts'), 0);
  assert.equal(history.get(cdn + '111.ts'), 1);
});

test('a stalled backup triggers a fresh lookup instead of replaying a frozen window', async (t) => {
  const time = t.mock.method(Date, 'now', () => 1000);
  const { state, poll } = setup();
  await poll(windowAt(12, 500, true));
  time.mock.mockImplementation(() => 6000);
  state.read = async () => (state.lookups === 1 ? windowAt(1, 500) : windowAt(2, 502));
  assert.equal(await poll(windowAt(14, 502, true)), windowAt(14, 502));
  assert.equal(state.lookups, 2);
});

test('late results cannot revive the badge after clean playback resumes', async () => {
  const { state, poll, events } = setup();
  state.read = async () => {
    await poll(windowAt(13, 501));
    return windowAt(1, 500);
  };
  assert.equal(await poll(windowAt(12, 500, true)), windowAt(13, 501));
  assert.deepEqual(events, []);
  assert.deepEqual(state.blanks, []);
  assert.equal(await poll(windowAt(301, 502)), windowAt(301, 502));
});

test('cancelling a poll throws AbortError without emitting stale activity', async () => {
  const { state, poll, events } = setup();
  const controller = new AbortController();
  state.read = async () => {
    controller.abort();
    return windowAt(1, 500);
  };
  await assert.rejects(poll(windowAt(12, 500, true), controller.signal), { name: 'AbortError' });
  assert.deepEqual(events, []);
  assert.deepEqual(state.blanks, []);
});

test('a late dirty active poll cannot invalidate a newer healthy rendition', async (t) => {
  const { pool, state, poll, events } = setup();
  const invalidate = t.mock.method(pool, 'invalidateCandidate');
  await poll(windowAt(12, 500, true));
  state.read = async () => {
    state.read = async () => windowAt(3, 502);
    await poll(windowAt(14, 502, true));
    return windowAt(2, 501, true);
  };
  assert.equal(await poll(windowAt(13, 501, true)), windowAt(14, 502));
  assert.equal(invalidate.mock.callCount(), 0);
  assert.equal(state.lookups, 1);
  assert.deepEqual(state.blanks, []);
  assert.deepEqual(
    events.map((event) => event.source),
    ['backup', 'backup'],
  );
});

test('overlapping pre-roll polls share the newest result and cancel obsolete lookup work', async () => {
  const { pool, state, poll, events } = setup();
  let superseded: AbortSignal | null | undefined;
  const { promise: pending, resolve: release } = deferred();
  pool.fetchCleanBackup = async (_, signal) => {
    if (!superseded) {
      superseded = signal;
      return;
    }
    await pending;
    return { candidateId: 'fresh', variant, body: windowAt(1, 501) };
  };
  const older = poll(windowAt(12, 500, true));
  const newer = poll(windowAt(13, 501, true));
  assert.equal(superseded?.aborted, true);
  release();
  assert.equal(await older, windowAt(13, 501));
  assert.equal(await newer, windowAt(13, 501));
  assert.deepEqual(state.blanks, []);
  assert.equal(events.length, 1);
});

test('an advancing archive probes fresh HD then live fallback without waiting for either', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 20_000 });
  const { pool, poll, events } = setup();
  const tiers: string[] = [];
  const { promise: waiting, resolve: release } = deferred();
  pool.fetchCleanBackup = async (_, __, options) => {
    if (!options?.forceFresh) return;
    tiers.push(options.tier!);
    if (options.tier === 'hd') return;
    await waiting;
    return { candidateId: 'bridge', variant: { ...variant, height: 480 }, body: windowAt(1, 506) };
  };
  let dvr = '#EXTM3U\n#EXTINF:10,\n0.ts';
  pool.fetchArchivePlaylist = async () => ({ url: cdn + 'index-dvr.m3u8', body: dvr });
  await poll(windowAt(12, 500, true));
  t.mock.timers.tick(10_000);
  dvr += '\n#EXTINF:10,\n1.ts';
  const advanced = await poll(windowAt(17, 505, true));
  assert.ok(advanced.includes(cdn + '1.ts'));
  assert.equal(events.at(-1)?.source, 'archive');
  assert.deepEqual(tiers, ['hd', 'fallback']);
  release();
  await waiting;
  assert.equal(await poll(windowAt(18, 506, true)), windowAt(18, 506));
  assert.equal(events.at(-1)?.quality, '480p');
});

test('invalid segment and archive map hosts fall through to registered blanks', async () => {
  const { pool, state, events, poll } = setup();
  state.read = async () => windowAt(1, 500).replace(cdn, 'https://example.org/');
  pool.fetchArchivePlaylist = async () => ({
    url: cdn + 'index-dvr.m3u8',
    body: '#EXTM3U\n#EXT-X-MAP:URI="https://example.org/init.mp4"\n#EXTINF:10,\n0.mp4',
  });
  await poll(windowAt(12, 500, true));
  assert.equal(state.lookups, 2);
  assert.deepEqual(state.blanks, [cdn + 'commercial.ts']);
  assert.equal(events.at(-1)?.source, 'blank');
});

function setupWithoutLiveBackup() {
  const fixture = setup();
  fixture.pool.fetchCleanBackup = async () => undefined;
  return fixture;
}

test('identical DVR polls still fetch, credit new ads and time out from the last advance', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 20_000 });
  const { pool, poll, events } = setupWithoutLiveBackup();
  let resolutions = 0;
  installGlobals(t, {
    URL: class extends URL {
      constructor(input: string | URL, base?: string | URL) {
        super(input, base);
        if (input === '0.ts') resolutions++;
      }
    },
  });
  const read = t.mock.fn(async () => ({
    url: cdn + 'index-dvr.m3u8',
    body: await new Response('#EXTM3U\n#EXTINF:10,\n0.ts').text(),
  }));
  pool.fetchArchivePlaylist = read;
  const ad = windowAt(12, 500, true);
  const first = await poll(ad);
  assert.ok(first.includes(cdn + '0.ts'));
  assert.equal(await poll(ad), first);
  t.mock.timers.tick(11_999);
  assert.equal(await poll(ad.replace('commercial.ts', 'second.ts')), first);
  t.mock.timers.tick(1);
  await poll(ad);
  assert.equal(read.mock.callCount(), 4);
  assert.equal(resolutions, 1);
  assert.deepEqual(
    events.map(({ source, savedSec }) => [source, savedSec]),
    [
      ['archive', 2],
      ['archive', undefined],
      ['archive', 2],
      ['blank', undefined],
    ],
  );
});

test('DVR revalidates a new base URL, same-length rewrites and a terminal playlist', async () => {
  const { pool, poll, events } = setupWithoutLiveBackup();
  let url = cdn + 'a/index-dvr.m3u8';
  let body = '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:10,\n0.ts';
  pool.fetchArchivePlaylist = async () => ({ url, body });
  const ad = windowAt(12, 500, true);
  assert.ok((await poll(ad)).includes(cdn + 'a/0.ts'));
  url = cdn + 'b/index-dvr.m3u8';
  const moved = await poll(ad);
  assert.ok(moved.includes(cdn + 'b/0.ts'));
  assert.ok(moved.includes(cdn + 'b/init.mp4'));
  body = body.replace('0.ts', '1.ts');
  assert.ok((await poll(ad)).includes(cdn + 'b/1.ts'));
  body += '\n#EXT-X-ENDLIST';
  await poll(ad);
  assert.equal(events.at(-1)?.source, 'blank');
});

test('a DVR catch-up window shrinks on the next identical poll and cannot roll back', async () => {
  const { pool, poll, events } = setupWithoutLiveBackup();
  const original = '#EXTM3U\n#EXTINF:10,\n0.ts';
  let body = original;
  pool.fetchArchivePlaylist = async () => ({ url: cdn + 'index-dvr.m3u8', body });
  const ad = windowAt(12, 500, true);
  await poll(ad);
  body += '\n#EXTINF:10,\n1.ts\n#EXTINF:10,\n2.ts\n#EXTINF:10,\n3.ts';
  const catchUp = await poll(ad);
  assert.deepEqual(catchUp.match(/\d+\.ts/g), ['1.ts', '2.ts', '3.ts']);
  const tip = await poll(ad);
  assert.deepEqual(tip.match(/\d+\.ts/g), ['2.ts', '3.ts']);
  assert.match(tip, /#EXT-X-MEDIA-SEQUENCE:15\n/);
  assert.equal(await poll(windowAt(0, 0, true)), tip);
  body = original;
  await poll(ad);
  assert.equal(events.at(-1)?.source, 'blank');
});

test('a late DVR repeat cannot replay old chunks after a seek back to live', async () => {
  const { pool, poll, events } = setupWithoutLiveBackup();
  const dvr = { url: cdn + 'index-dvr.m3u8', body: '#EXTM3U\n#EXTINF:10,\n0.ts' };
  pool.fetchArchivePlaylist = async () => dvr;
  const ad = windowAt(12, 500, true);
  await poll(ad);
  const live = windowAt(2, 490);
  pool.fetchArchivePlaylist = async () => {
    await poll(live);
    return dvr;
  };
  assert.equal(await poll(ad), live);
  assert.equal(events.length, 1);
  pool.fetchArchivePlaylist = async () => dvr;
  await poll(ad);
  assert.equal(events.at(-1)?.source, 'blank');
  dvr.body += '\n#EXTINF:10,\n1.ts';
  const resumed = await poll(ad);
  assert.deepEqual(resumed.match(/\d+\.ts/g), ['1.ts']);
});

test('a blank with a lower sequence cannot revive the same stalled DVR window', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 20_000 });
  const { pool, poll, events } = setup();
  const attempts: string[] = [];
  pool.fetchCleanBackup = async (_, __, options) => {
    attempts.push(options!.tier!);
    return undefined;
  };
  let dvr = '#EXTM3U\n#EXTINF:10,\n0.ts';
  pool.fetchArchivePlaylist = async () => {
    attempts.push('archive');
    return { url: cdn + 'index-dvr.m3u8', body: dvr };
  };
  const ad = windowAt(0, 500, true);
  await poll(ad);
  t.mock.timers.tick(30_000);
  await poll(ad);
  attempts.length = 0;
  await poll(ad);
  assert.deepEqual(attempts, ['hd', 'fallback', 'archive']);
  dvr += '\n#EXTINF:10,\n1.ts';
  await poll(ad);
  assert.deepEqual(
    events.map((event) => event.source),
    ['archive', 'blank', 'blank', 'archive'],
  );
});

test('only new DVR chunks resume after a stall even when native segments advance faster', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 20_000 });
  const { pool, poll, events } = setupWithoutLiveBackup();
  let dvr = '#EXTM3U\n#EXTINF:10,\n0.ts\n#EXTINF:10,\n1.ts';
  pool.fetchArchivePlaylist = async () => ({ url: cdn + 'index-dvr.m3u8', body: dvr });
  await poll(windowAt(100, 500));
  await poll(windowAt(101, 501, true));
  t.mock.timers.tick(13_000);
  await poll(windowAt(107, 507, true));
  await poll(windowAt(108, 508, true));
  dvr += '\n#EXTINF:10,\n2.ts';
  const resumed = await poll(windowAt(109, 509, true));
  assert.match(resumed, /#EXT-X-MEDIA-SEQUENCE:109\n/);
  assert.ok(resumed.includes(cdn + '2.ts'));
  assert.ok(!resumed.includes(cdn + '1.ts'));
  assert.equal(await poll(windowAt(110, 510, true)), resumed);
  assert.deepEqual(
    events.map((event) => event.source),
    ['archive', 'blank', 'blank', 'archive', 'archive'],
  );
});

test('a zero-based live session picks up after a pre-roll spent on the archive', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 20_000 });
  const { pool, poll, events } = setupWithoutLiveBackup();
  let dvr = '#EXTM3U\n#EXTINF:10,\n0.ts\n#EXTINF:10,\n1.ts';
  pool.fetchArchivePlaylist = async () => ({ url: cdn + 'index-dvr.m3u8', body: dvr });
  const ad = windowAt(0, 500, true);
  await poll(ad);
  t.mock.timers.tick(10_000);
  dvr += '\n#EXTINF:10,\n2.ts';
  await poll(windowAt(1, 501, true));
  pool.fetchCleanBackup = async () => ({ candidateId: 'hd', variant, body: windowAt(0, 5_000) });
  t.mock.timers.tick(10_000);
  await poll(windowAt(2, 502, true));
  assert.equal(await poll(windowAt(3, 503, true)), windowAt(4, 5_000));
  assert.equal(events.at(-1)?.source, 'backup');
  assert.equal(await poll(windowAt(20, 5_001)), windowAt(5, 5_001));
});

test('joining a mid-roll at zero leaves the live timeline unseeded until video returns', async () => {
  const { poll } = setupWithoutLiveBackup();
  const marker = '#EXT-X-DATERANGE:ID="stitched-ad-1",X-TV-TWITCH-AD-ROLL-TYPE="MIDROLL"';
  const ad = (i: number) => windowAt(i, 500 + i, true).replace('#EXTINF:', marker + '\n#EXTINF:');
  const first = poll(ad(0));
  const second = poll(ad(1));
  assert.equal(await first, await second);
  await poll(ad(2));
  await poll(ad(3));
  assert.equal(await poll(windowAt(0, 502)), windowAt(4, 502));
  assert.equal(await poll(windowAt(1, 503)), windowAt(5, 503));
});

for (const source of ['backup', 'archive'] as const) {
  test(`a slow but playable ${source} stays on screen while other live sources fail`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 20_000 });
    const { pool, poll, state, events } = setup();
    const bridge = {
      candidateId: 'bridge',
      variant: { ...variant, height: 480 },
      body: windowAt(0, 501),
    };
    pool.fetchCleanBackup = async () => (source === 'backup' ? bridge : undefined);
    const dvr = { url: cdn + 'index-dvr.m3u8', body: '#EXTM3U\n#EXTINF:10,\n0.ts' };
    pool.fetchArchivePlaylist = async () => dvr;
    await poll(windowAt(100, 500));
    const previous = await poll(windowAt(101, 501, true));

    const search = t.mock.method(pool, 'fetchCleanBackup', async () => undefined);
    const slow = () => new Promise<void>((resolve) => setTimeout(resolve, 1_100));
    state.read = async () => slow().then(() => bridge.body);
    pool.fetchArchivePlaylist = async () => slow().then(() => dvr);
    const pending = poll(windowAt(102, 502, true));
    t.mock.timers.tick(1_000);
    await setImmediate();
    assert.ok(search.mock.callCount() > 0);
    t.mock.timers.tick(100);
    assert.equal(await pending, previous);
    assert.deepEqual(
      events.map((event) => event.source),
      [source, source],
    );
    assert.deepEqual(state.blanks, []);
  });
}

test('an HD upgrade within a DVR chunk cannot replay that chunk if the upgrade fails', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 20_000 });
  const { pool, poll, state, events } = setup();
  let dvr = '#EXTM3U\n#EXTINF:10,\n0.ts\n#EXTINF:10,\n1.ts';
  pool.fetchArchivePlaylist = async () => ({ url: cdn + 'index-dvr.m3u8', body: dvr });
  pool.fetchCleanBackup = async (_, __, options) => {
    if (!options?.forceFresh) return;
    const body = windowAt(0, 502);
    if (options.canSwitch?.(body)) return { candidateId: 'hd', variant, body };
  };
  await poll(windowAt(100, 500));
  await poll(windowAt(101, 501, true));
  t.mock.timers.tick(10_000);
  assert.equal(await poll(windowAt(102, 502, true)), windowAt(102, 502));
  state.read = async () => windowAt(0, 502);
  assert.equal(await poll(windowAt(103, 503, true)), windowAt(102, 502));
  assert.equal(events.at(-1)?.source, 'backup');
  state.read = async () => windowAt(1, 503, true);
  await poll(windowAt(104, 504, true));
  assert.equal(events.at(-1)?.source, 'blank');
  dvr += '\n#EXTINF:10,\n2.ts';
  const resumed = await poll(windowAt(105, 505, true));
  assert.ok(resumed.includes(cdn + '2.ts'));
  assert.ok(!resumed.includes(cdn + '1.ts'));
});

function setupPlayers(t: TestContext) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const video = {
    getRootNode: (): object => document,
    parentElement: null as { getElementsByTagName: () => { length: number } } | null,
    paused: true,
    seeking: false,
    ended: false,
    readyState: 4,
    duration: Infinity,
    currentTime: 10.1,
    buffered: smallGap,
    clientWidth: 1920,
    clientHeight: 1080,
  };
  const preview = { ...video, clientWidth: 320, clientHeight: 180 };
  const videos = [preview, video];
  type Listener = (event: { target: typeof video }) => void;
  const listeners = new Map<string, Listener>();
  const scan = t.mock.fn(() => [...videos]);
  const count = t.mock.fn(() => videos.length);
  const page = {
    URL: 'https://www.twitch.tv/fixture',
    getElementsByTagName: () => ({
      get length() {
        return count();
      },
      [Symbol.iterator]: () => scan()[Symbol.iterator](),
    }),
    addEventListener(type: string, listener: Listener, capture: boolean) {
      assert.equal(capture, true);
      listeners.set(type, listener);
    },
    removeEventListener(type: string, listener: Listener, capture: boolean) {
      assert.equal(capture, true);
      assert.equal(listeners.get(type), listener);
      listeners.delete(type);
    },
  };
  installGlobals(t, {
    window: globalThis,
    document: page,
  });
  const fire = (type: string, target = video) => listeners.get(type)?.({ target });
  return {
    page,
    video,
    preview,
    videos,
    listeners,
    fire,
    count,
    scans: () => scan.mock.callCount(),
  };
}

test('the gap jumper sleeps until a video plays and still crosses a stall', (t) => {
  const { video, preview, listeners, fire, scans } = setupPlayers(t);
  let bypass = false;
  let catchUp = false;
  const onCatchUp = t.mock.fn(() => {
    catchUp = false;
  });
  const dispose = startGapJumper({
    isBypassed: () => bypass,
    shouldCatchUp: () => catchUp,
    onCatchUp,
  });
  assert.deepEqual([...listeners.keys()].sort(), ['play', 'playing', 'timeupdate', 'waiting']);
  t.mock.timers.tick(5_000);
  assert.equal(scans(), 0);

  video.paused = false;
  fire('timeupdate');
  t.mock.timers.tick(1_500);
  assert.equal(video.currentTime, 11.55);
  assert.equal(scans(), 1);

  video.paused = true;
  t.mock.timers.tick(500);
  const idleScans = scans();
  t.mock.timers.tick(5_000);
  assert.equal(scans(), idleScans);

  video.paused = false;
  fire('play');
  t.mock.timers.tick(500);
  assert.equal(scans(), idleScans + 1);

  bypass = true;
  video.currentTime = 10.1;
  t.mock.timers.tick(2_000);
  assert.equal(video.currentTime, 10.1);
  preview.paused = false;
  preview.buffered = video.buffered = ranges([0, 40]);
  catchUp = true;
  fire('playing');
  t.mock.timers.tick(500);
  assert.equal(video.currentTime, 10.1);
  assert.equal(onCatchUp.mock.callCount(), 0);
  bypass = false;
  fire('waiting');
  t.mock.timers.tick(1_000);
  assert.equal(video.currentTime, 36);
  assert.equal(preview.currentTime, 10.1);
  assert.equal(onCatchUp.mock.callCount(), 1);

  const finalScans = scans();
  dispose();
  t.mock.timers.tick(5_000);
  assert.equal(scans(), finalScans);
  assert.equal(listeners.size, 0);
});

test('steady playback reuses players and picks up additions and silent replacements on the next tick', (t) => {
  const { video, videos, fire, scans, count } = setupPlayers(t);
  const dispose = startGapJumper();
  video.paused = false;
  for (let i = 0; i < 32; i++) {
    video.currentTime += 0.25;
    fire('timeupdate');
    t.mock.timers.tick(250);
  }
  assert.equal(scans(), 1);
  assert.equal(count.mock.callCount(), 5);

  const added = { ...video, currentTime: 10.1 };
  videos.push(added);
  fire('waiting', added);
  t.mock.timers.tick(1_000);
  assert.equal(added.currentTime, 10.1);
  t.mock.timers.tick(500);
  assert.equal(added.currentTime, 11.55);
  assert.equal(scans(), 2);

  const replacement = { ...added, currentTime: 10.1 };
  videos.splice(videos.indexOf(added), 1, replacement);
  added.getRootNode = () => added;
  added.currentTime = 10.1;
  t.mock.timers.tick(1_500);
  assert.equal(added.currentTime, 10.1);
  assert.equal(replacement.currentTime, 11.55);
  assert.equal(scans(), 3);
  dispose();
});

test('a silent stalled video is found while the original player keeps moving', (t) => {
  const { video, videos, fire, scans } = setupPlayers(t);
  const dispose = startGapJumper();
  video.paused = false;
  fire('play');
  t.mock.timers.tick(500);

  const silent = { ...video };
  videos.push(silent);
  for (let i = 0; i < 5; i++) {
    video.currentTime += 0.5;
    fire('timeupdate');
    t.mock.timers.tick(500);
  }
  assert.equal(silent.currentTime, 11.55);
  assert.equal(scans(), 2);
  dispose();
});

test('a silent video in the same player crosses its gap on the third tick', (t) => {
  const { video, videos, fire, scans } = setupPlayers(t);
  const dispose = startGapJumper();
  video.parentElement = { getElementsByTagName: () => videos };
  video.paused = false;
  fire('play');
  t.mock.timers.tick(500);
  const silent = { ...video };
  videos.push(silent);
  t.mock.timers.tick(1_000);
  assert.equal(silent.currentTime, 10.1);
  t.mock.timers.tick(500);
  assert.equal(silent.currentTime, 11.55);
  assert.equal(scans(), 2);
  dispose();
});

test('navigation, pause and catch-up discover already playing videos without a play event', (t) => {
  const { page, preview, videos, fire } = setupPlayers(t);
  let catchUp = false;
  const dispose = startGapJumper({ shouldCatchUp: () => catchUp });
  preview.paused = false;
  fire('play', preview);
  t.mock.timers.tick(500);

  page.URL += '2';
  const next = { ...preview };
  videos.push(next);
  t.mock.timers.tick(2_000);
  assert.equal(next.currentTime, 11.55);

  preview.paused = next.paused = true;
  const resumed = { ...next, paused: false, currentTime: 10.1 };
  videos.push(resumed);
  t.mock.timers.tick(2_000);
  assert.equal(resumed.currentTime, 11.55);

  catchUp = true;
  resumed.buffered = ranges([0, 40]);
  const largest = { ...resumed, clientWidth: 1920, clientHeight: 1080 };
  videos.push(largest);
  t.mock.timers.tick(500);
  assert.equal(resumed.currentTime, 11.55);
  assert.equal(largest.currentTime, 36);
  dispose();
});

test('findGapTarget jumps over small buffer holes and leaves normal playback alone', () => {
  assert.equal(findGapTarget(smallGap, 5), undefined);
  assert.equal(findGapTarget(smallGap, 10.1), 11.55);
  assert.equal(findGapTarget(ranges([0, 10], [60, 70]), 10.1), undefined);
});

test('accepts a clean backup up to 2 segments behind native CDN edge instead of blanking', async () => {
  const { state, poll, events } = setup();
  assert.equal(await poll(windowAt(14, 502)), windowAt(14, 502));
  const recovered = await poll(windowAt(15, 503, true));
  assert.equal(recovered, windowAt(12, 500));
  assert.equal(events.at(-1)?.source, 'backup');
  assert.deepEqual(state.blanks, []);
});

test('rejects a backup three segments behind the delivered edge', async () => {
  const { state, poll, events } = setup();
  await poll(windowAt(14, 502));
  state.read = async () => windowAt(1, 499);
  await poll(windowAt(15, 503, true));
  assert.equal(events.at(-1)?.source, 'blank');
  assert.deepEqual(state.blanks, [cdn + 'commercial.ts']);
});

test('trimming leading ads preserves the live sequence as they leave the native window', async () => {
  const { state, poll } = setup();
  const preroll = [
    '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad"',
    '#EXTINF:2,Amazon|ad',
    `${cdn}ad0.ts`,
    '#EXTINF:2,Amazon|ad',
    `${cdn}ad1.ts`,
  ];
  const liveWindow = (media: number, live: number, segments: number[], ads: string[] = []) =>
    [
      '#EXTM3U',
      `#EXT-X-MEDIA-SEQUENCE:${media}`,
      `#EXT-X-TWITCH-LIVE-SEQUENCE:${live}`,
      ...ads,
      ...segments.flatMap((n) => ['#EXTINF:2,live', `${cdn}${n}.ts`]),
    ].join('\n');

  const backup = liveWindow(7568, 7568, [7568, 7569, 7570]);
  state.read = async () => backup;
  const adOnly = ['#EXTM3U', '#EXT-X-MEDIA-SEQUENCE:0', ...preroll].join('\n');
  assert.equal(await poll(adOnly), backup);

  const afterTrim = await poll(liveWindow(0, 7569, [7569, 7570, 7571], preroll));
  assert.match(afterTrim, /^#EXT-X-MEDIA-SEQUENCE:7569$/m);
  assert.doesNotMatch(afterTrim, /ad[01]\.ts/);

  const resumed = [7569, 7570, 7571, 7572];
  assert.equal(await poll(liveWindow(2, 7569, resumed)), liveWindow(7569, 7569, resumed));
});

test('findLiveCatchUpTarget snaps severely drifted live playback near the live edge without disturbing normal buffers', () => {
  // Normal 4s-15s live buffers stay untouched so IVS never enters a seek/buffer loop.
  assert.equal(findLiveCatchUpTarget(ranges([0, 20]), 16), undefined);
  assert.equal(findLiveCatchUpTarget(ranges([0, 30]), 15), undefined);

  assert.equal(findLiveCatchUpTarget(ranges([0, 30]), 7.14), 26);

  assert.equal(findLiveCatchUpTarget(ranges([0, 10], [29, 30]), 7), 29.05);

  assert.equal(findLiveCatchUpTarget(ranges(), 5), undefined);
});
