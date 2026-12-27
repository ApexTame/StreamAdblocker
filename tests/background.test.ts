import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { UNTIL_RESUMED } from '../src/shared/pause.ts';
import { installGlobals } from './browser.ts';

const rules = new Map<number, chrome.declarativeNetRequest.Rule>();
const conditions = () => [...rules.values()].map((rule) => rule.condition);
let alarm: number | undefined;
let receive: (message: object, sender: object, reply: (value: unknown) => void) => void;
let changed: (changes: object, area: string) => void;
let readCounters: () => Promise<unknown>;
const badges: string[] = [];
const popup = { id: 'addon', url: 'extension://index.html' };
const tab = { id: 7, url: 'https://www.youtube-nocookie.com/embed/abcdef' };
const sender = { id: 'addon', tab, frameId: 0, url: tab.url };
const runtime = {
  id: popup.id,
  getURL: (path: string) => 'extension://' + path,
  onStartup: { addListener() {} },
  onInstalled: { addListener() {} },
  onMessage: { addListener: (listener: typeof receive) => (receive = listener) },
  sendMessage: async () => false,
};
const session: Record<string, unknown> = {};
const storage = {
  session: {
    get: async () => session,
    set: async (values: object) => Object.assign(session, values),
  },
  local: { get: async (defaults: object) => defaults, set: async () => {} },
  onChanged: { addListener: (listener: typeof changed) => (changed = listener) },
};
const dnr = {
  getSessionRules: async () => [...rules.values()],
  updateSessionRules({
    removeRuleIds = [],
    addRules = [],
  }: chrome.declarativeNetRequest.UpdateRuleOptions) {
    for (const id of removeRuleIds) rules.delete(id);
    for (const rule of addRules) rules.set(rule.id, rule);
  },
};
Reflect.set(globalThis, 'chrome', {
  runtime,
  storage,
  declarativeNetRequest: dnr,
  action: {
    setBadgeBackgroundColor() {},
    setBadgeText: ({ text }: { text: string }) => badges.push(text),
  },
  tabs: {
    get: async () => tab,
    sendMessage: async () => readCounters(),
    query: async ({ url }: { url?: string[] }) =>
      !url || url.includes('https://*.youtube-nocookie.com/*') ? [tab] : [],
  },
  alarms: {
    create: (_name: string, { when }: { when: number }) => (alarm = when),
    clear: () => (alarm = undefined),
    onAlarm: { addListener() {} },
  },
});
const { readSettings } = await import('../src/shared/settings.ts');
const { applyRequestPauses } = await import('../src/background/tabRules.ts');
await import('../src/background/background.ts');
const send = (message: object, from: object = popup) =>
  new Promise((resolve) => receive(message, from, resolve));

async function setAllowance(from: object, allowed: boolean, leaving = false) {
  assert.equal(await send({ type: 'channelRequests', allowed, leaving }, from), true);
}

test('pauses follow the initiator even without an open tab and expire independently', async (t) => {
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  const settings = await readSettings();
  settings.pausedUntil = {
    twitch: now + 5000,
    youtube: UNTIL_RESUMED,
    kick: UNTIL_RESUMED,
    peacock: 0,
  };
  await applyRequestPauses(settings);
  assert.equal(alarm, now + 5000);
  assert.deepEqual(conditions(), [
    { initiatorDomains: ['twitch.tv', 'youtube.com', 'youtube-nocookie.com'] },
  ]);
  clock.mock.mockImplementation(() => now + 5000);
  await applyRequestPauses(settings);
  assert.deepEqual(conditions(), [{ initiatorDomains: ['youtube.com', 'youtube-nocookie.com'] }]);
  assert.equal(alarm, undefined);
  settings.pausedUntil.youtube = 0;
  await applyRequestPauses(settings);
  assert.equal(rules.size, 0);
});

test('embedded channel permissions stay scoped to the site, tab and document lifetime', async (t) => {
  const updates = t.mock.method(dnr, 'updateSessionRules');
  const frame = { ...sender, frameId: 4, tab: { id: 7, url: 'https://example.org/' } };
  const other = { ...frame, frameId: 5 };
  await setAllowance(frame, true);
  assert.deepEqual(conditions(), [
    { tabIds: [7], initiatorDomains: ['youtube.com', 'youtube-nocookie.com'] },
  ]);
  await setAllowance(other, true);
  await setAllowance(frame, false);
  assert.equal(updates.mock.callCount(), 1);
  assert.equal(rules.size, 1);
  await setAllowance(other, false);
  assert.equal(rules.size, 0);
});

test('a new top document clears stale rules and ignores a late pagehide from its predecessor', async () => {
  const first = { ...sender, documentId: 'first' };
  const next = { ...sender, documentId: 'next' };
  await setAllowance(first, true);
  await setAllowance(next, false);
  assert.equal(rules.size, 0);
  await setAllowance(next, true);
  await setAllowance({ ...first, frameId: 5 }, false, true);
  assert.equal(rules.size, 1);
  await setAllowance({ ...next, frameId: 5 }, false, true);
  assert.equal(rules.size, 0);
});

test('late counters cannot replace a newer badge in the privacy-domain tab cache', async () => {
  let finish!: (value: object) => void;
  readCounters = () => new Promise((resolve) => (finish = resolve));
  const stale = send({ type: 'status', tabId: tab.id });
  await settle();
  receive({ type: 'badge', blocked: 7, state: 'ready' }, sender, () => {});
  finish({ channel: 'abcdef', blocked: 2, displayName: 'Fixture' });
  await stale;
  const settings = await readSettings();
  const paused = { ...settings.pausedUntil, youtube: UNTIL_RESUMED };
  assert.equal(await send({ ...settings, pausedUntil: paused }), true);
  await settle();
  assert.equal(badges.at(-1), '');
  finish({ channel: 'abcdef', blocked: 7 });
  await settle();
  assert.equal(await send(settings), true);
  await settle();
  assert.equal(badges.at(-1), '7');
  finish({ channel: 'abcdef', blocked: 7 });
});

test('a failed banner stylesheet retries on re-enable and a successful one is reused', async (t) => {
  const { createSettingsWatcher } = await import('../src/shared/bridge.ts');
  installGlobals(t, {
    window: Object.assign(new EventTarget(), { clearTimeout }),
    document: { documentElement: { toggleAttribute() {} } },
  });
  t.mock.method(storage.local, 'get', async (values: object) => ({ ...values, display: false }));
  let attempts = 0;
  t.mock.method(runtime, 'sendMessage', async (message: unknown) => {
    assert.deepEqual(message, { type: 'styles' });
    return ++attempts > 1;
  });
  createSettingsWatcher(
    'twitch',
    () => {},
    () => {},
  );
  await settle();
  for (const display of [true, false, true, false, true]) {
    changed({ display: { newValue: display } }, 'local');
    await settle();
  }
  assert.equal(attempts, 2);
});

test('a page still reading its settings requests banner styles turned on meanwhile', async (t) => {
  const { createSettingsWatcher } = await import('../src/shared/bridge.ts');
  installGlobals(t, {
    window: Object.assign(new EventTarget(), { clearTimeout }),
    document: { documentElement: { toggleAttribute() {} } },
  });
  let finishRead!: () => void;
  const read = new Promise<void>((resolve) => (finishRead = resolve));
  t.mock.method(storage.local, 'get', async (values: object) => {
    await read;
    return { ...values, display: true };
  });
  const messages: unknown[] = [];
  t.mock.method(runtime, 'sendMessage', async (message: unknown) => {
    messages.push(message);
    return true;
  });
  createSettingsWatcher(
    'twitch',
    () => {},
    () => {},
  );
  changed({ display: { newValue: true } }, 'local');
  finishRead();
  await settle();
  assert.deepEqual(messages, [{ type: 'styles' }]);
});

test('tab status keeps only a valid saved time', async () => {
  for (const [savedSec, expected] of [
    [28.4, 28.4],
    [-5, undefined],
  ] as const) {
    readCounters = async () => ({ channel: 'abcdef', state: 'ready', blocked: 1, savedSec });
    const current = (await send({ type: 'status', tabId: tab.id })) as { savedSec?: number };
    assert.equal(current.savedSec, expected);
  }
});

test('badge reports batch blocked counts and validated time saved into storage', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const writes: Record<string, unknown>[] = [];
  t.mock.method(storage.local, 'set', async (values: Record<string, unknown>) => {
    writes.push(structuredClone(values));
  });

  receive(
    { type: 'badge', blocked: 1, delta: 1, savedSec: 15.25, state: 'blocking' },
    sender,
    () => {},
  );
  receive(
    { type: 'badge', blocked: 1, delta: 0, savedSec: 8.5, state: 'blocking' },
    sender,
    () => {},
  );
  receive(
    { type: 'badge', blocked: 0, delta: 1, savedSec: 60, state: 'subscribed', subscribed: true },
    {
      ...sender,
      url: 'https://www.twitch.tv/demo',
      tab: { id: 8, url: 'https://www.twitch.tv/demo' },
    },
    () => {},
  );
  receive(
    { type: 'badge', blocked: 2, delta: 0, savedSec: 5000, state: 'ready' },
    sender,
    () => {},
  );

  t.mock.timers.tick(1_000);
  await settle();
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0], {
    blockedByPlatform: { twitch: 0, kick: 0, peacock: 0, youtube: 1 },
    timeSavedByPlatform: { twitch: 0, kick: 0, peacock: 0, youtube: 1823.75 },
  });

  // Time-only updates write only timeSavedByPlatform without touching blockedByPlatform.
  receive(
    { type: 'badge', blocked: 2, delta: 0, savedSec: 4, state: 'blocking' },
    sender,
    () => {},
  );
  t.mock.timers.tick(1_000);
  await settle();
  assert.deepEqual(writes[1], {
    timeSavedByPlatform: { twitch: 0, kick: 0, peacock: 0, youtube: 1827.75 },
  });

  // A failed write preserves unsaved revisions and serializes with subsequent writes.
  let failNext = true;
  t.mock.method(storage.local, 'set', async (values: Record<string, unknown>) => {
    if (failNext) {
      failNext = false;
      throw new Error('quota');
    }
    writes.push(structuredClone(values));
  });
  receive(
    { type: 'badge', blocked: 3, delta: 1, savedSec: 6, state: 'blocking' },
    sender,
    () => {},
  );
  t.mock.timers.tick(1_000);
  await settle();
  assert.equal(writes.length, 2);

  receive(
    { type: 'badge', blocked: 3, delta: 0, savedSec: 4, state: 'blocking' },
    sender,
    () => {},
  );
  t.mock.timers.tick(1_000);
  await settle();
  assert.deepEqual(writes[2], {
    blockedByPlatform: { twitch: 0, kick: 0, peacock: 0, youtube: 2 },
    timeSavedByPlatform: { twitch: 0, kick: 0, peacock: 0, youtube: 1837.75 },
  });
});
