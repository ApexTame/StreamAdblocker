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
  const network = { body: RAW as BodyInit };
  let deliver: (event: object) => void;
  class RealmResponse extends Response {}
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
    }) {
      if (message.youtubeAdblockerActivity) activities.push(message.youtubeAdblockerActivity);
      if (message.youtubeAdblockerTimeSaved) timeSaved.push(message.youtubeAdblockerTimeSaved);
    },
    async fetch(url: string) {
      return Object.defineProperty(new RealmResponse(network.body), 'url', { value: url });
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
  const configure = (settings: unknown) => message({ youtubeAdblockerSettings: settings });
  return { realm, activities, timeSaved, network, configure, message, xhr: new RealmXhr() };
}

test('YouTube ignores malformed settings while paused and deduplicates interleaved sources', async (t) => {
  const { realm, activities, timeSaved, configure, message } = await fixture(t);
  t.mock.method(performance, 'now', () => 100);
  configure(PAUSED);
  message('unrelated');
  message({ youtubeAdblockerSettings: ACTIVE }, 'https://example.org');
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
