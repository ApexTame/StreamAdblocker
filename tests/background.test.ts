import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { UNTIL_RESUMED } from '../src/shared/pause.ts';
import type { TabStatus } from '../src/shared/types.ts';
import { installGlobals } from './browser.ts';

const rules = new Map<number, chrome.declarativeNetRequest.Rule>();
const conditions = () => [...rules.values()].map((rule) => rule.condition);
let alarm: number | undefined;
let startup: () => void;
let onAlarm: (alarm: { name: string }) => void;
let receive: (message: object, sender: object, reply: (value: unknown) => void) => void;
let changed: (changes: object, area: string) => void;
let readCounters: (message?: { quick?: boolean }) => Promise<unknown>;
const badges: string[] = [];
const popup = { id: 'addon', url: 'extension://index.html' };
const tab = { id: 7, url: 'https://www.youtube-nocookie.com/embed/abcdef' };
const sender = { id: 'addon', tab, frameId: 0, url: tab.url };
const runtime = {
  id: popup.id,
  getURL: (path: string) => 'extension://' + path,
  onStartup: { addListener: (listener: typeof startup) => (startup = listener) },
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
  updateEnabledRulesets: async () => {},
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
  scripting: {
    getRegisteredContentScripts: async () => [],
    registerContentScripts: async () => {},
  },
  action: {
    setBadgeBackgroundColor() {},
    setBadgeText: ({ text }: { text: string }) => badges.push(text),
  },
  tabs: {
    get: async () => tab,
    sendMessage: async (_id: number, message: object) => readCounters(message),
    query: async ({ url }: { url?: string[] }) =>
      !url || url.includes('https://*.youtube-nocookie.com/*') ? [tab] : [],
  },
  alarms: {
    create: (_name: string, { when }: { when: number }) => (alarm = when),
    clear: () => (alarm = undefined),
    onAlarm: { addListener: (listener: typeof onAlarm) => (onAlarm = listener) },
  },
});
const { readSettings } = await import('../src/shared/settings.ts');
const { applyRequestPauses, RESUME_ALARM } = await import('../src/background/tabRules.ts');
await import('../src/background/background.ts');
const send = (message: object, from: object = popup) =>
  new Promise((resolve) => receive(message, from, resolve));

async function setAllowance(from: object, allowed: boolean, leaving = false) {
  assert.equal(await send({ type: 'channelRequests', allowed, leaving }, from), true);
}

test('a zero count clears without reading settings and stays clear as older work finishes', async (t) => {
  const reads = t.mock.method(storage.local, 'get');
  const report = (blocked: number) => receive({ type: 'badge', blocked }, sender, () => {});
  report(0);
  await settle();
  assert.equal(reads.mock.callCount(), 0);
  assert.deepEqual(badges, ['']);

  report(4);
  report(0);
  await settle();
  assert.equal(reads.mock.callCount(), 1);
  assert.deepEqual(badges, ['', '']);

  let finish!: () => void;
  const colors = new Promise<void>((resolve) => (finish = resolve));
  const setup = t.mock.method(chrome.action, 'setBadgeBackgroundColor', () => colors);
  report(5);
  await settle();
  assert.equal(setup.mock.callCount(), 1);
  report(0);
  await settle();
  finish();
  await settle();
  assert.equal(badges.at(-1), '');
});

test('a cold worker shares one settings read across tabs and retries after failure', async (t) => {
  await import(new URL('../src/background/background.ts?restart', import.meta.url).href);
  badges.length = 0;
  const reads = t.mock.method(storage.local, 'get', async () => {
    throw new Error('read failed');
  });
  const report = () => {
    for (const id of [11, 12, 13]) {
      receive({ type: 'badge', blocked: 3 }, { ...sender, tab: { ...tab, id } }, () => {});
    }
  };
  const status = () => send({ type: 'status', tabId: tab.id }) as Promise<TabStatus | null>;
  startup();
  await settle();
  onAlarm({ name: RESUME_ALARM });
  await settle();
  assert.equal(reads.mock.callCount(), 2);

  report();
  assert.deepEqual(await Promise.all([status(), send({ type: 'styles' }, sender)]), [null, false]);
  await settle();
  assert.equal(reads.mock.callCount(), 3);
  assert.deepEqual(badges, []);

  reads.mock.mockImplementation(async (defaults: object) => defaults);
  readCounters = async () => ({ channel: 'abcdef', blocked: 3 });
  report();
  assert.equal((await status())?.state, 'ready');
  await settle();
  assert.deepEqual(badges, ['3', '3', '3', '3']);
  report();
  await settle();
  assert.equal(reads.mock.callCount(), 4);
});

test('badge reports reuse validated lists across switches and respect replacements and rollback', async (t) => {
  const defaults = await readSettings();
  const names = Array.from({ length: 1_000 }, (_, i) => 'Fixture' + i);
  const creators = names.map((_, i) => 'UC' + String(i).padStart(22, 'A'));
  const saved = {
    ...defaults,
    whitelist: names,
    kick: { ...defaults.kick, whitelist: names },
    youtube: { ...defaults.youtube, whitelist: creators },
  };
  t.mock.method(storage.local, 'get', async () => saved);
  t.mock.method(chrome.tabs, 'query', async () => []);
  await import(new URL('../src/background/background.ts?lists', import.meta.url).href);
  const { badgeLists } = await import('../src/background/registry.ts');
  const lookups = t.mock.method(badgeLists, 'get');
  const report = (id: number, url: string, creatorId?: string) =>
    receive({ type: 'badge', blocked: 4, creatorId }, { ...sender, tab: { id, url } }, () => {});
  const check = async (expected: string) => {
    badges.length = 0;
    lookups.mock.resetCalls();
    report(31, 'https://www.twitch.tv/fixture999');
    report(32, 'https://kick.com/FIXTURE999');
    report(33, tab.url, creators.at(-1));
    report(34, tab.url, creators.at(-1)?.replace('A', 'a'));
    await settle();
    assert.deepEqual(badges, [expected, expected, expected, '4']);
    const indexes = lookups.mock.calls.map((call) => call.result);
    assert.equal(indexes.length, expected === '' ? 4 : 0);
    assert.ok(indexes.every((index) => index?.size === names.length));
    return indexes;
  };
  const original = await check('');
  assert.equal(
    await send({ type: 'toggle', platform: 'kick', option: 'kick-vod', checked: false }),
    true,
  );
  const switched = await check('');
  assert.equal(switched[1], original[1]);
  const change = { type: 'channel', platform: 'twitch', key: 'fixture999' };
  assert.equal(await send({ ...change, allowed: false }), true);
  assert.equal(await send({ ...change, allowed: true }), true);
  const replaced = await check('');
  assert.notEqual(replaced[0], original[0]);
  assert.equal(replaced[1], switched[1]);
  assert.equal(replaced[2], original[2]);
  const writes = t.mock.method(storage.local, 'set');
  writes.mock.mockImplementationOnce(async () => {
    throw new Error('write failed');
  });
  assert.equal(await send(defaults), false);
  const restored = await check('');
  assert.equal(restored[2], original[2]);
  assert.equal(await send(defaults), true);
  await check('4');
  assert.equal(await send(saved), true);
  await check('');
  assert.equal(await send(defaults), true);
});

test('a failed resume restores the cached pause, request allowance and expiry', async (t) => {
  const paused = { type: 'pause', platform: 'youtube', until: Date.now() + 60_000 };
  const resume = { ...paused, until: 0 };
  readCounters = async () => ({ channel: 'abcdef' });
  const state = async () => ((await send({ type: 'status', tabId: tab.id })) as TabStatus).state;
  assert.equal(await send(paused), true);
  assert.equal(await state(), 'paused');
  t.mock.method(
    storage.local,
    'set',
    async () => {
      throw new Error('write failed');
    },
    { times: 1 },
  );
  assert.equal(await send(resume), false);
  assert.equal(await state(), 'paused');
  assert.equal(alarm, paused.until);
  assert.deepEqual(conditions(), [{ initiatorDomains: ['youtube.com', 'youtube-nocookie.com'] }]);
  assert.equal(await send(resume), true);
  assert.equal(await state(), 'ready');
  assert.equal(alarm, undefined);
  assert.equal(rules.size, 0);
});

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

test('tabs without exceptions share one rule lookup between channel changes', async (t) => {
  const reads = t.mock.method(dnr, 'getSessionRules');
  const settings = await readSettings();
  settings.pausedUntil.twitch = UNTIL_RESUMED;
  await applyRequestPauses(settings);
  t.after(async () => applyRequestPauses(await readSettings()));
  const frames = Array.from({ length: 12 }, (_, index) => ({
    ...sender,
    url: index % 2 ? tab.url : 'https://player.twitch.tv/',
    frameId: index + 1,
    tab: { id: index + 10, url: 'https://example.org/' },
  }));
  const checkEmbeds = () => Promise.all(frames.map((frame) => setAllowance(frame, false)));
  await checkEmbeds();
  assert.equal(reads.mock.callCount(), 1);
  reads.mock.resetCalls();
  await Promise.all([setAllowance(sender, true), checkEmbeds(), setAllowance(sender, false)]);
  assert.equal(reads.mock.callCount(), 3);
  assert.deepEqual(conditions(), [{ initiatorDomains: ['twitch.tv'] }]);
});

test('a failed grant forces queued revocations to check the browser again', async (t) => {
  const reads = t.mock.method(dnr, 'getSessionRules');
  const fail = () => {
    throw new Error('write failed');
  };
  const checkRetry = async () => {
    reads.mock.resetCalls();
    const [granted] = await Promise.all([
      send({ type: 'channelRequests', allowed: true }, sender),
      setAllowance(sender, false),
    ]);
    assert.equal(granted, false);
    assert.equal(reads.mock.callCount(), 2);
    assert.equal(rules.size, 0);
  };
  await setAllowance(sender, false);
  t.mock.method(storage.session, 'set', fail, { times: 1 });
  await checkRetry();
  t.mock.method(dnr, 'updateSessionRules', fail, { times: 1 });
  await checkRetry();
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

test('concurrent embeds share owner writes up to each change in the tab rule', async (t) => {
  const reads = t.mock.method(dnr, 'getSessionRules');
  const loads = t.mock.method(storage.session, 'get');
  const saves = t.mock.method(storage.session, 'set');
  const updates = t.mock.method(dnr, 'updateSessionRules');
  const frames = Array.from({ length: 24 }, (_, index) => ({
    ...sender,
    frameId: index + 1,
    documentId: String(index),
    tab: { id: 7, url: 'https://example.org/' },
  }));
  await Promise.all(frames.map((frame) => setAllowance(frame, true)));
  assert.equal(updates.mock.callCount(), 1);
  assert.equal(rules.size, 1);
  for (const call of [reads, loads, saves]) assert.equal(call.mock.callCount(), 2);

  const replacement = { ...frames[0]!, documentId: 'next' };
  await Promise.all([
    setAllowance(replacement, true),
    ...frames.map((frame) => setAllowance(frame, false, true)),
  ]);
  assert.equal(updates.mock.callCount(), 1);
  assert.deepEqual(session.youtubeRequestOwners, [{ tabId: 7, frameId: 1, documentId: 'next' }]);
  for (const call of [reads, loads, saves]) assert.equal(call.mock.callCount(), 3);
  await setAllowance(replacement, false, true);
  assert.equal(rules.size, 0);
});

test('shared owner and rule writes report failures to the affected frame', async (t) => {
  const frame = { ...sender, frameId: 4, tab: { id: 7, url: 'https://example.org/' } };
  const other = { ...frame, frameId: 5 };
  const grant = () => Promise.all([setAllowance(frame, true), setAllowance(other, true)]);
  const leave = { type: 'channelRequests', allowed: false, leaving: true };
  const revoke = () => Promise.all([send(leave, frame), send(leave, other)]);
  const fail = () => {
    throw new Error('write failed');
  };
  await grant();
  t.mock.method(storage.session, 'set', fail, { times: 1 });
  assert.deepEqual(await revoke(), [false, true]);
  assert.equal(rules.size, 1);
  await setAllowance(frame, false, true);
  assert.equal(rules.size, 0);

  await grant();
  t.mock.method(dnr, 'updateSessionRules', fail, { times: 1 });
  assert.deepEqual(await revoke(), [true, false]);
  assert.equal(rules.size, 1);
  await setAllowance(other, false, true);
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

test('notification saves only query tabs for sites with blocking changes', async (t) => {
  const writes = t.mock.method(chrome.storage.local, 'set');
  const queries = t.mock.method(chrome.tabs, 'query');
  const counters = t.mock.method(chrome.tabs, 'sendMessage', () => new Promise(() => {}));
  const defaults = await readSettings();
  const settings = structuredClone(defaults);
  for (const site of [settings, settings.kick, settings.peacock, settings.youtube]) {
    site.indicator = true;
    assert.equal(await send(settings), true);
    assert.deepEqual(writes.mock.calls.at(-1)?.arguments, [settings]);
  }
  assert.equal(await send(settings), true);
  assert.equal(writes.mock.callCount(), 4);
  assert.equal(queries.mock.callCount(), 0);

  const youtube = { ...defaults.youtube, whitelist: ['UC' + 'A'.repeat(22)] };
  assert.equal(await send({ ...defaults, youtube }), true);
  await settle();
  assert.equal(queries.mock.callCount(), 1);
  assert.equal(counters.mock.callCount(), 1);
  assert.equal(counters.mock.calls[0]?.arguments[0], tab.id);
  assert.equal(await send(defaults), true);
});

test('a save clears allowed tabs together and waits for every clear but not frozen tabs', async (t) => {
  const defaults = await readSettings();
  const url = 'https://www.twitch.tv/fixture';
  t.mock.method(chrome.tabs, 'query', async () => [
    { id: 21, url },
    { id: 22, url },
    { id: 23, url },
    { id: 24, url: 'https://www.twitch.tv/other' },
  ]);
  const frozen = t.mock.method(chrome.tabs, 'sendMessage', () => new Promise(() => {}));
  const finish: (() => void)[] = [];
  const clears: chrome.action.BadgeTextDetails[] = [];
  t.mock.method(chrome.action, 'setBadgeText', async (badge: chrome.action.BadgeTextDetails) => {
    clears.push(badge);
    if (badge.tabId === 22) throw new Error('tab closed');
    await new Promise<void>((resolve) => finish.push(resolve));
  });
  const replies: unknown[] = [];
  receive({ ...defaults, whitelist: ['fixture'] }, popup, (value) => replies.push(value));
  await settle();
  assert.deepEqual(
    clears,
    [21, 22, 23].map((tabId) => ({ tabId, text: '' })),
  );
  assert.equal(frozen.mock.callCount(), 1);
  assert.equal(frozen.mock.calls[0]?.arguments[0], 24);
  finish[1]!();
  await settle();
  assert.deepEqual(replies, []);
  finish[0]!();
  await settle();
  assert.deepEqual(replies, [true]);
  assert.equal(await send(defaults), true);
});

test('clearing many allowed tabs preserves pending restores for active tabs', async (t) => {
  const defaults = await readSettings();
  const active = { id: 26, url: 'https://www.twitch.tv/other' };
  const allowed = Array.from({ length: 128 }, (_, index) => ({
    id: index + 100,
    url: 'https://www.twitch.tv/fixture',
  }));
  const tabs = t.mock.method(chrome.tabs, 'query', async () => [active, ...allowed]);
  t.mock.method(chrome.tabs, 'sendMessage', async () => ({ channel: 'other', blocked: 5 }));
  const writes = t.mock.method(chrome.action, 'setBadgeText');
  assert.equal(await send({ ...defaults, whitelist: ['fixture'] }), true);
  await settle();
  const restored = writes.mock.calls.find((call) => call.arguments[0].tabId === active.id);
  assert.equal(restored?.arguments[0].text, '5');
  tabs.mock.mockImplementation(async () => []);
  assert.equal(await send(defaults), true);
});

test('every responsive tab recovers its own badge after re-enable, even if a peer closes', async (t) => {
  const tabs = Array.from({ length: 101 }, (_, index) => ({
    id: 500 + index,
    url: 'https://www.twitch.tv/fixture',
  }));
  const counts = new Map<number, string>();
  t.mock.method(chrome.tabs, 'query', async () => tabs);
  t.mock.method(
    chrome.action,
    'setBadgeText',
    async ({ tabId, text }: { tabId: number; text: string }) => {
      counts.set(tabId, text);
    },
  );
  t.mock.method(chrome.tabs, 'sendMessage', async (id: number) => {
    if (id === 600) throw new Error('tab closed');
    return { channel: 'fixture', blocked: (id % 9) + 1 };
  });
  const power = { type: 'blocking', platform: 'twitch', on: false };
  assert.equal(await send(power), true);
  assert.deepEqual([...counts.values()], Array(tabs.length).fill(''));
  assert.equal(await send({ ...power, on: true }), true);
  await settle();
  for (const { id } of tabs) {
    assert.equal(counts.get(id), id === 600 ? '' : String((id % 9) + 1), `tab ${id}`);
  }
});

test('Twitch display-only mode keeps video badges clear across reports and status reads', async (t) => {
  const defaults = await readSettings();
  const current = { id: 27, url: 'https://www.twitch.tv/fixture' };
  t.mock.method(chrome.tabs, 'get', async () => current);
  t.mock.method(chrome.tabs, 'query', async () => [current]);
  t.mock.method(chrome.tabs, 'sendMessage', async () => ({ channel: 'fixture', blocked: 5 }));
  const report = () =>
    receive({ type: 'badge', blocked: 5 }, { ...sender, tab: current }, () => {});
  report();
  await settle();
  assert.equal(badges.at(-1), '5');
  assert.equal(await send({ ...defaults, stream: false, display: true }), true);
  await settle();
  assert.equal(badges.at(-1), '');
  report();
  await settle();
  assert.equal(badges.at(-1), '');
  const status = (await send({ type: 'status', tabId: current.id })) as TabStatus;
  assert.equal(status.state, 'off');
  assert.equal(badges.at(-1), '');
  assert.equal(await send(defaults), true);
  await settle();
  assert.equal(badges.at(-1), '5');
});

test('disabling invalidates late counters and keeps a newer report for the queued re-enable', async (t) => {
  const defaults = await readSettings();
  const current = { ...tab, id: 25 };
  t.mock.method(chrome.tabs, 'query', async () => [current]);
  let finishRead!: (value: object) => void;
  const counters = t.mock.method(
    chrome.tabs,
    'sendMessage',
    () => new Promise((resolve) => (finishRead = resolve)),
  );
  let finishClear!: () => void;
  const writes: string[] = [];
  t.mock.method(chrome.action, 'setBadgeText', async ({ text }: { text: string }) => {
    writes.push(text);
    if (writes.length === 1) await new Promise<void>((resolve) => (finishClear = resolve));
  });

  const status = send({ type: 'status', tabId: current.id, quick: true });
  await settle();
  const disable = send({ ...defaults, platforms: { ...defaults.platforms, youtube: false } });
  const enable = send(defaults);
  await settle();
  assert.equal(counters.mock.callCount(), 1);
  finishRead({ channel: 'abcdef', blocked: 2 });
  await status;
  receive({ type: 'badge', blocked: 7 }, { ...sender, tab: current }, () => {});
  await settle();
  assert.deepEqual(writes, ['', '']);
  finishClear();
  assert.deepEqual(await Promise.all([disable, enable]), [true, true]);
  assert.deepEqual(writes, ['', '', '7']);
});

test('popup switches merge with the latest queued save and write only their own key', async (t) => {
  const defaults = await readSettings();
  const kick = { ...defaults.kick, whitelist: ['fixture'] };
  const settings = { ...defaults, kick, whitelist: ['fixture'] };
  const writes = t.mock.method(chrome.storage.local, 'set');
  const queries = t.mock.method(chrome.tabs, 'query');
  const toggle = { type: 'toggle', platform: 'kick', option: 'kick-vod', checked: false };
  const notify = { ...toggle, platform: 'twitch', option: 'indicator', checked: true };
  const results = await Promise.all([
    send(settings),
    send(toggle),
    send({ ...toggle, option: 'kick-live' }),
    send({ ...toggle, option: 'kick-indicator', checked: true }),
    send(notify),
    send(notify),
  ]);
  assert.deepEqual(results, [true, true, true, false, true, true]);
  assert.deepEqual(
    writes.mock.calls.map(({ arguments: args }) => args[0]),
    [
      settings,
      { kick: { ...kick, vod: false } },
      { kick: { ...kick, vod: false, live: false } },
      { indicator: true },
    ],
  );
  assert.equal(queries.mock.callCount(), 4);
  assert.equal(await send(defaults), true);
});

test('only the popup can change known boolean switches', async (t) => {
  const writes = t.mock.method(chrome.storage.local, 'set');
  const toggle = { type: 'toggle', platform: 'twitch', option: 'indicator', checked: true };
  const reply = t.mock.fn();
  receive(toggle, sender, reply);
  receive(toggle, { ...popup, id: 'other' }, reply);
  for (const invalid of [
    { platform: '__proto__' },
    { option: 'constructor' },
    { option: 'whitelist' },
    { option: 'kick-live' },
    { checked: 1 },
    { totalBlocked: 100 },
  ]) {
    assert.equal(await send({ ...toggle, ...invalid }), false);
  }
  assert.equal(reply.mock.callCount(), 0);
  assert.equal(writes.mock.callCount(), 0);
});

test('site and global power merge queued edits and only write changed controls', async (t) => {
  const defaults = await readSettings();
  const kick = { ...defaults.kick, indicator: true, whitelist: ['fixture'] };
  const pausedUntil = { ...defaults.pausedUntil, kick: UNTIL_RESUMED, youtube: UNTIL_RESUMED };
  const initial = {
    ...defaults,
    kick: { ...kick, live: false, vod: false, endStream: false, banners: false },
    pausedUntil,
  };
  assert.equal(await send(initial), true);
  const writes = t.mock.method(chrome.storage.local, 'set');
  const queries = t.mock.method(chrome.tabs, 'query', async () => []);
  const channel = { type: 'channel', platform: 'twitch', key: 'fixture', allowed: true };
  const site = { type: 'blocking', platform: 'kick', on: true };
  const all = { type: 'blocking', platform: 'all', on: false };
  const off = { twitch: false, kick: false, youtube: false, peacock: false };
  const results = await Promise.all([
    send(channel),
    send({ type: 'toggle', platform: 'twitch', option: 'display', checked: false }),
    send(all),
    send(site),
    send(site),
    send({ ...all, on: true }),
    send(channel),
  ]);
  assert.deepEqual(results, [true, true, true, true, true, true, true]);
  assert.deepEqual(
    writes.mock.calls.map(({ arguments: args }) => args[0]),
    [
      { whitelist: [channel.key] },
      { display: false },
      { platforms: off },
      { platforms: { ...off, kick: true }, kick, pausedUntil: { ...pausedUntil, kick: 0 } },
      { platforms: defaults.platforms, pausedUntil: defaults.pausedUntil },
    ],
  );
  assert.equal(queries.mock.callCount(), 10);
  assert.equal(await send(defaults), true);
});

test('failed power writes roll back the plan and retry the full repair once', async (t) => {
  const defaults = await readSettings();
  await import(new URL('../src/background/background.ts?power', import.meta.url).href);
  t.mock.method(storage.local, 'get', async () => ({ ...defaults, whitelist: [false] }));
  const writes = t.mock.method(chrome.storage.local, 'set');
  writes.mock.mockImplementationOnce(async () => {
    throw new Error('write failed');
  });
  const plans = t.mock.method(chrome.declarativeNetRequest, 'updateEnabledRulesets');
  const site = { type: 'blocking', platform: 'twitch', on: false };
  assert.deepEqual(await Promise.all([send(site), send(site), send({ ...site, on: true })]), [
    false,
    true,
    true,
  ]);
  const repaired = { ...defaults, platforms: { ...defaults.platforms, twitch: false } };
  assert.deepEqual(
    writes.mock.calls.map(({ arguments: args }) => args[0]),
    [repaired, repaired, { platforms: defaults.platforms }],
  );
  assert.deepEqual(
    plans.mock.calls.map(({ arguments: args }) => args[0].enableRulesetIds?.includes('display')),
    [false, true, false, true],
  );
});

test('only the popup can set power for a known site or all sites', async (t) => {
  const writes = t.mock.method(chrome.storage.local, 'set');
  const power = { type: 'blocking', platform: 'all', on: false };
  const reply = t.mock.fn();
  receive(power, sender, reply);
  receive(power, { ...popup, id: 'other' }, reply);
  for (const invalid of [
    { platform: '__proto__' },
    { platform: undefined },
    { on: 0 },
    { on: 'false' },
    { platform: 'twitch', key: 'fixture' },
    { whitelist: [] },
  ]) {
    assert.equal(await send({ ...power, ...invalid }), false);
  }
  await settle();
  assert.equal(reply.mock.callCount(), 0);
  assert.equal(writes.mock.callCount(), 0);
});

test('channel changes merge queued edits and retry failed writes without replacing other keys', async (t) => {
  const defaults = await readSettings();
  const writes = t.mock.method(chrome.storage.local, 'set');
  writes.mock.mockImplementationOnce(async () => {
    throw new Error('write failed');
  });
  const twitch = { type: 'channel', platform: 'twitch', key: 'first', allowed: true };
  const kick = { ...twitch, platform: 'kick', key: 'with-dash' };
  const youtube = { ...twitch, platform: 'youtube', key: 'UC' + 'aB'.repeat(11) };
  const results = await Promise.all([
    send(twitch),
    send(twitch),
    send({ ...twitch, key: 'second' }),
    send({ type: 'toggle', platform: 'kick', option: 'kick-vod', checked: false }),
    send(kick),
    send(youtube),
    send({ ...twitch, allowed: false }),
    send({ ...twitch, allowed: false }),
  ]);
  assert.deepEqual(results, [false, true, true, true, true, true, true, true]);
  const options = { ...defaults.kick, vod: false };
  assert.deepEqual(
    writes.mock.calls.map(({ arguments: args }) => args[0]),
    [
      { whitelist: ['first'] },
      { whitelist: ['first'] },
      { whitelist: ['first', 'second'] },
      { kick: options },
      { kick: { ...options, whitelist: [kick.key] } },
      { youtube: { ...defaults.youtube, whitelist: [youtube.key] } },
      { whitelist: ['second'] },
    ],
  );
  assert.equal(await send(defaults), true);
});

test('only the popup can change a valid channel on an active unpaused site', async (t) => {
  const defaults = await readSettings();
  const writes = t.mock.method(chrome.storage.local, 'set');
  const channel = { type: 'channel', platform: 'twitch', key: 'fixture', allowed: true };
  const reply = t.mock.fn();
  receive(channel, sender, reply);
  receive(channel, { ...popup, id: 'other' }, reply);
  for (const invalid of [
    { platform: '__proto__' },
    { platform: 'peacock' },
    { platform: 'youtube', key: 'video123' },
    { platform: 'kick', key: '@fixture' },
    { platform: 'kick', key: 'k'.repeat(101) },
    { key: 'Upper' },
    { key: 't'.repeat(26) },
    { key: ['fixture'] },
    { allowed: 1 },
    { stream: false },
  ]) {
    assert.equal(await send({ ...channel, ...invalid }), false);
  }
  assert.equal(reply.mock.callCount(), 0);
  assert.equal(writes.mock.callCount(), 0);
  const pause = { type: 'pause', platform: 'twitch', until: UNTIL_RESUMED };
  const off = { ...defaults, display: false, stream: false };
  assert.deepEqual(await Promise.all([send(pause), send(channel), send(off), send(channel)]), [
    true,
    false,
    true,
    false,
  ]);
  assert.equal(writes.mock.callCount(), 2);
  assert.equal(await send(defaults), true);
});

test('queued pauses merge with other popup edits and refresh only the selected site', async (t) => {
  const defaults = await readSettings();
  const writes = t.mock.method(chrome.storage.local, 'set');
  const queries = t.mock.method(chrome.tabs, 'query');
  const twitch = { type: 'pause', platform: 'twitch', until: Date.now() + 60_000 };
  const kick = { type: 'pause', platform: 'kick', until: UNTIL_RESUMED };
  const resume = { ...twitch, until: 0 };
  const results = await Promise.all([
    send(twitch),
    send({ type: 'toggle', platform: 'twitch', option: 'indicator', checked: true }),
    send(kick),
    send(resume),
    send(resume),
  ]);
  assert.deepEqual(results, [true, true, true, true, true]);
  assert.deepEqual(
    writes.mock.calls.map(({ arguments: args }) => args[0]),
    [
      { pausedUntil: { ...defaults.pausedUntil, twitch: twitch.until } },
      { indicator: true },
      { pausedUntil: { ...defaults.pausedUntil, twitch: twitch.until, kick: kick.until } },
      { pausedUntil: { ...defaults.pausedUntil, kick: kick.until } },
    ],
  );
  assert.deepEqual(
    queries.mock.calls.map(({ arguments: args }) => args[0]?.url),
    [['https://*.twitch.tv/*'], ['https://*.kick.com/*'], ['https://*.twitch.tv/*']],
  );
  assert.equal(await send(defaults), true);
});

test('only the popup can pause an active platform for a valid duration', async (t) => {
  const defaults = await readSettings();
  const writes = t.mock.method(chrome.storage.local, 'set');
  const pause = { type: 'pause', platform: 'twitch', until: UNTIL_RESUMED };
  const reply = t.mock.fn();
  receive(pause, sender, reply);
  receive(pause, { ...popup, id: 'other' }, reply);
  for (const invalid of [
    { platform: '__proto__' },
    { until: '0' },
    { until: Date.now() - 1 },
    { until: Date.now() + 30_000.5 },
    { until: Date.now() + 3_700_000 },
    { stream: false },
  ]) {
    assert.equal(await send({ ...pause, ...invalid }), false);
  }
  assert.equal(reply.mock.callCount(), 0);
  assert.equal(writes.mock.callCount(), 0);
  const off = { ...defaults, display: false, stream: false };
  assert.deepEqual(await Promise.all([send(off), send(pause)]), [true, false]);
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(await send(defaults), true);
});

test('a pause retries a failed storage repair before resuming small writes', async (t) => {
  const defaults = await readSettings();
  await import(new URL('../src/background/background.ts?corrupt', import.meta.url).href);
  t.mock.method(storage.local, 'get', async () => ({ ...defaults, whitelist: [false] }));
  const writes = t.mock.method(chrome.storage.local, 'set');
  writes.mock.mockImplementationOnce(async () => {
    throw new Error('write failed');
  });
  const toggle = { type: 'toggle', platform: 'twitch', option: 'indicator', checked: true };
  const pause = { type: 'pause', platform: 'kick', until: UNTIL_RESUMED };
  assert.equal(await send(toggle), false);
  assert.equal(await send(pause), true);
  assert.equal(await send({ ...pause, until: 0 }), true);
  assert.equal(await send(toggle), true);
  assert.equal(await send({ ...toggle, checked: false }), true);
  assert.deepEqual(
    writes.mock.calls.map(({ arguments: args }) => args[0]),
    [
      { ...defaults, indicator: true },
      { ...defaults, pausedUntil: { ...defaults.pausedUntil, kick: pause.until } },
      { pausedUntil: defaults.pausedUntil },
      { indicator: true },
      { indicator: false },
    ],
  );
});

test('late counters cannot replace a newer badge in the privacy-domain tab cache', async () => {
  const pending: ((value: object) => void)[] = [];
  const requests: unknown[] = [];
  readCounters = (message) => {
    requests.push(message);
    return new Promise((resolve) => pending.push(resolve));
  };
  const stale = send({ type: 'status', tabId: tab.id });
  await settle();
  receive({ type: 'badge', blocked: 7, state: 'ready' }, sender, () => {});
  pending.shift()!({ channel: 'abcdef', blocked: 2, displayName: 'Fixture' });
  await stale;
  assert.equal(badges.at(-1), '7');
  const settings = await readSettings();
  const paused = { ...settings.pausedUntil, youtube: UNTIL_RESUMED };
  assert.equal(await send({ ...settings, pausedUntil: paused }), true);
  await settle();
  assert.equal(badges.at(-1), '');
  assert.equal(await send(settings), true);
  await settle();
  assert.equal(badges.at(-1), '7');
  assert.deepEqual(requests.slice(1), [
    { type: 'counters', badgeOnly: true },
    { type: 'counters', badgeOnly: true },
  ]);
  pending[1]!({ channel: 'abcdef', blocked: 8 });
  await settle();
  pending[0]!({ channel: 'abcdef', blocked: 3 });
  await settle();
  assert.equal(badges.at(-1), '8');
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

test('a page skips unrelated lists on reads, saves and restores', async (t) => {
  const { createSettingsWatcher } = await import('../src/shared/bridge.ts');
  const page = Object.assign(new EventTarget(), { clearTimeout });
  installGlobals(t, { window: page, document: { documentElement: { toggleAttribute() {} } } });
  const unrelated = {
    get whitelist() {
      return assert.fail('Peacock inspected a Kick list');
    },
  };
  let saved = { live: false, vod: true };
  const reads = t.mock.method(storage.local, 'get', async () => ({
    peacock: saved,
    kick: unrelated,
  }));
  const updates: boolean[][] = [];
  const watcher = createSettingsWatcher(
    'peacock',
    ({ peacock, platforms }, paused) => {
      updates.push([peacock.live, peacock.vod, platforms.peacock, paused]);
    },
    () => {},
  );
  changed({ blockedByPlatform: { newValue: {} } }, 'local');
  await settle();
  assert.deepEqual(reads.mock.calls[0]?.arguments[0], ['platforms', 'pausedUntil', 'peacock']);
  changed({ indicator: { newValue: true }, kick: { newValue: unrelated } }, 'local');
  changed({ totalBlocked: { newValue: 1 }, timeSavedByPlatform: { newValue: {} } }, 'local');
  changed({ peacock: { newValue: {} } }, 'sync');
  changed({ platforms: { newValue: { twitch: false } } }, 'local');
  assert.deepEqual(updates, [[false, true, true, false]]);
  watcher.pushCached();
  assert.deepEqual(updates[1], [false, true, true, false]);
  changed(
    {
      kick: { newValue: unrelated },
      platforms: { newValue: { peacock: false } },
      pausedUntil: { newValue: { peacock: UNTIL_RESUMED } },
    },
    'local',
  );
  assert.deepEqual(updates.at(-1), [false, true, false, true]);
  assert.equal(reads.mock.callCount(), 1);
  saved = { live: true, vod: false };
  page.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  await settle();
  watcher.pushCached();
  assert.deepEqual(updates.slice(-2), [
    [true, false, true, false],
    [true, false, true, false],
  ]);
  assert.equal(reads.mock.callCount(), 2);
});

test('pages validate their own lists and recover defaults on malformed or removed settings', async (t) => {
  const { createSettingsWatcher } = await import('../src/shared/bridge.ts');
  installGlobals(t, {
    window: Object.assign(new EventTarget(), { clearTimeout }),
    document: { documentElement: { toggleAttribute() {} } },
  });
  let saved: object = {};
  t.mock.method(storage.local, 'get', async () => saved);
  for (const id of ['twitch', 'kick', 'youtube'] as const) {
    const key = id === 'twitch' ? 'whitelist' : id;
    const option = (whitelist: unknown[]) => (id === 'twitch' ? whitelist : { whitelist });
    const entry = id === 'youtube' ? 'UC' + 'A'.repeat(22) : 'Fixture';
    const lists: string[][] = [];
    const watcher = createSettingsWatcher(
      id,
      (settings) => lists.push(id === 'twitch' ? settings.whitelist : settings[id].whitelist),
      () => {},
    );
    await settle();
    for (const invalid of [option(['bad value']), undefined]) {
      changed({ [key]: { newValue: option([entry, entry]) } }, 'local');
      changed({ peacock: { newValue: { live: false } } }, 'local');
      watcher.pushCached();
      saved = invalid === undefined ? {} : { [key]: invalid };
      changed({ [key]: invalid === undefined ? {} : { newValue: invalid } }, 'local');
      await settle();
    }
    const valid = [id === 'youtube' ? entry : 'fixture'];
    assert.deepEqual(lists, [[], valid, valid, [], valid, valid, []]);
  }
});

test('tab status keeps only a valid saved time', async () => {
  for (const [savedSec, expected] of [
    [28.4, 28.4],
    [-5, undefined],
    ['28.4', undefined],
    [1827.5678, 1827.568],
  ] as const) {
    readCounters = async () => ({ channel: 'abcdef', state: 'ready', blocked: 1, savedSec });
    const current = (await send({ type: 'status', tabId: tab.id, quick: true })) as TabStatus;
    assert.equal(current.savedSec, expected);
  }
});

test('a quick tab status never waits for a lookup', { timeout: 5_000 }, async (t) => {
  const kick = { id: 9, url: 'https://kick.com/demo' };
  const video = { ...tab, title: 'Video title - YouTube' };
  const profile = {
    kick: {
      id: 1,
      user_id: 2,
      slug: 'demo',
      user: { username: 'DemoName', profile_pic: '/images/user/a.webp' },
    },
    video: { author_name: 'Creator' },
  };
  const lookups: ((response: Response) => void)[] = [];
  t.mock.method(
    globalThis,
    'fetch',
    () => new Promise<Response>((resolve) => lookups.push(resolve)),
  );
  const asked: unknown[] = [];
  for (const [open, answer, counters, before, after] of [
    [kick, profile.kick, { channel: 'demo', blocked: 2 }, undefined, 'DemoName'],
    // A tab opened before the addon has no content script to answer.
    [video, profile.video, undefined, 'Video title', 'Creator'],
  ] as const) {
    t.mock.method(chrome.tabs, 'get', async () => open);
    readCounters = async (message) => {
      asked.push(message);
      return counters;
    };
    const ask = async (quick?: boolean) =>
      (await send({ type: 'status', tabId: open.id, quick })) as TabStatus;
    lookups.length = asked.length = 0;

    const quick = await ask(true);
    assert.equal(quick.state, 'ready');
    assert.equal(quick.blocked, counters?.blocked ?? 0);
    assert.equal(quick.displayName, before);
    assert.equal(quick.profilePending, true);
    assert.equal(lookups.length, 0);

    const full = Promise.all([ask(), ask(false)]);
    await settle();
    assert.equal((await ask(true)).profilePending, true);
    assert.equal(lookups.length, 1);
    lookups[0]!(Response.json(answer));
    for (const status of await full) {
      assert.equal(status.displayName, after);
      assert.equal(status.profilePending, undefined);
    }

    // Once known, the first answer has it.
    const known = await ask(true);
    assert.equal(known.displayName, after);
    assert.equal(known.profilePending, undefined);
    assert.equal(lookups.length, 1);
    assert.deepEqual(
      asked,
      [true, false, false, true, true].map((quick) => ({ type: 'counters', quick })),
    );
  }
});

test('a quick tab status says when the page itself is still looking', async (t) => {
  t.mock.method(chrome.tabs, 'get', async () => ({ id: 9, url: 'https://www.twitch.tv/demo' }));
  const flag = async (counters: object, quick = true) => {
    readCounters = async () => ({ channel: 'demo', ...counters });
    const status = (await send({ type: 'status', tabId: 9, quick })) as TabStatus;
    assert.equal(status.state, 'ready');
    return status.profilePending;
  };
  assert.equal(await flag({ profilePending: true }), true);
  assert.equal(await flag({ profilePending: true }, false), undefined);
  // Pages opened before an update wait for the lookup themselves and send no such flag.
  assert.equal(await flag({ displayName: 'Demo' }), undefined);
  assert.equal(await flag({ profilePending: 'yes' }), undefined);
  // An answer about another channel says nothing about this one.
  assert.equal(await flag({ channel: 'other', profilePending: true }), undefined);
});

test('badge reports batch blocked counts and validated time saved into storage', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const writes: Record<string, unknown>[] = [];
  t.mock.method(storage.local, 'set', async (values: Record<string, unknown>) => {
    writes.push(structuredClone(values));
  });

  receive(
    { type: 'badge', blocked: 0, delta: 1, savedSec: 15.25, state: 'ready' },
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
