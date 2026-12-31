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
  const after = activeFilters(settings, id, key);
  if (!after.length) return [];
  const sameList = key !== undefined && allowList(opened, id) === allowList(settings, id);
  const before = activeFilters(opened, id, sameList ? undefined : key);
  return after.filter((option) => !before.some((old) => old.id === option.id));
}

function hasRemovedException(opened: Settings, settings: Settings, id: PlatformId): boolean {
  const before = allowList(opened, id);
  const after = allowList(settings, id);
  if (!before?.length || before === after) return false;
  // Settings contain unique keys. Common edits remove a key or append to the list.
  if (!after || before.length > after.length) return true;
  const first = before.findIndex((key, i) => key !== after[i]);
  if (first === -1) return false;
  if (!after.includes(before[first]!)) return true;
  const allowed = new Set(after);
  return before.some((key) => !allowed.has(key));
}

type FiltersByKey = Map<string | undefined, PlatformOption[]>;

function setTabFilters(
  opened: Settings,
  settings: Settings,
  id: PlatformId,
  byKey: FiltersByKey,
): void {
  if (byKey.size <= 1) {
    for (const key of byKey.keys()) byKey.set(key, addedFilters(opened, settings, id, key));
    return;
  }

  const added = addedFilters(opened, settings, id);
  for (const key of byKey.keys()) byKey.set(key, added);

  // A former exception starts every active filter. A current exception always wins.
  const before = allowList(opened, id);
  const after = allowList(settings, id);
  if (before?.length && before !== after) {
    const all = activeFilters(settings, id);
    if (!all.length) return;
    for (const key of before) if (byKey.has(key)) byKey.set(key, all);
  }
  for (const key of after ?? []) if (byKey.has(key)) byKey.set(key, []);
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
  const sites = new Map<PlatformId, FiltersByKey>();
  for (const { id } of PLATFORMS) {
    if (addedFilters(opened, settings, id).length || hasRemovedException(opened, settings, id)) {
      sites.set(id, new Map());
    }
  }
  if (!sites.size) return;

  const pages = [];
  for (const { id, url, discarded } of await query()) {
    if (id === undefined || discarded || !url) continue;
    const platform = platformFromUrl(url);
    if (!platform) continue;
    const byKey = sites.get(platform);
    if (!byKey) continue;
    const current = id === active.id && url === active.url;
    const channel = channelFromUrl(platform, url);
    const key = allowListKey(platform, channel, current ? active.creatorId : undefined);
    byKey.set(key, []);
    pages.push({ id, url, platform, current, channel, key, byKey });
  }
  for (const [id, byKey] of sites) setTabFilters(opened, settings, id, byKey);

  const targets = await Promise.all(
    pages.map(async ({ id, url, platform, current, channel, key, byKey }) => {
      const filters = byKey.get(key)!;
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
