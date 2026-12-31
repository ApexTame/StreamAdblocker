import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

// Drives Firefox over its built-in WebDriver BiDi server, because Playwright cannot load
// extensions there.
const FIREFOX_PATHS = [
  process.env.FIREFOX_PATH,
  'C:/Program Files/Mozilla Firefox/firefox.exe',
  '/Applications/Firefox.app/Contents/MacOS/firefox',
  '/usr/bin/firefox',
  '/snap/bin/firefox',
];
const EXTENSION_UUID = '5d8f0c1e-6f0b-4b8e-9a51-2f1c7a3e4b60';
const CREATOR_ID = 'UC' + 'a'.repeat(22);
const baseSettings = { stream: true, display: true, indicator: false, whitelist: [] };

const directory = resolve('dist/firefox-mv3');
const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
const extensionId = manifest.browser_specific_settings.gecko.id;
const executable = FIREFOX_PATHS.find((path) => path && existsSync(path));
if (!executable) throw new Error('Firefox not found. Set FIREFOX_PATH to its executable.');

const profile = mkdtempSync(join(tmpdir(), 'stream-adblocker-firefox-'));
writeFileSync(
  join(profile, 'user.js'),
  Object.entries({
    // A known UUID gives the popup a known address.
    'extensions.webextensions.uuids': JSON.stringify({ [extensionId]: EXTENSION_UUID }),
    'app.update.auto': false,
    'browser.shell.checkDefaultBrowser': false,
    'datareporting.policy.dataSubmissionEnabled': false,
    'toolkit.telemetry.reportingpolicy.firstRun': false,
  })
    .map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});`)
    .join('\n'),
);

const twitchPage =
  '<div data-test-selector="sda-container" id="ad-slot">Banner</div>' +
  '<div class="video-player"><video></video></div>';
const cleanPlayer = {
  videoDetails: { videoId: 'dQw4w9WgXcQ', author: 'Demo', channelId: CREATOR_ID },
  streamingData: {},
};
const adPlayer = { ...cleanPlayer, adPlacements: [{ id: 1 }] };
const otherPlayer = {
  videoDetails: { videoId: 'otherVideo1', author: 'Other', channelId: 'UC' + 'b'.repeat(22) },
  streamingData: {},
};
const youtubePage = `<title>Demo Video - YouTube</title><script>
  var ytInitialPlayerResponse = ${JSON.stringify(adPlayer)};
</script><div id="movie_player"><video></video></div>
<ytd-ad-slot-renderer id="ad-slot">Sponsored</ytd-ad-slot-renderer>`;
const kickMaster = 'https://test.us-west-2.playback.live-video.net/api/video/v1/demo.m3u8';
const peacockAsset = { endpoints: [{ url: 'https://cdn.peacocktv.com/demo/master.mpd' }] };
const youtubeUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const twitchUrl = 'https://www.twitch.tv/demo';
const twitchMaster = 'https://usher.ttvnw.net/api/v2/channel/hls/demo.m3u8';
const twitchTrack = 'https://test.playlist.ttvnw.net/native.m3u8';
const twitchLive = '#EXTM3U\n#EXTINF:2,live\nstream.ts\n#EXT-X-TWITCH-PREFETCH:next.ts';
const kickUrl = 'https://kick.com/demo';
const peacockUrl = 'https://www.peacocktv.com/watch';
const json = (data) => ['application/json', JSON.stringify(data)];
const responses = {
  [youtubeUrl]: ['text/html', youtubePage, "require-trusted-types-for 'script'"],
  'https://www.youtube.com/youtubei/v1/player?key=demo': json(adPlayer),
  'https://www.youtube.com/youtubei/v1/player?key=other': json({
    ...otherPlayer,
    adPlacements: [{ id: 2 }],
  }),
  'https://www.youtube.com/cached-player': json(adPlayer),
  'https://www.youtube.com/pagead/adview': ['text/plain', 'youtube-ad-delivered'],
  [twitchUrl]: ['text/html', twitchPage],
  [twitchMaster]: [
    'application/vnd.apple.mpegurl',
    '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720\n' + twitchTrack,
  ],
  [twitchTrack]: [
    'application/vnd.apple.mpegurl',
    twitchLive + '\n#EXT-X-PART:DURATION=0.5,URI="/adsquared/part.m4s"',
  ],
  'https://edge.ads.twitch.tv/v1/ad': ['text/plain', 'twitch-ad-delivered'],
  [kickUrl]: ['text/html', '<video id="video-player"></video>'],
  'https://kick.com/api/v2/channels/demo': json({
    id: 10,
    user_id: 20,
    slug: 'demo',
    livestream: {},
    playback_url: kickMaster,
  }),
  [kickMaster]: [
    'application/vnd.apple.mpegurl',
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000\n1080p.m3u8',
  ],
  'https://web.kick.com/api/v1/stream/10/playback': json({
    video_session: { video_series: 'demo', video_stream_status: 'live', auto_ads_enabled: true },
    playback_url: {
      live: 'https://web.kick.com/ads.m3u8',
      imasdk: 'https://imasdk.googleapis.com/sdk.js',
    },
  }),
  [peacockUrl]: ['text/html', '<video></video>'],
  'https://play.ovp.peacocktv.com/video/playouts/vod': json({
    asset: peacockAsset,
    adInstructions: { dai_PreRollEnabled: 'true', dai_MidRollEnabled: 'true' },
  }),
};

async function withTimeout(promise, ms, operation) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${operation} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function connect(url) {
  const socket = new WebSocket(url);
  const opened = Promise.withResolvers();
  const pending = new Map();
  let lastId = 0;
  let failure;

  function close(error = new Error('Firefox BiDi connection closed')) {
    if (failure) return;
    failure = error;
    opened.reject(error);
    for (const command of pending.values()) command.reject(error);
    pending.clear();
    socket.close();
  }

  async function send(method, params = {}) {
    if (failure) throw failure;
    if (socket.readyState !== WebSocket.OPEN) throw new Error(`Cannot send ${method} to Firefox`);
    const id = ++lastId;
    const command = Promise.withResolvers();
    pending.set(id, command);
    try {
      socket.send(JSON.stringify({ id, method, params }));
      return await withTimeout(command.promise, 15_000, method);
    } finally {
      pending.delete(id);
    }
  }

  socket.addEventListener('open', () => opened.resolve());
  socket.addEventListener('error', () => close(new Error('Firefox BiDi connection failed')));
  socket.addEventListener('close', () => close());
  socket.addEventListener('message', ({ data }) => {
    if (failure) return;
    let message;
    try {
      message = JSON.parse(data);
    } catch (error) {
      close(error);
      return;
    }
    if (message.type === 'event') {
      if (message.method !== 'network.beforeRequestSent' || !message.params.isBlocked) return;
      const { request, url } = message.params.request;
      const [contentType, body, policy] = responses[url] ?? [];
      void send('network.provideResponse', {
        request,
        statusCode: contentType ? 200 : 404,
        headers: [
          ['content-type', contentType ?? 'text/plain'],
          ['access-control-allow-origin', '*'],
          ['cache-control', 'no-store'],
          ...(policy ? [['content-security-policy', policy]] : []),
        ].map(([name, value]) => ({ name, value: { type: 'string', value } })),
        body: { type: 'string', value: body ?? '' },
      }).catch((error) => {
        // A navigation can cancel the request before it is answered.
        if (!error.message.startsWith('no such request:')) close(error);
      });
      return;
    }
    const command = pending.get(message.id);
    if (message.type === 'error')
      command?.reject(new Error(`${message.error}: ${message.message}`));
    else command?.resolve(message.result);
  });

  try {
    await withTimeout(opened.promise, 10_000, 'Firefox BiDi connection');
    return { send, close };
  } catch (error) {
    close(error);
    throw error;
  }
}

const firefox = spawn(
  executable,
  [
    '--headless',
    '--no-remote',
    // On Windows, firefox.exe is a launcher that otherwise exits right away.
    '--wait-for-browser',
    '--remote-debugging-port=0',
    '--profile',
    profile,
  ],
  {
    stdio: ['ignore', 'ignore', 'pipe'],
    // Lets the test open the extension's own popup in this throwaway profile.
    env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
  },
);
let session;
const started = Promise.withResolvers();
firefox.on('error', started.reject);
const exited = new Promise((done) => {
  firefox.once('close', () => {
    started.reject(new Error('Firefox closed early'));
    session?.close();
    done();
  });
});

async function firefoxAddress() {
  let output = '';
  const onData = (chunk) => {
    output += chunk;
    const match = /WebDriver BiDi listening on (ws:\/\/\S+)\s/.exec(output);
    if (match) started.resolve(match[1]);
  };
  firefox.stderr.on('data', onData);
  try {
    return await withTimeout(started.promise, 30_000, 'Firefox startup');
  } finally {
    firefox.stderr.off('data', onData);
  }
}

async function stopFirefox() {
  const running = () => firefox.pid && firefox.exitCode === null && firefox.signalCode === null;
  if (session && running()) {
    // Firefox can close the socket before acknowledging browser.close.
    void session.send('browser.close').catch(() => {});
    await withTimeout(exited, 5_000, 'Firefox shutdown').catch(() => {});
  }
  session?.close();
  if (running()) {
    // On Windows the launcher owns a separate browser process.
    if (process.platform === 'win32') {
      const result = spawnSync('taskkill', ['/PID', String(firefox.pid), '/T', '/F'], {
        timeout: 5_000,
        windowsHide: true,
      });
      if (result.status !== 0) firefox.kill('SIGKILL');
    } else {
      firefox.kill('SIGKILL');
    }
  }
  try {
    await withTimeout(exited, 5_000, 'Firefox process exit');
  } finally {
    firefox.stderr.destroy();
    firefox.unref();
  }
}

try {
  const address = await firefoxAddress();
  session = await connect(`${address}/session`);
  const { send } = session;
  const { capabilities } = await send('session.new', { capabilities: {} });
  await send('session.subscribe', { events: ['network.beforeRequestSent'] });
  await send('network.addIntercept', {
    phases: ['beforeRequestSent'],
    urlPatterns: [{ type: 'pattern', protocol: 'https' }],
  });
  await send('webExtension.install', { extensionData: { type: 'path', path: directory } });

  const openTab = async (url) => {
    const { context } = await send('browsingContext.create', { type: 'tab' });
    await send('browsingContext.navigate', { context, url, wait: 'complete' });
    return context;
  };
  const evaluate = async (context, fn, ...args) => {
    const { result, exceptionDetails } = await send('script.evaluate', {
      expression: `(${fn})(...${JSON.stringify(args)}).then((value) => JSON.stringify(value))`,
      target: { context },
      awaitPromise: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.text);
    return result.value === undefined ? undefined : JSON.parse(result.value);
  };
  const waitFor = async (read, expected) => {
    const deadline = performance.now() + 5_000;
    let actual;
    do {
      actual = await read();
      if (isDeepStrictEqual(actual, expected)) return;
      await delay(100);
    } while (performance.now() < deadline);
    assert.deepEqual(actual, expected);
  };

  // Automation may not navigate to extension pages, so the browser window opens the popup itself.
  const popupUrl = `moz-extension://${EXTENSION_UUID}/index.html`;
  const chromeTree = await send('browsingContext.getTree', { maxDepth: 0, 'moz:scope': 'chrome' });
  await evaluate(
    chromeTree.contexts[0].context,
    async (url) => {
      const triggeringPrincipal = Services.scriptSecurityManager.getSystemPrincipal();
      gBrowser.addTab(url, { triggeringPrincipal });
    },
    popupUrl,
  );
  let popup;
  await waitFor(async () => {
    const { contexts } = await send('browsingContext.getTree', { maxDepth: 0 });
    popup = contexts.find(({ url }) => url === popupUrl)?.context;
    return popup !== undefined;
  }, true);
  const inPopup = (fn, ...args) => evaluate(popup, fn, ...args);

  await waitFor(() => inPopup(async () => document.querySelectorAll('.ta-tabs button').length), 4);
  await waitFor(
    () =>
      inPopup(async () =>
        (await browser.scripting.getRegisteredContentScripts()).map(({ id }) => id).sort(),
      ),
    [
      'bridge',
      'display',
      'kick-bridge',
      'kick-page',
      'peacock-bridge',
      'peacock-page',
      'stream',
      'youtube-bridge',
      'youtube-display',
      'youtube-page',
    ],
  );
  assert.deepEqual(
    (await inPopup(async () => browser.declarativeNetRequest.getEnabledRulesets())).sort(),
    ['display', 'youtube_display', 'youtube_video'],
  );

  const status = (tabId) =>
    inPopup(async (id) => browser.runtime.sendMessage({ type: 'status', tabId: id }), tabId);
  const findTab = (url) =>
    inPopup(async (url) => (await browser.tabs.query({ url }))[0].id, new URL('/*', url).href);
  const readSlot = (context) =>
    evaluate(context, async () => getComputedStyle(document.getElementById('ad-slot')).display);

  const isHooked = (tabId) =>
    inPopup(async (id) => browser.tabs.sendMessage(id, { type: 'hooked' }, { frameId: 0 }), tabId);

  const fetchText = (context, url) =>
    evaluate(
      context,
      async (address) => {
        const response = await fetch(address);
        if (!response.ok) throw new Error(`Fixture returned ${response.status}`);
        return response.text();
      },
      url,
    );
  for (const url of [twitchUrl, kickUrl, peacockUrl]) {
    const context = await openTab(url);
    const tabId = await findTab(url);
    await waitFor(async () => (await status(tabId))?.state, 'ready');
    await waitFor(() => isHooked(tabId), true);
    if (url === twitchUrl) {
      assert.equal(await readSlot(context), 'none');
      assert.equal(await fetchText(context, 'https://edge.ads.twitch.tv/v1/ad'), '');
      await fetchText(context, twitchMaster);
      assert.equal(await fetchText(context, twitchTrack), twitchLive);
    } else if (url === kickUrl) {
      const playback = await fetchText(context, 'https://web.kick.com/api/v1/stream/10/playback');
      assert.deepEqual(JSON.parse(playback), {
        video_session: {
          video_series: 'demo',
          video_stream_status: 'live',
          auto_ads_enabled: false,
        },
        playback_url: { live: kickMaster, imasdk: '' },
      });
    } else {
      const playout = await fetchText(context, 'https://play.ovp.peacocktv.com/video/playouts/vod');
      assert.deepEqual(JSON.parse(playout), {
        asset: peacockAsset,
        adInstructions: { dai_PreRollEnabled: 'false', dai_MidRollEnabled: 'false' },
      });
    }
    await send('browsingContext.close', { context });
  }

  const youtube = await openTab(youtubeUrl);
  const youtubeTab = await findTab(youtubeUrl);
  const readAds = async () => {
    const { inline, raw, original, parsed, slot } = await evaluate(youtube, async () => {
      const player = await fetch('/youtubei/v1/player?key=demo');
      // An unclassified endpoint reaches Response.json without going through the fetch rewrite.
      const cached = await fetch('/cached-player');
      return {
        inline: window.ytInitialPlayerResponse,
        raw: await player.text(),
        original: await cached.clone().text(),
        parsed: await cached.json(),
        slot: getComputedStyle(document.getElementById('ad-slot')).display !== 'none',
      };
    });
    assert.deepEqual(JSON.parse(original), adPlayer);
    return { inline, fetched: JSON.parse(raw), parsed, slot };
  };
  const blocked = { inline: cleanPlayer, fetched: cleanPlayer, parsed: cleanPlayer, slot: false };
  const paused = { inline: adPlayer, fetched: adPlayer, parsed: adPlayer, slot: true };
  const readAdRequest = () => fetchText(youtube, '/pagead/adview');
  assert.deepEqual(await readAds(), blocked);
  assert.equal(await readAdRequest(), '');
  await waitFor(
    () => inPopup(async (tabId) => browser.action.getBadgeText({ tabId }), youtubeTab),
    '1',
  );

  const saveSettings = async (overrides = {}) => {
    const saved = await inPopup(async (settings) => browser.runtime.sendMessage(settings), {
      ...baseSettings,
      ...overrides,
    });
    assert.equal(saved, true);
  };
  const setPause = async (until) => {
    const saved = await inPopup(
      (until) => browser.runtime.sendMessage({ type: 'pause', platform: 'youtube', until }),
      until,
    );
    assert.equal(saved, true);
  };
  const sessionRules = () =>
    inPopup(async () =>
      (await browser.declarativeNetRequest.getSessionRules()).map(
        ({ action, condition, priority }) => ({
          action: action.type,
          priority,
          initiatorDomains: condition.initiatorDomains?.sort(),
          tabIds: condition.tabIds ?? null,
        }),
      ),
    );
  const siteAllow = {
    action: 'allow',
    priority: 2,
    initiatorDomains: ['youtube-nocookie.com', 'youtube.com'],
    tabIds: null,
  };
  assert.deepEqual(await sessionRules(), []);
  await setPause(Date.now() + 60_000);
  await waitFor(async () => (await status(youtubeTab))?.state, 'paused');
  await waitFor(sessionRules, [siteAllow]);
  await waitFor(readAds, { ...paused, inline: cleanPlayer });
  assert.equal(await readAdRequest(), 'youtube-ad-delivered');
  await send('browsingContext.reload', { context: youtube, wait: 'complete' });
  await waitFor(readAds, paused);
  await waitFor(sessionRules, [siteAllow]);
  const resumeAt = Date.now() + 1_000;
  await setPause(resumeAt);
  await waitFor(sessionRules, []);
  assert.ok(Date.now() >= resumeAt, 'YouTube request allowance ended before the pause expired');
  await waitFor(readAds, { ...blocked, inline: adPlayer });
  assert.equal(await readAdRequest(), '');

  await saveSettings({ youtube: { whitelist: [CREATOR_ID] } });
  await waitFor(async () => (await status(youtubeTab))?.state, 'whitelisted');
  await waitFor(sessionRules, [{ ...siteAllow, tabIds: [youtubeTab] }]);
  await waitFor(readAds, { ...paused, slot: false });
  assert.equal(await readAdRequest(), 'youtube-ad-delivered');
  assert.deepEqual(
    JSON.parse(await fetchText(youtube, '/youtubei/v1/player?key=other')),
    otherPlayer,
  );

  await saveSettings();
  await waitFor(sessionRules, []);
  await waitFor(readAds, { ...blocked, inline: adPlayer });
  assert.equal(await readAdRequest(), '');

  const readCard = () =>
    evaluate(youtube, async () => {
      const root = document.querySelector('[data-ta-ad-overlay="blocked"]')?.shadowRoot;
      if (!root) return null;
      const lines = [...root.querySelectorAll('.ta-card-text > *')].map((line) => line.textContent);
      const { display } = getComputedStyle(root.querySelector('.ta-card'));
      return { counted: /^[1-9]\d* ads? blocked$/.test(lines[0]), site: lines[1], display };
    });
  assert.equal(await readCard(), null);
  await saveSettings({ youtube: { indicator: true } });
  await waitFor(readCard, { counted: true, site: 'on youtube.com', display: 'flex' });
  await waitFor(readCard, null);

  await saveSettings({ display: false });
  const twitch = await openTab(twitchUrl);
  await waitFor(() => readSlot(twitch), 'block');
  for (const display of [true, false, true]) {
    const saved = await inPopup(
      (checked) =>
        browser.runtime.sendMessage({
          type: 'toggle',
          platform: 'twitch',
          option: 'display',
          checked,
        }),
      display,
    );
    assert.equal(saved, true);
    await waitFor(() => readSlot(twitch), display ? 'none' : 'block');
  }

  console.log(
    `Firefox ${capabilities.browserVersion} passed. Popup, content scripts, request rules, badge, pause, live banner switch, and YouTube allow list checked.`,
  );
} finally {
  await stopFirefox();
  // Windows can hold profile files for a moment after Firefox exits.
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    console.warn(`Could not remove the temporary profile ${profile}`);
  }
}
