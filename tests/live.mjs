import { AssertionError, ok as check } from 'node:assert/strict';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, errors } from 'playwright-core';
import { GQL_URL } from '../src/api/Twitch/gql.ts';
import { kickChannelFromUrl, normalizeKickChannelSlug } from '../src/platforms/Kick/channel.ts';
import { isKickPlaybackEndpoint } from '../src/platforms/Kick/playback/playbackInterceptor.ts';
import { channelFromUrl } from '../src/platforms/Twitch/channel.ts';
import { WORKER_SENTINEL } from '../src/platforms/Twitch/content/compat.ts';
import { streamFromUrl } from '../src/platforms/Twitch/playback/hls/manifest.ts';
import { isYouTubeHost } from '../src/platforms/YouTube/channel.ts';
import { observeTwitchVideo } from './twitchVideo.mjs';

// Check site dependencies even on visits where no ad plays.
const directory = resolve(process.env.EXTENSION_DIR || 'dist/chrome-mv3');
const YOUTUBE_MIX = 'https://www.youtube.com/watch?v=kXYiU_JCYtU&list=RDkXYiU_JCYtU&start_radio=1';
const MIN_HD_HEIGHT = 720;

function checkParts(parts) {
  const missing = Object.entries(parts).filter(([, found]) => !found);
  check(missing.length === 0, `the site changed: ${missing.map(([name]) => name).join(', ')}`);
}

async function extensionParts(page, worker, owner = 'channel') {
  await page.bringToFront();
  return worker.evaluate(async (owner) => {
    const [{ id }] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const ask = (type) => chrome.tabs.sendMessage(id, { type }, { frameId: 0 });
    const { displayName, avatar, creatorId } = await ask('counters');
    return {
      'page scripts': await ask('hooked'),
      [owner + ' name']: Boolean(displayName),
      [owner + ' picture']: Boolean(avatar),
      ...(owner === 'creator' && { 'creator ID': Boolean(creatorId) }),
    };
  }, owner);
}

async function hasHookedWorker(page, probe, arg) {
  const workers = page.workers().map((player) => player.evaluate(probe, arg).catch(() => false));
  return (await Promise.all(workers)).includes(true);
}

function observeTwitchToken(page, channel) {
  let embedded;
  let master = false;
  page.on('request', (request) => {
    // Backup token requests start after the primary master and can also use embed.
    if (master) return;
    const url = new URL(request.url());
    const stream = streamFromUrl(url);
    if (stream?.id === channel && !stream.pbp) master = true;
    if (
      embedded !== undefined ||
      url.origin + url.pathname !== GQL_URL ||
      request.method() !== 'POST'
    )
      return;
    let body;
    try {
      body = request.postDataJSON();
    } catch {
      return;
    }
    for (const operation of Array.isArray(body) ? body : [body]) {
      const vars = operation?.variables;
      if (
        typeof operation?.operationName === 'string' &&
        operation.operationName.startsWith('PlaybackAccessToken') &&
        vars?.isLive === true &&
        vars.isVod !== true &&
        typeof vars.login === 'string' &&
        vars.login.toLowerCase() === channel &&
        vars.playerType !== 'picture-by-picture'
      ) {
        embedded = vars.playerType === 'embed';
        break;
      }
    }
  });
  return () => embedded === true && master;
}

function observeKickPlayback(page, channel) {
  let matched = false;
  page.on('response', async (response) => {
    if (matched || !response.ok() || !isKickPlaybackEndpoint(new URL(response.url()))) return;
    const body = await response.json().catch(() => null);
    const session = body?.video_session ?? body?.data?.video_session;
    if (
      session?.video_stream_status === 'live' &&
      typeof session.video_series === 'string' &&
      normalizeKickChannelSlug(session.video_series) === channel
    )
      matched = true;
  });
  return () => matched;
}

function isKickPlayerWorker() {
  if (location.protocol !== 'blob:') return false;
  const hook = Function.prototype.toString.call(globalThis.fetch);
  return (
    hook.includes('blockLiveAds') &&
    hook.includes('blockVodAds') &&
    performance.getEntriesByType('resource').some(({ name }) => {
      const url = new URL(name);
      return /(?:^|\.)live-video\.net$/.test(url.hostname) && url.pathname.endsWith('.m3u8');
    })
  );
}

function observePlayback() {
  if (window !== window.top) return;
  let previous;
  let time = 0;
  let at = 0;
  let played = 0;
  window.readLiveVideo = () => {
    const video = window.currentTwitchVideo
      ? window.currentTwitchVideo()
      : document.querySelector('#movie_player video.html5-main-video, video#video-player');
    const now = performance.now();
    const active = video && !video.paused && !video.ended && video.clientWidth && video.videoHeight;
    if (active && video === previous && !video.seeking) {
      // A seek or a replacement player's clock must not count as continuous playback.
      played += Math.min(Math.max(0, video.currentTime - time), (now - at) / 1000);
    }
    previous = active ? video : undefined;
    time = video?.currentTime ?? 0;
    at = now;
    return { played, height: active ? video.videoHeight : 0 };
  };
}

const readVideo = (page) => page.evaluate(() => window.readLiveVideo());

async function waitForPlayback(page) {
  const start = await readVideo(page);
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    await delay(250);
    if ((await readVideo(page)).played - start.played > 0.5) return;
  }
  check(false, 'the video never started');
}

async function checkPlaysFor(page, seconds) {
  const before = await readVideo(page);
  const end = Date.now() + seconds * 1_000;
  let after;
  do {
    await delay(Math.min(500, end - Date.now()));
    after = await readVideo(page);
  } while (Date.now() < end);
  const played = after.played - before.played;
  check(played >= seconds * 0.75, `played ${played.toFixed(1)} of ${seconds} seconds`);
  return after;
}

function observeYouTube() {
  if (window !== window.top) return;
  const adClass = /(?:^|\s)ad-(?:showing|interrupting)(?:\s|$)/;
  let sawAd = false;
  const hasAds = (player, response) =>
    adClass.test(player?.className) || Boolean(response?.adPlacements?.length);
  const checkPlayer = (event) => {
    const player = document.getElementById('movie_player');
    if (player?.contains(event.target)) sawAd ||= hasAds(player, player.getPlayerResponse?.());
  };
  for (const event of ['playing', 'timeupdate'])
    document.addEventListener(event, checkPlayer, true);
  const observer = new window.MutationObserver((records) => {
    for (const { target, oldValue } of records) {
      if (target.id !== 'movie_player') continue;
      // Two class changes can arrive in one batch after a short ad has already ended.
      if (adClass.test(oldValue) || adClass.test(target.className)) {
        sawAd = true;
        observer.disconnect();
        break;
      }
    }
  });
  observer.observe(document, {
    subtree: true,
    attributeFilter: ['class'],
    attributeOldValue: true,
  });
  window.readYouTube = () => {
    const player = document.getElementById('movie_player');
    const response = player?.getPlayerResponse?.();
    return {
      pageVideo: new URLSearchParams(location.search).get('v'),
      video: response?.videoDetails?.videoId,
      playable: response?.playabilityStatus?.status === 'OK',
      hasAds: sawAd || hasAds(player, response),
      soundOn:
        player?.isMuted?.() === false &&
        player.querySelector('video.html5-main-video')?.muted === false,
    };
  };
}

async function checkYouTubeVideo(page, expected) {
  await waitForPlayback(page);
  const read = () => page.evaluate(() => window.readYouTube());
  const before = await read();
  // YouTube skips a broken playlist video after 5 seconds.
  await checkPlaysFor(page, 9);
  const after = await read();
  check(after.playable, 'YouTube did not return playable status');
  for (const sample of [before, after]) {
    check(!sample.hasAds, 'an ad got through');
    check(sample.soundOn, 'the video started muted or mute status was unavailable');
    check(expected && sample.pageVideo === expected, 'the playlist skipped a video');
    check(sample.video === expected, 'the player shows another video');
  }
}

async function checkTwitchBreak(page, started) {
  // Allow a longer mid-roll watch on demand. If a break starts, follow it through recovery.
  const watchSeconds = Number(process.env.TWITCH_WATCH_SECONDS ?? 30);
  check(Number.isFinite(watchSeconds) && watchSeconds > 0, 'invalid TWITCH_WATCH_SECONDS');
  const deadline = started + Math.max(15, watchSeconds) * 1000;
  const read = () => page.evaluate(() => window.readTwitchVideo());
  let report = await read();
  const recovered = () => {
    const { name } = report.phases.at(-1);
    return name === 'before' || (name === 'after' && report.elapsed >= 10_000);
  };
  while (Date.now() < deadline + 300_000) {
    if (Date.now() >= deadline && recovered()) break;
    await checkPlaysFor(page, 5);
    report = await read();
  }

  const details = report.phases.map(({ name, heights, waits, frames, dropped, latency }) => {
    const resolution = heights.map((height) => `${height}p`).join(' → ') || 'no frames';
    const lag = latency === null ? 'unavailable' : `${latency.toFixed(1)}s`;
    const label = report.phases.length === 1 ? 'playback' : name;
    const drops = frames
      ? `${dropped}/${frames} dropped frames (${((100 * dropped) / frames).toFixed(2)}%)`
      : 'no frames counted';
    return `${label} ${resolution}, ${waits} waits, ${drops}, latency ${lag}`;
  });
  if (report.phases.length === 1) details.push('no Twitch break observed');
  const summary = `Chromium ${page.context().browser().version()} / ${details.join(' / ')}`;
  const last = report.phases.at(-1);
  check(recovered(), `break observation timed out / ${summary}`);
  for (const phase of report.phases) {
    if (phase.name !== 'during') continue;
    check(phase.playedHeight !== null, `no advancing video observed during a break / ${summary}`);
    check(phase.playedHeight >= MIN_HD_HEIGHT, `break playback ended below HD / ${summary}`);
  }
  check(last.playedHeight >= MIN_HD_HEIGHT, `did not finish in HD / ${summary}`);
  return summary;
}

async function watchLiveChannel(page, channelUrl) {
  await page.goto(channelUrl, { waitUntil: 'domcontentloaded' });
  await waitForPlayback(page);
  const started = Date.now();
  // Players start low and step up to full quality.
  await delay(5_000);
  const { height } = await checkPlaysFor(page, 10);
  return { started, height };
}

const sites = {
  async YouTube(page, worker) {
    await page.addInitScript(observeYouTube);
    await page.goto(YOUTUBE_MIX, { waitUntil: 'domcontentloaded' });
    const first = new URL(YOUTUBE_MIX).searchParams.get('v');
    await checkYouTubeVideo(page, first);
    let requested = false;
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (
        isYouTubeHost(url.hostname) &&
        /^\/youtubei\/v1\/(?:player|get_watch)$/.test(url.pathname)
      ) {
        requested = true;
      }
    });
    await page.evaluate(() => document.querySelector('.ytp-next-button').click());
    const next = await page.waitForFunction(
      (id) => {
        const current = new URLSearchParams(location.search).get('v');
        return current !== id && current;
      },
      first,
      { timeout: 10_000 },
    );
    const expected = await next.jsonValue();
    await page.waitForFunction(
      (id) =>
        document.getElementById('movie_player')?.getPlayerResponse?.()?.videoDetails?.videoId ===
        id,
      expected,
      { timeout: 10_000 },
    );
    await checkYouTubeVideo(page, expected);
    checkParts({
      ...(await extensionParts(page, worker, 'creator')),
      'video requests': requested,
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
    await page.goto('https://www.twitch.tv/directory/all', { waitUntil: 'domcontentloaded' });
    const card = page.locator('a[data-a-target="preview-card-image-link"]').first();
    await card.waitFor({ timeout: 20_000 });
    const url = await card.evaluate((link) => link.href);
    const channel = channelFromUrl(url);
    check(channel, 'no live channel found');
    await page.goto('about:blank');
    const tokenRequested = observeTwitchToken(page, channel);
    await page.addInitScript(observeTwitchVideo);
    const { started } = await watchLiveChannel(page, url);
    const summary = await checkTwitchBreak(page, started);
    check(channelFromUrl(page.url()) === channel, 'the channel changed during playback');
    checkParts({
      ...(await extensionParts(page, worker)),
      'stream token request': tokenRequested(),
      'player worker': await hasHookedWorker(
        page,
        (sentinel) => globalThis[Symbol.for(sentinel)] === true,
        WORKER_SENTINEL,
      ),
      'player element': await page.evaluate(
        () => document.querySelector('[data-a-target="video-player"], .video-player') !== null,
      ),
    });
    return `${summary}, all parts found`;
  },
  async Kick(page, worker) {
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
    const url = await channel.jsonValue();
    const slug = kickChannelFromUrl(url);
    check(slug, 'no live channel found');
    await page.goto('about:blank');
    const playbackRequested = observeKickPlayback(page, slug);
    const { height } = await watchLiveChannel(page, url);
    check(height >= MIN_HD_HEIGHT, `only reached ${height}p`);
    check(kickChannelFromUrl(page.url()) === slug, 'the channel changed during playback');
    checkParts({
      ...(await extensionParts(page, worker)),
      'stream request': playbackRequested(),
      'player worker': await hasHookedWorker(page, isKickPlayerWorker),
      ...(await page.evaluate(() => ({
        'React tree': [document, document.documentElement, document.body].some((node) =>
          Object.keys(node).some((key) => key.startsWith('__reactContainer$')),
        ),
        'player element': document.querySelector('video#video-player') !== null,
        'chat messages': document.getElementById('chatroom-messages') !== null,
      }))),
    });
    return `${height}p, all parts found`;
  },
};

function launchBrowser() {
  return chromium.launchPersistentContext('', {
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
}

async function runSite([name, run]) {
  const details = [];
  let ok = false;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let context;
    let stage = 'browser launch';
    let retry = false;
    try {
      context = await launchBrowser();
      stage = 'extension startup';
      const worker =
        context.serviceWorkers()[0] ??
        (await context.waitForEvent('serviceworker', { timeout: 15_000 }));
      stage = 'content script registration';
      const ready = await worker.evaluate(async (site) => {
        for (let i = 0; i < 50; i++) {
          const scripts = await chrome.scripting.getRegisteredContentScripts();
          if (
            ['bridge', 'page'].every((part) =>
              scripts.some((script) => script.js?.includes(`content/${site}-${part}.js`)),
            )
          )
            return true;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return false;
      }, name.toLowerCase());
      check(ready, 'content scripts were not registered');
      stage = 'site check';
      const page = await context.newPage();
      await page.addInitScript(observePlayback);
      details.push(await run(page, worker));
      ok = true;
    } catch (error) {
      const timeout = error instanceof errors.TimeoutError;
      retry =
        attempt === 1 && timeout && (stage === 'browser launch' || stage === 'extension startup');
      // Playwright errors can include URLs, page text and request data.
      const reason =
        error instanceof AssertionError
          ? error.message
          : `${stage} ${timeout ? 'timed out' : 'failed'}`;
      details.push(`attempt ${attempt}: ${reason}`);
    } finally {
      try {
        await context?.close();
      } catch {
        details.push('browser cleanup failed');
        ok = retry = false;
      }
    }
    if (!retry) break;
  }
  return [name, ok, details.join(' / ')];
}

const results = await Promise.all(Object.entries(sites).map(runSite));
for (const [name, ok, detail] of results)
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`);
console.log('SKIP  Peacock: needs an account');
if (results.some(([, ok]) => !ok)) process.exitCode = 1;
