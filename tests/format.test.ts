import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatBadgeCount,
  formatChannelName,
  formatStatCount,
  formatTime,
} from '../src/shared/format.ts';
import { parsePlatformTotals, parseSettings } from '../src/shared/settings.ts';

test('formatBadgeCount formats toolbar counts compactly', () => {
  assert.equal(formatBadgeCount(0), '');
  assert.equal(formatBadgeCount(-5), '');
  assert.equal(formatBadgeCount(1), '1');
  assert.equal(formatBadgeCount(42), '42');
  assert.equal(formatBadgeCount(999), '999');
  assert.equal(formatBadgeCount(1000), '1k');
  assert.equal(formatBadgeCount(1250), '1.2k');
  assert.equal(formatBadgeCount(12_400), '12k');
  assert.equal(formatBadgeCount(150_000), '99k+');
});

test('formatStatCount, formatTime, and formatChannelName stay clean across edge values', () => {
  assert.equal(formatStatCount(0), '0');
  assert.equal(formatStatCount(1234), '1,234');
  assert.equal(formatStatCount(12_500), '12.5k');
  assert.equal(formatStatCount(2_000_000), '2M');
  assert.equal(formatTime(0), '0:00');
  assert.equal(formatTime(65), '1:05');
  assert.equal(formatTime(-3), '0:00');
  assert.equal(formatChannelName('acie'), 'Acie');
  assert.equal(formatChannelName('KaiCenat'), 'KaiCenat');
  assert.equal(formatChannelName('  '), '');
});

test('parseSettings preserves legacy storage and validates multi-platform flags', () => {
  assert.deepEqual(
    parseSettings({ stream: true, display: false, indicator: true, whitelist: ['Demo'] }),
    {
      platforms: { twitch: true, kick: true, peacock: true, youtube: true },
      stream: true,
      display: false,
      indicator: true,
      whitelist: ['demo'],
      kick: {
        live: true,
        vod: true,
        endStream: true,
        banners: true,
        indicator: false,
        whitelist: [],
      },
      peacock: {
        vod: true,
        live: true,
      },
      youtube: {
        video: true,
        banners: true,
        whitelist: [],
      },
      pausedUntil: { twitch: 0, kick: 0, peacock: 0, youtube: 0 },
    },
  );
  assert.deepEqual(
    parseSettings({
      platforms: { twitch: false, kick: true, peacock: true, youtube: false },
      stream: true,
      display: true,
      indicator: false,
      whitelist: [],
      kick: {
        live: true,
        vod: false,
        endStream: true,
        banners: false,
        indicator: true,
        whitelist: ['Kick_Demo'],
      },
      peacock: {
        vod: true,
        live: false,
        indicator: true,
      },
      youtube: {
        video: true,
        banners: false,
        indicator: true,
      },
    }),
    {
      platforms: { twitch: false, kick: true, peacock: true, youtube: false },
      stream: true,
      display: true,
      indicator: false,
      whitelist: [],
      kick: {
        live: true,
        vod: false,
        endStream: true,
        banners: false,
        indicator: true,
        whitelist: ['kick_demo'],
      },
      peacock: {
        vod: true,
        live: false,
      },
      youtube: {
        video: true,
        banners: false,
        whitelist: [],
      },
      pausedUntil: { twitch: 0, kick: 0, peacock: 0, youtube: 0 },
    },
  );
  assert.equal(
    parseSettings({
      platforms: { twitch: 'yes', kick: false, peacock: false, youtube: false },
      stream: true,
      display: true,
      indicator: false,
      whitelist: [],
    }),
    undefined,
  );
});

test('parsePlatformTotals keeps Twitch, Kick, Peacock, and YouTube counts separate and migrates legacy total', () => {
  assert.deepEqual(parsePlatformTotals(undefined, 71), {
    twitch: 71,
    kick: 0,
    peacock: 0,
    youtube: 0,
  });
  assert.deepEqual(parsePlatformTotals({ twitch: 71, kick: 4, peacock: 2, youtube: 9 }, 999), {
    twitch: 71,
    kick: 4,
    peacock: 2,
    youtube: 9,
  });
  assert.deepEqual(parsePlatformTotals({ twitch: -3, kick: 2.9, peacock: 'bad', youtube: 5 }, 5), {
    twitch: 0,
    kick: 2,
    peacock: 0,
    youtube: 5,
  });
});
