import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

// Moves through many channels and videos in one page, as a long session does, and checks that
// nothing the extension holds adds up: workers, players, listeners, timers, and observers.
const directory = resolve(process.env.EXTENSION_DIR || 'dist/chrome-mv3');
const WARMUP_ROUNDS = 4;
const ROUNDS = 24;
// Longer than every delayed cleanup, such as the 10 seconds a worker's Blob URL stays valid.
const SETTLE_MS = 11_000;

const cdn = 'https://test.playlist.ttvnw.net/';
const media = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:44\n#EXTINF:2,';
const adPlaylist = `${media}Amazon|ad\n${cdn}commercial.ts`;
const masterPlaylist = `#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720\n${cdn}native.m3u8`;
const workerCode = 'onmessage = async ({ data }) => postMessage(await (await fetch(data)).text());';
const pageHtml = '<title>Test</title><main></main>';

const responses = [
  [
    /^https:\/\/(?:www\.(?:twitch\.tv|youtube\.com|peacocktv\.com)|kick\.com)\/(?!api|youtubei)/,
    pageHtml,
    'text/html',
  ],
  [/^https:\/\/example\.org\//, pageHtml, 'text/html'],
  [/amazon-ivs-(?:wasm)?worker/, workerCode, 'text/javascript'],
  [/^https:\/\/usher\.ttvnw\.net\//, masterPlaylist, 'text/plain'],
  [/^https:\/\/test\.playlist\.ttvnw\.net\/.*\.m3u8/, adPlaylist, 'text/plain'],
  [/^https:\/\/(?:gql\.twitch\.tv|kick\.com\/api)\//, '{}', 'application/json'],
  [/\/youtubei\/v1\/player/, '{"adPlacements":[{}],"videoDetails":{}}', 'application/json'],
];

// Runs before the extension, so its page scripts go through these counters too.
function countResources() {
  const live = { timeouts: new Set(), intervals: new Set(), observers: new Set() };
  for (const [name, clear, ids, repeats] of [
    ['setTimeout', 'clearTimeout', live.timeouts, false],
    ['setInterval', 'clearInterval', live.intervals, true],
  ]) {
    const nativeSet = globalThis[name];
    const nativeClear = globalThis[clear];
    globalThis[name] = (callback, ...rest) => {
      const id = nativeSet(
        (...args) => {
          if (!repeats) ids.delete(id);
          callback(...args);
        },
        ...rest,
      );
      ids.add(id);
      return id;
    };
    globalThis[clear] = (id) => {
      ids.delete(id);
      nativeClear(id);
    };
  }
  const { observe, disconnect } = MutationObserver.prototype;
  MutationObserver.prototype.observe = function (...args) {
    live.observers.add(this);
    return observe.apply(this, args);
  };
  MutationObserver.prototype.disconnect = function () {
    live.observers.delete(this);
    return disconnect.call(this);
  };
  globalThis.readResources = () =>
    Object.fromEntries(Object.entries(live).map(([name, { size }]) => [name, size]));
}

// One stop on a tour through a site. Each runs in the page and cleans up like the site does.
const tours = {
  twitch: {
    start: 'https://www.twitch.tv/start',
    async visit(round) {
      const main = document.querySelector('main');
      history.pushState({}, '', `/channel${round}`);
      main.innerHTML = '<div class="video-player"><video></video></div>';
      const master = `https://usher.ttvnw.net/api/v2/channel/hls/channel${round}.m3u8?token=a&sig=b`;
      const js =
        'importScripts("https://static.twitchcdn.net/assets/amazon-ivs-wasmworker.min.js");';
      const url = URL.createObjectURL(new Blob([js], { type: 'application/javascript' }));
      const player = new Worker(url);
      URL.revokeObjectURL(url);
      await new Promise((done, fail) => {
        player.onmessage = done;
        player.onerror = () => fail(new Error('The player worker failed'));
        player.postMessage(master);
      });
      player.terminate();
      await fetch('https://edge.ads.twitch.tv/v1/ad');
      document.querySelector('video').dispatchEvent(new Event('playing'));
    },
  },
  kick: {
    start: 'https://kick.com/start',
    async visit(round) {
      const main = document.querySelector('main');
      history.pushState({}, '', `/channel${round}`);
      main.innerHTML = '<video></video>';
      const props = { config: { position: 'preroll', contentType: 'live' }, enabled: true };
      const node = { child: null, sibling: null, alternate: null, stateNode: null };
      const ad = {
        ...node,
        type: () => null,
        memoizedProps: { ...props, contentVolume: 1, controlLabels: {} },
        memoizedState: null,
      };
      const root = { ...node, child: ad, type: null, memoizedProps: null };
      document['__reactContainer$test'] = { stateNode: { current: root } };
      const player = new Worker('https://player.live-video.net/amazon-ivs-worker.js');
      await new Promise((done) => setTimeout(done, 300));
      player.terminate();
    },
  },
  youtube: {
    start: 'https://www.youtube.com/watch?v=startVideo1',
    async visit(round) {
      const main = document.querySelector('main');
      const id = `video${String(round).padStart(6, '0')}`;
      history.pushState({}, '', `/watch?v=${id}`);
      main.innerHTML =
        '<ytd-watch-flexy><div id="movie_player"><video></video></div></ytd-watch-flexy>';
      const player = document.getElementById('movie_player');
      const details = { videoId: id, author: 'Demo', channelId: 'UC' + 'a'.repeat(22) };
      player.getPlayerResponse = () => ({ videoDetails: details });
      document.dispatchEvent(new Event('yt-navigate-finish'));
      const frame = document.createElement('iframe');
      main.append(frame);
      JSON.parse(JSON.stringify({ videoDetails: details, adPlacements: [{}] }));
      await (await fetch('/youtubei/v1/player')).json();
      player.classList.add('ad-showing');
      await new Promise((done) => setTimeout(done, 60));
      player.classList.remove('ad-showing');
    },
  },
  peacock: {
    start: 'https://www.peacocktv.com/watch/home',
    async visit(round) {
      history.pushState({}, '', `/watch/asset/tv/show/${1000 + round}`);
      document.querySelector('main').innerHTML = '<video></video>';
      await new Promise((done) => setTimeout(done, 20));
    },
  },
};

const context = await chromium.launchPersistentContext('', {
  headless: true,
  executablePath: process.env.CHROMIUM_PATH || chromium.executablePath(),
  // Playwright keeps pages out of memory by default, but browsers do not.
  ignoreDefaultArgs: ['--disable-back-forward-cache'],
  args: ['--disable-extensions-except=' + directory, '--load-extension=' + directory],
});

await context.route('https://**/*', (route) => {
  const match = responses.find(([pattern]) => pattern.test(route.request().url()));
  if (!match) return route.abort();
  const [, body, contentType] = match;
  return route.fulfill({ body, contentType, headers: { 'access-control-allow-origin': '*' } });
});

/** Counts what is still reachable in the page after a garbage collection, in both worlds. */
async function createCounter(page) {
  const cdp = await context.newCDPSession(page);
  const contexts = [];
  cdp.on('Runtime.executionContextCreated', ({ context: created }) => contexts.push(created));
  cdp.on('Runtime.executionContextsCleared', () => contexts.splice(0));
  await cdp.send('Runtime.enable');
  await cdp.send('Performance.enable');

  const countObjects = async (name, contextId) => {
    const { result } = await cdp.send('Runtime.evaluate', {
      expression: `${name}.prototype`,
      ...(contextId ? { contextId } : {}),
    });
    const { objects } = await cdp.send('Runtime.queryObjects', {
      prototypeObjectId: result.objectId,
    });
    const { result: length } = await cdp.send('Runtime.callFunctionOn', {
      objectId: objects.objectId,
      functionDeclaration: 'function () { return this.length; }',
    });
    await cdp.send('Runtime.releaseObject', { objectId: objects.objectId });
    return length.value;
  };

  return async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    const { metrics } = await cdp.send('Performance.getMetrics');
    const extensionWorld = contexts.find(({ name }) => name === 'Stream Adblocker');
    assert.ok(extensionWorld, 'the bridge does not run in this page');
    return {
      ...(await page.evaluate(() => globalThis.readResources())),
      runningWorkers: page.workers().length,
      workers: await countObjects('Worker'),
      videos: await countObjects('HTMLVideoElement'),
      bridgeObservers: await countObjects('MutationObserver', extensionWorld.id),
      listeners: metrics.find(({ name }) => name === 'JSEventListeners').value,
    };
  };
}

function checkGrowth(label, before, after) {
  for (const [name, count] of Object.entries(after)) {
    assert.ok(
      count <= before[name],
      `${label}: ${name} grew from ${before[name]} to ${count}\n` +
        JSON.stringify({ before, after }, null, 2),
    );
  }
}

try {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  for (let i = 0; i < 50; i++) {
    const scripts = await worker.evaluate(() => chrome.scripting.getRegisteredContentScripts());
    if (scripts.length === 10) break;
    await delay(100);
  }
  const popup = await context.newPage();
  await popup.goto(worker.url().replace('background.js', 'index.html'));

  const pauseAll = (until) =>
    popup.evaluate(async (end) => {
      const stored = await chrome.storage.local.get({
        stream: true,
        display: true,
        indicator: true,
        whitelist: [],
      });
      const pausedUntil = { twitch: end, kick: end, peacock: end, youtube: end };
      return chrome.runtime.sendMessage({ ...stored, indicator: true, pausedUntil });
    }, until);
  assert.equal(await pauseAll(0), true);

  const open = await Promise.all(
    Object.entries(tours).map(async ([site, { start, visit }]) => {
      const page = await context.newPage();
      await page.addInitScript(countResources);
      const count = await createCounter(page);
      await page.goto(start);
      const tabId = await worker.evaluate(
        async (url) => (await chrome.tabs.query({ url }))[0].id,
        start,
      );
      const tour = async (from, rounds) => {
        for (let round = from; round < from + rounds; round++) await page.evaluate(visit, round);
        await delay(SETTLE_MS);
      };

      await tour(0, WARMUP_ROUNDS);
      const before = await count();
      await tour(WARMUP_ROUNDS, ROUNDS);
      checkGrowth(`${site} navigation`, before, await count());

      // An open popup watches the page, and closing it ends that.
      for (let i = 0; i < 10; i++) {
        await popup.evaluate(async (id) => {
          const port = chrome.tabs.connect(id, { name: 'status', frameId: 0 });
          await chrome.tabs.sendMessage(id, { type: 'counters' }, { frameId: 0 });
          port.disconnect();
        }, tabId);
      }
      await delay(500);
      checkGrowth(`${site} popup`, before, await count());

      // The tour only means something if the extension worked through it.
      const { blocked } = await worker.evaluate(
        (id) => chrome.tabs.sendMessage(id, { type: 'counters' }, { frameId: 0 }),
        tabId,
      );
      if (site === 'twitch' || site === 'youtube')
        assert.ok(blocked > 0, `${site} blocked nothing`);
      return { site, page, count, before };
    }),
  );

  // Switching blocking off and on again must not stack anything up either.
  for (let i = 0; i < 10; i++) {
    assert.equal(await pauseAll(i % 2 ? 0 : Date.now() + 60_000), true);
    await delay(150);
  }
  await delay(SETTLE_MS);
  for (const { site, count, before } of open) {
    checkGrowth(`${site} pause`, before, await count());
  }

  // A page the browser kept in memory goes on blocking when the viewer returns to it.
  const { page } = open.find(({ site }) => site === 'youtube');
  await page.evaluate(() => {
    addEventListener('pageshow', ({ persisted }) => (globalThis.restored = persisted));
  });
  await page.goto('https://example.org/');
  await page.goBack({ waitUntil: 'commit' });
  await page.waitForFunction(() => globalThis.restored !== undefined, undefined, {
    timeout: 5_000,
  });
  assert.equal(await page.evaluate(() => globalThis.restored), true);
  await page.evaluate(() => {
    document.querySelector('video').muted = false;
    document.getElementById('movie_player').classList.add('ad-showing');
  });
  await page.waitForFunction(() => document.querySelector('video').muted, undefined, {
    timeout: 5_000,
  });

  console.log(
    `Leaks passed. ${ROUNDS} navigations, 10 popup visits, 10 pauses, and a page restored from memory checked.`,
  );
} finally {
  await context.close();
}
