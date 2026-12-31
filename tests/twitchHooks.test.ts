import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { isCsaiOrVodAd, type AdHost } from '../src/api/Twitch/gql.ts';
import { installCsaiXhrBlocker } from '../src/platforms/Twitch/content/xhrBlock.ts';
import { installHermesObserver } from '../src/platforms/Twitch/content/hermesHook.ts';
import {
  classifyWorkerTarget,
  isTwitchPlayerWorkerSource,
  isTwitchPlayerWorkerUrl,
  WORKER_SENTINEL,
} from '../src/platforms/Twitch/content/compat.ts';
import type { Activity } from '../src/shared/types.ts';
import { installGlobals, mockBridge, MockXhr } from './browser.ts';

const ad = 'https://edge.ads.twitch.tv/v1/ad';

test('clean Twitch XHRs skip policy checks and ad requests use the route at send time', (t) => {
  class Xhr extends MockXhr {}
  installGlobals(t, { XMLHttpRequest: Xhr, ProgressEvent: Event });
  let path = '/demo';
  const shouldBlock = t.mock.fn((host: AdHost) => isCsaiOrVodAd(host, () => path));
  installCsaiXhrBlocker({ shouldBlock, onBlocked() {} });
  const xhr = new Xhr();
  xhr.open('GET', ad);
  for (const url of ['/api/events', 'https://gql.twitch.tv/gql', 'https://example.org/other']) {
    xhr.open('GET', url);
    xhr.send();
  }
  assert.equal(xhr.sends, 3);
  assert.equal(shouldBlock.mock.callCount(), 0);

  const amazon = 'https://aax.amazon-adsystem.com/e/dtb/bid';
  xhr.open('GET', amazon);
  path = '/videos/12345';
  xhr.send();
  assert.equal(xhr.status, 200);
  assert.equal(xhr.sends, 3);
  xhr.open('GET', amazon);
  path = '/demo';
  xhr.send();
  assert.equal(xhr.sends, 4);
});

test('reopening or aborting a synthetic Twitch XHR cancels its remaining events and removes overrides', async (t) => {
  class Xhr extends MockXhr {}
  installGlobals(t, { XMLHttpRequest: Xhr, ProgressEvent: Event });
  let paused = false;
  installCsaiXhrBlocker({ shouldBlock: () => !paused, onBlocked() {} });
  const xhr = new Xhr();
  const events = xhr.trackEvents();
  xhr.open('GET', ad);
  xhr.send();
  assert.equal(xhr.status, 200);
  paused = true;
  assert.throws(() => xhr.send(), { name: 'InvalidStateError' });
  paused = false;
  xhr.open('GET', '/normal');
  xhr.send();
  await Promise.resolve();
  assert.equal(xhr.sends, 1);
  assert.deepEqual(events, []);
  xhr.finish('native', 206);
  assert.equal(xhr.status, 206);
  assert.equal(xhr.responseText, 'native');
  events.length = 0;
  xhr.open('GET', ad);
  xhr.send();
  xhr.abort();
  await Promise.resolve();
  assert.deepEqual(events, []);
  assert.equal(xhr.readyState, 0);
  xhr.open('GET', ad);
  xhr.addEventListener('readystatechange', () => xhr.open('GET', ad), { once: true });
  xhr.send();
  await Promise.resolve();
  assert.deepEqual(events, ['readystatechange']);
  paused = true;
  xhr.send();
  assert.equal(xhr.sends, 2);
});

test(
  'the page and player worker honor video policy and cancel relayed probes',
  { timeout: 5000 },
  async (t) => {
    const location = new URL('https://www.twitch.tv/demo');
    const master = 'https://usher.ttvnw.net/api/channel/hls/demo.m3u8';
    const track = 'https://test.playlist.ttvnw.net/native.m3u8';
    const previewMaster = master.replace('demo', 'preview');
    const previewTrack = track.replace('native', 'preview');
    const segment = 'https://test.ttvnw.net/20.ts';
    const marked = `#EXTM3U\n#EXT-X-DATERANGE:ID="ad-1",CLASS="twitch-maf-ad",SCTE35-OUT=0x01\n#EXTINF:2,live\n${segment}`;
    const worker = new EventTarget();
    const settings: unknown[] = [];
    const activity: string[] = [];
    let port: MessagePort | undefined;
    class Player {
      postMessage(data: unknown, ports: MessagePort[] = []) {
        settings.push(data);
        port ??= ports[0];
        worker.dispatchEvent(new MessageEvent('message', { data, ports }));
      }
      terminate() {}
    }
    let replacement: BodyInit | null | undefined;
    let trackBody = marked;
    let nativeAds = 0;
    let gqlRequests = 0;
    let startProbe: ((signal: AbortSignal) => void) | undefined;
    const request: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === master || url === previewMaster)
        return new Response(
          '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1920x1080,CODECS="avc1.42"\n' +
            (url === master ? track : previewTrack),
        );
      if (url === previewTrack) return new Response(marked);
      if (url === segment) return new Response('native');
      if (url === track) return new Response(trackBody);
      if (url === ad) {
        nativeAds++;
        return new Response('native');
      }
      gqlRequests++;
      if (startProbe && init?.signal) {
        const signal = init.signal;
        startProbe(signal);
        return new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
      }
      replacement = init?.body;
      return Response.json({});
    };
    const page = Object.assign(new EventTarget(), {
      fetch: request,
      Worker: Player,
      WebSocket,
      setTimeout,
      clearTimeout,
      clearInterval,
      postMessage(data: { twitchAdblockerActivity?: { state: string } }) {
        if (data.twitchAdblockerActivity) activity.push(data.twitchAdblockerActivity.state);
      },
    });
    const send = async (data: object) => {
      page.dispatchEvent(
        Object.assign(new Event('message'), { data, origin: location.origin, source: page }),
      );
      // A preview change sends its own policy before the current channel's state.
      const [update] = await once(port!, 'message');
      if ('allowed' in update) await once(port!, 'message');
    };
    let settingsRevision = 0;
    const set = (patch: object) =>
      send({
        twitchAdblockerSettings: {
          revision: ++settingsRevision,
          paused: false,
          stream: true,
          ...(Object.hasOwn(patch, 'reuseWhitelist') ? {} : { whitelist: [] }),
          indicator: false,
          ...patch,
        },
      });
    const sub = (subscribed: boolean, channel = 'demo') =>
      send({ twitchAdblockerDomSub: { channel, subscribed } });
    const { createObjectURL, revokeObjectURL } = URL;
    t.after(() => {
      page.dispatchEvent(new Event('pagehide'));
      Object.assign(URL, { createObjectURL, revokeObjectURL });
      Reflect.deleteProperty(globalThis, Symbol.for(WORKER_SENTINEL));
      port?.close();
    });
    installGlobals(t, {
      window: page,
      document: new EventTarget(),
      location,
      XMLHttpRequest: class extends MockXhr {},
      WORKER_SOURCE: '',
      fetch: request,
      addEventListener: worker.addEventListener.bind(worker),
    });
    await import('../src/platforms/Twitch/content/page.ts');
    const tokenBody = JSON.stringify({
      operationName: 'PlaybackAccessToken',
      variables: { login: 'demo', isLive: true, playerType: 'site' },
    });
    const gql = new Request('https://gql.twitch.tv/gql', {
      method: 'POST',
      body: tokenBody,
      headers: { Authorization: 'fixture' },
    });
    const blob = new Blob(['replacement']);
    await page.fetch(gql, { body: blob });
    assert.equal(replacement, blob);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await import('../src/platforms/Twitch/content/worker.ts');
    const firstAd = fetch(ad);
    // Simulate a cold worker script import that outlasts the connection timer.
    t.mock.timers.tick(400);
    const player = new window.Worker('https://static.twitchcdn.net/assets/amazon-ivs-worker.js');
    t.after(() => player.terminate());
    assert.deepEqual(settings[0], { twitchAdblockerInit: true });
    assert.equal(await (await firstAd).text(), '');
    t.mock.timers.reset();
    assert.ok(port);
    const { port1, port2 } = new MessageChannel();
    const invalid = once(port1, 'message');
    port.postMessage({ revision: 0, body: tokenBody, anonymous: false }, [port2]);
    assert.deepEqual(await invalid, [undefined]);
    port1.close();
    assert.equal(gqlRequests, 1);
    const posted = t.mock.method(port, 'postMessage');
    await fetch(master);
    assert.doesNotMatch(await (await fetch(track)).text(), /DATERANGE/);
    const readers = [page.fetch, globalThis.fetch];
    const checkAds = async (native: boolean) => {
      const before = nativeAds;
      for (const read of readers)
        assert.equal(await (await read(ad)).text(), native ? 'native' : '');
      assert.equal(nativeAds - before, native ? 2 : 0);
    };
    await checkAds(false);
    await set({ paused: true });
    player.postMessage({
      twitchAdblockerState: { bypass: false, revision: 1, hasSession: true, vod: false },
    });
    await checkAds(true);
    await page.fetch(master);
    await fetch(master);
    await set({});
    assert.doesNotMatch(await (await page.fetch(track)).text(), /DATERANGE/);
    assert.equal(activity.at(-1), 'blocking');
    await set({ whitelist: ['demo'] });
    assert.equal(activity.at(-1), 'idle');
    await checkAds(true);
    assert.equal(await (await fetch(track)).text(), marked);
    await set({});
    await sub(true);
    await checkAds(true);
    await sub(false);
    await checkAds(false);
    await set({ stream: false });
    await checkAds(true);
    await set({});

    await set({ whitelist: ['preview'] });
    const reuseWhitelist = settingsRevision;
    await set({ paused: true, reuseWhitelist });
    await checkAds(true);
    await set({ reuseWhitelist });
    await checkAds(false);
    location.pathname = '/preview';
    page.dispatchEvent(new Event('popstate'));
    await once(port, 'message');
    await checkAds(true);
    await set({});
    await checkAds(false);

    for (const url of [
      'https://player.twitch.tv/?channel=preview',
      'https://www.twitch.tv/popout/demo/player',
      'https://www.twitch.tv/moderator/preview',
      'https://www.twitch.tv/demo',
    ]) {
      location.href = url;
      page.dispatchEvent(new Event('popstate'));
      await once(port, 'message');
      const preview = url.includes('preview');
      await fetch(preview ? previewMaster : master);
      assert.doesNotMatch(await (await fetch(preview ? previewTrack : track)).text(), /DATERANGE/);
    }
    assert.equal(
      posted.mock.calls.some(({ arguments: [message] }) => message.channel),
      false,
    );
    const backupLookups = () =>
      posted.mock.calls.filter(({ arguments: [message] }) => message.body?.includes('preview'))
        .length;
    posted.mock.resetCalls();
    await fetch(previewMaster);
    assert.equal(backupLookups(), 0, 'a preview prepared backups');
    // Without the Navigation API, the page's next query reveals the new channel.
    location.href = 'https://www.twitch.tv/preview';
    const synced = once(port, 'message');
    await page.fetch('https://gql.twitch.tv/gql', {
      method: 'POST',
      body: tokenBody.replace('demo', 'preview'),
    });
    const [opened] = await synced;
    await fetch(previewMaster);
    assert.ok(backupLookups() > 0, 'the opened channel prepared no backups');
    location.href = 'https://www.twitch.tv/demo';
    page.dispatchEvent(new Event('popstate'));
    const [returned] = await once(port, 'message');
    assert.ok(returned.revision > opened.revision, 'going back kept the previous session');
    posted.mock.restore();

    trackBody = marked.replace(',live', ',Amazon|2');
    for (const read of readers) {
      await read(previewMaster);
      assert.doesNotMatch(await (await read(previewTrack)).text(), /DATERANGE/);
      await read(track);
      assert.equal((await read(segment)).headers.get('content-type'), 'video/mp2t');
    }
    for (const subscribed of [true, false]) {
      await sub(subscribed, 'preview');
      for (const read of readers) {
        assert.equal((await read(segment)).headers.get('content-type'), 'video/mp2t');
        assert.equal((await (await read(previewTrack)).text()).includes('DATERANGE'), subscribed);
      }
    }
    await sub(true);
    await sub(false);
    assert.ok(!/demo|preview|fixture|whitelist|Authorization/.test(JSON.stringify(settings)));
    const started = new Promise<AbortSignal>((resolve) => {
      startProbe = resolve;
    });
    const controller = new AbortController();
    const pending = fetch(track, { signal: controller.signal });
    const signal = await started;
    const aborted = once(signal, 'abort', { signal: AbortSignal.timeout(1000) });
    controller.abort();
    await Promise.all([assert.rejects(pending, { name: 'AbortError' }), aborted]);
    await setImmediate();
    assert.equal(activity.at(-1), 'idle');

    // Loads that no poll waits for any more end with the settings or page they started under.
    let loads: AbortSignal[] = [];
    startProbe = (load) => loads.push(load);
    const visit = async (path: string) => {
      const changed = once(port!, 'message');
      location.href = 'https://www.twitch.tv/' + path;
      page.dispatchEvent(new Event('popstate'));
      await changed;
    };
    const changes: Record<string, [change: () => unknown, back: () => unknown]> = {
      pause: [() => set({ paused: true }), () => set({})],
      disable: [() => set({ stream: false }), () => set({})],
      whitelist: [() => set({ whitelist: ['demo'] }), () => set({})],
      'channel change': [() => visit('preview'), () => visit('demo')],
    };
    for (const [name, [change, back]] of Object.entries(changes)) {
      loads = [];
      for (const read of readers) await (await read(master)).text();
      while (loads.length < 2) await setImmediate();
      const running = loads;
      assert.ok(running.every((load) => !load.aborted));
      await change();
      for (let i = 0; i < 100 && running.some((load) => !load.aborted); i++) await setImmediate();
      assert.ok(
        running.every((load) => load.aborted),
        name,
      );
      await back();
    }
    loads = [];
    await (await fetch(master)).text();
    while (!loads.length) await setImmediate();
    player.terminate();
    assert.ok(loads.every((load) => load.aborted));
  },
);

test('incomplete Twitch profiles are retried after a cooldown and late blocking events are ignored', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let requests = 0;
  const { read, change, post, messages } = mockBridge(t, 'https://www.twitch.tv/demo');
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return Response.json({ data: { user: { displayName: 'Demo' } } });
  });
  await import('../src/platforms/Twitch/content/bridge.ts');
  const block = (patch: Partial<Activity> = {}) =>
    post({ twitchAdblockerActivity: { id: 'demo', state: 'blocking', ...patch } });
  await setImmediate();
  block({ savedSec: 2 });
  // Mid-break polls update local tab status immediately without waking the background every poll.
  block({ savedSec: 4 });
  block({ savedSec: 2 });
  assert.equal((await read()).state, 'blocking');
  assert.equal((await read()).blocked, 1);
  assert.equal((await read()).savedSec, 8);
  assert.deepEqual(
    messages.filter((m) => m.type === 'badge' && (m.delta || m.savedSec)),
    [{ type: 'badge', blocked: 1, delta: 1, savedSec: 2, state: 'blocking', subscribed: false }],
  );
  // Returning to idle flushes all buffered saved time in a single message.
  post({ twitchAdblockerActivity: { id: 'demo', state: 'idle', savedSec: 3 } });
  assert.equal((await read()).state, 'ready');
  assert.equal((await read()).blocked, 1);
  assert.equal((await read()).savedSec, 11);
  assert.deepEqual(
    messages.filter((m) => m.type === 'badge' && (m.delta || m.savedSec)),
    [
      { type: 'badge', blocked: 1, delta: 1, savedSec: 2, state: 'blocking', subscribed: false },
      { type: 'badge', blocked: 1, delta: 0, savedSec: 9, state: 'ready', subscribed: false },
    ],
  );
  assert.equal(requests, 1);
  block();
  change({ whitelist: { newValue: ['demo'] } });
  block();
  assert.equal((await read()).state, 'ready');
  change({ whitelist: { newValue: [] } });
  assert.equal((await read()).state, 'ready');
  assert.equal(requests, 1);
  t.mock.timers.tick(61_000);
  await read();
  assert.equal(requests, 2);
});

test('Hermes commercial observer ignores duplicate notices and returns credited time for late HLS handoff', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000 });
  t.mock.method(performance, 'now', () => Date.now());
  const sockets: EventTarget[] = [];
  const urls: string[] = [];
  class FakeWebSocket extends EventTarget {
    constructor(url: string) {
      super();
      urls.push(url);
      sockets.push(this);
    }
  }
  const win = {
    WebSocket: FakeWebSocket,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
  };
  installGlobals(t, { window: win });
  const events: Activity[] = [];
  const clear = installHermesObserver({
    getChannel: () => 'demo',
    shouldTrack: () => true,
    onActivity: (event) => events.push(event),
  });
  t.after(() => clear());

  new win.WebSocket('wss://hermes.twitch.tv/v1');
  assert.deepEqual(urls, ['wss://hermes.twitch.tv/v1']);
  const sendCommercial = (length: number) =>
    sockets[0]!.dispatchEvent(
      new MessageEvent('message', { data: JSON.stringify({ type: 'commercial', length }) }),
    );

  // Full 30s break ignores a duplicate notice arriving at 20s and still credits 30s exact.
  sendCommercial(30);
  assert.equal(events.at(-1)?.state, 'blocking');
  assert.equal(events.at(-1)?.savedSec, undefined);
  t.mock.timers.tick(20_000);
  sendCommercial(30);
  t.mock.timers.tick(10_000);
  assert.equal(events.at(-1)?.state, 'idle');
  assert.equal(
    events.reduce((sum, event) => sum + (event.savedSec ?? 0), 0),
    30,
  );

  // Early handoff to HLS after 3s credits nothing and reports 0 already credited.
  events.length = 0;
  sendCommercial(60);
  t.mock.timers.tick(3_000);
  assert.equal(clear(), 0);
  assert.equal(
    events.reduce((sum, event) => sum + (event.savedSec ?? 0), 0),
    0,
  );

  // Late handoff after the 8s heartbeat returns the 8s already credited so page.ts can deduct overlap.
  events.length = 0;
  sendCommercial(60);
  t.mock.timers.tick(8_000);
  t.mock.timers.tick(2_000);
  assert.equal(clear(), 8);
  assert.equal(
    events.reduce((sum, event) => sum + (event.savedSec ?? 0), 0),
    8,
  );
});

const workerUrl = 'https://static.twitchcdn.net/assets/amazon-ivs-wasmworker.min-abc.js';
const twitchBootstrap = `importScripts("${workerUrl}");`;

describe('Twitch worker targeting and compatibility', () => {
  it('identifies Twitch/IVS player worker URLs and skips unrelated workers', () => {
    assert.equal(
      isTwitchPlayerWorkerUrl(
        'https://static.twitchcdn.net/assets/amazon-ivs-wasmworker.min-2c9a8d.js',
      ),
      true,
    );
    assert.equal(
      isTwitchPlayerWorkerUrl('https://player.live-video.net/1.28.0/amazon-ivs-worker.js'),
      true,
    );
    for (const url of [
      'https://cdn.example.com/assets/amazon-ivs-wasmworker.js',
      'https://static.twitchcdn.net.example.com/assets/amazon-ivs-worker.js',
      'https://static.twitchcdn.net/assets/sentry-worker.js',
      'chrome-extension://abcdef/amazon-ivs-worker.js',
    ]) {
      assert.equal(isTwitchPlayerWorkerUrl(url), false);
      assert.equal(isTwitchPlayerWorkerSource(`importScripts("${url}");`), false);
      assert.equal(isTwitchPlayerWorkerSource(`const url = "${url}"; importScripts(url);`), false);
    }
  });

  it('targets Twitch player blobs while ignoring module and third-party workers', () => {
    assert.equal(isTwitchPlayerWorkerSource(twitchBootstrap), true);
    assert.equal(isTwitchPlayerWorkerSource('self.onmessage = () => startWasmWorker();'), true);
    assert.deepEqual(
      classifyWorkerTarget('blob:https://www.twitch.tv/1', undefined, twitchBootstrap),
      {
        action: 'patch-blob',
        sourceText: twitchBootstrap,
      },
    );

    assert.deepEqual(
      classifyWorkerTarget('blob:https://www.twitch.tv/2', { type: 'module' }, twitchBootstrap),
      { action: 'ignore' },
    );

    const emoteWorker =
      'self.onmessage = ({ data }) => { postMessage({ decoded: data.emoteId }); };';
    assert.deepEqual(classifyWorkerTarget('blob:https://www.twitch.tv/3', undefined, emoteWorker), {
      action: 'ignore',
    });

    assert.deepEqual(classifyWorkerTarget(workerUrl), {
      action: 'patch-url',
      scriptUrl: workerUrl,
    });
  });

  it('supports outer third-party worker wrappers and guards against double-injecting ours', () => {
    const wrapper = [
      'const origFetch = self.fetch;',
      'self.fetch = (...args) => origFetch(...args);',
      'importScripts("blob:https://www.twitch.tv/inner");',
    ].join('\n');
    const outer = 'blob:https://www.twitch.tv/outer';
    const wrapped = (inner: string) =>
      classifyWorkerTarget(outer, undefined, wrapper, undefined, inner);
    const alreadyOurs = `const g=Symbol.for("${WORKER_SENTINEL}");\n${twitchBootstrap}`;

    assert.deepEqual(wrapped(twitchBootstrap), { action: 'patch-blob', sourceText: wrapper });
    assert.deepEqual(wrapped(alreadyOurs), { action: 'ignore' });
    assert.deepEqual(
      classifyWorkerTarget('blob:https://www.twitch.tv/own', undefined, alreadyOurs),
      { action: 'ignore' },
    );
  });
});
