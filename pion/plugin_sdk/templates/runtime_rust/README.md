# Rust `provider.runtime` Adapter Template (`#![no_std]`, zero WASI)

A standalone Rust template implementing the `monoid-plugin-v1` `provider.runtime` (`v1alpha1`) ABI in `wasm32-unknown-unknown` with **zero imports** (no WASI, no `pion_rt`). It lives outside `packages/` and `examples/` to keep `pion/plugin_sdk` pure Pion.

## What it implements

- Exports: `monoid_plugin_abi`, `monoid_plugin_init`, `monoid_plugin_invoke`, `pion_plugin_alloc`, `pion_plugin_free`
- Memory safety: coalescing free-list `#![no_std]` allocator over `wasm32::memory_grow` (no per-turn linear memory leaks)
- Transport: `http_sse` (`sse` `"<event>\t<data>"` and `ndjson` raw JSON lines): streaming `runtime_http_stream_open` / `runtime_http_stream_close`, proactive stream close on `turn.ended`, non-2xx `http` error fallback, and `OP_RUNTIME_STREAM_EOF`

For a `stdio` / `ndjson` ACP reference plugin, see `pion/plugin_sdk/examples/runtime_acp_demo/`.

## Build

Requires `rustc` with the `wasm32-unknown-unknown` target and the repo's pinned `wasm-opt` (`binaryen-version_125`, resolved via `$WASM_OPT`, `../../scripts/wasm-opt.sh`, or `~/.cache/pion-plugin-sdk/binaryen-version_125/bin/wasm-opt`; `build.sh` exits non-zero if missing unless `ALLOW_UNOPT_WASM=1` is explicitly set):

```bash
chmod +x build.sh
./build.sh ./runtime_rust_demo.wasm
```

`build.sh` always builds from the template directory so `.cargo/config.toml` applies regardless of caller working directory, and enforces:

- Binary size `< 81,920` bytes
- `0` Wasm imports (no WASI / no host imports)
- Initial linear memory `<= 2` pages

## Hard rules for `provider.runtime` guests

1. **Header-only slicing**: `pion_plugin_alloc(n)` stores the total allocation size in the 8 bytes immediately preceding the returned pointer; `pion_plugin_free(ptr)` guards `ptr < 8` and reads that header. Never slice or offset pointers returned by `pion_plugin_alloc`.
2. **Stack size**: `.cargo/config.toml` sets `-zstack-size=65536` (64 KiB) to stay at `<= 2` initial pages and well inside the 16 MiB (`256` pages) runtime memory ceiling.
3. **Fuel budget**: Raw-frame ops (`OP_RUNTIME_CHUNK_RAW = 0x0907`, `OP_RUNTIME_CHUNK_BATCH = 0x0908`) bypass outer JSON parsing. Default `fuelPerCall` is `20_000_000` (max `500_000_000`).
4. **Large `> 32 KiB` payloads**: String values over 32 KiB arrive as session-unique `$monoid_blob:<nonce>:<seq>$` placeholders. Forward them verbatim inside the same call's `runtime_emit` event; never store them across calls or send them in HTTP requests.
5. **No real secrets or internal domains**: Keep manifests and fixtures strictly fictional (e.g. `runtime.example.com`).
