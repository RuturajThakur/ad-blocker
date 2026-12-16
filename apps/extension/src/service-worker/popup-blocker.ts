// Popup closer: when a page opens a new tab/window whose URL matches a
// `$popup` rule, close it.
//
// Flow:
//   1. `webNavigation.onCreatedNavigationTarget` tells us tab N was opened
//      by (sourceTabId, sourceFrameId). We start watching N for a few
//      seconds and look up the opener frame's URL (the page that opened it).
//   2. Each top-frame navigation in N during that window (the initial URL,
//      JS redirects via onBeforeNavigate, server redirects' final URL via
//      onCommitted) is matched against the enabled lists' popup rules plus
//      the user's custom ones.
//   3. On `block`, the tab is closed and counted against the opener tab.
//      If the opening site is in strict mode, any address on another site is
//      closed too, unless an exception rule allows it (e.g. sign-in pages).
//
// Only tabs opened *by a page* are considered, so typing an ad domain into
// the address bar or opening a bookmark is never affected. Sites the user
// paused are left alone.

import { etldPlusOne } from '../shared/etld.js';
import type { SourceId } from '../shared/messages.js';
import { isHostPaused, readEnabledSources, readStrictHosts } from '../shared/prefs.js';
import {
  CUSTOM_POPUP_KEY,
  POPUP_RULES_PREFIX,
  PopupMatcher,
  isCrossSite,
  isPopupRuleList,
  popupRulesAssetPath,
  popupRulesStorageKey,
  type PopupRule,
} from '../shared/popup-rules.js';

/** How long after opening we keep checking a new tab's navigations.
 *  Pop-unders often bounce through a redirect chain first. */
const WATCH_MS = 8_000;
/** chrome.storage.session key: popups closed per opener tab id. */
const CLOSED_KEY = 'popupsClosed';

interface Opener {
  /** URL of the frame that opened the tab (what `domain=` refers to). */
  frame: string | null;
  /** URL of the page the user is on. Differs from `frame` for ad iframes;
   *  pause and strict mode go by this one. */
  page: string | null;
}

interface Watched {
  opener: Promise<Opener>;
  openerTabId: number;
  until: number;
}

const watched = new Map<number, Watched>();

// ---------------------------------------------------------------------------
// Rules: enabled sources (refreshed copy in storage, else bundled asset)
// plus custom rules. Built lazily, dropped on any relevant storage change.
// ---------------------------------------------------------------------------

let matcherPromise: Promise<PopupMatcher> | null = null;

export function invalidatePopupRules(): void {
  matcherPromise = null;
}

/** Storage keys whose change should drop the cached matcher. */
export function affectsPopupRules(changedKeys: readonly string[]): boolean {
  return changedKeys.some((k) => k === CUSTOM_POPUP_KEY || k.startsWith(POPUP_RULES_PREFIX));
}

async function loadSourceRules(id: SourceId): Promise<PopupRule[]> {
  try {
    const key = popupRulesStorageKey(id);
    const v: unknown = (await chrome.storage.local.get([key]))[key];
    if (isPopupRuleList(v)) return v;
  } catch (err) {
    console.debug(`[popup] storage read failed for ${id}`, err);
  }
  try {
    const res = await fetch(chrome.runtime.getURL(popupRulesAssetPath(id)));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const v: unknown = await res.json();
    if (isPopupRuleList(v)) return v;
  } catch (err) {
    console.warn(`[popup] rules unavailable for ${id}`, err);
  }
  return [];
}

async function buildMatcher(): Promise<PopupMatcher> {
  const sources = await readEnabledSources().catch(() => [] as SourceId[]);
  const lists = await Promise.all(sources.map(loadSourceRules));
  try {
    const v: unknown = (await chrome.storage.local.get([CUSTOM_POPUP_KEY]))[CUSTOM_POPUP_KEY];
    if (isPopupRuleList(v)) lists.push(v);
  } catch (err) {
    console.debug('[popup] custom rules read failed', err);
  }
  return new PopupMatcher(lists.flat());
}

function getMatcher(): Promise<PopupMatcher> {
  if (!matcherPromise) {
    const p = buildMatcher().catch((err: unknown) => {
      if (matcherPromise === p) matcherPromise = null;
      throw err;
    });
    matcherPromise = p;
  }
  return matcherPromise;
}

// ---------------------------------------------------------------------------
// Counting (per opener tab, for the toolbar popup).
// ---------------------------------------------------------------------------

let countQueue: Promise<unknown> = Promise.resolve();

function bumpClosedCount(openerTabId: number): void {
  countQueue = countQueue
    .catch(() => undefined)
    .then(async () => {
      const s = await chrome.storage.session.get([CLOSED_KEY]);
      const counts = (s[CLOSED_KEY] ?? {}) as Record<string, number>;
      counts[openerTabId] = (counts[openerTabId] ?? 0) + 1;
      await chrome.storage.session.set({ [CLOSED_KEY]: counts });
    });
}

/** Popups closed so far that were opened by this tab (this session). */
export async function popupsClosedForTab(tabId: number | undefined): Promise<number> {
  if (tabId === undefined) return 0;
  try {
    const s = await chrome.storage.session.get([CLOSED_KEY]);
    return ((s[CLOSED_KEY] ?? {}) as Record<string, number>)[tabId] ?? 0;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Watching new tabs.
// ---------------------------------------------------------------------------

async function readOpener(tabId: number, frameId: number): Promise<Opener> {
  const [frame, tab] = await Promise.all([
    chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => null),
    chrome.tabs.get(tabId).catch(() => null),
  ]);
  const page = tab?.url ?? null;
  const frameUrl = frame?.url && /^https?:/i.test(frame.url) ? frame.url : page;
  return { frame: frameUrl, page: page ?? frameUrl };
}

/** Strict mode: does this tab leave a site the user locked down? */
async function leavesStrictSite(url: string, page: string | null): Promise<boolean> {
  const site = page ? etldPlusOne(page) : null;
  if (!page || !site || !isCrossSite(url, page)) return false;
  return (await readStrictHosts().catch(() => [] as string[])).includes(site);
}

async function check(tabId: number, url: string): Promise<void> {
  const w = watched.get(tabId);
  if (!w) return;
  if (Date.now() > w.until) {
    watched.delete(tabId);
    return;
  }
  if (!/^https?:/i.test(url)) return; // about:blank while the opener writes it
  const opener = await w.opener;
  if (opener.page && (await isHostPaused(etldPlusOne(opener.page)))) return;
  const verdict = (await getMatcher()).match(url, opener.frame);
  if (verdict === 'allow') return;
  if (verdict !== 'block' && !(await leavesStrictSite(url, opener.page))) return;
  if (!watched.has(tabId)) return;
  watched.delete(tabId);
  try {
    await chrome.tabs.remove(tabId);
    bumpClosedCount(w.openerTabId);
  } catch (err) {
    console.debug('[popup] close failed (already gone?)', err);
  }
}

/** Register listeners. Must run synchronously at SW top level so Chrome
 *  wakes the worker for these events. */
export function setupPopupBlocker(): void {
  chrome.webNavigation.onCreatedNavigationTarget.addListener((d) => {
    watched.set(d.tabId, {
      opener: readOpener(d.sourceTabId, d.sourceFrameId),
      openerTabId: d.sourceTabId,
      until: Date.now() + WATCH_MS,
    });
    void check(d.tabId, d.url);
  });
  chrome.webNavigation.onBeforeNavigate.addListener((d) => {
    if (d.frameId === 0 && watched.has(d.tabId)) void check(d.tabId, d.url);
  });
  chrome.webNavigation.onCommitted.addListener((d) => {
    if (d.frameId === 0 && watched.has(d.tabId)) void check(d.tabId, d.url);
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    watched.delete(tabId);
  });
}
