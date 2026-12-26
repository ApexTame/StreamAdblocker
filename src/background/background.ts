import { extractKickChannelProfile, fetchKickChannel } from '../api/Kick/channel.ts';
import { cleanYouTubeTabTitle, fetchYouTubeOembedProfile } from '../api/YouTube/profile.ts';
import { api } from '../shared/api.ts';
import { setBounded } from '../shared/bounded.ts';
import { parsePausedUntil } from '../shared/pause.ts';
import type { PlatformId } from '../shared/platforms.ts';
import {
  parseSettings,
  readPlatformTotals,
  readSettings,
  settingsKey,
  writePlatformTotals,
  type PlatformTotals,
  type Settings,
} from '../shared/settings.ts';
import { readAdCounts, type ProtectionState, type TabStatus } from '../shared/types.ts';
import { channelFromUrl, platformFromUrl } from '../platforms/urls.ts';
import { isYouTubeCreatorId } from '../platforms/YouTube/channel.ts';
import { clearTabBadge, updateTabBadge } from './badge.ts';
import { PLATFORM_HANDLERS, PLATFORM_REGISTRY, type PlatformHandler } from './registry.ts';
import { setTabRequestsAllowed } from './tabRules.ts';

function isSitePaused(settings: Settings, platform: PlatformId): boolean {
  return parsePausedUntil(settings.pausedUntil[platform]) > 0;
}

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
  if (isSitePaused(settings, platform)) return 'paused';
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

function sanitizeCount(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
}

interface BrowserPlan {
  scripts: { enabled: boolean; definition: chrome.scripting.RegisteredContentScript }[];
  rulesets: Record<'display' | 'youtube_display', boolean>;
}

/** What the browser has to run on its own for these settings. */
function planFor(settings: Settings): BrowserPlan {
  const { platforms, youtube } = settings;
  return {
    scripts: PLATFORM_HANDLERS.flatMap((handler) => handler.scripts(settings)),
    rulesets: {
      display: platforms.twitch && settings.display,
      youtube_display: platforms.youtube && (youtube.video || youtube.banners),
    },
  };
}

async function apply({ scripts, rulesets }: BrowserPlan) {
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
  cachedSettings = loaded;
  return loaded;
}

let pending = Promise.resolve();
function refresh(settings?: Settings) {
  pending = pending
    .catch(() => {})
    .then(async () => {
      const previous = await getSettingsCached();
      if (!settings) {
        await apply(planFor(previous));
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
      try {
        if (planChanged) await apply(plan);
        cachedSettings = settings;
        await api.storage.local.set(settings);
        await syncBadgesForSettings(settings, changed);
      } catch (error) {
        cachedSettings = previous;
        if (planChanged) await apply(previousPlan);
        throw error;
      }
    });
  return pending;
}

// Several tabs can block ads at once, so their counts share one write a second.
const TOTALS_WRITE_MS = 1_000;
const pendingDeltas = new Map<PlatformId, number>();
let storedTotals: Promise<PlatformTotals> | undefined;
let totalsTimer: ReturnType<typeof setTimeout> | undefined;

function addTotalBlocked(platform: PlatformId, delta: number) {
  if (!Number.isInteger(delta) || delta <= 0) return;
  pendingDeltas.set(platform, (pendingDeltas.get(platform) ?? 0) + Math.min(delta, 50));
  totalsTimer ??= setTimeout(() => {
    totalsTimer = undefined;
    void writeTotals();
  }, TOTALS_WRITE_MS);
}

async function writeTotals() {
  storedTotals ??= readPlatformTotals();
  let totals: PlatformTotals;
  try {
    totals = await storedTotals;
  } catch {
    storedTotals = undefined;
    return;
  }
  for (const [id, count] of pendingDeltas) totals[id] += count;
  pendingDeltas.clear();
  // After a failed write, the next one still holds these counts.
  await writePlatformTotals(totals).catch(() => {});
}

/** Adds the styles to a page that was opened while they were off. */
async function insertBannerStyles(tabId: number, frameId: number, url: string) {
  const platform = platformFromUrl(url);
  if (!platform) return;
  const files = PLATFORM_REGISTRY[platform]
    .scripts(await getSettingsCached())
    .flatMap(({ enabled, definition }) => (enabled && definition.css) || []);
  if (files.length === 0) return;
  await api.scripting
    .insertCSS({ target: { tabId, frameIds: [frameId] }, files })
    .catch(() => undefined);
}

async function syncBadgesForSettings(settings: Settings, handlers: readonly PlatformHandler[]) {
  try {
    const groups = await Promise.all(
      handlers.map(
        async (handler) => [handler, await api.tabs.query({ url: handler.urlPattern })] as const,
      ),
    );

    for (const [handler, tabs] of groups) {
      const active = handler.isActive(settings);
      for (const tab of tabs) {
        if (tab.id === undefined) continue;
        const channel = channelFromUrl(handler.id, tab.url ?? '');
        if (!active || handler.isWhitelisted(settings, channel)) {
          bumpBadgeGen(tab.id);
          await clearTabBadge(tab.id);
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

async function readTabCounters(tabId: number, channel: string | undefined) {
  const info = await api.tabs
    .sendMessage(tabId, { type: 'counters' }, { frameId: 0 })
    .catch(() => undefined);
  if (!info || info.channel !== channel) {
    lastTabCounts.delete(tabId);
    return undefined;
  }
  rememberTabCount(tabId, channel, info);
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
    if (!last || last.channel !== channel) return clearTabBadge(tabId);
    const key = allowListKey(handler.id, channel, last.creatorId);
    const state = resolveProtectionState(handler.id, settings, key, false, false, subscribed);
    return updateTabBadge(tabId, last.blocked, state);
  };

  // A busy tab can take seconds to answer, so show its last known count until it does.
  if (lastTabCounts.has(tabId)) await showLastCount(false);
  const current = await readTabCounters(tabId, channel);
  if (tabBadgeGen.get(tabId) === gen) await showLastCount(current?.subscribed === true);
}

async function tabStatus(tabId: number): Promise<TabStatus> {
  const gen = bumpBadgeGen(tabId);
  const [settings, tab] = await Promise.all([getSettingsCached(), api.tabs.get(tabId)]);
  const url = tab.url ?? '';
  const platform = platformFromUrl(url) ?? 'twitch';
  const handler = PLATFORM_REGISTRY[platform];
  const channel = channelFromUrl(platform, url);
  const current = await readTabCounters(tabId, channel);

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
  return {
    state,
    adPlaying: current?.adPlaying === true,
    blocked,
    kinds: readAdCounts(current?.kinds),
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

// Browsers keep a tab's badge until it loads a new page, and content scripts report in-page
// navigation. Tab listeners would only wake this worker for every tab on every site.
api.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== api.runtime.id || !message || typeof message !== 'object') return;

  // Content script badge & counter updates from Twitch, Kick, or Peacock top frame.
  if (message.type === 'badge' && sender.tab?.id !== undefined && sender.frameId === 0) {
    const blocked = sanitizeCount(message.blocked);
    const delta = sanitizeCount(message.delta);
    const blocking = message.state === 'blocking';
    const subscribed = message.subscribed === true || message.state === 'subscribed';
    const tabId = sender.tab.id;
    const url = sender.tab.url ?? sender.url ?? '';
    const platform = platformFromUrl(url) ?? 'twitch';
    const channel = channelFromUrl(platform, url);
    const gen = bumpBadgeGen(tabId);
    rememberTabCount(tabId, channel, message);
    if (!subscribed) addTotalBlocked(platform, delta);
    void getSettingsCached().then((settings) => {
      const allowed = isSitePaused(settings, platform) || message.allowRequests === true;
      void setTabRequestsAllowed(tabId, allowed).catch(() => {});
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

  if (message.type === 'styles' && sender.tab?.id !== undefined) {
    void insertBannerStyles(sender.tab.id, sender.frameId ?? 0, sender.url ?? '');
    return;
  }

  if (sender.url !== api.runtime.getURL('index.html')) return;

  if (message.type === 'status' && Number.isInteger(message.tabId)) {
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
