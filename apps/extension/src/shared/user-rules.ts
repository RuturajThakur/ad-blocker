// User element-hiding rules ("My filters"), created with the element picker.
//
// Stored in chrome.storage.local (not sync: rule lists can outgrow sync's
// 8 KB-per-item quota). Each rule hides one CSS selector on one site, keyed
// by eTLD+1 so it covers the site's subdomains, matching how pause works.
//
// The SW merges these into the CSS it injects (service-worker/cosmetics.ts)
// at match time rather than baking them into the persisted list bundle, so
// adding a rule doesn't trigger a full re-merge + re-validation of ~15k
// list selectors. Selectors are validated where they're created (the picker
// builds them from the live DOM; imports are checked in the options page).

export const USER_RULES_KEY = 'userCosmeticRules';

/** Upper bounds that keep a corrupt or hostile import from bloating every
 *  injected stylesheet. Generous for real use. */
export const MAX_USER_RULES = 2_000;
export const MAX_SELECTOR_LENGTH = 1_000;

export interface UserRule {
  /** eTLD+1 the rule applies to (and all its subdomains). */
  host: string;
  /** CSS selector to hide. */
  selector: string;
  /** ISO-8601 creation time; shown in the options page, used for sorting. */
  createdAt: string;
}

/** Structural check for one stored rule. */
export function isUserRule(v: unknown): v is UserRule {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.host === 'string' &&
    r.host.length > 0 &&
    typeof r.selector === 'string' &&
    r.selector.trim().length > 0 &&
    r.selector.length <= MAX_SELECTOR_LENGTH &&
    typeof r.createdAt === 'string'
  );
}

/** Keep only well-formed rules, dedupe by (host, selector), cap the count. */
export function sanitizeUserRules(raw: unknown): UserRule[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: UserRule[] = [];
  for (const v of raw) {
    if (!isUserRule(v)) continue;
    const rule: UserRule = {
      host: v.host.toLowerCase(),
      selector: v.selector.trim(),
      createdAt: v.createdAt,
    };
    const key = `${rule.host}\u0000${rule.selector}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(rule);
    if (out.length >= MAX_USER_RULES) break;
  }
  return out;
}

/** Add a rule; a duplicate (same host + selector) is a no-op. */
export function addUserRule(rules: readonly UserRule[], rule: UserRule): UserRule[] {
  return sanitizeUserRules([...rules, rule]);
}

/** Remove the rule with this host + selector, if present. */
export function removeUserRule(
  rules: readonly UserRule[],
  host: string,
  selector: string,
): UserRule[] {
  const h = host.toLowerCase();
  return rules.filter((r) => !(r.host === h && r.selector === selector));
}

/**
 * Selectors that apply to `hostname`: rules whose host equals the hostname
 * or is a parent domain of it (`example.com` covers `www.example.com`).
 */
export function selectorsForHostname(rules: readonly UserRule[], hostname: string): string[] {
  const h = hostname.toLowerCase();
  const out: string[] = [];
  for (const r of rules) {
    if (h === r.host || h.endsWith(`.${r.host}`)) out.push(r.selector);
  }
  return out;
}

/** Read and sanitize the stored rules. Rejects on a failed read (callers
 *  doing read-modify-write must not treat an error as "no rules"). */
export async function readUserRules(): Promise<UserRule[]> {
  const stored = await chrome.storage.local.get([USER_RULES_KEY]);
  return sanitizeUserRules(stored[USER_RULES_KEY]);
}
