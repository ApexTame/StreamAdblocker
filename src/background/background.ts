import { extractKickChannelProfile, fetchKickChannel } from '../api/Kick/channel.ts';
import { cleanYouTubeTabTitle, fetchYouTubeOembedProfile } from '../api/YouTube/profile.ts';
import { api } from '../shared/api.ts';
import { setBounded } from '../shared/bounded.ts';
import { parsePausedUntil } from '../shared/pause.ts';
import type { PlatformId } from '../shared/platforms.ts';
import { isRecord } from '../shared/record.ts';
import {
  parseSettings,
  readPlatformStats,
  readSettings,
  sanitizeCount,
  sanitizeDuration,
  settingsKey,
  writePlatformStats,
  type PlatformStats,
  type Settings,
} from '../shared/settings.ts';
import {
  readAdCounts,
  readLiveBlocking,
  sanitizeSavedSec,
  type ProtectionState,
  type TabStatus,
} from '../shared/types.ts';
import { channelFromUrl, platformFromUrl } from '../platforms/urls.ts';
import { isYouTubeCreatorId } from '../platforms/YouTube/channel.ts';
import { updateTabBadge } from './badge.ts';
import {
  PLATFORM_HANDLERS,
  PLATFORM_REGISTRY,
  platformScripts,
  type PlatformHandler,
} from './registry.ts';
import { applyRequestPauses, RESUME_ALARM, setChannelRequestsAllowed } from './tabRules.ts';

function resolveProtectionState(
  platform: PlatformId,
  settings: Settings,
  channel: string | undefined,
  blocking: boolean,
  includeDisplay: boolean,
  subscribed = false,
): ProtectionState {
  const handler = PLATFORM_REGISTRY[platform];
  if (!handler.isActive(settings, includeDisplay)) return 'off';
  if (subscribed && platform === 'twitch') return 'subscribed';
  if (handler.isWhitelisted(settings, channel)) return 'whitelisted';
  if (parsePausedUntil(settings.pausedUntil[platform])) return 'paused';
  return blocking ? 'blocking' : 'ready';
}

// YouTube allows creators, which its video URLs do not name, so the page reports them.
function allowListKey(
  platform: PlatformId,
  channel: string | undefined,
  creatorId: unknown,
): string | undefined {
  if (platform !== 'youtube') return channel;
  return isYouTubeCreatorId(creatorId) ? creatorId : undefined;
}

function planFor(settings: Settings) {
  const { platforms, youtube } = settings;
  return {
    scripts: PLATFORM_HANDLERS.flatMap((handler) => platformScripts(handler, settings)),
    rulesets: {
      display: platforms.twitch && settings.display,
      youtube_display: platforms.youtube && (youtube.video || youtube.banners),
      youtube_video: platforms.youtube && youtube.video,
    },
  };
}

async function apply({ scripts, rulesets }: ReturnType<typeof planFor>) {
  const existingIds = new Set(
    (await api.scripting.getRegisteredContentScripts()).map((script) => script.id),
  );
  const toRegister: chrome.scripting.RegisteredContentScript[] = [];
  const toUnregister: string[] = [];

  for (const { enabled, definition } of scripts) {
    const registered = existingIds.has(definition.id);
    if (enabled && !registered) toRegister.push(definition);
    else if (!enabled && registered) toUnregister.push(definition.id);
  }

  if (toUnregister.length > 0) {
    await api.scripting.unregisterContentScripts({ ids: toUnregister });
  }
  if (toRegister.length > 0) {
    await api.scripting.registerContentScripts(toRegister);
  }

  const enableRulesetIds: string[] = [];
  const disableRulesetIds: string[] = [];
  for (const [id, enabled] of Object.entries(rulesets)) {
    (enabled ? enableRulesetIds : disableRulesetIds).push(id);
  }
  await api.declarativeNetRequest.updateEnabledRulesets({
    ...(enableRulesetIds.length ? { enableRulesetIds } : {}),
    ...(disableRulesetIds.length ? { disableRulesetIds } : {}),
  });
}

// Only this worker writes the settings, so its copy stays right for as long as it runs.
let cachedSettings: Settings | undefined;
async function getSettingsCached(): Promise<Settings> {
  if (cachedSettings) return cachedSettings;
  const loaded = await readSettings();
  return (cachedSettings ??= loaded);
}

let pending = Promise.resolve();
function refresh(settings?: Settings) {
  pending = pending
    .catch(() => {})
    .then(async () => {
      const previous = await getSettingsCached();
      if (!settings) {
        await apply(planFor(previous));
        await applyRequestPauses(previous);
        await syncBadgesForSettings(previous, PLATFORM_HANDLERS);
        return;
      }
      const changed = PLATFORM_HANDLERS.filter(
        ({ id }) => settingsKey(settings, id) !== settingsKey(previous, id),
      );
      if (changed.length === 0) return;
      const plan = planFor(settings);
      const previousPlan = planFor(previous);
      const planChanged = JSON.stringify(plan) !== JSON.stringify(previousPlan);
      const pausesChanged =
        previous.pausedUntil.twitch !== settings.pausedUntil.twitch ||
        previous.pausedUntil.youtube !== settings.pausedUntil.youtube;
      try {
        if (pausesChanged) await applyRequestPauses(settings);
        if (planChanged) await apply(plan);
        cachedSettings = settings;
        await api.storage.local.set(settings);
        await syncBadgesForSettings(settings, changed);
      } catch (error) {
        cachedSettings = previous;
        if (pausesChanged) await applyRequestPauses(previous);
        if (planChanged) await apply(previousPlan);
        throw error;
      }
    });
  return pending;
}

// Several tabs can block ads at once, so their counts and saved time share one write a second.
const TOTALS_WRITE_MS = 1_000;
const pendingDeltas = new Map<PlatformId, number>();
const pendingSavedSec = new Map<PlatformId, number>();
let storedStats: Promise<PlatformStats> | undefined;
let blockedRev = 0;
let savedBlockedRev = 0;
let timeRev = 0;
let savedTimeRev = 0;
let statsWriteChain = Promise.resolve();
let totalsTimer: ReturnType<typeof setTimeout> | undefined;

function addTotalBlocked(platform: PlatformId, delta: number, savedSec = 0) {
  if (delta === 0 && savedSec === 0) return;
  if (delta > 0) {
    pendingDeltas.set(platform, (pendingDeltas.get(platform) ?? 0) + Math.min(delta, 50));
  }
  if (savedSec > 0) {
    pendingSavedSec.set(platform, (pendingSavedSec.get(platform) ?? 0) + savedSec);
  }
  totalsTimer ??= setTimeout(() => {
    totalsTimer = undefined;
    statsWriteChain = statsWriteChain.then(writeTotals, writeTotals);
  }, TOTALS_WRITE_MS);
}

async function writeTotals() {
  storedStats ??= readPlatformStats();
  let stats: PlatformStats;
  try {
    stats = await storedStats;
  } catch {
    storedStats = undefined;
    return;
  }
  if (pendingDeltas.size > 0) blockedRev += 1;
  if (pendingSavedSec.size > 0) timeRev += 1;
  for (const [id, count] of pendingDeltas) stats.blocked[id] += count;
  for (const [id, seconds] of pendingSavedSec) {
    stats.timeSaved[id] = sanitizeDuration(stats.timeSaved[id] + seconds);
  }
  pendingDeltas.clear();
  pendingSavedSec.clear();
  const targetBlockedRev = blockedRev;
  const targetTimeRev = timeRev;
  const writeBlocked = targetBlockedRev > savedBlockedRev;
  const writeTime = targetTimeRev > savedTimeRev;
  if (!writeBlocked && !writeTime) return;
  // Snapshot before writing so concurrent deltas never mutate an in-flight payload.
  const blockedSnapshot = writeBlocked ? { ...stats.blocked } : undefined;
  const timeSnapshot = writeTime ? { ...stats.timeSaved } : undefined;
  // After a failed write, the next one still sees the unsaved revision and retries.
  await writePlatformStats(blockedSnapshot, timeSnapshot).then(
    () => {
      if (writeBlocked) savedBlockedRev = Math.max(savedBlockedRev, targetBlockedRev);
      if (writeTime) savedTimeRev = Math.max(savedTimeRev, targetTimeRev);
    },
    () => {},
  );
}

/** Adds the styles to a page that was opened while they were off. */
async function insertBannerStyles(tabId: number, frameId: number, url: string) {
  const platform = platformFromUrl(url);
  if (!platform) return false;
  const files = platformScripts(PLATFORM_REGISTRY[platform], await getSettingsCached()).flatMap(
    ({ enabled, definition }) => (enabled && definition.css) || [],
  );
  if (files.length === 0) return false;
  await api.scripting.insertCSS({ target: { tabId, frameIds: [frameId] }, files });
  return true;
}

async function syncBadgesForSettings(settings: Settings, handlers: readonly PlatformHandler[]) {
  try {
    const groups = await Promise.all(
      handlers.map(
        async (handler) => [handler, await api.tabs.query({ url: handler.matches })] as const,
      ),
    );

    for (const [handler, tabs] of groups) {
      const active = handler.isActive(settings);
      for (const tab of tabs) {
        if (tab.id === undefined) continue;
        const channel = channelFromUrl(handler.id, tab.url ?? '');
        if (!active || handler.isWhitelisted(settings, channel)) {
          bumpBadgeGen(tab.id);
          await updateTabBadge(tab.id, 0);
        } else {
          // Frozen tabs may never answer, so saving settings must not wait for them.
          void restoreTabBadge(tab.id, handler, settings, channel);
        }
      }
    }
  } catch {
    // Ignore if tabs query fails during startup.
  }
}

let lastBadgeGen = 0;
const tabBadgeGen = new Map<number, number>();

interface TabCount {
  channel: string | undefined;
  blocked: number;
  creatorId: unknown;
}

const lastTabCounts = new Map<number, TabCount>();

function rememberTabCount(
  tabId: number,
  channel: string | undefined,
  { blocked, creatorId }: { blocked?: unknown; creatorId?: unknown },
): void {
  setBounded(lastTabCounts, tabId, { channel, blocked: sanitizeCount(blocked), creatorId }, 64);
}

interface Profile {
  avatar?: string;
  displayName?: string;
}

const PROFILE_TTL_MS = 10 * 60_000;

function createProfileLookup(
  load: (id: string, signal: AbortSignal) => Promise<Profile | undefined>,
): (id: string) => Promise<Profile | undefined> {
  const cache = new Map<string, { profile: Profile; fetchedAt: number }>();
  const pendingLookups = new Map<string, Promise<Profile | undefined>>();

  return async (id) => {
    const cached = cache.get(id);
    if (cached && Date.now() - cached.fetchedAt < PROFILE_TTL_MS) return cached.profile;

    const inflight = pendingLookups.get(id);
    if (inflight) return inflight;

    const task = load(id, AbortSignal.timeout(2_500))
      .then((profile) => {
        if (profile) setBounded(cache, id, { profile, fetchedAt: Date.now() }, 64);
        return profile;
      })
      .catch(() => undefined)
      .finally(() => {
        pendingLookups.delete(id);
      });

    pendingLookups.set(id, task);
    return task;
  };
}

const fetchKickFallbackProfile = createProfileLookup(async (channel, signal) =>
  extractKickChannelProfile(await fetchKickChannel(channel, signal), channel),
);
const fetchYouTubeFallbackProfile = createProfileLookup((videoId, signal) =>
  fetchYouTubeOembedProfile(fetch, videoId, signal),
);

function bumpBadgeGen(tabId: number): number {
  lastBadgeGen += 1;
  setBounded(tabBadgeGen, tabId, lastBadgeGen, 64);
  return lastBadgeGen;
}

async function readTabCounters(tabId: number, channel: string | undefined, gen: number) {
  const info = await api.tabs
    .sendMessage(tabId, { type: 'counters' }, { frameId: 0 })
    .catch(() => undefined);
  if (!info || info.channel !== channel) {
    if (tabBadgeGen.get(tabId) === gen) lastTabCounts.delete(tabId);
    return undefined;
  }
  if (tabBadgeGen.get(tabId) === gen) rememberTabCount(tabId, channel, info);
  return info;
}

async function restoreTabBadge(
  tabId: number,
  handler: PlatformHandler,
  settings: Settings,
  channel: string | undefined,
): Promise<void> {
  const gen = bumpBadgeGen(tabId);
  const showLastCount = async (subscribed: boolean) => {
    const last = lastTabCounts.get(tabId);
    if (!last || last.channel !== channel) return updateTabBadge(tabId, 0);
    const key = allowListKey(handler.id, channel, last.creatorId);
    const state = resolveProtectionState(handler.id, settings, key, false, false, subscribed);
    return updateTabBadge(tabId, last.blocked, state);
  };

  // A busy tab can take seconds to answer, so show its last known count until it does.
  if (lastTabCounts.has(tabId)) await showLastCount(false);
  const current = await readTabCounters(tabId, channel, gen);
  if (tabBadgeGen.get(tabId) === gen) await showLastCount(current?.subscribed === true);
}

async function tabStatus(tabId: number): Promise<TabStatus> {
  const gen = bumpBadgeGen(tabId);
  const [settings, tab] = await Promise.all([getSettingsCached(), api.tabs.get(tabId)]);
  const url = tab.url ?? '';
  const platform = platformFromUrl(url) ?? 'twitch';
  const handler = PLATFORM_REGISTRY[platform];
  const channel = channelFromUrl(platform, url);
  const current = await readTabCounters(tabId, channel, gen);

  const state = resolveProtectionState(
    platform,
    settings,
    allowListKey(platform, channel, current?.creatorId),
    current?.state === 'blocking',
    false,
    current?.subscribed === true,
  );
  const blocked = sanitizeCount(current?.blocked);
  let avatar =
    typeof current?.avatar === 'string' && handler.isTrustedAvatar(current.avatar)
      ? current.avatar
      : undefined;
  let displayName =
    typeof current?.displayName === 'string' && current.displayName.length <= handler.maxNameLength
      ? current.displayName
      : undefined;

  // Fallback for Kick tabs opened before extension reload, player embeds, or when DOM/bridge missed.
  if (platform === 'kick' && channel && !avatar) {
    const fallback = await fetchKickFallbackProfile(channel);
    if (fallback?.avatar && handler.isTrustedAvatar(fallback.avatar)) {
      avatar = fallback.avatar;
    }
    if (
      !displayName &&
      fallback?.displayName &&
      fallback.displayName.length <= handler.maxNameLength
    ) {
      displayName = fallback.displayName;
    }
  }

  // Fallback for YouTube tabs opened before extension reload or before DOM hydration so
  // the popup shows the creator/video name instead of the raw 11-character video ID.
  if (platform === 'youtube' && channel && !displayName) {
    const fallback = await fetchYouTubeFallbackProfile(channel);
    if (fallback?.displayName && fallback.displayName.length <= handler.maxNameLength) {
      displayName = fallback.displayName;
    } else {
      displayName = cleanYouTubeTabTitle(tab.title, handler.maxNameLength);
    }
  }

  if (tabBadgeGen.get(tabId) === gen) {
    await updateTabBadge(tabId, blocked, state);
  }
  const savedSec = sanitizeDuration(current?.savedSec);
  return {
    state,
    adPlaying: current?.adPlaying === true,
    blocked,
    ...(savedSec > 0 ? { savedSec } : {}),
    kinds: readAdCounts(current?.kinds),
    live: state === 'blocking' ? readLiveBlocking(current?.live) : undefined,
    creatorId: isYouTubeCreatorId(current?.creatorId) ? current.creatorId : undefined,
    avatar,
    displayName,
  };
}

api.runtime.onInstalled.addListener(() => {
  void refresh();
});

api.runtime.onStartup.addListener(() => {
  void refresh();
});

api.alarms.onAlarm.addListener(({ name }) => {
  if (name !== RESUME_ALARM) return;
  pending = pending.catch(() => {}).then(async () => applyRequestPauses(await getSettingsCached()));
});

// Browsers keep a tab's badge until it loads a new page, and content scripts report in-page
// navigation. Tab listeners would only wake this worker for every tab on every site.
api.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== api.runtime.id || !isRecord(message)) return;
  const tabId = sender.tab?.id;
  const { frameId, documentId } = sender;

  if (message.type === 'channelRequests' && tabId !== undefined) {
    const site = platformFromUrl(sender.url ?? '');
    if ((site !== 'youtube' && site !== 'twitch') || typeof message.allowed !== 'boolean') return;
    const leaving = message.leaving === true;
    // A top-level player owns its site's exception when the same site also loads subframes.
    if (!leaving && frameId !== 0 && platformFromUrl(sender.tab?.url ?? '') === site) {
      reply(true);
      return;
    }
    const owner = { tabId, frameId: frameId ?? 0, documentId };
    setChannelRequestsAllowed(site, owner, message.allowed, leaving).then(
      () => reply(true),
      () => reply(false),
    );
    return true;
  }

  if (message.type === 'badge' && tabId !== undefined && frameId === 0) {
    const blocked = sanitizeCount(message.blocked);
    const delta = sanitizeCount(message.delta);
    const savedSec = sanitizeSavedSec(message.savedSec);
    const blocking = message.state === 'blocking';
    const subscribed = message.subscribed === true || message.state === 'subscribed';
    const url = sender.tab?.url ?? sender.url ?? '';
    const platform = platformFromUrl(url);
    if (!platform) return;
    const channel = channelFromUrl(platform, url);
    const gen = bumpBadgeGen(tabId);
    rememberTabCount(tabId, channel, message);
    if (!subscribed) addTotalBlocked(platform, delta, savedSec);
    void getSettingsCached().then((settings) => {
      if (tabBadgeGen.get(tabId) !== gen) return;
      const effectiveState = resolveProtectionState(
        platform,
        settings,
        allowListKey(platform, channel, message.creatorId),
        blocking,
        true,
        subscribed,
      );
      return updateTabBadge(tabId, blocked, effectiveState);
    });
    return;
  }

  if (message.type === 'styles' && tabId !== undefined) {
    insertBannerStyles(tabId, frameId ?? 0, sender.url ?? '').then(reply, () => reply(false));
    return true;
  }

  if (sender.url !== api.runtime.getURL('index.html')) return;

  if (
    message.type === 'status' &&
    typeof message.tabId === 'number' &&
    Number.isInteger(message.tabId)
  ) {
    tabStatus(message.tabId).then(reply, () => reply(null));
    return true;
  }

  const settings = parseSettings(message);
  if (!settings) {
    reply(false);
    return;
  }
  refresh(settings).then(
    () => reply(true),
    () => reply(false),
  );
  return true;
});
