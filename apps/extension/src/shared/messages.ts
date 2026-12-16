// Shared contracts between the extension's contexts: message shapes (popup,
// content script, offscreen document ↔ SW), filter-source ids and their
// chunking, storage keys, and DNR / refresh constants.
//
// The content script sends one tiny `cs:apply-cosmetics` message per frame;
// the SW owns cosmetic matching and injection (service-worker/cosmetics.ts).

/** Narrow union of every message the SW can receive. The SW's onMessage
 *  handler switches exhaustively on `type` so adding a new variant is a
 *  compile-time prompt to handle it. */
export type Message =
  | { type: 'popup:get-state' }
  /** Toggle pause for a specific eTLD+1. Popup is responsible for
   *  resolving the active tab's URL into a host before sending — the SW
   *  doesn't redo that work because it would have to query `tabs` with
   *  the popup's permissions anyway. `null` host should never be sent;
   *  the popup hides the button when it can't derive one. */
  | { type: 'popup:toggle-pause'; host: string }
  /** Clear all paused hosts. "Resume everywhere" affordance. */
  | { type: 'popup:resume-all' }
  /** Options page "Update now": run a cosmetic refresh pass immediately
   *  and reply once it finishes (success is visible via the
   *  `COSMETIC_LAST_REFRESHED_KEY` timestamp). */
  | { type: 'options:refresh-now' }
  /** Options page settings import: replace the paused-hosts list. The SW
   *  normalises each entry to its eTLD+1 and drops invalid ones. */
  | { type: 'options:set-paused-hosts'; hosts: string[] }
  /** Popup / options: turn strict mode on or off for a site (eTLD+1). */
  | { type: 'popup:toggle-strict'; host: string }
  /** Settings import: replace the strict-sites list. */
  | { type: 'options:set-strict-hosts'; hosts: string[] }
  /** Popup "Hide an element": inject the picker into the active tab. */
  | { type: 'popup:start-picker' }
  /** Options "My filters": delete one user rule. */
  | { type: 'options:remove-user-rule'; host: string; selector: string }
  /** Settings import: replace all user rules (sanitized by the SW). */
  | { type: 'options:set-user-rules'; rules: unknown[] }
  /** Options "Custom rules": store this filter text, compile, and apply.
   *  The outcome lands in `CUSTOM_STATUS_KEY` (shared/custom-filters.ts). */
  | { type: 'options:save-custom-filters'; text: string };

/** Name of the `commands` entry (manifest.json) that toggles pause on the
 *  active tab's site. */
export const TOGGLE_PAUSE_COMMAND = 'toggle-pause';

/** Content script → SW. Sent once per frame at document_start; the SW
 *  resolves the frame's cosmetic selectors and injects them with
 *  `chrome.scripting.insertCSS` (user origin) into the sender's document.
 *  Handled outside the popup `Message` router because it needs `sender`. */
export type ContentMessage =
  | { type: 'cs:apply-cosmetics' }
  /** Element picker → SW: save `selector` as a user rule for the sender
   *  tab's site and apply it right away. */
  | { type: 'picker:add-rule'; selector: string };

export type PickerResponse = { ok: true } | { ok: false; error: string };

/** SW → offscreen document: which of these selectors does Chrome accept? */
export type OffscreenMessage = {
  type: 'offscreen:validate-selectors';
  selectors: string[];
};
export type OffscreenResponse = { ok: true; rejected: string[] };

/** The SW's reply shape. Using a discriminated union on `ok` so callers
 *  have to check it before reading success fields.
 *
 *  `enabledRulesetIds` is the list of Chrome-level *chunk* ids currently
 *  enabled — not source ids. The popup only uses it to test for "any chunk
 *  enabled", so the distinction doesn't matter there, but future callers
 *  should know what they're reading.
 *
 *  `currentHost` is the eTLD+1 of the active tab, or `null` if we
 *  couldn't derive one (chrome:// page, localhost, IP address). The popup
 *  uses it to label the pause button and decide whether to render it. */
export type Response =
  | {
      ok: true;
      enabled: boolean;
      blockedCount: number;
      /** Ad pop-ups this tab opened that were closed (this session). */
      popupsClosed: number;
      enabledRulesetIds: string[];
      currentHost: string | null;
      pausedOnCurrentHost: boolean;
      /** Strict mode is on for `currentHost`. */
      strictOnCurrentHost: boolean;
      pausedHosts: string[];
    }
  | { ok: false; error: string };

// ---------------------------------------------------------------------------
// Source ↔ chunk namespaces.
//
// Chrome caps static rulesets at 30,000 rules each. Real EasyList /
// EasyPrivacy are well over that, so each user-facing "filter list source"
// is split across multiple Chrome-facing "chunk" rulesets. The options UI
// toggles *sources*; Chrome sees *chunks*. The SW translates between the
// two when reconciling.
//
// The numbers here are declared in two places and *must* agree:
//   - `SOURCE_IDS` + `CHUNKS_PER_SOURCE` below
//   - `declarative_net_request.rule_resources[]` in manifest.json
//
// If they drift, Chrome silently ignores chunks the manifest doesn't
// declare and rejects attempts to enable ids the manifest declares but the
// build script didn't write. Grep for `easylist-3` et al. before touching
// either file.
// ---------------------------------------------------------------------------

/** User-facing filter list sources — one per UI toggle and storage key.
 *
 *  Order matters for two things:
 *    - The options-page checkboxes render in this order.
 *    - The content script fetches per-source cosmetic bundles and merges
 *      them in this order. Dedup is set-based so the visible result is
 *      order-insensitive, but a stable iteration order keeps generated
 *      bundles byte-identical across builds.
 */
export const SOURCE_IDS = [
  'easylist',
  'easyprivacy',
  'easylist-cookie',
  'easylist-annoyances',
] as const;
export type SourceId = (typeof SOURCE_IDS)[number];

/**
 * Whether each source is enabled by default on first install.
 *
 * Policy:
 *   - `easylist` + `easyprivacy`: default ON. Baseline ad + tracker blocks
 *     every user expects from an ad blocker.
 *   - `easylist-cookie` + `easylist-annoyances`: default OFF. Annoyance
 *     lists block more aggressively (cookie banners, "support us by
 *     disabling" walls, newsletter overlays) and have a meaningful
 *     site-breakage rate on e-commerce / news flows. Mainstream blockers
 *     (uBO, AdBlock Plus, AdGuard) ship them off-by-default for the same
 *     reason — users who want them turn them on intentionally.
 *
 * Both the SW and the content script consult this map when storage hasn't
 * yet been written for a key; keeping one source of truth means the two
 * can never disagree about what "default" means.
 */
export const SOURCE_DEFAULTS: Readonly<Record<SourceId, boolean>> = {
  easylist: true,
  easyprivacy: true,
  'easylist-cookie': false,
  'easylist-annoyances': false,
};

/** How many ruleset chunks we pre-declare per source. Sized for ~50%
 *  headroom over the current real-list rule counts (EasyList ~60k,
 *  EasyPrivacy ~55k → 90k budget each). If a list outgrows this, bump the
 *  constant AND add the matching entries to manifest.json. */
export const CHUNKS_PER_SOURCE = 3;

/**
 * Deterministic chunk id for a (source, 1-based index) pair. Exposed as a
 * helper so the SW, build script, and tests all derive ids the same way.
 */
export function chunkId(sourceId: SourceId, index1Based: number): string {
  return `${sourceId}-${index1Based}`;
}

/** All chunk ids currently declared across the manifest. Flat — suitable
 *  for an `updateEnabledRulesets` call argument. */
export const CHUNK_IDS: readonly string[] = SOURCE_IDS.flatMap((id) =>
  Array.from({ length: CHUNKS_PER_SOURCE }, (_, i) => chunkId(id, i + 1)),
);

/** Chunk ids belonging to a single source. Order is stable (1..N). */
export function chunksForSource(sourceId: SourceId): string[] {
  return Array.from({ length: CHUNKS_PER_SOURCE }, (_, i) =>
    chunkId(sourceId, i + 1),
  );
}

// ---------------------------------------------------------------------------
// Pause-on-host storage + session-rule constants.
// ---------------------------------------------------------------------------

/**
 * Key in `chrome.storage.local` holding the array of paused eTLD+1 hosts.
 * Lives in `local`, not `sync`, because pause lists tend to grow over time
 * and `sync` has tight per-key quotas. List-enable prefs (which list is
 * on/off) stay in `sync` for cross-device parity — those are small and
 * stable.
 */
export const PAUSED_HOSTS_KEY = 'pausedHosts';

/**
 * ID range reserved for pause rules. Today a single dynamic rule at
 * `PAUSE_RULE_ID_BASE` covers every paused host; the range lets the SW
 * clean up its own rules (including legacy per-host session rules from
 * earlier versions) without touching rules another subsystem might add.
 */
export const PAUSE_RULE_ID_BASE = 100_000;
export const PAUSE_RULE_ID_MAX = 199_999;

/**
 * Priority for pause session rules. Must beat every static-rule priority
 * we emit (currently 1..4 — see network/emit.rs's priority ladder).
 * `allowAllRequests` at priority 5 wins all conflicts and applies to the
 * whole frame tree once it matches the main_frame request.
 */
export const PAUSE_RULE_PRIORITY = 5;

/** `chrome.storage.local` key: eTLD+1 hosts with strict mode on (block all
 *  third-party scripts, close tabs opened to other sites). */
export const STRICT_HOSTS_KEY = 'strictHosts';
/** The single dynamic rule covering every strict host. Outside the pause
 *  (100,000s) and custom-filter (200,000s) id ranges. */
export const STRICT_RULE_ID = 300_000;
/** Beats list rules and ordinary exceptions; a pause still wins, and so
 *  does an `@@…$important` custom rule (same priority, allow beats block). */
export const STRICT_RULE_PRIORITY = 4;

// ---------------------------------------------------------------------------
// Auto-refresh (slice 5.5).
//
// The SW periodically re-fetches each enabled source's upstream filter list,
// re-compiles the cosmetic side via the wasm compiler, and stashes the fresh
// `CosmeticBundle` in `chrome.storage.local`. The content script reads from
// storage first and falls back to the bundled `assets/cosmetic-<id>.json`
// (the build-time copy) when storage is empty.
//
// DNR rules (network blocks) are NOT auto-refreshed: Chrome's 5,000-rule cap
// on dynamic + session rules is two orders of magnitude smaller than our
// static budget (~120k rules), so the DNR side cannot be kept live in MV3
// without major architectural changes. Cosmetic-only refresh is a deliberate
// scope choice that matches what every other MV3 blocker has settled on.
// ---------------------------------------------------------------------------

/**
 * Upstream URLs each filter source is fetched from. Single source of truth:
 * the SW's auto-refresh and the build-time `scripts/fetch-lists.ts` both
 * read this table. If you add a new source, also update the manifest's
 * `rule_resources[]`, `SOURCE_IDS`, and `SOURCE_DEFAULTS`.
 *
 * URLs MUST be HTTPS — the SW's fetch path treats anything else as a
 * configuration error and bails. We don't want a man-in-the-middle to be
 * able to ship arbitrary cosmetic selectors to every user.
 */
export const SOURCE_UPSTREAM_URLS: Readonly<Record<SourceId, string>> = {
  easylist: 'https://easylist.to/easylist/easylist.txt',
  easyprivacy: 'https://easylist.to/easylist/easyprivacy.txt',
  'easylist-cookie': 'https://secure.fanboy.co.nz/fanboy-cookiemonster.txt',
  'easylist-annoyances': 'https://easylist.to/easylist/fanboy-annoyance.txt',
};

/**
 * `chrome.storage.local` key prefix for refreshed cosmetic bundles. One
 * entry per source: `cosmetic:easylist`, `cosmetic:easyprivacy`, etc.
 * Stored as the full `CosmeticBundle` shape (the same JSON the build
 * script writes to `assets/cosmetic-<id>.json`).
 *
 * Why a prefix and not nested under one big object: per-source keys keep
 * each source's write atomic (storage.local doesn't have transactions, but
 * a single `set({ 'cosmetic:easylist': { ... } })` is one write). A
 * partial-write on one source therefore can't corrupt another's bundle.
 */
export const COSMETIC_STORAGE_PREFIX = 'cosmetic:';

/**
 * `chrome.storage.local` key for the merged + validated bundle the SW
 * builds from the enabled sources. Deliberately NOT under
 * `COSMETIC_STORAGE_PREFIX`: the SW invalidates the merged bundle whenever a
 * `cosmetic:*` key changes, and writing the merged bundle must not trigger
 * its own invalidation.
 */
export const COSMETIC_MERGED_KEY = 'cosmeticMerged';

/** Build the storage key for a single source's refreshed bundle. */
export function cosmeticStorageKey(sourceId: SourceId): string {
  return `${COSMETIC_STORAGE_PREFIX}${sourceId}`;
}

/**
 * `chrome.storage.local` key holding the ISO-8601 UTC timestamp of the
 * most recent successful refresh (across all sources). The options page
 * renders it as "Last refreshed". Absent means "never refreshed" — the
 * extension is operating off the bundled-at-build-time assets only.
 */
export const COSMETIC_LAST_REFRESHED_KEY = 'cosmeticLastRefreshed';

/**
 * `chrome.storage.local` key holding the outcome of the most recent refresh
 * *attempt* (successful or not): `{ at: ISO string, failures: [{ sourceId,
 * reason }] }`. Lets the options page explain a failed "Update now" or a
 * failed scheduled run instead of guessing.
 */
export const COSMETIC_LAST_ATTEMPT_KEY = 'cosmeticLastRefreshAttempt';

export interface RefreshAttempt {
  at: string;
  failures: { sourceId: string; reason: string }[];
}

/**
 * `chrome.storage.sync` key for the user's "auto-refresh enabled" preference.
 * Lives in `sync` (alongside the per-source toggles) so it travels with the
 * user across devices. Default is on (`AUTO_REFRESH_DEFAULT`).
 */
export const AUTO_REFRESH_KEY = 'autoRefresh';
export const AUTO_REFRESH_DEFAULT = true;

/**
 * Name of the chrome.alarms entry that triggers a refresh. One alarm per
 * extension installation; firing it kicks the SW into the fetch-and-compile
 * loop. The string isn't user-facing — it's the alarm-API key.
 */
export const COSMETIC_REFRESH_ALARM = 'cosmetic-refresh';

/**
 * Refresh cadence in minutes. 10080 = exactly one week. Picked to match
 * how often EasyList/EasyPrivacy actually change in practice (their commit
 * cadence is a few times per week; one weekly pull catches the bulk of
 * meaningful additions without hammering upstream from millions of users).
 *
 * The first fire is offset by `COSMETIC_REFRESH_INITIAL_DELAY_MIN` so a
 * fresh install doesn't immediately spike network activity — the user just
 * installed the extension; they have the bundled-at-build-time lists, and
 * a refresh in the same minute would feel intrusive.
 */
export const COSMETIC_REFRESH_PERIOD_MIN = 10_080;
export const COSMETIC_REFRESH_INITIAL_DELAY_MIN = 60;
