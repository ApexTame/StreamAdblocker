import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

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
const youtubePage = `<title>Demo Video - YouTube</title><script>
  var ytInitialPlayerResponse = {
    videoDetails: { videoId: 'dQw4w9WgXcQ', author: 'Demo', channelId: '${CREATOR_ID}' },
    adPlacements: [{ id: 1 }],
  };
</script><div id="movie_player"><video></video></div>
<ytd-ad-slot-renderer id="ad-slot">Sponsored</ytd-ad-slot-renderer>`;
const playerResponse = JSON.stringify({
  videoDetails: { videoId: 'dQw4w9WgXcQ', author: 'Demo', channelId: CREATOR_ID },
  adPlacements: [{ id: 1 }],
  streamingData: {},
});
const responses = [
  [/^https:\/\/www\.youtube\.com\/watch/, 'text/html', youtubePage],
  [/^https:\/\/www\.youtube\.com\/youtubei\/v1\/player/, 'application/json', playerResponse],
  [/^https:\/\/www\.twitch\.tv\/demo/, 'text/html', twitchPage],
  [/^https:\/\/kick\.com\/demo/, 'text/html', '<video id="video-player"></video>'],
  [/^https:\/\/www\.peacocktv\.com\//, 'text/html', '<video></video>'],
];

function connect(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let lastId = 0;
  const send = (method, params = {}) =>
    new Promise((resolveCommand, rejectCommand) => {
      lastId += 1;
      pending.set(lastId, [resolveCommand, (message) => rejectCommand(new Error(message))]);
      socket.send(JSON.stringify({ id: lastId, method, params }));
    });

  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.type === 'event') {
      if (message.method === 'network.beforeRequestSent' && message.params.isBlocked) {
        const { request, url: requestUrl } = message.params.request;
        const match = responses.find(([pattern]) => pattern.test(requestUrl));
        void send('network.provideResponse', {
          request,
          statusCode: match ? 200 : 404,
          headers: [
            ['content-type', match?.[1] ?? 'text/plain'],
            ['access-control-allow-origin', '*'],
          ].map(([name, value]) => ({ name, value: { type: 'string', value } })),
          body: { type: 'string', value: match?.[2] ?? '' },
          // A navigation can cancel the request before it is answered.
        }).catch(() => {});
      }
      return;
    }
    const [resolveCommand, rejectCommand] = pending.get(message.id) ?? [];
    pending.delete(message.id);
    if (message.type === 'error') rejectCommand?.(`${message.error}: ${message.message}`);
    else resolveCommand?.(message.result);
  });

  return new Promise((resolveOpen, rejectOpen) => {
    socket.addEventListener('open', () => resolveOpen({ send, close: () => socket.close() }));
    socket.addEventListener('error', () => rejectOpen(new Error('Cannot reach Firefox')));
  });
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

try {
  const address = await new Promise((resolveAddress, rejectAddress) => {
    let output = '';
    const timer = setTimeout(() => rejectAddress(new Error('Firefox did not start')), 30_000);
    firefox.once('exit', () => rejectAddress(new Error('Firefox closed early')));
    firefox.stderr.on('data', (chunk) => {
      output += chunk;
      const match = /WebDriver BiDi listening on (ws:\/\/\S+)/.exec(output);
      if (!match) return;
      clearTimeout(timer);
      resolveAddress(match[1]);
    });
  });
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
    let actual;
    for (let i = 0; i < 50; i++) {
      actual = await read().catch(() => undefined);
      if (JSON.stringify(actual) === JSON.stringify(expected)) return;
      await delay(100);
    }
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

  // The popup renders, and every content script is registered for its site.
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
    ['display', 'youtube_display'],
  );

  const status = (tabId) =>
    inPopup(async (id) => browser.runtime.sendMessage({ type: 'status', tabId: id }), tabId);
  const findTab = (url) =>
    inPopup(async (pattern) => (await browser.tabs.query({ url: pattern }))[0].id, url);

  const isHooked = (tabId) =>
    inPopup(async (id) => browser.tabs.sendMessage(id, { type: 'hooked' }, { frameId: 0 }), tabId);

  // Every site gets its page hooks and answers the popup.
  for (const [url, pattern] of [
    ['https://www.twitch.tv/demo', 'https://www.twitch.tv/*'],
    ['https://kick.com/demo', 'https://kick.com/*'],
    ['https://www.peacocktv.com/watch', 'https://www.peacocktv.com/*'],
  ]) {
    const context = await openTab(url);
    const tabId = await findTab(pattern);
    await waitFor(async () => (await status(tabId))?.state, 'ready');
    await waitFor(() => isHooked(tabId), true);
    if (url.includes('twitch')) {
      assert.deepEqual(
        await evaluate(context, async () => ({
          slot: getComputedStyle(document.getElementById('ad-slot')).display,
          fetch: window.fetch.toString().includes('[native code]'),
        })),
        { slot: 'none', fetch: false },
      );
    }
    await send('browsingContext.close', { context });
  }

  // YouTube ads are removed, and the toolbar badge counts them.
  const youtube = await openTab('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  const youtubeTab = await findTab('https://www.youtube.com/*');
  const readAds = () =>
    evaluate(youtube, async () => ({
      inline: 'adPlacements' in window.ytInitialPlayerResponse,
      fetched:
        'adPlacements' in
        (await (await fetch('https://www.youtube.com/youtubei/v1/player?key=demo')).json()),
      slot: getComputedStyle(document.getElementById('ad-slot')).display !== 'none',
    }));
  const blocked = { inline: false, fetched: false, slot: false };
  assert.deepEqual(await readAds(), blocked);
  await waitFor(
    () => inPopup(async (tabId) => browser.action.getBadgeText({ tabId }), youtubeTab),
    '1',
  );

  // Pausing brings the ads back, and resuming removes them again.
  const setPause = (until) =>
    inPopup(async (youtube) => {
      const stored = await browser.storage.local.get({
        stream: true,
        display: true,
        indicator: false,
        whitelist: [],
      });
      return browser.runtime.sendMessage({ ...stored, pausedUntil: { youtube } });
    }, until);
  assert.equal(await setPause(Date.now() + 60_000), true);
  await waitFor(async () => (await status(youtubeTab))?.state, 'paused');
  await waitFor(readAds, { inline: false, fetched: true, slot: true });
  await send('browsingContext.reload', { context: youtube, wait: 'complete' });
  await waitFor(readAds, { inline: true, fetched: true, slot: true });
  assert.equal(await setPause(Date.now() + 1_000), true);
  await waitFor(readAds, { inline: true, fetched: false, slot: false });

  const requestAllowedTabs = () =>
    inPopup(async () =>
      (await browser.declarativeNetRequest.getSessionRules()).flatMap(
        (rule) => rule.condition.tabIds,
      ),
    );
  assert.deepEqual(await requestAllowedTabs(), []);

  // An allowed creator keeps their video ads.
  const saved = await inPopup(async (creatorId) => {
    const stored = await browser.storage.local.get({
      platforms: { twitch: true, kick: true, peacock: true, youtube: true },
      stream: true,
      display: true,
      indicator: false,
      whitelist: [],
    });
    return browser.runtime.sendMessage({
      ...stored,
      youtube: { video: true, banners: true, whitelist: [creatorId] },
    });
  }, CREATOR_ID);
  assert.equal(saved, true);
  await waitFor(async () => (await readAds()).fetched, true);
  await waitFor(async () => (await status(youtubeTab))?.state, 'whitelisted');
  await waitFor(requestAllowedTabs, [youtubeTab]);

  // Banner styles come and go in open pages, also in one that was opened without them.
  const saveDisplay = (display) =>
    inPopup(
      async (value) =>
        browser.runtime.sendMessage({
          stream: true,
          display: value,
          indicator: false,
          whitelist: [],
        }),
      display,
    );
  assert.equal(await saveDisplay(false), true);
  const twitch = await openTab('https://www.twitch.tv/demo');
  const readSlot = () =>
    evaluate(twitch, async () => getComputedStyle(document.getElementById('ad-slot')).display);
  await waitFor(readSlot, 'block');
  for (const [display, expected] of [
    [true, 'none'],
    [false, 'block'],
    [true, 'none'],
  ]) {
    assert.equal(await saveDisplay(display), true);
    await waitFor(readSlot, expected);
  }

  console.log(
    `Firefox ${capabilities.browserVersion} passed. Popup, content scripts, request rules, badge, pause, live banner switch, and YouTube allow list checked.`,
  );
} finally {
  const exited = new Promise((done) => firefox.once('exit', done));
  if (session) await Promise.race([session.send('browser.close').catch(() => {}), delay(5_000)]);
  else firefox.kill();
  if (firefox.exitCode === null) await Promise.race([exited, delay(5_000)]);
  session?.close();
  // Windows can hold profile files for a moment after Firefox exits.
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    console.warn(`Could not remove the temporary profile ${profile}`);
  }
}
