import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test, { type TestContext } from 'node:test';
import { installGlobals, MockXhr } from './browser.ts';

const PLAYER = 'https://www.youtube.com/youtubei/v1/player';
const WATCH = 'https://www.youtube.com/youtubei/v1/get_watch';
const AD = 'https://www.youtube.com/pagead/adview';
const RAW = '{"adSlots":[{"adSlotRenderer":{}}],"ok":true}';
const ACTIVE = { video: true, banners: true, paused: false, whitelist: [] };
const PAUSED = { ...ACTIVE, paused: true };

async function fixture(t: TestContext) {
  const location = new URL('https://www.youtube.com/live_chat');
  const activities: unknown[] = [];
  const timeSaved: unknown[] = [];
  const profiles: unknown[] = [];
  const network = { body: RAW as BodyInit, redirected: false, finalUrl: '' };
  let deliver: (event: object) => void;
  class RealmResponse extends Response {
    override clone(): Response {
      // Node returns a base Response, whereas browser clones stay in their original realm.
      return Object.setPrototypeOf(super.clone(), RealmResponse.prototype);
    }
  }
  class RealmXhr extends MockXhr {}
  const realm = {
    Event,
    ProgressEvent: Event,
    Request,
    Headers,
    DOMException,
    TransformStream,
    Response: RealmResponse,
    XMLHttpRequest: RealmXhr,
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    Promise: class extends Promise<unknown> {},
    ytInitialData: undefined as unknown,
    ytInitialPlayerResponse: undefined as unknown,
    addEventListener(type: string, listener: (event: object) => void) {
      if (type === 'message') deliver = listener;
    },
    postMessage(message: {
      youtubeAdblockerActivity?: unknown;
      youtubeAdblockerTimeSaved?: unknown;
      youtubeAdblockerProfile?: unknown;
    }) {
      if (message.youtubeAdblockerActivity) activities.push(message.youtubeAdblockerActivity);
      if (message.youtubeAdblockerTimeSaved) timeSaved.push(message.youtubeAdblockerTimeSaved);
      if (message.youtubeAdblockerProfile) profiles.push(message.youtubeAdblockerProfile);
    },
    async fetch(url: string) {
      return Object.defineProperties(new RealmResponse(network.body), {
        url: { value: network.finalUrl || new URL(url, location).href },
        redirected: { value: network.redirected },
      });
    },
  };
  class MockNode {
    appendChild() {}
    insertBefore() {}
  }
  installGlobals(t, { window: realm, location, Node: MockNode, XMLHttpRequest: RealmXhr });

  // A live chat frame installs all page hooks except the independently tested DOM shield.
  await import('../src/platforms/YouTube/content/page.ts?' + encodeURIComponent(t.name));
  const message = (data: unknown, origin = location.origin) =>
    deliver({ source: realm, origin, data });
  let revision = 0;
  const configure = (settings: unknown) =>
    message({
      youtubeAdblockerSettings:
        settings && typeof settings === 'object' && !Array.isArray(settings)
          ? { revision: ++revision, ...settings }
          : settings,
    });
  return {
    realm,
    activities,
    timeSaved,
    profiles,
    network,
    configure,
    message,
    xhr: new RealmXhr(),
  };
}

test('YouTube leaves direct chat and logging fetch bodies unread until the page consumes them', async (t) => {
  const { realm, network, activities } = await fixture(t);
  t.mock.method(performance, 'now', () => 100);
  const clone = t.mock.method(realm.Response.prototype, 'clone');
  const raw = '{"continuationContents":{"items":[{"adSlotRenderer":{}},{"ok":true}]}}';
  const clean = { continuationContents: { items: [{ ok: true }] } };
  for (const path of ['live_chat/get_live_chat', 'live_chat/get_live_chat_replay', 'log_event']) {
    const url = '/youtubei/v1/' + path + '?prettyPrint=false';
    let reads = 0;
    network.body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          reads++;
          controller.enqueue(new TextEncoder().encode(raw));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const response = await realm.fetch(url);
    assert.equal(reads, 0);
    assert.equal(response.body, network.body);
    assert.deepEqual(realm.JSON.parse(await response.text()), clean);
    assert.equal(reads, 1);
    network.body = RAW;
    assert.deepEqual(await (await realm.fetch(url)).json(), { ok: true });
  }
  assert.equal(clone.mock.callCount(), 0);
  assert.deepEqual(activities, [
    { id: 'youtube', source: 'banners', state: 'blocking' },
    { id: 'youtube', source: 'video', state: 'blocking' },
  ]);
});

test('YouTube still inspects lookalike API paths, redirects and player fetches', async (t) => {
  const { realm, network } = await fixture(t);
  const chat = 'https://www.youtube.com/youtubei/v1/live_chat/get_live_chat';
  for (const url of [
    chat + '_player',
    chat + '/player',
    '/youtubei/v1/log_event_extra',
    '/youtubei/v1/renamed?target=' + chat,
  ]) {
    assert.equal(await (await realm.fetch(url)).text(), '{"ok":true}');
  }
  network.finalUrl = PLAYER;
  assert.equal(await (await realm.fetch(chat)).text(), '{"ok":true}');
  network.finalUrl = 'https://example.org/youtubei/v1/log_event';
  assert.equal(await (await realm.fetch(chat)).text(), '{"ok":true}');
  network.finalUrl = 'data:application/json,{}';
  assert.equal(await (await realm.fetch(PLAYER)).text(), RAW);
  network.finalUrl = chat;
  assert.equal(await (await realm.fetch(PLAYER)).text(), '{"ok":true}');
  network.redirected = true;
  assert.equal(await (await realm.fetch(chat)).text(), '{"ok":true}');
});

test('YouTube JSON.parse prunes feed ads without scanning the text for a player profile', async (t) => {
  const { realm, profiles } = await fixture(t);
  const item = { videoDetails: { videoId: 'abcDEF12345', author: 'Fixture' } };
  const raw = JSON.stringify({ contents: [item, { adSlotRenderer: {} }] });
  const includes = t.mock.method(String.prototype, 'includes');
  const parsed = realm.JSON.parse(raw);
  includes.mock.restore();
  assert.equal(
    includes.mock.calls.some((call) => call.this === raw),
    false,
  );
  assert.deepEqual(parsed, { contents: [item] });
  assert.deepEqual(profiles, []);
});

test('YouTube JSON.parse reports direct, nested, prefetched and batched player profiles', async (t) => {
  const { realm, profiles } = await fixture(t);
  const videoDetails = { videoId: 'abcDEF12345', author: 'Fixture' };
  const playerResponse = { videoDetails };
  const profile = { id: videoDetails.videoId, displayName: videoDetails.author };
  for (const payload of [
    playerResponse,
    { playerResponse },
    { endpoint: { watchEndpoint: { unserializedPrefetchData: { playerResponse } } } },
    [{ contents: [] }, { playerResponse }],
  ]) {
    assert.deepEqual(realm.JSON.parse(JSON.stringify(payload)), payload);
    assert.deepEqual(profiles.splice(0), [profile]);
  }

  const escaped = JSON.stringify(playerResponse).replace('videoDetails', '\\u0076ideoDetails');
  assert.deepEqual(realm.JSON.parse(escaped), playerResponse);
  assert.deepEqual(profiles, []);

  const revived = new Proxy(playerResponse, { has: () => false });
  realm.JSON.parse(JSON.stringify(playerResponse), (key, value: unknown) =>
    key === '' ? revived : value,
  );
  assert.deepEqual(profiles, [profile]);
});

test('YouTube ignores malformed settings while paused and deduplicates interleaved sources', async (t) => {
  const { realm, activities, timeSaved, configure, message } = await fixture(t);
  t.mock.method(performance, 'now', () => 100);
  configure(PAUSED);
  message('unrelated');
  message({ youtubeAdblockerSettings: { ...ACTIVE, revision: 2 } }, 'https://example.org');
  assert.equal(await (await realm.fetch(AD)).text(), RAW);
  for (const invalid of [
    null,
    [],
    { paused: false },
    { video: true, banners: true },
    { ...ACTIVE, video: 1 },
    { ...ACTIVE, whitelist: ['wrong'] },
  ]) {
    configure(invalid);
    assert.equal(await (await realm.fetch(AD)).text(), RAW);
  }
  assert.deepEqual(activities, []);
  configure(ACTIVE);
  assert.equal(await (await realm.fetch(PLAYER)).text(), '{"ok":true}');
  realm.JSON.parse('{"contents":[{"adSlotRenderer":{}}]}');
  assert.equal(await (await realm.fetch(AD)).text(), '');
  // A known ad duration arriving within the 2.5s dedup window still reports saved time once,
  // and a repeated response for the same video+ad does not double-count.
  const adPayload = () => ({
    videoDetails: { videoId: 'vid1' },
    adPlacements: [{ instreamVideoAdRenderer: { externalVideoId: 'ad1', lengthSeconds: '15' } }],
  });
  realm.ytInitialPlayerResponse = adPayload();
  realm.ytInitialPlayerResponse = adPayload();
  assert.deepEqual(activities, [
    { id: 'youtube', source: 'video', state: 'blocking' },
    { id: 'youtube', source: 'banners', state: 'blocking' },
  ]);
  assert.deepEqual(timeSaved, [{ id: 'youtube', source: 'video', savedSec: 15 }]);
});

test('YouTube resumes with the matching creator list and rejects stale controls after removal', async (t) => {
  const { realm, configure, network, message } = await fixture(t);
  const creator = 'UC' + 'a'.repeat(22);
  const videoDetails = { videoId: 'abcDEF12345', channelId: creator };
  network.body = JSON.stringify({ ...JSON.parse(RAW), videoDetails });
  const player = async () => (await realm.fetch(PLAYER)).json();
  const controls = { paused: true, video: true, banners: true, reuseWhitelist: 1 };
  configure({ ...ACTIVE, whitelist: [creator] });
  configure(controls);
  assert.equal(await (await realm.fetch(AD)).text(), network.body);
  configure({ ...controls, paused: false });
  assert.equal(await (await realm.fetch(AD)).text(), '');
  assert.deepEqual(await player(), JSON.parse(network.body));
  configure(ACTIVE);
  message({ youtubeAdblockerSettings: { ...controls, revision: 2 } });
  message({ youtubeAdblockerSettings: { ...controls, revision: 5 } });
  assert.deepEqual(await player(), { ok: true, videoDetails });
});

test('YouTube banners alone leave midroll and ad playback fetch and XHR requests intact', async (t) => {
  const { realm, xhr, configure, activities } = await fixture(t);
  for (const url of [
    'https://www.youtube.com/get_midroll_info?x=1',
    'https://demo.googlevideo.com/initplayback?oad=1',
  ]) {
    xhr.open('GET', url);
    configure({ ...ACTIVE, video: false });
    assert.equal(await (await realm.fetch(url)).text(), RAW);
    xhr.send();
    assert.equal(xhr.readyState, 1);
    xhr.finish(RAW);
    assert.equal(xhr.response, RAW);
  }
  assert.deepEqual(activities, []);
  assert.equal(await (await realm.fetch(AD)).text(), '');
  configure({ ...ACTIVE, banners: false });
  assert.equal(await (await realm.fetch('https://www.youtube.com/get_midroll_info')).text(), '');
  xhr.open('GET', 'https://demo.googlevideo.com/initplayback?oad=1');
  xhr.send();
  assert.equal(xhr.response, '');
  assert.equal(xhr.sends, 2);
});

test('YouTube mixed player and feed responses respect creator and video policy at every hook', async (t) => {
  const { realm, xhr, configure, network, activities } = await fixture(t);
  const creator = 'UC' + 'a'.repeat(22);
  const playerResponse = {
    ...JSON.parse(RAW),
    videoDetails: { videoId: 'abcDEF12345', channelId: creator },
  };
  const clean = { playerResponse, contents: [{ videoRenderer: {} }] };
  const mixed = { playerResponse, contents: [{ adSlotRenderer: {} }, ...clean.contents] };
  const raw = JSON.stringify(mixed);
  network.body = raw;
  for (const settings of [
    { ...ACTIVE, video: false },
    { ...ACTIVE, whitelist: [creator] },
  ]) {
    configure(settings);
    realm.ytInitialData = structuredClone(mixed);
    realm.ytInitialPlayerResponse = structuredClone(mixed);
    assert.deepEqual(realm.ytInitialData, clean);
    assert.deepEqual(realm.ytInitialPlayerResponse, clean);
    assert.deepEqual(realm.JSON.parse(raw), clean);
    assert.equal(await (await realm.fetch(PLAYER)).text(), raw);
    assert.deepEqual(await (await realm.fetch(PLAYER)).json(), clean);
    for (const type of ['text', 'json'] as const) {
      xhr.open('GET', PLAYER);
      xhr.responseType = type;
      xhr.send();
      xhr.finish(raw);
      assert.deepEqual(type === 'json' ? xhr.response : realm.JSON.parse(xhr.responseText), clean);
    }
  }
  assert.deepEqual(activities, [{ id: 'youtube', source: 'banners', state: 'blocking' }]);
});

test('YouTube watch clones retain network metadata, feed filtering and profile reporting', async (t) => {
  const { realm, network, profiles } = await fixture(t);
  const videoDetails = { videoId: 'abcDEF12345', author: 'Fixture' };
  const contents = [{ videoRenderer: {} }];
  network.body = JSON.stringify([
    { playerResponse: { videoDetails, adSlots: [{}] } },
    { contents: [{ adSlotRenderer: {} }, ...contents] },
  ]);
  network.redirected = true;
  const response = await realm.fetch(WATCH);
  const clone = response.clone();
  for (const copy of [clone.clone(), clone, response]) {
    assert.equal(copy.url, WATCH);
    assert.equal(copy.redirected, true);
    assert.deepEqual(await copy.json(), [{ playerResponse: { videoDetails } }, { contents }]);
    assert.deepEqual(profiles.splice(0), [{ id: videoDetails.videoId, displayName: 'Fixture' }]);
    assert.throws(() => copy.clone(), TypeError);
  }
});

test('YouTube rechecks pause at fetch completion, JSON decode, each watch object and XHR completion', async (t) => {
  const { realm, configure, network, activities, xhr } = await fixture(t);
  const pending = realm.fetch(PLAYER);
  configure(PAUSED);
  assert.equal(await (await pending).text(), RAW);

  configure(ACTIVE);
  const json = (await realm.fetch('https://www.youtube.com/cached')).json();
  configure(PAUSED);
  assert.deepEqual(await json, JSON.parse(RAW));

  configure(ACTIVE);
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  network.body = stream.readable;
  const writer = stream.writable.getWriter();
  const response = await realm.fetch(WATCH);
  const reader = response.body!.getReader();
  const bytes = new TextEncoder();
  void writer.write(bytes.encode('[{"ok":true},'));
  const decoder = new TextDecoder();
  let text = decoder.decode((await reader.read()).value);
  assert.ok(text.startsWith('['));
  configure(PAUSED);
  void writer.write(bytes.encode(RAW + ']'));
  void writer.close();
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    text += decoder.decode(part.value);
  }
  assert.equal(text, '[{"ok":true},' + RAW + ']');

  configure(ACTIVE);
  xhr.open('GET', PLAYER);
  xhr.send();
  configure(PAUSED);
  xhr.finish(RAW);
  assert.equal(xhr.response, RAW);
  assert.deepEqual(activities, []);
});

test('YouTube XHR rewrites expire on reopen and pending listeners detach on reuse or abort', async (t) => {
  const { xhr } = await fixture(t);
  const listeners = () => getEventListeners(xhr, 'readystatechange').length;
  xhr.open('GET', PLAYER);
  xhr.send();
  assert.equal(listeners(), 1);
  xhr.finish(RAW);
  assert.equal(listeners(), 0);
  assert.equal(xhr.responseText, '{"ok":true}');
  assert.equal(xhr.response, xhr.responseText);
  xhr.open('GET', PLAYER);
  assert.equal(xhr.responseText, '');
  xhr.send();
  assert.equal(listeners(), 1);
  xhr.open('GET', 'https://www.youtube.com/other');
  assert.equal(listeners(), 0);
  xhr.send();
  xhr.finish(RAW);
  assert.equal(xhr.response, RAW);
  xhr.open('GET', PLAYER);
  xhr.send();
  xhr.abort();
  assert.equal(listeners(), 0);
});

test('YouTube leaves a non-configurable XHR response to the browser', async (t) => {
  const { xhr, activities } = await fixture(t);
  const events = xhr.trackEvents();
  xhr.open('GET', AD);
  Object.defineProperty(xhr, 'responseText', { value: 'locked' });
  xhr.send();
  await Promise.resolve();
  assert.equal(xhr.sends, 1);
  assert.equal(Object.hasOwn(xhr, 'response'), false);
  assert.deepEqual(events, []);
  assert.deepEqual(activities, []);
});

test('YouTube blocked XHR events stop on reopen or abort, including from a handler', async (t) => {
  const { xhr, configure } = await fixture(t);
  const events = xhr.trackEvents();
  xhr.open('GET', AD);
  xhr.send();
  assert.equal(xhr.status, 200);
  assert.equal(xhr.responseText, '');
  await Promise.resolve();
  assert.deepEqual(events.splice(0), ['readystatechange', 'load', 'loadend']);
  xhr.open('GET', AD);
  xhr.send();
  xhr.abort();
  assert.equal(xhr.readyState, 0);
  assert.equal(xhr.status, 0);
  await Promise.resolve();
  assert.deepEqual(events, []);
  xhr.open('GET', AD);
  xhr.send();
  xhr.open('GET', PLAYER);
  assert.equal(xhr.readyState, 1);
  await Promise.resolve();
  assert.deepEqual(events, []);
  xhr.open('GET', AD);
  xhr.addEventListener('readystatechange', () => xhr.open('GET', AD), { once: true });
  xhr.send();
  await Promise.resolve();
  assert.deepEqual(events, ['readystatechange']);
  assert.equal(xhr.sends, 0);
  configure(PAUSED);
  xhr.send();
  xhr.finish('native');
  assert.equal(xhr.sends, 1);
  assert.equal(xhr.response, 'native');
});
