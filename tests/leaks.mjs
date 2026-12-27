import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const directory = resolve(process.env.EXTENSION_DIR || 'dist/chrome-mv3');
const WARMUP_ROUNDS = 4;
const ROUNDS = 24;
const POPUP_VISITS = 10;
const PAUSE_CYCLES = 5;
// Allow the 10 s Blob revokes and Twitch's 12 s player notification (plus one tick) to finish.
const SETTLE_MS = 13_500;

const cdn = 'https://test.playlist.ttvnw.net/';
const media = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:44\n#EXTINF:2,';
const workerCode = `
  onmessage = async ({ data: { master, track } }) => {
    if (master) await fetch(master);
    postMessage(await (await fetch(track)).text());
  };
`;

async function serveFixture(route) {
  const url = new URL(route.request().url());
  const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
  const serve = (body, contentType = 'text/plain') => route.fulfill({ body, contentType, headers });
  const json = (data) => serve(JSON.stringify(data), 'application/json');
  if (route.request().resourceType() === 'document') {
    return serve('<title>Test</title><main></main>', 'text/html');
  }
  if (/amazon-ivs-(?:wasm)?worker/.test(url.pathname)) return serve(workerCode, 'text/javascript');
  const id = url.searchParams.get('id');
  if (url.hostname === 'gql.twitch.tv') {
    return json({ data: { streamPlaybackAccessToken: { value: 'test', signature: 'backup' } } });
  }
  if (url.hostname === 'usher.ttvnw.net') {
    const channel = url.pathname.split('/').at(-1).replace('.m3u8', '');
    const source = url.searchParams.get('sig') === 'backup' ? 'backup' : 'native';
    return serve(
      `#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720,CODECS="avc1.1,mp4a.40.2"\n${cdn}${source}.m3u8?id=${channel}`,
    );
  }
  if (url.origin + '/' === cdn) {
    return serve(
      url.pathname === '/backup.m3u8'
        ? `${media}live\n${cdn}${id}.ts`
        : `${media}Amazon|ad\n${cdn}commercial.ts`,
    );
  }
  if (url.hostname === 'kick.com' && url.pathname.startsWith('/api/v2/channels/')) {
    return json({
      id: 10,
      user_id: 20,
      slug: url.pathname.split('/').at(-1),
      user: { profile_pic: 'https://files.kick.com/images/user/20/profile_image/test.webp' },
    });
  }
  if (url.hostname === 'stream.kick.com') {
    return serve(
      [
        '#EXTM3U',
        '#EXT-X-MEDIA-SEQUENCE:0',
        '#EXTINF:5,',
        'https://pubads.g.doubleclick.net/ad/preroll.ts',
        '#EXTINF:4,',
        `https://stream.kick.com/${id}.ts`,
        '#EXT-X-ENDLIST',
      ].join('\n'),
    );
  }
  if (url.pathname === '/youtubei/v1/player') {
    return json({ adPlacements: [{}], videoDetails: { videoId: id } });
  }
  if (url.pathname === '/video/playouts/vod') {
    return json({
      asset: { id },
      adInstructions: { dai_PreRollEnabled: 'true', dai_MidRollEnabled: 'true' },
    });
  }
  return route.abort();
}

function instrumentPage(site) {
  if (window !== window.top) return;
  const timeouts = new Set();
  const intervals = new Set();
  for (const [name, clear, ids] of [
    ['setTimeout', 'clearTimeout', timeouts],
    ['setInterval', 'clearInterval', intervals],
  ]) {
    const nativeSet = globalThis[name];
    const nativeClear = globalThis[clear];
    globalThis[name] = (callback, ...rest) => {
      const id = nativeSet(
        (...args) => {
          if (ids === timeouts) ids.delete(id);
          callback(...args);
        },
        ...rest,
      );
      ids.add(id);
      return id;
    };
    globalThis[clear] = (id) => {
      timeouts.delete(id);
      intervals.delete(id);
      nativeClear(id);
    };
  }
  globalThis.readResources = () => ({ timeouts: timeouts.size, intervals: intervals.size });

  addEventListener('message', ({ data, source, origin }) => {
    if (source !== window || origin !== location.origin) return;
    const settings = data?.[site + 'AdblockerSettings'];
    if (settings) globalThis.sitePaused = settings.paused;
  });
  globalThis.readPlaylist = async (player, track, master) => {
    // Twitch sends activity over a separate port. Wait for both messages before terminating.
    const playlist = Promise.withResolvers();
    const report = Promise.withResolvers();
    const onActivity = ({ data, source, origin }) => {
      if (source !== window || origin !== location.origin) return;
      const activity = data?.[site + 'AdblockerActivity'];
      if (
        activity?.id === location.pathname.slice(1) &&
        activity.state === 'blocking' &&
        activity.source === (master ? 'backup' : 'vod')
      )
        report.resolve();
    };
    const fail = (reason) => {
      const error = new Error(site + ' worker ' + reason);
      playlist.reject(error);
      report.reject(error);
    };
    const timer = setTimeout(() => fail('timed out'), 5000);
    try {
      addEventListener('message', onActivity);
      player.onmessage = ({ data }) => playlist.resolve(data);
      player.onerror = () => fail('failed');
      player.postMessage({ track, master });
      const [text] = await Promise.all([playlist.promise, report.promise]);
      return text;
    } finally {
      clearTimeout(timer);
      removeEventListener('message', onActivity);
      player.terminate();
    }
  };
}

async function checkYouTubeSkip() {
  const player = document.getElementById('movie_player');
  const video = player.querySelector('video');
  const skip = document.createElement('button');
  skip.className = 'ytp-skip-ad-button';
  let timer;
  try {
    await new Promise((done, fail) => {
      timer = setTimeout(() => fail(new Error('YouTube skip timed out')), 5000);
      skip.onclick = done;
      player.append(skip);
      player.classList.add('ad-showing');
    });
  } finally {
    clearTimeout(timer);
    player.classList.remove('ad-showing');
    skip.remove();
  }
  await new Promise((done) => setTimeout(done, 0));
  if (globalThis.audioWrites || video.muted !== video.defaultMuted || video.volume !== 0.37) {
    throw new Error('YouTube changed viewer audio');
  }
}

const tours = {
  twitch: {
    start: 'https://www.twitch.tv/start',
    kind: 'video',
    async visit(id) {
      history.pushState({}, '', '/' + id);
      document.querySelector('main').innerHTML = '<div class="video-player"><video></video></div>';
      const master = `https://usher.ttvnw.net/api/v2/channel/hls/${id}.m3u8?token=a&sig=b`;
      const js =
        'importScripts("https://static.twitchcdn.net/assets/amazon-ivs-wasmworker.min.js");';
      const url = URL.createObjectURL(new Blob([js], { type: 'application/javascript' }));
      const player = new Worker(url);
      URL.revokeObjectURL(url);
      const text = await globalThis.readPlaylist(
        player,
        'https://test.playlist.ttvnw.net/native.m3u8?id=' + id,
        master,
      );
      document.querySelector('video').dispatchEvent(new Event('playing'));
      return text;
    },
    expected: (id) => `${media}live\n${cdn}${id}.ts`,
  },
  kick: {
    start: 'https://kick.com/start',
    kind: 'vod',
    async visit(id) {
      history.pushState({}, '', '/' + id);
      document.querySelector('main').innerHTML = '<video></video>';
      const props = { config: { position: 'preroll', contentType: 'live' }, enabled: true };
      const node = { child: null, sibling: null, alternate: null, stateNode: null };
      const ad = {
        ...node,
        type: (props) => props.enabled,
        memoizedProps: { ...props, contentVolume: 1, controlLabels: {} },
        memoizedState: null,
      };
      const root = { ...node, child: ad, type: null, memoizedProps: null };
      document['__reactContainer$test'] = { stateNode: { current: root } };
      const player = new Worker('https://player.live-video.net/amazon-ivs-worker.js');
      return globalThis.readPlaylist(
        player,
        'https://stream.kick.com/ivs/v1/10/media/hls/1080p.m3u8?id=' + id,
      );
    },
    expected: (id) =>
      `#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:4,\nhttps://stream.kick.com/${id}.ts\n#EXT-X-ENDLIST`,
  },
  youtube: {
    start: 'https://www.youtube.com/watch?v=startVideo1',
    kind: 'video',
    async visit(id) {
      const main = document.querySelector('main');
      history.pushState({}, '', '/watch?v=' + id);
      main.innerHTML =
        '<ytd-watch-flexy><div id="movie_player"><video></video></div></ytd-watch-flexy>';
      const player = document.getElementById('movie_player');
      const video = player.querySelector('video');
      video.defaultMuted = Number(id.at(-1)) % 2 === 1;
      video.muted = video.defaultMuted;
      video.volume = 0.37;
      globalThis.audioWrites ??= 0;
      for (const name of ['muted', 'volume']) {
        const descriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, name);
        Object.defineProperty(video, name, {
          ...descriptor,
          set(value) {
            globalThis.audioWrites++;
            descriptor.set.call(this, value);
          },
        });
      }
      const details = { videoId: id, channelId: 'UC' + 'a'.repeat(22) };
      player.getPlayerResponse = () => ({ videoDetails: details });
      document.dispatchEvent(new Event('yt-navigate-finish'));
      main.append(document.createElement('iframe'));
      JSON.parse(JSON.stringify({ videoDetails: details, adPlacements: [{}] }));
      return (await fetch('/youtubei/v1/player?id=' + id)).text();
    },
    expected: (id) => JSON.stringify({ videoDetails: { videoId: id } }),
  },
  peacock: {
    start: 'https://www.peacocktv.com/watch/home',
    kind: 'vod',
    async visit(id) {
      history.pushState({}, '', `/watch/asset/tv/${id}/1000`);
      document.querySelector('main').innerHTML = '<video></video>';
      return (await fetch('https://play.ovp.peacocktv.com/video/playouts/vod?id=' + id)).text();
    },
    expected: (id) =>
      JSON.stringify({
        asset: { id },
        adInstructions: { dai_PreRollEnabled: 'false', dai_MidRollEnabled: 'false' },
      }),
  },
};

const context = await chromium.launchPersistentContext('', {
  headless: true,
  executablePath: process.env.CHROMIUM_PATH || chromium.executablePath(),
  ignoreDefaultArgs: ['--disable-back-forward-cache'],
  args: ['--disable-extensions-except=' + directory, '--load-extension=' + directory],
});
context.setDefaultTimeout(5000);
await context.route('https://**/*', serveFixture);

async function createCounter(page) {
  const cdp = await context.newCDPSession(page);
  const contexts = new Map();
  cdp.on('Runtime.executionContextCreated', ({ context }) => contexts.set(context.id, context));
  cdp.on('Runtime.executionContextDestroyed', ({ executionContextId }) =>
    contexts.delete(executionContextId),
  );
  cdp.on('Runtime.executionContextsCleared', () => contexts.clear());
  await cdp.send('Runtime.enable');
  await cdp.send('Performance.enable');

  const countObjects = async (name, contextId) => {
    const objectGroup = 'leak-counter';
    try {
      const { result } = await cdp.send('Runtime.evaluate', {
        expression: name + '.prototype',
        contextId,
        objectGroup,
      });
      const { objects } = await cdp.send('Runtime.queryObjects', {
        prototypeObjectId: result.objectId,
        objectGroup,
      });
      const { result: length } = await cdp.send('Runtime.callFunctionOn', {
        objectId: objects.objectId,
        functionDeclaration: 'function () { return this.length; }',
        returnByValue: true,
      });
      return length.value;
    } finally {
      await cdp.send('Runtime.releaseObjectGroup', { objectGroup });
    }
  };

  return async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    const { metrics } = await cdp.send('Performance.getMetrics');
    const { frameTree } = await cdp.send('Page.getFrameTree');
    const extensionWorld = [...contexts.values()].find(
      ({ name, auxData }) => name === 'Stream Adblocker' && auxData?.frameId === frameTree.frame.id,
    );
    assert.ok(extensionWorld, 'the bridge does not run in this page');
    assert.equal(page.workers().length, 0, 'a player worker is still running');
    return {
      ...(await page.evaluate(() => globalThis.readResources())),
      workers: await countObjects('Worker'),
      videos: await countObjects('HTMLVideoElement'),
      observers: await countObjects('MutationObserver'),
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

async function waitUntil(label, check) {
  const end = Date.now() + 5000;
  do {
    if (await check()) return;
    await delay(40);
  } while (Date.now() < end);
  assert.fail(label);
}

async function openSite(worker, site) {
  const { start, visit, expected, kind } = tours[site];
  const page = await context.newPage();
  await page.addInitScript(instrumentPage, site);
  const count = await createCounter(page);
  await page.goto(start);
  const tabId = await worker.evaluate(
    async (url) => (await chrome.tabs.query({ url }))[0].id,
    start,
  );
  const counters = () =>
    worker.evaluate(
      (id) => chrome.tabs.sendMessage(id, { type: 'counters' }, { frameId: 0 }),
      tabId,
    );
  const waitPaused = (paused) =>
    waitUntil(site + ' pause state not applied', () =>
      page.evaluate((state) => globalThis.sitePaused === state, paused),
    );
  await waitPaused(false);
  let round = 0;
  async function tour(rounds) {
    for (let i = 0; i < rounds; i++) {
      const id = 'asset' + String(round++).padStart(6, '0');
      assert.equal(await page.evaluate(visit, id), expected(id), site + ' playback rewrite');
      if (site === 'youtube') await page.evaluate(checkYouTubeSkip);
      if (site === 'kick') {
        await waitUntil('Kick preroll renderer still enabled', () =>
          page.evaluate(() => {
            const ad = document['__reactContainer$test'].stateNode.current.child;
            return ad.type(ad.memoizedProps) === false;
          }),
        );
      }
      await waitUntil(site + ' missing current playback report', async () => {
        const stats = await counters();
        return stats.channel === id && stats.blocked > 0 && stats.kinds[kind] > 0;
      });
    }
  }
  return { site, page, tabId, counters, count, tour, waitPaused };
}

async function visitPopups(url, { site, page, tabId }) {
  for (let i = 0; i < POPUP_VISITS; i++) {
    const popup = await context.newPage();
    try {
      // Keep the player active while the real popup document loads in a background tab.
      await page.bringToFront();
      await popup.addInitScript((id) => {
        const connect = chrome.tabs.connect.bind(chrome.tabs);
        chrome.tabs.connect = (target, options) => {
          const port = connect(target, options);
          if (target === id && options?.name === 'status' && options.frameId === 0) {
            globalThis.connected = true;
            port.onMessage.addListener((message) => {
              if (message === true) globalThis.notified = true;
            });
          }
          return port;
        };
      }, tabId);
      await popup.goto(url);
      const line = popup.locator('.ta-power-line');
      await line.filter({ hasText: /Blocking an ad now|[1-9]\d* ads? blocked on/ }).waitFor();
      assert.equal(await popup.evaluate(() => globalThis.connected), true, site + ' status port');
      if (i !== POPUP_VISITS - 1) continue;

      // DOM-only changes must reach the mounted popup without navigation or a new badge.
      const expected = await page.evaluate((platform) => {
        if (platform === 'twitch') {
          document
            .querySelector('.video-player')
            .insertAdjacentHTML(
              'beforeend',
              '<span data-a-target="video-ad-countdown">0:10</span>',
            );
          return 'Ad playing';
        }
        if (platform === 'kick') {
          const heading = document.createElement('h1');
          heading.textContent = location.pathname.slice(1).toUpperCase();
          document.querySelector('main').append(heading);
          return heading.textContent;
        }
        document.title = 'Updated title';
        return document.title;
      }, site);
      await popup.waitForFunction(() => globalThis.notified, undefined, { polling: 50 });
      await line
        .locator('.ta-truncate')
        .filter({ hasText: new RegExp(expected + '$') })
        .waitFor();
    } finally {
      await popup.close();
    }
  }
}

async function pauseAll(popup, until) {
  const saved = await popup.evaluate(async (end) => {
    const stored = await chrome.storage.local.get({ stream: true, display: true, whitelist: [] });
    const pausedUntil = { twitch: end, kick: end, peacock: end, youtube: end };
    return chrome.runtime.sendMessage({
      ...stored,
      indicator: true,
      peacock: { indicator: true },
      youtube: { indicator: true },
      pausedUntil,
    });
  }, until);
  assert.equal(saved, true);
}

async function checkRestore({ page, counters }) {
  const before = await counters();
  await page.evaluate(() => {
    addEventListener('pageshow', ({ persisted }) => (globalThis.restored = persisted), {
      once: true,
    });
  });
  await page.goto('https://example.org/');
  await page.goBack({ waitUntil: 'commit' });
  await page.waitForFunction(() => globalThis.restored !== undefined);
  assert.equal(await page.evaluate(() => globalThis.restored), true);
  await page.evaluate(checkYouTubeSkip);
  await waitUntil('no YouTube skip report after BFCache restore', async () => {
    const after = await counters();
    return after.channel === before.channel && after.kinds.video > before.kinds.video;
  });
}

try {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  await waitUntil('content scripts missing', () =>
    worker.evaluate(
      async () => (await chrome.scripting.getRegisteredContentScripts()).length === 10,
    ),
  );
  const url = worker.url().replace('background.js', 'index.html');
  const setup = await context.newPage();
  await setup.goto(url);
  await pauseAll(setup, 0);
  await setup.close();

  const open = await Promise.all(Object.keys(tours).map((site) => openSite(worker, site)));
  const all = (task) => Promise.all(open.map(task));
  const measure = async (phase, workload, settle = SETTLE_MS) => {
    const before = await all(({ count }) => count());
    await workload();
    await delay(settle);
    await all(async ({ site, count }, index) => {
      checkGrowth(site + ' ' + phase, before[index], await count());
    });
  };

  await all(({ tour }) => tour(WARMUP_ROUNDS));
  await delay(SETTLE_MS);
  await measure('navigation', () => all(({ tour }) => tour(ROUNDS)));
  await measure(
    'popup',
    async () => {
      for (const tab of open) await visitPopups(url, tab);
    },
    1500,
  );
  await measure('pause', async () => {
    const popup = await context.newPage();
    try {
      await popup.goto(url);
      for (let i = 0; i < PAUSE_CYCLES; i++) {
        await pauseAll(popup, Date.now() + 60_000);
        await all(({ waitPaused }) => waitPaused(true));
        await pauseAll(popup, 0);
        await all(({ waitPaused }) => waitPaused(false));
        await all(({ tour }) => tour(1));
      }
    } finally {
      await popup.close();
    }
  });
  await checkRestore(open.find(({ site }) => site === 'youtube'));

  console.log(
    `Leaks passed. ${ROUNDS} navigations, ${POPUP_VISITS} popup visits and ${PAUSE_CYCLES} pause/resume cycles per site, plus YouTube BFCache restore.`,
  );
} finally {
  await context.close();
}
