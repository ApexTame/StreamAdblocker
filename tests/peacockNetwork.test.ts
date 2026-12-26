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
    override send() {
      calls.push(this.responseURL);
      this.readyState = 2;
      this.onHeaders?.();
      this.finish(RAW);
    }
    get statusText() {
      return this.status === 200 ? 'OK' : '';
    }
    // Peacock reads these getters from the installed prototype.
    override get response() {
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

test('Peacock page ignores malformed settings during pause and coalesces SDK and network hits', async (t) => {
  const { page, messages, location } = fixture(t);
  await import('../src/platforms/Peacock/content/page.ts');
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
  const adsDisabled = { Browser: (item: unknown) => item === null };
  const sdk = { propositionExtensions: { adsDisabled } };
  Object.assign(page, { CVSDK: { CoreVideoSdk: sdk } });
  assert.equal(sdk.propositionExtensions.adsDisabled.Browser({ type: 'VOD' }), true);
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
