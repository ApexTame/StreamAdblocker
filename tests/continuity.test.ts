import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  findGapTarget,
  findLiveCatchUpTarget,
  startGapJumper,
} from '../src/platforms/Twitch/player/continuity.ts';
import type { BackupPool } from '../src/platforms/Twitch/playback/backups.ts';
import { recovery } from '../src/platforms/Twitch/playback/recovery.ts';
import type { Activity } from '../src/shared/types.ts';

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

test('sequence numbers stay continuous across a break, a gap and a second ad', async () => {
  const { state, poll } = setup();
  assert.equal(await poll(windowAt(11, 499)), windowAt(11, 499));
  assert.equal(await poll(windowAt(12, 500, true)), windowAt(12, 500));
  assert.equal(await poll(windowAt(300, 501)), windowAt(13, 501));
  state.read = async () => windowAt(0, 502);
  assert.equal(await poll(windowAt(301, 502, true)), windowAt(14, 502));
  assert.equal(state.lookups, 1);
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
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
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
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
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
  const { pool, poll, events } = setup();
  pool.fetchCleanBackup = async () => undefined;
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
  const { pool, poll, events } = setup();
  pool.fetchCleanBackup = async () => undefined;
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
  const { pool, poll } = setup();
  const marker = '#EXT-X-DATERANGE:ID="stitched-ad-1",X-TV-TWITCH-AD-ROLL-TYPE="MIDROLL"';
  pool.fetchCleanBackup = async () => undefined;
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

test('the gap jumper sleeps until a video plays and still crosses a stall', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const listeners = new Map<string, () => void>();
  const video = {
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
  let scans = 0;
  const globals = {
    window: globalThis,
    document: {
      querySelectorAll: () => {
        scans += 1;
        return [preview, video];
      },
      addEventListener(type: string, listener: () => void, capture: boolean) {
        assert.equal(capture, true);
        listeners.set(type, listener);
      },
      removeEventListener(type: string, listener: () => void, capture: boolean) {
        assert.equal(capture, true);
        assert.equal(listeners.get(type), listener);
        listeners.delete(type);
      },
    },
  };
  Object.assign(globalThis, globals);
  t.after(() => {
    for (const name of Object.keys(globals)) Reflect.deleteProperty(globalThis, name);
  });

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
  assert.equal(scans, 0);

  video.paused = false;
  listeners.get('timeupdate')?.();
  t.mock.timers.tick(1_500);
  assert.equal(video.currentTime, 11.55);

  video.paused = true;
  t.mock.timers.tick(500);
  const idleScans = scans;
  t.mock.timers.tick(5_000);
  assert.equal(scans, idleScans);

  video.paused = false;
  listeners.get('play')?.();
  t.mock.timers.tick(500);
  assert.equal(scans, idleScans + 1);

  bypass = true;
  video.currentTime = 10.1;
  t.mock.timers.tick(2_000);
  assert.equal(video.currentTime, 10.1);
  preview.paused = false;
  preview.buffered = video.buffered = ranges([0, 40]);
  catchUp = true;
  listeners.get('playing')?.();
  t.mock.timers.tick(500);
  assert.equal(video.currentTime, 10.1);
  assert.equal(onCatchUp.mock.callCount(), 0);
  bypass = false;
  listeners.get('waiting')?.();
  t.mock.timers.tick(1_000);
  assert.equal(video.currentTime, 36);
  assert.equal(preview.currentTime, 10.1);
  assert.equal(onCatchUp.mock.callCount(), 1);

  const finalScans = scans;
  dispose();
  t.mock.timers.tick(5_000);
  assert.equal(scans, finalScans);
  assert.equal(listeners.size, 0);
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
