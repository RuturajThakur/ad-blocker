// External companion to qa-test.html. Kept as a separate file because the
// extension's CSP forbids inline <script> execution. Lives under public/ so
// Vite copies it verbatim into dist/ on every build — emptyOutDir wipes
// dist/ first, then publicDir gets mirrored in.

document.getElementById('host').textContent = location.hostname || '(file://)';

// Cosmetic CSS is injected by the SW as a user-origin stylesheet, which is
// not visible in the DOM — so probe a known generic target's computed
// style instead. Poll briefly: injection is async (SW round-trip).
const probe = document.getElementById('ad-banner-1');
const el = document.getElementById('style-count');
const started = performance.now();
(function check() {
  if (!probe || !el) return;
  if (getComputedStyle(probe).display === 'none') {
    el.textContent = `applied after ~${Math.round(performance.now() - started)} ms`;
  } else if (performance.now() - started > 3000) {
    el.textContent = 'NOT APPLIED (content script did not run, SW failed, or site is paused)';
  } else {
    setTimeout(check, 25);
  }
})();
