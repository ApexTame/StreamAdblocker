import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { observeTwitchVideo } from './twitchVideo.mjs';

const { version } = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));

const directory = resolve('dist/chrome-mv3');
const context = await chromium.launchPersistentContext('', {
  headless: true,
  executablePath: process.env.CHROMIUM_PATH || chromium.executablePath(),
  args: ['--disable-extensions-except=' + directory, '--load-extension=' + directory],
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
const ANY_COUNT = /^[1-9]\d*$/;
let holdPage = Promise.withResolvers();
let capturedPageTokenReq = null;
let capturedSubTokenPlayerType = null;

await context.route('https://**/*', async (route) => {
  const req = route.request();
  const url = req.url();
  const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
  const serve = (body, contentType = 'text/plain') => route.fulfill({ body, headers, contentType });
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
    return serve(
      JSON.stringify({
        id: 10,
        user_id: 20,
        slug: 'streamer',
        playback_url: 'https://test.us-west-2.playback.live-video.net/api/video/v1/streamer.m3u8',
        user: {
          username: 'Streamer',
          profile_pic: 'https://files.kick.com/images/user/20/profile_image/streamer.webp',
        },
        livestream: { session_title: 'Live' },
      }),
      'application/json',
    );
  }
  if (url === 'https://test.us-west-2.playback.live-video.net/api/video/v1/streamer.m3u8') {
    return serve('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000\n1080p.m3u8');
  }
  if (url === 'https://web.kick.com/api/v1/stream/10/playback') {
    return serve(
      JSON.stringify({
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
      }),
      'application/json',
    );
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
  if (url === 'https://www.youtube.com/watch?v=creatorVid1') {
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
        const createdAt = performance.now();
        player.loadVideoById = () => {
          globalThis.reloadDelay ??= performance.now() - createdAt;
        };
        document.documentElement.append(player);
      </script>`,
      'text/html',
    );
  }
  if (url.startsWith('https://www.youtube.com/youtubei/v1/player')) {
    return serve(
      JSON.stringify({
        videoDetails: { videoId: 'dQw4w9WgXcQ', title: 'Demo Video' },
        adPlacements: [{ adPlacementRenderer: { id: 'pre1' } }],
        playerAds: [{ playerLegacyDesktopWatchAdsRenderer: {} }],
        adSlots: [{ adSlotRenderer: {} }],
        streamingData: { formats: [{ itag: 22 }] },
      }),
      'application/json',
    );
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
    return serve(
      JSON.stringify({
        entries: [
          { command: { reelWatchEndpoint: { videoId: 'realShort1' } } },
          {
            command: {
              reelWatchEndpoint: { videoId: 'adShort1', adClientParams: { isAd: true } },
            },
          },
        ],
      }),
      'application/json',
    );
  }
  if (url.startsWith('https://www.youtube.com/youtubei/v1/browse')) {
    return serve(
      JSON.stringify({
        contents: [{ adSlotRenderer: { id: 'feed-ad' } }, { videoRenderer: { videoId: 'real1' } }],
      }),
      'application/json',
    );
  }
  if (url.startsWith('https://www.youtube.com/youtubei/v1/dynamic_test')) {
    return serve(
      JSON.stringify({
        videoDetails: { videoId: 'dQw4w9WgXcQ' },
        adPlacements: [{ id: 'dyn-ad' }],
        auxiliaryUi: {
          messageRenderers: {
            bkaEnforcementMessageViewModel: { title: 'Enforcement' },
          },
        },
      }),
      'application/json',
    );
  }
  if (url.startsWith('https://www.youtube.com/pagead/')) {
    return serve('ad-ping', 'text/plain');
  }
  if (url === 'https://play.ovp.peacocktv.com/video/playouts/vod') {
    return serve(
      JSON.stringify({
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
      }),
      'application/json',
    );
  }
  if (
    url === 'https://pconfig-prd.cdn.peacocktv.com/js/20.0.2-4/peacock/browser/browser-config.json'
  ) {
    return serve(
      JSON.stringify({
        default: {
          defaultPlayer: 'Tape',
          requestSlePreroll: true,
          addons: { adInsertion: { enabled: true } },
        },
      }),
      'application/json',
    );
  }
  if (url === 'https://gql.twitch.tv/gql') {
    const body = JSON.parse(req.postData() || '{}');
    if (body.operationName === 'ChannelShell' && body.variables?.login === 'silent') {
      return serve(
        JSON.stringify({
          data: {
            user: {
              login: 'silent',
              displayName: 'Silent',
              profileImageURL: silentAvatarUrl,
              self: { subscriptionBenefit: { id: 'sub-silent', tier: '1000' } },
            },
          },
        }),
        'application/json',
      );
    }
    if (body.variables?.login === 'silent' && body.operationName === 'PlaybackAccessToken') {
      capturedSubTokenPlayerType = body.variables.playerType;
      return serve(
        JSON.stringify({
          data: {
            streamPlaybackAccessToken: {
              value: JSON.stringify({ channel: 'silent', hide_ads: true }),
              signature: 'sig-sub',
            },
          },
        }),
        'application/json',
      );
    }
    if (body.variables?.playerType && !req.headers()['authorization']?.includes('backup-check')) {
      if (body.variables.login === 'demo' && body.operationName === 'PlaybackAccessToken') {
        capturedPageTokenReq ??= {
          playerType: body.variables.playerType,
          hasDeviceId: Boolean(req.headers()['x-device-id'] || req.headers()['device-id']),
          hasAuth: Boolean(req.headers()['authorization']),
        };
      }
    }
    if (typeof body.query === 'string' && body.query.includes('profileImageURL')) {
      const isSilent = body.query.includes('"silent"');
      return serve(
        JSON.stringify({
          data: {
            user: {
              displayName: isSilent ? 'Silent' : 'demo',
              profileImageURL: isSilent ? silentAvatarUrl : avatarUrl,
            },
          },
        }),
        'application/json',
      );
    }
    if (typeof body.query === 'string' && body.query.includes('videos(')) {
      return serve(
        JSON.stringify({ data: { user: { videos: { edges: [] } } } }),
        'application/json',
      );
    }
    return serve(
      JSON.stringify({
        data: {
          streamPlaybackAccessToken: {
            value: 'tok-' + (body.variables?.playerType || 'backup'),
            signature: 'sig-backup',
          },
        },
      }),
      'application/json',
    );
  }
  if (url.startsWith('https://usher.ttvnw.net/api/v2/channel/hls/silent.m3u8')) {
    return serve(
      '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720,CODECS="avc1.1,mp4a.40.2"\n' +
        cdn +
        'native.m3u8',
    );
  }
  if (url.startsWith('https://usher.ttvnw.net/api/v2/channel/hls/demo.m3u8')) {
    const path = url.includes('sig=sig-backup') ? 'fresh' : 'native';
    return serve(
      '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720,CODECS="avc1.1,mp4a.40.2"\n' +
        cdn +
        path +
        '.m3u8',
    );
  }
  if (url === cdn + 'native.m3u8') return serve(nativeMedia);
  if (url === cdn + 'fresh.m3u8') return serve(clean);
  if (url === avatarUrl) {
    return route.fulfill({
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=',
        'base64',
      ),
      contentType: 'image/png',
    });
  }
  if (url.startsWith('https://edge.ads.twitch.tv/')) {
    return route.abort();
  }
  await route.abort();
});

try {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const registrations = () =>
    worker.evaluate(async () =>
      (await chrome.scripting.getRegisteredContentScripts()).map((item) => item.id).sort(),
    );
  for (let i = 0; i < 50 && (await registrations()).length !== 10; i++) await delay(100);
  // Twitch, Kick, Peacock, and YouTube blocking start enabled out of the box (no proxy needed).
  assert.deepEqual(await registrations(), [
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
  ]);

  const matchedRules = await worker.evaluate(async () => {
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
        matched.push(result.matchedRules.map((rule) => rule.ruleId));
      }
    }
    return matched;
  });
  assert.deepEqual(matchedRules, [[1], [1], [], [2], [], [], [], []]);

  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('https://www.twitch.tv/demo');

  // Display filtering hides banners, shoppable cards and empty ad countdowns.
  const banner = page.getByText('Banner');
  assert.equal(await banner.isVisible(), false);
  assert.equal(await page.getByText('Quick Shop').isVisible(), false);
  assert.equal(await page.getByText('Shop overlay').isVisible(), false);
  assert.equal(await page.getByText('Ad break').isVisible(), false);
  assert.equal(await page.getByText('Chat').isVisible(), true);

  // Page GQL PlaybackAccessToken is rewritten to embed without device-id, keeping auth.
  await page.evaluate(async () => {
    await fetch('https://gql.twitch.tv/gql', {
      method: 'POST',
      headers: {
        'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko',
        'X-Device-Id': 'original-device',
        Authorization: 'OAuth user-session',
      },
      body: JSON.stringify({
        operationName: 'PlaybackAccessToken',
        variables: { isLive: true, isVod: false, login: 'demo', playerType: 'site' },
      }),
    });
  });
  assert.deepEqual(capturedPageTokenReq, {
    playerType: 'embed',
    hasDeviceId: false,
    hasAuth: true,
  });

  // CSAI edge.ads.twitch.tv requests are answered locally with empty 200 (fetch + XHR).
  const csaiStatuses = await page.evaluate(async () => {
    const f = (await fetch('https://edge.ads.twitch.tv/v1/ad')).status;
    const x = await new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', 'https://edge.ads.twitch.tv/v1/xhr');
      xhr.onload = () => resolve(xhr.status);
      xhr.send();
    });
    return [f, x];
  });
  assert.deepEqual(csaiStatuses, [200, 200]);

  const fromPage = () =>
    page.evaluate(
      async ([masterUrl, track]) => {
        await fetch(masterUrl);
        return (await fetch(track)).text();
      },
      [master, cdn + 'native.m3u8'],
    );
  assert.equal(await fromPage(), clean);

  const readBadge = (tabId) =>
    worker.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);
  const waitForBadge = async (tabId, expected) => {
    let text;
    for (let i = 0; i < 30; i++) {
      text = await readBadge(tabId);
      if (expected instanceof RegExp ? expected.test(text) : text === expected) return;
      await delay(100);
    }
    assert.fail(`The badge shows "${text}" instead of ${expected}`);
  };

  // Toolbar badge reflects the blocked ads count on this Twitch tab (2 CSAI + 1 video break = 3).
  const twitchTabId = await worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'https://www.twitch.tv/*' });
    return tabs[0]?.id;
  });
  assert.ok(typeof twitchTabId === 'number');
  await waitForBadge(twitchTabId, '3');
  assert.deepEqual(
    await worker.evaluate((tabId) => chrome.action.getBadgeBackgroundColor({ tabId }), twitchTabId),
    [16, 28, 63, 255],
  );

  // Bridge reads the channel's jtvnw.net profile picture and display name from the page.
  const counters = await worker.evaluate(
    (tabId) => chrome.tabs.sendMessage(tabId, { type: 'counters' }, { frameId: 0 }),
    twitchTabId,
  );
  assert.equal(counters.avatar, avatarUrl);
  assert.equal(counters.displayName, 'demo');
  assert.deepEqual(counters.kinds, { video: 3 });

  // Badge stays hidden by default so viewing is completely unobstructed.
  const badge = page.locator('[data-ta-ad-overlay="blocking"]');
  assert.equal(await badge.count(), 0);

  const popup = await context.newPage();
  popup.on('pageerror', (error) => errors.push(error.message));
  popup.setDefaultTimeout(5000);
  await popup.goto(worker.url().replace('background.js', 'index.html'));
  await popup.getByRole('heading', { name: 'Stream Adblocker', level: 1 }).waitFor();

  // The popup follows the browser until the user picks the other theme, also after opening it again.
  const LIGHT = 'rgb(255, 255, 255)';
  const DARK = 'rgb(18, 22, 31)';
  const background = () => popup.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const savedTheme = () =>
    worker.evaluate(async () => (await chrome.storage.local.get('theme')).theme);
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
    assert.equal(await savedTheme(), undefined);
  }

  // Home shows every platform enabled by default with separate local counts.
  await popup.waitForFunction(() =>
    /^3 blocked$/.test(document.querySelector('.ta-total')?.textContent ?? ''),
  );
  const { blockedByPlatform } = await worker.evaluate(() =>
    chrome.storage.local.get('blockedByPlatform'),
  );
  assert.ok(blockedByPlatform.twitch > 0);
  const twitchTotal = `${blockedByPlatform.twitch} blocked`;
  assert.equal(await popup.locator('.ta-total').textContent(), twitchTotal);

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
  await popup.getByText('December 19, 2026').waitFor();
  await popup.getByText(`v${version}`).waitFor();
  await popup.getByRole('link', { name: 'Have Feedback? Report it.' }).waitFor();
  await focused('[aria-label="Back"]');
  await popup.getByRole('button', { name: 'Back' }).click();
  await focused('.ta-footer button:first-child');

  const checkNoticeLook = async (notice) => {
    const card = notice.locator('[role="status"]');
    assert.equal(await card.locator('svg, img').count(), 0);
    assert.equal(
      await card.evaluate((node) => getComputedStyle(node).backgroundColor),
      'rgba(8, 8, 10, 0.84)',
    );
  };

  // Focus survives the disabled state while saving.
  await openOptions('Kick');
  for (let press = 0; press < 2; press += 1) {
    await popup.locator('#kick-vod').press('Space');
    await popup.waitForSelector('#kick-vod:enabled');
    await focused('#kick-vod');
  }
  assert.equal(await popup.locator('#kick-vod').isChecked(), true);

  // The whole row belongs to the switch, and options of a platform that is off keep their state.
  for (const expected of [false, true]) {
    await popup.locator('.ta-option:has(#platform-kick)').click({ position: { x: 2, y: 4 } });
    await popup.waitForSelector('#platform-kick:enabled');
    assert.equal(await popup.locator('#platform-kick').isChecked(), expected);
    assert.equal(await popup.locator('#kick-vod').isEnabled(), expected);
    assert.equal(await popup.locator('#kick-vod').isChecked(), true);
  }

  await openOptions('Twitch');
  assert.equal(await popup.getByText('Proxy settings').count(), 0);

  const toggle = async (id) => {
    await popup.locator('#' + id).click();
    await popup.waitForSelector('#' + id + ':enabled');
  };
  // Turning a platform off hides its badge, and turning it back on restores the count.
  await waitForBadge(twitchTabId, '3');
  // Both take effect in the open page, without a reload.
  await toggle('platform-twitch');
  await waitForBadge(twitchTabId, '');
  assert.equal(await fromPage(), nativeMedia);
  await banner.waitFor();
  await toggle('platform-twitch');
  await waitForBadge(twitchTabId, '3');
  await banner.waitFor({ state: 'hidden' });
  // A synchronous request freezes the tab, so it cannot answer until the response is released.
  const freezeTab = async () => {
    holdPage = Promise.withResolvers();
    const requested = page.waitForRequest('https://www.twitch.tv/hold');
    const frozen = page.evaluate(() => {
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
  await delay(300);
  await waitForBadge(twitchTabId, '');
  await toggle('platform-twitch');
  await waitForBadge(twitchTabId, '3');
  // Tab listeners would wake the background for every tab on every site.
  assert.deepEqual(
    await worker.evaluate(() =>
      ['onActivated', 'onUpdated', 'onRemoved'].map((name) => chrome.tabs[name].hasListeners()),
    ),
    [false, false, false],
  );
  assert.equal(await fromPage(), clean);
  await waitForBadge(twitchTabId, '4');
  // Toggling Adblocker notification ON shows the notice immediately on an already-open tab (no reload needed).
  await toggle('indicator');
  assert.deepEqual(await registrations(), [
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
  ]);
  await badge.getByText('Blocking ads').waitFor();
  await checkNoticeLook(badge);
  await page.reload();
  await waitForBadge(twitchTabId, '');
  assert.equal(await fromPage(), clean);
  await waitForBadge(twitchTabId, '1');
  await badge.getByText('Blocking ads').waitFor();
  assert.equal(await badge.evaluate((node) => getComputedStyle(node).pointerEvents), 'none');
  const muted = () =>
    page.locator('video').evaluateAll((nodes) => nodes.map((video) => video.muted));
  assert.deepEqual(await muted(), [false, true]);
  await badge
    .locator('time')
    .getByText(/^0:0[1-9]$/)
    .waitFor();

  // Clean gap between two commercials keeps badge & blocks second ad cleanly.
  nativeMedia = clean;
  await page.evaluate((url) => fetch(url).then((response) => response.text()), cdn + 'native.m3u8');
  await badge.waitFor();
  nativeMedia = ad.replace('Amazon|ad', 'Amazon|second');
  assert.equal(
    await page.evaluate(async (url) => (await fetch(url)).text(), cdn + 'native.m3u8'),
    clean,
  );

  // Worker playlist blocking (Twitch IVS worker blob + immediately-revoked Blob URL + page catalog lookup).
  const fromWorker = (readMaster) =>
    page.evaluate(
      async ([masterUrl, track]) => {
        const js =
          'importScripts("https://static.twitchcdn.net/assets/amazon-ivs-wasmworker.min-test.js");';
        const url = URL.createObjectURL(new Blob([js], { type: 'application/javascript' }));
        const player = new Worker(url);
        URL.revokeObjectURL(url);
        try {
          return await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Player worker timed out')), 5000);
            player.onmessage = ({ data }) => {
              clearTimeout(timer);
              resolve(data);
            };
            player.onerror = (event) => reject(new Error(event.message));
            player.postMessage([masterUrl, track]);
          });
        } finally {
          player.terminate();
        }
      },
      [readMaster ? master : null, cdn + 'native.m3u8'],
    );
  assert.equal(await fromWorker(true), clean);
  assert.equal(await fromWorker(false), clean);
  await badge.waitFor();

  // Compatibility with third-party extensions: non-player/module workers stay untouched,
  // outer Worker wrappers (e.g. quality/emote scripts) see Twitch's original 1-line blob and chain cleanly into our inner hook.
  const compatChecks = await page.evaluate(
    async ([masterUrl, track]) => {
      // 1. Third-party classic blob worker (e.g. chat/emote decoder) must NOT get our state postMessage or fetch hook.
      const thirdPartyJs =
        'const seen = []; onmessage = ({ data }) => { seen.push(data); if (data && data.ping) postMessage(seen); };';
      const thirdPartyUrl = URL.createObjectURL(
        new Blob([thirdPartyJs], { type: 'application/javascript' }),
      );
      const thirdPartyWorker = new Worker(thirdPartyUrl);
      const thirdPartySeen = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Third-party worker timed out')), 3000);
        thirdPartyWorker.onmessage = ({ data }) => {
          clearTimeout(timer);
          resolve(data);
        };
        thirdPartyWorker.onerror = (event) => reject(new Error(event.message));
        thirdPartyWorker.postMessage({ ping: true });
      });
      thirdPartyWorker.terminate();
      URL.revokeObjectURL(thirdPartyUrl);

      // 2. Module blob worker must pass straight through untouched.
      const moduleJs = 'self.onmessage = ({ data }) => postMessage("mod:" + data);';
      const moduleUrl = URL.createObjectURL(new Blob([moduleJs], { type: 'text/javascript' }));
      const moduleWorker = new Worker(moduleUrl, { type: 'module' });
      const moduleReply = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Module worker timed out')), 3000);
        moduleWorker.onmessage = ({ data }) => {
          clearTimeout(timer);
          resolve(data);
        };
        moduleWorker.onerror = (event) => reject(new Error(event.message));
        moduleWorker.postMessage('ok');
      });
      moduleWorker.terminate();
      URL.revokeObjectURL(moduleUrl);

      // 3. Outer Worker wrapper (loaded after us, like TAMQ/quality scripts) expects Twitch's 1-line blob,
      // rewrites it via an iframe's URL.createObjectURL (bypassing our URL hook), and chains to super(wrappedUrl).
      const prevWorker = globalThis.Worker;
      const frame = document.createElement('iframe');
      document.body.append(frame);
      const frameCreateUrl = frame.contentWindow.URL.createObjectURL.bind(frame.contentWindow.URL);
      let outerSawSingleLine = false;
      class OuterExtWorker extends prevWorker {
        constructor(url, opts) {
          const xhr = new XMLHttpRequest();
          xhr.open('GET', String(url), false);
          xhr.send();
          outerSawSingleLine = !xhr.responseText.includes('\n');
          const wrapped = `// ${xhr.responseText}\n${xhr.responseText}`;
          const wrappedUrl = frameCreateUrl(
            new Blob([wrapped], { type: 'application/javascript' }),
          );
          super(wrappedUrl, opts);
        }
      }
      globalThis.Worker = OuterExtWorker;

      const rawUrl = frameCreateUrl(
        new Blob(
          [
            'importScripts("https://static.twitchcdn.net/assets/amazon-ivs-wasmworker.min-test.js");',
          ],
          { type: 'application/javascript' },
        ),
      );
      const chainedPlayer = new Worker(rawUrl);
      const isSubclassInstance = chainedPlayer instanceof OuterExtWorker;
      const chainedResult = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Chained player worker timed out')), 5000);
        chainedPlayer.onmessage = ({ data }) => {
          clearTimeout(timer);
          resolve(data);
        };
        chainedPlayer.onerror = (event) => reject(new Error(event.message));
        chainedPlayer.postMessage([masterUrl, track]);
      });
      chainedPlayer.terminate();
      frame.contentWindow.URL.revokeObjectURL(rawUrl);
      frame.remove();
      globalThis.Worker = prevWorker;

      return {
        thirdPartySeen,
        moduleReply,
        outerSawSingleLine,
        isSubclassInstance,
        chainedResult,
      };
    },
    [master, cdn + 'native.m3u8'],
  );
  assert.deepEqual(compatChecks.thirdPartySeen, [{ ping: true }]);
  assert.equal(compatChecks.moduleReply, 'mod:ok');
  assert.equal(compatChecks.outerSawSingleLine, true);
  assert.equal(compatChecks.isSubclassInstance, true);
  assert.equal(compatChecks.chainedResult, clean);

  // Hermes WebSocket commercial break surfaces badge + player notice even when embed playlist has zero ads.
  await page.reload();
  await page.evaluate(async () => {
    await fetch('https://gql.twitch.tv/gql', {
      method: 'POST',
      headers: { 'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko', 'X-Device-Id': 'dev-1' },
      body: JSON.stringify({
        operationName: 'PlaybackAccessToken',
        variables: { isLive: true, isVod: false, login: 'demo', playerType: 'site' },
      }),
    });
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
  await badge.getByText('Blocking ads').waitFor();
  assert.equal(await badge.getByText('HD').count(), 0);
  // Twitch's commercial length turns the notice timer into a countdown.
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
  await waitForBadge(twitchTabId, '1');

  // Disabling Twitch Video + Display removes Twitch scripts & DNR rules cleanly while keeping Kick and Peacock active.
  await toggle('indicator');
  await toggle('display');
  await toggle('stream');
  assert.deepEqual(await registrations(), [
    'kick-bridge',
    'kick-page',
    'peacock-bridge',
    'peacock-page',
    'youtube-bridge',
    'youtube-display',
    'youtube-page',
  ]);
  assert.deepEqual(await worker.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets()), [
    'youtube_display',
  ]);
  await page.reload();
  assert.equal(await banner.isVisible(), true);
  assert.equal(await fromPage(), nativeMedia);
  await popup.reload();
  await openOptions('Twitch');
  for (const id of ['stream', 'display']) {
    assert.equal(await popup.locator('#' + id).isChecked(), false);
  }
  assert.equal(await popup.locator('#indicator').isDisabled(), true);

  // Re-enable Twitch, verify master Twitch & Kick platform toggles unregister & restore scripts cleanly.
  await toggle('stream');
  await toggle('display');
  assert.deepEqual(await registrations(), [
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
  ]);
  await toggle('platform-twitch');
  assert.deepEqual(await registrations(), [
    'kick-bridge',
    'kick-page',
    'peacock-bridge',
    'peacock-page',
    'youtube-bridge',
    'youtube-display',
    'youtube-page',
  ]);
  await toggle('platform-twitch');
  assert.deepEqual(await registrations(), [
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
  ]);

  // Kick playback rewrite, IVS worker VOD ad trimming, and toolbar badge updates work on kick.com.
  const kickPage = await context.newPage();
  kickPage.on('pageerror', (error) => errors.push(error.message));
  kickPage.setDefaultTimeout(5000);
  await kickPage.goto('https://kick.com/streamer');
  const kickPlayback = await kickPage.evaluate(async () => {
    const res = await fetch('https://web.kick.com/api/v1/stream/10/playback');
    return res.json();
  });
  assert.equal(
    kickPlayback.playback_url.live,
    'https://test.us-west-2.playback.live-video.net/api/video/v1/streamer.m3u8',
  );
  assert.equal(kickPlayback.video_session.auto_ads_enabled, false);
  assert.equal(kickPlayback.video_player.ima_sdk.initiate_sdk, false);
  assert.equal(kickPlayback.playback_url.imasdk, '');

  // Chat messages rescan Kick's React tree at most once a second; page changes stay prompt.
  const kickScans = await kickPage.evaluate(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const chat = document.createElement('div');
    chat.id = 'chatroom-messages';
    document.body.append(chat);
    let scans = 0;
    const root = { sibling: null, memoizedProps: null, type: null, stateNode: null };
    Object.defineProperty(root, 'child', {
      get() {
        scans += 1;
        return null;
      },
    });
    document['__reactContainer$test'] = { stateNode: { current: root } };
    await wait(400);
    scans = 0;
    for (let i = 0; i < 40; i++) {
      chat.append(document.createElement('p'));
      await wait(25);
    }
    const chatScans = scans;
    scans = 0;
    chat.append(document.createElement('p'));
    document.body.append(document.createElement('p'));
    await wait(300);
    const pageScans = scans;
    delete document['__reactContainer$test'];
    chat.remove();
    return { chatScans, pageScans };
  });
  assert.ok(kickScans.chatScans >= 1 && kickScans.chatScans <= 2, JSON.stringify(kickScans));
  assert.equal(kickScans.pageScans, 1);

  const kickTabId = await worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'https://kick.com/*' });
    return tabs[0]?.id;
  });
  assert.ok(typeof kickTabId === 'number');

  // Clean live /playback rewrite must NOT falsely report "Blocking ads", and must fetch the streamer's real avatar (not the navbar viewer avatar).
  await delay(300);
  const kickIdleStatus = await worker.evaluate(
    (tabId) => chrome.tabs.sendMessage(tabId, { type: 'counters' }, { frameId: 0 }),
    kickTabId,
  );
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
  const kickVodFiltered = await kickPage.evaluate(async () => {
    const player = new Worker('https://player.live-video.net/amazon-ivs-worker.js');
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Kick IVS worker timed out')), 5000);
        player.onmessage = ({ data }) => {
          clearTimeout(timer);
          resolve(data);
        };
        player.onerror = (event) => reject(new Error(event.message));
        player.postMessage('https://stream.kick.com/ivs/v1/10/media/hls/1080p.m3u8');
      });
    } finally {
      player.terminate();
    }
  });
  assert.equal(kickVodFiltered.includes('doubleclick.net'), false);
  assert.equal(kickVodFiltered.includes('clean0.ts'), true);
  const kickNotice = kickPage.locator('[data-ta-ad-overlay="blocking"]');
  await kickNotice.getByText('Blocking ads').waitFor();
  await checkNoticeLook(kickNotice);
  await toggle('kick-indicator');

  await waitForBadge(kickTabId, ANY_COUNT);
  const kickStatus = await popup.evaluate(
    (tabId) => chrome.runtime.sendMessage({ type: 'status', tabId }),
    kickTabId,
  );
  assert.ok(kickStatus.kinds.vod >= 1);
  await kickPage.close();

  await toggle('platform-kick');
  assert.deepEqual(await registrations(), [
    'bridge',
    'display',
    'peacock-bridge',
    'peacock-page',
    'stream',
    'youtube-bridge',
    'youtube-display',
    'youtube-page',
  ]);
  await toggle('platform-kick');
  assert.deepEqual(await registrations(), [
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
  ]);

  // Peacock OVP playout XHR rewrite (arraybuffer), browser-config disable, VAM/DAI 204 failover, CVSDK hook, and badge.
  const peacockPage = await context.newPage();
  peacockPage.on('pageerror', (error) => errors.push(error.message));
  peacockPage.setDefaultTimeout(5000);
  await peacockPage.goto(
    'https://www.peacocktv.com/watch/asset/tv/law-and-order-special-victims-unit/7323295882704556112',
  );
  const peacockChecks = await peacockPage.evaluate(async () => {
    const xhrJson = (url) =>
      new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', url, true);
        xhr.responseType = 'arraybuffer';
        xhr.onload = () =>
          resolve({ status: xhr.status, text: new TextDecoder().decode(xhr.response) });
        xhr.onerror = () => reject(new Error('XHR failed: ' + url));
        xhr.send();
      });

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

    class MockCoreVideoInternal {
      static propositionExtensions;
      static registerPropositionExtensions(ext) {
        this.propositionExtensions = ext;
      }
    }
    class MockCoreVideoSdk extends MockCoreVideoInternal {
      static async initialise(opts) {
        this.registerPropositionExtensions({ adsDisabled: {} });
        return opts;
      }
      static prefetch(item) {
        return item;
      }
    }
    globalThis.CVSDK = { CoreVideoSdk: MockCoreVideoSdk };
    const initOpts = { sdkConfig: { addons: { adInsertion: { enabled: true } } } };
    await MockCoreVideoSdk.initialise(initOpts);
    const prefetchItem = { type: 'VOD' };
    MockCoreVideoSdk.prefetch(prefetchItem);

    return {
      playout: JSON.parse(playoutRes.text),
      browserConfig: JSON.parse(configRes.text),
      vamStatus: vamRes.status,
      daiStatus,
      initAdInsertionEnabled: initOpts.sdkConfig.addons.adInsertion.enabled,
      browserAdsDisabledVod: MockCoreVideoSdk.propositionExtensions.adsDisabled.Browser({
        type: 'VOD',
      }),
      prefetchDisabled: prefetchItem.adInsertion?.disabled === true,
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
  assert.equal(peacockChecks.initAdInsertionEnabled, false);
  assert.equal(peacockChecks.browserAdsDisabledVod, true);
  assert.equal(peacockChecks.prefetchDisabled, true);

  const peacockTabId = await worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'https://www.peacocktv.com/*' });
    return tabs[0]?.id;
  });
  assert.ok(typeof peacockTabId === 'number');
  await waitForBadge(peacockTabId, ANY_COUNT);
  await peacockPage.close();

  await openOptions('Peacock');
  await toggle('platform-peacock');
  assert.deepEqual(await registrations(), [
    'bridge',
    'display',
    'kick-bridge',
    'kick-page',
    'stream',
    'youtube-bridge',
    'youtube-display',
    'youtube-page',
  ]);
  await toggle('platform-peacock');
  assert.deepEqual(await registrations(), [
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
  ]);

  // YouTube player JSON pruning, Shorts ad filtering, ytInitialPlayerResponse trap, cosmetic CSS, and badge.
  const youtubePage = await context.newPage();
  await youtubePage.goto('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  const youtubeChecks = await youtubePage.evaluate(async () => {
    globalThis.ytInitialPlayerResponse = {
      videoDetails: { videoId: 'dQw4w9WgXcQ' },
      adPlacements: [{ id: 'init1' }],
      playerAds: [{ id: 'init2' }],
    };
    const playerJson = await (
      await fetch('https://www.youtube.com/youtubei/v1/player?key=demo')
    ).json();
    const shortsJson = await (
      await fetch('https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence?key=demo')
    ).json();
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
    const iframe = document.createElement('iframe');
    document.body.appendChild(iframe);
    const iframePlayer = iframe.contentWindow.JSON.parse(
      await (
        await iframe.contentWindow.fetch('https://www.youtube.com/youtubei/v1/player?key=demo')
      ).text(),
    );
    const renamedText = JSON.parse(
      await (await fetch('https://www.youtube.com/youtubei/v1/dynamic_test?key=demo')).text(),
    );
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
    const baitXhr = await new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', baitUrl);
      xhr.onload = () => resolve(JSON.parse(xhr.responseText));
      xhr.send();
    });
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
      playerHasAds:
        'adPlacements' in playerJson || 'playerAds' in playerJson || 'adSlots' in playerJson,
      playerHasStreaming: Boolean(playerJson.streamingData),
      dynamicHasAds: 'adPlacements' in dynamicJson,
      dynamicMessages: Object.keys(dynamicJson.auxiliaryUi?.messageRenderers ?? {}),
      shortsEntries: shortsJson.entries.length,
      feedContents: feedJson.contents,
      feedTextContents: feedTextJson.contents,
      watchUrl: watchResponse.url,
      watchFirstByte,
      watchJson: JSON.parse(watchText),
      pageAdText,
      iframeHasAds: 'adPlacements' in iframePlayer,
      iframeHasStreaming: Boolean(iframePlayer.streamingData),
      renamedTextHasAds: 'adPlacements' in renamedText,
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
  assert.equal(youtubeChecks.playerHasAds, false);
  assert.equal(youtubeChecks.playerHasStreaming, true);
  assert.equal(youtubeChecks.dynamicHasAds, false);
  assert.deepEqual(youtubeChecks.dynamicMessages, ['bkaEnforcementMessageViewModel']);
  assert.equal(youtubeChecks.shortsEntries, 1);
  assert.deepEqual(youtubeChecks.feedContents, [{ videoRenderer: { videoId: 'real1' } }]);
  assert.deepEqual(youtubeChecks.feedTextContents, [{ videoRenderer: {} }]);
  assert.equal(youtubeChecks.watchUrl, 'https://www.youtube.com/youtubei/v1/get_watch?key=demo');
  assert.equal(youtubeChecks.watchFirstByte, '['.charCodeAt(0));
  assert.deepEqual(youtubeChecks.watchJson, [
    { playerResponse: { videoDetails: { videoId: 'dQw4w9WgXcQ', title: 'Demo } "Video" 🎬' } } },
    { watchNextResponse: { title: 'Next' } },
  ]);
  assert.equal(youtubeChecks.pageAdText, '');
  assert.equal(youtubeChecks.iframeHasAds, false);
  assert.equal(youtubeChecks.iframeHasStreaming, true);
  assert.equal(youtubeChecks.renamedTextHasAds, false);
  assert.deepEqual(youtubeChecks.alteredBait, []);
  assert.equal(youtubeChecks.iframePageAdText, '');
  assert.equal(youtubeChecks.adSlotDisplay, 'none');
  assert.equal(youtubeChecks.nativeLookingProxy, true);
  assert.equal(youtubeChecks.abnormalityRan, false);
  assert.equal(youtubeChecks.normalThenRan, true);
  assert.equal(youtubeChecks.recoveredUnavailable, false);
  assert.equal(youtubeChecks.recoveredErrorDisplay, 'none');

  // The player shield skips ads at once, restores mute, and stays idle on hover/seek class churn.
  const shieldChecks = await youtubePage.evaluate(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const player = document.getElementById('movie_player');
    const video = player.querySelector('video');
    let position = 5;
    let inspections = 0;
    let debugInfo = 'SSAP, CONTENT';
    Object.defineProperties(video, {
      paused: { configurable: true, get: () => false },
      duration: { configurable: true, get: () => 30 },
      currentTime: {
        configurable: true,
        get: () => position,
        set(next) {
          position = next;
        },
      },
    });
    player.getStatsForNerds = () => ({ debug_info: debugInfo });
    player.getPlayerResponse = () => {
      inspections += 1;
      return { videoDetails: { videoId: 'dQw4w9WgXcQ' } };
    };
    await wait(250);

    inspections = 0;
    for (let i = 0; i < 40; i++) {
      player.classList.toggle('ytp-autohide');
      await wait(10);
    }
    const hoverInspections = inspections;

    let skipClicks = 0;
    const skip = document.createElement('button');
    skip.className = 'ytp-skip-ad-button';
    skip.addEventListener('click', () => (skipClicks += 1));
    player.append(skip);
    await wait(250);
    const clicksBeforeAd = skipClicks;
    player.classList.add('ad-showing');
    await Promise.resolve();
    await wait(0);
    const duringAd = { muted: video.muted, position, skipped: skipClicks > 0 };
    player.classList.remove('ad-showing');
    await wait(0);
    const mutedAfterAd = video.muted;

    // A stitched ad shares the <video> with a 30s song, so only the ad's own end may be seeked to.
    const ssapSeeks = [];
    let progress = { current: 1, duration: 15 };
    player.seekTo = (seconds) => ssapSeeks.push(seconds);
    player.getProgressState = () => progress;
    player.getPlayerResponse = () => ({
      videoDetails: { videoId: 'dQw4w9WgXcQ', lengthSeconds: '30' },
    });
    const checkSsap = async () => {
      await wait(700);
      video.dispatchEvent(new Event('timeupdate'));
      await wait(250);
      return ssapSeeks.splice(0);
    };
    position = 5;
    debugInfo = 'SSAP, AD';
    const adSeeks = await checkSsap();
    progress = { current: 5, duration: 30 };
    await wait(700);
    ssapSeeks.length = 0;
    const songSeeks = await checkSsap();
    const ssapPosition = position;
    debugInfo = 'SSAP, CONTENT';
    await wait(900);
    const mutedAfterSsap = video.muted;
    skip.remove();

    // A blocked video retries without ads, then once more as a plain request.
    const readParams = () =>
      JSON.parse(JSON.stringify({ context: {}, playbackContext: {}, videoId: 'x' })).params ??
      'plain';
    const defaultParams = readParams();
    const reloads = [];
    Object.defineProperty(video, 'paused', { configurable: true, get: () => true });
    player.getPlayerResponse = () => ({
      videoDetails: { videoId: 'blocked1234' },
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
    player.loadVideoById = () => setTimeout(() => reloads.push(readParams()), 400);
    video.dispatchEvent(new Event('timeupdate'));
    await wait(4_200);
    const paramsAfterRecovery = readParams();

    // A server hold is retried sooner when ads were just removed from the page's own response.
    player.getPlayerStateObject = () => ({ isBuffering: true });
    player.getStatsForNerds = () => ({ buffer_health_seconds: '0.00 s', resolution: '0x0' });
    const timeStall = async (videoId) => {
      player.getPlayerResponse = () => ({ videoDetails: { videoId } });
      const started = performance.now();
      const reloaded = new Promise((resolve) => {
        player.loadVideoById = () => resolve(performance.now() - started);
      });
      video.dispatchEvent(new Event('timeupdate'));
      return Promise.race([reloaded, wait(5_000)]);
    };
    globalThis.ytInitialPlayerResponse = {
      videoDetails: { videoId: 'inlineAds12', author: 'Demo' },
      adPlacements: [{ id: 1 }],
    };
    const inlineStallMs = await timeStall('inlineAds12');
    const otherStallMs = await timeStall('otherVideo1');
    delete player.getPlayerStateObject;
    delete player.loadVideoById;
    delete player.getPlayerResponse;

    const addEnforcement = (wrapper) => {
      const element = document.createElement(wrapper);
      element.append(document.createElement('ytd-enforcement-message-view-model'));
      document.body.append(element);
    };
    const hasEnforcement = () =>
      document.querySelector('ytd-enforcement-message-view-model') !== null;
    addEnforcement('tp-yt-paper-dialog');
    await wait(30);
    const dialogLeft = hasEnforcement();
    addEnforcement('section');
    await wait(1_400);
    const nestedLeft = hasEnforcement();
    return {
      hoverInspections,
      clicksBeforeAd,
      duringAd,
      mutedAfterAd,
      ssapPosition,
      adSeeks,
      songSeeks,
      mutedAfterSsap,
      dialogLeft,
      nestedLeft,
      defaultParams,
      reloads,
      paramsAfterRecovery,
      inlineStallMs,
      otherStallMs,
    };
  });
  assert.ok(shieldChecks.hoverInspections <= 6, `${shieldChecks.hoverInspections} inspections`);
  assert.equal(shieldChecks.clicksBeforeAd, 0);
  assert.deepEqual(shieldChecks.duringAd, { muted: true, position: 30, skipped: true });
  assert.equal(shieldChecks.mutedAfterAd, false);
  assert.equal(shieldChecks.ssapPosition, 5);
  assert.ok(shieldChecks.adSeeks.length > 0);
  assert.ok(shieldChecks.adSeeks.every((seconds) => seconds === 15));
  assert.deepEqual(shieldChecks.songSeeks, []);
  assert.equal(shieldChecks.mutedAfterSsap, false);
  assert.equal(shieldChecks.dialogLeft, false);
  assert.equal(shieldChecks.nestedLeft, false);
  assert.equal(shieldChecks.defaultParams, 'eAE');
  assert.deepEqual(shieldChecks.reloads, ['eAE', 'plain']);
  assert.equal(shieldChecks.paramsAfterRecovery, 'eAE');
  assert.ok(shieldChecks.inlineStallMs < 2_500, `inline ${shieldChecks.inlineStallMs}`);
  assert.ok(shieldChecks.otherStallMs >= 3_000, `other ${shieldChecks.otherStallMs}`);

  // A directly opened video with inline ads reloads at once, even right after the page opens.
  const heldPage = await context.newPage();
  await heldPage.goto('https://www.youtube.com/watch?v=heldVideo12');
  await heldPage.waitForFunction(() => globalThis.reloadDelay !== undefined);
  const reloadDelay = await heldPage.evaluate(() => globalThis.reloadDelay);
  assert.ok(reloadDelay < 500, `reload after ${reloadDelay}`);
  await heldPage.close();

  const ytTabId = await worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
    return tabs[0]?.id;
  });
  assert.ok(typeof ytTabId === 'number');
  await waitForBadge(ytTabId, ANY_COUNT);
  const ytCounters = await worker.evaluate(
    (tabId) => chrome.tabs.sendMessage(tabId, { type: 'counters' }, { frameId: 0 }),
    ytTabId,
  );
  assert.equal(ytCounters.displayName, 'DemoCreator');
  assert.equal(ytCounters.avatar, 'https://yt3.ggpht.com/demo-avatar=s88');
  await youtubePage.close();

  const tabState = async (tabId) =>
    (await popup.evaluate((id) => chrome.runtime.sendMessage({ type: 'status', tabId: id }), tabId))
      ?.state;
  const waitForState = async (tabId, expected) => {
    let state;
    for (let i = 0; i < 30; i++) {
      state = await tabState(tabId);
      if (state === expected) break;
      await delay(100);
    }
    assert.equal(state, expected);
  };
  const requestAllowedTabs = () =>
    worker.evaluate(async () =>
      (await chrome.declarativeNetRequest.getSessionRules()).flatMap((rule) => [
        rule.action.type,
        ...rule.condition.tabIds,
      ]),
    );
  // An allowed YouTube creator keeps their ads, including videos first requested without them.
  const creatorId = 'UC' + 'a'.repeat(22);
  const saveYouTubeAllowList = (whitelist) =>
    popup.evaluate(async (list) => {
      const stored = await chrome.storage.local.get(null);
      return chrome.runtime.sendMessage({
        ...stored,
        youtube: { ...stored.youtube, whitelist: list },
      });
    }, whitelist);
  const creatorPage = await context.newPage();
  const openCreatorVideo = async () => {
    await creatorPage.goto('https://www.youtube.com/watch?v=creatorVid1');
    await creatorPage.waitForFunction(() => globalThis.inlineHasAds !== undefined);
    return creatorPage.evaluate(() => globalThis.inlineHasAds);
  };
  assert.equal(await openCreatorVideo(), false);
  assert.equal(await saveYouTubeAllowList([creatorId]), true);
  assert.equal(await openCreatorVideo(), true);
  const creatorTabId = await worker.evaluate(
    async () => (await chrome.tabs.query({ url: 'https://www.youtube.com/*' }))[0]?.id,
  );
  await waitForState(creatorTabId, 'whitelisted');
  assert.deepEqual(await requestAllowedTabs(), ['allow', creatorTabId]);
  const creatorChecks = await creatorPage.evaluate(async (channelId) => {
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
    player.loadVideoById = (videoId) => loads.push([videoId, paramsFor(videoId)]);
    player.classList.add('ad-showing');
    for (let i = 0; i < 4; i++) {
      video.dispatchEvent(new Event('timeupdate'));
      await wait(150);
    }
    return { known, firstRequest, loads, muted: video.muted };
  }, creatorId);
  assert.deepEqual(creatorChecks, {
    known: 'plain',
    firstRequest: 'eAE',
    loads: [['creatorVid2', 'plain']],
    muted: false,
  });
  assert.equal(await saveYouTubeAllowList([]), true);
  assert.equal(await openCreatorVideo(), false);
  await creatorPage.close();

  // A pause lets ads through in every tab of one site, and every way out of it blocks them again.
  const openPopupFor = async (tabId, url) => {
    const opened = await context.newPage();
    opened.on('pageerror', (error) => errors.push(error.message));
    opened.setDefaultTimeout(5000);
    await opened.setViewportSize({ width: 340, height: 600 });
    await opened.addInitScript(
      (tab) => {
        chrome.tabs.query = async () => [tab];
        globalThis.statusRequests = 0;
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        chrome.runtime.sendMessage = (message) => {
          if (message.type === 'status') globalThis.statusRequests += 1;
          return send(message);
        };
      },
      { id: tabId, url },
    );
    await opened.goto(popup.url());
    return opened;
  };
  const pauseSite = (site, until) =>
    popup.evaluate(
      async (pausedUntil) => {
        const stored = await chrome.storage.local.get(null);
        return chrome.runtime.sendMessage({ ...stored, pausedUntil });
      },
      { [site]: until },
    );
  const csaiAnswered = () =>
    page.evaluate(() =>
      fetch('https://edge.ads.twitch.tv/v1/ad').then(
        () => true,
        () => false,
      ),
    );
  await page.reload();
  assert.equal(await fromPage(), clean);
  await waitForBadge(twitchTabId, ANY_COUNT);
  const otherPage = await context.newPage();
  await otherPage.goto('https://www.twitch.tv/demo');

  const pausePopup = await openPopupFor(twitchTabId, 'https://www.twitch.tv/demo');
  // The popup asks once, and again only when the tab reports something new.
  const reloadNotice = pausePopup.getByText('to apply');
  const statusRequests = () => pausePopup.evaluate(() => globalThis.statusRequests);
  const tabLine = pausePopup.locator('.ta-power-line');
  const readTotal = () => pausePopup.locator('.ta-total').textContent();
  await tabLine.getByText('Blocking an ad now').waitFor();
  await delay(1_500);
  const idleRequests = await statusRequests();
  assert.ok(idleRequests <= 3, `${idleRequests} status requests`);
  await delay(4_500);
  assert.equal(await statusRequests(), idleRequests);
  // A new page in the tab answers without the popup being opened again.
  await page.reload();
  await tabLine.getByText('No ads so far on Demo').waitFor();
  const totalBefore = await readTotal();
  await page.evaluate(() => fetch('https://edge.ads.twitch.tv/v1/ad'));
  await tabLine.getByText('1 ad blocked on Demo').waitFor();
  await pausePopup.waitForFunction(
    (before) => document.querySelector('.ta-total').textContent !== before,
    totalBefore,
  );
  // An ad that gets through only shows up in the page itself.
  await page.evaluate(() => {
    const countdown = document.createElement('span');
    countdown.id = 'test-countdown';
    countdown.dataset.aTarget = 'video-ad-countdown';
    countdown.textContent = '0:10';
    document.querySelector('.video-player').append(countdown);
  });
  await tabLine.getByText('Ad playing').waitFor();
  await page.evaluate(() => document.getElementById('test-countdown').remove());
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
  assert.ok(await pausePopup.evaluate(() => document.documentElement.scrollHeight <= 600));

  await banner.waitFor();
  await waitForBadge(twitchTabId, '');
  assert.equal(await tabState(twitchTabId), 'paused');
  assert.ok((await requestAllowedTabs()).includes(twitchTabId));
  assert.equal(await fromPage(), nativeMedia);
  assert.equal(await fromWorker(true), nativeMedia);
  assert.equal(await csaiAnswered(), false);
  const otherBanner = otherPage.getByText('Banner');
  await otherBanner.waitFor();

  await page.reload();
  assert.equal(await banner.isVisible(), true);
  assert.equal(await fromPage(), nativeMedia);

  await pausePopup.getByRole('button', { name: 'Block ads here' }).click();
  await pausePopup.getByRole('heading', { name: 'Blocking is on' }).waitFor();
  await banner.waitFor({ state: 'hidden' });
  await otherBanner.waitFor({ state: 'hidden' });
  assert.equal(await fromPage(), clean);
  assert.equal(await fromWorker(true), clean);
  assert.equal(await csaiAnswered(), true);
  await waitForBadge(twitchTabId, ANY_COUNT);
  assert.deepEqual(await requestAllowedTabs(), []);

  await choosePause('20 minutes');
  await pausePopup.getByText('Resumes in 20 min').waitFor();
  await choosePause('Off');
  await pausePopup.getByRole('heading', { name: 'Blocking is on' }).waitFor();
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
  const flip = async (id) => {
    await pausePopup.locator('#' + id).click();
    await pausePopup.waitForSelector('#' + id + ':enabled');
  };
  await flip('stream');
  assert.equal(await fromPage(), nativeMedia);
  assert.equal(await fromWorker(true), nativeMedia);
  assert.equal(await banner.isVisible(), false);
  await flip('stream');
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
  // The page scripts cannot be added later, so only then a reload is needed.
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
  const readKickSource = () =>
    pausedKick.evaluate(async () => {
      const response = await fetch('https://web.kick.com/api/v1/stream/10/playback');
      return (await response.json()).playback_url.live;
    });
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
  await banner.waitFor({ state: 'hidden' });
  await waitForState(twitchTabId, 'ready');
  assert.equal(await fromPage(), clean);
  assert.deepEqual(await requestAllowedTabs(), []);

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
    return pausedVideo.evaluate(() => 'adPlacements' in globalThis.ytInitialPlayerResponse);
  };
  assert.equal(await openVideoWithAds(), false);
  const pausedVideoTabId = await worker.evaluate(
    async () => (await chrome.tabs.query({ url: 'https://www.youtube.com/*' }))[0]?.id,
  );
  assert.equal(await pauseSite('youtube', Date.now() + 60_000), true);
  await waitForState(pausedVideoTabId, 'paused');
  await pausedVideo.waitForFunction(() => 'taPaused' in document.documentElement.dataset);
  assert.equal(await openVideoWithAds(), true);
  // Pausing in the middle of an ad must not leave the video muted.
  assert.equal(await pauseSite('youtube', 0), true);
  await pausedVideo.waitForFunction(() => !('taPaused' in document.documentElement.dataset));
  await pausedVideo.evaluate(() => {
    document.getElementById('movie_player').classList.add('ad-showing');
  });
  await pausedVideo.waitForFunction(() => document.querySelector('video').muted);
  assert.equal(await pauseSite('youtube', Date.now() + 60_000), true);
  await pausedVideo.waitForFunction(() => {
    document.querySelector('video').dispatchEvent(new Event('timeupdate'));
    return !document.querySelector('video').muted;
  });
  await pausedVideo.close();

  await openOptions('YouTube');
  await toggle('platform-youtube');
  assert.deepEqual(await registrations(), [
    'bridge',
    'display',
    'kick-bridge',
    'kick-page',
    'peacock-bridge',
    'peacock-page',
    'stream',
  ]);
  assert.deepEqual(await worker.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets()), [
    'display',
  ]);
  await toggle('platform-youtube');
  assert.deepEqual(await registrations(), [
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
  ]);
  // Subscribed Twitch channel disables ad blocking automatically and loads GQL profile avatar even without DOM img.
  const subPage = await context.newPage();
  subPage.on('pageerror', (error) => errors.push(error.message));
  subPage.setDefaultTimeout(5000);
  await subPage.goto('https://www.twitch.tv/silent');
  const subResult = await subPage.evaluate(async (trackUrl) => {
    await fetch('https://gql.twitch.tv/gql', {
      method: 'POST',
      headers: { 'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko', Authorization: 'OAuth user' },
      body: JSON.stringify({ operationName: 'ChannelShell', variables: { login: 'silent' } }),
    });
    // Allow microtask/GQL clone JSON observer to update subscribedChannels before token fetch.
    await new Promise((r) => setTimeout(r, 50));
    await fetch('https://gql.twitch.tv/gql', {
      method: 'POST',
      headers: { 'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko', Authorization: 'OAuth user' },
      body: JSON.stringify({
        operationName: 'PlaybackAccessToken',
        variables: { isLive: true, isVod: false, login: 'silent', playerType: 'site' },
      }),
    });
    await fetch('https://usher.ttvnw.net/api/v2/channel/hls/silent.m3u8?token=sub&sig=sub');
    return (await fetch(trackUrl)).text();
  }, cdn + 'native.m3u8');
  assert.equal(capturedSubTokenPlayerType, 'site');
  assert.equal(subResult, nativeMedia);

  const subTabId = await worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'https://www.twitch.tv/silent' });
    return tabs[0]?.id;
  });
  assert.ok(typeof subTabId === 'number');
  // Flood >130 other channel profiles & subs (simulating long sidebar GQL sessions); active channel must stay pinned.
  await subPage.evaluate(() => {
    for (let i = 0; i < 140; i++) {
      globalThis.postMessage(
        {
          twitchAdblockerProfile: {
            channel: 'other_' + i,
            avatar: 'https://static-cdn.jtvnw.net/jtv_user_pictures/other_' + i + '.png',
            displayName: 'Other' + i,
          },
        },
        globalThis.location.origin,
      );
      globalThis.postMessage(
        { twitchAdblockerSubStatus: { channel: 'sub_' + i, subscribed: true } },
        globalThis.location.origin,
      );
    }
  });
  await delay(100);

  const subCounters = await worker.evaluate(
    (tabId) => chrome.tabs.sendMessage(tabId, { type: 'counters' }, { frameId: 0 }),
    subTabId,
  );
  assert.equal(subCounters.subscribed, true);
  assert.equal(subCounters.avatar, silentAvatarUrl);
  assert.equal(subCounters.displayName, 'Silent');
  assert.equal(await readBadge(subTabId), '');

  // Blocking ads on another Twitch tab and switching back to the subscribed tab must NOT show a badge on the subscribed tab.
  await page.bringToFront();
  await page.reload();
  assert.equal(await fromPage(), clean);
  await waitForBadge(twitchTabId, ANY_COUNT);

  await subPage.bringToFront();
  await delay(150);
  const subStatusAfterSwitch = await popup.evaluate(
    (tabId) => chrome.runtime.sendMessage({ type: 'status', tabId }),
    subTabId,
  );
  assert.equal(subStatusAfterSwitch.state, 'subscribed');
  assert.equal(subStatusAfterSwitch.blocked, 0);
  assert.equal(await readBadge(subTabId), '');

  // The popup says so, and has no power button because there is nothing to turn off.
  const subPopup = await context.newPage();
  await subPopup.addInitScript((tabId) => {
    chrome.tabs.query = async () => [{ id: tabId, url: 'https://www.twitch.tv/silent' }];
  }, subTabId);
  await subPopup.goto(popup.url());
  await subPopup.getByRole('heading', { name: 'You’re subscribed' }).waitFor({ timeout: 5000 });
  assert.equal(await subPopup.getByRole('status').textContent(), 'No ads to block on Silent');
  assert.equal(await subPopup.getByRole('button', { name: 'Block ads here' }).count(), 0);
  await subPopup.close();

  // The manage button counts for a channel shown by a name unlike its login, but not while the
  // page still shows the previous channel.
  const subscribedByButton = async (heading) => {
    await subPage.evaluate((name) => {
      history.pushState({}, '', '/nihongo');
      document.body.innerHTML =
        '<div data-a-target="channel-info-content"><h1></h1>' +
        '<button data-a-target="manage-sub-button"></button></div>';
      document.querySelector('h1').textContent = name;
      globalThis.postMessage(
        { twitchAdblockerProfile: { channel: 'nihongo', displayName: '日本語' } },
        globalThis.location.origin,
      );
    }, heading);
    await delay(100);
    const counters = await worker.evaluate(
      (tabId) => chrome.tabs.sendMessage(tabId, { type: 'counters' }, { frameId: 0 }),
      subTabId,
    );
    return counters.subscribed;
  };
  assert.equal(await subscribedByButton('Silent'), false);
  assert.equal(await subscribedByButton('日本語'), true);

  // SPA navigation from an ad-blocking Twitch channel back to a subscribed channel must clear the badge
  // and drop late CSAI events from the previous channel.
  await page.evaluate(() => {
    history.pushState({}, '', '/silent');
    globalThis.dispatchEvent(new Event('popstate'));
    globalThis.postMessage(
      { twitchAdblockerAdBlocked: { kind: 'csai', id: 'demo' } },
      globalThis.location.origin,
    );
  });
  await waitForBadge(twitchTabId, '');
  await subPage.close();

  await page.goto('https://example.org/');
  assert.equal(await banner.isVisible(), true);
  await waitForBadge(twitchTabId, '');

  // Exercise the live test's observer with real video frames and deliberately mismatched labels.
  await page.addInitScript(observeTwitchVideo);
  await page.goto('https://www.twitch.tv/demo');
  await page.evaluate(() => {
    const video = document.querySelector('video[muted]');
    const canvas = document.createElement('canvas');
    const draw = (height) => {
      canvas.width = Math.round((height * 16) / 9);
      canvas.height = height;
      canvas.getContext('2d').fillRect(0, 0, canvas.width, height);
    };
    draw(1080);
    video.srcObject = canvas.captureStream();
    void video.play();
    globalThis.drawFrame = draw;
    globalThis.activity = (state, quality) => {
      globalThis.dispatchEvent(
        new MessageEvent('message', {
          source: globalThis,
          origin: globalThis.location.origin,
          data: { twitchAdblockerActivity: { id: 'demo', state, quality } },
        }),
      );
    };
  });
  const waitForHeight = (height) =>
    page.waitForFunction(
      (expected) => document.querySelector('video[muted]').videoHeight === expected,
      height,
    );
  await waitForHeight(1080);
  await page.evaluate(() => {
    globalThis.activity('blocking', '480p');
    document.querySelector('video[muted]').dispatchEvent(new Event('waiting'));
  });
  for (const height of [720, 480, 1080]) {
    await page.evaluate((next) => globalThis.drawFrame(next), height);
    await waitForHeight(height);
    await page.evaluate(() => globalThis.activity('blocking', 'HD'));
  }
  const phases = await page.evaluate(() => {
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

  assert.deepEqual(errors, []);
  console.log(
    'Chromium passed. Zero-proxy GQL pre-roll rewrite, CSAI fetch+XHR block, toolbar badge counter, popup/overlay UI, page/worker HD backup recovery, settings and origin scope checked.',
  );
} finally {
  await context.close();
}
