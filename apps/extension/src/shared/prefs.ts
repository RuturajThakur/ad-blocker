// Storage readers shared by the SW modules (index, badge, refresh,
// cosmetics). Each used to carry its own copy of these; one implementation
// means the default policy (`SOURCE_DEFAULTS`) and the corrupt-value
// handling can't drift between them.

import {
  PAUSED_HOSTS_KEY,
  SOURCE_DEFAULTS,
  SOURCE_IDS,
  STRICT_HOSTS_KEY,
  type SourceId,
} from './messages.js';

/**
 * Per-source enable prefs from `chrome.storage.sync`. Missing or
 * non-boolean values fall back to `SOURCE_DEFAULTS`; a failed read falls
 * back to defaults entirely rather than throwing.
 */
export async function readSourcePrefs(): Promise<Record<SourceId, boolean>> {
  let stored: Record<string, unknown> = {};
  try {
    // Spread: `get` wants a mutable string[]; SOURCE_IDS is a readonly tuple.
    stored = await chrome.storage.sync.get([...SOURCE_IDS]);
  } catch (err) {
    console.debug('[prefs] source prefs read failed; using defaults', err);
  }
  const out = {} as Record<SourceId, boolean>;
  for (const id of SOURCE_IDS) {
    const v = stored[id];
    out[id] = typeof v === 'boolean' ? v : SOURCE_DEFAULTS[id];
  }
  return out;
}

/** Enabled source ids, in `SOURCE_IDS` order. */
export async function readEnabledSources(): Promise<SourceId[]> {
  const prefs = await readSourcePrefs();
  return SOURCE_IDS.filter((id) => prefs[id]);
}

/**
 * Paused eTLD+1 hosts from `chrome.storage.local`. Returns an array of
 * strings for empty or corrupt storage. A failed *read* rejects rather than
 * returning `[]`: the toggle path does read-modify-write, and treating a
 * read error as "nothing paused" would wipe the user's list on write.
 */
export async function readPausedHosts(): Promise<string[]> {
  const stored = await chrome.storage.local.get([PAUSED_HOSTS_KEY]);
  const raw = stored[PAUSED_HOSTS_KEY];
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is string => typeof x === 'string');
}

/** eTLD+1 hosts with strict mode on. Rejects on a failed read, for the same
 *  read-modify-write reason as `readPausedHosts`. */
export async function readStrictHosts(): Promise<string[]> {
  const raw: unknown = (await chrome.storage.local.get([STRICT_HOSTS_KEY]))[STRICT_HOSTS_KEY];
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
}

/**
 * Whether `host` (an eTLD+1, or null) is on the paused list. Read-only
 * callers (badge, cosmetics) want a soft failure: on error, report "not
 * paused" — the DNR session rule remains the authoritative pause signal.
 */
export async function isHostPaused(host: string | null): Promise<boolean> {
  if (!host) return false;
  try {
    return (await readPausedHosts()).includes(host);
  } catch (err) {
    console.debug('[prefs] pause check failed', err);
    return false;
  }
}
