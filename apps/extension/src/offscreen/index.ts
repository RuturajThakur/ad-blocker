// Offscreen document — CSSOM access for the service worker.
//
// Service workers have no CSSOM, so they can't tell which filter-list
// selectors Chrome will reject. The SW opens this document (reason:
// DOM_PARSER) only while it rebuilds the merged cosmetic bundle, sends the
// full selector set here, and closes the document afterwards.
//
// Validation inserts into a constructed (never-attached) CSSStyleSheet, so
// nothing is rendered and no page is involved. `insertHideRules` bisects
// rejected chunks, so the cost stays close to one insert per 500 selectors.

import { insertHideRules, sheetInserter } from '../shared/hide-css.js';
import type { OffscreenMessage, OffscreenResponse } from '../shared/messages.js';

chrome.runtime.onMessage.addListener((raw: unknown, _sender, sendResponse) => {
  const msg = raw as Partial<OffscreenMessage> | null;
  // Every runtime message is broadcast to every extension context. Ignore
  // anything that isn't ours and return `false` so we don't hold the
  // channel open and steal the SW's reply to the popup / content script.
  if (msg?.type !== 'offscreen:validate-selectors' || !Array.isArray(msg.selectors)) {
    return false;
  }
  const sheet = new CSSStyleSheet();
  const { rejected } = insertHideRules(msg.selectors, sheetInserter(sheet));
  const resp: OffscreenResponse = { ok: true, rejected };
  sendResponse(resp);
  return false;
});
