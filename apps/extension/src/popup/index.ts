// Popup entry. Reads state from the SW, renders it, and lets the user pause
// / resume the current site or resume everywhere.
//
// Everything that mutates state goes through the SW — the popup never
// touches DNR or storage directly. Centralizing writes there avoids the
// classic two-writer race when the user rapid-clicks the pause button.
//
// Visual state lives on `body[data-state]` so the CSS owns presentation:
//   loading — waiting for the SW (skeleton)
//   active  — blocking on this site
//   paused  — the user paused this site
//   off     — every filter list is disabled in settings
//   na      — page we can't act on (chrome://, localhost, IP, error)

import type { Message, Response } from '../shared/messages.js';

type ViewState = 'loading' | 'active' | 'paused' | 'off' | 'na';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const statusEl = $('status');
const countEl = $('count');
const hostEl = $('host');
const noteEl = $('note');
const pauseBtn = $<HTMLButtonElement>('pause');
const pickBtn = $<HTMLButtonElement>('pick');
const strictBtn = $<HTMLButtonElement>('strict');
const strictHintEl = $('strict-hint');
const resumeAllBtn = $<HTMLButtonElement>('resume-all');
const pausedCountEl = $('paused-count');
const popupsEl = $('popups');

/**
 * Send a message to the SW and resolve with its response. Wrapped by hand
 * so every caller gets the same error semantics (lastError → ok:false).
 */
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

function setState(state: ViewState): void {
  document.body.dataset.state = state;
}

/**
 * Render the popup state. Called once on load and after every mutation;
 * keeping the whole view update in one place makes partial renders
 * impossible by construction.
 */
function render(resp: Response): void {
  if (!resp.ok) {
    setState('na');
    hostEl.textContent = 'Unavailable';
    statusEl.textContent = 'Could not reach the extension';
    pauseBtn.hidden = true;
    pickBtn.hidden = true;
    strictBtn.hidden = true;
    strictHintEl.hidden = true;
    resumeAllBtn.hidden = true;
    return;
  }

  const host = resp.currentHost;
  hostEl.textContent = host ?? 'This page';
  hostEl.title = host ?? '';
  countEl.textContent = resp.blockedCount.toLocaleString();
  const closed = resp.popupsClosed ?? 0;
  popupsEl.hidden = closed === 0;
  popupsEl.textContent = `${closed.toLocaleString()} ad pop-up${closed === 1 ? '' : 's'} closed`;

  let state: ViewState;
  if (!resp.enabled) {
    state = 'off';
    statusEl.textContent = 'All filter lists are off';
  } else if (!host) {
    state = 'na';
    statusEl.textContent = 'Not active on this page';
  } else if (resp.pausedOnCurrentHost) {
    state = 'paused';
    statusEl.textContent = 'Paused on this site';
  } else {
    state = 'active';
    statusEl.textContent = resp.strictOnCurrentHost ? 'Strict protection on' : 'Protection on';
  }
  setState(state);

  // Hide the pause button when there's no usable host — pausing a hostless
  // URL has no meaningful semantic.
  pauseBtn.hidden = !host || !resp.enabled;
  // The picker is useful only where cosmetic rules apply.
  pickBtn.hidden = state !== 'active';
  strictBtn.hidden = state !== 'active';
  strictHintEl.hidden = state !== 'active' || !resp.strictOnCurrentHost;
  strictBtn.setAttribute('aria-pressed', String(resp.strictOnCurrentHost));
  strictBtn.textContent = resp.strictOnCurrentHost
    ? 'Turn off strict blocking'
    : 'Block all pop-ups & outside scripts';
  strictBtn.title = resp.strictOnCurrentHost
    ? 'Go back to normal blocking on this site'
    : 'On this site: close every tab it opens to another site, and block scripts from other sites';
  if (host) {
    pauseBtn.textContent = resp.pausedOnCurrentHost ? 'Resume on this site' : 'Pause on this site';
    pauseBtn.dataset.host = host;
  }

  const n = resp.pausedHosts.length;
  resumeAllBtn.hidden = n === 0;
  pausedCountEl.textContent = String(n);
}

/**
 * Apply a mutation, re-render, then reload the active tab so the user sees
 * the new policy immediately (the current page was loaded under the old
 * one). The note tells them why the page is reloading.
 */
async function mutate(msg: Message): Promise<void> {
  pauseBtn.disabled = true;
  strictBtn.disabled = true;
  resumeAllBtn.disabled = true;
  const resp = await send(msg);
  pauseBtn.disabled = false;
  strictBtn.disabled = false;
  resumeAllBtn.disabled = false;
  render(resp);
  if (!resp.ok) {
    noteEl.textContent = 'Something went wrong — try again.';
    return;
  }
  noteEl.textContent = 'Reloading page…';
  await reloadActiveTab();
}

pauseBtn.addEventListener('click', () => {
  const host = pauseBtn.dataset.host;
  if (host) void mutate({ type: 'popup:toggle-pause', host });
});

strictBtn.addEventListener('click', () => {
  const host = pauseBtn.dataset.host;
  if (host) void mutate({ type: 'popup:toggle-strict', host });
});

pickBtn.addEventListener('click', async () => {
  pickBtn.disabled = true;
  const resp = await send({ type: 'popup:start-picker' });
  if (resp.ok) {
    window.close(); // get out of the way so the user can click the page
  } else {
    pickBtn.disabled = false;
    noteEl.textContent = "Can't pick elements on this page.";
  }
});

resumeAllBtn.addEventListener('click', () => {
  void mutate({ type: 'popup:resume-all' });
});

$('settings').addEventListener('click', () => {
  void chrome.runtime.openOptionsPage();
  window.close();
});

/**
 * Reload the active tab. Failures are non-fatal — most commonly the tab is
 * a chrome:// URL we can't reload.
 */
async function reloadActiveTab(): Promise<void> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id) await chrome.tabs.reload(tab.id);
  } catch (err) {
    console.debug('[popup] active tab reload failed', err);
  }
}

void send({ type: 'popup:get-state' }).then(render);

export {};
