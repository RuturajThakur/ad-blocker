// Element picker — injected on demand into one frame by the SW
// (context menu "Hide element…" or the popup button).
//
// Flow: hover highlights the element under the cursor; click locks it and
// shows a toolbar with a generated selector, a live match count, Wider /
// Narrower to move up / down the ancestor chain, an editable selector, and
// Hide / Cancel. Hide sends the selector to the SW, which saves it as a
// user rule for this site and injects it immediately.
//
// The UI lives in a *closed* shadow root on a custom element, so page CSS
// can't restyle it and page scripts can't reach into it. Page interaction
// (clicks, mousedown, etc.) is swallowed while picking so clicking an ad
// doesn't navigate away.

import type { ContentMessage, PickerResponse } from '../shared/messages.js';
import { isStableToken, tokenScore } from '../shared/selector-tokens.js';

declare global {
  interface Window {
    __adBlockerPicker?: { stop: () => void };
  }
}

/** Elements we never offer: hiding them would blank the page. */
const UNPICKABLE = new Set(['HTML', 'BODY', 'HEAD']);

// ---------------------------------------------------------------------------
// Selector generation.
// ---------------------------------------------------------------------------

function countMatches(selector: string): number {
  try {
    return document.querySelectorAll(selector).length;
  } catch {
    return -1; // invalid selector
  }
}

/** `#id` or `tag.class1.class2` from stable tokens, or null if neither. */
function semanticSegment(el: Element): string | null {
  const tag = el.tagName.toLowerCase();
  if (el.id && isStableToken(el.id)) {
    const byId = `#${CSS.escape(el.id)}`;
    if (countMatches(byId) === 1) return byId;
  }
  const classes = [...el.classList]
    .filter(isStableToken)
    .sort((a, b) => tokenScore(b) - tokenScore(a))
    .slice(0, 2);
  if (classes.length === 0) return null;
  return tag + classes.map((c) => `.${CSS.escape(c)}`).join('');
}

/** Segment that always exists: semantic if possible, else positional. */
function positionalSegment(el: Element): string {
  const semantic = semanticSegment(el);
  if (semantic) return semantic;
  const tag = el.tagName.toLowerCase();
  const parent = el.parentElement;
  if (!parent) return tag;
  const sameTag = [...parent.children].filter((c) => c.tagName === el.tagName);
  return sameTag.length === 1 ? tag : `${tag}:nth-of-type(${sameTag.indexOf(el) + 1})`;
}

/**
 * Build a selector for `el` that is as readable and durable as possible:
 *   1. The element's own id / stable classes, if they don't over-match.
 *   2. Otherwise anchor on the nearest ancestor with a semantic segment
 *      and describe the path down with child combinators.
 *   3. Fall back to a positional path from <body>.
 */
export function buildSelector(el: Element): string {
  const own = semanticSegment(el);
  // Class-based selectors that match a handful of elements are usually what
  // the user wants ("all these promo boxes"); dozens means it's too broad.
  if (own) {
    const n = countMatches(own);
    if (n >= 1 && n <= 20) return own;
  }

  const path = [positionalSegment(el)];
  let cur = el.parentElement;
  for (let depth = 0; cur && !UNPICKABLE.has(cur.tagName) && depth < 6; depth++) {
    const anchor = semanticSegment(cur);
    if (anchor) {
      const candidate = `${anchor} > ${path.join(' > ')}`;
      if (countMatches(candidate) >= 1) return candidate;
    }
    path.unshift(positionalSegment(cur));
    cur = cur.parentElement;
  }
  return `body > ${path.join(' > ')}`;
}

// ---------------------------------------------------------------------------
// UI.
// ---------------------------------------------------------------------------

const STYLES = `
:host { all: initial; }
.layer { position: fixed; inset: 0; z-index: 2147483647; pointer-events: none; font: 13px/1.4 system-ui, -apple-system, 'Segoe UI', sans-serif; }
.box { position: fixed; pointer-events: none; background: rgb(217 48 37 / 0.18); outline: 2px solid #d93025; border-radius: 2px; transition: all 60ms ease-out; }
.box.locked { background: rgb(217 48 37 / 0.30); outline-width: 3px; }
.bar { position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%); width: min(640px, calc(100vw - 32px)); pointer-events: auto;
  background: #1f2024; color: #eceef2; border-radius: 12px; box-shadow: 0 8px 30px rgb(0 0 0 / 0.35); padding: 10px 12px; display: grid; gap: 8px; }
.row { display: flex; gap: 8px; align-items: center; }
.hint { color: #a3a8b3; flex: 1; }
input { flex: 1; min-width: 0; padding: 6px 8px; border-radius: 6px; border: 1px solid #3a3d44; background: #2a2c31; color: inherit; font: 12px ui-monospace, 'Cascadia Mono', monospace; }
input.bad { border-color: #f26b5f; }
.count { color: #a3a8b3; white-space: nowrap; font-variant-numeric: tabular-nums; }
button { padding: 6px 10px; border-radius: 6px; border: 1px solid #3a3d44; background: #2a2c31; color: inherit; font: inherit; cursor: pointer; }
button:hover:not(:disabled) { background: #34373e; }
button:disabled { opacity: 0.45; cursor: default; }
button.primary { background: #d93025; border-color: #d93025; color: #fff; font-weight: 600; }
button.primary:hover:not(:disabled) { background: #e8453a; }
button:focus-visible, input:focus-visible { outline: 2px solid #7aa7f5; outline-offset: 1px; }
.title { font-weight: 600; }
[hidden] { display: none !important; }
`;

function startPicker(): void {
  const host = document.createElement('ad-blocker-picker');
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `
    <style>${STYLES}</style>
    <div class="layer">
      <div class="box" hidden></div>
      <div class="bar" role="dialog" aria-label="Hide an element">
        <div class="row">
          <span class="title">Hide an element</span>
          <span class="hint instructions">Click the element to hide · Esc to cancel</span>
          <button data-act="cancel" type="button">Cancel</button>
        </div>
        <div class="row locked-only" hidden>
          <input aria-label="CSS selector" spellcheck="false" />
          <span class="count"></span>
        </div>
        <div class="row locked-only" hidden>
          <button data-act="wider" type="button" title="Select the parent element">Wider</button>
          <button data-act="narrower" type="button" title="Back to the smaller element">Narrower</button>
          <span class="hint tag"></span>
          <button data-act="repick" type="button">Pick again</button>
          <button data-act="hide" class="primary" type="button">Hide</button>
        </div>
      </div>
    </div>`;
  document.documentElement.append(host);
  // Events inside our UI would otherwise bubble (retargeted to `host`) into
  // the page: keystrokes can trigger site shortcuts like "j"/"k", and clicks
  // can trip "click outside closes the menu" handlers.
  for (const t of [
    'keydown', 'keyup', 'keypress', 'input',
    'click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'contextmenu',
  ] as const) {
    host.addEventListener(t, (e) => e.stopPropagation());
  }

  const $ = <T extends Element>(sel: string): T => root.querySelector(sel) as T;
  const box = $<HTMLDivElement>('.box');
  const input = $<HTMLInputElement>('input');
  const countEl = $<HTMLSpanElement>('.count');
  const hintEl = $<HTMLSpanElement>('.hint.tag');
  const instructionsEl = $<HTMLSpanElement>('.hint.instructions');
  const INSTRUCTIONS_PICK = 'Click the element to hide · Esc to cancel';
  const INSTRUCTIONS_LOCKED = 'Adjust if needed, then Hide · Esc to go back';
  const hideBtn = $<HTMLButtonElement>('[data-act="hide"]');
  const narrowerBtn = $<HTMLButtonElement>('[data-act="narrower"]');
  const lockedRows = [...root.querySelectorAll<HTMLElement>('.locked-only')];

  let hovered: Element | null = null;
  /** Locked selection stack: [clicked, parent, grandparent, ...]. */
  let stack: Element[] = [];
  let level = 0;

  const locked = (): Element | null => stack[level] ?? null;

  function drawBox(el: Element | null): void {
    if (!el) {
      box.hidden = true;
      return;
    }
    const r = el.getBoundingClientRect();
    Object.assign(box.style, {
      left: `${r.left}px`,
      top: `${r.top}px`,
      width: `${r.width}px`,
      height: `${r.height}px`,
    });
    box.hidden = false;
  }

  function refreshSelectorState(): void {
    const n = countMatches(input.value.trim());
    const valid = n > 0;
    input.classList.toggle('bad', !valid);
    countEl.textContent =
      n < 0 ? 'invalid selector' : n === 0 ? 'no matches' : `${n} element${n === 1 ? '' : 's'}`;
    hideBtn.disabled = !valid;
  }

  function lock(el: Element): void {
    stack = [el];
    for (let p = el.parentElement; p && !UNPICKABLE.has(p.tagName); p = p.parentElement) {
      stack.push(p);
    }
    level = 0;
    showLocked();
  }

  function showLocked(): void {
    const el = locked();
    if (!el) return;
    box.classList.add('locked');
    drawBox(el);
    input.value = buildSelector(el);
    narrowerBtn.disabled = level === 0;
    $<HTMLButtonElement>('[data-act="wider"]').disabled = level >= stack.length - 1;
    for (const row of lockedRows) row.hidden = false;
    instructionsEl.textContent = INSTRUCTIONS_LOCKED;
    hintEl.textContent = `<${el.tagName.toLowerCase()}>`;
    refreshSelectorState();
  }

  function unlock(): void {
    stack = [];
    level = 0;
    box.classList.remove('locked');
    for (const row of lockedRows) row.hidden = true;
    instructionsEl.textContent = INSTRUCTIONS_PICK;
    drawBox(hovered);
  }

  /** Topmost page element under the point, ignoring our own overlay. */
  function elementAt(x: number, y: number): Element | null {
    for (const el of document.elementsFromPoint(x, y)) {
      if (el === host || UNPICKABLE.has(el.tagName)) continue;
      return el;
    }
    return null;
  }

  // --- Page event interception -------------------------------------------
  const isOurs = (e: Event): boolean => e.composedPath().includes(host);

  const onMove = (e: MouseEvent): void => {
    if (stack.length > 0 || isOurs(e)) return;
    hovered = elementAt(e.clientX, e.clientY);
    drawBox(hovered);
  };

  const swallow = (e: Event): void => {
    if (isOurs(e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };

  const onClick = (e: MouseEvent): void => {
    if (isOurs(e)) return;
    swallow(e);
    const el = elementAt(e.clientX, e.clientY);
    if (el) lock(el);
  };

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      swallow(e);
      if (stack.length > 0) unlock();
      else stop();
    }
  };

  const onViewportChange = (): void => drawBox(locked() ?? hovered);

  const swallowed = ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick', 'contextmenu', 'auxclick'] as const;
  window.addEventListener('mousemove', onMove, true);
  window.addEventListener('click', onClick, true);
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('scroll', onViewportChange, true);
  window.addEventListener('resize', onViewportChange, true);
  for (const t of swallowed) window.addEventListener(t, swallow, true);

  function stop(): void {
    window.removeEventListener('mousemove', onMove, true);
    window.removeEventListener('click', onClick, true);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('scroll', onViewportChange, true);
    window.removeEventListener('resize', onViewportChange, true);
    for (const t of swallowed) window.removeEventListener(t, swallow, true);
    host.remove();
    delete window.__adBlockerPicker;
  }

  // --- Toolbar actions -----------------------------------------------------
  input.addEventListener('input', refreshSelectorState);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !hideBtn.disabled) hideBtn.click();
  });

  root.addEventListener('click', async (e) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
    switch (act) {
      case 'cancel':
        stop();
        break;
      case 'repick':
        unlock();
        break;
      case 'wider':
        if (level < stack.length - 1) level++;
        showLocked();
        break;
      case 'narrower':
        if (level > 0) level--;
        showLocked();
        break;
      case 'hide': {
        const selector = input.value.trim();
        if (countMatches(selector) <= 0) return;
        hideBtn.disabled = true;
        hideBtn.textContent = 'Hiding…';
        const msg: ContentMessage = { type: 'picker:add-rule', selector };
        let resp: PickerResponse | undefined;
        try {
          resp = (await chrome.runtime.sendMessage(msg)) as PickerResponse | undefined;
        } catch (err) {
          console.debug('[picker] add-rule failed', err);
        }
        if (resp?.ok) {
          stop();
        } else {
          hideBtn.disabled = false;
          hideBtn.textContent = 'Hide';
          hintEl.textContent = resp && !resp.ok ? resp.error : 'Could not save — try again';
        }
        break;
      }
    }
  });

  window.__adBlockerPicker = { stop };
}

// Re-injecting while a picker is open restarts it instead of stacking two.
window.__adBlockerPicker?.stop();
startPicker();

export {};
