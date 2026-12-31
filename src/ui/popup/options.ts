import { isYouTubeCreatorId } from '../../platforms/YouTube/channel.ts';
import type { PlatformId } from '../../shared/platforms.ts';
import type { AllowListIndex, Settings } from '../../shared/settings.ts';
import type { AdKind } from '../../shared/types.ts';
import type { IconName } from '../elements/Icon.tsx';

export type PopupChange =
  | { type: 'toggle'; platform: PlatformId; option: string; checked: boolean }
  | { type: 'blocking'; platform: PlatformId | 'all'; on: boolean }
  | { type: 'channel'; platform: PlatformId; key: string; allowed: boolean }
  | { type: 'pause'; platform: PlatformId; until: number };

export interface PlatformOption {
  id: string;
  icon: IconName;
  label: string;
  checked: boolean;
  /** What the switch blocks, as far as the page counts it. */
  kind?: AdKind;
  disabled?: boolean;
  /** A notification applies to open tabs without a reload. */
  notice?: boolean;
  /** The site settles the ads when playback starts, so a running stream keeps them. */
  fromStart?: boolean;
  /** Needs no page script, and the styles can be added to an open page. */
  stylesOnly?: boolean;
  set: (on: boolean) => Settings;
}

function twitchOptions(settings: Settings): PlatformOption[] {
  return [
    {
      id: 'stream',
      icon: 'video',
      label: 'Video ads',
      kind: 'video',
      checked: settings.stream,
      set: (stream) => ({ ...settings, stream }),
    },
    {
      id: 'display',
      icon: 'banner',
      label: 'Banners & overlays',
      stylesOnly: true,
      checked: settings.display,
      set: (display) => ({ ...settings, display }),
    },
    {
      id: 'indicator',
      icon: 'notice',
      label: 'Notification',
      checked: settings.indicator,
      disabled: !settings.stream,
      notice: true,
      set: (indicator) => ({ ...settings, indicator }),
    },
  ];
}

function kickOptions(settings: Settings): PlatformOption[] {
  const { kick } = settings;
  return [
    {
      id: 'kick-live',
      icon: 'live',
      label: 'Live ads',
      kind: 'live',
      fromStart: true,
      checked: kick.live,
      set: (live) => ({ ...settings, kick: { ...kick, live } }),
    },
    {
      id: 'kick-vod',
      icon: 'vod',
      label: 'VOD ads',
      kind: 'vod',
      fromStart: true,
      checked: kick.vod,
      set: (vod) => ({ ...settings, kick: { ...kick, vod } }),
    },
    {
      id: 'kick-end-stream',
      icon: 'endStream',
      label: 'End-of-stream ads',
      kind: 'endStream',
      checked: kick.endStream,
      set: (endStream) => ({ ...settings, kick: { ...kick, endStream } }),
    },
    {
      id: 'kick-banners',
      icon: 'banner',
      label: 'Banners',
      kind: 'banners',
      checked: kick.banners,
      set: (banners) => ({ ...settings, kick: { ...kick, banners } }),
    },
    {
      id: 'kick-indicator',
      icon: 'notice',
      label: 'Notification',
      checked: kick.indicator,
      disabled: !kick.live && !kick.vod,
      notice: true,
      set: (indicator) => ({ ...settings, kick: { ...kick, indicator } }),
    },
  ];
}

function peacockOptions(settings: Settings): PlatformOption[] {
  const { peacock } = settings;
  return [
    {
      id: 'peacock-vod',
      icon: 'movies',
      label: 'Shows & movies',
      kind: 'vod',
      fromStart: true,
      checked: peacock.vod,
      set: (vod) => ({ ...settings, peacock: { ...peacock, vod } }),
    },
    {
      id: 'peacock-live',
      icon: 'live',
      label: 'Live & sports',
      kind: 'live',
      fromStart: true,
      checked: peacock.live,
      set: (live) => ({ ...settings, peacock: { ...peacock, live } }),
    },
    {
      id: 'peacock-indicator',
      icon: 'notice',
      label: 'Notification',
      checked: peacock.indicator,
      disabled: !peacock.vod && !peacock.live,
      notice: true,
      set: (indicator) => ({ ...settings, peacock: { ...peacock, indicator } }),
    },
  ];
}

function youtubeOptions(settings: Settings): PlatformOption[] {
  const { youtube } = settings;
  return [
    {
      id: 'youtube-video',
      icon: 'video',
      label: 'Videos & Shorts',
      kind: 'video',
      checked: youtube.video,
      set: (video) => ({ ...settings, youtube: { ...youtube, video } }),
    },
    {
      id: 'youtube-banners',
      icon: 'feed',
      label: 'Feed & page ads',
      kind: 'banners',
      checked: youtube.banners,
      set: (banners) => ({ ...settings, youtube: { ...youtube, banners } }),
    },
    {
      id: 'youtube-indicator',
      icon: 'notice',
      label: 'Notification',
      checked: youtube.indicator,
      disabled: !youtube.video && !youtube.banners,
      notice: true,
      set: (indicator) => ({ ...settings, youtube: { ...youtube, indicator } }),
    },
  ];
}

const builders: Record<PlatformId, (settings: Settings) => PlatformOption[]> = {
  twitch: twitchOptions,
  kick: kickOptions,
  peacock: peacockOptions,
  youtube: youtubeOptions,
};

export function platformOptions(settings: Settings, id: PlatformId): PlatformOption[] {
  return builders[id](settings);
}

export function setPlatformEnabled(settings: Settings, id: PlatformId, on: boolean): Settings {
  return { ...settings, platforms: { ...settings.platforms, [id]: on } };
}

/** Whether anything on the platform is being blocked. */
export function isPlatformBlocking(
  settings: Settings,
  id: PlatformId,
  includeStyles = true,
): boolean {
  return (
    settings.platforms[id] &&
    platformOptions(settings, id).some(
      ({ checked, notice, stylesOnly }) => checked && !notice && (includeStyles || !stylesOnly),
    )
  );
}

export function allowList(settings: Settings, id: PlatformId): string[] | undefined {
  if (id === 'twitch') return settings.whitelist;
  if (id === 'kick') return settings.kick.whitelist;
  if (id === 'youtube') return settings.youtube.whitelist;
  return undefined;
}

/** What the allow list stores for this tab, or undefined while it cannot be allowed. */
export function allowListKey(
  id: PlatformId,
  channel: string | undefined,
  creatorId: unknown,
): string | undefined {
  if (!channel || id === 'peacock') return undefined;
  if (id === 'youtube') return isYouTubeCreatorId(creatorId) ? creatorId : undefined;
  return channel;
}

export function isChannelAllowed(
  settings: Settings,
  id: PlatformId,
  channel: string | undefined,
  index?: AllowListIndex,
): boolean {
  const list = allowList(settings, id);
  if (!channel || !list?.length) return false;
  return index?.get(list)?.has(channel) ?? list.includes(channel);
}

export function setChannelAllowed(
  settings: Settings,
  id: PlatformId,
  channel: string,
  allowed: boolean,
): Settings {
  const current = allowList(settings, id);
  if (!current) return settings;
  const rest = current.filter((name) => name !== channel);
  const whitelist = allowed ? [...rest, channel] : rest;
  if (id === 'kick') return { ...settings, kick: { ...settings.kick, whitelist } };
  if (id === 'youtube') return { ...settings, youtube: { ...settings.youtube, whitelist } };
  return { ...settings, whitelist };
}
