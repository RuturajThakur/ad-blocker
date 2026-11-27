// Cosmetic (element-hide) engine, SW side.
//
// Before this module, every frame's content script read each enabled
// source's multi-MB bundle out of chrome.storage.local, merged them, built
// a matcher, and appended a <style> tag the page could simply delete. Now:
//
//   1. The SW builds ONE merged bundle for the enabled sources, validates
//      every selector against Chrome's real CSS parser (via an offscreen
//      document — SWs have no CSSOM), drops the rejects, and persists the
//      result under `COSMETIC_MERGED_KEY`. Rebuilt only when source prefs
//      or refreshed bundles change.
//   2. The matcher is held in SW memory while the SW is alive, and the
//      generated CSS is memoised per frame hostname (ad iframes repeat).
//   3. Each frame's content script sends a tiny `cs:apply-cosmetics`
//      message; the SW injects the CSS into exactly that document with
//      `chrome.scripting.insertCSS({ origin: 'USER' })`. User-origin
//      sheets are not in the DOM (pages can't remove them) and user
//      `!important` outranks author `!important`.
//   4. Pause is checked against the *tab's* top-level site, matching the
//      DNR `allowAllRequests` rule, which also covers the whole frame tree.

import {
  createCosmeticMatcher,
  type CosmeticBundle,
  type CosmeticMatcher,
} from '@ad-blocker/filter-compiler-js/web';

import { mergeAllBundles } from '../shared/cosmetic-merge.js';
import { etldPlusOne } from '../shared/etld.js';
import { buildHideCss } from '../shared/hide-css.js';
import {
  COSMETIC_MERGED_KEY,
  cosmeticStorageKey,
  type OffscreenMessage,
  type OffscreenResponse,
  type SourceId,
} from '../shared/messages.js';
import { isHostPaused, readEnabledSources } from '../shared/prefs.js';
import { readUserRules, selectorsForHostname, type UserRule } from '../shared/user-rules.js';

/** Bump when the persisted merged-bundle shape or validation policy
 *  changes; older persisted copies are then ignored and rebuilt. */
const MERGED_FORMAT = 1;

interface StoredMerged {
  format: number;
  bundle: CosmeticBundle;
}

const OFFSCREEN_PATH = 'src/offscreen/index.html';

/** Per-hostname CSS memo size. Small: it only needs to absorb bursts of
 *  same-host iframes on one page, not act as a long-lived cache. */
const CSS_CACHE_MAX = 32;

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested).
// ---------------------------------------------------------------------------

/** Structural check for a CosmeticBundle pulled out of storage or fetched
 *  from a bundled asset. Corrupt values must not reach the matcher. */
export function isCosmeticBundle(v: unknown): v is CosmeticBundle {
  if (!v || typeof v !== 'object') return false;
  const obj = v as Record<string, unknown>;
  return (
    Array.isArray(obj.generic_hide) &&
    obj.domain_hide !== null &&
    typeof obj.domain_hide === 'object' &&
    !Array.isArray(obj.domain_hide) &&
    obj.domain_exceptions !== null &&
    typeof obj.domain_exceptions === 'object' &&
    !Array.isArray(obj.domain_exceptions)
  );
}

/** Every distinct selector that can end up in injected CSS. Exceptions are
 *  excluded: they only remove selectors by string equality, never render. */
export function collectSelectors(bundle: CosmeticBundle): string[] {
  const all = new Set<string>(bundle.generic_hide);
  for (const list of Object.values(bundle.domain_hide)) {
    for (const s of list) all.add(s);
  }
  return [...all];
}

/** Return a copy of `bundle` without the `rejected` selectors. Domains whose
 *  hide list becomes empty are dropped. Exceptions are kept as-is. */
export function dropSelectors(
  bundle: CosmeticBundle,
  rejected: ReadonlySet<string>,
): CosmeticBundle {
  if (rejected.size === 0) return bundle;
  const keep = (s: string): boolean => !rejected.has(s);
  const domainHide: Record<string, string[]> = {};
  for (const [domain, list] of Object.entries(bundle.domain_hide)) {
    const kept = list.filter(keep);
    if (kept.length > 0) domainHide[domain] = kept;
  }
  return {
    generic_hide: bundle.generic_hide.filter(keep),
    domain_hide: domainHide,
    domain_exceptions: bundle.domain_exceptions,
  };
}

/**
 * Hostname to match cosmetic rules against for the sending frame. Prefers
 * `sender.origin` because about:blank / srcdoc frames report their
 * *inherited* origin there while `sender.url` is just `about:blank`.
 * Opaque origins serialize as the string "null" and are skipped.
 */
export function frameHostname(sender: { origin?: string; url?: string }): string {
  for (const candidate of [sender.origin, sender.url]) {
    if (!candidate || candidate === 'null') continue;
    try {
      const host = new URL(candidate).hostname;
      if (host) return host;
    } catch {
      // Not a parseable URL — try the next candidate.
    }
  }
  return '';
}

// ---------------------------------------------------------------------------
// Merged-bundle lifecycle.
// ---------------------------------------------------------------------------

/** Incremented on every invalidation; an in-flight build from an older
 *  generation must not persist its (now stale) result. */
let generation = 0;
let matcherPromise: Promise<CosmeticMatcher> | null = null;
/** Pending removal of the persisted copy; loads wait on it so they can't
 *  read a stale merged bundle that is about to be deleted. */
let pendingRemoval: Promise<void> = Promise.resolve();
const cssCache = new Map<string, string>();
/** Bumped whenever cached CSS may be stale (list or user-rule changes), so
 *  a computation that straddles an invalidation doesn't cache old CSS. */
let cssEpoch = 0;
/** User rules ("My filters"), cached for the SW's lifetime. Kept separate
 *  from the list bundle so adding one doesn't force a full list rebuild. */
let userRulesPromise: Promise<UserRule[]> | null = null;

/** Drop cached user rules (and CSS built from them) after they change. */
export function invalidateUserRules(): void {
  userRulesPromise = null;
  cssEpoch++;
  cssCache.clear();
}

function getUserRules(): Promise<UserRule[]> {
  if (!userRulesPromise) {
    const p = readUserRules().catch((err: unknown) => {
      console.debug('[cosmetics] user rules read failed', err);
      if (userRulesPromise === p) userRulesPromise = null;
      return [] as UserRule[];
    });
    userRulesPromise = p;
  }
  return userRulesPromise;
}

/**
 * Drop the in-memory matcher and the persisted merged bundle. Call when the
 * enabled source set changes, when a refreshed `cosmetic:<id>` bundle is
 * written, or when the extension updates (new bundled assets).
 */
export function invalidateCosmetics(): void {
  generation++;
  matcherPromise = null;
  cssEpoch++;
  cssCache.clear();
  pendingRemoval = chrome.storage.local
    .remove(COSMETIC_MERGED_KEY)
    .catch((err: unknown) => console.debug('[cosmetics] merged remove failed', err));
}

/** Build (or reuse) the merged bundle ahead of the first page load, so the
 *  validation pass doesn't land on a navigation's critical path. */
export function warmCosmetics(): void {
  getMatcher().catch((err: unknown) =>
    console.warn('[cosmetics] warm-up failed', err),
  );
}

function getMatcher(): Promise<CosmeticMatcher> {
  if (!matcherPromise) {
    const p = loadMergedBundle(generation).then((bundle) =>
      createCosmeticMatcher({ bundle }),
    );
    matcherPromise = p;
    // Don't cache a failure — let the next request retry from scratch.
    p.catch(() => {
      if (matcherPromise === p) matcherPromise = null;
    });
  }
  return matcherPromise;
}

async function loadMergedBundle(gen: number): Promise<CosmeticBundle> {
  await pendingRemoval;
  try {
    const stored = (await chrome.storage.local.get([COSMETIC_MERGED_KEY]))[
      COSMETIC_MERGED_KEY
    ] as Partial<StoredMerged> | undefined;
    if (stored?.format === MERGED_FORMAT && isCosmeticBundle(stored.bundle)) {
      return stored.bundle;
    }
  } catch (err) {
    console.debug('[cosmetics] merged read failed; rebuilding', err);
  }

  const { bundle, validated } = await buildMergedBundle();
  // Only persist a validated build from the current generation. An
  // unvalidated build is still used for this SW lifetime (chunked CSS
  // limits damage from bad selectors) but retried on the next wake-up.
  if (validated && gen === generation) {
    try {
      const value: StoredMerged = { format: MERGED_FORMAT, bundle };
      await chrome.storage.local.set({ [COSMETIC_MERGED_KEY]: value });
    } catch (err) {
      console.debug('[cosmetics] merged write failed', err);
    }
  }
  return bundle;
}

async function buildMergedBundle(): Promise<{ bundle: CosmeticBundle; validated: boolean }> {
  const enabled = await readEnabledSources();
  const loaded = await Promise.all(enabled.map(loadSourceBundle));
  const merged = mergeAllBundles(
    loaded.filter((b): b is CosmeticBundle => b !== null),
  );
  try {
    const rejected = await validateSelectors(collectSelectors(merged));
    if (rejected.length > 0) {
      console.info(`[cosmetics] dropped ${rejected.length} invalid selector(s)`, rejected);
    }
    return { bundle: dropSelectors(merged, new Set(rejected)), validated: true };
  } catch (err) {
    console.warn('[cosmetics] selector validation unavailable; using unvalidated bundle', err);
    return { bundle: merged, validated: false };
  }
}

/**
 * One source's bundle: the auto-refreshed copy in storage if present and
 * well-formed, else the build-time asset. `null` only if both fail.
 */
async function loadSourceBundle(sourceId: SourceId): Promise<CosmeticBundle | null> {
  try {
    const key = cosmeticStorageKey(sourceId);
    const value = (await chrome.storage.local.get([key]))[key];
    if (isCosmeticBundle(value)) return value;
  } catch (err) {
    console.debug(`[cosmetics] storage read failed for ${sourceId}; falling back`, err);
  }
  try {
    const res = await fetch(chrome.runtime.getURL(`assets/cosmetic-${sourceId}.json`));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const value: unknown = await res.json();
    if (!isCosmeticBundle(value)) throw new Error('malformed bundled asset');
    return value;
  } catch (err) {
    // A missing bundled asset is a build problem, not a runtime one.
    console.warn(`[cosmetics] bundle unavailable for ${sourceId}`, err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Offscreen selector validation.
// ---------------------------------------------------------------------------

let offscreenQueue: Promise<unknown> = Promise.resolve();

/** Ask the offscreen document which selectors Chrome rejects. Serialized
 *  so two rebuilds can't race on creating / closing the single allowed
 *  offscreen document. */
function validateSelectors(selectors: string[]): Promise<string[]> {
  if (selectors.length === 0) return Promise.resolve([]);
  const run = offscreenQueue
    .catch(() => undefined)
    .then(async () => {
      await ensureOffscreenDocument();
      try {
        const msg: OffscreenMessage = { type: 'offscreen:validate-selectors', selectors };
        const resp = (await chrome.runtime.sendMessage(msg)) as OffscreenResponse | undefined;
        if (!resp?.ok || !Array.isArray(resp.rejected)) {
          throw new Error('no response from offscreen validator');
        }
        return resp.rejected;
      } finally {
        await chrome.offscreen.closeDocument().catch(() => undefined);
      }
    });
  offscreenQueue = run;
  return run;
}

async function ensureOffscreenDocument(): Promise<void> {
  const url = chrome.runtime.getURL(OFFSCREEN_PATH);
  const existing = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [url],
  });
  if (existing.length > 0) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: [chrome.offscreen.Reason.DOM_PARSER],
    justification: 'Validate filter-list CSS selectors with the browser CSS parser.',
  });
}

// ---------------------------------------------------------------------------
// Per-frame injection.
// ---------------------------------------------------------------------------

async function cssForHostname(hostname: string): Promise<string> {
  const cached = cssCache.get(hostname);
  if (cached !== undefined) {
    // Refresh recency (Map preserves insertion order → cheap LRU).
    cssCache.delete(hostname);
    cssCache.set(hostname, cached);
    return cached;
  }
  const epoch = cssEpoch;
  const [matcher, userRules] = await Promise.all([getMatcher(), getUserRules()]);
  const { hide } = matcher.match(hostname);
  // User rules go in their own rules so one bad hand-edited selector can't
  // take the list selectors down with it (CSS drops a whole selector list).
  const userCss = selectorsForHostname(userRules, hostname)
    .map((s) => buildHideCss([s]))
    .join('\n');
  const css = [hide.length > 0 ? buildHideCss(hide) : '', userCss].filter(Boolean).join('\n');
  if (epoch === cssEpoch) {
    cssCache.set(hostname, css);
    if (cssCache.size > CSS_CACHE_MAX) {
      cssCache.delete(cssCache.keys().next().value as string);
    }
  }
  return css;
}

/**
 * Handle a frame's `cs:apply-cosmetics` request: resolve its selectors and
 * inject them as a user-origin stylesheet into exactly that document.
 */
export async function applyCosmetics(sender: chrome.runtime.MessageSender): Promise<void> {
  const tabId = sender.tab?.id;
  if (tabId === undefined) return;

  // Pause applies to the whole tab, keyed on the top-level site.
  if (await isHostPaused(sender.tab?.url ? etldPlusOne(sender.tab.url) : null)) {
    return;
  }

  const css = await cssForHostname(frameHostname(sender).toLowerCase());
  if (!css) return;

  // `documentIds` pins the injection to the document that asked, so a
  // frame that navigated in the meantime doesn't receive stale CSS.
  const target: chrome.scripting.InjectionTarget = sender.documentId
    ? { tabId, documentIds: [sender.documentId] }
    : { tabId, frameIds: [sender.frameId ?? 0] };
  await chrome.scripting.insertCSS({ target, css, origin: 'USER' });
}
