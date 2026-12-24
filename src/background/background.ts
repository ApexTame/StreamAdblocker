import { extractKickChannelProfile, fetchKickChannel } from '../api/Kick/channel.ts';
import { cleanYouTubeTabTitle, fetchYouTubeOembedProfile } from '../api/YouTube/profile.ts';
import { api } from '../shared/api.ts';
import { setBounded } from '../shared/bounded.ts';
import type { PlatformId } from '../shared/platforms.ts';
import {
  parseSettings,
  readPlatformTotals,
  readSettings,
  writePlatformTotals,
  type Settings,
} from '../shared/settings.ts';
import type { ProtectionState, TabStatus } from '../shared/types.ts';
import { channelFromUrl, platformFromUrl } from '../platforms/urls.ts';
import { isYouTubeCreatorId } from '../platforms/YouTube/channel.ts';
import { clearTabBadge, updateTabBadge } from './badge.ts';
import { PLATFORM_HANDLERS, PLATFORM_REGISTRY, type PlatformHandler } from './registry.ts';
import { setTabRequestsAllowed } from './tabRules.ts';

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

async function apply(settings: Settings) {
  const existingIds = new Set(
    (await api.scripting.getRegisteredContentScripts()).map((script) => script.id),
  );
  const toRegister: chrome.scripting.RegisteredContentScript[] = [];
  const toUnregister: string[] = [];

  for (const handler of PLATFORM_HANDLERS) {
    for (const { enabled, definition } of handler.scripts(settings)) {
      const registered = existingIds.has(definition.id);
      if (enabled && !registered) toRegister.push(definition);
      else if (!enabled && registered) toUnregister.push(definition.id);
    }
  }

  if (toUnregister.length > 0) {
    await api.scripting.unregisterContentScripts({ ids: toUnregister });
  }
  if (toRegister.length > 0) {
    await api.scripting.registerContentScripts(toRegister);
  }

  const twitchDisplay = settings.platforms.twitch && settings.display;
  const youtubeRules =
    settings.platforms.youtube && (settings.youtube.video || settings.youtube.banners);
  const enableRulesetIds: string[] = [];
  const disableRulesetIds: string[] = [];
  (twitchDisplay ? enableRulesetIds : disableRulesetIds).push('display');
  (youtubeRules ? enableRulesetIds : disableRulesetIds).push('youtube_display');
  await api.declarativeNetRequest.updateEnabledRulesets({
    ...(enableRulesetIds.length ? { enableRulesetIds } : {}),
    ...(disableRulesetIds.length ? { disableRulesetIds } : {}),
  });
}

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
      try {
        const next = settings ?? previous;
        await apply(next);
        if (settings) {
          cachedSettings = settings;
          await api.storage.local.set(settings);
        }
        await syncBadgesForSettings(next);
      } catch (error) {
        if (settings) {
          cachedSettings = previous;
          await apply(previous);
        }
        throw error;
      }
    });
  return pending;
}

// Coalesce bursty per-tab ad block increments into a single storage.local write.
const pendingDeltas = new Map<PlatformId, number>();
let totalQueue = Promise.resolve();
let totalFlushScheduled = false;

function addTotalBlocked(platform: PlatformId, delta: number) {
  if (!Number.isInteger(delta) || delta <= 0) return;
  const clamped = Math.min(delta, 50);
  pendingDeltas.set(platform, (pendingDeltas.get(platform) ?? 0) + clamped);
  if (totalFlushScheduled) return;
  totalFlushScheduled = true;
  queueMicrotask(() => {
    totalFlushScheduled = false;
    const batch = [...pendingDeltas.entries()];
    pendingDeltas.clear();
    if (batch.length === 0) return;
    totalQueue = totalQueue
      .catch(() => {})
      .then(async () => {
        const totals = await readPlatformTotals();
        for (const [id, count] of batch) {
          totals[id] = Math.max(0, Math.floor(totals[id] + count));
        }
        await writePlatformTotals(totals);
      });
  });
}

async function syncBadgesForSettings(settings: Settings) {
  try {
    const groups = await Promise.all(
      PLATFORM_HANDLERS.map(
        async (handler) => [handler, await api.tabs.query({ url: handler.urlPattern })] as const,
      ),
    );

    for (const [handler, tabs] of groups) {
      const active = handler.isActive(settings);
      for (const tab of tabs) {
        if (tab.id === undefined) continue;
        const channel = channelFromUrl(handler.id, tab.url ?? '');
        if (!active || handler.isWhitelisted(settings, channel)) {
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
const KICK_PROFILE_TTL_MS = 10 * 60_000;
const kickProfileCache = new Map<
  string,
  { avatar?: string; displayName?: string; fetchedAt: number }
>();
const kickProfilePending = new Map<
  string,
  Promise<{ avatar?: string; displayName?: string } | undefined>
>();

async function fetchKickFallbackProfile(
  channel: string,
): Promise<{ avatar?: string; displayName?: string } | undefined> {
  const cached = kickProfileCache.get(channel);
  if (cached && Date.now() - cached.fetchedAt < KICK_PROFILE_TTL_MS) return cached;

  const inflight = kickProfilePending.get(channel);
  if (inflight) return inflight;

  const task = fetchKickChannel(channel, AbortSignal.timeout(2_500))
    .then((data) => {
      const extracted = extractKickChannelProfile(data, channel);
      if (!extracted) return undefined;
      const entry = {
        ...(extracted.avatar ? { avatar: extracted.avatar } : {}),
        ...(extracted.displayName ? { displayName: extracted.displayName } : {}),
        fetchedAt: Date.now(),
      };
      setBounded(kickProfileCache, channel, entry, 64, channel);
      return entry;
    })
    .catch(() => undefined)
    .finally(() => {
      kickProfilePending.delete(channel);
    });

  kickProfilePending.set(channel, task);
  return task;
}

const YOUTUBE_PROFILE_TTL_MS = 10 * 60_000;
const youtubeProfileCache = new Map<string, { displayName?: string; fetchedAt: number }>();
const youtubeProfilePending = new Map<string, Promise<{ displayName?: string } | undefined>>();

async function fetchYouTubeFallbackProfile(
  videoId: string,
): Promise<{ displayName?: string } | undefined> {
  const cached = youtubeProfileCache.get(videoId);
  if (cached && Date.now() - cached.fetchedAt < YOUTUBE_PROFILE_TTL_MS) return cached;

  const inflight = youtubeProfilePending.get(videoId);
  if (inflight) return inflight;

  const task = fetchYouTubeOembedProfile(fetch, videoId, AbortSignal.timeout(2_500))
    .then((extracted) => {
      if (!extracted?.displayName) return undefined;
      const entry = { displayName: extracted.displayName, fetchedAt: Date.now() };
      setBounded(youtubeProfileCache, videoId, entry, 64, videoId);
      return entry;
    })
    .catch(() => undefined)
    .finally(() => {
      youtubeProfilePending.delete(videoId);
    });

  youtubeProfilePending.set(videoId, task);
  return task;
}

function bumpBadgeGen(tabId: number): number {
  lastBadgeGen += 1;
  setBounded(tabBadgeGen, tabId, lastBadgeGen, 64);
  return lastBadgeGen;
}

async function readTabCounters(tabId: number, channel: string | undefined) {
  const info = await api.tabs
    .sendMessage(tabId, { type: 'counters' }, { frameId: 0 })
    .catch(() => undefined);
  return info?.channel === channel ? info : undefined;
}

async function restoreTabBadge(
  tabId: number,
  handler: PlatformHandler,
  settings: Settings,
  channel: string | undefined,
): Promise<void> {
  const gen = bumpBadgeGen(tabId);
  const current = await readTabCounters(tabId, channel);
  if (!current || tabBadgeGen.get(tabId) !== gen) return;
  const state = resolveProtectionState(
    handler.id,
    settings,
    allowListKey(handler.id, channel, current.creatorId),
    current.state === 'blocking',
    false,
    current.subscribed === true,
  );
  await updateTabBadge(tabId, sanitizeCount(current.blocked), state);
}

async function tabStatus(tabId: number): Promise<TabStatus> {
  const gen = bumpBadgeGen(tabId);
  const [settings, tab, totals] = await Promise.all([
    getSettingsCached(),
    api.tabs.get(tabId),
    readPlatformTotals(),
  ]);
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
  const blocked = typeof current?.blocked === 'number' ? current.blocked : 0;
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
    source: typeof current?.source === 'string' ? current.source : undefined,
    adPlaying: current?.adPlaying === true,
    blocked,
    backups: typeof current?.backups === 'number' ? current.backups : 0,
    totalBlocked: totals[platform],
    creatorId: isYouTubeCreatorId(current?.creatorId) ? current.creatorId : undefined,
    avatar,
    displayName,
  };
}

api.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  const keys = Object.keys(changes);
  if (keys.some((key) => key !== 'blockedByPlatform' && key !== 'totalBlocked')) {
    cachedSettings = undefined;
  }
});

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
    void setTabRequestsAllowed(tabId, message.allowRequests === true).catch(() => {});
    if (!subscribed) addTotalBlocked(platform, delta);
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
