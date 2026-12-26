import { channelFromUrl, platformFromUrl } from '../../platforms/urls.ts';
import { api } from '../../shared/api.ts';
import { PLATFORMS, type PlatformId } from '../../shared/platforms.ts';
import type { Settings } from '../../shared/settings.ts';
import { platformOptions, type PlatformOption } from './options.ts';
import { readPause } from './pause.ts';
import { isBlockingHere, type PowerTab } from './power.ts';

/** Whose pages have to be loaded again before a change applies to them. */
export type ReloadTarget = PlatformId | 'all';

interface OpenPage {
  id: number;
  channel: string | undefined;
}

const ANSWER_MS = 500;

function activeFilters(settings: Settings, id: PlatformId, tab?: PowerTab): PlatformOption[] {
  const on = tab?.platform === id ? isBlockingHere(settings, tab) : settings.platforms[id];
  if (!on || readPause(settings, id) > 0) return [];
  return platformOptions(settings, id).filter(({ checked, notice }) => checked && !notice);
}

/** The filters that started to block. Everything that stops blocking does so at once. */
export function addedFilters(
  opened: Settings,
  settings: Settings,
  id: PlatformId,
  tab?: PowerTab,
): PlatformOption[] {
  const before = new Set(activeFilters(opened, id, tab).map((option) => option.id));
  return activeFilters(settings, id, tab).filter((option) => !before.has(option.id));
}

/** Pages opened while a site was off, or before the extension was installed, lack its scripts. */
async function lacksScripts(tabId: number, needsHooks: boolean): Promise<boolean> {
  const answer: Promise<boolean> = api.tabs
    .sendMessage(tabId, { type: 'hooked' }, { frameId: 0 })
    .then(
      (hooked) => needsHooks && hooked !== true,
      () => true,
    );
  // A tab too busy to answer has a script that will.
  const busy = new Promise<boolean>((resolve) => setTimeout(resolve, ANSWER_MS, false));
  return Promise.race([answer, busy]);
}

async function needsReload(filters: PlatformOption[], pages: OpenPage[]): Promise<boolean> {
  if (filters.some(({ fromStart }) => fromStart) && pages.some(({ channel }) => channel)) {
    return true;
  }
  const needsHooks = filters.some(({ stylesOnly }) => !stylesOnly);
  const lacking = await Promise.all(pages.map(({ id }) => lacksScripts(id, needsHooks)));
  return lacking.includes(true);
}

/** Which open pages, if any, only follow the changes since the popup opened after a reload. */
export async function findReloadTarget(
  opened: Settings,
  settings: Settings,
  tab?: PowerTab & { id: number },
): Promise<ReloadTarget | undefined> {
  const added = PLATFORMS.map(({ id }) => ({
    id,
    filters: addedFilters(opened, settings, id, tab),
  })).filter(({ filters }) => filters.length > 0);
  if (added.length === 0) return undefined;

  const openTabs = await api.tabs.query({});
  const targets: PlatformId[] = [];
  for (const { id, filters } of added) {
    const pages =
      tab?.platform === id
        ? [tab]
        : openTabs.flatMap(({ id: tabId, url = '', discarded }) =>
            tabId !== undefined && !discarded && platformFromUrl(url) === id
              ? [{ id: tabId, channel: channelFromUrl(id, url) }]
              : [],
          );
    if (await needsReload(filters, pages)) targets.push(id);
  }
  if (tab && targets.includes(tab.platform)) return tab.platform;
  return targets.length > 1 ? 'all' : targets[0];
}
