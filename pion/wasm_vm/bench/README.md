# Benchmarks

Six workloads in one plugin (`plugin/src/lib.pion`, built to `bench.wasm`), run by
two runners on the same machine with the same inner repeats and FNV-1a checksums:

| runner | what |
|---|---|
| `runner` (`wasm_vm_bench`) | `pion/wasm_vm`, fuel on or off |
| `wasmi_ref` | Rust `wasmi` 2.0.5, fuel on or off, `lazy-translation` (default) or `eager` |

Workloads: `fib_rec` (`fib(30)`), `sieve_100k`, `sha256_64kb`, `json_filter_1k`
(parse 1000 records, filter, aggregate, buffers through `pion_plugin_alloc/free`),
`sched_score_100` (100 station/account candidates, tag match and weighted ranking),
`cold_instantiate` (compile + validate + instantiate + first call). `warm_instantiate`
(instantiate + first call from a `WasmModule` compiled once, as a host that caches
modules by hash does) is reported beside them and stays out of the geometric means.

`wasmi_ref` defaults to `lazy-translation` (bodies validated eagerly at compile time,
translated on first call), matching `pion/wasm_vm` 0.1.3+'s eager-validation + lazy
IR lowering. Pass `--wasmi-compilation eager` to compare against eager full-module
translation.

Pass marks: against `wasmi` 2.0.5 (`lazy-translation`, fuel on and fuel off),
`compare.py` enforces the speed gate (`--min-geomean 0.65`, `--min-case 0.48`,
calibrated with `pion/station/TOOLCHAIN` `bec1de0f2d`
(`AFK-surf/pion` `#447`/`#482`/`#483`/`#502` threaded `Jjtbl` dispatch) and
`wasm_vm` 0.1.5 on Ryzen 7 PRO 8845HS: `0.99x` fuel / `0.97x` no-fuel geomean,
`0.72x` fuel / `0.71x` no-fuel min case on `sched_score_100`, `1.33x` on
`fib_rec`, `1.37x` on `cold_instantiate`, `18.0 KB/instance` incremental RSS;
M2 stretch targets are `0.95x` / `0.75x`): it exits `2` and prints every
failing workload or geometric mean.

In GitHub Actions CI (`.github/workflows/pion-wasm-vm.yml`, `timeout-minutes: 3`),
`compare_test.py` verifies the exit-code-2 gate logic on synthetic runners
(including a 100x slowdown, single-workload 2x regressions under `--case-floor`
and `--gate-mode`, and invalid/NaN timing rejection) and checks the real runner's
7 workload checksums against `expected.txt`; `compare.py` then runs:

1. **Same-engine regression gate vs pinned `pion@bec1de0f` + `wasm_vm-v0.1.6` (`bce16e28`)**
   (`--ref-label baseline`, `--min-geomean 0.70`, `--min-case 0.60`): interleaves
   the candidate `vmbench` (built with the PR's `pion/station/TOOLCHAIN`) against
   a cached baseline runner built with the fixed `pion@bec1de0f` compiler/QBE/runtime
   and `wasm_vm@bce16e28` on the same runner across all 6 `bench.wasm` workloads
   and all 3 `--gate-mode` kernels (`f64_100k`, `coremark_1_0`,
   `hostcall_noop_200k`), fuel on and off. Because healthy ratios are ~`1.00x` on
   every CPU, any single-workload 2x regression from either `wasm_vm` or
   `TOOLCHAIN` changes drops to ~`0.50x < 0.60x` and exits `2` without cross-CPU
   `wasmi` drift.
2. **Cross-engine speed & bit-exactness gate vs cached `wasmi 2.0.5`**:
   - `bench.wasm` (3 rounds × 3 samples, `--min-geomean 0.80`, `--min-case 0.60`).
   - `--gate-mode` (3 rounds × 3 samples, `--min-geomean 0.65`, `--min-case 0.40`)
     covering `f64_100k` (100k IEEE-754 f64 + sqrt, ground truth
     `3ffc013774c9f853`), `coremark_1_0` (real upstream Apache-2.0
     `coremark.wasm` from
     `https://github.com/wasmi-labs/wasmi-benchmarks/blob/64100c21c2b7026d23c651a6024479c757b61b75/res/wasm/coremark.wasm`,
     SHA-256 `1a4abcbf5f98089668d620aae935d53409d9f2bb5e685433f6d13f01de69cce4`,
     Git blob `8f798717688e44fe713dbc5e738d8028d682247f`, driven with deterministic
     synthetic `env.clock_ms` `[0, 2000, 2000, 14000]` so CoreMark runs fixed 60
     real iterations and verifies all 4 upstream CRCs -> `0000000040a00000`), and
     `hostcall_noop_200k` (`define_func_raw` vs `wasmi` `func_wrap`, ground truth
     `0000000000030d40`), with `--expect` ground-truth enforcement.
3. `vmbench gate-mem --require-rss` checking deterministic 20-instance
   incremental RSS (`<= 48 KiB/inst`, fail-closed on Linux) and post-lowering
   IR expansion ratio (`<= 1.80x` across the 62/67 functions / ~90% of code
   bytes exercised on `bench.wasm`; `1.225x` with `wasm_vm-v0.1.6`).

Official >= 10 s real-clock CoreMark 1.0 scoring is run offline on idle
machines; CI gates the exact same upstream `coremark.wasm` binary at fixed 60
iterations inside the 3-minute job budget. For high-precision benchmark
numbers, run `compare.py` on an idle machine:

```sh
eval "$(sh pion/station/scripts/ensure-pionc.sh --print-env)"
PION_WASM_OPT=/path/to/binaryen-version_134.a/bin/wasm-opt pionc build --release --no-provenance --target wasm32 --wasm-plugin pion/wasm_vm/bench/plugin -o pion/wasm_vm/bench/bench.wasm
pionc build --release -p wasm_vm_bench -o /tmp/vmbench pion/wasm_vm
CARGO_TARGET_DIR=/tmp/wasmi_ref_target cargo build --release --manifest-path pion/wasm_vm/bench/wasmi_ref/Cargo.toml
python3 pion/wasm_vm/bench/compare.py pion/wasm_vm/bench/bench.wasm /tmp/vmbench /tmp/wasmi_ref_target/release/wasm_vm_wasmi_ref 7
```

`compare.py` interleaves the runners round by round (so machine load hits all of
them), reports per-workload medians, the speedups (geometric means) and whether every
checksum equals `wasmi`'s. Run it on an idle machine.
