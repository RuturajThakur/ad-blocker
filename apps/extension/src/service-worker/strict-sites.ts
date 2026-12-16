// Strict sites: for hosts the user opted in (toolbar popup), block every
// third-party script and close every tab the site opens to another site.
//
// For sites whose ad network rotates domains faster than any list can keep
// up. Scripts are handled by ONE dynamic DNR rule listing all strict hosts
// as initiators; tabs are handled by popup-blocker.ts, which asks
// `readStrictHosts`.

import { etldPlusOne } from '../shared/etld.js';
import {
  STRICT_HOSTS_KEY,
  STRICT_RULE_ID,
  STRICT_RULE_PRIORITY,
} from '../shared/messages.js';
import { readStrictHosts } from '../shared/prefs.js';

/** The DNR rule for these hosts, or none. */
export function strictRules(hosts: readonly string[]): chrome.declarativeNetRequest.Rule[] {
  if (hosts.length === 0) return [];
  return [
    {
      id: STRICT_RULE_ID,
      priority: STRICT_RULE_PRIORITY,
      action: { type: 'block' as chrome.declarativeNetRequest.RuleActionType },
      condition: {
        initiatorDomains: [...hosts],
        domainType: 'thirdParty' as chrome.declarativeNetRequest.DomainType,
        resourceTypes: ['script'] as chrome.declarativeNetRequest.ResourceType[],
      },
    },
  ];
}

// One queue for every read-modify-write, so quick toggles can't interleave.
let queue: Promise<unknown> = Promise.resolve();
function enqueue(job: () => Promise<void>): Promise<void> {
  const run = queue.catch(() => undefined).then(job);
  queue = run;
  return run;
}

async function applyRule(hosts: readonly string[]): Promise<void> {
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [STRICT_RULE_ID],
    addRules: strictRules(hosts),
  });
}

async function write(hosts: readonly string[]): Promise<void> {
  const clean = [
    ...new Set(hosts.map((h) => etldPlusOne(h.trim())).filter((h): h is string => h !== null)),
  ].sort();
  await chrome.storage.local.set({ [STRICT_HOSTS_KEY]: clean });
  await applyRule(clean);
}

export const reconcileStrictRule = (): Promise<void> =>
  enqueue(async () => applyRule(await readStrictHosts()));

export const replaceStrictHosts = (hosts: readonly string[]): Promise<void> =>
  enqueue(() => write(hosts));

export const toggleStrictHost = (host: string): Promise<void> =>
  enqueue(async () => {
    const hosts = await readStrictHosts();
    await write(hosts.includes(host) ? hosts.filter((h) => h !== host) : [...hosts, host]);
  });
