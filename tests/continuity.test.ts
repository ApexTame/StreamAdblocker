import assert from 'node:assert/strict';
import test from 'node:test';
import { findGapTarget, findLiveCatchUpTarget } from '../src/platforms/Twitch/player/continuity.ts';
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
