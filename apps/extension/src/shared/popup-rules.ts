// Popup rules (`$popup` filters): which URLs to close when a page opens
// them in a new tab or window.
//
// DNR can't tell a popup from an ordinary page load, so the compiler emits
// these in a separate list (`report.popup_rules`, same shape as DNR rules,
// no resource types) and the service worker matches them itself when a tab
// is opened by another page (see service-worker/popup-blocker.ts).
//
// Matching follows DNR semantics so the rules mean the same thing they
// would as DNR rules:
//   - `urlFilter`: `||` domain anchor, `|` start/end anchor, `*` wildcard,
//     `^` separator; case-insensitive unless `isUrlFilterCaseSensitive`.
//   - `regexFilter`: a regular expression, same case rule.
//   - `initiatorDomains` / `excludedInitiatorDomains`: the *opener* page's
//     host (or a parent domain of it).
//   - `domainType`: popup vs opener registrable domain.
//   - Highest priority wins; on a tie, allow beats block.

import { etldPlusOne } from './etld.js';
import type { SourceId } from './messages.js';

/** chrome.storage.local key prefix for auto-refreshed per-source popup rules. */
export const POPUP_RULES_PREFIX = 'popupRules:';
export const popupRulesStorageKey = (id: SourceId): string => `${POPUP_RULES_PREFIX}${id}`;
/** chrome.storage.local key: popup rules from the user's custom filters. */
export const CUSTOM_POPUP_KEY = 'customPopup';
/** Bundled asset path for one source's popup rules. */
export const popupRulesAssetPath = (id: SourceId): string => `assets/popup-${id}.json`;

export interface PopupRule {
  id: number;
  priority: number;
  action: { type: string };
  condition: {
    urlFilter?: string;
    regexFilter?: string;
    initiatorDomains?: string[];
    excludedInitiatorDomains?: string[];
    domainType?: 'firstParty' | 'thirdParty';
    isUrlFilterCaseSensitive?: boolean;
  };
}

export function isPopupRuleList(v: unknown): v is PopupRule[] {
  return (
    Array.isArray(v) &&
    v.every(
      (r) =>
        r !== null &&
        typeof r === 'object' &&
        typeof (r as PopupRule).priority === 'number' &&
        typeof (r as PopupRule).action?.type === 'string' &&
        typeof (r as PopupRule).condition === 'object' &&
        (r as PopupRule).condition !== null,
    )
  );
}

const SEPARATOR = '(?:[^A-Za-z0-9_.%-]|$)';
const DOMAIN_ANCHOR = '^[a-z][a-z0-9+.-]*:\\/\\/(?:[^\\/?#@]*@)?(?:[^\\/?#]*\\.)?';

/** DNR `urlFilter` → RegExp. Returns null for an empty filter. */
export function urlFilterToRegExp(filter: string, caseSensitive = false): RegExp | null {
  let f = filter;
  if (!f) return null;
  let prefix = '';
  let suffix = '';
  if (f.startsWith('||')) {
    prefix = DOMAIN_ANCHOR;
    f = f.slice(2);
  } else if (f.startsWith('|')) {
    prefix = '^';
    f = f.slice(1);
  }
  if (f.endsWith('|')) {
    suffix = '$';
    f = f.slice(0, -1);
  }
  let body = '';
  for (const ch of f) {
    if (ch === '*') body += '.*';
    else if (ch === '^') body += SEPARATOR;
    else body += ch.replace(/[.+?${}()[\]\\/|]/g, '\\$&');
  }
  return new RegExp(prefix + body + suffix, caseSensitive ? '' : 'i');
}

/** `host` is `domain` or a subdomain of it. */
function hostMatches(host: string, domain: string): boolean {
  const d = domain.toLowerCase();
  return host === d || host.endsWith(`.${d}`);
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/** Whether two URLs belong to different sites (registrable domains, or
 *  plain hosts for IPs / localhost). False if either can't be parsed. */
export function isCrossSite(a: string, b: string): boolean {
  const ha = hostOf(a);
  const hb = hostOf(b);
  if (!ha || !hb) return false;
  return (etldPlusOne(ha) ?? ha) !== (etldPlusOne(hb) ?? hb);
}

interface Compiled {
  rule: PopupRule;
  re: RegExp | null;
}

export class PopupMatcher {
  private readonly compiled: Compiled[];

  constructor(rules: readonly PopupRule[]) {
    this.compiled = [];
    for (const rule of rules) {
      const { urlFilter = '', regexFilter, isUrlFilterCaseSensitive } = rule.condition;
      const caseSensitive = isUrlFilterCaseSensitive === true;
      let re: RegExp | null = null;
      try {
        re = regexFilter
          ? new RegExp(regexFilter, caseSensitive ? '' : 'i')
          : urlFilterToRegExp(urlFilter, caseSensitive);
      } catch {
        continue; // unparseable pattern: skip rather than throw for all rules
      }
      this.compiled.push({ rule, re });
    }
  }

  get size(): number {
    return this.compiled.length;
  }

  /**
   * Decide a popup: `'block'` (close it), `'allow'` (an exception matched),
   * or `null` (no rule applies). `openerUrl` is the page that opened it;
   * when unknown, rules that depend on the opener don't match.
   */
  match(url: string, openerUrl: string | null): 'block' | 'allow' | null {
    const host = hostOf(url);
    if (!host) return null;
    const openerHost = openerUrl ? hostOf(openerUrl) : null;
    let best: PopupRule | null = null;
    for (const { rule, re } of this.compiled) {
      if (re && !re.test(url)) continue;
      if (!this.contextMatches(rule, host, openerHost)) continue;
      if (
        !best ||
        rule.priority > best.priority ||
        (rule.priority === best.priority && rule.action.type === 'allow')
      ) {
        best = rule;
      }
    }
    if (!best) return null;
    return best.action.type === 'allow' ? 'allow' : 'block';
  }

  private contextMatches(rule: PopupRule, host: string, openerHost: string | null): boolean {
    const c = rule.condition;
    if (c.initiatorDomains?.length) {
      if (!openerHost || !c.initiatorDomains.some((d) => hostMatches(openerHost, d))) return false;
    }
    if (c.excludedInitiatorDomains?.length && openerHost) {
      if (c.excludedInitiatorDomains.some((d) => hostMatches(openerHost, d))) return false;
    }
    if (c.domainType) {
      if (!openerHost) return false;
      const thirdParty = (etldPlusOne(host) ?? host) !== (etldPlusOne(openerHost) ?? openerHost);
      if ((c.domainType === 'thirdParty') !== thirdParty) return false;
    }
    return true;
  }
}
