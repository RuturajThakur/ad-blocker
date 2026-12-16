# Ad Blocker

A fast, lightweight ad and tracker blocker for Chrome (Manifest V3).
It uses Chrome's built-in blocking engine for network requests, and runs
its own filter-list compiler (written in Rust and compiled to WebAssembly)
to hide ads that are already on the page.

- **Blocks ads and trackers** with EasyList and EasyPrivacy. You can also
  turn on the cookie-banner and annoyance lists.
- **Hides leftover ad boxes**, the empty spaces and sponsored blocks that
  network blocking can't remove.
- **Closes ad pop-ups**: when a page opens an ad in a new tab, the tab is
  closed automatically. Tabs you open yourself are never touched.
- **Strict mode for stubborn sites**: one click closes every tab the site
  opens to another site and blocks all scripts from elsewhere.
- **Hide anything yourself**: right-click → *Hide element…*, or click
  *Hide an element* in the toolbar popup. You can make the selection wider or
  narrower before saving.
- **Write your own filters** in standard filter-list syntax, such as
  `||ads.example^`, `example.com##.banner` or `site.com#@#.ad`.
- **Pause per site** from the popup or with <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd>.
  The toolbar badge shows *OFF* while a site is paused.
- **Keeps itself up to date**: element-hiding rules refresh weekly in the
  background. You can also press *Update now* in Settings.
- **Backup and restore**: export all your settings, sites and filters to a
  file, then import them on another computer.
- **Private**: it collects nothing and sends nothing. See [PRIVACY.md](PRIVACY.md).

<p align="center">
  <img src="docs/screenshots/popup.png" alt="Toolbar popup showing 47 requests blocked on this page, with Pause and Hide an element buttons" width="300">
</p>

**Hide anything with the element picker.** Click an element, adjust the
selection with *Wider* or *Narrower*, then press *Hide*.

![Element picker highlighting a newsletter box on a news page, with the selector #nl and Hide button](docs/screenshots/picker.png)

**Settings** let you choose filter lists, manage paused sites, review the
elements you've hidden and write custom rules.

<p align="center">
  <img src="docs/screenshots/options.png" alt="Settings page with filter list toggles, update options, paused sites, My filters and the custom rules editor" width="600">
</p>

## Install

1. Go to the [**Releases**](../../releases/latest) page and download
   `ad-blocker-<version>.zip`.
2. Unzip it into a folder you'll keep. Chrome loads the extension from that
   folder, so don't delete it.
3. Open `chrome://extensions` and switch on **Developer mode** (top right).
4. Click **Load unpacked** and select the unzipped folder.
5. Optional: pin the extension from the puzzle-piece menu so the blocked-count
   badge is always visible.

**To update:** unzip the new version over the same folder, then click the
reload ↻ icon on the extension's card in `chrome://extensions`. Your settings
are kept.

Requires Chrome 120 or newer. Other Chromium browsers (Edge, Brave, Opera)
should work the same way.

## Using it

| To… | Do this |
| --- | --- |
| See what's blocked on a page | Click the toolbar icon |
| Turn blocking off on a site that broke | Popup → **Pause on this site**, or <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> |
| Stop a site that keeps opening ads | Popup → **Block all pop-ups & outside scripts** |
| Remove an annoying element | Right-click it → **Hide element…** → adjust → **Hide** |
| Undo a hidden element | Settings → **My filters** → remove it |
| Add your own rules | Settings → **My filters** → **Custom rules**, then <kbd>Ctrl</kbd>+<kbd>S</kbd> |
| Block cookie banners / pop-ups | Settings → **Filter lists** → turn on *Cookie banners* / *Annoyances* |

### Custom rule examples

```text
! Lines starting with ! are comments
||doubleclick.net^              block every request to a domain
@@||cdn.example.com^            allow a domain the lists block
##.sponsored                    hide .sponsored elements on every site
news.example.com##.promo-box    hide on one site only
example.com#@#.ad               un-hide a list rule that breaks example.com
```

## Development

The repo is a pnpm monorepo:

```text
apps/extension/              The Chrome extension (service worker, content script, popup, options, picker)
packages/filter-compiler-rs/ Rust filter-list compiler → WebAssembly
packages/filter-compiler-js/ TypeScript wrapper used at build time (Node) and at runtime (service worker)
scripts/                     Repo scripts (local build)
docs/adrs/                   Architecture decision records
```

### Toolchain

- Node ≥ 20 and **pnpm 9.12.0** (`npm install -g pnpm@9.12.0`)
- **Rust 1.86.0**. `rust-toolchain.toml` selects it automatically.
- **wasm-pack**, plus **wasm-opt** from Binaryen

### Build

```sh
# 1. Wasm compiler
cd packages/filter-compiler-rs
wasm-pack build --release --target web --out-dir pkg
cd ../..

# 2. Extension
pnpm install
pnpm -F @ad-blocker/extension lists:fetch   # download the filter lists
pnpm build                                  # → apps/extension/dist
pnpm test
```

Load `apps/extension/dist` with **Load unpacked**. After rebuilding, press
reload on the extension card.

**Windows:** if Smart App Control is on, it blocks the programs Rust compiles
during a build. Build the wasm part in WSL instead. After installing Rust,
wasm-pack and binaryen inside WSL, run this from PowerShell:

```powershell
.\scripts\build-local.ps1             # full build
.\scripts\build-local.ps1 -SkipWasm   # TypeScript-only changes
```

### Releasing

1. Bump `version` in `apps/extension/manifest.json` and
   `apps/extension/package.json`. A test makes sure they match.
2. Commit, then tag and push:

   ```sh
   git tag v0.1.0
   git push origin v0.1.0
   ```

3. The **Release** workflow builds everything from scratch and publishes a
   GitHub Release with the zip attached. It fails if the tag doesn't match
   the manifest version.

## License

MIT. See [LICENSE](LICENSE). The filter lists are © their respective authors
([EasyList](https://easylist.to/)) and are downloaded at build time rather
than stored in this repo.
