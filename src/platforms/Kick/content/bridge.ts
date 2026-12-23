import { extractKickChannelProfile, fetchKickChannel } from '../../../api/Kick/channel.ts';
import { api } from '../../../shared/api.ts';
import { setBounded } from '../../../shared/bounded.ts';
import {
  createIdleTimer,
  createSettingsWatcher,
  reportTabBadge,
  watchNavigation,
} from '../../../shared/bridge.ts';
import { isActivity, type BlockSource } from '../../../shared/types.ts';
import { kickChannelFromUrl, normalizeKickChannelSlug, resolveKickAvatarUrl } from '../channel.ts';

interface KickCachedProfile {
  avatar?: string;
  displayName?: string;
}

interface KickChannelStats {
  channel: string | undefined;
  state: 'ready' | 'blocking';
  source: BlockSource | undefined;
  blocked: number;
}

const fresh = (channel?: string): KickChannelStats => ({
  channel,
  state: 'ready',
  source: undefined,
  blocked: 0,
});

let stats: KickChannelStats = fresh(kickChannelFromUrl(location.href));
const channelProfiles = new Map<string, KickCachedProfile>();
const profileRequests = new Map<string, Promise<KickCachedProfile | undefined>>();

const reportBadge = (delta = 0) =>
  reportTabBadge({ blocked: stats.blocked, delta, state: stats.state });

const idle = createIdleTimer(6_000, () => {
  if (stats.state !== 'ready') {
    stats.state = 'ready';
    stats.source = undefined;
    reportBadge(0);
  }
});

function cacheProfile(channel: string, profile: KickCachedProfile): KickCachedProfile {
  const prev = channelProfiles.get(channel);
  const avatar = profile.avatar ?? prev?.avatar;
  const displayName = profile.displayName ?? prev?.displayName;
  const merged: KickCachedProfile = {
    ...(avatar ? { avatar } : {}),
    ...(displayName ? { displayName } : {}),
  };
  if (merged.avatar || merged.displayName) {
    setBounded(channelProfiles, channel, merged, 64, stats.channel);
  }
  return merged;
}

function fetchProfile(channel: string): Promise<KickCachedProfile | undefined> {
  const cached = channelProfiles.get(channel);
  if (cached?.avatar && cached.displayName) return Promise.resolve(cached);

  const pending = profileRequests.get(channel);
  if (pending) return pending;

  const request = fetchKickChannel(
    channel,
    AbortSignal.timeout(3_500),
    undefined,
    fetch,
    location.origin,
  )
    .then((data) => {
      const extracted = extractKickChannelProfile(data, channel);
      if (!extracted) return undefined;
      return cacheProfile(channel, extracted);
    })
    .catch(() => undefined)
    .finally(() => {
      profileRequests.delete(channel);
    });

  profileRequests.set(channel, request);
  return request;
}

reportBadge(0);

function syncChannel(): string | undefined {
  const channel = kickChannelFromUrl(location.href);
  if (stats.channel !== channel) {
    idle.cancel();
    stats = fresh(channel);
    reportBadge(0);
  }
  if (channel && !channelProfiles.get(channel)?.avatar) {
    void fetchProfile(channel);
  }
  return channel;
}

const settingsWatcher = createSettingsWatcher((settings) => {
  syncChannel();
  const active = settings.platforms.kick;
  window.postMessage(
    {
      kickAdblockerSettings: {
        live: active && settings.kick.live,
        vod: active && settings.kick.vod,
        endStream: active && settings.kick.endStream,
        banners: active && settings.kick.banners,
        indicator: active && settings.kick.indicator,
        whitelist: settings.kick.whitelist,
      },
    },
    location.origin,
  );
});

watchNavigation(syncChannel, reportBadge);

window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== location.origin || !event.data) return;

  if (event.data.kickAdblockerGetSettings === true) {
    settingsWatcher.pushCached();
    return;
  }

  const incomingProfile = event.data.kickAdblockerProfile as
    { channel?: unknown; avatar?: unknown; displayName?: unknown } | undefined;
  if (
    incomingProfile &&
    typeof incomingProfile === 'object' &&
    typeof incomingProfile.channel === 'string'
  ) {
    const channel = normalizeKickChannelSlug(incomingProfile.channel);
    if (channel) {
      const avatar = resolveKickAvatarUrl(incomingProfile.avatar);
      const rawName =
        typeof incomingProfile.displayName === 'string' ? incomingProfile.displayName.trim() : '';
      const displayName = rawName.length > 0 && rawName.length <= 100 ? rawName : undefined;
      cacheProfile(channel, {
        ...(avatar ? { avatar } : {}),
        ...(displayName ? { displayName } : {}),
      });
    }
    return;
  }

  const adEvent = event.data.kickAdblockerAdBlocked as { kind?: unknown } | undefined;
  if (adEvent && (adEvent.kind === 'endStream' || adEvent.kind === 'banners')) {
    syncChannel();
    stats.blocked += 1;
    reportBadge(1);
    return;
  }

  const activity = event.data.kickAdblockerActivity;
  if (!isActivity(activity)) return;
  const channel = syncChannel();
  if (channel && activity.id !== channel) return;

  if (activity.state === 'blocking') {
    stats.blocked += 1;
    stats.state = 'blocking';
    stats.source = activity.source;
    reportBadge(1);
    idle.arm();
  } else {
    idle.cancel();
    const changed = stats.state !== 'ready';
    stats.state = 'ready';
    stats.source = undefined;
    if (changed) reportBadge(0);
  }
});

function readKickChannelProfile(channel?: string): KickCachedProfile {
  if (!channel) return {};

  const cached = channelProfiles.get(channel);
  let avatar = cached?.avatar;
  let displayName = cached?.displayName;

  if (!displayName) {
    for (const heading of document.querySelectorAll<HTMLElement>(
      '#channel-username, [data-testid="channel-username"], main h1',
    )) {
      const text = heading.textContent?.trim();
      if (text && normalizeKickChannelSlug(text) === channel) {
        displayName = text;
        break;
      }
    }
  }

  if (!avatar) {
    const nameMatches = new Set([channel]);
    if (displayName) nameMatches.add(displayName.toLowerCase());

    // Prefer channel-header avatars in main content (excluding recommended sidebar cards).
    for (const img of document.querySelectorAll<HTMLImageElement>(
      'main img[src*="/profile_image/"], #channel-content img[src*="/profile_image/"]',
    )) {
      if (img.closest('aside, nav')) continue;
      const alt = img.alt?.trim().toLowerCase();
      const resolved = resolveKickAvatarUrl(img.src);
      if (resolved && (!alt || nameMatches.has(alt) || normalizeKickChannelSlug(alt) === channel)) {
        avatar = resolved;
        break;
      }
    }
  }

  if (!avatar) {
    const escaped = CSS.escape(channel);
    const candidates = document.querySelectorAll<HTMLImageElement>(
      [
        `a[href="/${escaped}" i] img`,
        `img[alt="${escaped}" i]`,
        ...(displayName ? [`img[alt="${CSS.escape(displayName)}" i]`] : []),
      ].join(', '),
    );
    for (const img of candidates) {
      const resolved = resolveKickAvatarUrl(img.src);
      if (
        resolved &&
        (resolved.includes('/profile_image/') || resolved.includes('/images/user/'))
      ) {
        avatar = resolved;
        break;
      }
    }
  }

  if (!avatar) {
    const ogUrl = document
      .querySelector<HTMLMetaElement>('meta[property="og:url"]')
      ?.content?.toLowerCase();
    const ogImage = document.querySelector<HTMLMetaElement>('meta[property="og:image"]')?.content;
    const ogMatchesChannel = !ogUrl || ogUrl.endsWith(`/${channel}`);
    const resolved = ogImage ? resolveKickAvatarUrl(ogImage) : undefined;
    if (resolved && ogMatchesChannel && resolved.includes('/images/user/')) {
      avatar = resolved;
    }
  }

  const profile: KickCachedProfile = {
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
  const profile = readKickChannelProfile(channel);
  if (channel && !profile.avatar) {
    void fetchProfile(channel).then(() => {
      reply({ ...stats, backups: 0, adPlaying: false, ...readKickChannelProfile(channel) });
    });
    return true;
  }
  reply({ ...stats, backups: 0, adPlaying: false, ...profile });
});
