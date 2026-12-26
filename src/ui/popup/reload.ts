import { getKickRoute } from '../../platforms/Kick/channel.ts';
import { channelFromUrl, platformFromUrl } from '../../platforms/urls.ts';
import { api } from '../../shared/api.ts';
import { PLATFORMS, type PlatformId } from '../../shared/platforms.ts';
import type { Settings } from '../../shared/settings.ts';
import {
  allowList,
  allowListKey,
  isChannelAllowed,
  platformOptions,
  type PlatformOption,
} from './options.ts';
import { readPause } from './pause.ts';

export interface ReloadTarget {
  platform: PlatformId | 'all';
  pages: Map<number, string>;
}

const ANSWER_MS = 500;

function activeFilters(settings: Settings, id: PlatformId, key?: string): PlatformOption[] {
  if (!settings.platforms[id] || readPause(settings, id) || isChannelAllowed(settings, id, key))
    return [];
  return platformOptions(settings, id).filter(({ checked, notice }) => checked && !notice);
}

/** The filters that started to block. Everything that stops blocking does so at once. */
export function addedFilters(
  opened: Settings,
  settings: Settings,
  id: PlatformId,
  key?: string,
): PlatformOption[] {
  const before = new Set(activeFilters(opened, id, key).map((option) => option.id));
  return activeFilters(settings, id, key).filter((option) => !before.has(option.id));
}

async function lacksScripts(tabId: number, needsHooks: boolean): Promise<boolean> {
  const answer = api.tabs.sendMessage(tabId, { type: 'hooked' }, { frameId: 0 }).then(
    (hooked) => needsHooks && hooked !== true,
    () => true,
  );
  // A tab too busy to answer has a script that will.
  let timer: ReturnType<typeof setTimeout>;
  const busy = new Promise<boolean>((resolve) => {
    timer = setTimeout(resolve, ANSWER_MS, false);
  });
  return Promise.race([answer, busy]).finally(() => clearTimeout(timer));
}

function needsRestart(platform: PlatformId, url: string, filters: PlatformOption[]): boolean {
  if (!filters.some(({ fromStart }) => fromStart)) return false;
  if (platform !== 'kick') return true;
  const { pathname, search, hostname } = new URL(url);
  const { kind } = getKickRoute(pathname, search, hostname);
  if (kind === 'vod') return filters.some((option) => option.kind === 'vod');
  return (
    (kind === 'channel' || kind === 'event') && filters.some((option) => option.kind === 'live')
  );
}

interface ReloadContext {
  id: number | undefined;
  url: string | undefined;
  creatorId?: string | undefined;
}

type OpenTab = Pick<chrome.tabs.Tab, 'id' | 'url' | 'discarded'>;

export async function findReloadTarget(
  opened: Settings,
  settings: Settings,
  active: ReloadContext,
  query = (): Promise<OpenTab[]> => api.tabs.query({}),
  probe = lacksScripts,
): Promise<ReloadTarget | undefined> {
  const sitesToCheck = PLATFORMS.filter(({ id }) => {
    if (addedFilters(opened, settings, id).length) return true;
    const before = allowList(opened, id);
    const after = allowList(settings, id);
    if (!before?.length || before === after) return false;
    const allowed = new Set(after);
    return before.some((key) => !allowed.has(key));
  });
  if (!sitesToCheck.length) return;

  const pages = await query();
  const targets = await Promise.all(
    pages.map(async ({ id, url, discarded }) => {
      if (id === undefined || discarded || !url) return;
      const platform = platformFromUrl(url);
      if (!platform || !sitesToCheck.some((site) => site.id === platform)) return;
      const current = id === active.id && url === active.url;
      const channel = channelFromUrl(platform, url);
      const key = allowListKey(platform, channel, current ? active.creatorId : undefined);
      const filters = addedFilters(opened, settings, platform, key);
      if (!filters.length) return;
      if (!channel || !needsRestart(platform, url, filters)) {
        const needsHooks = filters.some(({ stylesOnly }) => !stylesOnly);
        if (!(await probe(id, needsHooks))) return;
      }
      return { platform, id, url, current };
    }),
  );
  const affected = targets.filter((tab) => tab !== undefined);
  const [first] = affected;
  if (!first) return;
  const current = affected.find((tab) => tab.current);
  const multiple = affected.some((tab) => tab.platform !== first.platform);
  return {
    platform: current?.platform ?? (multiple ? 'all' : first.platform),
    pages: new Map(affected.map(({ id, url }) => [id, url])),
  };
}
