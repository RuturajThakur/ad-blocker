import { describe, expect, it } from 'vitest';

import { isStableToken, tokenScore } from './selector-tokens.js';
import {
  MAX_SELECTOR_LENGTH,
  addUserRule,
  removeUserRule,
  sanitizeUserRules,
  selectorsForHostname,
  type UserRule,
} from './user-rules.js';

const rule = (host: string, selector: string): UserRule => ({
  host,
  selector,
  createdAt: '2026-01-01T00:00:00.000Z',
});

describe('user rules', () => {
  it('adds without duplicating and normalises host case / whitespace', () => {
    let rules = addUserRule([], rule('Example.com', ' .promo '));
    rules = addUserRule(rules, rule('example.com', '.promo'));
    expect(rules).toEqual([rule('example.com', '.promo')]);
  });

  it('removes by host + selector only', () => {
    const rules = [rule('a.com', '.x'), rule('b.com', '.x'), rule('a.com', '.y')];
    expect(removeUserRule(rules, 'A.com', '.x')).toEqual([rule('b.com', '.x'), rule('a.com', '.y')]);
  });

  it('matches the site and its subdomains, not lookalikes', () => {
    const rules = [rule('example.com', '.a'), rule('other.com', '.b')];
    expect(selectorsForHostname(rules, 'example.com')).toEqual(['.a']);
    expect(selectorsForHostname(rules, 'www.Example.com')).toEqual(['.a']);
    expect(selectorsForHostname(rules, 'notexample.com')).toEqual([]);
    expect(selectorsForHostname(rules, '')).toEqual([]);
  });

  it('drops malformed entries from storage or imports', () => {
    expect(sanitizeUserRules('nope')).toEqual([]);
    expect(
      sanitizeUserRules([
        rule('a.com', '.ok'),
        { host: '', selector: '.x', createdAt: 'x' },
        { host: 'a.com', selector: '   ', createdAt: 'x' },
        { host: 'a.com', selector: 'x'.repeat(MAX_SELECTOR_LENGTH + 1), createdAt: 'x' },
        { host: 'a.com', selector: '.y' },
        null,
      ]),
    ).toEqual([rule('a.com', '.ok')]);
  });
});

describe('isStableToken()', () => {
  it('accepts readable class names and ids', () => {
    for (const t of ['ad-banner', 'sidebar', 'newsletter_popup', 'videoPlayer', 'top-ad-2']) {
      expect(isStableToken(t)).toBe(true);
    }
  });

  it('rejects generated hashes, long numbers and state classes', () => {
    for (const t of ['css-1x2y3z', 'sc-bdVaJa', 'jsx-123456', 'post-123456', 'a1b2c3d4e5', 'is-active', 'hover', 'x', 'aBcDeFgH']) {
      expect(isStableToken(t)).toBe(false);
    }
  });

  it('prefers ad-ish names', () => {
    expect(tokenScore('sponsored-box')).toBeGreaterThan(tokenScore('wrapper'));
  });
});
