// Unit coverage for the pure badge helper. The chrome.action /
// setExtensionActionOptions wiring is exercised manually.

import { describe, expect, it } from 'vitest';

import { parseBadgeCount } from './badge.js';

describe('parseBadgeCount()', () => {
  it('parses the native action count', () => {
    expect(parseBadgeCount('1')).toBe(1);
    expect(parseBadgeCount('42')).toBe(42);
    expect(parseBadgeCount('1234')).toBe(1234);
  });

  it('treats empty, paused, and junk text as zero', () => {
    expect(parseBadgeCount('')).toBe(0);
    expect(parseBadgeCount('OFF')).toBe(0);
    expect(parseBadgeCount('-3')).toBe(0);
  });
});
