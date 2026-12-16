// Compile and apply the user's custom filter rules (SW side).
//
// Network rules → DNR dynamic rules in CUSTOM_RULE_ID_BASE..MAX (one atomic
// `updateDynamicRules`, so Chrome either accepts the whole set or none).
// Cosmetic rules → CUSTOM_COSMETIC_KEY, which cosmetics.ts applies at match
// time. The outcome (counts, compiler notes, errors) goes to
// CUSTOM_STATUS_KEY for the options page.

import { compile } from '@ad-blocker/filter-compiler-js/compile-browser';

import {
  CUSTOM_COSMETIC_KEY,
  CUSTOM_FILTERS_KEY,
  CUSTOM_RULE_ID_BASE,
  CUSTOM_RULE_ID_MAX,
  CUSTOM_STATUS_KEY,
  MAX_CUSTOM_FILTERS_CHARS,
  toDynamicRules,
  type CompiledDnrRule,
  type CustomFiltersStatus,
} from '../shared/custom-filters.js';
import { CUSTOM_POPUP_KEY } from '../shared/popup-rules.js';

let queue: Promise<unknown> = Promise.resolve();

/** Save new rule text (if given) and re-apply. Serialized so rapid saves
 *  can't interleave their dynamic-rule updates. */
export function saveAndApplyCustomFilters(text?: string): Promise<CustomFiltersStatus> {
  const run = queue.catch(() => undefined).then(async () => {
    if (text !== undefined) {
      await chrome.storage.local.set({
        [CUSTOM_FILTERS_KEY]: text.slice(0, MAX_CUSTOM_FILTERS_CHARS),
      });
    }
    return applyCustomFilters();
  });
  queue = run;
  return run;
}

/** Chrome refuses the *whole* update if one regex is invalid or too complex,
 *  so ask first and set those rules aside with a note. */
async function dropUnsupportedRegexes(
  rules: readonly CompiledDnrRule[],
  text: string,
): Promise<{ usable: CompiledDnrRule[]; notes: { line: number; message: string }[] }> {
  const usable: CompiledDnrRule[] = [];
  const notes: { line: number; message: string }[] = [];
  const lines = text.split(/\r?\n/);
  for (const rule of rules) {
    const regex = rule.condition.regexFilter;
    if (typeof regex === 'string') {
      const { isSupported, reason } = await chrome.declarativeNetRequest.isRegexSupported({
        regex,
        isCaseSensitive: rule.condition.isUrlFilterCaseSensitive === true,
      });
      if (!isSupported) {
        notes.push({
          line: lines.findIndex((l) => l.includes(`/${regex}/`)) + 1,
          message:
            reason === 'memoryLimitExceeded'
              ? 'this pattern is too complex for Chrome'
              : 'Chrome cannot read this pattern',
        });
        continue;
      }
    }
    usable.push(rule);
  }
  return { usable, notes };
}

async function applyCustomFilters(): Promise<CustomFiltersStatus> {
  const stored = await chrome.storage.local.get([CUSTOM_FILTERS_KEY]);
  const text = typeof stored[CUSTOM_FILTERS_KEY] === 'string' ? stored[CUSTOM_FILTERS_KEY] : '';
  const status: CustomFiltersStatus = {
    at: new Date().toISOString(),
    networkRules: 0,
    cosmeticRules: 0,
    truncated: 0,
    diagnostics: [],
  };

  const existingIds = (await chrome.declarativeNetRequest.getDynamicRules())
    .filter((r) => r.id >= CUSTOM_RULE_ID_BASE && r.id <= CUSTOM_RULE_ID_MAX)
    .map((r) => r.id);

  if (!text.trim()) {
    // Nothing to apply: clear whatever an earlier save installed.
    if (existingIds.length > 0) {
      await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: existingIds });
    }
    await chrome.storage.local.remove([CUSTOM_COSMETIC_KEY, CUSTOM_POPUP_KEY]);
    await chrome.storage.local.set({ [CUSTOM_STATUS_KEY]: status });
    return status;
  }

  try {
    const report = await compile(text);
    const { usable, notes } = await dropUnsupportedRegexes(report.dnr_rules, text);
    const { rules, truncated } = toDynamicRules(usable);
    // One atomic update: on rejection (e.g. an invalid regex), Chrome keeps
    // the previous custom rules and we surface the error instead.
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: existingIds,
      addRules: rules as unknown as chrome.declarativeNetRequest.Rule[],
    });
    const bundle = report.cosmetic_bundle;
    const popupRules = report.popup_rules ?? [];
    await chrome.storage.local.set({
      [CUSTOM_COSMETIC_KEY]: bundle,
      [CUSTOM_POPUP_KEY]: popupRules,
    });

    // `$popup` rules count as network rules for the status line.
    status.networkRules = rules.length + popupRules.length;
    status.truncated = truncated;
    status.cosmeticRules =
      bundle.generic_hide.length +
      Object.values(bundle.domain_hide).reduce((n, l) => n + l.length, 0) +
      Object.values(bundle.domain_exceptions).reduce((n, l) => n + l.length, 0);
    status.diagnostics = [
      ...report.diagnostics.map((d) => ({ line: d.line, message: d.message })),
      ...notes,
    ].sort((a, b) => a.line - b.line);
  } catch (err) {
    status.error = err instanceof Error ? err.message : String(err);
    console.warn('[custom] apply failed', err);
  }

  await chrome.storage.local.set({ [CUSTOM_STATUS_KEY]: status });
  return status;
}
