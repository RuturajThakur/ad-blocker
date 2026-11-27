// Fault-tolerant insertion of element-hide CSS rules.
//
// CSS selector lists are all-or-nothing: if ANY selector in
// `a, b, c { display: none }` is invalid (an unknown pseudo-class, a
// procedural `:-abp-contains(...)` that slipped through a `##` rule, a
// vendor prefix Chrome dropped), the browser discards the WHOLE rule. With
// tens of thousands of generic selectors joined into one rule, a single bad
// entry upstream would silently disable all cosmetic filtering.
//
// Strategy: insert selectors in fixed-size chunks via `insertRule`, which
// throws synchronously on an invalid selector list. When a chunk is
// rejected, bisect it and retry each half until the offending selectors are
// isolated as singletons and dropped. Cost with k bad selectors in a chunk
// of n is roughly 2·k·log2(n) extra insert attempts — negligible next to
// the all-good fast path of one insert per chunk.

/** Declaration block applied to every hidden selector. `!important` because
 *  the whole point of a filter rule is to override the page's own CSS. */
export const HIDE_DECLARATION = '{ display: none !important; }';

/** Selectors per rule on the fast path. Large enough that a clean list of
 *  ~20k generic selectors is ~40 inserts; small enough that bisecting a
 *  rejected chunk stays cheap. */
export const HIDE_CHUNK_SIZE = 500;

/** Attempt to insert one complete CSS rule. Return `false` if the engine
 *  rejected it (invalid selector list), `true` on success. */
export type InsertRule = (cssText: string) => boolean;

export interface InsertHideResult {
  /** Number of selectors that made it into the stylesheet. */
  inserted: number;
  /** Selectors the engine rejected — useful for diagnostics. */
  rejected: string[];
}

/** Build the rule text for a list of selectors. */
export function hideRuleText(selectors: readonly string[]): string {
  return `${selectors.join(',\n')} ${HIDE_DECLARATION}`;
}

/**
 * Render selectors as a stylesheet of chunked hide rules. Used where we
 * can't call `insertRule` per chunk (the SW's `scripting.insertCSS` path):
 * selectors should already be validated, and chunking still limits the
 * blast radius of anything that slipped through to one rule's worth.
 */
export function buildHideCss(
  selectors: readonly string[],
  chunkSize: number = HIDE_CHUNK_SIZE,
): string {
  const size = Math.max(1, Math.floor(chunkSize));
  const rules: string[] = [];
  for (let i = 0; i < selectors.length; i += size) {
    rules.push(hideRuleText(selectors.slice(i, i + size)));
  }
  return rules.join('\n');
}

/**
 * Insert `selectors` as hide rules using `insert`, isolating and dropping
 * any selectors the engine rejects. Pure with respect to its inputs — all
 * side effects go through `insert`, which keeps this unit-testable without
 * a DOM.
 */
export function insertHideRules(
  selectors: readonly string[],
  insert: InsertRule,
  chunkSize: number = HIDE_CHUNK_SIZE,
): InsertHideResult {
  const result: InsertHideResult = { inserted: 0, rejected: [] };
  const size = Math.max(1, Math.floor(chunkSize));

  const insertRange = (part: readonly string[]): void => {
    if (part.length === 0) return;
    if (insert(hideRuleText(part))) {
      result.inserted += part.length;
      return;
    }
    if (part.length === 1) {
      result.rejected.push(part[0]!);
      return;
    }
    const mid = part.length >> 1;
    insertRange(part.slice(0, mid));
    insertRange(part.slice(mid));
  };

  for (let i = 0; i < selectors.length; i += size) {
    insertRange(selectors.slice(i, i + size));
  }
  return result;
}

/**
 * Adapter: wrap a `CSSStyleSheet` as an `InsertRule`. `insertRule` throws a
 * `SyntaxError` DOMException for an unparseable rule; we translate that to
 * `false`. Rules are appended so source order is preserved.
 */
export function sheetInserter(sheet: CSSStyleSheet): InsertRule {
  return (cssText) => {
    try {
      sheet.insertRule(cssText, sheet.cssRules.length);
      return true;
    } catch {
      return false;
    }
  };
}
