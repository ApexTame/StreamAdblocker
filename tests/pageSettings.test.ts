import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { isChannelName } from '../src/platforms/Twitch/channel.ts';
import { createPageSettingsReader } from '../src/shared/pageSettings.ts';
import { UNTIL_RESUMED } from '../src/shared/pause.ts';
import { mockBridge } from './browser.ts';

for (const site of ['twitch', 'youtube'] as const) {
  test(`${site} sends only controls between full list deliveries, including pause expiry`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const twitch = site === 'twitch';
    const key = twitch ? 'whitelist' : 'youtube';
    const entry = (s: string) => (twitch ? s : 'UC' + s.repeat(22));
    const list = (whitelist: string[]) => (twitch ? whitelist : { whitelist });
    const saved: Record<string, unknown> = {};
    const { change, post } = mockBridge(
      t,
      twitch ? 'https://www.twitch.tv/demo' : 'https://www.youtube.com/watch?v=fixture',
      saved,
    );
    Object.assign(window, { setTimeout, clearTimeout });
    const send = t.mock.method(window, 'postMessage');
    if (twitch) await import('../src/platforms/Twitch/content/bridge.ts');
    else await import('../src/platforms/YouTube/content/bridge.ts');
    await setImmediate();
    const controls = twitch ? { stream: true, indicator: false } : { video: true, banners: true };
    function expectSettings(revision: number, paused: boolean, update: object) {
      assert.equal(send.mock.callCount(), revision);
      assert.deepEqual(send.mock.calls.at(-1)?.arguments[0], {
        [site + 'AdblockerSettings']: { revision, paused, ...controls, ...update },
      });
    }
    expectSettings(1, false, { whitelist: [] });
    const first = [entry('a'), entry('b')];
    change({
      [key]: { newValue: list(first) },
      pausedUntil: { newValue: { [site]: Date.now() + 500 } },
    });
    expectSettings(2, true, { whitelist: first });
    t.mock.timers.tick(500);
    expectSettings(3, false, { reuseWhitelist: 2 });
    change({
      [key]: { newValue: list([...first]) },
      pausedUntil: { newValue: { [site]: UNTIL_RESUMED } },
    });
    expectSettings(4, true, { reuseWhitelist: 2 });
    const second = [entry('c'), entry('b')];
    change({ [key]: { newValue: list(second) }, pausedUntil: {} });
    expectSettings(5, false, { whitelist: second });
    post({ [site + 'AdblockerGetSettings']: true });
    expectSettings(6, false, { whitelist: second });
    saved[key] = list(second);
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    await setImmediate();
    expectSettings(7, false, { whitelist: second });

    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    post({ [site + 'AdblockerGetSettings']: true });
    saved[key] = list(first);
    saved.pausedUntil = { [site]: UNTIL_RESUMED };
    change({ pausedUntil: { newValue: saved.pausedUntil } });
    await setImmediate();
    expectSettings(8, true, { whitelist: first });
    saved[key] = list(['invalid entry']);
    change({ [key]: { newValue: saved[key] } });
    await setImmediate();
    expectSettings(9, false, { whitelist: [] });
  });
}

test('controls require the last received list and an unbroken sequence of updates', (t) => {
  mockBridge(t, 'https://www.twitch.tv/demo');
  const send = t.mock.method(window, 'postMessage');
  const request = { twitchAdblockerGetSettings: true };
  const { read } = createPageSettingsReader(request, isChannelName, 'stream', 'indicator');
  const flags = { stream: true, indicator: false, paused: false };
  const full = { ...flags, revision: 3, whitelist: ['demo'] };
  const pause = { ...flags, revision: 4, paused: true, reuseWhitelist: 3 };
  assert.equal(read(undefined), undefined);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(read({ ...pause, revision: 2, reuseWhitelist: 1 }), undefined);
  assert.deepEqual(send.mock.calls.at(-1)?.arguments, [request, location.origin]);
  assert.deepEqual(read(full), full);
  assert.deepEqual(read(pause), pause);
  assert.equal(read(full), undefined);
  assert.equal(read(pause), undefined);
  assert.equal(send.mock.callCount(), 1);

  // A missed removal, a delayed pause and an older snapshot cannot restore permissions.
  const resume = { ...flags, revision: 6, reuseWhitelist: 5 };
  assert.equal(read(resume), undefined);
  assert.equal(send.mock.callCount(), 2);
  const recovered = { ...flags, revision: 7, whitelist: [] };
  assert.deepEqual(read(recovered), recovered);
  assert.equal(read(pause), undefined);
  assert.equal(read(full), undefined);
  assert.equal(read({ ...resume, revision: 8, reuseWhitelist: 3 }), undefined);
  assert.equal(send.mock.callCount(), 3);
  assert.equal(read({ ...resume, revision: 8, reuseWhitelist: 7 }), undefined);
  assert.equal(send.mock.callCount(), 4);
  assert.deepEqual(read({ ...full, revision: 9 })?.whitelist, ['demo']);
  assert.equal(read({ ...resume, revision: 11, reuseWhitelist: 9 }), undefined);
  assert.equal(read({ ...resume, revision: 10, reuseWhitelist: 9 }), undefined);
  const requests = send.mock.callCount();
  for (const invalid of [
    { revision: 10 },
    { revision: 10, whitelist: ['bad entry'] },
    { revision: 10, whitelist: new Array(1) },
    { revision: 10, whitelist: [], reuseWhitelist: 9 },
    { revision: 10, reuseWhitelist: 9, stream: 'false' },
    { revision: 10, reuseWhitelist: '9' },
    { revision: Infinity, whitelist: [] },
  ]) {
    assert.equal(read({ ...flags, ...invalid }), undefined);
  }
  assert.equal(send.mock.callCount(), requests);
  assert.deepEqual(read({ ...recovered, revision: 12 }), { ...recovered, revision: 12 });
});
