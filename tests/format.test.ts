import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatBadgeCount,
  formatChannelName,
  formatStatCount,
  formatTime,
} from '../src/shared/format.ts';
import { nextOverlayTiming } from '../src/shared/overlay.ts';
import { parsePlatformTotals, parseSettings } from '../src/shared/settings.ts';
import { isActivity, isAdBlockedEvent } from '../src/shared/types.ts';

test('formatBadgeCount formats toolbar counts compactly', () => {
  assert.equal(formatBadgeCount(0), '');
  assert.equal(formatBadgeCount(-5), '');
  assert.equal(formatBadgeCount(999), '999');
  assert.equal(formatBadgeCount(1000), '1k');
  assert.equal(formatBadgeCount(1250), '1.2k');
  assert.equal(formatBadgeCount(9999), '9.9k');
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

test('a notice keeps its countdown until expiry or a new break', () => {
  const event = { id: 'demo', state: 'blocking' } as const;
  const first = nextOverlayTiming(undefined, { ...event, remainingSec: 15 }, 0, 6_000);
  const sameBreak = nextOverlayTiming(first, { ...event, remainingSec: 12 }, 5_000, 6_000);
  assert.equal(sameBreak.start, 0);
  assert.equal(sameBreak.end, 15_000);
  assert.equal(sameBreak.expires, 11_000);
  for (const now of [11_000, 30_000]) {
    const next = nextOverlayTiming(sameBreak, event, now, 6_000);
    assert.equal(next.start, now);
    assert.equal(next.end, undefined);
  }
  assert.equal(nextOverlayTiming(first, { ...event, id: 'other' }, 500, 6_000).start, 500);
});

test('parseSettings preserves legacy storage and validates multi-platform flags', () => {
  const legacy = { stream: true, display: false, indicator: true, whitelist: ['Demo'] };
  const migrated = parseSettings(legacy)!;
  assert.deepEqual(migrated.whitelist, ['demo']);
  assert.equal(migrated.indicator, true);
  assert.equal(migrated.kick.indicator, false);
  assert.equal(migrated.display, false);
  assert.deepEqual(migrated.platforms, { twitch: true, kick: true, peacock: true, youtube: true });
  assert.deepEqual(migrated.pausedUntil, { twitch: 0, kick: 0, peacock: 0, youtube: 0 });

  const saved = {
    ...migrated,
    platforms: { ...migrated.platforms, twitch: false, youtube: false },
    kick: {
      ...migrated.kick,
      vod: false,
      banners: false,
      indicator: true,
      whitelist: ['Kick_Demo'],
    },
    peacock: { vod: true, live: false },
    youtube: { video: true, banners: false, whitelist: [] },
  };
  assert.deepEqual(parseSettings(structuredClone(saved)), {
    ...saved,
    kick: { ...saved.kick, whitelist: ['kick_demo'] },
  });
  assert.equal(parseSettings({ ...saved, youtube: { whitelist: ['not a creator'] } }), undefined);
  assert.equal(
    parseSettings({ ...saved, platforms: { ...saved.platforms, twitch: 'yes' } }),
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
  const totals = { twitch: 71, kick: 4, peacock: 2, youtube: 9 };
  assert.deepEqual(parsePlatformTotals({ ...totals }, 999), totals);
  assert.deepEqual(parsePlatformTotals({ twitch: -3, kick: 2.9, peacock: 'bad', youtube: 5 }, 5), {
    twitch: 0,
    kick: 2,
    peacock: 0,
    youtube: 5,
  });
  assert.deepEqual(
    parsePlatformTotals({ twitch: -0, kick: Infinity, peacock: NaN, youtube: -Infinity }),
    {
      twitch: 0,
      kick: 0,
      peacock: 0,
      youtube: 0,
    },
  );
});

test('activity reports reject unknown sources and invalid IDs', () => {
  const event = { id: 'demo', state: 'blocking' };
  for (const source of [
    'backup',
    'archive',
    'blank',
    'csai',
    'embed',
    'video',
    'live',
    'vod',
    'endStream',
    'banners',
  ]) {
    assert.equal(isActivity({ ...event, source }), true);
  }
  assert.equal(isActivity({ ...event, source: 'other' }), false);
  assert.equal(isAdBlockedEvent({ kind: 'csai' }), true);
  for (const id of ['', 'invalid/route', 42, 'a'.repeat(101)]) {
    assert.equal(isActivity({ ...event, id }), false);
    assert.equal(isAdBlockedEvent({ kind: 'csai', id }), false);
  }
});
