// Options page entry. Persists per-source enable state and the
// auto-refresh preference to `chrome.storage.sync`; the SW watches for
// storage changes and reconciles DNR, cosmetics and the alarm.
//
// Pause-list edits and "Update now" go through SW messages rather than
// writing storage here — the SW owns those writes (see popup/index.ts for
// the two-writer race this avoids).

import {
  AUTO_REFRESH_DEFAULT,
  AUTO_REFRESH_KEY,
  COSMETIC_LAST_ATTEMPT_KEY,
  COSMETIC_LAST_REFRESHED_KEY,
  PAUSED_HOSTS_KEY,
  SOURCE_DEFAULTS,
  SOURCE_IDS,
  STRICT_HOSTS_KEY,
  TOGGLE_PAUSE_COMMAND,
  type Message,
  type RefreshAttempt,
  type Response,
} from '../shared/messages.js';
import { readPausedHosts, readSourcePrefs, readStrictHosts } from '../shared/prefs.js';
import { buildBackup, parseBackup } from '../shared/settings-backup.js';
import { USER_RULES_KEY, readUserRules, type UserRule } from '../shared/user-rules.js';
import {
  CUSTOM_FILTERS_KEY,
  CUSTOM_STATUS_KEY,
  MAX_CUSTOM_FILTERS_CHARS,
  MAX_CUSTOM_NETWORK_RULES,
  type CustomFiltersStatus,
} from '../shared/custom-filters.js';

const toastEl = document.getElementById('toast') as HTMLElement;
let toastTimer: ReturnType<typeof setTimeout> | undefined;

/** Brief confirmation at the bottom of the page. */
function toast(text: string): void {
  toastEl.textContent = text;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  // Errors carry a reason worth reading; give them longer on screen.
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), text.length > 40 ? 6000 : 1800);
}

function send(msg: Message): Promise<Response> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (raw: unknown) => {
      if (chrome.runtime.lastError || !raw) {
        resolve({ ok: false, error: chrome.runtime.lastError?.message ?? 'no response' });
        return;
      }
      resolve(raw as Response);
    });
  });
}

/** Bind a checkbox to a boolean `chrome.storage.sync` key. */
async function bindToggle(id: string, fallback: boolean): Promise<void> {
  const el = document.getElementById(id) as HTMLInputElement | null;
  if (!el) return;
  const stored = await chrome.storage.sync.get([id]);
  el.checked = typeof stored[id] === 'boolean' ? (stored[id] as boolean) : fallback;
  el.addEventListener('change', async () => {
    try {
      await chrome.storage.sync.set({ [id]: el.checked });
      toast('Saved');
    } catch (err) {
      el.checked = !el.checked;
      toast('Could not save — try again');
      console.warn('[options] save failed', err);
    }
  });
}

async function readLastRefreshed(): Promise<string | null> {
  const stored = await chrome.storage.local.get([COSMETIC_LAST_REFRESHED_KEY]);
  const iso = stored[COSMETIC_LAST_REFRESHED_KEY];
  return typeof iso === 'string' ? iso : null;
}

/** "Last updated" line. Never-refreshed installs use the bundled lists,
 *  which were current at build time, so say that instead of "never". */
async function readLastAttempt(): Promise<RefreshAttempt | null> {
  const stored = await chrome.storage.local.get([COSMETIC_LAST_ATTEMPT_KEY]);
  const v = stored[COSMETIC_LAST_ATTEMPT_KEY] as RefreshAttempt | undefined;
  return v && typeof v.at === 'string' && Array.isArray(v.failures) ? v : null;
}

const fmtDate = (d: Date): string =>
  d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** One line per failed list, e.g. "EasyList: fetch failed: HTTP 503". */
function describeFailures(attempt: RefreshAttempt): string {
  return attempt.failures.map((f) => `${f.sourceId}: ${f.reason}`).join('; ');
}

async function renderLastRefreshed(): Promise<void> {
  const el = document.getElementById('lastRefreshed');
  if (!el) return;
  const [iso, attempt] = await Promise.all([readLastRefreshed(), readLastAttempt()]);
  const ts = iso ? new Date(iso) : null;
  let text =
    ts && !Number.isNaN(ts.getTime())
      ? `Last updated ${fmtDate(ts)}`
      : 'Using the lists bundled with this version.';
  if (attempt && attempt.failures.length > 0) {
    text += ` · Last attempt (${fmtDate(new Date(attempt.at))}) failed for ${describeFailures(attempt)}`;
  }
  el.textContent = text;
}

function setupRefreshNow(): void {
  const btn = document.getElementById('refreshNow') as HTMLButtonElement | null;
  if (!btn) return;
  btn.addEventListener('click', async () => {
    const before = await readLastRefreshed();
    btn.disabled = true;
    btn.textContent = 'Updating…';
    const resp = await send({ type: 'options:refresh-now' });
    btn.disabled = false;
    btn.textContent = 'Update now';
    const [after, attempt] = await Promise.all([readLastRefreshed(), readLastAttempt()]);
    await renderLastRefreshed();
    // The SW only bumps the timestamp when at least one list refreshed.
    if (!resp.ok) {
      toast(`Update failed: ${resp.error}`);
    } else if (after === before) {
      toast(attempt?.failures.length ? `Update failed: ${describeFailures(attempt)}` : 'Update failed');
    } else if (attempt?.failures.length) {
      toast(`Partly updated — ${describeFailures(attempt)}`);
    } else {
      toast('Lists updated');
    }
  });
}

/** Fill one of the site lists, each row with a button that takes it off. */
function renderSiteList(
  prefix: 'paused' | 'strict',
  hosts: readonly string[],
  action: { label: string; aria: (host: string) => string; msg: (host: string) => Message; done: (host: string) => string },
): void {
  const list = document.getElementById(`${prefix}List`);
  const empty = document.getElementById(`${prefix}Empty`);
  if (!list || !empty) return;
  list.replaceChildren(
    ...hosts.map((host) => {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.className = 'host';
      name.textContent = host;
      name.title = host;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = action.label;
      btn.setAttribute('aria-label', action.aria(host));
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        const resp = await send(action.msg(host));
        toast(resp.ok ? action.done(host) : 'Could not save — try again');
        // storage.onChanged re-renders the list.
        btn.disabled = false;
      });
      li.append(name, btn);
      return li;
    }),
  );
  empty.hidden = hosts.length > 0;
}

async function renderPausedSites(): Promise<void> {
  renderSiteList('paused', await readPausedHosts().catch(() => [] as string[]), {
    label: 'Resume',
    aria: (host) => `Resume blocking on ${host}`,
    msg: (host) => ({ type: 'popup:toggle-pause', host }),
    done: (host) => `Resumed on ${host}`,
  });
}

async function renderStrictSites(): Promise<void> {
  renderSiteList('strict', await readStrictHosts().catch(() => [] as string[]), {
    label: 'Remove',
    aria: (host) => `Turn off strict blocking on ${host}`,
    msg: (host) => ({ type: 'popup:toggle-strict', host }),
    done: (host) => `Back to normal blocking on ${host}`,
  });
}

// ---------------------------------------------------------------------------
// Backup: export / import.
// ---------------------------------------------------------------------------

async function exportSettings(): Promise<void> {
  const [lists, sync, pausedHosts, strictHosts, userRules, local] = await Promise.all([
    readSourcePrefs(),
    chrome.storage.sync.get([AUTO_REFRESH_KEY]),
    readPausedHosts().catch(() => [] as string[]),
    readStrictHosts().catch(() => [] as string[]),
    readUserRules().catch(() => [] as UserRule[]),
    chrome.storage.local.get([CUSTOM_FILTERS_KEY]),
  ]);
  const backup = buildBackup({
    lists,
    autoRefresh:
      typeof sync[AUTO_REFRESH_KEY] === 'boolean'
        ? (sync[AUTO_REFRESH_KEY] as boolean)
        : AUTO_REFRESH_DEFAULT,
    pausedHosts,
    strictHosts,
    userRules,
    customFilters:
      typeof local[CUSTOM_FILTERS_KEY] === 'string' ? (local[CUSTOM_FILTERS_KEY] as string) : '',
  });
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `ad-blocker-settings-${backup.exportedAt.slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

async function importSettings(file: File): Promise<void> {
  try {
    const parsed = parseBackup(await file.text());
    if (Object.keys(parsed.sync).length > 0) {
      await chrome.storage.sync.set(parsed.sync);
    }
    if (parsed.pausedHosts) {
      const resp = await send({ type: 'options:set-paused-hosts', hosts: parsed.pausedHosts });
      if (!resp.ok) throw new Error('Could not restore paused sites.');
    }
    if (parsed.strictHosts) {
      const resp = await send({ type: 'options:set-strict-hosts', hosts: parsed.strictHosts });
      if (!resp.ok) throw new Error('Could not restore strict sites.');
    }
    if (parsed.userRules) {
      const resp = await send({ type: 'options:set-user-rules', rules: parsed.userRules });
      if (!resp.ok) throw new Error('Could not restore your filters.');
    }
    if (parsed.customFilters !== null) {
      const resp = await send({ type: 'options:save-custom-filters', text: parsed.customFilters });
      if (!resp.ok) throw new Error('Could not restore your custom rules.');
    }
    toast('Settings imported');
  } catch (err) {
    toast(err instanceof Error ? err.message : 'Import failed');
  }
}

function setupBackup(): void {
  const input = document.getElementById('importFile') as HTMLInputElement | null;
  document.getElementById('exportBtn')?.addEventListener('click', () => void exportSettings());
  document.getElementById('importBtn')?.addEventListener('click', () => input?.click());
  input?.addEventListener('change', () => {
    const file = input.files?.[0];
    input.value = ''; // allow re-importing the same file
    if (file) void importSettings(file);
  });
}

/** Show the user's actual shortcut (they may have rebound it). */
async function renderShortcut(): Promise<void> {
  const el = document.getElementById('shortcut');
  if (!el) return;
  const cmd = (await chrome.commands.getAll()).find((c) => c.name === TOGGLE_PAUSE_COMMAND);
  if (cmd?.shortcut) el.textContent = cmd.shortcut;
  else el.parentElement?.replaceChildren('No paused sites. Pause a site from the toolbar popup.');
}

// ---------------------------------------------------------------------------
// My filters (user element-hiding rules).
// ---------------------------------------------------------------------------

async function renderUserRules(): Promise<void> {
  const list = document.getElementById('rulesList');
  const empty = document.getElementById('rulesEmpty');
  if (!list || !empty) return;
  const rules = await readUserRules().catch(() => [] as UserRule[]);

  const bySite = new Map<string, UserRule[]>();
  for (const r of rules) bySite.set(r.host, [...(bySite.get(r.host) ?? []), r]);

  list.replaceChildren(
    ...[...bySite.keys()].sort().map((host) => {
      const group = document.createElement('section');
      group.className = 'site-group';
      const h = document.createElement('h3');
      h.textContent = host;
      const ul = document.createElement('ul');
      ul.className = 'sites';
      for (const r of bySite.get(host) ?? []) {
        const li = document.createElement('li');
        const sel = document.createElement('span');
        sel.className = 'host';
        sel.textContent = r.selector;
        sel.title = `${r.selector}\nAdded ${new Date(r.createdAt).toLocaleString()}`;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = 'Remove';
        btn.setAttribute('aria-label', `Remove rule ${r.selector} on ${host}`);
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          const resp = await send({ type: 'options:remove-user-rule', host, selector: r.selector });
          toast(resp.ok ? 'Rule removed. Reload the site to see the change.' : 'Could not remove — try again');
          btn.disabled = false;
        });
        li.append(sel, btn);
        ul.append(li);
      }
      group.append(h, ul);
      return group;
    }),
  );
  empty.hidden = rules.length > 0;
}

// ---------------------------------------------------------------------------
// Custom rules editor.
// ---------------------------------------------------------------------------

const customEl = document.getElementById('customFilters') as HTMLTextAreaElement | null;
const saveCustomBtn = document.getElementById('saveCustom') as HTMLButtonElement | null;
const customStatusEl = document.getElementById('customStatus');
const customNotesEl = document.getElementById('customNotes');
/** Text as last saved, to know whether the editor has unsaved edits. */
let savedCustomText = '';

function plural(n: number, word: string): string {
  return `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;
}

function renderCustomStatus(status: CustomFiltersStatus | null): void {
  if (!customStatusEl || !customNotesEl) return;
  customStatusEl.classList.toggle('error', Boolean(status?.error));
  if (!status) {
    customStatusEl.textContent = '';
  } else if (status.error) {
    customStatusEl.textContent = `Not applied: ${status.error}`;
  } else if (status.networkRules + status.cosmeticRules === 0) {
    customStatusEl.textContent = savedCustomText.trim() ? 'No usable rules found.' : '';
  } else {
    let text = `Active: ${plural(status.networkRules, 'network rule')}, ${plural(status.cosmeticRules, 'element rule')}`;
    if (status.truncated > 0) {
      text += ` · ${plural(status.truncated, 'network rule')} over the ${MAX_CUSTOM_NETWORK_RULES.toLocaleString()} limit skipped`;
    }
    customStatusEl.textContent = text;
  }
  const notes = status?.error ? [] : (status?.diagnostics ?? []);
  customNotesEl.replaceChildren(
    ...notes.slice(0, 50).map((d) => {
      const li = document.createElement('li');
      li.textContent = `Line ${d.line}: ${d.message}`;
      return li;
    }),
  );
  if (notes.length > 50) {
    const li = document.createElement('li');
    li.textContent = `…and ${notes.length - 50} more`;
    customNotesEl.append(li);
  }
  customNotesEl.hidden = notes.length === 0;
}

function updateDirtyState(): void {
  if (!customEl || !saveCustomBtn) return;
  const dirty = customEl.value !== savedCustomText;
  saveCustomBtn.disabled = !dirty;
  if (dirty && customStatusEl) {
    customStatusEl.classList.remove('error');
    customStatusEl.textContent = 'Unsaved changes';
  }
}

async function loadCustomFilters(): Promise<void> {
  if (!customEl) return;
  customEl.maxLength = MAX_CUSTOM_FILTERS_CHARS;
  const stored = await chrome.storage.local.get([CUSTOM_FILTERS_KEY, CUSTOM_STATUS_KEY]);
  savedCustomText = typeof stored[CUSTOM_FILTERS_KEY] === 'string' ? (stored[CUSTOM_FILTERS_KEY] as string) : '';
  customEl.value = savedCustomText;
  renderCustomStatus((stored[CUSTOM_STATUS_KEY] as CustomFiltersStatus | undefined) ?? null);
  customEl.addEventListener('input', updateDirtyState);
  // Ctrl/Cmd+S saves, as in any editor.
  customEl.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      saveCustomBtn?.click();
    }
  });
  window.addEventListener('beforeunload', (e) => {
    if (customEl.value !== savedCustomText) e.preventDefault();
  });
}

saveCustomBtn?.addEventListener('click', async () => {
  if (!customEl) return;
  const text = customEl.value;
  saveCustomBtn.disabled = true;
  saveCustomBtn.textContent = 'Applying…';
  const resp = await send({ type: 'options:save-custom-filters', text });
  saveCustomBtn.textContent = 'Save & apply';
  if (!resp.ok) {
    saveCustomBtn.disabled = false;
    toast(`Could not save: ${resp.error}`);
    return;
  }
  savedCustomText = text;
  const stored = await chrome.storage.local.get([CUSTOM_STATUS_KEY]);
  const status = (stored[CUSTOM_STATUS_KEY] as CustomFiltersStatus | undefined) ?? null;
  renderCustomStatus(status);
  updateDirtyState();
  toast(status?.error ? 'Rules not applied — see the message above' : 'Custom rules applied. Reload open tabs to see them.');
});

// Keep the page live if the popup, an import, or another options tab
// changes state.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync') {
    for (const [key, change] of Object.entries(changes)) {
      const el = document.getElementById(key);
      if (el instanceof HTMLInputElement && typeof change.newValue === 'boolean') {
        el.checked = change.newValue;
      }
    }
    return;
  }
  if (area !== 'local') return;
  if (PAUSED_HOSTS_KEY in changes) void renderPausedSites();
  if (STRICT_HOSTS_KEY in changes) void renderStrictSites();
  if (USER_RULES_KEY in changes) void renderUserRules();
  // An import (or another options tab) replaced the custom rules: refresh
  // the editor, unless the user has unsaved edits here.
  if (CUSTOM_FILTERS_KEY in changes && customEl && customEl.value === savedCustomText) {
    const next = changes[CUSTOM_FILTERS_KEY]?.newValue;
    savedCustomText = typeof next === 'string' ? next : '';
    customEl.value = savedCustomText;
    updateDirtyState();
  }
  if (CUSTOM_STATUS_KEY in changes) {
    renderCustomStatus((changes[CUSTOM_STATUS_KEY]?.newValue as CustomFiltersStatus | undefined) ?? null);
  }
  if (COSMETIC_LAST_REFRESHED_KEY in changes || COSMETIC_LAST_ATTEMPT_KEY in changes) {
    void renderLastRefreshed();
  }
});

setupRefreshNow();
setupBackup();
void Promise.all([
  renderShortcut(),
  ...SOURCE_IDS.map((id) => bindToggle(id, SOURCE_DEFAULTS[id])),
  bindToggle(AUTO_REFRESH_KEY, AUTO_REFRESH_DEFAULT),
  renderLastRefreshed(),
  renderPausedSites(),
  renderStrictSites(),
  renderUserRules(),
  loadCustomFilters(),
]);

export {};
