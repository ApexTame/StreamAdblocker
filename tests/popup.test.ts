import assert from 'node:assert/strict';
import test from 'node:test';
import { PLATFORMS } from '../src/shared/platforms.ts';
import { parseSettings } from '../src/shared/settings.ts';
import type { TabStatus } from '../src/shared/types.ts';
import {
  allowListKey,
  isChannelAllowed,
  isPlatformBlocking,
  platformOptions,
  setChannelAllowed,
  setPlatformEnabled,
} from '../src/ui/popup/options.ts';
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

test('tab status reads as one plain sentence', () => {
  const status = (patch: Partial<TabStatus> = {}): TabStatus => ({
    state: 'ready',
    adPlaying: false,
    blocked: 0,
    backups: 0,
    totalBlocked: 0,
    ...patch,
  });
  const on = { blocking: true, allowed: false };
  assert.equal(summarizeTab(status(), on).text, 'No ads so far');
  assert.equal(summarizeTab(status({ blocked: 1 }), on).text, '1 ad blocked');
  assert.equal(summarizeTab(status({ blocked: 14 }), on).text, '14 ads blocked');
  assert.equal(summarizeTab(status({ state: 'blocking' }), on).text, 'Blocking an ad now');
  assert.equal(summarizeTab(status({ adPlaying: true }), on).tone, 'alert');
  assert.equal(summarizeTab(status(), { ...on, allowed: true }).tone, 'warn');
  assert.equal(summarizeTab(status(), { ...on, blocking: false }).text, 'Blocking is off');
  assert.equal(
    summarizeTab(status({ state: 'subscribed' }), { ...on, allowed: true }).text,
    'Subscribed, nothing to block',
  );
});
