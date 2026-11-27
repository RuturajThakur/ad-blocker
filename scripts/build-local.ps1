# Local build on Windows: wasm compiler in WSL (Smart App Control blocks
# locally compiled Rust build scripts on Windows), everything else natively.
#
#   .\scripts\build-local.ps1              # full build
#   .\scripts\build-local.ps1 -SkipWasm    # reuse existing pkg/ (TS-only changes)
#   .\scripts\build-local.ps1 -FetchLists  # also refresh vendor filter lists
#
# Output: apps\extension\dist — reload it at chrome://extensions.
param([switch]$SkipWasm, [switch]$FetchLists)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (-not $SkipWasm) {
  Write-Host '==> wasm (WSL)' -ForegroundColor Cyan
  $wslRoot = (wsl -e wslpath -a ($root -replace '\\', '/')).Trim()
  wsl -e bash -lc @"
set -e
source ~/.cargo/env
cd '$wslRoot/packages/filter-compiler-rs'
export CARGO_TARGET_DIR=`$HOME/.cache/adb-target
wasm-pack build --release --target web --out-dir pkg
wasm-opt -O3 --strip-debug pkg/filter_compiler_rs_bg.wasm -o pkg/filter_compiler_rs_bg.opt.wasm
mv pkg/filter_compiler_rs_bg.opt.wasm pkg/filter_compiler_rs_bg.wasm
"@
  if ($LASTEXITCODE -ne 0) { throw 'wasm build failed' }
}

if (-not (Test-Path 'packages\filter-compiler-rs\pkg\filter_compiler_rs_bg.wasm')) {
  throw 'packages\filter-compiler-rs\pkg is missing; run without -SkipWasm first'
}

Write-Host '==> pnpm install' -ForegroundColor Cyan
pnpm install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { throw 'pnpm install failed' }

if ($FetchLists -or -not (Test-Path 'apps\extension\vendor\easylist.txt')) {
  Write-Host '==> fetch filter lists' -ForegroundColor Cyan
  pnpm -F @ad-blocker/extension lists:fetch
  if ($LASTEXITCODE -ne 0) { throw 'lists:fetch failed' }
}

Write-Host '==> build extension' -ForegroundColor Cyan
pnpm build
if ($LASTEXITCODE -ne 0) { throw 'build failed' }

Write-Host "`nDone: apps\extension\dist  (reload it at chrome://extensions)" -ForegroundColor Green
