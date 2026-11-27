// Build the element picker as ONE self-contained IIFE at dist/picker.js.
//
// The SW injects it on demand with `chrome.scripting.executeScript({ files:
// ['picker.js'] })`. A single classic script (no imports) runs in any frame,
// including sandboxed / opaque-origin ones where an ESM loader's dynamic
// `import()` of an extension chunk would fail. @crxjs/vite-plugin 2.x has no
// IIFE output for scripts ("IIFE content scripts are not implemented"), so
// we use Vite's library mode directly as a post-step of `pnpm build`.
//
// Runs after `vite build` (which empties dist/), hence `emptyOutDir: false`.

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'vite';

/** Path the SW passes to executeScript; keep in sync with PICKER_SCRIPT_PATH. */
export const PICKER_OUTPUT_FILE = 'picker.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export async function buildPicker(outDir = resolve(ROOT, 'dist')): Promise<void> {
  await build({
    configFile: false,
    root: ROOT,
    logLevel: 'warn',
    publicDir: false,
    build: {
      outDir,
      emptyOutDir: false,
      target: 'chrome120',
      sourcemap: false,
      lib: {
        entry: resolve(ROOT, 'src/picker/index.ts'),
        formats: ['iife'],
        name: 'adBlockerPicker',
        fileName: () => PICKER_OUTPUT_FILE,
      },
    },
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outDir = process.argv[2] ? resolve(process.argv[2]) : undefined;
  await buildPicker(outDir);
  console.log(`picker built → ${outDir ?? 'dist'}/${PICKER_OUTPUT_FILE}`);
}
