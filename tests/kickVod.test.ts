import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { installKickPlaybackInterceptor } from '../src/platforms/Kick/playback/playbackInterceptor.ts';
import { installGlobals } from './browser.ts';

const api = 'https://web.kick.com/api/v1/stream/42/playback';
const manifest = 'https://web.kick.com/api/v1/stream/manifest.m3u8';
const variant = 'https://example.cloudfront.net/v1/manifest/abc/production-kick-vod/session/0.m3u8';
const media = 'https://stream.kick.com/recording/media/hls/';
const clean = media + 'master.m3u8';
const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000\n';
const ad = '#EXTINF:5,\n../../../../segment/abc/production-kick-vod/session/0/';
const prefix = `#EXTM3U\n${ad}0\n#EXTINF:12,\n${media}1080p/0.ts`;
const encode = (value: string) => new TextEncoder().encode(value);

function recordingPage(validate = async () => new Response(master + '1080p.m3u8')) {
  const caller = new AbortController();
  const requests: string[] = [];
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const raw = Response.json({
    video_session: { video_series: 'demo', video_id: 'vid', video_stream_status: 'vod' },
    playback_url: { vod: manifest, thumbnail: '', vod_session: 'original' },
  });
  const page = Object.assign(new EventTarget(), {
    location: new URL('https://kick.com/demo/videos/vid'),
    fetch: async (input: RequestInfo | URL) => {
      const href = String(input);
      requests.push(href);
      if (href === api) return raw;
      if (href === manifest) return new Response(master + variant);
      if (href !== variant) return validate();
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
          },
          cancel() {
            cancelled = true;
          },
        }),
      );
    },
  }) as unknown as Window;
  return {
    page,
    raw,
    requests,
    caller,
    location: page.location,
    read: () => page.fetch(api, { signal: caller.signal }),
    push: (chunk: string | Uint8Array) =>
      stream.enqueue(typeof chunk === 'string' ? encode(chunk) : chunk),
    close: () => stream.close(),
    drop: () => stream.error(new Error('connection lost')),
    cancelled: () => cancelled,
  };
}

function recording(validate?: () => Promise<Response>) {
  const vod = recordingPage(validate);
  const active = new AbortController();
  const policy = { live: true, vod: true, endStream: true, banners: true };
  const reports: Array<[string, number, boolean]> = [];
  installKickPlaybackInterceptor(vod.page, {
    policy: () => policy,
    signal: () => active.signal,
    onVodBlocked: (...report) => reports.push(report),
  });
  return { ...vod, reports, policy, active };
}

for (const source of ['navigation', 'history']) {
  test(`Kick discards the previous visit's VOD tail across ${source} changes`, async (t) => {
    const vod = recordingPage();
    const { page, location } = vod;
    const document = new EventTarget();
    const navigation = source === 'navigation' ? new EventTarget() : undefined;
    const change = (_state: unknown, _title: string, path: string) => {
      location.href = new URL(path, location.href).href;
      navigation?.dispatchEvent(new Event('currententrychange'));
    };
    const history = { pushState: change, replaceState: change };
    const reports: number[] = [];
    Object.assign(page, {
      document,
      navigation,
      history,
      clearInterval,
      Worker: EventTarget,
      postMessage({ kickAdblockerActivity }: { kickAdblockerActivity?: { savedSec: number } }) {
        if (kickAdblockerActivity) reports.push(kickAdblockerActivity.savedSec);
      },
    });
    installGlobals(t, {
      window: page,
      document,
      location,
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame() {},
    });
    location.pathname = '/other';
    await import('../src/platforms/Kick/content/page.ts?' + source);
    if (navigation) assert.equal(history.pushState, change);

    location.pathname = '/demo/videos/vid';
    const playback = vod.read();
    page.dispatchEvent(new Event('popstate'));
    history.replaceState(null, '', '?t=5');
    await setImmediate();
    vod.push(prefix + '\n');
    assert.equal((await (await playback).json()).playback_url.vod, clean);
    history.pushState(null, '', '/other');
    history.replaceState(null, '', '/demo/videos/vid');
    await setImmediate();
    assert.equal(vod.cancelled(), true);
    assert.deepEqual(reports, []);

    assert.equal((await (await vod.read()).json()).playback_url.vod, clean);
    await setImmediate();
    vod.push(prefix + '\n');
    vod.close();
    await setImmediate();
    assert.deepEqual(reports, [5]);
    page.dispatchEvent(new Event('pagehide'));
    assert.equal(history.pushState, change);
    assert.equal(history.replaceState, change);
  });
}

test('Kick VOD validates a complete URL before returning playback and waits for EOF to count', async () => {
  let release!: (response: Response) => void;
  const validation = new Promise<Response>((resolve) => (release = resolve));
  const vod = recording(() => validation);
  const playback = vod.read();
  let ready = false;
  void playback.then(() => (ready = true));
  await setImmediate();
  vod.push(prefix);
  const query = encode('?lang=français');
  const split = query.indexOf(0xc3) + 1;
  vod.push(query.subarray(0, split));
  vod.push(query.subarray(split));
  vod.push('\r');
  await setImmediate();
  assert.deepEqual(vod.requests, [api, manifest, variant]);
  vod.push('\n#EXT');
  await setImmediate();
  assert.deepEqual(vod.requests, [api, manifest, variant, clean + '?lang=fran%C3%A7ais']);
  assert.equal(ready, false);
  release(new Response(master + '1080p.m3u8'));
  const { playback_url } = await (await playback).json();
  assert.equal(playback_url.vod, clean + '?lang=fran%C3%A7ais');
  assert.deepEqual(vod.reports, []);
  vod.push('INF:30,\n../../../../segment/abc/production-kick-vod/session/0/1\n');
  await setImmediate();
  assert.deepEqual(vod.reports, []);
  vod.close();
  await setImmediate();
  assert.deepEqual(vod.reports, [['demo', 5, false]]);
  assert.equal(vod.requests.length, 4);
});

test('a Kick URL outside a media segment cannot select the recording master', async () => {
  const segment = media + '1080p/0.ts';
  for (const body of [
    '#EXTINF:12,\n' + segment,
    master + media + '1080p.m3u8',
    '#EXTM3U\n' + segment,
    '#EXTM3U\n#EXTINF:0,\n' + segment,
    '#EXTM3U\n#EXTINF:12,\n' + media,
  ]) {
    const vod = recording();
    const playback = vod.read();
    await setImmediate();
    vod.push(body);
    vod.close();
    assert.equal(await playback, vod.raw);
    assert.deepEqual(vod.requests, [api, manifest, variant]);
    assert.deepEqual(vod.reports, []);
  }
});

test('a broken Kick variant earns no credit and the next lookup can discover a fresh master', async () => {
  for (const fault of ['network', 'invalid byte', 'incomplete character']) {
    const vod = recording();
    const playback = vod.read();
    await setImmediate();
    vod.push(prefix + '\n');
    assert.equal((await (await playback).json()).playback_url.vod, clean);
    if (fault === 'network') vod.drop();
    else {
      vod.push(Uint8Array.of(35, fault === 'invalid byte' ? 0xff : 0xc3));
      vod.close();
    }
    await setImmediate();
    assert.deepEqual(vod.reports, [], fault);

    const retry = vod.read();
    await setImmediate();
    const fresh = media.replace('recording', 'fresh');
    vod.push('#EXTM');
    vod.push(`3U\n${ad}0\n#EXTINF:12,\n`);
    vod.push(fresh + '1080p/0.ts\n');
    const address = fresh + 'master.m3u8';
    assert.equal((await (await retry).json()).playback_url.vod, address, fault);
    vod.push(Uint8Array.of(35, 0xc3));
    vod.push(Uint8Array.of(0xa9, 10));
    vod.close();
    await setImmediate();
    assert.deepEqual(vod.reports, [['demo', 5, true]]);
    assert.deepEqual(vod.requests, [
      api,
      manifest,
      variant,
      clean,
      api,
      manifest,
      variant,
      address,
    ]);
  }
});

test('a dangling or invalid final Kick segment cannot confirm a pre-roll', async () => {
  for (const tail of ['#EXTINF:12,\n#EXT-X-DISCONTINUITY\n', '#EXTINF:0,\n' + media + '1.ts']) {
    const vod = recording();
    const playback = vod.read();
    await setImmediate();
    vod.push(prefix + '\n');
    assert.equal((await (await playback).json()).playback_url.vod, clean);
    vod.push(tail);
    vod.close();
    await setImmediate();
    assert.deepEqual(vod.reports, []);
  }
});

test('a dropped, invalid or stale Kick VOD inspection cannot claim a pre-roll', async (t) => {
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  for (const action of [
    'complete',
    'invalid',
    'drop',
    'route',
    'pause',
    'caller',
    'active',
    'timeout',
  ]) {
    const vod = recording();
    const playback = vod.read();
    await setImmediate();
    vod.push((action === 'invalid' ? prefix.replace('EXTINF:5', 'EXTINF:0') : prefix) + '\n');
    assert.equal((await (await playback).json()).playback_url.vod, clean);
    if (action === 'route') vod.location.pathname = '/demo/videos/next';
    if (action === 'pause') vod.policy.vod = false;
    if (action === 'drop') vod.drop();
    else if (action === 'caller') vod.caller.abort();
    else if (action === 'active') vod.active.abort();
    else if (action === 'timeout') timeout.abort();
    else vod.close();
    await setImmediate();
    assert.equal(vod.cancelled(), ['caller', 'active', 'timeout'].includes(action), action);
    assert.deepEqual(vod.reports, action === 'complete' ? [['demo', 5, true]] : [], action);
    assert.deepEqual(vod.requests, [api, manifest, variant, clean]);
  }
});

test('failed Kick VOD validation leaves the original response intact and cancels the tail', async () => {
  for (const validate of [
    async () => new Response('missing', { status: 404 }),
    async () => new Response('#EXTM3U\n#EXTINF:12,\nvideo.ts'),
    async () => new Response(master),
    async () => new Response(master + 'https://['),
    async () => new Response(master.replace('#EXT-X-', '# comment #EXT-X-') + '1080p.m3u8'),
    async () =>
      Object.defineProperty(new Response(master + '1080p.m3u8'), 'url', {
        value: 'https://stream.kick.com.example/media/hls/master.m3u8',
      }),
    async () => {
      throw new Error('offline');
    },
  ]) {
    const vod = recording(validate);
    const playback = vod.read();
    await setImmediate();
    vod.push(prefix + '\n');
    assert.equal(await playback, vod.raw);
    await setImmediate();
    assert.equal(vod.cancelled(), true);
    assert.deepEqual(vod.reports, []);
    assert.deepEqual(vod.requests, [api, manifest, variant, clean]);
  }
});

test('disabled or cancelled Kick VOD lookups never validate a partial address', async () => {
  const disabled = recording();
  disabled.policy.vod = false;
  assert.equal(await disabled.read(), disabled.raw);
  assert.deepEqual(disabled.requests, [api]);

  const vod = recording();
  const playback = vod.read();
  await setImmediate();
  vod.push(prefix);
  await setImmediate();
  vod.active.abort();
  assert.equal(await playback, vod.raw);
  await setImmediate();
  assert.equal(vod.cancelled(), true);
  assert.deepEqual(vod.requests, [api, manifest, variant]);
  assert.deepEqual(vod.reports, []);
});
