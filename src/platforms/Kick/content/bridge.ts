import { extractKickChannelProfile, fetchKickChannel } from '../../../api/Kick/channel.ts';
import { createChannelProfiles, type ChannelProfile } from '../../../shared/channelProfiles.ts';
import {
  createSettingsWatcher,
  createTabTracker,
  reportTabBadge,
  serveStatus,
  watchNavigation,
} from '../../../shared/bridge.ts';
import { resolveLiveBlocking } from '../../../shared/live.ts';
import { asRecord } from '../../../shared/record.ts';
import { isActivity, sanitizeSavedSec } from '../../../shared/types.ts';
import { kickChannelFromUrl, normalizeKickChannelSlug, resolveKickAvatarUrl } from '../channel.ts';

const tracker = createTabTracker(
  () => kickChannelFromUrl(location.href),
  ({ blocked, state }, delta, savedSec) =>
    reportTabBadge({ blocked, delta, ...(savedSec > 0 ? { savedSec } : {}), state }),
);
const profiles = createChannelProfiles({
  current: () => tracker.current().channel,
  async load(channel) {
    const data = await fetchKickChannel(
      channel,
      AbortSignal.timeout(3_500),
      undefined,
      fetch,
      location.origin,
    );
    const profile = extractKickChannelProfile(data, channel);
    return profile?.channel === channel ? profile : undefined;
  },
  limit: 64,
  retryMs: 30_000,
});

tracker.report();

function syncChannel(): string | undefined {
  const channel = tracker.sync();
  void profiles.refresh();
  return channel;
}

const settingsWatcher = createSettingsWatcher(
  'kick',
  (settings, paused) => {
    syncChannel();
    const active = settings.platforms.kick;
    window.postMessage(
      {
        kickAdblockerSettings: {
          paused,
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
  },
  tracker.report,
);

watchNavigation(syncChannel, tracker.report);

window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== location.origin || !event.data) return;

  if (event.data.kickAdblockerGetSettings === true) {
    settingsWatcher.pushCached();
    return;
  }

  const incomingProfile = asRecord(event.data.kickAdblockerProfile);
  if (typeof incomingProfile?.channel === 'string') {
    const channel = normalizeKickChannelSlug(incomingProfile.channel);
    if (channel) {
      const avatar = resolveKickAvatarUrl(incomingProfile.avatar);
      const rawName =
        typeof incomingProfile.displayName === 'string' ? incomingProfile.displayName.trim() : '';
      const displayName = rawName.length > 0 && rawName.length <= 100 ? rawName : undefined;
      profiles.merge(channel, avatar, displayName);
    }
    return;
  }

  const adEvent = asRecord(event.data.kickAdblockerAdBlocked);
  if (adEvent && (adEvent.kind === 'endStream' || adEvent.kind === 'banners')) {
    if (adEvent.channel !== (syncChannel() ?? '')) return;
    tracker.count(
      adEvent.kind,
      adEvent.kind === 'endStream' ? sanitizeSavedSec(adEvent.savedSec) : 0,
    );
    return;
  }

  const activity = event.data.kickAdblockerActivity;
  if (!isActivity(activity)) return;
  const channel = syncChannel();
  if (channel && activity.id !== channel) return;
  tracker.record(activity);
});

function readKickChannelProfile(channel?: string): ChannelProfile {
  if (!channel) return {};

  const cached = profiles.get(channel);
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

  return profiles.merge(channel, avatar, displayName);
}

serveStatus(
  () => {
    const channel = syncChannel();
    const current = tracker.current();
    return {
      ...current,
      live: current.state === 'blocking' ? resolveLiveBlocking(current.live) : undefined,
      adPlaying: false,
      ...readKickChannelProfile(channel),
    };
  },
  settingsWatcher.hooked,
  profiles.refresh,
);
