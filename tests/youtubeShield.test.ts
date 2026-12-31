import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { startYouTubePlayerShield } from '../src/platforms/YouTube/playback/playerShield.ts';
import type {
  YouTubeBlockEvent,
  YouTubeHookContext,
  YouTubeRecoveryMode,
} from '../src/platforms/YouTube/playback/types.ts';
import { installGlobals } from './browser.ts';

function setup(
  t: TestContext,
  response: unknown = { videoDetails: { videoId: 'demo', lengthSeconds: '30' } },
) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  t.mock.method(performance, 'now', () => Date.now());
  const events: YouTubeBlockEvent[] = [];
  const seeks: number[] = [];
  const loads: unknown[] = [];
  const audioWrite = t.mock.fn();
  const click = t.mock.fn();
  const makeVideo = (muted: boolean) =>
    Object.defineProperties(
      {
        paused: false,
        ended: false,
        readyState: 4,
        currentTime: 2,
        duration: 30,
        isConnected: true,
        play: t.mock.fn(async () => {}),
      },
      {
        muted: { get: () => muted, set: audioWrite },
        volume: { get: () => 0.6, set: audioWrite },
      },
    );
  const state = {
    config: { video: true, banners: true },
    video: makeVideo(false),
    ad: false,
    debug: 'SSAP, CONTENT',
    duration: 15,
    response,
    unavailable: false,
    error: false,
    innerError: false,
    captcha: false,
    mode: undefined as YouTubeRecoveryMode | undefined,
  };
  const error = {
    style: { display: 'block' },
    textContent: 'Something went wrong. Please try again later.',
    querySelector: (selector: string) =>
      selector.includes('captcha') && state.captcha ? {} : null,
  };
  const inner = { ...error, style: { display: 'flex' } };
  const flexy = {
    localName: 'ytd-watch-flexy',
    isConnected: true,
    hasAttribute: () => state.unavailable,
    removeAttribute: () => {
      state.unavailable = false;
    },
  };
  const load = (id: string, start?: number) => loads.push([id, start, state.mode]);
  const player = {
    contains: () => false,
    classList: { contains: (name: string) => name === 'ad-showing' && state.ad },
    querySelector(selector: string) {
      if (selector.startsWith('video')) return state.video;
      if (selector === '.ytp-error' && state.innerError) return inner;
      if (selector.includes('skip-ad-button')) return { click };
      return null;
    },
    getPlayerResponse: t.mock.fn(() => state.response),
    getStatsForNerds: t.mock.fn(() => ({ debug_info: state.debug })),
    getProgressState: () => ({ current: 2, duration: state.duration }),
    seekTo: (seconds: number) => seeks.push(seconds),
    loadVideoById: undefined as typeof load | undefined,
  };
  const document = Object.assign(new EventTarget(), {
    documentElement: {},
    getElementById: (id: string) =>
      id === 'movie_player' ? player : id === 'error-screen' && state.error ? error : null,
    querySelector: (selector: string) => (selector === 'ytd-watch-flexy' ? flexy : null),
    querySelectorAll: () => [],
    createTreeWalker: ({ firstElementChild }: { firstElementChild: unknown }) => {
      const children = [firstElementChild].values();
      return { nextNode: () => children.next().value };
    },
  });
  let notify: (records: unknown[]) => void;
  let shield: ReturnType<typeof startYouTubePlayerShield> | undefined;
  t.after(() => {
    shield?.stop();
    assert.equal(audioWrite.mock.callCount(), 0);
  });
  installGlobals(t, {
    document,
    window: globalThis,
    HTMLElement: class {},
    NodeFilter: { SHOW_ELEMENT: 1 },
    getComputedStyle: (element: HTMLElement) => element.style,
    MutationObserver: class {
      constructor(callback: typeof notify) {
        notify = callback;
      }
      observe() {}
      disconnect() {}
    },
  });
  const ctx: YouTubeHookContext = {
    getConfig: () => state.config,
    allowsAds: () => false,
    hasAllowedCreators: () => false,
    isVideoAllowed: () => false,
    adFreeVideos: new Set(),
    onBlocked: (event) => events.push(event),
    onProfile() {},
    getRecoveryMode: () => state.mode,
    setRecoveryMode: (mode) => {
      state.mode = mode;
    },
    getInitialAdVideoId: () => undefined,
    setInitialAdVideoId() {},
  };
  return {
    state,
    player,
    document,
    flexy,
    insert: (...addedNodes: unknown[]) =>
      notify([{ type: 'childList', target: document, addedNodes }]),
    move: (node: unknown, times: number) => {
      const record = { type: 'childList', target: document, addedNodes: [node] };
      notify(Array.from({ length: times }, () => record));
    },
    error,
    inner,
    events,
    seeks,
    loads,
    attachApi() {
      player.loadVideoById = load;
    },
    click,
    ctx,
    makeVideo,
    start: () => {
      shield = startYouTubePlayerShield(ctx);
      return shield;
    },
    update: () => document.dispatchEvent(new Event('timeupdate')),
    tick: (ms: number) => t.mock.timers.tick(ms),
  };
}

test('chat and progress changes keep player checks without repeating missing page searches', (t) => {
  const { document, flexy, state, player, insert, start, tick } = setup(t);
  let mounted = false;
  const query = t.mock.method(document, 'querySelector', (selector: string) =>
    mounted && selector === 'ytd-watch-flexy' ? flexy : null,
  );
  start();
  assert.equal(query.mock.callCount(), 2);
  for (let i = 0; i < 5; i++) {
    insert({ localName: 'span', firstElementChild: {} }, {});
    tick(1000);
  }
  assert.equal(query.mock.callCount(), 2);
  assert.equal(player.getPlayerResponse.mock.callCount(), 6);

  mounted = state.unavailable = true;
  insert({ localName: 'section', firstElementChild: flexy });
  tick(1000);
  assert.equal(state.unavailable, false);
});

test('a nested enforcement after an urgent mutation is found and a new dialog is immediate', async (t) => {
  const { document, insert, start, tick } = setup(t);
  const enforcement = {
    localName: 'ytd-enforcement-message-view-model',
    closest: () => null,
    remove: t.mock.fn(),
  };
  let mounted = false;
  t.mock.method(document, 'querySelector', (selector: string) =>
    mounted && selector === enforcement.localName ? enforcement : null,
  );
  start();
  mounted = true;
  insert(
    { localName: 'yt-playability-error-supported-renderers' },
    { localName: 'section', firstElementChild: enforcement },
  );
  await Promise.resolve();
  tick(1000);
  assert.equal(enforcement.remove.mock.callCount(), 1);

  mounted = false;
  insert();
  tick(1000);
  mounted = true;
  insert({ localName: 'tp-yt-paper-dialog' });
  await Promise.resolve();
  assert.equal(enforcement.remove.mock.callCount(), 2);
});

for (const [video, banners, allowed, captcha, dismissed] of [
  [true, false, false, false, true],
  [false, true, false, false, true],
  [true, true, false, false, true],
  [false, false, false, false, false],
  [true, false, true, false, false],
  [true, false, false, true, false],
] as const) {
  test(`enforcement on a settled player (video=${video}, banners=${banners}, allowed=${allowed}, captcha=${captcha})`, (t) => {
    const { ctx, state, document, insert, start, tick } = setup(t);
    const dialog = {
      localName: 'ytd-enforcement-message-view-model',
      closest: () => null,
      remove: t.mock.fn(),
    };
    state.config = { video, banners };
    ctx.allowsAds = () => allowed;
    ctx.hasAllowedCreators = () => allowed;
    state.video.paused = true;
    start();
    state.error = state.captcha = captcha;
    t.mock.method(document, 'querySelector', (selector: string) =>
      selector === dialog.localName ? dialog : null,
    );
    insert({ localName: 'section', firstElementChild: dialog });
    tick(1200);
    assert.equal(dialog.remove.mock.callCount(), Number(dismissed));
    assert.equal(state.video.play.mock.callCount(), Number(dismissed));
  });
}

test('feed cards stay local across checks and repeated moves share one search budget', (t) => {
  const { document, insert, move, start, tick, flexy, state } = setup(t);
  let mounted = false;
  const findFlexy = (selector: string) => (mounted && selector === flexy.localName ? flexy : null);
  const query = t.mock.method(document, 'querySelector', findFlexy);
  const size = 70;
  t.mock.method(document, 'createTreeWalker', () => {
    let remaining = size;
    return { nextNode: () => (remaining-- > 0 ? {} : null) };
  });
  const card = {
    localName: 'section',
    firstElementChild: {},
    getElementsByTagName: () => ({ length: size, item: (i: number) => (i < size ? {} : null) }),
    querySelector: t.mock.fn(findFlexy),
  };
  start();
  query.mock.resetCalls();
  for (let i = 0; i < 32; i++) {
    insert(card);
    tick(1000);
  }
  assert.equal(query.mock.callCount(), 0);

  move(card, 100);
  tick(1000);
  assert.equal(query.mock.callCount(), 0);

  card.querySelector.mock.resetCalls();
  for (let i = 0; i < 1000; i++) insert(card);
  assert.ok(card.querySelector.mock.callCount() < 1000);
  assert.equal(query.mock.callCount(), 0);
  tick(1000);
  assert.equal(query.mock.callCount(), 2);

  mounted = state.unavailable = true;
  insert(card);
  tick(1000);
  assert.equal(state.unavailable, false);
});

test('a large subtree defers the search without traversing the entire insertion', (t) => {
  const { document, insert, start, tick } = setup(t);
  const query = t.mock.method(document, 'querySelector');
  let visited = 0;
  const nextNode = () => (++visited < 1000 ? {} : null);
  t.mock.method(document, 'createTreeWalker', () => ({ nextNode }));
  start();
  query.mock.resetCalls();
  insert({
    localName: 'section',
    firstElementChild: {},
    getElementsByTagName: () => ({
      item: (i: number) => (i < 100_000 ? {} : null),
      get length() {
        return assert.fail('counted an entire large subtree');
      },
    }),
  });
  assert.ok(visited < 1000);
  assert.equal(query.mock.callCount(), 0);
  tick(1000);
  assert.equal(query.mock.callCount(), 1);
});

test('one ad retries skip without counting again or writing audio settings across video swaps', (t) => {
  const { state, start, events, tick, click, makeVideo, update } = setup(t, {
    videoDetails: { videoId: 'demo', lengthSeconds: '120' },
  });
  state.ad = true;
  start();
  assert.equal(state.video.currentTime, 30);
  tick(3000);
  assert.ok(click.mock.callCount() >= 2);
  assert.deepEqual(events, [{ source: 'video', savedSec: 28 }]);
  state.video = makeVideo(true);
  state.ad = false;
  tick(200);
  assert.equal(state.video.currentTime, 2);
  state.ad = true;
  update();
  tick(700);
  assert.deepEqual(events, [
    { source: 'video', savedSec: 28 },
    { source: 'video', savedSec: 28 },
  ]);
});

test('stitched ads survive throttled checks and retry only safe ad seeks until a clean sample', (t) => {
  const { state, start, player, events, seeks, tick, update } = setup(t);
  state.debug = 'SSAP, AD';
  state.video.currentTime = 0.2;
  start();
  update();
  tick(180);
  assert.equal(player.getPlayerResponse.mock.callCount(), 2);
  assert.equal(player.getStatsForNerds.mock.callCount(), 1);
  assert.deepEqual(seeks, [15]);
  state.video.currentTime = 2;
  tick(600);
  assert.deepEqual(seeks, [15, 15]);
  state.duration = 30;
  tick(3000);
  assert.deepEqual(seeks, [15, 15]);
  assert.equal(state.video.currentTime, 2);
  assert.deepEqual(events, [{ source: 'video', savedSec: 13 }]);
  state.debug = 'SSAP, CONTENT';
  tick(700);
  state.debug = 'SSAP, AD';
  update();
  tick(700);
  assert.equal(events.length, 2);
});

test('a captcha protects a paused player from unmasking, resume and reload', (t) => {
  const { state, start, error, events, attachApi, loads, tick } = setup(t, refusedResponse());
  state.video.paused = true;
  state.error = state.unavailable = state.captcha = true;
  attachApi();
  start();
  tick(3000);
  assert.equal(error.style.display, 'block');
  assert.equal(state.unavailable, true);
  assert.equal(state.video.play.mock.callCount(), 0);
  assert.deepEqual(loads, []);
  assert.deepEqual(events, []);
});

test('a captcha response restores a reused error screen before its challenge mounts', (t) => {
  const { state, start, error, events, tick, update } = setup(t);
  state.video.paused = true;
  state.error = state.unavailable = true;
  start();
  assert.equal(error.style.display, 'none');
  assert.equal(state.unavailable, false);
  state.unavailable = true;
  state.response = refusedResponse(true);
  update();
  tick(700);
  assert.equal(error.style.display, 'block');
  assert.equal(state.unavailable, true);
  assert.equal(state.video.play.mock.callCount(), 1);
  assert.deepEqual(events, [{ source: 'video' }]);
});

test('disabling video and stopping restore the original error containers', async (t) => {
  const { state, start, error, inner } = setup(t);
  state.error = state.innerError = true;
  const shield = start();
  const refresh = async () => {
    shield.refresh();
    await Promise.resolve();
  };
  for (const banners of [false, true]) {
    assert.equal(error.style.display, 'none');
    assert.equal(inner.style.display, 'none');
    state.config = { video: false, banners };
    await refresh();
    assert.equal(error.style.display, 'block');
    assert.equal(inner.style.display, 'flex');
    state.config.video = true;
    await refresh();
  }
  assert.equal(inner.style.display, 'none');
  inner.style.display = 'grid';
  shield.stop();
  assert.equal(error.style.display, 'block');
  assert.equal(inner.style.display, 'grid');
});

function refusedResponse(captcha = false) {
  return {
    videoDetails: { videoId: 'demo' },
    playerConfig: { playbackStartConfig: { startSeconds: 12 } },
    playabilityStatus: {
      status: 'UNPLAYABLE',
      errorScreen: {
        playerErrorMessageRenderer: {
          playerCaptchaViewModel: captcha ? {} : undefined,
          reason: {
            webPageType: 'WEB_PAGE_TYPE_UNKNOWN',
            url: 'https://support.google.com/youtube/answer/3037019',
          },
        },
      },
    },
  };
}

test('recovery reads compound URL times and prefers the player start when supplied', (t) => {
  const { state, start, attachApi, loads, tick, update } = setup(t);
  const location = new URL('https://www.youtube.com/watch');
  installGlobals(t, { location });
  state.video.paused = true;
  attachApi();
  start();
  for (const [time, expected, useConfig] of [
    ['1h2m3s', 3723, false],
    ['4m', 240, false],
    ['90s', 90, false],
    ['90', 90, false],
    ['bad', 0, false],
    ['1h2m3s', 12, true],
  ] as const) {
    location.search = '?t=' + time;
    const response = refusedResponse();
    state.response = {
      ...response,
      videoDetails: { videoId: time },
      playerConfig: useConfig ? response.playerConfig : undefined,
    };
    update();
    tick(1600);
    assert.deepEqual(loads.splice(0), [[time, expected, 'noAds']]);
  }
});

test('a late reload method still gets both recovery attempts and the requested start time', (t) => {
  const { state, start, attachApi, loads, events, tick } = setup(t, refusedResponse());
  state.video.paused = true;
  start();
  tick(400);
  assert.deepEqual(events, []);
  assert.equal(state.mode, undefined);
  attachApi();
  tick(200);
  tick(1600);
  tick(1600);
  assert.deepEqual(loads, [
    ['demo', 12, 'noAds'],
    ['demo', 12, 'plain'],
  ]);
  assert.deepEqual(events, [{ source: 'video' }, { source: 'video' }]);
  assert.equal(state.mode, undefined);
});

test('a missing player API stops polling but can still recover on a later player event', (t) => {
  const { state, start, player, events, attachApi, loads, tick, update } = setup(
    t,
    refusedResponse(),
  );
  state.video.paused = true;
  start();
  tick(2000);
  const inspections = player.getPlayerResponse.mock.callCount();
  tick(3000);
  assert.equal(player.getPlayerResponse.mock.callCount(), inspections);
  assert.deepEqual(events, []);
  attachApi();
  update();
  tick(200);
  assert.deepEqual(loads, [['demo', 12, 'noAds']]);
});

test('an allowed creator keeps its pending ad-supported reload until the API is ready', (t) => {
  const { ctx, start, attachApi, loads, events, tick, update } = setup(t, refusedResponse());
  ctx.allowsAds = () => true;
  ctx.adFreeVideos.add('demo');
  start();
  attachApi();
  update();
  tick(200);
  assert.deepEqual(loads, [['demo', 12, undefined]]);
  assert.equal(ctx.adFreeVideos.has('demo'), false);
  assert.deepEqual(events, []);
});

test('a late-loaded ad duration credits time saved once without recounting the ad', (t) => {
  const { state, start, events, tick } = setup(t, {
    videoDetails: { videoId: 'demo', lengthSeconds: '120' },
  });
  state.ad = true;
  state.video.duration = Number.NaN;
  state.duration = Number.NaN;
  start();
  assert.deepEqual(events, [{ source: 'video' }]);
  state.video.duration = 20;
  state.video.currentTime = 1;
  tick(300);
  tick(600);
  assert.deepEqual(events, [
    { source: 'video' },
    { source: 'video', savedSec: 19, timeOnly: true },
  ]);
});

test('failed SSAP seeks credit nothing while consecutive ads in a pod each credit once', (t) => {
  const { state, player, start, events, tick, update } = setup(t, {
    videoDetails: { videoId: 'demo', lengthSeconds: '120' },
  });
  state.debug = 'SSAP, AD';
  player.seekTo = () => {
    throw new Error('seek failed');
  };
  start();
  assert.deepEqual(events, [{ source: 'video' }]);
  state.debug = 'SSAP, CONTENT';
  tick(700);

  // Two back-to-back ads while ad-showing stays active both credit once.
  events.length = 0;
  state.ad = true;
  state.video.duration = 30;
  state.video.currentTime = 2;
  update();
  tick(700);
  state.video.duration = 20;
  state.video.currentTime = 0;
  update();
  tick(700);
  assert.deepEqual(events, [
    { source: 'video', savedSec: 28 },
    { source: 'video', savedSec: 20, timeOnly: true },
  ]);
});
