import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { chromium } from 'playwright-core';
import { observeTwitchVideo } from './twitchVideo.mjs';

const { version } = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));

const directory = resolve('dist/chrome-mv3');
const context = await chromium.launchPersistentContext('', {
  headless: true,
  executablePath: process.env.CHROMIUM_PATH || chromium.executablePath(),
  args: ['--disable-extensions-except=' + directory, '--load-extension=' + directory],
});

context.setDefaultTimeout(5000);
const errors = [];
context.on('weberror', (event) => errors.push(event.error().message));

// Playwright's action timeout does not apply to evaluate(), including service worker calls.
async function evaluate(target, fn, arg) {
  let timer;
  const timeout = new Error('Browser evaluation timed out');
  try {
    return await Promise.race([
      target.evaluate(fn, arg),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(timeout), 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function expectEventually(read, expected) {
  let value = await read();
  for (let i = 0; i < 50 && !isDeepStrictEqual(value, expected); i++) {
    await delay(100);
    value = await read();
  }
  assert.deepEqual(value, expected);
}

await context.addInitScript(() => {
  globalThis.readXhr = async (url, responseType = '', xhr = new XMLHttpRequest()) => {
    xhr.open('GET', url);
    xhr.responseType = responseType;
    xhr.timeout = 4000;
    await new Promise((resolve, reject) => {
      xhr.onload = resolve;
      xhr.onerror = xhr.onabort = xhr.ontimeout = (event) => reject(new Error('XHR ' + event.type));
      xhr.send();
    });
    const text =
      responseType === 'arraybuffer' ? new TextDecoder().decode(xhr.response) : xhr.responseText;
    return { status: xhr.status, text };
  };
  globalThis.waitForMessage = (matches) =>
    new Promise((resolve) => {
      const listener = ({ data }) => {
        if (!matches(data)) return;
        globalThis.removeEventListener('message', listener);
        resolve();
      };
      globalThis.addEventListener('message', listener);
    });
  globalThis.requestToken = (login, headers) =>
    fetch('https://gql.twitch.tv/gql', {
      method: 'POST',
      headers: { 'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko', ...headers },
      body: JSON.stringify({
        operationName: 'PlaybackAccessToken',
        variables: { isLive: true, isVod: false, login, playerType: 'site' },
      }),
    });
  globalThis.askWorker = async (player, message, expectActivity = false) => {
    let timer;
    try {
      const activity =
        expectActivity &&
        globalThis.waitForMessage((data) => data?.twitchAdblockerActivity?.state === 'blocking');
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Worker timed out')), 5000);
        player.onmessage = async ({ data }) => {
          await activity;
          resolve(data);
        };
        player.onerror = (event) => reject(new Error(event.message));
        player.postMessage(message);
      });
    } finally {
      clearTimeout(timer);
      player.terminate();
    }
  };
});

const master = 'https://usher.ttvnw.net/api/v2/channel/hls/demo.m3u8?token=orig&sig=orig';
const cdn = 'https://test.playlist.ttvnw.net/';
const avatarUrl = 'https://static-cdn.jtvnw.net/jtv_user_pictures/demo-profile_image-70x70.png';
const silentAvatarUrl =
  'https://static-cdn.jtvnw.net/user-default-pictures-uv/silent-profile_image-70x70.png';
const mockPage = [
  '<div data-a-target="channel-info-content"><img class="tw-image-avatar" src="' +
    avatarUrl +
    '" alt="demo" /><h1>demo</h1></div>',
  '<div data-test-selector="sda-container">Banner</div>',
  '<div data-a-target="shoppable-ad-surface">Shop overlay</div>',
  '<div data-a-target="shoppable-video-card">Quick Shop</div>',
  '<div class="video-player__overlay"><div><span data-a-target="video-ad-label">Ad break</span><span data-a-target="video-ad-countdown"></span></div></div>',
  '<div class="video-player" style="width:800px;height:450px"><video></video><video muted></video></div>',
  '<div id="chat">Chat</div>',
].join('');
const media = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:44\n#EXTINF:2,';
const clean = media + 'live\n' + cdn + 'stream.ts';
const ad = media + 'Amazon|ad\n' + cdn + 'commercial.ts';
let nativeMedia = ad;
const csaiUrl = 'https://edge.ads.twitch.tv/v1/ad';
const nativeAd = { status: 200, text: 'native-ad-response' };
const blockedAd = { status: 200, text: '' };
const readCsai = (tab) =>
  evaluate(
    tab,
    async (url) => {
      const response = await fetch(url);
      return { status: response.status, text: await response.text() };
    },
    csaiUrl,
  );
const holdPage = Promise.withResolvers();
let capturedPageTokenReq = null;
let capturedSubTokenPlayerType = null;

await context.route('https://**/*', async (route) => {
  const req = route.request();
  const url = req.url();
  const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
  const serve = (body, contentType = 'text/plain', policy) =>
    route.fulfill({
      body,
      headers: policy ? { ...headers, 'content-security-policy': policy } : headers,
      contentType,
    });
  const serveJson = (data) => serve(JSON.stringify(data), 'application/json');
  if (url.endsWith('/xhr-control')) return serve('native-control');
  if (url === 'https://www.twitch.tv/hold') {
    await holdPage.promise;
    return serve('');
  }
  if (url === 'https://www.twitch.tv/silent') {
    // No DOM avatar at all (simulates Theatre mode / collapsed channel bar).
    return serve('<div class="video-player"><video></video></div>', 'text/html');
  }
  if (url.startsWith('https://www.twitch.tv/') || url === 'https://example.org/') {
    return serve(mockPage, 'text/html');
  }
  if (url === 'https://kick.com/streamer') {
    return serve(
      '<header><img src="https://files.kick.com/images/user/1/profile_image/viewer.webp" alt="Viewer" /></header><div id="channel-username">streamer</div><div class="kick-player" style="width:800px;height:450px"><video id="video-player"></video></div>',
      'text/html',
    );
  }
  if (url === 'https://kick.com/api/v2/channels/streamer') {
    return serveJson({
      id: 10,
      user_id: 20,
      slug: 'streamer',
      playback_url: 'https://test.us-west-2.playback.live-video.net/api/video/v1/streamer.m3u8',
      user: {
        username: 'Streamer',
        profile_pic: 'https://files.kick.com/images/user/20/profile_image/streamer.webp',
      },
      livestream: { session_title: 'Live' },
    });
  }
  if (url === 'https://test.us-west-2.playback.live-video.net/api/video/v1/streamer.m3u8') {
    return serve('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000\n1080p.m3u8');
  }
  if (url === 'https://web.kick.com/api/v1/stream/10/playback') {
    return serveJson({
      video_session: {
        video_series: 'streamer',
        video_stream_status: 'live',
        auto_ads_enabled: true,
      },
      playback_url: {
        live: 'https://web.kick.com/api/v1/stream/manifest.m3u8?ads=1',
        imasdk: 'https://imasdk.googleapis.com/sdk.js',
      },
      video_player: {
        ima_sdk: { initiate_sdk: true, sdk_available: true },
        google_ads_sdk: { initiate_sdk: true, sdk_available: true },
      },
    });
  }
  if (url === 'https://stream.kick.com/ivs/v1/10/media/hls/1080p.m3u8') {
    return serve(
      [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-MEDIA-SEQUENCE:0',
        '#EXTINF:5.0,',
        'https://pubads.g.doubleclick.net/ad/preroll.ts',
        '#EXT-X-DISCONTINUITY',
        '#EXTINF:4.0,',
        'https://stream.kick.com/ivs/v1/10/media/hls/clean0.ts',
        '#EXT-X-ENDLIST',
      ].join('\n'),
    );
  }
  if (url === 'https://static.twitchcdn.net/assets/amazon-ivs-wasmworker.min-test.js') {
    return serve(
      'onmessage = async ({data}) => {if(data[0]) await fetch(data[0]); postMessage(await (await fetch(data[1])).text())};',
      'application/javascript',
    );
  }
  if (url === 'https://player.live-video.net/amazon-ivs-worker.js') {
    return serve(
      'onmessage = async ({ data }) => { postMessage(await (await fetch(data)).text()); };',
      'application/javascript',
    );
  }
  if (
    url ===
    'https://www.peacocktv.com/watch/asset/tv/law-and-order-special-victims-unit/7323295882704556112'
  ) {
    return serve(
      '<title>Law & Order: Special Victims Unit - Peacock</title><div class="playback-container" style="width:800px;height:450px"><video></video></div>',
      'text/html',
      "img-src 'self'; style-src 'self' 'unsafe-inline'",
    );
  }
  if (url === 'https://www.youtube.com/watch?v=dQw4w9WgXcQ') {
    return serve(
      '<title>Demo Video - YouTube</title>' +
        '<div id="owner"><div id="avatar"><img src="https://yt3.ggpht.com/demo-avatar=s88" /></div>' +
        '<div id="channel-name"><a href="/@demo">DemoCreator</a></div></div>' +
        '<div id="movie_player"><video class="html5-main-video"></video></div>' +
        '<ytd-ad-slot-renderer id="yt-ad-slot">Sponsored</ytd-ad-slot-renderer>',
      'text/html',
    );
  }
  if (
    url === 'https://www.youtube.com/watch?v=creatorVid1' ||
    url === 'https://www.youtube-nocookie.com/embed/creatorVid1'
  ) {
    return serve(
      `<title>Creator Video - YouTube</title><script>
        addEventListener('load', () => setTimeout(() => {
          globalThis.ytInitialPlayerResponse = {
            videoDetails: { videoId: 'creatorVid1', author: 'Demo', channelId: 'UC${'a'.repeat(22)}' },
            adPlacements: [{ id: 1 }],
          };
          globalThis.inlineHasAds = 'adPlacements' in ytInitialPlayerResponse;
        }, 300));
      </script><div id="movie_player"><video></video></div>`,
      'text/html',
    );
  }
  if (url === 'https://www.youtube.com/watch?v=heldVideo12') {
    return serve(
      `<title>Held Video - YouTube</title><script>
        var ytInitialPlayerResponse = {
          videoDetails: { videoId: 'heldVideo12', author: 'Demo' }, adPlacements: [{ id: 1 }],
        };
        const player = document.createElement('div');
        player.id = 'movie_player';
        player.append(document.createElement('video'));
        player.getPlayerResponse = () => ytInitialPlayerResponse;
        player.getPlayerStateObject = () => ({ isBuffering: true });
        player.getStatsForNerds = () => ({ buffer_health_seconds: '0.00 s', resolution: '0x0' });
        globalThis.reloads = [];
        player.loadVideoById = (id, position) => globalThis.reloads.push([id, position]);
        document.documentElement.append(player);
      </script>`,
      'text/html',
      "require-trusted-types-for 'script'",
    );
  }
  if (url.startsWith('https://www.youtube.com/youtubei/v1/player')) {
    return serveJson({
      videoDetails: { videoId: 'dQw4w9WgXcQ', title: 'Demo Video' },
      adPlacements: [{ adPlacementRenderer: { id: 'pre1' } }],
      playerAds: [{ playerLegacyDesktopWatchAdsRenderer: {} }],
      adSlots: [{ adSlotRenderer: {} }],
      streamingData: { formats: [{ itag: 22 }] },
    });
  }
  if (url.startsWith('https://www.youtube.com/youtubei/v1/get_watch')) {
    return serve(
      '[' +
        JSON.stringify({
          playerResponse: {
            videoDetails: { videoId: 'dQw4w9WgXcQ', title: 'Demo } "Video" 🎬' },
            adPlacements: [{ id: 'watch-ad' }],
          },
        }) +
        ',\r\n' +
        JSON.stringify({ watchNextResponse: { title: 'Next' } }) +
        ']',
      'application/json',
    );
  }
  if (url.startsWith('https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence')) {
    return serveJson({
      entries: [
        { command: { reelWatchEndpoint: { videoId: 'realShort1' } } },
        {
          command: {
            reelWatchEndpoint: { videoId: 'adShort1', adClientParams: { isAd: true } },
          },
        },
      ],
    });
  }
  if (url.startsWith('https://www.youtube.com/youtubei/v1/browse')) {
    return serveJson({
      contents: [{ adSlotRenderer: { id: 'feed-ad' } }, { videoRenderer: { videoId: 'real1' } }],
    });
  }
  if (url.startsWith('https://www.youtube.com/youtubei/v1/dynamic_test')) {
    return serveJson({
      videoDetails: { videoId: 'dQw4w9WgXcQ' },
      adPlacements: [{ id: 'dyn-ad' }],
      auxiliaryUi: {
        messageRenderers: {
          bkaEnforcementMessageViewModel: { title: 'Enforcement' },
        },
      },
    });
  }
  if (url.startsWith('https://www.youtube.com/pagead/')) {
    return serve('ad-ping', 'text/plain');
  }
  if (url === 'https://play.ovp.peacocktv.com/video/playouts/vod') {
    return serveJson({
      asset: {
        endpoints: [
          {
            url: 'https://g005-sf-us-cmaf-prd-fy.cdn.peacocktv.com/pub/global/svu/master_cmaf.mpd',
          },
        ],
      },
      protection: {
        type: 'WIDEVINE',
        licenceAcquisitionUrl: 'https://play.ovp.peacocktv.com/drm',
      },
      adInstructions: { dai_PreRollEnabled: 'true', dai_MidRollEnabled: 'true' },
      thirdParties: { FREEWHEEL: { contentId: 'svu-s28e1' } },
    });
  }
  if (
    url === 'https://pconfig-prd.cdn.peacocktv.com/js/20.0.2-4/peacock/browser/browser-config.json'
  ) {
    return serveJson({
      default: {
        defaultPlayer: 'Tape',
        requestSlePreroll: true,
        addons: { adInsertion: { enabled: true } },
      },
    });
  }
  if (url === 'https://gql.twitch.tv/gql') {
    const { operationName, variables, query } = JSON.parse(req.postData() || '{}');
    const { login, playerType } = variables ?? {};
    const userResponse = (user) => serveJson({ data: { user } });
    const tokenResponse = (value, signature) =>
      serveJson({ data: { streamPlaybackAccessToken: { value, signature } } });
    if (operationName === 'ChannelShell' && login === 'sidebar') {
      return userResponse(
        Array.from({ length: 140 }, (_, i) => ({
          login: 'other_' + i,
          displayName: 'Other' + i,
          profileImageURL: 'https://static-cdn.jtvnw.net/jtv_user_pictures/other_' + i + '.png',
          self: { subscriptionBenefit: { tier: '1000' } },
        })),
      );
    }
    if (operationName === 'ChannelShell' && login === 'silent') {
      return userResponse({
        login,
        displayName: 'Silent',
        profileImageURL: silentAvatarUrl,
        self: { subscriptionBenefit: { id: 'sub-silent', tier: '1000' } },
      });
    }
    if (operationName === 'PlaybackAccessToken' && login === 'silent') {
      capturedSubTokenPlayerType = playerType;
      return tokenResponse(JSON.stringify({ channel: login, hide_ads: true }), 'sig-sub');
    }
    const headers = req.headers();
    if (operationName === 'PlaybackAccessToken' && login === 'demo' && playerType) {
      capturedPageTokenReq ??= {
        playerType,
        hasDeviceId: Boolean(headers['x-device-id'] || headers['device-id']),
        hasAuth: Boolean(headers.authorization),
      };
    }
    // The fallback lookup must never supply the DOM or ChannelShell values under test.
    if (typeof query === 'string' && query.includes('profileImageURL')) return userResponse(null);
    if (typeof query === 'string' && query.includes('videos('))
      return userResponse({ videos: { edges: [] } });
    return tokenResponse('tok-' + (playerType || 'backup'), 'sig-backup');
  }
  const primary = url.startsWith('https://usher.ttvnw.net/api/v2/channel/hls/demo.m3u8');
  if (primary || url.startsWith('https://usher.ttvnw.net/api/v2/channel/hls/silent.m3u8')) {
    const path = primary && url.includes('sig=sig-backup') ? 'fresh' : 'native';
    return serve(
      '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720,CODECS="avc1.1,mp4a.40.2"\n' +
        cdn +
        path +
        '.m3u8',
    );
  }
  if (url === cdn + 'native.m3u8') return serve(nativeMedia);
  if (url === cdn + 'fresh.m3u8') {
    return serve(clean + '\n#EXT-X-TWITCH-PREFETCH:' + cdn + 'adsquared/next.ts');
  }
  if (url === avatarUrl || url === 'https://yt3.ggpht.com/demo-avatar=s88') {
    return route.fulfill({
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=',
        'base64',
      ),
      contentType: 'image/png',
    });
  }
  if (url.startsWith('https://edge.ads.twitch.tv/')) return serve(nativeAd.text);
  await route.abort();
});

try {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const registrations = () =>
    evaluate(worker, async () =>
      (await chrome.scripting.getRegisteredContentScripts()).map((item) => item.id).sort(),
    );
  const scripts = {
    twitch: ['bridge', 'display', 'stream'],
    kick: ['kick-bridge', 'kick-page'],
    peacock: ['peacock-bridge', 'peacock-page'],
    youtube: ['youtube-bridge', 'youtube-display', 'youtube-page'],
  };
  const expectScripts = async (disabled) => {
    const expected = Object.entries(scripts)
      .flatMap(([site, ids]) => (site === disabled ? [] : ids))
      .sort();
    await expectEventually(registrations, expected);
  };
  const tabIdFor = async (tab) => {
    const ids = await evaluate(
      worker,
      async (url) =>
        (await chrome.tabs.query({})).filter((item) => item.url === url).map((item) => item.id),
      tab.url(),
    );
    assert.equal(ids.length, 1, 'Expected a unique tab for this URL');
    assert.equal(typeof ids[0], 'number');
    return ids[0];
  };
  const readCounters = (id) =>
    evaluate(
      worker,
      (tabId) => chrome.tabs.sendMessage(tabId, { type: 'counters' }, { frameId: 0 }),
      id,
    );
  const readStorage = (key) =>
    evaluate(worker, async (key) => (await chrome.storage.local.get(key))[key], key);
  const readTotals = () => readStorage('blockedByPlatform');
  const readTimeSaved = () => readStorage('timeSavedByPlatform');
  await expectScripts();

  const matchedRules = await evaluate(worker, async () => {
    const matched = [];
    for (const initiator of ['https://www.twitch.tv', 'https://example.org']) {
      for (const url of [
        'https://edge.ads.twitch.tv/v1/ad',
        'https://aax.amazon-adsystem.com/e/dtb.js',
        'https://gql.twitch.tv/gql',
        'https://m.media-amazon.com/ad.mp4',
      ]) {
        const type = url.endsWith('.mp4') ? 'media' : 'script';
        const result = await chrome.declarativeNetRequest.testMatchOutcome({
          url,
          initiator,
          type,
        });
        matched.push(result.matchedRules.map((rule) => rule.rulesetId));
      }
    }
    return matched;
  });
  assert.deepEqual(matchedRules, [['display'], ['display'], [], ['display'], [], [], [], []]);

  const page = await context.newPage();
  // The toolbar can update before the page receives the saved settings.
  await page.addInitScript(() => {
    globalThis.addEventListener('message', ({ data }) => {
      if (data?.twitchAdblockerSettings)
        globalThis.streamEnabled = !data.twitchAdblockerSettings.paused;
    });
  });
  const waitForStream = (enabled) =>
    page.waitForFunction((expected) => globalThis.streamEnabled === expected, enabled);
  await page.goto('https://www.twitch.tv/demo');

  // Display filtering hides banners, shoppable cards and empty ad countdowns.
  const banner = page.getByText('Banner');
  assert.equal(await banner.isVisible(), false);
  assert.equal(await page.getByText('Quick Shop').isVisible(), false);
  assert.equal(await page.getByText('Shop overlay').isVisible(), false);
  assert.equal(await page.getByText('Ad break').isVisible(), false);
  assert.equal(await page.getByText('Chat').isVisible(), true);

  // Page GQL PlaybackAccessToken is rewritten to embed without device-id, keeping auth.
  await evaluate(page, async () => {
    await globalThis.requestToken('demo', {
      'X-Device-Id': 'original-device',
      Authorization: 'OAuth user-session',
    });
  });
  assert.deepEqual(capturedPageTokenReq, {
    playerType: 'embed',
    hasDeviceId: false,
    hasAuth: true,
  });

  assert.deepEqual(await readCsai(page), blockedAd);
  const xhrChecks = await evaluate(page, async () => {
    const xhr = new XMLHttpRequest();
    return [
      await globalThis.readXhr('https://edge.ads.twitch.tv/v1/xhr', '', xhr),
      await globalThis.readXhr('/xhr-control', '', xhr),
    ];
  });
  assert.deepEqual(xhrChecks, [blockedAd, { status: 200, text: 'native-control' }]);

  const fromPage = () =>
    evaluate(
      page,
      async ([masterUrl, track]) => {
        await fetch(masterUrl);
        return (await fetch(track)).text();
      },
      [master, cdn + 'native.m3u8'],
    );
  assert.equal(await fromPage(), clean);

  const readBadge = (tabId) =>
    evaluate(worker, (id) => chrome.action.getBadgeText({ tabId: id }), tabId);
  const waitForBadge = (tabId, expected) => expectEventually(() => readBadge(tabId), expected);

  // Toolbar badge reflects the blocked ads count on this Twitch tab (2 CSAI + 1 video break = 3).
  const twitchTabId = await tabIdFor(page);
  await waitForBadge(twitchTabId, '3');
  assert.deepEqual(
    await evaluate(
      worker,
      (tabId) => chrome.action.getBadgeBackgroundColor({ tabId }),
      twitchTabId,
    ),
    [16, 28, 63, 255],
  );

  // Bridge reads the channel's jtvnw.net profile picture, display name, and known ad duration.
  const counters = await readCounters(twitchTabId);
  assert.equal(counters.avatar, avatarUrl);
  assert.equal(counters.displayName, 'demo');
  assert.equal(counters.savedSec, 2);
  assert.deepEqual(counters.kinds, { video: 3 });

  // Badge stays hidden by default so viewing is completely unobstructed.
  const badge = page.locator('[data-ta-ad-overlay="blocking"]');
  const fallback = badge.locator('.ta-badge-fallback');
  assert.equal(await badge.count(), 0);

  const popup = await context.newPage();
  await popup.goto(worker.url().replace('background.js', 'index.html'));
  await popup.getByRole('heading', { name: 'Stream Adblocker', level: 1 }).waitFor();

  // The popup follows the browser until the user picks the other theme, also after opening it again.
  const LIGHT = 'rgb(255, 255, 255)';
  const DARK = 'rgb(18, 22, 31)';
  const background = () => evaluate(popup, () => getComputedStyle(document.body).backgroundColor);
  for (const [colorScheme, own, picked, theme] of [
    ['light', LIGHT, DARK, 'dark'],
    ['dark', DARK, LIGHT, 'light'],
  ]) {
    await popup.emulateMedia({ colorScheme });
    await popup.reload();
    assert.equal(await background(), own);
    await popup.getByRole('button', { name: `Use ${theme} theme` }).click();
    assert.equal(await background(), picked);
    await popup.waitForFunction(
      async (value) => (await chrome.storage.local.get('theme')).theme === value,
      theme,
    );
    await popup.reload();
    await popup.getByRole('button', { name: `Use ${colorScheme} theme` }).click();
    assert.equal(await background(), own);
    await popup.waitForFunction(async () => !(await chrome.storage.local.get('theme')).theme);
    assert.equal(await readStorage('theme'), undefined);
  }

  // Home shows every platform enabled by default with separate local counts and known time saved.
  await popup.waitForFunction(
    () =>
      document.querySelector('.ta-total-blocked')?.textContent === '3 blocked' &&
      document.querySelector('.ta-total-saved')?.textContent === '2s saved',
  );
  const blockedByPlatform = await readTotals();
  assert.deepEqual(blockedByPlatform, { twitch: 3, kick: 0, peacock: 0, youtube: 0 });
  assert.deepEqual(await readTimeSaved(), { twitch: 2, kick: 0, peacock: 0, youtube: 0 });
  const twitchTotal = '3 blocked · 2s saved';

  // Shows the options of one platform at a time.
  const openOptions = async (name) => {
    await popup.getByRole('button', { name, exact: true }).click();
    await popup.getByRole('group', { name: name + ' options' }).waitFor();
    assert.equal(await popup.locator('.ta-tabs [aria-pressed="true"]').count(), 1);
  };
  await popup.getByRole('group', { name: 'Twitch options' }).waitFor();
  for (const [name, id, count, options] of [
    ['Twitch', 'twitch', twitchTotal, ['stream', 'display']],
    ['Kick', 'kick', '', ['kick-live', 'kick-vod', 'kick-end-stream', 'kick-banners']],
    ['Peacock', 'peacock', '', ['peacock-vod', 'peacock-live']],
    ['YouTube', 'youtube', '', ['youtube-video', 'youtube-banners']],
  ]) {
    await openOptions(name);
    assert.equal(await popup.locator('.ta-option-count').textContent(), count);
    for (const option of [`platform-${id}`, ...options]) {
      assert.equal(await popup.locator('#' + option).isChecked(), true);
    }
  }

  const focused = (selector) =>
    popup.waitForFunction((value) => document.activeElement?.matches(value), selector);

  // The changelog opens inside the popup and returns focus to the button that opened it.
  await popup.getByRole('button', { name: 'What’s new' }).click();
  await popup.getByRole('heading', { name: 'What’s new', level: 1 }).waitFor();
  const dates = await popup
    .getByRole('region', { name: 'Release notes' })
    .getByRole('heading', { level: 2 })
    .allTextContents();
  const releases = dates.filter((date) => date !== 'Unreleased').map((date) => Date.parse(date));
  assert.ok(
    releases.length > 1 &&
      releases.every(
        (date, index) => Number.isFinite(date) && (!index || date < releases[index - 1]),
      ),
  );
  await popup.getByText(`v${version}`).waitFor();
  await popup.getByRole('link', { name: 'Have Feedback? Report it.' }).waitFor();
  await focused('[aria-label="Back"]');
  await popup.getByRole('button', { name: 'Back' }).click();
  await focused('.ta-footer button:first-child');

  // Focus survives the disabled state while saving.
  await openOptions('Kick');
  for (const expected of [false, true]) {
    await popup.locator('#kick-vod').press('Space');
    await popup.waitForSelector('#kick-vod:enabled');
    await focused('#kick-vod');
    assert.equal(await popup.locator('#kick-vod').isChecked(), expected);
    assert.equal((await readStorage('kick')).vod, expected);
  }
  assert.deepEqual(
    await evaluate(worker, () => chrome.storage.local.get(['whitelist', 'platforms', 'youtube'])),
    {},
  );

  // The whole row belongs to the switch, and options of a platform that is off keep their state.
  for (const expected of [false, true]) {
    await popup.locator('.ta-option:has(#platform-kick)').click({ position: { x: 2, y: 4 } });
    await popup.waitForSelector('#platform-kick:enabled');
    assert.equal(await popup.locator('#platform-kick').isChecked(), expected);
    assert.equal(await popup.locator('#kick-vod').isEnabled(), expected);
    assert.equal(await popup.locator('#kick-vod').isChecked(), true);
  }

  await openOptions('Twitch');
  const toggle = async (id, view = popup) => {
    const control = view.locator('#' + id);
    const before = await control.isChecked();
    await control.click();
    await view.waitForSelector('#' + id + ':enabled' + (before ? ':not(:checked)' : ':checked'));
  };
  // Turning a platform off hides its badge, and turning it back on restores the count.
  await waitForBadge(twitchTabId, '3');
  // Both take effect in the open page, without a reload.
  await toggle('platform-twitch');
  await waitForBadge(twitchTabId, '');
  await waitForStream(false);
  assert.equal(await fromPage(), nativeMedia);
  await banner.waitFor();
  await toggle('platform-twitch');
  await waitForBadge(twitchTabId, '3');
  await banner.waitFor({ state: 'hidden' });
  // A synchronous request freezes the tab, so it cannot answer until the response is released.
  const freezeTab = async () => {
    const requested = page.waitForRequest('https://www.twitch.tv/hold');
    const frozen = evaluate(page, () => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', '/hold', false);
      xhr.send();
    });
    // A failed check closes the page first, and that must not hide the real error.
    frozen.catch(() => {});
    await requested;
    return async () => {
      holdPage.resolve();
      await frozen;
    };
  };
  // The count returns without waiting for a busy tab, and its late answer cannot undo a switch-off.
  const releaseTab = await freezeTab();
  await toggle('platform-twitch');
  await waitForBadge(twitchTabId, '');
  await toggle('platform-twitch');
  await waitForBadge(twitchTabId, '3');
  await toggle('platform-twitch');
  await waitForBadge(twitchTabId, '');
  await releaseTab();
  await waitForStream(false);
  await waitForBadge(twitchTabId, '');
  await toggle('platform-twitch');
  await waitForBadge(twitchTabId, '3');
  await waitForStream(true);
  // Tab listeners would wake the background for every tab on every site.
  assert.deepEqual(
    await evaluate(worker, () =>
      ['onActivated', 'onUpdated', 'onRemoved'].map((name) => chrome.tabs[name].hasListeners()),
    ),
    [false, false, false],
  );
  assert.equal(await fromPage(), clean);
  await waitForBadge(twitchTabId, '4');
  // Turning the player notification on shows it immediately on an already-open tab (no reload needed).
  await toggle('indicator');
  await expectScripts();
  await badge.getByRole('status').getByText('Blocking stitched ads').waitFor();
  await badge.getByText('Live fallback', { exact: true }).waitFor();
  await badge.getByText('720p', { exact: true }).waitFor();
  await page.reload();
  await waitForBadge(twitchTabId, '');
  assert.equal(await fromPage(), clean);
  await waitForBadge(twitchTabId, '1');
  await badge.getByText('Blocking stitched ads').waitFor();
  assert.equal(await badge.evaluate((node) => getComputedStyle(node).pointerEvents), 'none');
  const muted = () =>
    page.locator('video').evaluateAll((nodes) => nodes.map((video) => video.muted));
  assert.deepEqual(await muted(), [false, true]);
  await badge
    .locator('time')
    .getByText(/^0:0[1-9]$/)
    .waitFor();

  // A short gap stays inside the same break.
  const readTrack = () =>
    evaluate(page, async (url) => (await fetch(url)).text(), cdn + 'native.m3u8');
  const gap = clean.replace('stream.ts', 'native-gap.ts');
  nativeMedia = gap + '\n#EXT-X-PRELOAD-HINT:TYPE=PART,URI="stitched-ad/next.m4s"';
  assert.equal(await readTrack(), gap);
  assert.equal(await badge.isVisible(), true);
  nativeMedia = gap + '\n#EXT-X-CUE-OUT:15';
  assert.equal(await readTrack(), gap);
  await badge.getByText('Blocking client-side ads').waitFor();
  assert.equal(await fallback.isVisible(), false);
  nativeMedia = ad.replace('Amazon|ad', 'Amazon|second');
  assert.equal(await readTrack(), clean);
  assert.equal(await fallback.textContent(), 'Live fallback');
  assert.equal((await readCounters(twitchTabId)).blocked, 1);

  const playerSource =
    'importScripts("https://static.twitchcdn.net/assets/amazon-ivs-wasmworker.min-test.js");';
  const fromWorker = (readMaster, expectActivity = false) =>
    evaluate(
      page,
      ([source, masterUrl, track, expectActivity]) => {
        const url = URL.createObjectURL(new Blob([source], { type: 'application/javascript' }));
        const player = new Worker(url);
        URL.revokeObjectURL(url);
        return globalThis.askWorker(player, [masterUrl, track], expectActivity);
      },
      [playerSource, readMaster ? master : null, cdn + 'native.m3u8', expectActivity],
    );
  for (const readMaster of [true, false]) {
    await page.reload();
    await waitForBadge(twitchTabId, '');
    if (!readMaster) await evaluate(page, async (url) => (await fetch(url)).text(), master);
    assert.equal(await badge.count(), 0);
    assert.equal(await fromWorker(readMaster, true), clean);
    await badge.getByText('Blocking stitched ads').waitFor();
    assert.equal(await fallback.textContent(), 'Live fallback');
    await waitForBadge(twitchTabId, '1');
  }

  // A patched worker can consume its own bootstrap message before a normal echo listener runs.
  for (const type of ['classic', 'module']) {
    const reply = await evaluate(
      page,
      (type) => {
        const source = `
        ${type === 'module' ? 'const signal = "amazon-ivs-wasmworker";' : ''}
        const seen = [];
        self.onmessage = ({data}) => {
          seen.push(data.ping === true);
          if (data.ping) postMessage({seen, patched: Boolean(self[Symbol.for(data.key)])});
        };
      `;
        const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
        const player = new Worker(url, { type });
        URL.revokeObjectURL(url);
        return globalThis.askWorker(player, { ping: true, key: 'streamAdblocker.twitchWorker.v1' });
      },
      type,
    );
    assert.deepEqual(reply, { seen: [true], patched: false }, type);
  }

  // Another extension reads the page's original Blob and replaces it using an iframe's URL API.
  const compatChecks = await evaluate(
    page,
    async ([source, masterUrl, track]) => {
      const prevWorker = globalThis.Worker;
      const frame = document.createElement('iframe');
      document.body.append(frame);
      const frameCreateUrl = frame.contentWindow.URL.createObjectURL.bind(frame.contentWindow.URL);
      let original;
      let wrappedUrl;
      class OuterExtWorker extends prevWorker {
        constructor(url, opts) {
          const xhr = new XMLHttpRequest();
          xhr.open('GET', String(url), false);
          xhr.send();
          original = xhr.responseText;
          wrappedUrl = frameCreateUrl(
            new Blob(['// wrapped\n', original], { type: 'application/javascript' }),
          );
          super(wrappedUrl, opts);
        }
      }
      globalThis.Worker = OuterExtWorker;
      const rawUrl = URL.createObjectURL(new Blob([source], { type: 'application/javascript' }));
      try {
        const chainedPlayer = new Worker(rawUrl);
        return {
          original,
          subclass: chainedPlayer instanceof OuterExtWorker,
          result: await globalThis.askWorker(chainedPlayer, [masterUrl, track]),
        };
      } finally {
        URL.revokeObjectURL(rawUrl);
        if (wrappedUrl) frame.contentWindow.URL.revokeObjectURL(wrappedUrl);
        frame.remove();
        globalThis.Worker = prevWorker;
      }
    },
    [playerSource, master, cdn + 'native.m3u8'],
  );
  assert.deepEqual(compatChecks, { original: playerSource, subclass: true, result: clean });

  // Hermes WebSocket commercial break surfaces badge + player notification even when embed playlist has zero ads.
  await page.reload();
  await evaluate(page, async () => {
    await globalThis.requestToken('demo', { 'X-Device-Id': 'dev-1' });
    const ws = new WebSocket('wss://hermes.twitch.tv/v1?clientId=test');
    ws.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'notification',
          notification: {
            type: 'pubsub',
            pubsub: JSON.stringify({ type: 'commercial', length: 180, scheduled: true }),
          },
        }),
      }),
    );
    ws.close();
  });
  await badge.getByText('Blocking mid-roll ads').waitFor();
  assert.equal(await fallback.isVisible(), false);
  await badge.getByText('HD', { exact: true }).waitFor();
  // Twitch's commercial length turns the notification timer into a countdown.
  const readSeconds = async () => {
    const [minutes, seconds] = (await badge.locator('time').textContent()).split(':').map(Number);
    return minutes * 60 + seconds;
  };
  const firstReading = await readSeconds();
  assert.ok(firstReading > 170 && firstReading <= 180, `unexpected countdown ${firstReading}`);
  let laterReading = firstReading;
  for (let i = 0; i < 50 && laterReading >= firstReading; i++) {
    await delay(100);
    laterReading = await readSeconds();
  }
  assert.ok(laterReading < firstReading, `countdown stayed at ${laterReading}`);
  // The details fold away and leave the ring and the time, until another quality opens them again.
  const status = badge.getByRole('status');
  const widthOf = async (locator) => (await locator.boundingBox())?.width ?? 0;
  assert.equal(await badge.locator('.ta-badge-ring').isVisible(), true);
  assert.equal(await badge.locator('.ta-badge-mark').isVisible(), false);
  const openWidth = await widthOf(status);
  await badge.locator('[data-settled]').waitFor();
  await expectEventually(() => widthOf(badge.locator('.ta-badge-details')), 0);
  assert.ok((await widthOf(status)) < openWidth / 2);
  assert.equal(await badge.locator('time').isVisible(), true);
  // Pointing at it opens the details, while clicks still reach the player underneath.
  const spot = await status.boundingBox();
  const [x, y] = [spot.x + spot.width / 2, spot.y + spot.height / 2];
  await page.mouse.move(x, y);
  await expectEventually(async () => Math.round(await widthOf(status)), Math.round(openWidth));
  assert.equal(
    await evaluate(
      page,
      ([left, top]) => document.elementFromPoint(left, top)?.matches('[data-ta-ad-overlay]'),
      [x, y],
    ),
    false,
  );
  await page.mouse.move(x, y + 100);
  await badge.locator('[data-settled]').waitFor();
  await evaluate(page, () => {
    for (const video of document.querySelectorAll('video')) {
      Object.defineProperty(video, 'videoHeight', { configurable: true, value: 480 });
    }
  });
  await badge.locator('.ta-badge:not([data-settled])').getByText('480p', { exact: true }).waitFor();
  await waitForBadge(twitchTabId, '1');

  // Disabling Twitch Video + Display removes Twitch scripts & DNR rules cleanly while keeping Kick and Peacock active.
  await toggle('indicator');
  await toggle('display');
  await toggle('stream');
  await expectScripts('twitch');
  const enabledRules = async () =>
    (await evaluate(worker, () => chrome.declarativeNetRequest.getEnabledRulesets())).sort();
  assert.deepEqual(await enabledRules(), ['youtube_display', 'youtube_video']);
  await page.reload();
  assert.equal(await banner.isVisible(), true);
  assert.equal(await fromPage(), nativeMedia);
  await popup.reload();
  await openOptions('Twitch');
  for (const id of ['stream', 'display']) {
    assert.equal(await popup.locator('#' + id).isChecked(), false);
  }
  assert.equal(await popup.locator('#indicator').isDisabled(), true);

  const checkPlatformToggle = async (site) => {
    await toggle('platform-' + site);
    await expectScripts(site);
    await toggle('platform-' + site);
    await expectScripts();
  };
  await toggle('stream');
  await toggle('display');
  await expectScripts();
  await checkPlatformToggle('twitch');

  // Kick playback rewrite, IVS worker VOD ad trimming, and toolbar badge updates work on kick.com.
  const kickPage = await context.newPage();
  await kickPage.goto('https://kick.com/streamer');
  const readKickPlayback = (tab) =>
    evaluate(tab, async () => {
      const res = await fetch('https://web.kick.com/api/v1/stream/10/playback');
      return res.json();
    });
  const kickPlayback = await readKickPlayback(kickPage);
  assert.equal(
    kickPlayback.playback_url.live,
    'https://test.us-west-2.playback.live-video.net/api/video/v1/streamer.m3u8',
  );
  assert.equal(kickPlayback.video_session.auto_ads_enabled, false);
  assert.equal(kickPlayback.video_player.ima_sdk.initiate_sdk, false);
  assert.equal(kickPlayback.playback_url.imasdk, '');

  const kickTabId = await tabIdFor(kickPage);

  // Clean live /playback rewrite must NOT falsely report "Blocking ads", and must fetch the streamer's real avatar (not the navbar viewer avatar).
  const kickIdleStatus = await readCounters(kickTabId);
  assert.equal(kickIdleStatus.state, 'ready');
  assert.equal(kickIdleStatus.blocked, 0);
  assert.equal(
    kickIdleStatus.avatar,
    'https://files.kick.com/images/user/20/profile_image/streamer.webp',
  );
  assert.equal(kickIdleStatus.displayName, 'Streamer');
  assert.equal(await readBadge(kickTabId), '');

  await openOptions('Kick');
  await toggle('kick-indicator');
  const kickVodFiltered = await evaluate(kickPage, () =>
    globalThis.askWorker(
      new Worker('https://player.live-video.net/amazon-ivs-worker.js'),
      'https://stream.kick.com/ivs/v1/10/media/hls/1080p.m3u8',
    ),
  );
  assert.deepEqual(
    kickVodFiltered.split('\n').filter((line) => line && !line.startsWith('#')),
    ['https://stream.kick.com/ivs/v1/10/media/hls/clean0.ts'],
  );
  const kickNotification = kickPage.locator('[data-ta-ad-overlay="blocking"]');
  await kickNotification.getByRole('status').getByText('Blocking pre-roll ads').waitFor();
  assert.equal(await kickNotification.locator('.ta-badge-fallback').isVisible(), false);
  // The player notification shows the quality the video really plays, also when it changes during the break.
  for (const height of [480, 1080]) {
    await evaluate(
      kickPage,
      (value) =>
        Object.defineProperty(document.querySelector('.kick-player video'), 'videoHeight', {
          configurable: true,
          value,
        }),
      height,
    );
    await kickNotification.getByText(`${height}p`, { exact: true }).waitFor();
  }
  await toggle('kick-indicator');

  await waitForBadge(kickTabId, '1');
  const readStatus = (id) =>
    evaluate(popup, (tabId) => chrome.runtime.sendMessage({ type: 'status', tabId }), id);
  const kickStatus = await readStatus(kickTabId);
  assert.equal(kickStatus.blocked, 1);
  assert.equal(kickStatus.savedSec, 5);
  assert.deepEqual(kickStatus.kinds, { vod: 1 });
  await expectEventually(async () => (await readTimeSaved())?.kick, 5);
  await kickPage.close();

  await checkPlatformToggle('kick');

  const cardOn = (tab) => tab.locator('[data-ta-ad-overlay="blocked"]');
  // Peacock OVP playout XHR rewrite (arraybuffer), browser-config disable, VAM/DAI 204 failover, CVSDK hook, and badge.
  const peacockPage = await context.newPage();
  await peacockPage.goto(
    'https://www.peacocktv.com/watch/asset/tv/law-and-order-special-victims-unit/7323295882704556112',
  );
  const peacockChecks = await evaluate(peacockPage, async () => {
    const xhr = new XMLHttpRequest();
    const xhrJson = (url) => globalThis.readXhr(url, 'arraybuffer', xhr);
    const playoutRes = await xhrJson('https://play.ovp.peacocktv.com/video/playouts/vod');
    const configRes = await xhrJson(
      'https://pconfig-prd.cdn.peacocktv.com/js/20.0.2-4/peacock/browser/browser-config.json',
    );
    const vamRes = await xhrJson('https://video-ads-module.ad-tech.nbcuni.com/v1/freewheel-params');
    const daiStatus = (
      await fetch(
        'https://g005-sf-us-cmaf-prd-fy.cdn.peacocktv.com/dai/pub/global/svu/master_cmaf.mpd',
      )
    ).status;

    const calls = [];
    class MockCoreVideoInternal {
      static propositionExtensions;
      static registerPropositionExtensions(ext) {
        this.propositionExtensions = ext;
      }
    }
    class MockCoreVideoSdk extends MockCoreVideoInternal {
      static async initialise(opts) {
        calls.push(['initialise', opts.sdkConfig.addons.adInsertion.enabled]);
        this.registerPropositionExtensions({ adsDisabled: {} });
        return opts;
      }
      static prefetch(item, priority) {
        calls.push(['prefetch', item.type, item.adInsertion?.disabled, priority]);
        return 'prefetched';
      }
    }
    globalThis.CVSDK = { CoreVideoSdk: MockCoreVideoSdk };
    const initOpts = { sdkConfig: { addons: { adInsertion: { enabled: true } } } };
    const initialised = await MockCoreVideoSdk.initialise(initOpts);
    const prefetched = MockCoreVideoSdk.prefetch({ type: 'VOD' }, 'high');

    return {
      playout: JSON.parse(playoutRes.text),
      browserConfig: JSON.parse(configRes.text),
      vamStatus: vamRes.status,
      daiStatus,
      calls,
      initialised: initialised === initOpts,
      prefetched,
      browserAdsDisabledVod: MockCoreVideoSdk.propositionExtensions.adsDisabled.Browser({
        type: 'VOD',
      }),
      reused: await xhrJson('/xhr-control'),
    };
  });

  assert.equal(peacockChecks.playout.adInstructions.dai_PreRollEnabled, 'false');
  assert.equal(peacockChecks.playout.adInstructions.dai_MidRollEnabled, 'false');
  assert.equal(
    peacockChecks.playout.asset.endpoints[0].url,
    'https://g005-sf-us-cmaf-prd-fy.cdn.peacocktv.com/pub/global/svu/master_cmaf.mpd',
  );
  assert.equal(peacockChecks.browserConfig.default.addons.adInsertion.enabled, false);
  assert.equal(peacockChecks.browserConfig.default.requestSlePreroll, false);
  assert.equal(peacockChecks.vamStatus, 204);
  assert.equal(peacockChecks.daiStatus, 204);
  assert.deepEqual(peacockChecks.calls, [
    ['initialise', false],
    ['prefetch', 'VOD', true, 'high'],
  ]);
  assert.equal(peacockChecks.initialised, true);
  assert.equal(peacockChecks.prefetched, 'prefetched');
  assert.equal(peacockChecks.browserAdsDisabledVod, true);
  assert.deepEqual(peacockChecks.reused, { status: 200, text: 'native-control' });

  const peacockTabId = await tabIdFor(peacockPage);
  await waitForBadge(peacockTabId, '1');
  const peacockCounters = await readCounters(peacockTabId);
  assert.deepEqual(peacockCounters.kinds, { vod: 1 });
  assert.equal(peacockCounters.savedSec, 0);
  // Turning the notification on shows what the page already blocked, without a reload.
  await openOptions('Peacock');
  await toggle('peacock-indicator');
  const peacockCard = cardOn(peacockPage);
  await peacockCard.getByText('1 ad blocked').waitFor();
  await peacockCard.getByText('on peacocktv.com', { exact: true }).waitFor();
  await toggle('peacock-indicator');
  await peacockCard.waitFor({ state: 'detached' });
  await peacockPage.close();
  assert.equal((await readTimeSaved())?.peacock, 0);

  await checkPlatformToggle('peacock');

  // YouTube player JSON pruning, Shorts ad filtering, ytInitialPlayerResponse trap, cosmetic CSS, and badge.
  const youtubePage = await context.newPage();
  await youtubePage.goto('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  const youtubeChecks = await evaluate(youtubePage, async () => {
    globalThis.ytInitialPlayerResponse = {
      videoDetails: { videoId: 'dQw4w9WgXcQ' },
      adPlacements: [{ id: 'init1' }],
      playerAds: [{ id: 'init2' }],
    };
    const playerText = await (
      await fetch('https://www.youtube.com/youtubei/v1/player?key=demo')
    ).text();
    const shortsText = await (
      await fetch('https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence?key=demo')
    ).text();
    const dynamicJson = await (
      await fetch('https://www.youtube.com/youtubei/v1/dynamic_test?key=demo')
    ).json();
    const feedJson = await (
      await fetch('https://www.youtube.com/youtubei/v1/browse?key=demo')
    ).json();
    const feedTextJson = JSON.parse('{"contents":[{"adSlotRenderer":{}},{"videoRenderer":{}}]}');
    // YouTube peeks at a clone, cancels it, then reads the original body as a stream.
    const watchResponse = await fetch('https://www.youtube.com/youtubei/v1/get_watch?key=demo');
    const watchPeek = watchResponse.clone().body.getReader();
    const watchFirstByte = (await watchPeek.read()).value[0];
    watchPeek.cancel().catch(() => {});
    const watchReader = watchResponse.body.pipeThrough(new TextDecoderStream()).getReader();
    let watchText = '';
    for (let part = await watchReader.read(); !part.done; part = await watchReader.read()) {
      watchText += part.value;
    }
    const pageAdText = await (await fetch('https://www.youtube.com/pagead/adview?ai=1')).text();
    const xhr = new XMLHttpRequest();
    const adXhr = await globalThis.readXhr('/pagead/adview?ai=1', '', xhr);
    const controlXhr = await globalThis.readXhr('/xhr-control', '', xhr);
    const iframe = document.createElement('iframe');
    document.body.appendChild(iframe);
    const iframePlayer = await iframe.contentWindow.fetch(
      'https://www.youtube.com/youtubei/v1/player?key=demo',
    );
    const iframeClone = iframePlayer.clone().clone();
    const iframePlayerText = await iframePlayer.text();
    const iframeCloneInfo = {
      local: iframeClone instanceof iframe.contentWindow.Response,
      url: iframeClone.url,
      data: await iframeClone.json(),
    };
    const renamedText = await (
      await fetch('https://www.youtube.com/youtubei/v1/dynamic_test?key=demo')
    ).text();
    // YouTube's ad-block check compares bait payloads against the exact object it expects back.
    const bait = JSON.stringify({
      adPlacements: true,
      playerAds: true,
      playerResponse: { adPlacements: [{ id: 1 }], adSlots: [{ id: 2 }] },
      adSlots: [{ id: 3 }],
    });
    const baitUrl = 'data:application/json;base64,' + btoa(bait);
    const disguised = new Request(baitUrl);
    Object.defineProperty(disguised, 'url', {
      get: () => 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
    });
    const baitXhr = JSON.parse((await globalThis.readXhr(baitUrl)).text);
    const baitResults = {
      parse: JSON.parse(bait),
      response: await new Response(bait).json(),
      fetch: await (await fetch(baitUrl)).json(),
      disguised: await (await fetch(disguised)).json(),
      xhr: baitXhr,
    };
    const alteredBait = Object.keys(baitResults).filter(
      (key) => JSON.stringify(baitResults[key]) !== bait,
    );
    const iframePageAdText = await (
      await iframe.contentWindow.fetch('https://www.youtube.com/pagead/adview?ai=2')
    ).text();
    iframe.remove();
    const adSlotDisplay = getComputedStyle(document.getElementById('yt-ad-slot')).display;
    const jsonParseToString = Function.prototype.toString.call(JSON.parse);
    let abnormalityRan = false;
    let normalThenRan = false;
    await Promise.resolve().then(function onAbnormalityDetected() {
      abnormalityRan = true;
    });
    await Promise.resolve().then(() => {
      normalThenRan = true;
    });
    const flexy = document.createElement('ytd-watch-flexy');
    flexy.setAttribute('player-unavailable', '');
    const errScreen = document.createElement('yt-playability-error-supported-renderers');
    errScreen.id = 'error-screen';
    errScreen.textContent = 'Something went wrong. Please try again later. 282054944';
    document.body.append(flexy, errScreen);
    await new Promise((r) => setTimeout(r, 30));
    const recoveredUnavailable = flexy.hasAttribute('player-unavailable');
    const recoveredErrorDisplay = errScreen.style.display;
    flexy.remove();
    errScreen.remove();
    return {
      initHasAds:
        'adPlacements' in globalThis.ytInitialPlayerResponse ||
        'playerAds' in globalThis.ytInitialPlayerResponse,
      playerText,
      dynamicHasAds: 'adPlacements' in dynamicJson,
      dynamicMessages: Object.keys(dynamicJson.auxiliaryUi?.messageRenderers ?? {}),
      shortsText,
      feedContents: feedJson.contents,
      feedTextContents: feedTextJson.contents,
      watchUrl: watchResponse.url,
      watchFirstByte,
      watchText,
      pageAdText,
      adXhr,
      controlXhr,
      iframePlayerText,
      iframeCloneInfo,
      renamedText,
      alteredBait,
      iframePageAdText,
      adSlotDisplay,
      nativeLookingProxy: jsonParseToString.includes('[native code]'),
      abnormalityRan,
      normalThenRan,
      recoveredUnavailable,
      recoveredErrorDisplay,
    };
  });
  assert.equal(youtubeChecks.initHasAds, false);
  const expectedPlayer = {
    videoDetails: { videoId: 'dQw4w9WgXcQ', title: 'Demo Video' },
    streamingData: { formats: [{ itag: 22 }] },
  };
  assert.deepEqual(JSON.parse(youtubeChecks.playerText), expectedPlayer);
  assert.equal(youtubeChecks.dynamicHasAds, false);
  assert.deepEqual(youtubeChecks.dynamicMessages, ['bkaEnforcementMessageViewModel']);
  assert.deepEqual(JSON.parse(youtubeChecks.shortsText).entries, [
    { command: { reelWatchEndpoint: { videoId: 'realShort1' } } },
  ]);
  assert.deepEqual(youtubeChecks.feedContents, [{ videoRenderer: { videoId: 'real1' } }]);
  assert.deepEqual(youtubeChecks.feedTextContents, [{ videoRenderer: {} }]);
  assert.equal(youtubeChecks.watchUrl, 'https://www.youtube.com/youtubei/v1/get_watch?key=demo');
  assert.equal(youtubeChecks.watchFirstByte, '['.charCodeAt(0));
  assert.deepEqual(JSON.parse(youtubeChecks.watchText), [
    { playerResponse: { videoDetails: { videoId: 'dQw4w9WgXcQ', title: 'Demo } "Video" 🎬' } } },
    { watchNextResponse: { title: 'Next' } },
  ]);
  assert.equal(youtubeChecks.pageAdText, '');
  assert.deepEqual(youtubeChecks.adXhr, blockedAd);
  assert.deepEqual(youtubeChecks.controlXhr, { status: 200, text: 'native-control' });
  assert.deepEqual(JSON.parse(youtubeChecks.iframePlayerText), expectedPlayer);
  assert.deepEqual(youtubeChecks.iframeCloneInfo, {
    local: true,
    url: 'https://www.youtube.com/youtubei/v1/player?key=demo',
    data: expectedPlayer,
  });
  assert.equal('adPlacements' in JSON.parse(youtubeChecks.renamedText), false);
  assert.deepEqual(youtubeChecks.alteredBait, []);
  assert.equal(youtubeChecks.iframePageAdText, '');
  assert.equal(youtubeChecks.adSlotDisplay, 'none');
  assert.equal(youtubeChecks.nativeLookingProxy, true);
  assert.equal(youtubeChecks.abnormalityRan, false);
  assert.equal(youtubeChecks.normalThenRan, true);
  assert.equal(youtubeChecks.recoveredUnavailable, false);
  assert.equal(youtubeChecks.recoveredErrorDisplay, 'none');

  const frameChecks = await evaluate(youtubePage, () => {
    const frame = document.createElement('iframe');
    frame.sandbox = 'allow-scripts';
    frame.src = 'https://example.org/';
    let windowReads = 0;
    Object.defineProperty(frame, 'contentWindow', {
      configurable: true,
      get() {
        windowReads++;
        return null;
      },
    });
    document.body.appendChild(frame);
    frame.remove();
    delete frame.contentWindow;

    // Before the external navigation commits, scripts can borrow the blank frame's built-ins.
    frame.sandbox.add('allow-same-origin');
    document.body.insertBefore(frame, null);
    const child = globalThis.frames[globalThis.length - 1];
    const request = child.JSON.stringify({ context: {}, playbackContext: {} });
    frame.remove();
    return { windowReads, tagged: Boolean(JSON.parse(request).params) };
  });
  assert.deepEqual(frameChecks, { windowReads: 0, tagged: true });

  const openPopupFor = async (tabId, { holdLookup, holdProfiles } = {}) => {
    const opened = await context.newPage();
    await opened.setViewportSize({ width: 340, height: 600 });
    await opened.addInitScript(
      ({ tabId, holdLookup, holdProfiles }) => {
        const query = chrome.tabs.query.bind(chrome.tabs);
        const ready = Promise.withResolvers();
        if (holdLookup) globalThis.releaseLookup = ready.resolve;
        else ready.resolve();
        chrome.tabs.query = async (filter) => {
          if (!filter?.active || !filter.currentWindow || Object.keys(filter).length !== 2)
            return query(filter);
          await ready.promise;
          return [await chrome.tabs.get(tabId)];
        };
        globalThis.statusRequests = 0;
        globalThis.profiles = [];
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        chrome.runtime.sendMessage = async (message) => {
          if (message.type !== 'status') return send(message);
          globalThis.statusRequests += 1;
          if (!holdProfiles) return send(message);
          if (message.quick) {
            const status = await send(message);
            return { ...status, avatar: undefined, displayName: undefined, profilePending: true };
          }
          const lookup = Promise.withResolvers();
          globalThis.profiles.push((complete) => {
            if (complete) holdProfiles = false;
            lookup.resolve({
              state: 'whitelisted',
              blocked: 99,
              adPlaying: true,
              creatorId: 'UC' + 'z'.repeat(22),
              displayName: 'Old profile',
            });
          });
          return lookup.promise;
        };
      },
      { tabId, holdLookup, holdProfiles },
    );
    await opened.goto(popup.url());
    return opened;
  };

  const ytTabId = await tabIdFor(youtubePage);
  await waitForBadge(ytTabId, '2');
  const ytCounters = await readCounters(ytTabId);
  assert.deepEqual(ytCounters.kinds, { video: 1, banners: 1 });
  assert.equal(ytCounters.displayName, 'DemoCreator');
  assert.equal(ytCounters.avatar, 'https://yt3.ggpht.com/demo-avatar=s88');
  const unresolved = await openPopupFor(ytTabId, { holdLookup: true, holdProfiles: true });
  const power = unresolved.locator('button.ta-power-button');
  await unresolved.getByText('Checking this tab…').waitFor();
  assert.equal(await power.isDisabled(), true);
  await evaluate(unresolved, () => globalThis.releaseLookup());
  await unresolved.getByText('YouTube creator unavailable').waitFor();
  assert.equal(await power.isDisabled(), true);
  // A late profile cannot give a video a creator ID for the power button.
  await evaluate(unresolved, () => globalThis.profiles[0](true));
  await unresolved.locator('.ta-power-line img').waitFor();
  assert.equal(await power.isDisabled(), true);
  await unresolved.close();
  await youtubePage.close();

  const tabState = async (tabId) => (await readStatus(tabId))?.state;
  const waitForState = (tabId, expected) => expectEventually(() => tabState(tabId), expected);
  const youtubeDomains = ['youtube.com', 'youtube-nocookie.com'];
  const readRules = () =>
    evaluate(worker, async () =>
      (await chrome.declarativeNetRequest.getSessionRules()).map(
        ({ action, priority, condition }) => ({
          action: action.type,
          aboveBlock: priority > 1,
          initiatorDomains: condition.initiatorDomains?.sort(),
          tabIds: condition.tabIds,
          requestDomains: condition.requestDomains,
        }),
      ),
    );
  const expectAllowance = (initiatorDomains, tabId, requestDomains) => {
    if (!initiatorDomains) return expectEventually(readRules, []);
    return expectEventually(readRules, [
      {
        action: 'allow',
        aboveBlock: true,
        initiatorDomains: [...initiatorDomains].sort(),
        tabIds: tabId === undefined ? undefined : [tabId],
        requestDomains,
      },
    ]);
  };
  const readPageAd = (tab) =>
    evaluate(tab, async () => (await fetch('https://www.youtube.com/pagead/adview?ai=1')).text());
  // An allowed YouTube creator keeps their ads, including videos first requested without them.
  const creatorId = 'UC' + 'a'.repeat(22);
  const saveSetting = (key, patch) =>
    evaluate(
      popup,
      async ([key, patch]) => {
        // Individual switches leave untouched defaults absent from storage.
        const stored = {
          stream: true,
          display: true,
          indicator: false,
          whitelist: [],
          ...(await chrome.storage.local.get(null)),
        };
        return chrome.runtime.sendMessage({ ...stored, [key]: { ...stored[key], ...patch } });
      },
      [key, patch],
    );
  const creatorPage = await context.newPage();
  const openCreatorVideo = async () => {
    await creatorPage.goto('https://www.youtube.com/watch?v=creatorVid1');
    await creatorPage.waitForFunction(() => globalThis.inlineHasAds !== undefined);
    return evaluate(creatorPage, () => globalThis.inlineHasAds);
  };
  assert.equal(await openCreatorVideo(), false);
  const creatorTabId = await tabIdFor(creatorPage);
  const creatorPopup = await openPopupFor(creatorTabId);
  await creatorPopup.getByRole('heading', { name: 'Blocking is on' }).waitFor();
  // Another popup changes the same site's options after this one opened.
  assert.equal(await saveSetting('youtube', { indicator: true }), true);
  await creatorPopup.getByRole('button', { name: 'Block ads here' }).click();
  await creatorPopup.getByRole('heading', { name: 'Blocking is off' }).waitFor();
  await creatorPopup.close();
  const storedCreator = await readStorage('youtube');
  assert.deepEqual(storedCreator.whitelist, [creatorId]);
  assert.equal(storedCreator.indicator, true);
  assert.equal(await saveSetting('youtube', { indicator: false }), true);
  assert.equal(await openCreatorVideo(), true);
  await waitForState(creatorTabId, 'whitelisted');
  await expectAllowance(youtubeDomains, creatorTabId);
  assert.equal(await readPageAd(creatorPage), 'ad-ping');
  const creatorChecks = await evaluate(
    creatorPage,
    async (channelId) => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const paramsFor = (videoId) =>
        JSON.parse(JSON.stringify({ context: {}, playbackContext: {}, videoId })).params ?? 'plain';
      const player = document.getElementById('movie_player');
      const video = player.querySelector('video');
      const loads = [];
      const known = paramsFor('creatorVid1');
      // The creator of a clicked video is unknown until its response arrives.
      const firstRequest = paramsFor('creatorVid2');
      const details = { videoId: 'creatorVid2', author: 'Demo', channelId };
      JSON.parse(JSON.stringify({ videoDetails: details }));
      player.getPlayerResponse = () => ({ videoDetails: details });
      player.loadVideoById = (videoId, position) =>
        loads.push([videoId, position, paramsFor(videoId)]);
      player.classList.add('ad-showing');
      await wait(600);
      return { known, firstRequest, loads, muted: video.muted };
    },
    creatorId,
  );
  assert.deepEqual(creatorChecks, {
    known: 'plain',
    firstRequest: 'eAE',
    loads: [['creatorVid2', 0, 'plain']],
    muted: false,
  });
  await creatorPage.goto('https://example.org/');
  await expectAllowance();
  await evaluate(creatorPage, () => {
    const player = document.createElement('iframe');
    player.src = 'https://www.youtube-nocookie.com/embed/creatorVid1';
    document.body.append(player);
  });
  await expectAllowance(youtubeDomains, creatorTabId);
  await creatorPage.locator('iframe').evaluate((frame) => frame.remove());
  await expectAllowance();
  assert.equal(await saveSetting('youtube', { whitelist: [] }), true);
  assert.equal(await openCreatorVideo(), false);
  await expectAllowance();
  assert.equal(await readPageAd(creatorPage), '');
  await creatorPage.close();

  // A pause lets ads through in every tab of one site, and every way out of it blocks them again.
  const pauseSite = (site, until) => saveSetting('pausedUntil', { [site]: until });
  await page.reload();
  assert.equal(await fromPage(), clean);
  await waitForBadge(twitchTabId, '1');
  const otherPage = await context.newPage();
  await otherPage.goto('https://www.twitch.tv/demo');

  const pausePopup = await openPopupFor(twitchTabId);
  // The popup asks once, and again only when the tab reports something new.
  const reloadNotice = pausePopup.getByText('to apply');
  const statusRequests = () => evaluate(pausePopup, () => globalThis.statusRequests);
  const tabLine = pausePopup.locator('.ta-power-line');
  const totalLabel = (totals) =>
    Object.values(totals).reduce((sum, count) => sum + count, 0) + ' blocked';
  await tabLine.getByText('Blocking an ad now').waitFor();
  assert.ok(await evaluate(pausePopup, () => document.documentElement.scrollHeight <= 600));
  assert.ok(await evaluate(pausePopup, () => document.documentElement.scrollWidth <= 340));
  await delay(1_500);
  const idleRequests = await statusRequests();
  assert.ok(idleRequests > 0 && idleRequests <= 3, `${idleRequests} status requests`);
  await delay(4_500);
  assert.equal(await statusRequests(), idleRequests);
  // A new page in the tab answers without the popup being opened again.
  await page.reload();
  await tabLine.getByText('No ads so far on Demo').waitFor();
  const before = await readTotals();
  assert.equal(await pausePopup.locator('.ta-total-blocked').textContent(), totalLabel(before));
  assert.deepEqual(await readCsai(page), blockedAd);
  await tabLine.getByText('1 ad blocked on Demo').waitFor();
  assert.equal(await tabLine.locator('.ta-power-detail').count(), 0);
  // Long channel names with a saved-time detail must truncate without widening the 340px popup.
  await evaluate(page, () => {
    globalThis.postMessage(
      { twitchAdblockerProfile: { channel: 'demo', displayName: 'A'.repeat(30) } },
      globalThis.location.origin,
    );
    globalThis.postMessage(
      { twitchAdblockerActivity: { id: 'demo', state: 'idle', savedSec: 185 } },
      globalThis.location.origin,
    );
  });
  await tabLine.locator('.ta-power-detail').getByText('3m 5s saved').waitFor();
  assert.ok(await evaluate(pausePopup, () => document.documentElement.scrollWidth <= 340));
  await evaluate(page, () => {
    globalThis.postMessage(
      { twitchAdblockerProfile: { channel: 'demo', displayName: 'demo' } },
      globalThis.location.origin,
    );
  });
  const after = { ...before, twitch: before.twitch + 1 };
  await pausePopup.waitForFunction(
    (expected) => document.querySelector('.ta-total-blocked')?.textContent === expected,
    totalLabel(after),
  );
  assert.deepEqual(await readTotals(), after);
  // An ad that gets through only shows up in the page itself.
  await evaluate(page, () => {
    const countdown = document.createElement('span');
    countdown.id = 'test-countdown';
    countdown.dataset.aTarget = 'video-ad-countdown';
    countdown.textContent = '0:10';
    document.querySelector('.video-player').append(countdown);
  });
  await tabLine.getByText('Ad playing').waitFor();
  await evaluate(page, () => document.getElementById('test-countdown').remove());
  await tabLine.getByText('1 ad blocked on Demo').waitFor();
  assert.ok((await statusRequests()) <= idleRequests + 8);

  const pauseBox = pausePopup.getByRole('combobox', { name: 'Pause Twitch' });
  const choosePause = async (name) => {
    await pauseBox.click();
    await pausePopup.getByRole('option', { name }).click();
    assert.equal(await pausePopup.getByRole('listbox').count(), 0);
  };
  // Escape and clicks elsewhere only close the list.
  await pausePopup.waitForSelector('.ta-select button:enabled');
  await pauseBox.press('ArrowDown');
  await pausePopup.getByRole('option', { name: 'Off', selected: true }).waitFor();
  await pauseBox.press('Escape');
  assert.equal(await pauseBox.getAttribute('aria-expanded'), 'false');
  await pauseBox.click();
  await pausePopup.getByRole('heading', { name: 'Blocking is on' }).click();
  assert.equal(await pauseBox.getAttribute('aria-expanded'), 'false');
  assert.equal(await pauseBox.textContent(), 'Off');
  // The keyboard alone is enough, and focus stays on the box.
  await pauseBox.press('Enter');
  for (let press = 0; press < 4; press += 1) await pauseBox.press('ArrowDown');
  await pauseBox.press('Enter');
  await pausePopup.getByRole('heading', { name: 'Blocking is paused' }).waitFor();
  await pausePopup.getByText('Resumes in 30 min').waitFor();
  await pausePopup.waitForFunction(() => document.activeElement?.role === 'combobox');
  assert.equal(await pauseBox.textContent(), '30 min left');
  assert.ok(await evaluate(pausePopup, () => document.documentElement.scrollHeight <= 600));
  assert.ok(await evaluate(pausePopup, () => document.documentElement.scrollWidth <= 340));

  await banner.waitFor();
  await waitForBadge(twitchTabId, '');
  assert.equal(await tabState(twitchTabId), 'paused');
  await expectAllowance(['twitch.tv']);
  assert.equal(await fromPage(), nativeMedia);
  assert.equal(await fromWorker(true), nativeMedia);
  assert.deepEqual(await readCsai(page), nativeAd);
  const otherBanner = otherPage.getByText('Banner');
  await otherBanner.waitFor();
  assert.deepEqual(await readCsai(otherPage), nativeAd);

  await page.reload();
  assert.equal(await banner.isVisible(), true);
  assert.equal(await fromPage(), nativeMedia);

  const resume = pausePopup.getByRole('button', { name: 'Block ads here', disabled: false });
  await resume.evaluate((button) => {
    const query = chrome.tabs.query;
    const send = chrome.runtime.sendMessage;
    globalThis.powerSaves = [];
    chrome.tabs.query = async (filter) => {
      const tabs = await query(filter);
      return filter.active ? [{ ...tabs[0], id: tabs[0].id + 1 }] : tabs;
    };
    chrome.runtime.sendMessage = async (message) => {
      if (message.type === 'status') return send(message);
      globalThis.powerSaves.push(message.type === 'pause' ? message : 'unexpected save');
      if (globalThis.powerSaves.length === 1) return false;
      chrome.runtime.sendMessage = send;
      return send(message);
    };
    button.click();
    chrome.tabs.query = query;
  });
  const powerSaves = () => evaluate(pausePopup, () => globalThis.powerSaves);
  const resumeMessage = { type: 'pause', platform: 'twitch', until: 0 };
  await pausePopup.getByText('The active tab changed. Try again.').waitFor();
  assert.deepEqual(await powerSaves(), []);
  await resume.click();
  await pausePopup.getByText('Could not save settings. Try again.').waitFor();
  assert.deepEqual(await powerSaves(), [resumeMessage]);
  await pausePopup.getByRole('heading', { name: 'Blocking is paused' }).waitFor();

  // A second popup changes a different pause after this one read its settings.
  assert.equal(await pauseSite('peacock', Number.MAX_SAFE_INTEGER), true);
  await resume.click();
  await pausePopup.getByRole('heading', { name: 'Blocking is on' }).waitFor();
  assert.deepEqual(await powerSaves(), [resumeMessage, resumeMessage]);
  await banner.waitFor({ state: 'hidden' });
  await otherBanner.waitFor({ state: 'hidden' });
  assert.equal(await fromPage(), clean);
  assert.equal(await fromWorker(true), clean);
  assert.deepEqual(await readCsai(page), blockedAd);
  assert.deepEqual(await readCsai(otherPage), blockedAd);
  await waitForBadge(twitchTabId, '2');
  await expectAllowance();

  await choosePause('20 minutes');
  await pausePopup.getByText('Resumes in 20 min').waitFor();
  await choosePause('Off');
  await pausePopup.getByRole('heading', { name: 'Blocking is on' }).waitFor();
  assert.equal((await readStorage('pausedUntil')).peacock, Number.MAX_SAFE_INTEGER);
  assert.equal(await pauseSite('peacock', 0), true);
  await choosePause('Until I turn it back on');
  await pausePopup.getByText('Until you turn it back on').waitFor();
  assert.equal(await reloadNotice.count(), 0);
  await banner.waitFor();
  await otherBanner.waitFor();
  await page.reload();
  await banner.waitFor();
  await pausePopup.reload();
  await pausePopup.getByRole('heading', { name: 'Blocking is paused' }).waitFor();
  await otherPage.close();
  await choosePause('Off');
  await banner.waitFor({ state: 'hidden' });

  // Every switch works in a page that was opened with all of them on.
  const flip = (id) => toggle(id, pausePopup);
  await flip('stream');
  await waitForStream(false);
  assert.equal(await fromPage(), nativeMedia);
  assert.equal(await fromWorker(true), nativeMedia);
  assert.equal(await banner.isVisible(), false);
  await flip('stream');
  await waitForStream(true);
  assert.equal(await fromPage(), clean);
  await flip('display');
  await banner.waitFor();
  assert.equal(await fromPage(), clean);
  // The styles are missing from a page that was opened without them, and reach it later.
  await page.reload();
  assert.equal(await banner.isVisible(), true);
  await flip('display');
  await banner.waitFor({ state: 'hidden' });
  await delay(300);
  assert.equal(await reloadNotice.count(), 0);
  // Only the tab opened while blocking was off needs to reload.
  await flip('platform-twitch');
  const missingHooks = await context.newPage();
  await missingHooks.goto('https://www.twitch.tv/another');
  await flip('platform-twitch');
  await pausePopup.getByText('Reload Twitch to apply').waitFor();
  assert.equal(await pausePopup.getByRole('button', { name: 'Reload', exact: true }).count(), 0);
  await missingHooks.close();
  await reloadNotice.waitFor({ state: 'hidden' });
  await flip('platform-twitch');
  await page.reload();
  assert.equal(await fromPage(), nativeMedia);
  await flip('platform-twitch');
  await pausePopup.getByText('Reload Twitch to apply').waitFor();
  await flip('platform-twitch');
  await reloadNotice.waitFor({ state: 'hidden' });
  await flip('platform-twitch');
  await page.reload();
  assert.equal(await fromPage(), clean);
  await banner.waitFor({ state: 'hidden' });
  await reloadNotice.waitFor({ state: 'hidden' });

  // Any other site can be paused from here too.
  await pausePopup.getByRole('button', { name: 'Kick', exact: true }).click();
  const kickPauseBox = pausePopup.getByRole('combobox', { name: 'Pause Kick' });
  await kickPauseBox.click();
  await pausePopup.getByRole('option', { name: '10 minutes' }).click();
  await pausePopup.waitForFunction(
    () => document.querySelector('.ta-select button').textContent === '10 min left',
  );
  assert.equal(await pausePopup.getByRole('heading', { name: 'Blocking is on' }).count(), 1);
  assert.equal(await banner.isVisible(), false);
  const pausedKick = await context.newPage();
  await pausedKick.goto('https://kick.com/streamer');
  await pausedKick.waitForFunction(() => 'taPaused' in document.documentElement.dataset);
  const readKickSource = async () => (await readKickPlayback(pausedKick)).playback_url.live;
  assert.equal(await readKickSource(), 'https://web.kick.com/api/v1/stream/manifest.m3u8?ads=1');
  await kickPauseBox.click();
  await pausePopup.getByRole('option', { name: 'Off' }).click();
  await pausedKick.waitForFunction(() => !('taPaused' in document.documentElement.dataset));
  assert.equal(
    await readKickSource(),
    'https://test.us-west-2.playback.live-video.net/api/video/v1/streamer.m3u8',
  );
  await pausedKick.close();
  await pausePopup.close();

  // Blocking resumes by itself, without a reload and without the popup.
  assert.equal(await pauseSite('twitch', Date.now() + 1_500), true);
  await banner.waitFor();
  await expectAllowance(['twitch.tv']);
  assert.deepEqual(await readCsai(page), nativeAd);
  await banner.waitFor({ state: 'hidden' });
  await waitForState(twitchTabId, 'ready');
  assert.equal(await fromPage(), clean);
  await expectAllowance();

  // Banners pause too when they are all that is blocked.
  await openOptions('Twitch');
  await toggle('stream');
  await page.reload();
  assert.equal(await banner.isVisible(), false);
  assert.equal(await pauseSite('twitch', Date.now() + 60_000), true);
  await banner.waitFor();
  assert.equal(await pauseSite('twitch', 0), true);
  await banner.waitFor({ state: 'hidden' });
  await toggle('stream');
  await page.reload();

  // YouTube puts the first video's ads into the page, before the background can answer.
  const pausedVideo = await context.newPage();
  const openVideoWithAds = async () => {
    await pausedVideo.goto('https://www.youtube.com/watch?v=heldVideo12');
    return evaluate(pausedVideo, () => 'adPlacements' in globalThis.ytInitialPlayerResponse);
  };
  assert.equal(await openVideoWithAds(), false);
  const pausedVideoTabId = await tabIdFor(pausedVideo);
  assert.equal(await pauseSite('youtube', Date.now() + 60_000), true);
  await waitForState(pausedVideoTabId, 'paused');
  await pausedVideo.waitForFunction(() => 'taPaused' in document.documentElement.dataset);
  assert.equal(await openVideoWithAds(), true);
  await expectAllowance(youtubeDomains);
  assert.equal(await readPageAd(pausedVideo), 'ad-ping');
  assert.equal(await pauseSite('youtube', 0), true);
  await pausedVideo.waitForFunction(() => !('taPaused' in document.documentElement.dataset));
  await expectAllowance();

  // The ads of the first video go before the settings and the page are there, and the card still
  // counts them. It leaves by itself, or as soon as the page moves on to another video.
  const card = cardOn(pausedVideo);
  assert.equal(await card.count(), 0);
  await openOptions('YouTube');
  await toggle('youtube-indicator');
  assert.equal(await openVideoWithAds(), false);
  await card.getByRole('status').getByText('1 ad blocked').waitFor();
  await card.getByText('on youtube.com', { exact: true }).waitFor();
  const cardStyle = await card.locator('.ta-card').evaluate((node) => {
    const { display, backgroundColor } = getComputedStyle(node);
    return { display, backgroundColor, width: node.querySelector('svg').clientWidth };
  });
  assert.deepEqual(cardStyle, { display: 'flex', backgroundColor: LIGHT, width: 28 });
  assert.equal(await card.evaluate((node) => getComputedStyle(node).pointerEvents), 'none');
  // Another ad blocked in the meantime keeps it a little longer.
  await card.waitFor({ state: 'detached', timeout: 15_000 });
  assert.equal(await openVideoWithAds(), false);
  await card.waitFor();
  // An ad on the next video brings the card back while it is still sliding out.
  await evaluate(pausedVideo, () => {
    history.pushState({}, '', '/watch?v=nextVideo12');
    const activity = { id: 'nextVideo12', state: 'blocking', source: 'video' };
    globalThis.postMessage({ youtubeAdblockerActivity: activity }, globalThis.location.origin);
  });
  await delay(1_000);
  await card.getByText('1 ad blocked').waitFor();
  assert.equal(await card.getAttribute('data-leaving'), null);
  await evaluate(pausedVideo, () => history.pushState({}, '', '/watch?v=lastVideo12'));
  await card.waitFor({ state: 'detached', timeout: 1_000 });
  await toggle('youtube-indicator');
  await pausedVideo.close();

  const shield = await context.newPage();
  const monitorAudio = () => {
    globalThis.audioWrites = [];
    for (const key of ['muted', 'volume']) {
      const proto = globalThis.HTMLMediaElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, key);
      Object.defineProperty(proto, key, {
        ...descriptor,
        set() {
          globalThis.audioWrites.push(key);
        },
      });
    }
    globalThis.addEventListener('message', ({ data }) => {
      if (data?.youtubeAdblockerSettings)
        globalThis.blockingPaused = data.youtubeAdblockerSettings.paused;
    });
  };
  await shield.addInitScript(monitorAudio);
  const shieldUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
  for (const muted of [false, true]) {
    await shield.goto(shieldUrl);
    const id = await tabIdFor(shield);
    await waitForState(id, 'ready');
    const beforeAd = await evaluate(
      shield,
      (muted) => {
        const player = document.getElementById('movie_player');
        player.innerHTML = `<video ${muted ? 'muted' : ''}></video><button class="ytp-skip-ad-button"></button>`;
        const video = player.querySelector('video');
        Object.defineProperties(video, {
          duration: { value: 30 },
          currentTime: { value: 5, writable: true },
        });
        globalThis.clicks = 0;
        player.querySelector('button').onclick = () => globalThis.clicks++;
        return [video.muted, video.volume];
      },
      muted,
    );
    assert.deepEqual(beforeAd, [muted, 1]);
    await evaluate(shield, () =>
      document.getElementById('movie_player').classList.add('ad-showing'),
    );
    assert.deepEqual(
      await evaluate(shield, () => [
        document.querySelector('video').currentTime,
        globalThis.clicks > 0,
        globalThis.audioWrites,
      ]),
      [30, true, []],
    );
    await waitForBadge(id, '1');
    const shieldCounters = await readCounters(id);
    assert.deepEqual(shieldCounters.kinds, { video: 1 });
    assert.equal(shieldCounters.savedSec, 25);
    await evaluate(shield, () => {
      const video = document.querySelector('video');
      video.outerHTML = video.muted ? '<video></video>' : '<video muted></video>';
    });
    assert.equal(await pauseSite('youtube', Number.MAX_SAFE_INTEGER), true);
    await shield.waitForFunction(() => globalThis.blockingPaused === true);
    const clicks = await evaluate(shield, () => globalThis.clicks);
    await delay(450);
    assert.equal(await evaluate(shield, () => globalThis.clicks), clicks);
    await evaluate(shield, () =>
      document.getElementById('movie_player').classList.remove('ad-showing'),
    );
    assert.equal(await pauseSite('youtube', 0), true);
    await shield.waitForFunction(() => globalThis.blockingPaused === false);
    assert.deepEqual(
      await evaluate(shield, () => {
        const video = document.querySelector('video');
        return [video.muted, video.volume, globalThis.audioWrites];
      }),
      [!muted, 1, []],
    );
  }
  await shield.close();
  await expectEventually(async () => (await readTimeSaved())?.youtube, 50);

  await openOptions('YouTube');
  assert.match(await popup.locator('.ta-option-count').textContent(), /50s saved$/);
  await toggle('youtube-video');
  assert.deepEqual(await enabledRules(), ['display', 'youtube_display']);
  await toggle('youtube-video');
  await toggle('platform-youtube');
  await expectScripts('youtube');
  assert.deepEqual(await enabledRules(), ['display']);
  await toggle('platform-youtube');
  await expectScripts();
  // Subscribed Twitch channel disables ad blocking automatically and loads GQL profile avatar even without DOM img.
  const subPage = await context.newPage();
  await subPage.goto('https://www.twitch.tv/silent');
  const loadProfiles = (tab, login) =>
    evaluate(
      tab,
      async (login) => {
        const last = login === 'sidebar' ? 'other_139' : login;
        const received = globalThis.waitForMessage(
          (data) => data?.twitchAdblockerSubStatus?.channel === last,
        );
        await fetch('https://gql.twitch.tv/gql', {
          method: 'POST',
          body: JSON.stringify({ operationName: 'ChannelShell', variables: { login } }),
        });
        await received;
      },
      login,
    );
  await loadProfiles(subPage, 'silent');
  await loadProfiles(subPage, 'sidebar');

  const subTabId = await tabIdFor(subPage);
  const subCounters = await readCounters(subTabId);
  assert.equal(subCounters.subscribed, true);
  assert.equal(subCounters.avatar, silentAvatarUrl);
  assert.equal(subCounters.displayName, 'Silent');
  await expectAllowance(['twitch.tv'], subTabId, ['edge.ads.twitch.tv']);
  assert.deepEqual(await readCsai(subPage), nativeAd);
  const displayMatch = await evaluate(
    worker,
    async (tabId) => {
      const result = await chrome.declarativeNetRequest.testMatchOutcome({
        tabId,
        initiator: 'https://www.twitch.tv',
        type: 'script',
        url: 'https://aax.amazon-adsystem.com/e/dtb.js',
      });
      return result.matchedRules.map((rule) => rule.rulesetId);
    },
    subTabId,
  );
  assert.deepEqual(displayMatch, ['display']);
  const subResult = await evaluate(
    subPage,
    async (trackUrl) => {
      await globalThis.requestToken('silent', { Authorization: 'OAuth user' });
      await fetch('https://usher.ttvnw.net/api/v2/channel/hls/silent.m3u8?token=sub&sig=sub');
      return (await fetch(trackUrl)).text();
    },
    cdn + 'native.m3u8',
  );
  assert.equal(capturedSubTokenPlayerType, 'site');
  assert.equal(subResult, nativeMedia);
  assert.equal(await readBadge(subTabId), '');

  // Blocking ads on another Twitch tab and switching back to the subscribed tab must NOT show a badge on the subscribed tab.
  await page.bringToFront();
  await page.reload();
  assert.equal(await fromPage(), clean);
  await waitForBadge(twitchTabId, '1');

  await subPage.bringToFront();
  await delay(150);
  const subStatusAfterSwitch = await readStatus(subTabId);
  assert.equal(subStatusAfterSwitch.state, 'subscribed');
  assert.equal(subStatusAfterSwitch.blocked, 0);
  assert.equal(await readBadge(subTabId), '');

  // The popup says so, and has no power button because there is nothing to turn off.
  const subPopup = await openPopupFor(subTabId);
  await subPopup.getByRole('heading', { name: 'You’re subscribed' }).waitFor();
  assert.equal(await subPopup.getByRole('status').textContent(), 'No ads to block on Silent');
  assert.equal(await subPopup.getByRole('button', { name: 'Block ads here' }).count(), 0);
  await subPopup.close();

  // The fast reply determines the action while a profile is missing. Returning to the
  // same URL must not revive either of the previous visits' pending replies.
  const latePage = await context.newPage();
  await latePage.goto('https://www.twitch.tv/first');
  const latePopup = await openPopupFor(await tabIdFor(latePage), { holdProfiles: true });
  const lateLine = latePopup.locator('.ta-power-line');
  const latePower = latePopup.locator('button.ta-power-button');
  const expectLine = async (text, requests) => {
    await lateLine.getByText(text, { exact: true }).waitFor();
    assert.equal(await latePower.isEnabled(), true);
    assert.equal(await lateLine.locator('img').count(), 0);
    assert.equal(await evaluate(latePopup, () => globalThis.profiles.length), requests);
  };
  await expectLine('No ads so far on First', 1);
  assert.deepEqual(await readCsai(latePage), blockedAd);
  await expectLine('1 ad blocked on First', 1);
  await evaluate(latePage, () => history.pushState({}, '', '/second'));
  await expectLine('No ads so far on Second', 2);
  await evaluate(latePage, () => history.pushState({}, '', '/first'));
  await expectLine('No ads so far on First', 3);
  await evaluate(latePopup, () => {
    globalThis.profiles[0]();
    globalThis.profiles[1]();
  });
  assert.deepEqual(await readCsai(latePage), blockedAd);
  await expectLine('1 ad blocked on First', 3);
  const readAllowed = () =>
    evaluate(worker, async () => (await chrome.storage.local.get({ whitelist: [] })).whitelist);
  const allowedBefore = await readAllowed();
  await latePower.click();
  await lateLine.getByText('Ads can show on First').waitFor();
  assert.deepEqual(await readAllowed(), [...allowedBefore, 'first']);
  await latePower.click();
  await lateLine.getByText('1 ad blocked on First').waitFor();
  assert.deepEqual(await readAllowed(), allowedBefore);
  await evaluate(latePopup, () => globalThis.profiles.at(-1)(true));
  await lateLine.locator('img').waitFor();
  assert.equal(await lateLine.textContent(), '1 ad blocked on First');
  assert.equal(await latePower.getAttribute('aria-pressed'), 'true');
  await latePopup.close();
  await latePage.close();

  // The manage button counts for a channel shown by a name unlike its login, but not while the
  // page still shows the previous channel.
  const subscribedByButton = async (heading) => {
    await evaluate(
      subPage,
      (name) => {
        history.pushState({}, '', '/nihongo');
        document.body.innerHTML =
          '<div data-a-target="channel-info-content"><h1></h1>' +
          '<button data-a-target="manage-sub-button"></button></div>';
        document.querySelector('h1').textContent = name;
        globalThis.postMessage(
          { twitchAdblockerProfile: { channel: 'nihongo', displayName: '日本語' } },
          globalThis.location.origin,
        );
      },
      heading,
    );
    await delay(100);
    return (await readCounters(subTabId)).subscribed;
  };
  assert.equal(await subscribedByButton('Silent'), false);
  assert.equal(await subscribedByButton('日本語'), true);

  await subPage.goto('https://example.org/');
  await expectAllowance();
  await subPage.close();

  // Learn the subscription in this document before leaving the current channel.
  await loadProfiles(page, 'silent');
  const navigateWithLateAd = async (next) => {
    await evaluate(
      page,
      async (next) => {
        history.pushState({}, '', '/' + next);
        globalThis.dispatchEvent(new Event('popstate'));
        const received = globalThis.waitForMessage((data) => data?.twitchAdblockerAdBlocked);
        globalThis.postMessage(
          { twitchAdblockerAdBlocked: { kind: 'csai', id: 'demo' } },
          globalThis.location.origin,
        );
        await received;
      },
      next,
    );
    const current = await readCounters(twitchTabId);
    assert.equal(current.blocked, 0);
    assert.equal(current.subscribed, next === 'silent');
    await waitForBadge(twitchTabId, '');
  };
  await navigateWithLateAd('silent');
  await expectAllowance(['twitch.tv'], twitchTabId, ['edge.ads.twitch.tv']);
  assert.deepEqual(await readCsai(page), nativeAd);
  await navigateWithLateAd('another');
  await expectAllowance();
  assert.deepEqual(await readCsai(page), blockedAd);
  await waitForBadge(twitchTabId, '1');
  await page.goto('https://example.org/');
  assert.equal(await banner.isVisible(), true);
  assert.deepEqual(await readCsai(page), nativeAd);
  assert.deepEqual(
    await evaluate(page, () => globalThis.readXhr('https://edge.ads.twitch.tv/v1/xhr')),
    nativeAd,
  );
  assert.equal(await fromPage(), nativeMedia);
  assert.equal(await fromWorker(true), nativeMedia);
  assert.equal(
    await evaluate(page, () =>
      JSON.stringify({ context: {}, playbackContext: {}, videoId: 'demo' }),
    ),
    '{"context":{},"playbackContext":{},"videoId":"demo"}',
  );
  await waitForBadge(twitchTabId, '');

  // Exercise the live test's observer with real video frames and deliberately mismatched labels.
  await page.addInitScript(observeTwitchVideo);
  await page.goto('https://www.twitch.tv/demo');
  await evaluate(page, () => {
    const video = document.querySelector('video[muted]');
    const canvas = document.createElement('canvas');
    const draw = (height) => {
      canvas.width = Math.round((height * 16) / 9);
      canvas.height = height;
      canvas.getContext('2d').fillRect(0, 0, canvas.width, height);
    };
    draw(1080);
    // play() fires its own waiting event, which can arrive after the first frame and be counted.
    globalThis.addEventListener(
      'waiting',
      (event) => event.isTrusted && event.stopImmediatePropagation(),
      true,
    );
    video.srcObject = canvas.captureStream();
    void video.play();
    // videoHeight changes before its resize event, so drawing again too soon would skip a height.
    globalThis.playHeight = (height) =>
      new Promise((resolve) => {
        const listener = () => {
          if (video.videoHeight !== height) return;
          video.removeEventListener('resize', listener);
          resolve();
        };
        video.addEventListener('resize', listener);
        draw(height);
      });
    globalThis.activity = (state, quality, extra = {}) => {
      globalThis.dispatchEvent(
        new MessageEvent('message', {
          source: globalThis,
          origin: globalThis.location.origin,
          data: { twitchAdblockerActivity: { id: 'demo', state, quality, ...extra } },
        }),
      );
    };
  });
  await page.waitForFunction(() => document.querySelector('video[muted]').videoHeight === 1080);
  await evaluate(page, () => {
    globalThis.activity('blocking', '480p');
    document.querySelector('video[muted]').dispatchEvent(new Event('waiting'));
  });
  for (const height of [720, 480, 1080]) {
    await evaluate(page, (next) => globalThis.playHeight(next), height);
    await evaluate(page, () => globalThis.activity('blocking', 'HD'));
  }
  const phases = await evaluate(page, () => {
    globalThis.activity('idle');
    return globalThis
      .readTwitchVideo()
      .phases.map(({ name, heights, waits }) => [name, heights, waits]);
  });
  assert.deepEqual(phases, [
    ['before', [1080], 0],
    ['during', [1080, 720, 480, 1080], 1],
    ['after', [1080], 0],
  ]);

  // Re-selecting a player must not recount its dropped frames or keep the prior player's waits.
  const replacement = await evaluate(page, () => {
    const [b, a] = document.querySelectorAll('video');
    let quality = { totalVideoFrames: 300, droppedVideoFrames: 4 };
    for (const video of [a, b]) {
      Object.defineProperties(video, {
        paused: { value: false },
        videoHeight: { value: 1080 },
        ended: { value: false },
        getVideoPlaybackQuality: {
          value: () => (video === a ? quality : { totalVideoFrames: 100, droppedVideoFrames: 2 }),
        },
      });
    }
    a.style.width = '400px';
    b.style.width = '200px';
    globalThis.activity('blocking', 'HD');
    const sample = () => globalThis.readTwitchVideo().phases.at(-1);
    a.__reactFiber$fixture = {
      memoizedProps: { mediaPlayerInstance: { getLiveLatency: () => 1.75 } },
    };
    const latency = sample().latency;
    b.style.width = '600px';
    a.dispatchEvent(new Event('waiting'));
    b.dispatchEvent(new Event('waiting'));
    sample();
    b.style.width = '200px';
    const { frames, dropped, waits } = sample();
    quality = { totalVideoFrames: 360, droppedVideoFrames: 5 };
    globalThis.activity('idle');
    const during = globalThis.readTwitchVideo().phases.at(-2);
    // The new source has fewer total frames even though its drop count is higher.
    quality = { totalVideoFrames: 30, droppedVideoFrames: 6 };
    const after = sample();
    return {
      frames,
      dropped,
      waits,
      latency,
      during: [during.dropped, during.frames],
      after: [after.dropped, after.frames],
    };
  });
  assert.deepEqual(replacement, {
    frames: 100,
    dropped: 2,
    waits: 1,
    latency: 1.75,
    during: [3, 160],
    after: [6, 30],
  });
  const scansPage = await context.newPage();
  await page.close();
  await popup.close();

  // Keep the virtual clock separate from real popup, alarm and idle observations.
  const now = Date.now();
  await context.clock.install({ time: now });
  await context.clock.pauseAt(now + 10_000);
  const advance = (ms) => context.clock.runFor(ms);
  await scansPage.goto('https://kick.com/streamer');
  await evaluate(scansPage, () => {
    const chat = document.createElement('div');
    chat.id = 'chatroom-messages';
    globalThis.scanTimes = [];
    const root = {
      memoizedProps: null,
      type: null,
      stateNode: null,
      sibling: null,
      get child() {
        globalThis.scanTimes.push(performance.now());
        return null;
      },
    };
    document.__reactContainer$test = { stateNode: { current: root } };
    document.body.append(chat);
  });
  await advance(400);
  const scanTimes = () => evaluate(scansPage, () => globalThis.scanTimes);
  const baseline = (await scanTimes()).at(-1);
  assert.ok(Number.isFinite(baseline));
  await evaluate(scansPage, () => {
    const chat = document.getElementById('chatroom-messages');
    const timer = setInterval(() => chat.append(document.createElement('p')), 25);
    setTimeout(() => clearInterval(timer), 2100);
  });
  await advance(2100);
  const chatTimes = (await scanTimes()).filter((at) => at > baseline);
  assert.equal(chatTimes.length, 2);
  assert.ok(chatTimes[0] - baseline >= 990 && chatTimes[1] - chatTimes[0] >= 990);
  const pageChange = await evaluate(scansPage, () => {
    document.getElementById('chatroom-messages').append(document.createElement('p'));
    document.body.append(document.createElement('p'));
    return performance.now();
  });
  await advance(300);
  const pageScans = (await scanTimes()).filter((at) => at >= pageChange);
  assert.equal(pageScans.length, 1);
  await scansPage.close();

  const heldPage = await context.newPage();
  await heldPage.goto('https://www.youtube.com/watch?v=heldVideo12');
  await advance(499);
  assert.deepEqual(await evaluate(heldPage, () => globalThis.reloads), [['heldVideo12', 0]]);
  await heldPage.close();

  const recovery = await context.newPage();
  await recovery.addInitScript(monitorAudio);
  await recovery.goto(shieldUrl);
  await evaluate(recovery, () => {
    const player = document.getElementById('movie_player');
    const video = player.querySelector('video');
    const trace = (globalThis.trace = { seeks: [], inspections: 0, clicks: 0, loads: [] });
    const fixture = (globalThis.fixture = {
      paused: false,
      position: 5,
      debug: 'SSAP, CONTENT',
      duration: 15,
    });
    Object.defineProperties(video, {
      paused: { get: () => fixture.paused },
      duration: { value: 30 },
      currentTime: {
        get: () => fixture.position,
        set(value) {
          trace.seeks.push(['video', value]);
          fixture.position = value;
        },
      },
    });
    player.getStatsForNerds = () => {
      trace.lastSample = fixture.debug;
      return { debug_info: fixture.debug };
    };
    player.getPlayerResponse = () => {
      trace.inspections++;
      return { videoDetails: { videoId: 'dQw4w9WgXcQ', lengthSeconds: '30' } };
    };
    player.getProgressState = () => ({ current: 1, duration: fixture.duration });
    player.seekTo = (seconds) => trace.seeks.push(['player', seconds, fixture.duration]);
    const skip = document.createElement('button');
    skip.className = 'ytp-skip-ad-button';
    skip.onclick = () => trace.clicks++;
    player.append(skip);
    let count = 0;
    const timer = setInterval(() => {
      player.classList.toggle('ytp-autohide');
      if (++count === 40) clearInterval(timer);
    }, 10);
  });
  const traceAfter = async (ms) => {
    await advance(ms);
    return evaluate(recovery, () => globalThis.trace);
  };
  const hover = await traceAfter(650);
  assert.ok(hover.inspections > 0 && hover.inspections <= 6, `${hover.inspections} inspections`);
  assert.equal(hover.clicks, 0);
  await evaluate(recovery, () => {
    globalThis.fixture.debug = 'SSAP, AD';
    document.querySelector('video').dispatchEvent(new Event('timeupdate'));
  });
  const adSeeks = (await traceAfter(850)).seeks;
  assert.ok(adSeeks.length > 0);
  for (const seek of adSeeks) assert.deepEqual(seek, ['player', 15, 15]);
  await evaluate(recovery, () => {
    globalThis.fixture.duration = 30;
  });
  const contentLength = await traceAfter(1400);
  assert.deepEqual(contentLength.seeks, adSeeks);
  assert.equal(contentLength.lastSample, 'SSAP, AD');
  await evaluate(recovery, () => {
    globalThis.fixture.debug = 'SSAP, CONTENT';
    globalThis.fixture.duration = 15;
  });
  const afterAd = await traceAfter(900);
  assert.equal(afterAd.lastSample, 'SSAP, CONTENT');
  assert.equal(afterAd.clicks, contentLength.clicks);
  assert.deepEqual(afterAd.seeks, adSeeks);

  // A paused video can still have a positive playback position behind a real captcha.
  await evaluate(recovery, () => {
    const player = document.getElementById('movie_player');
    globalThis.fixture.paused = true;
    globalThis.trace.plays = 0;
    player.querySelector('video').play = async () => {
      globalThis.trace.plays++;
    };
    player.loadVideoById = (id) => globalThis.trace.loads.push([id]);
    player.getPlayerResponse = () => ({
      videoDetails: { videoId: 'captcha1234' },
      playabilityStatus: {
        status: 'UNPLAYABLE',
        errorScreen: { playerErrorMessageRenderer: { playerCaptchaViewModel: {} } },
      },
    });
    const error = document.createElement('yt-playability-error-supported-renderers');
    error.id = 'error-screen';
    error.textContent = 'Something went wrong. Please try again later.';
    error.append(document.createElement('yt-player-captcha-view-model'));
    document.body.append(error);
  });
  const captcha = await traceAfter(400);
  assert.equal(await recovery.locator('#error-screen').isVisible(), true);
  assert.equal(captcha.plays, 0);
  assert.deepEqual(captcha.loads, []);

  await evaluate(recovery, () => {
    const player = document.getElementById('movie_player');
    const video = player.querySelector('video');
    document.getElementById('error-screen').remove();
    globalThis.readParams = () =>
      JSON.parse(JSON.stringify({ context: {}, playbackContext: {}, videoId: 'blocked1234' }))
        .params ?? 'plain';
    globalThis.trace.defaultParams = globalThis.readParams();
    player.getPlayerResponse = () => ({
      videoDetails: { videoId: 'blocked1234' },
      playerConfig: { playbackStartConfig: { startSeconds: 37 } },
      playabilityStatus: {
        status: 'UNPLAYABLE',
        errorScreen: {
          playerErrorMessageRenderer: {
            subreason: {
              runs: [
                {
                  webPageType: 'WEB_PAGE_TYPE_UNKNOWN',
                  url: 'https://support.google.com/youtube/answer/3037019',
                },
              ],
            },
          },
        },
      },
    });
    player.loadVideoById = (id, position) => {
      const load = [id, position];
      globalThis.trace.loads.push(load);
      setTimeout(() => load.push(globalThis.readParams()), 400);
    };
    video.dispatchEvent(new Event('timeupdate'));
  });
  const recovered = await traceAfter(4200);
  assert.equal(recovered.defaultParams, 'eAE');
  assert.deepEqual(recovered.loads, [
    ['blocked1234', 37, 'eAE'],
    ['blocked1234', 37, 'plain'],
  ]);
  assert.equal(await evaluate(recovery, () => globalThis.readParams()), 'eAE');

  await evaluate(recovery, () => {
    const player = document.getElementById('movie_player');
    player.getPlayerStateObject = () => ({ isBuffering: true });
    player.getStatsForNerds = () => ({ buffer_health_seconds: '0.00 s', resolution: '0x0' });
    player.loadVideoById = (id, position) => globalThis.trace.loads.push([id, position]);
    globalThis.ytInitialPlayerResponse = {
      videoDetails: { videoId: 'inlineAds12', author: 'Demo' },
      adPlacements: [{ id: 1 }],
    };
    player.getPlayerResponse = () => globalThis.ytInitialPlayerResponse;
    document.dispatchEvent(new Event('yt-navigate-finish'));
  });
  assert.deepEqual((await traceAfter(499)).loads.slice(2), [['inlineAds12', 0]]);
  await evaluate(recovery, () => {
    const player = document.getElementById('movie_player');
    player.getPlayerResponse = () => ({ videoDetails: { videoId: 'otherVideo1' } });
    document.dispatchEvent(new Event('yt-navigate-finish'));
  });
  assert.deepEqual((await traceAfter(2999)).loads.slice(2), [['inlineAds12', 0]]);
  assert.deepEqual((await traceAfter(250)).loads.slice(2), [
    ['inlineAds12', 0],
    ['otherVideo1', 0],
  ]);
  await evaluate(recovery, () => {
    const player = document.getElementById('movie_player');
    delete player.getPlayerResponse;
    delete player.getPlayerStateObject;
    globalThis.addEnforcement = (wrapper) => {
      const element = document.createElement(wrapper);
      element.append(document.createElement('ytd-enforcement-message-view-model'));
      document.body.append(element);
    };
    globalThis.addEnforcement('tp-yt-paper-dialog');
  });
  await advance(30);
  const enforcement = recovery.locator('ytd-enforcement-message-view-model');
  assert.equal(await enforcement.count(), 0);
  await evaluate(recovery, () => globalThis.addEnforcement('section'));
  await advance(1400);
  assert.equal(await enforcement.count(), 0);
  assert.deepEqual(await evaluate(recovery, () => globalThis.audioWrites), []);
  await recovery.close();

  assert.deepEqual(errors, []);
  console.log(
    'Chromium passed. Zero-proxy GQL pre-roll rewrite, CSAI fetch+XHR block, toolbar badge counter, popup/overlay UI, page/worker HD backup recovery, settings and origin scope checked.',
  );
} finally {
  holdPage.resolve();
  await context.close();
}
