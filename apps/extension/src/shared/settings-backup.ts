// Settings backup format (options page Export / Import).
//
// Versioned JSON so future fields can be added without breaking old files.
// Parsing is strict about types but lenient about absence: a backup that
// omits a field leaves that setting untouched on import.

import { AUTO_REFRESH_KEY, SOURCE_IDS, type SourceId } from './messages.js';

export const BACKUP_FORMAT = 'ad-blocker-settings';
export const BACKUP_VERSION = 1;

export interface SettingsBackup {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  exportedAt: string;
  lists: Partial<Record<SourceId, boolean>>;
  autoRefresh?: boolean;
  pausedHosts: string[];
}

/** What an import should apply. `sync` is written to chrome.storage.sync;
 *  `pausedHosts` (if present) goes through the SW. */
export interface ParsedBackup {
  sync: Record<string, boolean>;
  pausedHosts: string[] | null;
}

export function buildBackup(input: {
  lists: Record<SourceId, boolean>;
  autoRefresh: boolean;
  pausedHosts: string[];
  now?: Date;
}): SettingsBackup {
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: (input.now ?? new Date()).toISOString(),
    lists: { ...input.lists },
    autoRefresh: input.autoRefresh,
    pausedHosts: [...input.pausedHosts],
  };
}

/** Parse a backup file's text. Throws an Error with a user-presentable
 *  message on anything that isn't a backup we understand. */
export function parseBackup(text: string): ParsedBackup {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('File is not valid JSON.');
  }
  if (!raw || typeof raw !== 'object') throw new Error('Not a settings backup.');
  const obj = raw as Record<string, unknown>;
  if (obj.format !== BACKUP_FORMAT) throw new Error('Not an Ad Blocker settings backup.');
  if (typeof obj.version !== 'number' || obj.version > BACKUP_VERSION) {
    throw new Error('Backup was made by a newer version of the extension.');
  }

  const sync: Record<string, boolean> = {};
  if (obj.lists && typeof obj.lists === 'object') {
    const lists = obj.lists as Record<string, unknown>;
    for (const id of SOURCE_IDS) {
      if (typeof lists[id] === 'boolean') sync[id] = lists[id] as boolean;
    }
  }
  if (typeof obj.autoRefresh === 'boolean') sync[AUTO_REFRESH_KEY] = obj.autoRefresh;

  const pausedHosts = Array.isArray(obj.pausedHosts)
    ? obj.pausedHosts.filter((h): h is string => typeof h === 'string')
    : null;

  return { sync, pausedHosts };
}
