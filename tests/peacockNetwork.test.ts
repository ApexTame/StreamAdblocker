import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { installGlobals, mockBridge, MockXhr } from './browser.ts';
import { patchPeacockCvsdk } from '../src/platforms/Peacock/playback/cvsdkHook.ts';
import { installPeacockNetworkHook } from '../src/platforms/Peacock/playback/networkHook.ts';
import type {
  PeacockBlockEvent,
  PeacockHookContext,
} from '../src/platforms/Peacock/playback/types.ts';

const PLAYOUT = 'https://play.ovp.peacocktv.com/video/playouts/vod';
const CONFIG = 'https://pconfig-prd.cdn.peacocktv.com/peacock/browser/browser-config.json';
const AD = 'https://mt.ssai.peacocktv.com/v1/dash/session';
const TITLE = 'https://www.peacocktv.com/watch/asset/tv/show/1';
const RAW = '{"adInstructions":{"dai_PreRollEnabled":"true"},"default":{"requestSlePreroll":true}}';
const CLEAN = { dai_PreRollEnabled: 'false', dai_MidRollEnabled: 'false' };

function fixture(t: TestContext) {
  const calls: string[] = [];
  const messages: unknown[] = [];
  const events: PeacockBlockEvent[] = [];
  const config = { live: true, vod: true };
  const ctx: PeacockHookContext = {
    getConfig: () => config,
    onBlocked: (event) => events.push(event),
  };
  const location = new URL(TITLE);
  const page = Object.assign(new EventTarget(), {
    fetch: async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(RAW);
    },
    postMessage: (message: unknown) => messages.push(message),
  });

  class Xhr extends MockXhr {
    onHeaders?: () => void;
    deferResponse = false;
    override send() {
      calls.push(this.responseURL);
      this.readyState = 2;
      this.onHeaders?.();
      if (!this.deferResponse) this.finish(RAW);
    }
    get statusText() {
      return this.status === 200 ? 'OK' : '';
    }
    // Peacock reads these getters from the installed prototype.
    override get response() {
      return super.response;
    }
    get nativeResponse() {
      return super.response;
    }
    override get responseText() {
      return super.responseText;
    }
    getResponseHeader(name: string) {
      return name === 'content-type' ? 'application/json' : null;
    }
    getAllResponseHeaders() {
      return 'content-type: application/json\r\n';
    }
  }

  installGlobals(t, {
    window: page,
    location,
    XMLHttpRequest: Xhr,
    ProgressEvent: Event,
  });

  return { page, config, ctx, events, calls, messages, location, xhr: new Xhr() };
}

test('Peacock skips query hints on origin media but still catches normalized DAI paths', async (t) => {
  const { page, ctx, calls, events, location, xhr } = fixture(t);
  location.pathname = '/watch/playback/vod/1';
  const getConfig = t.mock.method(ctx, 'getConfig');
  installPeacockNetworkHook(ctx);
  const cdn = 'https://media.cdn.peacocktv.com';
  const segment = cdn + '/pub/global/video-1.m4s?ref=www.nbcuni.com';
  const manifest = cdn + '/pub/global/master_cmaf.mpd?next=/dai/';
  assert.equal(await (await page.fetch(segment)).text(), RAW);
  xhr.open('GET', manifest);
  xhr.send();
  assert.equal(xhr.responseText, RAW);
  assert.equal(getConfig.mock.callCount(), 0);

  assert.equal((await page.fetch(cdn + '/pub/../dai/video-1.m4s')).status, 204);
  xhr.open('GET', cdn + '/pub/%2e%2e/dai/master_cmaf.mpd');
  xhr.send();
  await Promise.resolve();
  assert.equal(xhr.status, 204);
  assert.deepEqual(calls, [segment, manifest]);
  assert.deepEqual(events, [{ source: 'vod' }, { source: 'vod' }]);
});

test('Peacock generic ad servers require a matching session in selective mode and never guess a count', async (t) => {
  const { page, ctx, calls, events, config, location, xhr } = fixture(t);
  installPeacockNetworkHook(ctx);
  const sdk = {
    prefetch: (item: unknown) => item,
    getPlayerController: () => ({ load: (item: unknown) => item }),
  };
  patchPeacockCvsdk({ CoreVideoSdk: sdk }, ctx);
  config.live = false;
  sdk.prefetch({ type: 'VOD' });
  assert.equal(await (await page.fetch(AD)).text(), RAW);
  xhr.open('GET', AD);
  xhr.send();
  assert.equal(xhr.status, 200);
  assert.deepEqual(calls, [AD, AD]);

  const controller = sdk.getPlayerController();
  controller.load({ type: 'Live' });
  assert.equal((await page.fetch(AD)).status, 200);
  config.live = true;
  assert.equal((await page.fetch(AD)).status, 204);
  config.vod = false;
  xhr.open('GET', AD);
  xhr.send();
  await Promise.resolve();
  assert.equal(xhr.status, 204);
  assert.deepEqual(events, [{ source: 'live' }, { source: 'live' }]);

  location.href = TITLE + '2';
  assert.equal((await page.fetch(AD)).status, 200);
  config.vod = true;
  assert.equal((await page.fetch(AD)).status, 204);
  assert.equal(events.length, 2);
  location.pathname = '/watch/playback/vod/PVD_1';
  assert.equal((await page.fetch(AD)).status, 204);
  assert.deepEqual(events.at(-1), { source: 'vod' });
  config.vod = false;
  assert.equal((await page.fetch(AD)).status, 200);
  assert.equal(await (await page.fetch(PLAYOUT)).text(), RAW);
  assert.equal(events.length, 3);
});

test('Peacock rechecks policy and title after fetch and before the first XHR read', async (t) => {
  const { page, ctx, config, location, events, xhr } = fixture(t);
  installPeacockNetworkHook(ctx);
  for (const url of [PLAYOUT, CONFIG]) {
    config.vod = true;
    const pending = page.fetch(url);
    xhr.open('GET', url);
    xhr.send();
    config.vod = false;
    assert.equal(await (await pending).text(), RAW);
    assert.equal(xhr.responseText, RAW);
    config.vod = true;
    assert.equal(xhr.response, RAW);
  }
  const pending = page.fetch(PLAYOUT);
  xhr.open('POST', PLAYOUT);
  xhr.send();
  location.pathname = '/watch/asset/tv/show/2';
  assert.equal(await (await pending).text(), RAW);
  assert.equal(xhr.response, RAW);
  assert.deepEqual(events, []);
});

test('Peacock keeps the same playout across query and hash navigation', async (t) => {
  const { page, ctx, location, events, xhr } = fixture(t);
  installPeacockNetworkHook(ctx);
  const pending = page.fetch(PLAYOUT);
  location.search = '?from=home';
  assert.deepEqual(JSON.parse(await (await pending).text()).adInstructions, CLEAN);
  xhr.open('POST', PLAYOUT);
  xhr.send();
  location.hash = '#player';
  assert.deepEqual(JSON.parse(xhr.responseText).adInstructions, CLEAN);
  assert.deepEqual(events, [{ source: 'vod' }, { source: 'vod' }]);
});

test('Peacock rewritten fetch and clone retain metadata and drop stale representation headers', async (t) => {
  const { page, ctx, events } = fixture(t);
  const stale = [
    'etag',
    'content-length',
    'content-encoding',
    'content-range',
    'last-modified',
    'digest',
  ];
  page.fetch = async () =>
    Object.defineProperties(
      new Response(RAW, {
        status: 201,
        statusText: 'Created',
        headers: {
          ...Object.fromEntries(stale.map((name) => [name, 'stale'])),
          'content-type': 'application/json',
          'cache-control': 'no-store',
        },
      }),
      {
        url: { value: PLAYOUT },
        type: { value: 'cors' },
        redirected: { value: true },
      },
    );
  installPeacockNetworkHook(ctx);
  const response = await page.fetch(PLAYOUT);
  for (const result of [response.clone(), response]) {
    assert.equal(result.url, PLAYOUT);
    assert.equal(result.type, 'cors');
    assert.equal(result.redirected, true);
    assert.equal(result.status, 201);
    assert.equal(result.statusText, 'Created');
    assert.equal(result.headers.get('content-type'), 'application/json');
    assert.equal(result.headers.get('cache-control'), 'no-store');
    for (const name of stale) assert.equal(result.headers.has(name), false);
    assert.deepEqual(JSON.parse(await result.text()).adInstructions, CLEAN);
  }
  assert.deepEqual(events, [{ source: 'vod' }]);
});

test('Peacock XHR caches decoded results, reports once and releases overrides on reuse', (t) => {
  const { ctx, events, xhr } = fixture(t);
  installPeacockNetworkHook(ctx);
  for (const type of ['json', 'arraybuffer', 'text'] as const) {
    xhr.open('GET', PLAYOUT);
    // Header handlers can still change the response type after send().
    xhr.onHeaders = () => {
      xhr.responseType = type;
    };
    xhr.send();
    const value = xhr.response;
    assert.equal(xhr.response, value);
    if (type === 'text') assert.equal(xhr.responseText, value);
    else assert.throws(() => xhr.responseText, DOMException);
    if (type === 'arraybuffer') assert.ok(value instanceof ArrayBuffer);
    const raw = value instanceof ArrayBuffer ? new TextDecoder().decode(value) : value;
    const decoded = typeof raw === 'string' ? JSON.parse(raw) : raw;
    assert.deepEqual(decoded.adInstructions, CLEAN);
  }
  xhr.open('GET', 'https://example.com/native');
  xhr.send();
  assert.equal(xhr.response, RAW);
  assert.equal(xhr.responseText, RAW);
  assert.deepEqual(
    events,
    Array.from({ length: 3 }, () => ({ source: 'vod' })),
  );
});

test('Peacock JSON XHR shares the native timeline and replaces only the ad policy once complete', (t) => {
  const { ctx, events, xhr } = fixture(t);
  installPeacockNetworkHook(ctx);
  const playout = {
    adInstructions: { dai_PreRollEnabled: 'true', other: 'keep' },
    timeline: Array.from({ length: 1800 }, (_, i) => ({ start: i * 4, duration: 4 })),
    asset: { endpoints: [{ url: 'https://cdn.peacocktv.com/pub/test/master.mpd' }] },
  };
  xhr.deferResponse = true;
  xhr.open('POST', PLAYOUT);
  xhr.responseType = 'json';
  xhr.send();
  xhr.readyState = 3;
  xhr.status = 200;
  const partial = xhr.response;
  assert.equal(partial, null);
  assert.deepEqual(events, []);
  xhr.finish(JSON.stringify(playout));
  const original = xhr.nativeResponse as typeof playout;
  const result = xhr.response as typeof playout;
  assert.equal(xhr.response, result);
  assert.equal(result.timeline, original.timeline);
  assert.equal(result.asset, original.asset);
  assert.deepEqual(result.adInstructions, { ...CLEAN, other: 'keep' });
  assert.deepEqual(original.adInstructions, playout.adInstructions);
  assert.deepEqual(events, [{ source: 'vod' }]);
});

test('Peacock leaves aborted, failed and clean JSON requests alone on a reused XHR', (t) => {
  const { ctx, xhr, events, config } = fixture(t);
  installPeacockNetworkHook(ctx);
  xhr.deferResponse = true;
  function start() {
    xhr.open('POST', PLAYOUT);
    xhr.responseType = 'json';
    xhr.send();
  }
  start();
  xhr.abort();
  assert.equal(xhr.response, null);
  assert.equal(Object.hasOwn(xhr, 'response'), false);
  start();
  xhr.finish(RAW, 500);
  assert.equal(xhr.response, xhr.nativeResponse);
  start();
  xhr.finish(JSON.stringify({ adInstructions: CLEAN }));
  assert.equal(xhr.response, xhr.nativeResponse);
  start();
  xhr.finish(RAW);
  config.vod = false;
  assert.equal(xhr.response, xhr.nativeResponse);
  config.vod = true;
  assert.equal(xhr.response, xhr.nativeResponse);
  assert.deepEqual(events, []);
});

test('Peacock distinguishes a JSON config from empty and XML ad responses', (t) => {
  const { ctx, xhr, events } = fixture(t);
  installPeacockNetworkHook(ctx);
  xhr.open('GET', CONFIG);
  xhr.responseType = 'json';
  xhr.send();
  assert.deepEqual(xhr.response, { ...JSON.parse(RAW), default: { requestSlePreroll: false } });
  assert.deepEqual(xhr.nativeResponse, JSON.parse(RAW));
  for (const url of [AD, 'https://example.fwmrm.net/ad']) {
    xhr.open('GET', url);
    xhr.send();
    assert.equal(xhr.response, null);
  }
  assert.deepEqual(events, []);
});

test('Peacock forwards partial JSON unchanged and propagates a fetch body abort', async (t) => {
  const { page, ctx, events } = fixture(t);
  const partial = RAW.slice(0, -1);
  let response = new Response(partial, { status: 206 });
  page.fetch = async () => response;
  installPeacockNetworkHook(ctx);
  assert.equal(await page.fetch(PLAYOUT), response);
  assert.equal(await response.text(), partial);
  response = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(partial));
        controller.error(new DOMException('Aborted', 'AbortError'));
      },
    }),
  );
  await assert.rejects(page.fetch(PLAYOUT), { name: 'AbortError' });
  assert.deepEqual(events, []);
});

test('Peacock cancels stale synthetic XHR events on abort, reopen and reentrant load', async (t) => {
  const { ctx, xhr, calls, events, location } = fixture(t);
  location.pathname = '/watch/playback/live/1';
  installPeacockNetworkHook(ctx);
  const received = xhr.trackEvents();
  const nativeUrl = 'https://example.com/native';
  xhr.open('GET', AD);
  xhr.send();
  xhr.abort();
  assert.equal(xhr.readyState, 0);
  xhr.open('GET', AD);
  xhr.send();
  xhr.open('GET', nativeUrl);
  await Promise.resolve();
  assert.deepEqual(received, []);
  xhr.send();
  assert.deepEqual(received.splice(0), ['readystatechange']);
  assert.deepEqual(events, []);
  assert.equal(xhr.readyState, 4);
  assert.equal(xhr.status, 200);
  assert.equal(xhr.statusText, 'OK');
  assert.equal(xhr.responseURL, nativeUrl);
  assert.equal(xhr.response, RAW);
  assert.equal(xhr.responseText, RAW);
  assert.equal(xhr.getResponseHeader('content-type'), 'application/json');
  assert.equal(xhr.getAllResponseHeaders(), 'content-type: application/json\r\n');
  assert.deepEqual(calls, [nativeUrl]);

  xhr.open('GET', AD);
  xhr.responseType = 'arraybuffer';
  xhr.addEventListener('load', () => xhr.open('GET', nativeUrl), { once: true });
  xhr.send();
  const body: unknown = xhr.response;
  assert.ok(body instanceof ArrayBuffer);
  assert.equal(xhr.response, body);
  await Promise.resolve();
  assert.deepEqual(received, ['readystatechange', 'load']);
  assert.equal(xhr.readyState, 1);
  assert.deepEqual(events, [{ source: 'live' }]);
});

test('Peacock page respects saved settings, ignores malformed updates and coalesces SDK and network hits', async (t) => {
  const { page, messages, location, xhr } = fixture(t);
  const key = 'ta_peacock_settings_cache';
  const cache = new Map([[key, JSON.stringify({ vod: false, live: true })]]);
  Object.assign(page, {
    localStorage: {
      getItem: (name: string) => cache.get(name) ?? null,
      setItem: (name: string, value: string) => cache.set(name, value),
    },
  });
  await import('../src/platforms/Peacock/content/page.ts');
  const adsDisabled = { Browser: (item: unknown) => item === null };
  const sdk = { propositionExtensions: { adsDisabled } };
  Object.assign(page, { CVSDK: { CoreVideoSdk: sdk } });
  const browser = sdk.propositionExtensions.adsDisabled.Browser;
  assert.equal(browser({ type: 'VOD' }), false);
  assert.equal(browser(null), true);
  xhr.open('POST', PLAYOUT);
  xhr.responseType = 'json';
  xhr.send();
  assert.equal(xhr.response, xhr.nativeResponse);

  function message(data: unknown, origin = location.origin) {
    page.dispatchEvent(Object.assign(new Event('message'), { source: page, origin, data }));
  }
  const resume = { paused: false, vod: true, live: true };
  message({ peacockAdblockerSettings: { ...resume, paused: true } });
  message('hello');
  message({ peacockAdblockerSettings: { vod: true, live: true } });
  message({ peacockAdblockerSettings: { paused: false } });
  message({ peacockAdblockerSettings: { ...resume, live: 1 } });
  message({ peacockAdblockerSettings: resume }, 'https://example.com');
  assert.equal(await (await page.fetch(PLAYOUT)).text(), RAW);
  assert.deepEqual(messages, [{ peacockAdblockerGetSettings: true }]);

  message({ peacockAdblockerSettings: resume });
  assert.deepEqual(JSON.parse(cache.get(key)!), { vod: true, live: true });
  assert.equal(browser({ type: 'VOD' }), true);
  xhr.open('POST', PLAYOUT);
  xhr.send();
  assert.deepEqual(xhr.response, { adInstructions: CLEAN, default: { requestSlePreroll: true } });
  assert.deepEqual(JSON.parse(await (await page.fetch(PLAYOUT)).text()).adInstructions, CLEAN);
  assert.deepEqual(messages.slice(1), [
    {
      peacockAdblockerActivity: { id: 'show', source: 'vod', state: 'blocking' },
      path: '/watch/asset/tv/show/1',
    },
  ]);
});

test('Peacock bridge rejects queued activity from another episode and a disabled source', async (t) => {
  const { location, messages, post } = mockBridge(t, TITLE, {
    peacock: { live: false, vod: true },
  });
  await import('../src/platforms/Peacock/content/bridge.ts');
  await Promise.resolve();
  const report = (id: string, source: string, path = location.pathname) =>
    post({ path, peacockAdblockerActivity: { id, source, state: 'blocking' } });
  report('show', 'vod', '/watch/asset/tv/show/2');
  report('other', 'vod');
  report('show', 'live');
  report('show', 'banners');
  report('show', 'vod');
  assert.deepEqual(messages, [
    { type: 'badge', blocked: 0, delta: 0, state: 'ready' },
    { type: 'badge', blocked: 1, delta: 1, state: 'blocking' },
  ]);
});
