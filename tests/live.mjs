import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { WORKER_SENTINEL } from '../src/platforms/Twitch/content/compat.ts';
import { observeTwitchVideo } from './twitchVideo.mjs';

// Opens the real sites to catch changes on their side that recorded fixtures cannot. Sites treat
// headless browsers as bots, so this needs a desktop and does not run in CI. Peacock needs an
// account and is not covered. Channel names stay out of the output.
// Ads do not show up on every visit, so each site also checks the parts of it that blocking
// relies on. One that is gone fails here before the first ad gets through.
const directory = resolve(process.env.EXTENSION_DIR || 'dist/chrome-mv3');
const YOUTUBE_MIX = 'https://www.youtube.com/watch?v=kXYiU_JCYtU&list=RDkXYiU_JCYtU&start_radio=1';
const MIN_HD_HEIGHT = 720;
const ATTEMPTS = 2;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

/** Names every part a site changed at once, because they tend to change together. */
function checkParts(parts) {
  const missing = Object.entries(parts).filter(([, found]) => !found);
  check(missing.length === 0, `the site changed: ${missing.map(([name]) => name).join(', ')}`);
}

/** What the extension itself reads from the page, as the popup asks for it. */
async function askExtension(page, worker) {
  await page.bringToFront();
  return worker.evaluate(async () => {
    const [{ id }] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const ask = (type) => chrome.tabs.sendMessage(id, { type }, { frameId: 0 });
    return { ...(await ask('counters')), hooked: await ask('hooked') };
  });
}

/** Finds the mark that the extension leaves in the Twitch player workers it reaches. */
async function hasHookedWorker(page) {
  const marks = await Promise.all(
    page
      .workers()
      .map((player) =>
        player
          .evaluate((sentinel) => globalThis[Symbol.for(sentinel)] === true, WORKER_SENTINEL)
          .catch(() => false),
      ),
  );
  return marks.includes(true);
}

const readVideo = (page) =>
  page.evaluate(() => {
    const videos = [...document.querySelectorAll('video')];
    const video = videos.sort((a, b) => b.clientWidth - a.clientWidth)[0];
    return {
      time: video?.currentTime ?? 0,
      height: video?.videoHeight ?? 0,
      muted: video?.muted ?? true,
    };
  });

async function waitForPlayback(page, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { time } = await readVideo(page).catch(() => ({ time: 0 }));
    if (time > 0.5) return;
    await delay(250);
  }
  throw new Error('the video never started');
}

async function checkPlaysFor(page, seconds) {
  const before = await readVideo(page);
  await delay(seconds * 1_000);
  const after = await readVideo(page);
  const played = after.time - before.time;
  check(played >= seconds * 0.75, `played ${played.toFixed(1)} of ${seconds} seconds`);
  return after;
}

const readYouTube = (page) =>
  page.evaluate(() => {
    const player = document.getElementById('movie_player');
    const response = player?.getPlayerResponse?.();
    return {
      pageVideo: new URLSearchParams(location.search).get('v'),
      video: response?.videoDetails?.videoId,
      status: response?.playabilityStatus?.status,
      hasAds: Boolean(response?.adPlacements?.length) || player.classList.contains('ad-showing'),
      muted: player?.isMuted?.(),
    };
  });

async function checkYouTubeVideo(page) {
  await waitForPlayback(page);
  const before = await readYouTube(page);
  // YouTube skips a broken playlist video after 5 seconds.
  await checkPlaysFor(page, 9);
  const after = await readYouTube(page);
  check(after.status === 'OK', `YouTube answered ${after.status}`);
  check(!before.hasAds && !after.hasAds, 'an ad got through');
  check(!after.muted, 'the video started muted');
  check(after.pageVideo === before.pageVideo, 'the playlist skipped a video');
  check(after.video === after.pageVideo, 'the player shows another video');
  return after.pageVideo;
}

async function checkTwitchBreak(page, started) {
  // Allow a longer mid-roll watch on demand. If a break starts, follow it through recovery.
  const watchSeconds = Number(process.env.TWITCH_WATCH_SECONDS ?? 30);
  check(Number.isFinite(watchSeconds) && watchSeconds > 0, 'invalid TWITCH_WATCH_SECONDS');
  const deadline = started + Math.max(15, watchSeconds) * 1000;
  const read = () => page.evaluate(() => window.readTwitchVideo());
  let report = await read();
  while (Date.now() < deadline + 300_000) {
    const phase = report.phases.at(-1);
    if (phase.name === 'before' && Date.now() >= deadline) break;
    if (phase.name === 'after' && report.elapsed >= 10_000) break;
    await checkPlaysFor(page, 5);
    report = await read();
  }

  const details = report.phases.map(({ name, heights, waits, dropped, latency }) => {
    const resolution = heights.map((height) => `${height}p`).join(' → ') || 'no frames';
    const lag = latency === null ? 'unavailable' : `${latency.toFixed(1)}s`;
    const label = report.phases.length === 1 ? 'playback' : name;
    return `${label} ${resolution}, ${waits} waits, ${dropped} dropped frames, latency ${lag}`;
  });
  if (report.phases.length === 1) details.push('no Twitch break observed');
  const summary = details.join(' / ');
  const last = report.phases.at(-1);
  check(
    last.name !== 'during' && (last.name !== 'after' || report.elapsed >= 10_000),
    `break observation timed out / ${summary}`,
  );
  check(last.heights.at(-1) >= MIN_HD_HEIGHT, `did not finish in HD / ${summary}`);
  return summary;
}

async function checkLiveChannel(page, channelUrl, twitch = false) {
  check(channelUrl, 'no live channel found');
  if (twitch) await page.addInitScript(observeTwitchVideo);
  await page.goto(channelUrl, { waitUntil: 'domcontentloaded' });
  await waitForPlayback(page);
  const started = Date.now();
  // Players start low and step up to full quality.
  await delay(5_000);
  const { height } = await checkPlaysFor(page, 10);
  if (twitch) return checkTwitchBreak(page, started);
  check(height >= MIN_HD_HEIGHT, `only reached ${height}p`);
  return `${height}p`;
}

const sites = {
  async YouTube(page, worker) {
    const requested = [];
    page.on('request', (request) => requested.push(request.url()));
    await page.goto(YOUTUBE_MIX, { waitUntil: 'domcontentloaded' });
    const first = await checkYouTubeVideo(page);
    requested.length = 0;
    await page.evaluate(() => document.querySelector('.ytp-next-button').click());
    await page.waitForFunction(
      (id) => new URLSearchParams(location.search).get('v') !== id,
      first,
      { timeout: 10_000 },
    );
    await page.waitForFunction(
      () =>
        document.getElementById('movie_player')?.getPlayerResponse?.()?.videoDetails?.videoId ===
        new URLSearchParams(location.search).get('v'),
      undefined,
      { timeout: 10_000 },
    );
    await checkYouTubeVideo(page);
    const { hooked, displayName, avatar, creatorId } = await askExtension(page, worker);
    checkParts({
      'page scripts': hooked,
      'creator name': displayName,
      'creator picture': avatar,
      'creator ID': creatorId,
      'video requests': requested.some((url) => /\/youtubei\/v1\/(?:player|get_watch)\b/.test(url)),
      ...(await page.evaluate(() => {
        const player = document.getElementById('movie_player');
        const stats = player.getStatsForNerds?.();
        const methods = ['getPlayerStateObject', 'getProgressState', 'loadVideoById', 'seekTo'];
        return {
          'player methods': methods.every((name) => typeof player[name] === 'function'),
          'player statistics':
            typeof stats?.debug_info === 'string' &&
            /^\d+\.\d\d s$/.test(stats.buffer_health_seconds) &&
            /\d+x\d+/.test(stats.resolution),
          'video element': player.querySelector('video.html5-main-video') !== null,
          'watch page': document.querySelector('ytd-watch-flexy') !== null,
          'page header': document.getElementById('masthead') !== null,
        };
      })),
    });
    return 'two mix videos, no ads, no skips, sound on, all parts found';
  },
  async Twitch(page, worker) {
    const playerTypes = [];
    page.on('request', (request) => {
      if (!request.url().startsWith('https://gql.twitch.tv/gql')) return;
      const [, type] = /"playerType":"(\w+)"/.exec(request.postData() ?? '') ?? [];
      if (type) playerTypes.push(type);
    });
    await page.goto('https://www.twitch.tv/directory/all', { waitUntil: 'domcontentloaded' });
    const card = page.locator('a[data-a-target="preview-card-image-link"]').first();
    await card.waitFor({ timeout: 20_000 });
    const summary = await checkLiveChannel(page, await card.evaluate((link) => link.href), true);
    const { hooked, displayName, avatar } = await askExtension(page, worker);
    checkParts({
      'page scripts': hooked,
      'channel name': displayName,
      'channel picture': avatar,
      'stream token request': playerTypes.includes('embed'),
      'player worker': await hasHookedWorker(page),
      'player element': await page.evaluate(
        () => document.querySelector('[data-a-target="video-player"], .video-player') !== null,
      ),
    });
    return `${summary}, all parts found`;
  },
  async Kick(page, worker) {
    const requested = [];
    page.on('request', (request) => requested.push(request.url()));
    await page.goto('https://kick.com/browse', { waitUntil: 'domcontentloaded' });
    const channel = await page.waitForFunction(
      () =>
        [...document.querySelectorAll('main a[href^="/"]')].find(
          (link) =>
            /^\/[\w-]+$/.test(link.getAttribute('href')) &&
            !/^\/(?:browse|following|search|clips|categories)$/.test(link.getAttribute('href')) &&
            link.querySelector('img'),
        )?.href,
      undefined,
      { timeout: 20_000 },
    );
    const summary = await checkLiveChannel(page, await channel.jsonValue());
    const { hooked, displayName, avatar } = await askExtension(page, worker);
    checkParts({
      'page scripts': hooked,
      'channel name': displayName,
      'channel picture': avatar,
      'stream request': requested.some((url) => /\/api\/v1\/stream\/[^/]+\/playback/.test(url)),
      // Kick loads its player worker by address, and the extension's version is a Blob.
      'player worker': page.workers().some((player) => player.url().startsWith('blob:')),
      ...(await page.evaluate(() => ({
        'React tree': [document, document.documentElement, document.body].some((node) =>
          Object.keys(node).some((key) => key.startsWith('__reactContainer$')),
        ),
        'player element': document.querySelector('video#video-player') !== null,
        'chat messages': document.getElementById('chatroom-messages') !== null,
      }))),
    });
    return `${summary}, all parts found`;
  },
};

async function runSite(run) {
  const context = await chromium.launchPersistentContext('', {
    headless: false,
    viewport: null,
    ignoreDefaultArgs: ['--enable-automation'],
    executablePath: process.env.CHROMIUM_PATH || chromium.executablePath(),
    args: [
      '--window-position=-3000,0',
      '--window-size=1920,1080',
      '--mute-audio',
      '--autoplay-policy=no-user-gesture-required',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-blink-features=AutomationControlled',
      '--disable-extensions-except=' + directory,
      '--load-extension=' + directory,
    ],
  });
  try {
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    for (let i = 0; i < 50; i++) {
      const count = await worker.evaluate(
        async () => (await chrome.scripting.getRegisteredContentScripts()).length,
      );
      if (count > 0) break;
      await delay(100);
    }
    return await run(await context.newPage(), worker);
  } finally {
    await context.close();
  }
}

const results = await Promise.all(
  Object.entries(sites).map(async ([name, run]) => {
    let failure;
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      try {
        return [name, true, await runSite(run)];
      } catch (error) {
        failure = String(error?.message ?? error)
          .split('\n')[0]
          .replace(/https?:\S+/g, 'the page');
      }
    }
    return [name, false, failure];
  }),
);
for (const [name, ok, detail] of results)
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`);
console.log('SKIP  Peacock: needs an account');
if (results.some(([, ok]) => !ok)) process.exitCode = 1;
