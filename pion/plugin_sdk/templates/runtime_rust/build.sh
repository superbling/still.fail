#!/usr/bin/env bash
# Builds the zero-WASI `#![no_std]` Rust `provider.runtime` (`http_sse`) template for
# `wasm32-unknown-unknown`, optimises it with the pinned `wasm-opt -Oz`, and enforces
# size (< 81,920 B), zero imports, and initial memory (<= 2 pages).
#
# usage: ./build.sh [out-wasm-path]
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
raw_out="${1:-$here/target/runtime_rust_demo.wasm}"
case "$raw_out" in
  /*) out="$raw_out" ;;
  *) out="$PWD/$raw_out" ;;
esac
max_bytes=81920
max_init_pages=2

# Always build from the template directory so `.cargo/config.toml` (`-zstack-size=65536`) applies.
cd "$here"
cargo build --manifest-path "$here/Cargo.toml" --release --target wasm32-unknown-unknown
raw="$here/target/wasm32-unknown-unknown/release/monoid_runtime_rust_template.wasm"

mkdir -p "$(dirname "$out")"
opt=""
cache_opt="${XDG_CACHE_HOME:-$HOME/.cache}/pion-plugin-sdk/binaryen-version_125/bin/wasm-opt"
if [ -n "${WASM_OPT:-}" ] && [ -x "$WASM_OPT" ]; then
  opt="$WASM_OPT"
elif [ -x "$here/../../scripts/wasm-opt.sh" ] && opt_found="$(bash "$here/../../scripts/wasm-opt.sh" 2>/dev/null)" && [ -x "$opt_found" ]; then
  opt="$opt_found"
elif [ -x "$cache_opt" ]; then
  opt="$cache_opt"
fi

if [ -n "$opt" ]; then
  "$opt" -Oz --strip-debug --enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int "$raw" -o "$out"
elif [ "${ALLOW_UNOPT_WASM:-0}" = "1" ]; then
  echo "WARN: pinned wasm-opt not found; copying unoptimized wasm (ALLOW_UNOPT_WASM=1)" >&2
  cp "$raw" "$out"
else
  echo "FAIL: pinned wasm-opt (Binaryen version_125) not found; set WASM_OPT or ALLOW_UNOPT_WASM=1" >&2
  exit 1
fi

node - "$out" "$max_bytes" "$max_init_pages" <<'JS'
const fs = require("fs");
const [file, maxBytesStr, maxPagesStr] = process.argv.slice(2);
const maxBytes = Number(maxBytesStr);
const maxPages = Number(maxPagesStr);
const b = fs.readFileSync(file);
if (b.length >= maxBytes) {
  console.error(`FAIL: ${file} is ${b.length} bytes (budget < ${maxBytes})`);
  process.exit(1);
}
if (b.length < 8 || b[0] !== 0 || b[1] !== 0x61 || b[2] !== 0x73 || b[3] !== 0x6d || b[4] !== 1 || b[5] !== 0 || b[6] !== 0 || b[7] !== 0) {
  console.error(`FAIL: ${file} has invalid wasm header`);
  process.exit(1);
}
let i = 8;
function uleb() {
  let val = 0, shift = 0;
  while (true) {
    const byte = b[i++];
    val |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return val >>> 0;
    shift += 7;
  }
}
let imports = 0;
let initPages = 0;
while (i < b.length) {
  const secId = b[i++];
  const secLen = uleb();
  const secEnd = i + secLen;
  if (secId === 2) {
    imports = uleb();
  } else if (secId === 5) {
    const count = uleb();
    if (count > 0) {
      const flags = b[i++];
      initPages = uleb();
      if ((flags & 1) !== 0) uleb();
    }
  }
  i = secEnd;
}
if (imports !== 0) {
  console.error(`FAIL: expected 0 imports, got ${imports}`);
  process.exit(1);
}
if (initPages > maxPages) {
  console.error(`FAIL: expected initial memory <= ${maxPages} pages, got ${initPages}`);
  process.exit(1);
}
console.log(`OK: ${file} (${b.length} bytes, ${imports} imports, ${initPages} initial pages)`);
JS

if [ -n "${MONOID_PLUGIN_BIN:-}" ] && [ -x "$MONOID_PLUGIN_BIN" ]; then
  "$MONOID_PLUGIN_BIN" verify "$here/manifest.json" "$out"
fi
