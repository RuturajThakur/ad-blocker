import { describe, expect, it } from 'vitest';

import { BACKUP_FORMAT, buildBackup, parseBackup } from './settings-backup.js';

const lists = {
  easylist: true,
  easyprivacy: false,
  'easylist-cookie': true,
  'easylist-annoyances': false,
};

describe('settings backup', () => {
  it('round-trips build → parse', () => {
    const backup = buildBackup({
      lists,
      autoRefresh: false,
      pausedHosts: ['example.com'],
      strictHosts: ['comic.com'],
      userRules: [{ host: 'example.com', selector: '.promo', createdAt: '2026-01-01T00:00:00.000Z' }],
      customFilters: '||ads.example^',
      now: new Date('2026-01-01T00:00:00Z'),
    });
    expect(backup.exportedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(parseBackup(JSON.stringify(backup))).toEqual({
      sync: { ...lists, autoRefresh: false },
      pausedHosts: ['example.com'],
      strictHosts: ['comic.com'],
      userRules: [{ host: 'example.com', selector: '.promo', createdAt: '2026-01-01T00:00:00.000Z' }],
      customFilters: '||ads.example^',
    });
  });

  it('ignores unknown lists and non-boolean / non-string values', () => {
    const parsed = parseBackup(
      JSON.stringify({
        format: BACKUP_FORMAT,
        version: 1,
        lists: { easylist: 'yes', bogus: true, easyprivacy: true },
        pausedHosts: ['a.com', 42, null],
      }),
    );
    expect(parsed).toEqual({ sync: { easyprivacy: true }, pausedHosts: ['a.com'], strictHosts: null, userRules: null, customFilters: null });
  });

  it('leaves paused hosts and user rules untouched when absent (older backups)', () => {
    const parsed = parseBackup(JSON.stringify({ format: BACKUP_FORMAT, version: 1 }));
    expect(parsed.pausedHosts).toBeNull();
    expect(parsed.strictHosts).toBeNull();
    expect(parsed.userRules).toBeNull();
    expect(parsed.customFilters).toBeNull();
  });

  it('rejects files that are not our backups', () => {
    expect(() => parseBackup('not json')).toThrow(/valid JSON/);
    expect(() => parseBackup('[]')).toThrow();
    expect(() => parseBackup(JSON.stringify({ format: 'other', version: 1 }))).toThrow(
      /Not an Ad Blocker/,
    );
    expect(() => parseBackup(JSON.stringify({ format: BACKUP_FORMAT, version: 99 }))).toThrow(
      /newer version/,
    );
  });
});
