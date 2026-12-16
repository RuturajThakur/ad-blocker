// Service worker entry.
//
// MV3 service workers are ephemeral: Chrome terminates them after ~30s of
// idle and wakes them up on any matching event. That means two things:
//   1. Never stash state in module-scoped variables expecting it to
//      survive — use chrome.storage or re-derive on wake-up.
//   2. Do as little as possible in each event handler. Long-running work
//      keeps the SW alive (fine) but also keeps the user's battery drain
//      higher than necessary.
//
// Our SW's responsibilities are narrow:
//   - Reconcile the *enabled* set of DNR rulesets against user prefs in
//     chrome.storage.sync. Prefs are keyed by *source* id (the user-facing
//     list name — `easylist`, `easyprivacy`); the manifest declares the
//     underlying *chunk* ids (`easylist-1`, `easylist-2`, ...). The SW
//     translates source → chunk set here. See shared/messages.ts for why
//     the two namespaces exist.
//   - Reconcile a DNR *dynamic* rule against the per-site pause list in
//     chrome.storage.local. All paused eTLD+1s share one allowAllRequests
//     rule. The storage list is the source of truth; the rule persists
//     across restarts and is re-reconciled on startup defensively.
//   - Run the cosmetic-refresh alarm (slice 5.5). chrome.alarms fires
//     ~weekly; the SW fetches each enabled list from upstream, compiles
//     it via the wasm pipeline, and stashes the fresh `CosmeticBundle` in
//     chrome.storage.local. The content script reads from storage first,
//     falling back to the bundled `assets/cosmetic-<id>.json` files.
//     DNR rules are NOT auto-refreshed — Chrome's 5,000-rule cap on
//     dynamic rules makes that architecturally impossible in MV3.
//   - Respond to `popup:get-state` and the pause-toggle messages with
//     enough info to populate the popup.
//
// The static DNR rules themselves live in compile-time ruleset files
// (see scripts/build-rulesets.ts). The SW does not manipulate static
// rules at runtime — that's Chrome's job, off the manifest.

import { etldPlusOne } from '../shared/etld.js';
import {
  AUTO_REFRESH_KEY,
  CHUNK_IDS,
  COSMETIC_REFRESH_ALARM,
  COSMETIC_STORAGE_PREFIX,
  PAUSED_HOSTS_KEY,
  PAUSE_RULE_ID_BASE,
  PAUSE_RULE_ID_MAX,
  PAUSE_RULE_PRIORITY,
  SOURCE_IDS,
  TOGGLE_PAUSE_COMMAND,
  chunksForSource,
  type Message,
  type Response,
} from '../shared/messages.js';
import { readPausedHosts, readSourcePrefs, readStrictHosts } from '../shared/prefs.js';
import {
  blockedCountForTab,
  initBadgeStyling,
  updateBadgeForAllTabs,
  updateBadgeForTab,
} from './badge.js';
import {
  applyCosmetics,
  invalidateCosmetics,
  invalidateUserCosmetics,
  warmCosmetics,
} from './cosmetics.js';
import {
  PICKER_MENU_ID,
  addRuleFromPicker,
  removeRule,
  replaceRules,
  setupPickerMenu,
  startPicker,
} from './picker.js';
import { USER_RULES_KEY } from '../shared/user-rules.js';
import { CUSTOM_COSMETIC_KEY } from '../shared/custom-filters.js';
import { saveAndApplyCustomFilters } from './custom-filters.js';
import { reconcileStrictRule, replaceStrictHosts, toggleStrictHost } from './strict-sites.js';
import {
  affectsPopupRules,
  invalidatePopupRules,
  popupsClosedForTab,
  setupPopupBlocker,
} from './popup-blocker.js';

// Event listeners must be registered synchronously at top level so Chrome
// wakes this worker for them.
setupPopupBlocker();
import { runRefresh, setupRefreshAlarm } from './refresh.js';

/**
 * Reconcile the DNR chunk enable state against the user's source-level
 * prefs. Expands each enabled source into its chunk set, then diffs
 * against Chrome's currently-enabled set.
 *
 * Chrome's updateEnabledRulesets takes two lists: ids to enable, ids to
 * disable. We only send the delta — no-op calls are cheap but clutter the
 * extension DevTools activity log.
 */
async function reconcileRulesets(): Promise<void> {
  const prefs = await readSourcePrefs();
  const currentEnabled = new Set(
    await chrome.declarativeNetRequest.getEnabledRulesets(),
  );

  // Build the target set by expanding each enabled source into chunks.
  // Disabled sources contribute nothing — their chunks land in the
  // "should be disabled" bucket below by virtue of not being here.
  const wantedEnabled = new Set<string>();
  for (const sourceId of SOURCE_IDS) {
    if (prefs[sourceId]) {
      for (const chId of chunksForSource(sourceId)) {
        wantedEnabled.add(chId);
      }
    }
  }

  const enableRulesetIds: string[] = [];
  const disableRulesetIds: string[] = [];
  // Iterate over every declared chunk — that way we also correct chunks
  // Chrome silently disabled under us (quota hits, etc.), not just ones
  // the user just toggled. CHUNK_IDS is the source of truth for "what the
  // manifest declares".
  for (const chId of CHUNK_IDS) {
    const wantOn = wantedEnabled.has(chId);
    const isOn = currentEnabled.has(chId);
    if (wantOn && !isOn) enableRulesetIds.push(chId);
    if (!wantOn && isOn) disableRulesetIds.push(chId);
  }

  if (enableRulesetIds.length === 0 && disableRulesetIds.length === 0) return;
  await chrome.declarativeNetRequest.updateEnabledRulesets({
    enableRulesetIds,
    disableRulesetIds,
  });
  console.debug('[sw] rulesets reconciled', { enableRulesetIds, disableRulesetIds });
}

// ---------------------------------------------------------------------------
// Pause-on-host: storage + DNR dynamic rule.
// ---------------------------------------------------------------------------

/** Write paused hosts back, normalised: lowercased, deduped, sorted. */
async function writePausedHosts(hosts: string[]): Promise<void> {
  const normalised = Array.from(
    new Set(hosts.map((h) => h.toLowerCase())),
  ).sort();
  await chrome.storage.local.set({ [PAUSED_HOSTS_KEY]: normalised });
}

/**
 * Serialize all pause-rule reconciliations through a single promise chain.
 *
 * We have *two* triggers that both call `reconcilePauseRules`:
 *   1. The message handlers (toggle / resume-all), which await it directly
 *      so they can return fresh state to the popup.
 *   2. The `chrome.storage.onChanged` listener, which fires asynchronously
 *      after every storage write — including the writes the message
 *      handlers themselves perform.
 *
 * Without serialization, those two paths race on every toggle: both call
 * `getSessionRules`, both compute the same `removeRuleIds`, both try to
 * add a rule at id 100000, and one of them throws "duplicate rule id".
 * That rejection propagated up the message handler with no `.catch()` and
 * left the popup's `await send(...)` hanging forever — visible as the
 * pause button getting disabled and never coming back.
 *
 * A queue-of-one is enough: the second call simply waits for the first to
 * finish and then re-reads storage, which by then reflects the latest
 * write. Failures are caught here so they don't poison the queue.
 */
let pauseReconcileQueue: Promise<void> = Promise.resolve();
function reconcilePauseRules(): Promise<void> {
  pauseReconcileQueue = pauseReconcileQueue
    .catch(() => undefined)
    .then(() => doReconcilePauseRules());
  return pauseReconcileQueue;
}

/**
 * Rebuild the pause rule from the current paused-hosts list. Always invoked
 * through the `reconcilePauseRules` queue above — never call this directly.
 *
 * All paused hosts share ONE dynamic `allowAllRequests` rule whose
 * `requestDomains` lists every paused eTLD+1. Chrome already treats
 * `requestDomains: ["example.com"]` as "example.com or any subdomain".
 * Compared with the earlier one-session-rule-per-host design:
 *   - It uses 1 of the 5,000 dynamic/session rule slots regardless of how
 *     many sites are paused, so a long pause list can't overflow the cap
 *     and fail the whole update.
 *   - Dynamic rules persist across browser restarts, so pauses apply from
 *     the very first request after launch instead of after the SW
 *     rehydrates them.
 *
 * Priority sits above the static-rule ladder (1..4) so it wins all
 * conflicts, and `allowAllRequests` extends the allow to the whole frame
 * tree once it matches the main_frame request.
 */
async function doReconcilePauseRules(): Promise<void> {
  const hosts = await readPausedHosts();
  const inOurRange = (r: chrome.declarativeNetRequest.Rule): boolean =>
    r.id >= PAUSE_RULE_ID_BASE && r.id <= PAUSE_RULE_ID_MAX;

  // Legacy cleanup: earlier versions kept one *session* rule per host in
  // this id range. Remove any so they can't shadow the dynamic rule.
  const legacy = (await chrome.declarativeNetRequest.getSessionRules()).filter(inOurRange);
  if (legacy.length > 0) {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: legacy.map((r) => r.id),
    });
  }

  const existing = (await chrome.declarativeNetRequest.getDynamicRules()).filter(inOurRange);

  // @types/chrome models RuleActionType and ResourceType as string enums,
  // so plain literals need narrow casts; the rest stays strictly typed.
  const addRules: chrome.declarativeNetRequest.Rule[] =
    hosts.length === 0
      ? []
      : [
          {
            id: PAUSE_RULE_ID_BASE,
            priority: PAUSE_RULE_PRIORITY,
            action: {
              type: 'allowAllRequests' as chrome.declarativeNetRequest.RuleActionType,
            },
            condition: {
              requestDomains: hosts,
              // allowAllRequests only accepts main_frame / sub_frame.
              resourceTypes: [
                'main_frame',
                'sub_frame',
              ] as chrome.declarativeNetRequest.ResourceType[],
            },
          },
        ];

  if (existing.length === 0 && addRules.length === 0) return;
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: existing.map((r) => r.id),
    addRules,
  });
  console.debug('[sw] pause rule reconciled', { hosts });
}

/**
 * Toggle pause for a host. Returns the new paused state for that host so
 * the caller (popup) can update its UI without a follow-up read.
 */
async function togglePauseForHost(host: string): Promise<boolean> {
  const lower = host.toLowerCase();
  const hosts = await readPausedHosts();
  const idx = hosts.indexOf(lower);
  if (idx >= 0) {
    hosts.splice(idx, 1);
  } else {
    hosts.push(lower);
  }
  await writePausedHosts(hosts);
  await reconcilePauseRules();
  return idx < 0;
}

/** Clear all paused hosts. Used by the "Resume everywhere" affordance. */
async function clearAllPauses(): Promise<void> {
  await writePausedHosts([]);
  await reconcilePauseRules();
}

// ---------------------------------------------------------------------------
// Lifecycle hooks.
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener((details) => {
  console.debug('[sw] onInstalled', details.reason);
  // Fire-and-forget — no one is awaiting this. Failures log to the SW
  // console; Chrome keeps the extension loaded either way.
  void reconcileRulesets();
  void reconcilePauseRules();
  void reconcileStrictRule();
  // Badge styling (colors) is global; the count is per-tab and gets
  // populated for the currently-focused tab here so the user sees a badge
  // immediately after install, not only after their next tab switch.
  void initBadgeStyling().then(() => updateBadgeForAllTabs());
  // Schedule the cosmetic-refresh alarm. setupRefreshAlarm is gated on
  // the user's autoRefresh preference and is idempotent (won't reset an
  // already-running schedule), so it's safe on every onInstalled.
  void setupRefreshAlarm();
  // Install or update means new bundled cosmetic assets; any persisted
  // merged bundle was built from the old ones.
  invalidateCosmetics();
  warmCosmetics();
  // Re-compile custom rules after install/update: a newer compiler may
  // emit different rules for the same text. No-op when there are none.
  void saveAndApplyCustomFilters().catch((err: unknown) =>
    console.warn('[sw] custom filters re-apply failed', err),
  );
  void setupPickerMenu().catch((err: unknown) =>
    console.warn('[sw] context menu setup failed', err),
  );
});

// "Hide element…" context-menu entry → picker in the frame that was
// right-clicked, so elements inside iframes can be picked too.
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== PICKER_MENU_ID || tab?.id === undefined) return;
  startPicker(tab.id, info.frameId ?? 0).catch((err: unknown) =>
    console.warn('[sw] startPicker failed', err),
  );
});

chrome.runtime.onStartup.addListener(() => {
  console.debug('[sw] onStartup');
  void reconcileRulesets();
  // The dynamic pause rule persists across restarts; reconcile anyway in
  // case storage and DNR drifted (e.g. a crash between the two writes).
  void reconcilePauseRules();
  void reconcileStrictRule();
  // Re-apply badge styling — Chrome persists the bg/text color within a
  // session but a browser restart resets them, so we set them again.
  void initBadgeStyling().then(() => updateBadgeForAllTabs());
  // Alarms persist across browser restarts (chrome.alarms is durable),
  // but we still call setupRefreshAlarm here defensively in case the
  // alarm was somehow cleared between sessions or the user toggled
  // autoRefresh while the browser was closed.
  void setupRefreshAlarm();
  // Load (or rebuild) the merged cosmetic bundle before the first page asks.
  warmCosmetics();
});

/**
 * Invalidate the merged cosmetic bundle and rebuild it shortly after.
 * Debounced because a refresh pass writes one `cosmetic:<id>` key per
 * source in quick succession; each write would otherwise trigger its own
 * full merge + offscreen validation.
 */
let cosmeticRebuildTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleCosmeticRebuild(): void {
  invalidateCosmetics();
  clearTimeout(cosmeticRebuildTimer);
  cosmeticRebuildTimer = setTimeout(warmCosmetics, 1_000);
}

// Cosmetic-refresh alarm fires on schedule (~weekly) and runs the
// fetch/compile/store loop. We re-check the autoRefresh pref inside
// setupRefreshAlarm rather than gating here; that way a quickly-toggled
// preference takes effect on the *next* schedule reconcile rather than
// silently mid-run.
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== COSMETIC_REFRESH_ALARM) return;
  console.debug('[sw] cosmetic-refresh alarm fired');
  void runRefresh();
});

// Keyboard shortcut: toggle pause for the active tab's site, then reload
// so the page reflects the new policy (same behaviour as the popup button).
chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== TOGGLE_PAUSE_COMMAND) return;
  const host = tab?.url ? etldPlusOne(tab.url) : null;
  if (!host || tab?.id === undefined) return;
  const tabId = tab.id;
  togglePauseForHost(host)
    .then(() => chrome.tabs.reload(tabId))
    .catch((err: unknown) => console.warn('[sw] toggle-pause command failed', err));
});

// Badge update triggers. Chrome maintains the blocked count itself
// (displayActionCountAsBadgeText); we only need to re-sync the paused
// override when a tab's URL changes (it may have moved onto / off a paused
// site) or when the pause list changes (see storage.onChanged below).
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url !== undefined || changeInfo.status === 'loading') {
    void updateBadgeForTab(tabId);
  }
});

// React to options-page changes immediately without waiting for the next
// SW restart. We listen on both areas:
//   - `sync`: where options/index.ts writes per-source enable prefs and
//     the autoRefresh toggle. Source-pref changes drive ruleset reconcile;
//     autoRefresh changes drive the alarm install / clear.
//   - `local`: where pause toggles persist `pausedHosts`. Watching this
//     keeps the SW honest even if a future caller writes to the key
//     without going through `togglePauseForHost` (e.g. an importer).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync') {
    // Per-source enable prefs and the autoRefresh toggle live in `sync`.
    // The reconcileRulesets() pass is unconditional (cheap, only delta-
    // applies) but the alarm setup needs to react specifically to
    // autoRefresh flipping — clearing or re-installing the schedule.
    void reconcileRulesets();
    if (AUTO_REFRESH_KEY in changes) {
      void setupRefreshAlarm();
    }
    if (SOURCE_IDS.some((id) => id in changes)) {
      scheduleCosmeticRebuild();
      invalidatePopupRules();
    }
  } else if (area === 'local') {
    if (PAUSED_HOSTS_KEY in changes) {
      void reconcilePauseRules();
      void updateBadgeForAllTabs();
    }
    // A refreshed per-source bundle landed (slice 5.5 auto-refresh).
    if (Object.keys(changes).some((k) => k.startsWith(COSMETIC_STORAGE_PREFIX))) {
      scheduleCosmeticRebuild();
    }
    if (USER_RULES_KEY in changes || CUSTOM_COSMETIC_KEY in changes) {
      invalidateUserCosmetics();
    }
    if (affectsPopupRules(Object.keys(changes))) invalidatePopupRules();
  }
});

// ---------------------------------------------------------------------------
// Message router.
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((raw: unknown, sender, sendResponse) => {
  // Content-script cosmetics request. Routed separately from the popup
  // `Message` union because it needs `sender` (tab, frame, document ids).
  const rawType = (raw as { type?: unknown } | null)?.type;
  if (rawType === 'picker:add-rule') {
    addRuleFromPicker(sender, (raw as { selector?: unknown }).selector)
      .then(sendResponse)
      .catch((err: unknown) => {
        console.warn('[sw] picker add-rule failed', err);
        sendResponse({ ok: false, error: 'Could not save the rule' });
      });
    return true;
  }
  if (rawType === 'cs:apply-cosmetics') {
    applyCosmetics(sender)
      .then(() => sendResponse({ ok: true }))
      .catch((err: unknown) => {
        console.debug('[sw] applyCosmetics failed', { url: sender.url, err });
        sendResponse({ ok: false, error: String(err) });
      });
    return true;
  }

  // The onMessage callback must `return true` for async responses, which
  // tells Chrome to keep the message port open until sendResponse fires.
  // We return true unconditionally below so every branch stays uniform.
  //
  // CRITICAL: every code path here must end in `sendResponse(...)`. If
  // handleMessage rejects without a catch, sendResponse never fires,
  // Chrome holds the channel open, and the popup's `await send(...)`
  // hangs indefinitely (the user sees the pause button stuck disabled,
  // no UI update, no auto-reload). The catch wrapper is the safety net.
  handleMessage(raw)
    .then(sendResponse)
    .catch((err: unknown) => {
      console.error('[sw] handleMessage threw', err);
      const message =
        err instanceof Error ? err.message : String(err ?? 'unknown error');
      sendResponse({ ok: false, error: message });
    });
  return true;
});

async function handleMessage(raw: unknown): Promise<Response> {
  // Narrow aggressively — the SW is a message-receiver; never trust the
  // input's shape. An errant popup version or a debugger-injected message
  // should fail cleanly, not crash the SW.
  if (!raw || typeof raw !== 'object' || !('type' in raw)) {
    return { ok: false, error: 'malformed message' };
  }
  const msg = raw as Message;
  switch (msg.type) {
    case 'popup:get-state':
      return popupGetState();
    case 'popup:toggle-pause': {
      if (!msg.host) {
        return { ok: false, error: 'toggle-pause requires a non-empty host' };
      }
      await togglePauseForHost(msg.host);
      // Re-derive state after the toggle so the popup's UI reflects truth
      // rather than guessing from its own pre-toggle snapshot.
      return popupGetState();
    }
    case 'popup:resume-all':
      await clearAllPauses();
      return popupGetState();
    case 'popup:toggle-strict': {
      const host = typeof msg.host === 'string' ? etldPlusOne(msg.host) : null;
      if (!host) return { ok: false, error: 'toggle-strict requires a host' };
      await toggleStrictHost(host);
      return popupGetState();
    }
    case 'options:set-strict-hosts':
      if (!Array.isArray(msg.hosts)) {
        return { ok: false, error: 'set-strict-hosts requires a hosts array' };
      }
      await replaceStrictHosts(msg.hosts.filter((h): h is string => typeof h === 'string'));
      return popupGetState();
    case 'options:refresh-now':
      await runRefresh();
      return popupGetState();
    case 'popup:start-picker': {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.id === undefined) return { ok: false, error: 'no active tab' };
      await startPicker(tab.id);
      return popupGetState();
    }
    case 'options:remove-user-rule':
      if (typeof msg.host !== 'string' || typeof msg.selector !== 'string') {
        return { ok: false, error: 'remove-user-rule requires host and selector' };
      }
      await removeRule(msg.host, msg.selector);
      return popupGetState();
    case 'options:set-user-rules':
      if (!Array.isArray(msg.rules)) {
        return { ok: false, error: 'set-user-rules requires a rules array' };
      }
      await replaceRules(msg.rules);
      return popupGetState();
    case 'options:save-custom-filters':
      if (typeof msg.text !== 'string') {
        return { ok: false, error: 'save-custom-filters requires text' };
      }
      await saveAndApplyCustomFilters(msg.text);
      return popupGetState();
    case 'options:set-paused-hosts': {
      if (!Array.isArray(msg.hosts)) {
        return { ok: false, error: 'set-paused-hosts requires a hosts array' };
      }
      const hosts = msg.hosts
        .map((h) => (typeof h === 'string' ? etldPlusOne(h.trim()) : null))
        .filter((h): h is string => h !== null);
      await writePausedHosts(hosts);
      await reconcilePauseRules();
      return popupGetState();
    }
    default: {
      // Exhaustive-check — if `Message` grows a new variant and this
      // switch isn't updated, TS refuses to compile.
      const _exhaustive: never = msg;
      return { ok: false, error: `unknown message ${JSON.stringify(_exhaustive)}` };
    }
  }
}

async function popupGetState(): Promise<Response> {
  const enabledRulesetIds = await chrome.declarativeNetRequest.getEnabledRulesets();
  const blockedCount = await approximateBlockedCount();
  const popupsClosed = await chrome.tabs
    .query({ active: true, currentWindow: true })
    .then(([tab]) => popupsClosedForTab(tab?.id))
    .catch(() => 0);
  const currentHost = await currentTabHost();
  const pausedHosts = await readPausedHosts();
  const pausedOnCurrentHost =
    currentHost !== null && pausedHosts.includes(currentHost);
  const strictOnCurrentHost =
    currentHost !== null && (await readStrictHosts()).includes(currentHost);
  return {
    ok: true,
    // "Enabled" at the popup level means *any* chunk is active. If every
    // source is disabled the enabled-set is empty and the popup says
    // paused. A partially-enabled source shouldn't happen — the SW only
    // toggles source-granularity — but the read-side is forgiving either
    // way.
    enabled: enabledRulesetIds.length > 0,
    blockedCount,
    popupsClosed,
    enabledRulesetIds,
    currentHost,
    pausedOnCurrentHost,
    strictOnCurrentHost,
    pausedHosts,
  };
}

/**
 * Resolve the active tab's URL into an eTLD+1, or `null` if we can't —
 * which covers chrome:// pages, IP addresses, localhost, and any tab the
 * SW can't see (rare, but possible during quick window switches).
 */
async function currentTabHost(): Promise<string | null> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.url) return null;
    return etldPlusOne(tab.url);
  } catch (err) {
    console.debug('[sw] currentTabHost failed', err);
    return null;
  }
}

/** Blocked-request count for the active tab's current page, as shown on
 *  the badge (Chrome's native per-page DNR action count). */
async function approximateBlockedCount(): Promise<number> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab?.id !== undefined ? await blockedCountForTab(tab.id) : 0;
  } catch (err) {
    console.debug('[sw] approximateBlockedCount failed', err);
    return 0;
  }
}

export {};
