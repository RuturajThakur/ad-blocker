import { describe, expect, it } from 'vitest';

import { selectorsForHost, toDynamicRules, type CompiledDnrRule } from './custom-filters.js';

const rule = (id: number): CompiledDnrRule => ({
  id,
  priority: 1,
  action: { type: 'block' },
  condition: { urlFilter: `||ads${id}.example^` },
});

describe('toDynamicRules()', () => {
  it('renumbers into the reserved range, preserving everything else', () => {
    const { rules, truncated } = toDynamicRules([rule(1), rule(2)], 200_000, 10);
    expect(rules.map((r) => r.id)).toEqual([200_000, 200_001]);
    expect(rules[1]?.condition).toEqual({ urlFilter: '||ads2.example^' });
    expect(truncated).toBe(0);
  });

  it('caps the count and reports how many were dropped', () => {
    const { rules, truncated } = toDynamicRules([rule(1), rule(2), rule(3)], 5, 2);
    expect(rules.map((r) => r.id)).toEqual([5, 6]);
    expect(truncated).toBe(1);
  });
});

describe('selectorsForHost()', () => {
  const map = { 'example.com': ['.a'], 'www.example.com': ['.b'], 'other.com': ['.c'] };
  it('includes rules for the host and its parent domains', () => {
    expect([...selectorsForHost(map, 'www.Example.com')].sort()).toEqual(['.a', '.b']);
    expect([...selectorsForHost(map, 'example.com')]).toEqual(['.a']);
    expect([...selectorsForHost(map, 'notexample.com')]).toEqual([]);
    expect([...selectorsForHost(map, '')]).toEqual([]);
  });
});
