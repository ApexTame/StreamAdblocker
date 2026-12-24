import { api } from '../shared/api.ts';

const TAB_RULE_ID = 1;
// Above the static block rules, so a listed tab loads its ad requests normally.
const TAB_RULE_PRIORITY = 2;

let allowedTabs: Set<number> | undefined;
let queue = Promise.resolve();

async function readAllowedTabs(): Promise<Set<number>> {
  const rules = await api.declarativeNetRequest.getSessionRules();
  return new Set(rules.find((rule) => rule.id === TAB_RULE_ID)?.condition.tabIds);
}

/** Lets one tab bypass the ad request rules while its channel is allowed. */
export function setTabRequestsAllowed(tabId: number, allowed: boolean): Promise<void> {
  const task = queue.then(async () => {
    allowedTabs ??= await readAllowedTabs();
    if (allowedTabs.has(tabId) === allowed) return;

    const open = new Set((await api.tabs.query({})).map((tab) => tab.id));
    const next = new Set([...allowedTabs].filter((id) => open.has(id)));
    if (allowed) next.add(tabId);
    else next.delete(tabId);

    await api.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [TAB_RULE_ID],
      addRules: next.size
        ? [
            {
              id: TAB_RULE_ID,
              priority: TAB_RULE_PRIORITY,
              action: { type: 'allow' },
              condition: { tabIds: [...next] },
            },
          ]
        : [],
    });
    allowedTabs = next;
  });
  queue = task.catch(() => {});
  return task;
}
