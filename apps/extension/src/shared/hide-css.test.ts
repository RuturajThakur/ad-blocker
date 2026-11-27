import { describe, expect, it } from 'vitest';

import {
  HIDE_DECLARATION,
  buildHideCss,
  insertHideRules,
  type InsertRule,
} from './hide-css.js';

/**
 * Fake engine: rejects any rule containing a selector from `bad`, mirroring
 * the browser's all-or-nothing selector-list semantics. Records accepted
 * rule texts so tests can assert on what landed.
 */
function fakeSheet(bad: Set<string>): { insert: InsertRule; rules: string[]; calls: number } {
  const state = { rules: [] as string[], calls: 0, insert: (() => false) as InsertRule };
  state.insert = (cssText) => {
    state.calls++;
    const sels = cssText
      .slice(0, cssText.lastIndexOf(HIDE_DECLARATION))
      .split(',\n')
      .map((s) => s.trim());
    if (sels.some((s) => bad.has(s))) return false;
    state.rules.push(cssText);
    return true;
  };
  return state;
}

const sels = (n: number): string[] => Array.from({ length: n }, (_, i) => `.ad-${i}`);

describe('insertHideRules()', () => {
  it('inserts clean selectors in one rule per chunk', () => {
    const sheet = fakeSheet(new Set());
    const res = insertHideRules(sels(1200), sheet.insert, 500);
    expect(res).toEqual({ inserted: 1200, rejected: [] });
    expect(sheet.rules).toHaveLength(3);
    expect(sheet.calls).toBe(3);
  });

  it('drops only the invalid selector, keeping the rest of its chunk', () => {
    const all = sels(1000);
    const sheet = fakeSheet(new Set(['.ad-737']));
    const res = insertHideRules(all, sheet.insert, 500);
    expect(res.inserted).toBe(999);
    expect(res.rejected).toEqual(['.ad-737']);
    // Bisection should stay logarithmic, not degrade to per-selector inserts.
    expect(sheet.calls).toBeLessThan(30);
  });

  it('isolates multiple invalid selectors across chunks', () => {
    const bad = new Set(['.ad-0', '.ad-499', '.ad-500', '.ad-999']);
    const sheet = fakeSheet(bad);
    const res = insertHideRules(sels(1000), sheet.insert, 500);
    expect(res.inserted).toBe(996);
    expect(new Set(res.rejected)).toEqual(bad);
  });

  it('handles empty input and a degenerate chunk size', () => {
    const sheet = fakeSheet(new Set());
    expect(insertHideRules([], sheet.insert)).toEqual({ inserted: 0, rejected: [] });
    expect(sheet.calls).toBe(0);
    expect(insertHideRules(sels(3), sheet.insert, 0).inserted).toBe(3);
  });

  it('rejects everything when every selector is invalid', () => {
    const all = sels(8);
    const sheet = fakeSheet(new Set(all));
    const res = insertHideRules(all, sheet.insert, 4);
    expect(res.inserted).toBe(0);
    expect(res.rejected.sort()).toEqual([...all].sort());
  });
});

describe('buildHideCss()', () => {
  it('renders one rule per chunk', () => {
    const css = buildHideCss(sels(5), 2);
    expect(css.split(HIDE_DECLARATION)).toHaveLength(4); // 3 rules
    expect(css.startsWith('.ad-0,\n.ad-1 {')).toBe(true);
  });
  it('renders nothing for no selectors', () => {
    expect(buildHideCss([])).toBe('');
  });
});
