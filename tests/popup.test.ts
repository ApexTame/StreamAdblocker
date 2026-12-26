import assert from 'node:assert/strict';
import test from 'node:test';
import { UNTIL_RESUMED } from '../src/shared/pause.ts';
import { PLATFORMS } from '../src/shared/platforms.ts';
import { parseSettings, settingsKey, usesBannerStyles } from '../src/shared/settings.ts';
import { readAdCounts, type TabStatus } from '../src/shared/types.ts';
import {
  allowListKey,
  isChannelAllowed,
  isPlatformBlocking,
  platformOptions,
  setChannelAllowed,
  setPlatformEnabled,
} from '../src/ui/popup/options.ts';
import { nextPauseChange, readPause, setPause } from '../src/ui/popup/pause.ts';
import { isBlockingHere, setBlockingHere } from '../src/ui/popup/power.ts';
import { addedFilters } from '../src/ui/popup/reload.ts';
import { summarizeTab } from '../src/ui/popup/tabSummary.ts';

const settings = parseSettings({ stream: true, display: true, indicator: false, whitelist: [] })!;

test('every popup option flips only its own setting and stays valid', () => {
  for (const { id } of PLATFORMS) {
    for (const option of platformOptions(settings, id)) {
      const next = option.set(!option.checked);
      assert.deepEqual(parseSettings(next), next);
      for (const other of PLATFORMS) {
        const before = platformOptions(settings, other.id);
        platformOptions(next, other.id).forEach((candidate, index) => {
          const expected = before[index]!.checked;
          assert.equal(candidate.checked, candidate.id === option.id ? !expected : expected);
        });
      }
    }
  }
});

test('a platform counts as blocking only while a real filter is on', () => {
  assert.equal(isPlatformBlocking(settings, 'twitch'), true);
  assert.equal(isPlatformBlocking(setPlatformEnabled(settings, 'twitch', false), 'twitch'), false);
  const noticeOnly = { ...settings, stream: false, display: false, indicator: true };
  assert.equal(isPlatformBlocking(noticeOnly, 'twitch'), false);
});

test('allowing a channel stays on its own platform and can be undone', () => {
  const allowed = setChannelAllowed(settings, 'kick', 'streamer', true);
  assert.equal(isChannelAllowed(allowed, 'kick', 'streamer'), true);
  assert.equal(isChannelAllowed(allowed, 'twitch', 'streamer'), false);
  assert.equal(isChannelAllowed(allowed, 'youtube', 'streamer'), false);
  assert.deepEqual(setChannelAllowed(allowed, 'kick', 'streamer', false), settings);
});

test('YouTube allows the creator instead of the video', () => {
  const creator = 'UC' + 'b'.repeat(22);
  assert.equal(allowListKey('youtube', 'dQw4w9WgXcQ', creator), creator);
  assert.equal(allowListKey('youtube', 'dQw4w9WgXcQ', undefined), undefined);
  assert.equal(allowListKey('twitch', 'demo', undefined), 'demo');
  assert.equal(allowListKey('peacock', 'asset', undefined), undefined);

  const allowed = setChannelAllowed(settings, 'youtube', creator, true);
  assert.deepEqual(parseSettings(allowed), allowed);
  assert.equal(isChannelAllowed(allowed, 'youtube', creator), true);
  assert.equal(isChannelAllowed(allowed, 'twitch', creator), false);
  assert.deepEqual(setChannelAllowed(allowed, 'youtube', creator, false), settings);
  const invalid = { ...settings, youtube: { ...settings.youtube, whitelist: ['not a creator'] } };
  assert.equal(parseSettings(invalid), undefined);
});

test('the big button turns blocking off and on for what the tab shows', () => {
  const status = (creatorId?: string): TabStatus => ({
    state: 'ready',
    adPlaying: false,
    blocked: 0,
    kinds: {},
    creatorId,
  });
  const creator = 'UC' + 'c'.repeat(22);
  for (const [tab, off] of [
    [
      { platform: 'kick', channel: 'streamer', status: status() },
      setChannelAllowed(settings, 'kick', 'streamer', true),
    ],
    [
      { platform: 'youtube', channel: 'dQw4w9WgXcQ', status: status(creator) },
      setChannelAllowed(settings, 'youtube', creator, true),
    ],
    [
      { platform: 'twitch', channel: undefined, status: status() },
      setPlatformEnabled(settings, 'twitch', false),
    ],
    [
      { platform: 'peacock', channel: 'asset', status: status() },
      setPlatformEnabled(settings, 'peacock', false),
    ],
  ] as const) {
    assert.equal(isBlockingHere(settings, tab), true);
    assert.deepEqual(setBlockingHere(settings, false, tab), off);
    assert.equal(isBlockingHere(off, tab), false);
    assert.deepEqual(setBlockingHere(off, true, tab), settings);
  }

  // One press is enough, whatever keeps the tab from being protected.
  const tab = { platform: 'twitch', channel: 'demo', status: status() } as const;
  const noFilters = { ...settings, stream: false, display: false, whitelist: ['demo'] };
  const nothing = setPlatformEnabled(noFilters, 'twitch', false);
  assert.deepEqual(setBlockingHere(nothing, true, tab), settings);

  const allOff = setBlockingHere(settings, false);
  assert.equal(isBlockingHere(allOff), false);
  assert.ok(PLATFORMS.every(({ id }) => !allOff.platforms[id]));
  assert.deepEqual(setBlockingHere(allOff, true), settings);
});

test('a pause covers one platform and ends by itself or by hand', () => {
  const until = Date.now() + 5 * 60_000;
  const paused = setPause(settings, 'kick', until);
  assert.deepEqual(parseSettings(paused), paused);
  assert.equal(readPause(paused, 'kick'), until);
  assert.equal(readPause(paused, 'twitch'), 0);
  assert.deepEqual(setPause(paused, 'kick', 0), settings);
  assert.deepEqual(parseSettings(setPause(settings, 'kick', Date.now() - 1)), settings);
  const kept = setPause(settings, 'kick', UNTIL_RESUMED);
  assert.deepEqual(parseSettings(kept), kept);
});

test('a save only concerns the pages of its own platform', () => {
  for (const { id } of PLATFORMS) {
    for (const next of [
      setPlatformEnabled(settings, id, false),
      setPause(settings, id, UNTIL_RESUMED),
      ...platformOptions(settings, id).map((option) => option.set(!option.checked)),
    ]) {
      for (const other of PLATFORMS) {
        const same = settingsKey(next, other.id) === settingsKey(settings, other.id);
        assert.equal(same, other.id !== id);
      }
    }
  }
});

test('banner styles follow their own switch and platform', () => {
  assert.equal(usesBannerStyles(settings, 'twitch'), true);
  assert.equal(usesBannerStyles({ ...settings, display: false }, 'twitch'), false);
  assert.equal(usesBannerStyles(setPlatformEnabled(settings, 'youtube', false), 'youtube'), false);
  assert.equal(usesBannerStyles(settings, 'kick'), undefined);
  assert.equal(usesBannerStyles(settings, 'peacock'), undefined);
});

test('only filters that start to block can need a reload', () => {
  const added = (...args: Parameters<typeof addedFilters>) =>
    addedFilters(...args).map(({ id }) => id);
  const kickOff = setPlatformEnabled(settings, 'kick', false);
  assert.deepEqual(added(settings, settings, 'kick'), []);
  assert.deepEqual(added(settings, kickOff, 'kick'), []);
  assert.deepEqual(added(kickOff, settings, 'twitch'), []);
  assert.deepEqual(added(kickOff, settings, 'kick'), [
    'kick-live',
    'kick-vod',
    'kick-end-stream',
    'kick-banners',
  ]);
  const paused = setPause(settings, 'twitch', UNTIL_RESUMED);
  assert.deepEqual(added(settings, paused, 'twitch'), []);
  assert.deepEqual(added(paused, settings, 'twitch'), ['stream', 'display']);
  const withoutBanners = { ...settings, display: false };
  assert.deepEqual(added(withoutBanners, settings, 'twitch'), ['display']);
  assert.deepEqual(added(settings, { ...settings, indicator: true }, 'twitch'), []);

  const allowed = setChannelAllowed(settings, 'twitch', 'demo', true);
  const tab = { platform: 'twitch', channel: 'demo' } as const;
  assert.deepEqual(added(settings, allowed, 'twitch', tab), []);
  assert.deepEqual(added(allowed, settings, 'twitch', tab), ['stream', 'display']);
  assert.deepEqual(added(allowed, settings, 'twitch', { ...tab, channel: 'other' }), []);
});

test('the time left of a pause is only read again when it changes', () => {
  assert.equal(nextPauseChange(settings), undefined);
  assert.equal(nextPauseChange(setPause(settings, 'kick', UNTIL_RESUMED)), undefined);
  const long = setPause(settings, 'kick', Date.now() + 5 * 60_000 + 20_000);
  const wait = nextPauseChange(long)!;
  assert.ok(wait > 19_000 && wait <= 20_001, String(wait));
  const both = setPause(long, 'twitch', Date.now() + 60_000 + 3_000);
  assert.ok(nextPauseChange(both)! <= 3_001);
});

test('tab status reads as one plain sentence', () => {
  const read = (patch: Partial<TabStatus> = {}, on = true) =>
    summarizeTab(
      {
        platform: 'twitch',
        channel: 'demo',
        status: {
          state: 'ready',
          adPlaying: false,
          blocked: 0,
          kinds: {},
          ...patch,
        },
      },
      on,
    );
  assert.equal(read().text, 'No ads so far on Demo');
  assert.equal(read({ blocked: 1 }).text, '1 ad blocked on Demo');
  assert.equal(read({ blocked: 14 }).text, '14 ads blocked on Demo');
  assert.equal(read({ state: 'blocking' }).text, 'Blocking an ad now');
  assert.equal(read({ adPlaying: true }).tone, 'alert');
  const inMinutes = (minutes: number) => Date.now() + minutes * 60_000;
  const readPaused = (pause: number, on = true) =>
    summarizeTab({ platform: 'twitch', channel: 'demo' }, on, pause).text;
  assert.equal(readPaused(inMinutes(30)), 'Resumes in 30 min');
  assert.equal(readPaused(inMinutes(0.1)), 'Resumes in 1 min');
  assert.equal(readPaused(UNTIL_RESUMED), 'Until you turn it back on');
  assert.equal(readPaused(inMinutes(5), false), 'Ads can show on Demo');
  assert.equal(read({ displayName: 'dEmo' }, false).text, 'Ads can show on DEmo');
  assert.equal(read({ state: 'subscribed' }, false).text, 'No ads to block on Demo');

  assert.equal(summarizeTab(undefined, true).text, 'Works on the sites below');
  assert.equal(summarizeTab(undefined, false).text, 'Ads can show on the sites below');
  const home = { platform: 'peacock', channel: undefined } as const;
  assert.equal(summarizeTab(home, true).text, 'Checking this tab…');
  assert.equal(summarizeTab(home, false).text, 'Ads can show on Peacock');
});

test('counts from a page only keep known kinds and whole numbers', () => {
  const counts = { video: 3, live: 0, vod: -1, endStream: 1.5, banners: '2', other: 4 };
  assert.deepEqual(readAdCounts(counts), { video: 3 });
  for (const value of [undefined, null, 'video', 7]) assert.deepEqual(readAdCounts(value), {});
});
