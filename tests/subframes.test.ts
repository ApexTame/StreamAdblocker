import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { UNTIL_RESUMED } from '../src/shared/pause.ts';
import { mockBridge } from './browser.ts';

function embed(t: TestContext, url: string) {
  const bridge = mockBridge(t, url);
  Object.defineProperty(window, 'top', { value: {} });
  return bridge;
}

test('each frame shares its startup read with early requests and replays late requests', async (t) => {
  embed(t, 'https://player.kick.com/demo');
  const { createSettingsWatcher } = await import('../src/shared/bridge.ts');
  const reads = t.mock.method(chrome.storage.local, 'get', async () => ({ kick: { vod: false } }));
  const updates: boolean[] = [];
  const watchers = Array.from({ length: 8 }, () =>
    createSettingsWatcher(
      'kick',
      ({ kick }) => updates.push(kick.vod),
      () => {},
    ),
  );
  for (const watcher of watchers) {
    assert.equal(watcher.hooked(), false);
    watcher.pushCached();
    watcher.pushCached();
    assert.equal(watcher.hooked(), true);
  }
  assert.equal(reads.mock.callCount(), watchers.length);
  await setImmediate();
  assert.deepEqual(updates, Array(8).fill(false));
  watchers[0]!.pushCached();
  assert.deepEqual(updates, Array(9).fill(false));
  assert.equal(reads.mock.callCount(), watchers.length);
});

test('a failed startup read retries once for waiting requests and releases the next request', async (t) => {
  embed(t, 'https://player.kick.com/demo');
  const { createSettingsWatcher } = await import('../src/shared/bridge.ts');
  let available = false;
  const reads = t.mock.method(chrome.storage.local, 'get', async () => {
    if (!available) throw new Error('unavailable');
    return { kick: { live: false } };
  });
  const updates: boolean[] = [];
  const watcher = createSettingsWatcher(
    'kick',
    ({ kick }) => updates.push(kick.live),
    () => {},
  );
  watcher.pushCached();
  watcher.pushCached();
  await setImmediate();
  assert.equal(reads.mock.callCount(), 2);
  assert.deepEqual(updates, []);
  available = true;
  watcher.pushCached();
  await setImmediate();
  assert.deepEqual(updates, [false]);
  assert.equal(reads.mock.callCount(), 3);
});

test('a save supersedes a slow startup read and a restore that missed earlier changes', async (t) => {
  const { change } = embed(t, 'https://player.kick.com/demo');
  const { createSettingsWatcher } = await import('../src/shared/bridge.ts');
  const pending: ((values: object) => void)[] = [];
  t.mock.method(chrome.storage.local, 'get', () => new Promise((resolve) => pending.push(resolve)));
  const updates: boolean[][] = [];
  const watcher = createSettingsWatcher(
    'kick',
    ({ kick }, paused) => updates.push([kick.live, paused]),
    () => {},
  );
  change({ kick: { newValue: { live: false } } });
  pending.pop()!({ kick: { live: false } });
  await setImmediate();
  pending.pop()!({ kick: { live: true } });
  await setImmediate();
  assert.deepEqual(updates, [[false, false]]);

  window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  change({ pausedUntil: { newValue: { kick: UNTIL_RESUMED } } });
  pending.pop()!({ kick: { live: true }, pausedUntil: { kick: UNTIL_RESUMED } });
  await setImmediate();
  pending.pop()!({ kick: { live: true } });
  await setImmediate();
  watcher.pushCached();
  assert.deepEqual(updates, [
    [false, false],
    [true, true],
    [true, true],
  ]);
});

test('shared switches reuse validated page lists while list edits still reach the player', async (t) => {
  for (const id of ['twitch', 'kick', 'youtube'] as const) {
    const { change } = embed(t, 'https://player.kick.com/demo');
    const { createSettingsWatcher } = await import('../src/shared/bridge.ts');
    const key = id === 'twitch' ? 'whitelist' : id;
    const list = (values: string[]) => (id === 'twitch' ? values : { whitelist: values });
    const entry = (value: string) => (id === 'youtube' ? 'UC' + value.repeat(22) : value);
    const reads = t.mock.method(chrome.storage.local, 'get', async () => ({
      [key]: list([entry('a')]),
    }));
    const updates: { enabled: boolean; paused: boolean; values: string[] }[] = [];
    const watcher = createSettingsWatcher(
      id,
      (settings, paused) =>
        updates.push({
          enabled: settings.platforms[id],
          paused,
          values: id === 'twitch' ? settings.whitelist : settings[id].whitelist,
        }),
      () => {},
    );
    await setImmediate();
    change({ pausedUntil: { newValue: { peacock: UNTIL_RESUMED } } });
    change({ platforms: { newValue: { peacock: false } } });
    change({ blockedByPlatform: { newValue: { [id]: 1 } } });
    assert.equal(updates.length, 1);
    change({ pausedUntil: { newValue: { [id]: UNTIL_RESUMED } } });
    change({ platforms: { newValue: { [id]: false } } });
    assert.equal(updates[1]?.values, updates[0]?.values);
    assert.equal(updates[2]?.values, updates[0]?.values);
    change({ [key]: { newValue: list([entry('a'), entry('a')]) } });
    assert.equal(updates.length, 3);
    change({ [key]: { newValue: list([entry('b')]) } });
    change({ platforms: {}, pausedUntil: {} });
    watcher.pushCached();
    assert.deepEqual(updates, [
      { enabled: true, paused: false, values: [entry('a')] },
      { enabled: true, paused: true, values: [entry('a')] },
      { enabled: false, paused: true, values: [entry('a')] },
      { enabled: false, paused: true, values: [entry('b')] },
      { enabled: true, paused: false, values: [entry('b')] },
      { enabled: true, paused: false, values: [entry('b')] },
    ]);
    assert.equal(reads.mock.callCount(), 1);
  }
});

test('Kick embeds apply saved settings and track navigation without fetching popup profiles', async (t) => {
  const { change, location, post, messages } = embed(t, 'https://player.kick.com/demo');
  const fetches = t.mock.method(globalThis, 'fetch', async () => new Response());
  const send = t.mock.method(window, 'postMessage');
  await import('../src/platforms/Kick/content/bridge.ts');
  await setImmediate();
  change({ kick: { newValue: { live: false, whitelist: ['next'] } } });
  location.pathname = '/next';
  window.dispatchEvent(new Event('popstate'));
  post({ kickAdblockerActivity: { id: 'next', state: 'blocking', source: 'vod' } });
  const settings = send.mock.calls.at(-1)?.arguments[0].kickAdblockerSettings;
  assert.equal(settings.live, false);
  assert.deepEqual(settings.whitelist, ['next']);
  assert.equal(fetches.mock.callCount(), 0);
  assert.equal(
    messages.some((message) => message.type === 'badge'),
    false,
  );
});

test('Twitch embeds resolve localized subscription headings only for the current channel', async (t) => {
  const { location, messages, change } = embed(t, 'https://player.twitch.tv/?channel=demo');
  const send = t.mock.method(window, 'postMessage');
  const fetches = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ data: { user: { displayName: 'Localized' } } }),
  );
  await import('../src/platforms/Twitch/content/bridge.ts');
  await setImmediate();
  change({ whitelist: { newValue: ['demo'] } });
  assert.deepEqual(messages.at(-1), { type: 'channelRequests', allowed: true });
  change({ whitelist: { newValue: [] } });
  const navigate = () => window.dispatchEvent(new Event('popstate'));
  navigate();
  assert.equal(fetches.mock.callCount(), 0);

  t.mock.method(document, 'querySelector', () => ({ textContent: 'Localized' }));
  navigate();
  assert.equal(fetches.mock.callCount(), 1);
  // Both lookups finish after navigation, with the same display name on both channels.
  location.search = '?channel=next';
  navigate();
  await setImmediate();
  assert.deepEqual(
    send.mock.calls.flatMap(({ arguments: [data] }) => data.twitchAdblockerDomSub ?? []),
    [{ channel: 'next', subscribed: true }],
  );
  assert.deepEqual(messages.at(-1), { type: 'channelRequests', allowed: true });
  assert.equal(fetches.mock.callCount(), 2);
  assert.equal(
    messages.some((message) => message.type === 'badge'),
    false,
  );
});
