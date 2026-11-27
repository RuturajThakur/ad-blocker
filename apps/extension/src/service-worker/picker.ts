/// <reference types="@crxjs/vite-plugin/client" />
// Element picker orchestration (SW side): starting the picker in a tab /
// frame, the "Hide element…" context-menu entry, and saving the rules the
// picker sends back.

// IIFE build: a single self-contained file that `executeScript` can run in
// any frame, including sandboxed / opaque-origin ones where an ESM loader's
// dynamic import would fail.
import pickerScript from '../picker/index.ts?script&iife';

import { etldPlusOne } from '../shared/etld.js';
import type { PickerResponse } from '../shared/messages.js';
import {
  MAX_SELECTOR_LENGTH,
  USER_RULES_KEY,
  addUserRule,
  readUserRules,
  removeUserRule,
  sanitizeUserRules,
} from '../shared/user-rules.js';
import { buildHideCss } from '../shared/hide-css.js';

export const PICKER_MENU_ID = 'hide-element';

/** (Re)create the context-menu entry. Called from onInstalled; menus
 *  persist across SW restarts, and `removeAll` first keeps it idempotent. */
export async function setupPickerMenu(): Promise<void> {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({
    id: PICKER_MENU_ID,
    title: 'Hide element…',
    contexts: ['page', 'frame', 'image', 'link', 'video', 'selection'],
    documentUrlPatterns: ['http://*/*', 'https://*/*'],
  });
}

/** Inject the picker into one frame of a tab (top frame by default). */
export async function startPicker(tabId: number, frameId = 0): Promise<void> {
  await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    files: [pickerScript],
  });
}

/** Serializes read-modify-write of the rule list (popup, picker and
 *  options can all write; two overlapping writes would drop one). */
let writeQueue: Promise<unknown> = Promise.resolve();
function queued<T>(fn: () => Promise<T>): Promise<T> {
  const run = writeQueue.catch(() => undefined).then(fn);
  writeQueue = run;
  return run;
}

/**
 * Save a picker-created selector for the sender tab's site and inject it
 * into the sender's frame immediately (the SW also picks it up for future
 * page loads via the storage-change invalidation in index.ts).
 */
export async function addRuleFromPicker(
  sender: chrome.runtime.MessageSender,
  selector: unknown,
): Promise<PickerResponse> {
  const tabId = sender.tab?.id;
  const host = sender.tab?.url ? etldPlusOne(sender.tab.url) : null;
  if (tabId === undefined || !host) {
    return { ok: false, error: "Can't save rules for this page" };
  }
  if (typeof selector !== 'string' || !selector.trim() || selector.length > MAX_SELECTOR_LENGTH) {
    return { ok: false, error: 'Invalid selector' };
  }
  const sel = selector.trim();
  await queued(async () => {
    const rules = addUserRule(await readUserRules(), {
      host,
      selector: sel,
      createdAt: new Date().toISOString(),
    });
    await chrome.storage.local.set({ [USER_RULES_KEY]: rules });
  });
  // Apply now in the frame the user picked in, so the element disappears
  // without a reload. Other frames pick the rule up on their next load.
  await chrome.scripting
    .insertCSS({
      target: { tabId, frameIds: [sender.frameId ?? 0] },
      css: buildHideCss([sel]),
      origin: 'USER',
    })
    .catch((err: unknown) => console.debug('[picker] immediate insertCSS failed', err));
  return { ok: true };
}

export function removeRule(host: string, selector: string): Promise<void> {
  return queued(async () => {
    const rules = removeUserRule(await readUserRules(), host, selector);
    await chrome.storage.local.set({ [USER_RULES_KEY]: rules });
  });
}

export function replaceRules(raw: unknown[]): Promise<void> {
  return queued(async () => {
    await chrome.storage.local.set({ [USER_RULES_KEY]: sanitizeUserRules(raw) });
  });
}
