import { fetchTwitchChannelProfile } from '../../../api/Twitch/profile.ts';
import { addBounded } from '../../../shared/bounded.ts';
import { createChannelProfiles, type ChannelProfile } from '../../../shared/channelProfiles.ts';
import {
  allowChannelRequests,
  createSettingsWatcher,
  reportTabBadge,
  serveStatus,
  watchNavigation,
} from '../../../shared/bridge.ts';
import { createWhitelistUpdate } from '../../../shared/pageSettings.ts';
import { isRecord } from '../../../shared/record.ts';
import { sanitizeDuration } from '../../../shared/settings.ts';
import { isActivity, isAdBlockedEvent, sanitizeSavedSec } from '../../../shared/types.ts';
import { channelFromUrl, isChannelName, isTrustedAvatarUrl } from '../channel.ts';

interface ChannelStats {
  channel: string | undefined;
  state: 'ready' | 'blocking';
  blocked: number;
  savedSec: number;
}

const fresh = (channel?: string): ChannelStats => ({
  channel,
  state: 'ready',
  blocked: 0,
  savedSec: 0,
});

let stats: ChannelStats = fresh(channelFromUrl(location.href));
let notifyStatus = (): void => {};
// Mid-break ad durations are batched so playlist polls do not wake the background every 2s.
const SAVED_FLUSH_MS = 15_000;
let pendingSavedSec = 0;
let flushTimer: number | undefined;

const subscribedChannels = new Set<string>();
let allowedChannels: readonly string[] = [];
let videoDisabled = false;
const profiles = createChannelProfiles({
  current: () => stats.channel,
  load: (channel) => fetchTwitchChannelProfile(fetch, channel, AbortSignal.timeout(2_500)),
  limit: 128,
  retryMs: 60_000,
});

const isSubscribed = (channel?: string) => Boolean(channel && subscribedChannels.has(channel));

function channelAllowed(): boolean {
  const { channel } = stats;
  return isSubscribed(channel) || Boolean(channel && allowedChannels.includes(channel));
}

function clearPendingSaved(): void {
  window.clearTimeout(flushTimer);
  flushTimer = undefined;
  pendingSavedSec = 0;
}

function reportBadge(delta = 0, savedDelta = 0): void {
  const subscribed = isSubscribed(stats.channel);
  allowChannelRequests(channelAllowed());
  reportTabBadge({
    blocked: subscribed ? 0 : stats.blocked,
    delta: subscribed ? 0 : delta,
    ...(!subscribed && savedDelta > 0 ? { savedSec: savedDelta } : {}),
    state: subscribed ? 'subscribed' : stats.state,
    subscribed,
  });
}

function flushSaved(delta = 0): void {
  window.clearTimeout(flushTimer);
  flushTimer = undefined;
  const saved = sanitizeSavedSec(pendingSavedSec);
  pendingSavedSec = 0;
  reportBadge(delta, saved);
}

function scheduleSavedFlush(): void {
  flushTimer ??= window.setTimeout(() => flushSaved(0), SAVED_FLUSH_MS);
}

reportBadge(0);

function syncChannel(checkDom = false): string | undefined {
  const channel = channelFromUrl(location.href);
  const changed = stats.channel !== channel;
  if (changed) {
    if (pendingSavedSec > 0 && !isSubscribed(stats.channel)) flushSaved(0);
    else clearPendingSaved();
    stats = fresh(channel);
    reportBadge(0);
  }
  if (changed || checkDom) {
    detectDomSubscribed(channel);
  }
  return channel;
}

function detectDomSubscribed(channel?: string): void {
  if (!channel || subscribedChannels.has(channel)) return;
  // Twitch shows either button only for active subs. In Chromium a selector list is
  // much slower than separate queries on large pages when neither button exists.
  const subButton =
    document.querySelector('[data-a-target="manage-sub-button"]') ??
    document.querySelector('[data-a-target="resub-button"]');
  if (!subButton) return;
  const heading = document
    .querySelector('[data-a-target="channel-info-content"] h1, .channel-info-content h1')
    ?.textContent?.trim()
    .toLowerCase();
  const displayName = profiles.get(channel)?.displayName?.toLowerCase();
  if (heading && heading !== channel && heading !== displayName) {
    // A localized heading can identify a subscription even when the popup is closed.
    const checking = stats;
    void profiles.refresh('displayName')?.then(() => {
      if (
        stats === checking &&
        channelFromUrl(location.href) === channel &&
        profiles.get(channel)?.displayName
      ) {
        detectDomSubscribed(channel);
      }
    });
    return;
  }
  addBounded(subscribedChannels, channel, 128, stats.channel);
  clearPendingSaved();
  stats = fresh(channel);
  reportBadge(0);
  window.postMessage({ twitchAdblockerDomSub: { channel, subscribed: true } }, location.origin);
}

const whitelistUpdate = createWhitelistUpdate();
const settingsWatcher = createSettingsWatcher(
  'twitch',
  (settings, paused, includeList) => {
    allowedChannels = settings.whitelist;
    const active = settings.platforms.twitch;
    videoDisabled = paused || !active || !settings.stream;
    syncChannel(true);
    const allowed = channelAllowed();
    if ((videoDisabled || allowed) && stats.state === 'blocking') {
      stats.state = 'ready';
      flushSaved(0);
    } else {
      allowChannelRequests(allowed);
    }
    window.postMessage(
      {
        twitchAdblockerSettings: {
          paused,
          stream: active && settings.stream,
          indicator: active && settings.stream && settings.indicator,
          ...whitelistUpdate(settings.whitelist, includeList),
        },
      },
      location.origin,
    );
  },
  reportBadge,
);

watchNavigation(() => syncChannel(true), reportBadge);
window.addEventListener('pagehide', () => {
  if (pendingSavedSec > 0) flushSaved(0);
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  const channel = syncChannel(true);
  if (isSubscribed(channel)) reportBadge(0);
});

window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== location.origin || !event.data) return;
  if (event.data.twitchAdblockerGetSettings === true) {
    settingsWatcher.pushCached();
    return;
  }

  const profile = event.data.twitchAdblockerProfile;
  if (isRecord(profile) && isChannelName(profile.channel)) {
    const channel = profile.channel.toLowerCase();
    const avatar =
      typeof profile.avatar === 'string' && isTrustedAvatarUrl(profile.avatar)
        ? profile.avatar
        : undefined;
    const trimmedName = typeof profile.displayName === 'string' ? profile.displayName.trim() : '';
    const displayName =
      trimmedName.length > 0 && trimmedName.length <= 50 ? trimmedName : undefined;
    profiles.merge(channel, avatar, displayName);
    if (displayName && channel === stats.channel && channelFromUrl(location.href) === channel) {
      detectDomSubscribed(channel);
    }
    return;
  }

  const subStatus = event.data.twitchAdblockerSubStatus;
  if (
    isRecord(subStatus) &&
    isChannelName(subStatus.channel) &&
    typeof subStatus.subscribed === 'boolean'
  ) {
    const channel = subStatus.channel.toLowerCase();
    if (subStatus.subscribed) {
      addBounded(subscribedChannels, channel, 128, stats.channel);
      if (stats.channel === channel) {
        clearPendingSaved();
        stats = fresh(channel);
        reportBadge(0);
      }
    } else if (subscribedChannels.delete(channel) && stats.channel === channel) {
      reportBadge(0);
    }
    return;
  }

  const adBlocked = event.data.twitchAdblockerAdBlocked;
  if (isAdBlockedEvent(adBlocked)) {
    const channel = syncChannel();
    if (adBlocked.id && channel && adBlocked.id !== channel) return;
    if (videoDisabled || channelAllowed()) return;
    stats.blocked++;
    reportBadge(1);
    return;
  }

  const activity = event.data.twitchAdblockerActivity;
  if (!isActivity(activity)) return;
  const channel = syncChannel();
  if (!channel || activity.id !== channel) return;
  // The page repeats its state with every playlist, and only a change is worth a report.
  if (videoDisabled || channelAllowed()) return;
  const state = activity.state === 'blocking' ? 'blocking' : 'ready';
  const savedDelta = sanitizeSavedSec(activity.savedSec);
  if (savedDelta > 0) {
    stats.savedSec = sanitizeDuration(stats.savedSec + savedDelta);
    pendingSavedSec = sanitizeDuration(pendingSavedSec + savedDelta);
  }
  if (stats.state === state) {
    if (savedDelta > 0) {
      if (pendingSavedSec >= 1_800) flushSaved(0);
      else scheduleSavedFlush();
      notifyStatus();
    }
    return;
  }
  stats.state = state;
  if (state === 'blocking') stats.blocked++;
  flushSaved(state === 'blocking' ? 1 : 0);
});

function readChannelProfile(channel?: string): ChannelProfile {
  if (!channel) return {};

  const cached = profiles.get(channel);
  let avatar = cached?.avatar;
  let displayName = cached?.displayName;

  if (!displayName) {
    for (const heading of document.querySelectorAll<HTMLElement>(
      ':is([data-a-target="channel-info-content"], .channel-info-content, main) h1',
    )) {
      const text = heading.textContent?.trim();
      if (text && text.toLowerCase() === channel) {
        displayName = text;
        break;
      }
    }
  }

  if (!avatar) {
    const altMatches = new Set([channel]);
    if (displayName) altMatches.add(displayName.toLowerCase());

    const selectors = [
      '[data-a-target="channel-info-content"] img[src*="jtvnw.net"]',
      '.channel-info-content img[src*="jtvnw.net"]',
      '.channel-header img[src*="jtvnw.net"]',
      `a[href="/${channel}" i] img[src*="jtvnw.net"]`,
      `a[href="/${channel}/home" i] img[src*="jtvnw.net"]`,
      `a[href="/${channel}/about" i] img[src*="jtvnw.net"]`,
      `.tw-image-avatar[alt="${channel}" i]`,
      `[alt="${channel}" i][src*="jtvnw.net"]`,
    ];
    for (const img of document.querySelectorAll<HTMLImageElement>(
      `img:is(${selectors.join(', ')})`,
    )) {
      if (isTrustedAvatarUrl(img.src)) {
        avatar = img.src;
        break;
      }
    }

    if (!avatar) {
      for (const img of document.querySelectorAll<HTMLImageElement>(
        'main img.tw-image-avatar[src*="jtvnw.net"]',
      )) {
        const alt = img.alt?.trim().toLowerCase();
        if (alt && altMatches.has(alt) && isTrustedAvatarUrl(img.src)) {
          avatar = img.src;
          break;
        }
      }
    }
  }

  if (!avatar) {
    const ogUrl = document
      .querySelector<HTMLMetaElement>('meta[property="og:url"]')
      ?.content?.toLowerCase();
    const ogImage = document.querySelector<HTMLMetaElement>('meta[property="og:image"]')?.content;
    if (ogImage && ogUrl?.endsWith(`/${channel}`) && isTrustedAvatarUrl(ogImage)) {
      avatar = ogImage;
    }
  }

  return profiles.merge(channel, avatar, displayName);
}

notifyStatus = serveStatus(
  (badgeOnly) => {
    const channel = syncChannel(true);
    const subscribed = isSubscribed(channel);
    if (badgeOnly) return { ...stats, subscribed };
    const countdown = document.querySelector(
      ':is([data-a-target="video-player"], .video-player) [data-a-target="video-ad-countdown"]',
    );
    const adPlaying = Boolean(
      !subscribed && countdown?.textContent?.trim() && countdown.getClientRects().length,
    );
    return {
      ...stats,
      savedSec: subscribed ? 0 : stats.savedSec,
      kinds: { video: stats.blocked },
      adPlaying,
      subscribed,
      ...readChannelProfile(channel),
    };
  },
  settingsWatcher.hooked,
  profiles.refresh,
);
