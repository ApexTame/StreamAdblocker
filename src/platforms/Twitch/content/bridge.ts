import {
  fetchTwitchChannelProfile,
  type TwitchChannelProfile,
} from '../../../api/Twitch/profile.ts';
import { api } from '../../../shared/api.ts';
import { addBounded, setBounded } from '../../../shared/bounded.ts';
import { createSettingsWatcher, reportTabBadge, watchNavigation } from '../../../shared/bridge.ts';
import { isActivity, isAdBlockedEvent, type BlockSource } from '../../../shared/types.ts';
import { channelFromUrl, isTrustedAvatarUrl } from '../channel.ts';

interface ChannelStats {
  channel: string | undefined;
  state: 'ready' | 'blocking';
  source: BlockSource | undefined;
  blocked: number;
  backups: number;
}

const fresh = (channel?: string): ChannelStats => ({
  channel,
  state: 'ready',
  source: undefined,
  blocked: 0,
  backups: 0,
});

let stats: ChannelStats = fresh(channelFromUrl(location.href));

const subscribedChannels = new Set<string>();
const gqlProfiles = new Map<string, TwitchChannelProfile>();
const profileRequests = new Map<string, Promise<TwitchChannelProfile | undefined>>();

const isSubscribed = (channel?: string) => Boolean(channel && subscribedChannels.has(channel));

function cacheProfile(channel: string, profile: TwitchChannelProfile): void {
  const prev = gqlProfiles.get(channel);
  const avatar = profile.avatar ?? prev?.avatar;
  const displayName = profile.displayName ?? prev?.displayName;
  setBounded(
    gqlProfiles,
    channel,
    { ...(avatar ? { avatar } : {}), ...(displayName ? { displayName } : {}) },
    128,
    stats.channel,
  );
}

function fetchProfile(channel: string): Promise<TwitchChannelProfile | undefined> {
  const cached = gqlProfiles.get(channel);
  if (cached?.avatar && cached.displayName) return Promise.resolve(cached);

  const pending = profileRequests.get(channel);
  if (pending) return pending;

  const request = fetchTwitchChannelProfile(fetch, channel, AbortSignal.timeout(2_500))
    .then((profile) => {
      if (profile) cacheProfile(channel, profile);
      return profile;
    })
    .catch(() => undefined)
    .finally(() => {
      profileRequests.delete(channel);
    });

  profileRequests.set(channel, request);
  return request;
}

function reportBadge(delta = 0): void {
  const subscribed = isSubscribed(stats.channel);
  reportTabBadge({
    blocked: subscribed ? 0 : stats.blocked,
    delta: subscribed ? 0 : delta,
    state: subscribed ? 'subscribed' : stats.state,
    subscribed,
  });
}

reportBadge(0);

function syncChannel(checkDom = false): string | undefined {
  const channel = channelFromUrl(location.href);
  const changed = stats.channel !== channel;
  if (changed) {
    stats = fresh(channel);
    reportBadge(0);
  }
  if (changed || checkDom) {
    detectDomSubscribed(channel);
  }
  if (channel && !gqlProfiles.get(channel)?.avatar) {
    void fetchProfile(channel);
  }
  return channel;
}

function detectDomSubscribed(channel?: string): boolean {
  if (!channel) return false;
  if (subscribedChannels.has(channel)) return true;
  // Twitch renders manage-sub / resub controls only when the viewer holds an active sub.
  const manageBtn = document.querySelector(
    '[data-a-target="manage-sub-button"], [data-a-target="resub-button"]',
  );
  if (manageBtn) {
    const heading = document
      .querySelector('[data-a-target="channel-info-content"] h1, .channel-info-content h1')
      ?.textContent?.trim()
      .toLowerCase();
    const displayName = gqlProfiles.get(channel)?.displayName?.toLowerCase();
    if (!heading || heading === channel || heading === displayName) {
      addBounded(subscribedChannels, channel, 128, stats.channel);
      stats.state = 'ready';
      stats.source = undefined;
      stats.blocked = 0;
      reportBadge(0);
      window.postMessage({ twitchAdblockerDomSub: { channel, subscribed: true } }, location.origin);
      return true;
    }
  }
  return false;
}

const settingsWatcher = createSettingsWatcher(
  'twitch',
  (settings, paused) => {
    syncChannel();
    const active = settings.platforms.twitch;
    window.postMessage(
      {
        twitchAdblockerSettings: {
          paused,
          stream: active && settings.stream,
          indicator: active && settings.stream && settings.indicator,
          whitelist: settings.whitelist,
        },
      },
      location.origin,
    );
  },
  reportBadge,
);

watchNavigation(() => syncChannel(true), reportBadge);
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
  if (
    profile &&
    typeof profile === 'object' &&
    typeof profile.channel === 'string' &&
    /^\w{1,25}$/.test(profile.channel)
  ) {
    const channel = profile.channel.toLowerCase();
    const avatar =
      typeof profile.avatar === 'string' && isTrustedAvatarUrl(profile.avatar)
        ? profile.avatar
        : undefined;
    const trimmedName = typeof profile.displayName === 'string' ? profile.displayName.trim() : '';
    const displayName =
      trimmedName.length > 0 && trimmedName.length <= 50 ? trimmedName : undefined;
    cacheProfile(channel, {
      ...(avatar ? { avatar } : {}),
      ...(displayName ? { displayName } : {}),
    });
    return;
  }

  const subStatus = event.data.twitchAdblockerSubStatus;
  if (
    subStatus &&
    typeof subStatus === 'object' &&
    typeof subStatus.channel === 'string' &&
    /^\w{1,25}$/.test(subStatus.channel) &&
    typeof subStatus.subscribed === 'boolean'
  ) {
    const channel = subStatus.channel.toLowerCase();
    if (subStatus.subscribed) {
      addBounded(subscribedChannels, channel, 128, stats.channel);
      if (stats.channel === channel) {
        stats.state = 'ready';
        stats.source = undefined;
        stats.blocked = 0;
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
    if (isSubscribed(channel)) return;
    stats.blocked++;
    reportBadge(1);
    return;
  }

  const activity = event.data.twitchAdblockerActivity;
  if (!isActivity(activity)) return;
  const channel = syncChannel();
  if (!channel || activity.id !== channel) return;
  if (isSubscribed(channel)) {
    stats.state = 'ready';
    stats.source = undefined;
    stats.blocked = 0;
    reportBadge(0);
    return;
  }
  if (activity.state === 'blocking') {
    let delta = 0;
    if (stats.state !== 'blocking') {
      stats.blocked++;
      delta = 1;
    }
    if (activity.source === 'backup' || activity.source === 'archive') stats.backups++;
    stats.state = 'blocking';
    stats.source = activity.source;
    reportBadge(delta);
  } else {
    const changed = stats.state !== 'ready';
    stats.state = 'ready';
    stats.source = undefined;
    if (changed) reportBadge(0);
  }
});

function readChannelProfile(channel?: string): TwitchChannelProfile {
  if (!channel) return {};

  const cached = gqlProfiles.get(channel);
  let avatar = cached?.avatar;
  let displayName = cached?.displayName;

  if (!displayName) {
    for (const heading of document.querySelectorAll<HTMLElement>(
      '[data-a-target="channel-info-content"] h1, .channel-info-content h1, main h1',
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
      `img.tw-image-avatar[alt="${channel}" i]`,
      `img[alt="${channel}" i][src*="jtvnw.net"]`,
    ];
    for (const img of document.querySelectorAll<HTMLImageElement>(selectors.join(', '))) {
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

  const profile: TwitchChannelProfile = {
    ...(avatar ? { avatar } : {}),
    ...(displayName ? { displayName } : {}),
  };
  if (
    (profile.avatar && profile.avatar !== cached?.avatar) ||
    (profile.displayName && profile.displayName !== cached?.displayName)
  ) {
    cacheProfile(channel, profile);
  }
  return profile;
}

api.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== api.runtime.id || message?.type !== 'counters') return;
  const channel = syncChannel();
  const subscribed = detectDomSubscribed(channel);
  const countdown = document.querySelector(
    ':is([data-a-target="video-player"], .video-player) [data-a-target="video-ad-countdown"]',
  );
  const adPlaying = Boolean(
    !subscribed && countdown?.textContent?.trim() && countdown.getClientRects().length,
  );
  const counters = { ...stats, kinds: { video: stats.blocked }, adPlaying, subscribed };
  const profile = readChannelProfile(channel);
  if (channel && !profile.avatar) {
    void fetchProfile(channel).then(() => {
      reply({ ...counters, ...readChannelProfile(channel) });
    });
    return true;
  }
  reply({ ...counters, ...profile });
});
