import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatBadgeCount,
  formatChannelName,
  formatDuration,
  formatResolution,
  formatStatCount,
  formatTime,
} from '../src/shared/format.ts';
import {
  describeBlockedAds,
  nextLiveBlocking,
  readPlaybackResolution,
  resolveLiveBlocking,
} from '../src/shared/live.ts';
import { nextOverlayActivity } from '../src/shared/playerNotification.ts';
import {
  parsePlatformDurations,
  parsePlatformTotals,
  parseSettings,
  sanitizeDuration,
} from '../src/shared/settings.ts';
import {
  isActivity,
  isAdBlockedEvent,
  sanitizeSavedSec,
  type Activity,
} from '../src/shared/types.ts';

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
  assert.equal(formatResolution(1080), '1080p');
  assert.equal(formatResolution(480.4), '480p');
  assert.equal(formatResolution(2160), '2160p');
  for (const invalid of [0, -1080, 9, 10000, Number.NaN, Infinity]) {
    assert.equal(formatResolution(invalid), undefined);
  }
  for (const empty of [-5, 0, 0.4, Number.NaN, Infinity, -Infinity]) {
    assert.equal(formatDuration(empty), '');
  }
  assert.equal(formatDuration(0.5), '1s');
  assert.equal(formatDuration(2), '2s');
  assert.equal(formatDuration(59.4), '59s');
  assert.equal(formatDuration(59.6), '1m');
  assert.equal(formatDuration(60), '1m');
  assert.equal(formatDuration(61), '1m 1s');
  assert.equal(formatDuration(180), '3m');
  assert.equal(formatDuration(3599), '59m 59s');
  assert.equal(formatDuration(3599.6), '1h');
  assert.equal(formatDuration(3600), '1h');
  assert.equal(formatDuration(3659), '1h');
  assert.equal(formatDuration(5400), '1h 30m');
  assert.equal(formatDuration(86_399), '23h 59m');
  assert.equal(formatDuration(86_400), '1d');
  assert.equal(formatDuration(90_000), '1d 1h');
  assert.equal(formatDuration(172_800), '2d');
});

test('a player notification keeps its countdown until expiry or a new break', () => {
  const event = { id: 'demo', state: 'blocking' } as const;
  const first = nextOverlayActivity(undefined, { ...event, remainingSec: 15 }, 0, 6_000);
  const sameBreak = nextOverlayActivity(first, { ...event, remainingSec: 12 }, 5_000, 6_000);
  assert.equal(sameBreak.start, 0);
  assert.equal(sameBreak.live?.endsAt, 15_000);
  assert.equal(sameBreak.expires, 11_000);
  for (const now of [11_000, 30_000]) {
    const next = nextOverlayActivity(sameBreak, event, now, 6_000);
    assert.equal(next.start, now);
    assert.equal(next.live?.endsAt, undefined);
  }
  assert.equal(nextOverlayActivity(first, { ...event, id: 'other' }, 500, 6_000).start, 500);
});

test('a player notification names the ads it blocks and drops what a new break does not know', () => {
  assert.equal(describeBlockedAds(), 'Blocking ads');
  assert.equal(describeBlockedAds({ resolution: '1080p' }), 'Blocking ads');
  for (const [live, text] of [
    [{ source: 'backup', adType: 'preroll' }, 'Blocking pre-roll ads'],
    [{ source: 'backup', adType: 'midroll' }, 'Blocking mid-roll ads'],
    [{ source: 'backup', adType: 'postroll' }, 'Blocking post-roll ads'],
    [{ source: 'embed', adType: 'commercial' }, 'Blocking commercials'],
    [{ source: 'backup' }, 'Blocking stream ads'],
    [{ source: 'live' }, 'Blocking live ads'],
    [{ source: 'vod' }, 'Blocking VOD ads'],
  ] as const) {
    assert.equal(describeBlockedAds(live), text);
  }

  const event = { id: 'demo', state: 'blocking', source: 'backup' } as const;
  const first = nextOverlayActivity(undefined, { ...event, adType: 'midroll' }, 0, 6_000);
  assert.equal(nextOverlayActivity(first, event, 5_000, 6_000).live?.adType, undefined);

  // A break keeps its clock when its type changes.
  const timed = { ...event, remainingSec: 60 };
  const preroll = nextOverlayActivity(undefined, { ...timed, adType: 'preroll' }, 0, 6_000);
  const midroll = nextOverlayActivity(preroll, { ...timed, adType: 'midroll' }, 2_000, 6_000);
  assert.equal(midroll.live?.adType, 'midroll');
  assert.equal(midroll.start, 0);
  assert.equal(midroll.live?.endsAt, 60_000);
});

test('a commercial notice does not rename or retime a break the playlist reports', () => {
  const notice = {
    id: 'demo',
    state: 'blocking',
    source: 'embed',
    adType: 'commercial',
    remainingSec: 180,
  } as const;
  const playlist = {
    id: 'demo',
    state: 'blocking',
    source: 'backup',
    adType: 'midroll',
    remainingSec: 60,
  } as const;
  const next = (current: Parameters<typeof nextOverlayActivity>[0], event: Activity, now: number) =>
    nextOverlayActivity(current, event, now, 12_000);
  const known = next(undefined, playlist, 0);
  assert.deepEqual(next(known, notice, 5_000), known);
  // Repeated notices must not keep a break alive that the playlist no longer reports.
  assert.equal(next(next(known, notice, 5_000), notice, 13_000).live?.adType, 'commercial');

  const noticed = next(undefined, notice, 0);
  assert.equal(noticed.live?.adType, 'commercial');
  assert.equal(next(noticed, notice, 8_000).expires, 20_000);
  assert.equal(next(noticed, playlist, 1_000).live?.adType, 'midroll');
});

test('parseSettings preserves legacy storage and validates multi-platform flags', () => {
  const legacy = { stream: true, display: false, indicator: true, whitelist: ['Demo'] };
  const migrated = parseSettings(legacy)!;
  assert.deepEqual(migrated.whitelist, ['demo']);
  assert.equal(migrated.indicator, true);
  assert.equal(migrated.kick.indicator, false);
  assert.equal(migrated.peacock.indicator, false);
  assert.equal(migrated.youtube.indicator, false);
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
    peacock: { vod: true, live: false, indicator: true },
    youtube: { video: true, banners: false, indicator: true, whitelist: [] },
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

test('parsePlatformDurations and saved-time sanitizers keep millisecond precision and reject bogus values', () => {
  assert.deepEqual(parsePlatformDurations(undefined), {
    twitch: 0,
    kick: 0,
    peacock: 0,
    youtube: 0,
  });
  assert.deepEqual(
    parsePlatformDurations({ twitch: 12.5014, kick: -3, peacock: 'bad', youtube: 45.6789 }),
    { twitch: 12.501, kick: 0, peacock: 0, youtube: 45.679 },
  );
  assert.equal(sanitizeDuration(Infinity), 0);
  assert.equal(sanitizeDuration(1e13), 1e12);
  assert.equal(sanitizeSavedSec(-1), 0);
  assert.equal(sanitizeSavedSec(4.1674), 4.167);
  assert.equal(sanitizeSavedSec(9999), 1800);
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
  for (const adType of ['preroll', 'midroll', 'postroll', 'commercial', 'csai', 'ssai']) {
    assert.equal(isActivity({ ...event, adType, resolution: '1080p' }), true);
  }
  assert.equal(isActivity({ ...event, adType: 'unknown' }), false);
  assert.equal(isActivity({ ...event, resolution: '1080p!' }), false);
  assert.equal(isActivity({ ...event, resolution: 'HD' }), true);
  assert.equal(isActivity({ ...event, savedSec: 0 }), true);
  assert.equal(isActivity({ ...event, savedSec: 30.5 }), true);
  assert.equal(isActivity({ ...event, savedSec: 1800 }), true);
  assert.equal(isActivity({ ...event, savedSec: 2500 }), true);
  for (const invalid of [-1, Number.NaN, Infinity, '30']) {
    assert.equal(isActivity({ ...event, savedSec: invalid }), false);
  }
  assert.equal(isAdBlockedEvent({ kind: 'csai' }), true);
  for (const id of ['', 'invalid/route', 42, 'a'.repeat(101)]) {
    assert.equal(isActivity({ ...event, id }), false);
    assert.equal(isAdBlockedEvent({ kind: 'csai', id }), false);
  }
});

test('live blocking state stabilizes countdowns, validates boundaries, and prefers decoded video height', () => {
  const now = 1_800_000_000_000;
  const first = nextLiveBlocking(
    undefined,
    {
      id: 'demo',
      state: 'blocking',
      source: 'backup',
      adType: 'midroll',
      resolution: '480p',
      remainingSec: 60,
    },
    now,
  );
  assert.deepEqual(first, {
    source: 'backup',
    adType: 'midroll',
    resolution: '480p',
    endsAt: now + 60_000,
  });

  // Small playlist jitter keeps the same deadline while resolution upgrades take effect immediately.
  const upgraded = nextLiveBlocking(
    first,
    {
      id: 'demo',
      state: 'blocking',
      source: 'backup',
      adType: 'midroll',
      resolution: '1080p',
      remainingSec: 53,
    },
    now + 5_000,
  );
  assert.deepEqual(upgraded, {
    source: 'backup',
    adType: 'midroll',
    resolution: '1080p',
    endsAt: now + 60_000,
  });

  // A chained ad break shifts the deadline by more than 8s.
  const chained = nextLiveBlocking(
    upgraded,
    {
      id: 'demo',
      state: 'blocking',
      source: 'backup',
      adType: 'midroll',
      resolution: '1080p',
      remainingSec: 90,
    },
    now + 10_000,
  );
  assert.equal(chained?.endsAt, now + 100_000);
  assert.equal(chained?.adType, 'midroll');

  // Blank fallback and banners never expose playback resolution or inherit an unrelated adType.
  assert.deepEqual(
    nextLiveBlocking(
      chained,
      { id: 'demo', state: 'blocking', source: 'blank', adType: 'midroll', remainingSec: 12 },
      now + 88_000,
    ),
    { source: 'blank', adType: 'midroll', endsAt: now + 100_000 },
  );
  assert.deepEqual(
    nextLiveBlocking(
      { source: 'video', adType: 'preroll', resolution: '1080p' },
      { id: 'demo', state: 'blocking', source: 'banners' },
      now,
    ),
    { source: 'banners' },
  );
  assert.equal(nextLiveBlocking(chained, { id: 'demo', state: 'idle' }, now), undefined);

  // Actual <video> selection prefers actively playing largest player and handles portrait Shorts.
  const root = (videos: Partial<HTMLVideoElement>[]) =>
    ({ querySelectorAll: () => videos }) as unknown as ParentNode;
  assert.equal(
    readPlaybackResolution(
      root([
        {
          paused: true,
          ended: false,
          clientWidth: 1280,
          clientHeight: 720,
          videoWidth: 1920,
          videoHeight: 1080,
        },
        {
          paused: false,
          ended: false,
          clientWidth: 400,
          clientHeight: 225,
          videoWidth: 852,
          videoHeight: 480,
        },
        {
          paused: false,
          ended: false,
          clientWidth: 800,
          clientHeight: 450,
          videoWidth: 1280,
          videoHeight: 720,
        },
      ]),
    ),
    '720p',
  );
  assert.equal(
    readPlaybackResolution(
      root([
        {
          paused: false,
          ended: false,
          clientWidth: 360,
          clientHeight: 640,
          videoWidth: 1080,
          videoHeight: 1920,
        },
      ]),
    ),
    '1080p',
  );
  assert.deepEqual(
    resolveLiveBlocking(
      { source: 'backup', adType: 'midroll', resolution: '480p' },
      root([
        {
          paused: false,
          ended: false,
          clientWidth: 800,
          clientHeight: 450,
          videoWidth: 1920,
          videoHeight: 1080,
        },
      ]),
    ),
    { source: 'backup', adType: 'midroll', resolution: '1080p' },
  );
  assert.deepEqual(
    resolveLiveBlocking(
      { source: 'blank', adType: 'midroll' },
      root([
        {
          paused: false,
          ended: false,
          clientWidth: 800,
          clientHeight: 450,
          videoWidth: 1920,
          videoHeight: 1080,
        },
      ]),
    ),
    { source: 'blank', adType: 'midroll' },
  );
});
