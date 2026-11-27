// Action-icon badge.
//
// The blocked-request count is rendered by Chrome itself via
// `declarativeNetRequest.setExtensionActionOptions({
//   displayActionCountAsBadgeText: true })`. We used to compute it with
// `getMatchedRules`, which had two problems:
//   - It counts matches for the *tab* over a rolling window, so the
//     previous page's blocks leaked into the new page's number.
//   - It is quota-limited (20 calls / 10 min). Calling it on every tab
//     switch and page load exhausted the quota, after which it threw and the
//     badge silently froze.
// Chrome's native action count is per page (reset on navigation), free,
// and updates live as requests are blocked — including late XHR.
//
// We only take over the badge on paused tabs: a tab-specific `setBadgeText`
// overrides the native count, and `text: null` removes the override again.

import { etldPlusOne } from '../shared/etld.js';
import { isHostPaused } from '../shared/prefs.js';

/**
 * Badge colors:
 *   - Active (#D93025, Chrome's own action red): blocking on this tab.
 *   - Paused (#3578E5, blue): the user paused this site; badge reads "OFF".
 */
const BADGE_BG_ACTIVE = '#D93025';
const BADGE_BG_PAUSED = '#3578E5';
const BADGE_TEXT_COLOR = '#FFFFFF';

/** Badge text on paused tabs. Three chars fits the badge comfortably. */
const PAUSED_BADGE_TEXT = 'OFF';

/**
 * Apply global badge configuration. Called on install / startup; cheap and
 * idempotent. `setBadgeTextColor` is Chrome 110+, below our 120 minimum.
 */
export async function initBadgeStyling(): Promise<void> {
  await chrome.declarativeNetRequest.setExtensionActionOptions({
    displayActionCountAsBadgeText: true,
  });
  await chrome.action.setBadgeBackgroundColor({ color: BADGE_BG_ACTIVE });
  await chrome.action.setBadgeTextColor({ color: BADGE_TEXT_COLOR });
}

/**
 * Sync one tab's badge with its pause state. Paused → blue "OFF" override.
 * Otherwise → clear any override so Chrome's native action count shows,
 * and reset the per-tab color (per-tab overrides stick until cleared).
 *
 * Failures are swallowed: tabs can close mid-call, and chrome:// tabs
 * reject some action calls. Debug-level so it's visible when hunting bugs.
 */
export async function updateBadgeForTab(tabId: number): Promise<void> {
  try {
    const tab = await chrome.tabs.get(tabId);
    const paused = tab.url ? await isHostPaused(etldPlusOne(tab.url)) : false;
    await chrome.action.setBadgeBackgroundColor({
      color: paused ? BADGE_BG_PAUSED : BADGE_BG_ACTIVE,
      tabId,
    });
    await chrome.action.setBadgeText({
      // `null` removes the tab-specific text so the native count shows.
      // @types/chrome's `action` typings omit null; the API accepts it.
      text: paused ? PAUSED_BADGE_TEXT : (null as unknown as string),
      tabId,
    });
  } catch (err) {
    console.debug('[sw] updateBadgeForTab failed', { tabId, err });
  }
}

/** Sync every open tab's badge — used after pause-list changes, which can
 *  affect tabs other than the active one (e.g. "Resume everywhere"). */
export async function updateBadgeForAllTabs(): Promise<void> {
  try {
    const tabs = await chrome.tabs.query({});
    await Promise.all(
      tabs.map((t) => (t.id !== undefined ? updateBadgeForTab(t.id) : undefined)),
    );
  } catch (err) {
    console.debug('[sw] updateBadgeForAllTabs failed', err);
  }
}

/**
 * Blocked-action count for a tab, as Chrome is displaying it. With the
 * `declarativeNetRequestFeedback` permission, `getBadgeText` returns the
 * real native count (not a placeholder). Paused tabs return "OFF" → 0.
 */
export async function blockedCountForTab(tabId: number): Promise<number> {
  try {
    return parseBadgeCount(await chrome.action.getBadgeText({ tabId }));
  } catch (err) {
    console.debug('[sw] blockedCountForTab failed', err);
    return 0;
  }
}

/** Parse badge text into a count; anything non-numeric is 0. */
export function parseBadgeCount(text: string): number {
  const n = Number.parseInt(text, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
