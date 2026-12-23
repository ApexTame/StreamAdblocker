import assert from 'node:assert/strict';
import test from 'node:test';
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
  '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:' +
  n +
  '\n#EXT-X-TWITCH-LIVE-SEQUENCE:' +
  live +
  '\n#EXTINF:2,' +
  (ad ? 'Amazon|2' : 'live') +
  '\n' +
  cdn +
  'program.ts';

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
  const poll = recovery({
    request: async () => new Response(await state.read()),
    channel: 'demo',
    target: variant,
    pool,
    onBlankUri: (uri) => state.blanks.push(uri),
    onActivity: (event) => events.push(event),
  });
  return {
    state,
    events,
    poll: (body: string, signal?: AbortSignal) => poll(body, cdn + 'native.m3u8', signal),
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
  await poll(windowAt(12, 500, true));
  assert.deepEqual(events, []);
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
    buffered: { length: 2, start: (i: number) => [0, 11.5][i]!, end: (i: number) => [10, 20][i]! },
  };
  let scans = 0;
  const globals = {
    window: globalThis,
    document: {
      querySelectorAll: () => {
        scans += 1;
        return [video];
      },
      addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
      removeEventListener: (type: string) => listeners.delete(type),
    },
  };
  Object.assign(globalThis, globals);
  t.after(() => {
    for (const name of Object.keys(globals)) Reflect.deleteProperty(globalThis, name);
  });

  const dispose = startGapJumper();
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

  dispose();
  t.mock.timers.tick(5_000);
  assert.equal(scans, idleScans + 1);
  assert.equal(listeners.size, 0);
});

test('findGapTarget jumps over small buffer holes and leaves normal playback alone', () => {
  const ranges = (pairs: [number, number][]): TimeRanges => ({
    length: pairs.length,
    start: (i) => pairs[i]![0],
    end: (i) => pairs[i]![1],
  });
  assert.equal(
    findGapTarget(
      ranges([
        [0, 10],
        [11.5, 20],
      ]),
      5,
    ),
    undefined,
  );
  assert.equal(
    findGapTarget(
      ranges([
        [0, 10],
        [11.5, 20],
      ]),
      10.1,
    ),
    11.55,
  );
  assert.equal(
    findGapTarget(
      ranges([
        [0, 10],
        [60, 70],
      ]),
      10.1,
    ),
    undefined,
  );
});

test('accepts a clean backup up to 2 segments behind native CDN edge instead of blanking', async () => {
  const { state, poll, events } = setup();
  // Native live ends at seq 502.
  assert.equal(await poll(windowAt(14, 502)), windowAt(14, 502));
  // Ad starts on native at seq 503 while clean HD backup edge is 1 segment behind (501).
  state.read = async () => windowAt(1, 501);
  const recovered = await poll(windowAt(15, 503, true));
  assert.equal(recovered, windowAt(13, 501));
  assert.equal(events.at(-1)?.source, 'backup');
});

test('trailingLiveOnly aligns to EXT-X-TWITCH-LIVE-SEQUENCE after trimming leading ads instead of jumping forward and dropping backward', async () => {
  const { state, poll } = setup();
  // Backup serves live seq 7568..7570 while native starts with a pre-roll at mseq=0 (no live seq).
  state.read = async () =>
    [
      '#EXTM3U',
      '#EXT-X-MEDIA-SEQUENCE:7568',
      '#EXT-X-TWITCH-LIVE-SEQUENCE:7568',
      '#EXTINF:2,live',
      `${cdn}7568.ts`,
      '#EXTINF:2,live',
      `${cdn}7569.ts`,
      '#EXTINF:2,live',
      `${cdn}7570.ts`,
    ].join('\n');

  const preroll = [
    '#EXTM3U',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad"',
    '#EXTINF:2,Amazon|ad',
    `${cdn}ad0.ts`,
    '#EXTINF:2,Amazon|ad',
    `${cdn}ad1.ts`,
  ].join('\n');
  const duringAd = await poll(preroll);
  assert.match(duringAd, /#EXT-X-MEDIA-SEQUENCE:7568/);

  // Pre-roll ends: native has 2 leading ad segments + 3 trailing live segments at lseq=7569, mseq=0.
  const trailingLive = [
    '#EXTM3U',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-TWITCH-LIVE-SEQUENCE:7569',
    '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad"',
    '#EXTINF:2,Amazon|ad',
    `${cdn}ad0.ts`,
    '#EXTINF:2,Amazon|ad',
    `${cdn}ad1.ts`,
    '#EXTINF:2,live',
    `${cdn}7569.ts`,
    '#EXTINF:2,live',
    `${cdn}7570.ts`,
    '#EXTINF:2,live',
    `${cdn}7571.ts`,
  ].join('\n');
  const afterTrim = await poll(trailingLive);
  assert.match(afterTrim, /#EXT-X-MEDIA-SEQUENCE:7569/);
  assert.ok(!afterTrim.includes('ad0.ts'));

  // Leading ads scroll off: clean native has mseq=2, lseq=7569 — sequence stays at 7569 (no backward drop!).
  const cleanNative = [
    '#EXTM3U',
    '#EXT-X-MEDIA-SEQUENCE:2',
    '#EXT-X-TWITCH-LIVE-SEQUENCE:7569',
    '#EXTINF:2,live',
    `${cdn}7569.ts`,
    '#EXTINF:2,live',
    `${cdn}7570.ts`,
    '#EXTINF:2,live',
    `${cdn}7571.ts`,
    '#EXTINF:2,live',
    `${cdn}7572.ts`,
  ].join('\n');
  const resumed = await poll(cleanNative);
  assert.match(resumed, /#EXT-X-MEDIA-SEQUENCE:7569/);
});

test('findLiveCatchUpTarget snaps severely drifted live playback near the live edge without disturbing normal buffers', () => {
  const ranges = (pairs: [number, number][]): TimeRanges => ({
    length: pairs.length,
    start: (i) => pairs[i]![0],
    end: (i) => pairs[i]![1],
  });

  // Normal 4s-15s live buffers stay untouched so IVS never enters a seek/buffer loop.
  assert.equal(findLiveCatchUpTarget(ranges([[0, 20]]), 16), undefined);
  assert.equal(findLiveCatchUpTarget(ranges([[0, 30]]), 15), undefined);

  // Severely drifted (>18s behind live edge) snaps to end - 4s.
  assert.equal(findLiveCatchUpTarget(ranges([[0, 30]]), 7.14), 26);

  // Multi-range buffer jumps to the latest range while staying inside its start bound.
  assert.equal(
    findLiveCatchUpTarget(
      ranges([
        [0, 10],
        [29, 30],
      ]),
      7,
    ),
    29.05,
  );

  // Empty buffer returns undefined.
  assert.equal(findLiveCatchUpTarget(ranges([]), 5), undefined);
});
