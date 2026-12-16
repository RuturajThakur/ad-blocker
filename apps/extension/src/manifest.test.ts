// Guards for manifest settings that unit tests with mocked chrome.* APIs
// can't catch — they only fail inside a real Chrome.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const readJson = (rel: string): unknown => JSON.parse(readFileSync(resolve(here, rel), 'utf-8'));

const manifest = readJson('../manifest.json') as {
  version: string;
  permissions: string[];
  content_security_policy?: { extension_pages?: string };
};

describe('manifest.json', () => {
  it("allows WebAssembly in extension pages (SW auto-refresh compiles with wasm)", () => {
    // Without 'wasm-unsafe-eval', Chrome refuses to instantiate the
    // compiler in the service worker and every refresh fails.
    expect(manifest.content_security_policy?.extension_pages).toMatch(/'wasm-unsafe-eval'/);
  });

  it('declares the permissions the SW relies on', () => {
    for (const p of ['offscreen', 'scripting', 'declarativeNetRequestFeedback', 'alarms', 'contextMenus', 'webNavigation']) {
      expect(manifest.permissions).toContain(p);
    }
  });

  it('version matches package.json (the release workflow checks the tag against it)', () => {
    const pkg = readJson('../package.json') as { version: string };
    expect(manifest.version).toBe(pkg.version);
    // Chrome only accepts 1-4 dot-separated integers.
    expect(manifest.version).toMatch(/^\d+(\.\d+){0,3}$/);
  });
});
