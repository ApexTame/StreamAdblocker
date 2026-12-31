import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePausedUntil, UNTIL_RESUMED } from '../src/shared/pause.ts';
import { PLATFORMS } from '../src/shared/platforms.ts';
import { parseSettings, settingsKey, usesBannerStyles } from '../src/shared/settings.ts';
import { readAdCounts, type TabStatus } from '../src/shared/types.ts';
import { parseChangelog } from '../src/ui/popup/changelog.ts';
import { platformOptions, setChannelAllowed, setPlatformEnabled } from '../src/ui/popup/options.ts';
import { nextPauseChange, readPause, setPause } from '../src/ui/popup/pause.ts';
import {
  canTogglePower,
  isBlockingHere,
  powerChange,
  sameTarget,
  setBlockingHere,
  targetForTab,
} from '../src/ui/popup/power.ts';
import { addedFilters, findReloadTarget } from '../src/ui/popup/reload.ts';
import { summarizeTab } from '../src/ui/popup/tabSummary.ts';

const settings = parseSettings({ stream: true, display: true, indicator: false, whitelist: [] })!;
const status: TabStatus = { state: 'ready', adPlaying: false, blocked: 0, kinds: {} };
const NOW = 1_800_000_000_000;

test('every popup option flips only its own setting and stays valid', () => {
  const fields = {
    twitch: { stream: 'stream', display: 'display', indicator: 'indicator' },
    kick: {
      'kick-live': 'live',
      'kick-vod': 'vod',
      'kick-end-stream': 'endStream',
      'kick-banners': 'banners',
      'kick-indicator': 'indicator',
    },
    peacock: { 'peacock-vod': 'vod', 'peacock-live': 'live', 'peacock-indicator': 'indicator' },
    youtube: {
      'youtube-video': 'video',
      'youtube-banners': 'banners',
      'youtube-indicator': 'indicator',
    },
  };
  for (const { id } of PLATFORMS) {
    const options = platformOptions(settings, id);
    assert.deepEqual(
      options.map((option) => option.id),
      Object.keys(fields[id]),
    );
    const original: Record<string, unknown> = id === 'twitch' ? settings : settings[id];
    for (const [index, field] of Object.values(fields[id]).entries()) {
      const option = options[index]!;
      const checked = original[field];
      assert.equal(option.checked, checked);
      const patch = { ...original, [field]: !checked };
      const expected = id === 'twitch' ? patch : { ...settings, [id]: patch };
      const next = option.set(!checked);
      assert.deepEqual(next, expected, option.id);
      assert.deepEqual(parseSettings(next), expected);
      assert.equal(platformOptions(next, id)[index]?.checked, !checked, option.id);
    }
  }
});

test('unresolved, failed and navigating targets cannot change the scope of power', () => {
  const video = { platform: 'youtube', channel: 'video123' } as const;
  const url = 'https://www.youtube.com/watch?v=video123';
  assert.equal(targetForTab(), null);
  assert.equal(targetForTab({ url }), null);
  assert.equal(targetForTab({ id: 1 }), null);
  assert.equal(targetForTab({ id: 1, url, pendingUrl: 'https://kick.com/' }), undefined);
  assert.equal(targetForTab({ id: 1, url, status: 'loading' }), undefined);
  assert.deepEqual(targetForTab({ id: 1, url }), { ...video, id: 1, url });
  for (const target of [
    undefined,
    null,
    targetForTab({ id: 1, url }),
    { ...video, status: null },
    { ...video, status },
    { ...video, status: { ...status, creatorId: 'invalid' } },
    { platform: 'twitch', channel: 'demo', status: null },
    { platform: 'twitch', channel: 'demo', status: { ...status, state: 'subscribed' } },
  ] as const) {
    assert.equal(canTogglePower(target), false);
    assert.equal(powerChange(settings, target, 'off'), undefined);
    assert.equal(setBlockingHere(settings, false, target), settings);
    assert.equal(setBlockingHere(settings, true, target), settings);
  }
  assert.equal(summarizeTab({ ...video, status }, true).text, 'YouTube creator unavailable');
  assert.equal(summarizeTab(null, false).text, 'Could not check this tab');
  assert.equal(summarizeTab(undefined, false).text, 'Checking this tab…');
  assert.equal(targetForTab({ id: 2, url: 'https://example.com/' }), 'all');
});

test('Twitch directories and collections target the platform, not a channel', () => {
  for (const path of ['drops/campaigns', 'drops/inventory', 'team/group', 'collections/123']) {
    const target = targetForTab({ id: 1, url: 'https://www.twitch.tv/' + path });
    assert.ok(target && target !== 'all');
    assert.equal(target.channel, undefined);
    assert.deepEqual(powerChange(settings, { ...target, status }, 'off'), {
      type: 'blocking',
      platform: 'twitch',
      on: false,
    });
  }
});

test('a power or reload action cannot follow a new tab or a new route', () => {
  const page = { id: 1, url: 'https://kick.com/demo' };
  const target = targetForTab(page);
  assert.equal(sameTarget(target, targetForTab(page)), true);
  assert.equal(sameTarget(target, targetForTab({ ...page, id: 2 })), false);
  assert.equal(sameTarget(target, targetForTab({ ...page, url: 'https://kick.com/other' })), false);
  assert.equal(sameTarget(target, 'all'), false);
  assert.equal(sameTarget('all', null), false);
  assert.equal(sameTarget(undefined, undefined), false);
});

test('the big button turns blocking off and on for what the tab shows', () => {
  const creator = 'UC' + 'c'.repeat(22);
  for (const [tab, off, key] of [
    [
      { platform: 'kick', channel: 'streamer', status },
      { ...settings, kick: { ...settings.kick, whitelist: ['streamer'] } },
      'streamer',
    ],
    [
      { platform: 'youtube', channel: 'dQw4w9WgXcQ', status: { ...status, creatorId: creator } },
      { ...settings, youtube: { ...settings.youtube, whitelist: [creator] } },
      creator,
    ],
    [
      { platform: 'youtube', channel: undefined, status: { ...status, creatorId: creator } },
      setPlatformEnabled(settings, 'youtube', false),
    ],
    [
      { platform: 'twitch', channel: undefined, status },
      setPlatformEnabled(settings, 'twitch', false),
    ],
    [
      { platform: 'peacock', channel: 'asset', status },
      setPlatformEnabled(settings, 'peacock', false),
    ],
  ] as const) {
    assert.equal(isBlockingHere(settings, tab), true);
    const disabled = setBlockingHere(settings, false, tab);
    assert.deepEqual(disabled, off);
    const change = { type: 'channel', platform: tab.platform, key };
    const site = { type: 'blocking', platform: tab.platform };
    assert.deepEqual(
      powerChange(settings, tab, 'off'),
      key ? { ...change, allowed: true } : { ...site, on: false },
    );
    assert.deepEqual(
      powerChange(disabled, tab, 'on'),
      key ? { ...change, allowed: false } : { ...site, on: true },
    );
    assert.deepEqual(powerChange(setPause(settings, tab.platform, UNTIL_RESUMED), tab, 'resume'), {
      type: 'pause',
      platform: tab.platform,
      until: 0,
    });
    assert.deepEqual(parseSettings(disabled), off);
    assert.equal(isBlockingHere(disabled, tab), false);
    assert.deepEqual(setBlockingHere(disabled, true, tab), settings);
  }

  // One press is enough, whatever keeps the tab from being protected.
  const tab = { platform: 'twitch', channel: 'demo', status } as const;
  const allowed = setBlockingHere(settings, false, tab);
  assert.deepEqual(allowed, { ...settings, whitelist: ['demo'] });
  assert.deepEqual(powerChange(allowed, tab, 'on'), {
    type: 'channel',
    platform: 'twitch',
    key: 'demo',
    allowed: false,
  });
  assert.equal(powerChange(setPause(allowed, 'twitch', UNTIL_RESUMED), tab, 'on'), undefined);
  assert.equal(isBlockingHere(allowed, { ...tab, platform: 'kick' }), true);
  const noFilters = { ...settings, stream: false, display: false, whitelist: ['demo'] };
  const nothing = setPlatformEnabled(noFilters, 'twitch', false);
  assert.equal(powerChange(noFilters, tab, 'on'), undefined);
  assert.equal(powerChange(nothing, tab, 'on'), undefined);
  assert.deepEqual(setBlockingHere(nothing, true, tab), settings);
});

test('global power reflects effective filters and can resume all sites', () => {
  const power = { type: 'blocking', platform: 'all' };
  assert.deepEqual(powerChange(settings, 'all', 'off'), { ...power, on: false });
  const allOff = setBlockingHere(settings, false, 'all');
  assert.equal(isBlockingHere(allOff, 'all'), false);
  assert.ok(PLATFORMS.every(({ id }) => !allOff.platforms[id]));
  assert.deepEqual(setBlockingHere(allOff, true, 'all'), settings);
  const paused = PLATFORMS.reduce((next, { id }) => setPause(next, id, UNTIL_RESUMED), settings);
  assert.equal(isBlockingHere(paused, 'all'), false);
  assert.deepEqual(powerChange(paused, 'all', 'on'), { ...power, on: true });
  assert.deepEqual(setBlockingHere(paused, true, 'all'), settings);
  const noFilters = {
    ...settings,
    stream: false,
    display: false,
    indicator: true,
    kick: { ...settings.kick, live: false, vod: false, banners: false, endStream: false },
    peacock: { ...settings.peacock, live: false, vod: false },
    youtube: { ...settings.youtube, video: false, banners: false },
  };
  assert.equal(isBlockingHere(noFilters, 'all'), false);
  assert.deepEqual(powerChange(noFilters, 'all', 'on'), { ...power, on: true });
  assert.equal(isBlockingHere({ ...noFilters, display: true }, 'all'), true);
  assert.deepEqual(setBlockingHere(noFilters, true, 'all'), { ...settings, indicator: true });
  const noDisplay = { ...settings, display: false };
  assert.deepEqual(
    setBlockingHere(setBlockingHere(noDisplay, false, 'all'), true, 'all'),
    noDisplay,
  );
});

test('pauses are platform-specific and last up to an hour or until resumed', (t) => {
  t.mock.method(Date, 'now', () => NOW);
  const maximum = NOW + 60 * 60_000;
  assert.equal(parsePausedUntil(NOW + 1), NOW + 1);
  assert.equal(parsePausedUntil(maximum), maximum);
  for (const value of [NOW, NOW + 0.5, maximum + 1, Infinity, NaN, String(maximum), null]) {
    assert.equal(parsePausedUntil(value), 0);
  }
  const until = NOW + 5 * 60_000;
  const paused = setPause(settings, 'kick', until);
  assert.deepEqual(parseSettings(paused), paused);
  assert.equal(readPause(paused, 'kick'), until);
  assert.equal(readPause(paused, 'twitch'), 0);
  assert.deepEqual(setPause(paused, 'kick', 0), settings);
  assert.deepEqual(parseSettings(setPause(settings, 'kick', NOW - 1)), settings);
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
        const same =
          settingsKey(next, other.id, 'controls') === settingsKey(settings, other.id, 'controls');
        assert.equal(same, other.id !== id);
      }
    }
  }
});

test('banner styles follow their own switch and platform', () => {
  assert.equal(usesBannerStyles(settings, 'twitch'), true);
  assert.equal(usesBannerStyles({ ...settings, display: false }, 'twitch'), false);
  assert.equal(usesBannerStyles({ ...settings, stream: false }, 'twitch'), true);
  assert.equal(usesBannerStyles(setPlatformEnabled(settings, 'twitch', false), 'twitch'), false);
  assert.equal(usesBannerStyles(settings, 'youtube'), true);
  assert.equal(
    usesBannerStyles({ ...settings, youtube: { ...settings.youtube, banners: false } }, 'youtube'),
    false,
  );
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
  assert.deepEqual(added(settings, allowed, 'twitch', 'demo'), []);
  assert.deepEqual(added(allowed, settings, 'twitch', 'demo'), ['stream', 'display']);
  assert.deepEqual(added(allowed, settings, 'twitch', 'other'), []);
});

test('reload advice distinguishes the affected tab from another tab on the same site', async () => {
  const active = { id: 1, url: 'https://www.twitch.tv/demo', discarded: false };
  const other = { ...active, id: 2, url: 'https://www.twitch.tv/other' };
  const query = async () => [
    active,
    other,
    { ...other, id: 3, discarded: true },
    { id: 4, url: 'https://example.com/', discarded: false },
  ];
  const before = { ...settings, stream: false };
  const missing = async () => true;
  const checked: number[] = [];
  const notice = await findReloadTarget(before, settings, active, query, async (id, needsHooks) => {
    assert.equal(needsHooks, true);
    checked.push(id);
    return id === other.id;
  });
  assert.deepEqual(checked, [1, 2]);
  assert.deepEqual(notice, { platform: 'twitch', pages: new Map([[2, other.url]]) });
  const current = await findReloadTarget(before, settings, active, query, missing);
  assert.deepEqual(current, {
    platform: 'twitch',
    pages: new Map([
      [1, active.url],
      [2, other.url],
    ]),
  });
  const allowed = { ...settings, whitelist: ['demo'] };
  assert.deepEqual(await findReloadTarget(before, allowed, active, query, missing), notice);
  assert.equal(
    await findReloadTarget(allowed, settings, active, query, async (id) => id === other.id),
    undefined,
  );
  const stylesOff = { ...settings, display: false };
  const styles = await findReloadTarget(
    stylesOff,
    settings,
    active,
    query,
    async (_, hooks) => hooks,
  );
  assert.equal(styles, undefined);
});

test('reload checks share exception lookups but probe each affected tab with its own filters', async () => {
  let reads = 0;
  const tracked = (keys: string[]) =>
    new Proxy(keys, {
      get(target, key, receiver) {
        if (key === '0') reads++;
        return Reflect.get(target, key, receiver);
      },
    });
  const before = { ...settings, display: false, whitelist: tracked(['kept', 'removed']) };
  const after = { ...settings, whitelist: tracked(['kept', 'added']) };
  const paths = ['kept', 'removed', 'added', 'popout/removed/chat', 'directory'];
  const tabs = Array.from({ length: 64 }, (_, id) => ({
    id,
    url: 'https://www.twitch.tv/' + (paths[id] ?? 'other' + id),
    discarded: false,
  }));
  const probes: number[] = [];
  const query = async () => tabs;
  const result = await findReloadTarget(before, after, tabs[1]!, query, async (id, hooks) => {
    probes.push(id);
    return hooks;
  });
  assert.ok(reads <= 4, 'exception scans must not grow with the number of open tabs');
  assert.deepEqual(probes, [1, ...tabs.slice(3).map(({ id }) => id)]);
  assert.deepEqual([...result!.pages.keys()], [1, 3]);
});

test('only removing an exception can require a tab query when the filters stay the same', async () => {
  const before = { ...settings, whitelist: ['first', 'second'] };
  for (const whitelist of [
    ['first', 'second', 'third'],
    ['second', 'first'],
    ['second', 'third'],
  ]) {
    let queried = false;
    const query = async () => {
      queried = true;
      return [];
    };
    await findReloadTarget(before, { ...settings, whitelist }, { id: 1, url: undefined }, query);
    assert.equal(queried, !whitelist.includes('first'));
  }
});

test('only the current YouTube tab can use a removed creator exception', async () => {
  const creatorId = 'UC' + 'a'.repeat(22);
  const before = setChannelAllowed(settings, 'youtube', creatorId, true);
  const active = {
    id: 1,
    url: 'https://www.youtube.com/watch?v=video123',
    creatorId,
    discarded: false,
  };
  const query = async () => [active, { ...active, id: 2 }];
  const probes: number[] = [];
  const probe = async (id: number) => {
    probes.push(id);
    return true;
  };
  const result = await findReloadTarget(before, settings, active, query, probe);
  assert.deepEqual(result, { platform: 'youtube', pages: new Map([[1, active.url]]) });
  const stale = { ...active, url: 'https://www.youtube.com/shorts/video456' };
  assert.equal(await findReloadTarget(before, settings, stale, query, probe), undefined);
  assert.deepEqual(probes, [1]);
});

test('an already hooked Kick player restarts only for a matching playback filter', async () => {
  for (const [path, kind] of [
    ['demo', 'live'],
    ['events/match?c=demo', 'live'],
    ['demo/videos/video123', 'vod'],
    ['demo/clips/clip123', undefined],
    ['popout/demo/chat', undefined],
    ['browse', undefined],
  ] as const) {
    const active = { id: 1, url: 'https://kick.com/' + path, discarded: false };
    const query = async () => [active];
    for (const filter of ['live', 'vod'] as const) {
      const before = { ...settings, kick: { ...settings.kick, [filter]: false } };
      const result = await findReloadTarget(before, settings, active, query, async () => false);
      assert.deepEqual(
        result,
        kind === filter ? { platform: 'kick', pages: new Map([[1, active.url]]) } : undefined,
        path,
      );
    }
  }
});

test('the time left of a pause is only read again when it changes', (t) => {
  t.mock.method(Date, 'now', () => NOW);
  assert.equal(nextPauseChange(settings), undefined);
  assert.equal(nextPauseChange(setPause(settings, 'kick', UNTIL_RESUMED)), undefined);
  const long = setPause(settings, 'kick', NOW + 5 * 60_000 + 20_000);
  assert.equal(nextPauseChange(long), 20_001);
  const both = setPause(long, 'twitch', NOW + 60_000 + 3_000);
  assert.equal(nextPauseChange(both), 3_001);
  assert.equal(nextPauseChange(setPause(settings, 'kick', NOW + 60_000)), 60_001);
  assert.equal(nextPauseChange(setPause(settings, 'kick', NOW)), undefined);
});

test('tab status reads as one plain sentence', (t) => {
  t.mock.method(Date, 'now', () => NOW);
  const tab = { platform: 'twitch', channel: 'demo', status } as const;
  const read = (patch: Partial<TabStatus> = {}, on = true) =>
    summarizeTab({ ...tab, status: { ...status, ...patch } }, on);
  assert.equal(read().text, 'No ads so far on Demo');
  assert.equal(read({ blocked: 1 }).text, '1 ad blocked on Demo');
  assert.equal(read({ blocked: 1 }).detail, undefined);
  assert.equal(read({ blocked: 1, savedSec: 0.4 }).detail, undefined);
  assert.deepEqual(read({ blocked: 1, savedSec: 15 }), {
    text: '1 ad blocked on Demo',
    detail: '15s saved',
  });
  assert.deepEqual(read({ blocked: 3, savedSec: 185 }), {
    text: '3 ads blocked on Demo',
    detail: '3m 5s saved',
  });
  assert.equal(read({ blocked: 14 }).text, '14 ads blocked on Demo');
  assert.deepEqual(read({ state: 'blocking', blocked: 1, savedSec: 30 }), {
    text: 'Blocking an ad now',
  });
  assert.equal(read({ adPlaying: true }).tone, 'alert');
  assert.equal(summarizeTab(tab, true, NOW + 30 * 60_000).text, 'Resumes in 30 min');
  assert.equal(summarizeTab(tab, true, NOW + 6_000).text, 'Resumes in 1 min');
  assert.equal(summarizeTab(tab, true, UNTIL_RESUMED).text, 'Until you turn it back on');
  assert.equal(summarizeTab(tab, false, NOW + 5 * 60_000).text, 'Ads can show on Demo');
  assert.equal(read({ displayName: 'dEmo' }, false).text, 'Ads can show on DEmo');
  assert.equal(read({ state: 'subscribed' }, false).text, 'No ads to block on Demo');

  assert.equal(summarizeTab('all', true).text, 'Works on the sites below');
  assert.equal(summarizeTab('all', false).text, 'Ads can show on the sites below');
  const home = { platform: 'peacock', channel: undefined } as const;
  assert.equal(summarizeTab(home, true).text, 'Checking this tab…');
  assert.equal(summarizeTab({ ...home, status }, false).text, 'Ads can show on Peacock');
});

test('counts from a page only keep known kinds and whole numbers', () => {
  const valid = { video: 1, live: 2, vod: 3, endStream: 4, banners: 5 };
  assert.deepEqual(readAdCounts({ ...valid, unknown: 6 }), valid);
  const counts = { video: 3, live: 0, vod: -1, endStream: 1.5, banners: '2', other: 4 };
  assert.deepEqual(readAdCounts(counts), { video: 3 });
  for (const value of [undefined, null, 'video', 7]) assert.deepEqual(readAdCounts(value), {});
});

test('release notes preserve headings, bullet lists and multiline paragraphs', () => {
  const notes = '# Release\n\n- First\n- Second\n\n## Notes\n\nTwo\nlines';
  assert.deepEqual(parseChangelog(notes), [
    { kind: 'heading', level: 1, text: 'Release' },
    { kind: 'list', items: ['First', 'Second'] },
    { kind: 'heading', level: 2, text: 'Notes' },
    { kind: 'paragraph', text: 'Two lines' },
  ]);
});
