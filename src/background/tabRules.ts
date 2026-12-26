import { api } from '../shared/api.ts';
import { parsePausedUntil, UNTIL_RESUMED } from '../shared/pause.ts';
import type { Settings } from '../shared/settings.ts';

const sites = {
  youtube: { id: 1, condition: { initiatorDomains: ['youtube.com', 'youtube-nocookie.com'] } },
  twitch: {
    id: 2,
    // Twitch display filtering stays independent of the video allow list.
    condition: { initiatorDomains: ['twitch.tv'], requestDomains: ['edge.ads.twitch.tv'] },
  },
};
const PAUSE_RULE_ID = 3;
export const RESUME_ALARM = 'resume-request-blocking';

async function replaceAllowance(
  id: number,
  condition?: chrome.declarativeNetRequest.RuleCondition,
) {
  await api.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [id],
    addRules: condition ? [{ id, priority: 2, action: { type: 'allow' }, condition }] : [],
  });
}

// An embed can be the only player in a tab. Its site pause must work without a top-frame bridge.
export async function applyRequestPauses({ pausedUntil }: Settings): Promise<void> {
  const initiatorDomains: string[] = [];
  let next = UNTIL_RESUMED;
  for (const site of ['twitch', 'youtube'] as const) {
    const until = parsePausedUntil(pausedUntil[site]);
    if (!until) continue;
    initiatorDomains.push(...sites[site].condition.initiatorDomains);
    next = Math.min(next, until);
  }

  // A service worker can sleep past expiry even when no matching document is open.
  if (next === UNTIL_RESUMED) await api.alarms.clear(RESUME_ALARM);
  else await api.alarms.create(RESUME_ALARM, { when: next });
  await replaceAllowance(PAUSE_RULE_ID, initiatorDomains.length ? { initiatorDomains } : undefined);
}

let queue = Promise.resolve();

interface Owner {
  tabId: number;
  frameId: number;
  documentId: string | undefined;
}

export function setChannelRequestsAllowed(
  site: keyof typeof sites,
  owner: Owner,
  allowed: boolean,
  leaving: boolean,
): Promise<void> {
  const task = queue.then(async () => {
    const { id, condition } = sites[site];
    const { tabId, frameId, documentId } = owner;
    const rules = await api.declarativeNetRequest.getSessionRules();
    const tabs = new Set(rules.find((rule) => rule.id === id)?.condition.tabIds);
    if (!allowed && !tabs.has(tabId)) return;
    if (allowed && tabs.size && !tabs.has(tabId)) {
      const open = new Set((await api.tabs.query({})).map((tab) => tab.id));
      for (const tab of tabs) if (!open.has(tab)) tabs.delete(tab);
    }

    // DNR has no frame selector. Remember only browser IDs so one embed leaving cannot
    // revoke another's exception, even after the background worker has gone to sleep.
    const key = site + 'RequestOwners';
    const previous = (await api.storage.session.get(key))[key] as Owner[] | undefined;
    const owners = (previous ?? []).filter((entry) => {
      if (entry.tabId !== tabId) return tabs.has(entry.tabId);
      // Chromium can move the departing top document to a different frame before pagehide.
      if (leaving) {
        return documentId ? entry.documentId !== documentId : entry.frameId !== frameId;
      }
      return frameId !== 0 && entry.frameId !== 0 && entry.frameId !== frameId;
    });
    if (allowed) owners.push(owner);
    await api.storage.session.set({ [key]: owners });

    const needed = owners.some((entry) => entry.tabId === tabId);
    if (needed === tabs.has(tabId)) return;
    if (needed) tabs.add(tabId);
    else tabs.delete(tabId);
    await replaceAllowance(id, tabs.size ? { ...condition, tabIds: [...tabs] } : undefined);
  });
  queue = task.catch(() => {});
  return task;
}
