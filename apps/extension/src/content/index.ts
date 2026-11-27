// Content script — injected at document_start into every frame.
//
// Its only job is to tell the SW "this document exists". The SW owns the
// whole cosmetic pipeline (see service-worker/cosmetics.ts): it keeps one
// merged, validated bundle in memory, resolves selectors for this frame's
// hostname, and injects them with `chrome.scripting.insertCSS` as a
// user-origin stylesheet targeted at this document.
//
// Why not do the work here, as earlier versions did?
//   - Cost: every frame used to read multi-MB bundles from storage, merge
//     them, and build a matcher. Pages with many iframes paid that N times.
//     This script now ships no tldts / matcher code at all.
//   - Robustness: a <style> tag in the DOM can be removed or overridden by
//     anti-adblock scripts. Injected user-origin CSS can't be.
//   - Correctness: pause is a per-tab (top-level site) decision. The SW can
//     see the tab's URL; a cross-origin iframe can't.

import type { ContentMessage } from '../shared/messages.js';

const msg: ContentMessage = { type: 'cs:apply-cosmetics' };
chrome.runtime.sendMessage(msg).catch((err: unknown) => {
  // Most commonly "Extension context invalidated" after a dev reload —
  // harmless; the next navigation gets a fresh content script.
  console.debug('[cs] apply-cosmetics request failed', err);
});

export {};
