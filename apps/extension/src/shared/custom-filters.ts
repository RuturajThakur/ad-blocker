// Custom filter rules ("My filters" → Custom rules): user-written rules in
// standard filter-list syntax, compiled in the SW with the same wasm
// compiler the bundled lists use.
//
//   - Network rules (`||ads.example^`, `@@||site.com^$script`) become DNR
//     *dynamic* rules in a reserved id range.
//   - Cosmetic rules (`example.com##.banner`, `##.sponsored`,
//     `example.com#@#.ad`) become a small cosmetic bundle the SW applies at
//     match time, after the list selectors. Their exceptions can also
//     un-hide list selectors on that site.

/** chrome.storage.local key: the raw rule text, exactly as typed. */
export const CUSTOM_FILTERS_KEY = 'customFilters';
/** chrome.storage.local key: the compiled cosmetic bundle. */
export const CUSTOM_COSMETIC_KEY = 'customCosmetic';
/** chrome.storage.local key: outcome of the last compile, for the UI. */
export const CUSTOM_STATUS_KEY = 'customFiltersStatus';

/** Text size limit — far beyond hand-written use, small enough that a
 *  pasted list can't blow up storage or compile time. */
export const MAX_CUSTOM_FILTERS_CHARS = 200_000;

/**
 * Dynamic-rule id range for custom network rules. Disjoint from the pause
 * rule range (100,000–199,999). Chrome 120 allows 5,000 dynamic rules
 * in total; 4,000 leaves room for the pause rule and future features.
 */
export const CUSTOM_RULE_ID_BASE = 200_000;
export const CUSTOM_RULE_ID_MAX = 299_999;
export const MAX_CUSTOM_NETWORK_RULES = 4_000;

export interface CustomFiltersStatus {
  /** ISO time of this compile. */
  at: string;
  /** Network rules installed as dynamic rules. */
  networkRules: number;
  /** Element-hiding rules (hide + exceptions) now active. */
  cosmeticRules: number;
  /** Network rules dropped because they exceeded the cap. */
  truncated: number;
  /** Per-line compiler notes (unsupported options, etc.). */
  diagnostics: { line: number; message: string }[];
  /** Set when nothing could be applied (e.g. Chrome rejected a rule). */
  error?: string;
}

/** Minimal shape of a compiler-emitted DNR rule. */
export interface CompiledDnrRule {
  id: number;
  priority: number;
  action: Record<string, unknown>;
  condition: Record<string, unknown>;
}

/**
 * Re-number compiled rules into our dynamic id range and apply the cap.
 * The compiler numbers from 1 per compile; dynamic rules share one id
 * space with the pause rule, so we must move them into our own range.
 */
export function toDynamicRules(
  rules: readonly CompiledDnrRule[],
  base = CUSTOM_RULE_ID_BASE,
  cap = MAX_CUSTOM_NETWORK_RULES,
): { rules: CompiledDnrRule[]; truncated: number } {
  const kept = rules.slice(0, cap).map((r, i) => ({ ...r, id: base + i }));
  return { rules: kept, truncated: Math.max(0, rules.length - cap) };
}

/** Hostname suffixes, longest first: `a.b.com` → `a.b.com`, `b.com`, `com`. */
function suffixes(hostname: string): string[] {
  const out: string[] = [];
  let h = hostname.toLowerCase();
  while (h) {
    out.push(h);
    const dot = h.indexOf('.');
    if (dot < 0) break;
    h = h.slice(dot + 1);
  }
  return out;
}

/** Selectors a `domain → selectors` map applies to `hostname` (incl. parents). */
export function selectorsForHost(
  map: Readonly<Record<string, readonly string[]>>,
  hostname: string,
): Set<string> {
  const out = new Set<string>();
  for (const s of suffixes(hostname)) {
    for (const sel of map[s] ?? []) out.add(sel);
  }
  return out;
}
