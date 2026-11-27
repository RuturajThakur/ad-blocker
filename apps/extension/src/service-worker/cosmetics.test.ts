// Unit coverage for the pure parts of the SW cosmetic engine. The chrome.*
// orchestration (offscreen validation, insertCSS) is covered by the manual
// QA page; these pin the data transforms it relies on.

import { describe, expect, it } from 'vitest';

import {
  collectSelectors,
  dropSelectors,
  frameHostname,
  isCosmeticBundle,
} from './cosmetics.js';

const bundle = {
  generic_hide: ['.ad', '.bad:-abp-contains(x)', '.banner'],
  domain_hide: {
    'example.com': ['.sponsor', '.bad:-abp-contains(x)'],
    'news.site': ['.bad:-abp-contains(x)'],
  },
  domain_exceptions: { 'example.com': ['.ad'] },
};

describe('isCosmeticBundle()', () => {
  it('accepts a well-formed bundle', () => {
    expect(isCosmeticBundle(bundle)).toBe(true);
  });
  it('rejects malformed values', () => {
    expect(isCosmeticBundle(null)).toBe(false);
    expect(isCosmeticBundle('x')).toBe(false);
    expect(isCosmeticBundle({ generic_hide: [], domain_hide: {} })).toBe(false);
    expect(
      isCosmeticBundle({ generic_hide: [], domain_hide: [], domain_exceptions: {} }),
    ).toBe(false);
  });
});

describe('collectSelectors()', () => {
  it('returns distinct generic + domain selectors, excluding exceptions', () => {
    expect(collectSelectors(bundle).sort()).toEqual(
      ['.ad', '.bad:-abp-contains(x)', '.banner', '.sponsor'].sort(),
    );
  });
});

describe('dropSelectors()', () => {
  it('removes rejected selectors everywhere and prunes empty domains', () => {
    const out = dropSelectors(bundle, new Set(['.bad:-abp-contains(x)']));
    expect(out.generic_hide).toEqual(['.ad', '.banner']);
    expect(out.domain_hide).toEqual({ 'example.com': ['.sponsor'] });
    expect(out.domain_exceptions).toEqual(bundle.domain_exceptions);
  });
  it('returns the input untouched when nothing is rejected', () => {
    expect(dropSelectors(bundle, new Set())).toBe(bundle);
  });
});

describe('frameHostname()', () => {
  it('prefers the inherited origin for about:blank frames', () => {
    expect(frameHostname({ origin: 'https://www.example.com', url: 'about:blank' })).toBe(
      'www.example.com',
    );
  });
  it('falls back to the url for opaque origins', () => {
    expect(frameHostname({ origin: 'null', url: 'https://ads.example.net/x' })).toBe(
      'ads.example.net',
    );
  });
  it('returns empty string when nothing has a hostname', () => {
    expect(frameHostname({ origin: 'null', url: 'about:blank' })).toBe('');
    expect(frameHostname({})).toBe('');
  });
});
