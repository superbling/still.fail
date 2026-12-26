# Working in `pion/wasm_vm` (for agents)

The repository's side of its WebAssembly interpreter: the VM itself is `AFK-surf/pion-packages`' `wasm_vm` (Core 1.0 + sign-ext + sat-ftoi + bulk-memory, pure Pion, no JIT, so it runs on iOS), taken at one exact release tag; this workspace holds its spec runner (`packages/wasm_spec`), the benchmark against `wasmi` (`bench`) and the example plugins run on it (`tests/plugin_examples`).

## Boundaries

- The VM's code is never copied into this repository: a fix or a missing API goes upstream into `pion-packages` and comes back as a new tag. Every user (`pion/app`, `pion/sched`'s `sched_plugin`, `pion/station-host`'s `host_plugins`, this workspace and `tests/plugin_examples`) names the same `wasm_vm-v*` tag and updates its `pion.lock`s in one change. `wasmi` lives only in `bench/wasmi_ref` as a same-machine reference and never becomes a dependency.
- It is the one Wasm interpreter of the repository: the app runs mini-programs and workspace plugins' views on it (`pion/app/packages/sfbase/src/viz_wasm_vm.pion` and `plugin_view_host.pion`, hosts over its public API and nothing more), and no other decoder, validator or executor of Wasm is written beside it. A tag is taken only once its own tests pass with the app's pionc (`pion/app/TOOLCHAIN`) as with this workspace's (`pion/station/TOOLCHAIN`), natively and for `wasm32` (run from a `pion-packages` checkout at that tag: `pionc test --release [--target wasm32] packages/wasm_vm`); no CI job here runs them.
- Do not change `pion/station-host/` or `cloud/` from here, but for a tag bump's `pion.toml` and `pion.lock` lines.
- `tests/plugin_examples` (a package of its own, outside the workspace: it depends on `pion/plugin_sdk`'s harness, which depends on no engine) runs `pion/plugin_sdk`'s example plugins as their real modules on this VM; `pion-plugin-sdk.yml` runs it for a change to either side.

## The spec runner

- The VM's errors keep the spec's stages (`malformed:` from decoding, `invalid:` from validation, `unlinkable:` / `uninstantiable:` from `instantiate`), and `packages/wasm_spec` checks every command's stage and trap kind: a bump whose runner fails is refused, never answered by loosening the runner.

## Fixtures

- `tests/spec/*.bin` come only from `tests/gen/wast2bundle.py` over the upstream commits in `tests/spec/SOURCES.md`; never edit them by hand.
- `bench/bench.wasm` is the build of its plugin source through binaryen `version_134.a`'s `wasm-opt` (`PION_WASM_OPT`, the command in the source's head); CI fails when they differ, so a bump of `pion/station/TOOLCHAIN` rebuilds it in the same change.
- Performance claims come from `bench/compare.py` (interleaved runs, every checksum equal to `wasmi`'s) on an idle machine, never from a loaded one.

## Verify

- `pionc fmt --check pion/wasm_vm`
- `pionc check --json pion/wasm_vm`
- `pionc test --release pion/wasm_vm` (iterate with `--filter <name>`)
- `bash pion/wasm_vm/tests/plugin_examples/run.sh [<out>]` (the example plugins as modules)
- `bench/README.md` for the benchmark against `wasmi`
