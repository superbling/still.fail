# Working in `pion/updater` (for agents)

Standalone Pion workspace (`pion.toml`) for the unified, crash-safe desktop and station auto-updater (`stillfail-updater`).

## Boundaries

- Reuse `pion/station/TOOLCHAIN` and `pion/station/scripts/ensure-pionc.sh`. Never add a second toolchain pin.
- Keep `pion/updater/` independent of `libstillfail_shell.a`, SQLite, `pion/station-main/`, `pion/client-core/`, and `pion/app/`. Only depend on `pion/base/packages/base_codec`, locked `AFK-surf/pion-packages` crates (`updater`, `zip`, `flate`, `base64`, `crypto`) and `AFK-surf/invar`'s `updater_sys` (at its own single 40-char `invar` pin, validated independently from the UI workspaces by `sh pion/app/scripts/check-invar-pin.sh`).
- The transactional state machine, signed manifests and OS shim belong upstream: `pion-packages`' `updater` and `invar`'s `updater_sys`. Fix them there and move the pin. Never copy them here.
- What is still.fail's alone stays in `packages/updater_cli`, pure and unit tested: `packages/updater_cli/src/release_policy.pion` (release keys, kinds, the `0.<minor>.<build>` binding, ML-DSA-87 failing closed, station feed addresses) and `packages/updater_cli/src/wal.pion` (state files written as `schemaVersion: 1`, so an older updater can take over after a rollback).
- Call `updater_sys`'s lock, in-use check, atomic write, download and app launch only with still.fail's own names (`ENV_PREFIX`, `MUTEX_PREFIX`, `USER_AGENT`, `REPLACE_RETRY_MS` in `packages/updater_cli/src/main.pion`, and `INSTALL_MUTEX_PREFIX` in `packages/updater_cli/src/station_apply.pion`). Its defaults are invar's: another Windows mutex would let an installed updater and a new one run at once, and the app would find no nonce.
- Never shell out with interpolated strings.
- `packages/updater_cli` builds the standalone `stillfail-updater` binary (`darwin-arm64`, `linux-x64`, `linux-arm64`, `win32-x64`, `win32-arm64`), serving:
  - `verify-manifest` (desktop `stillfail-desktop-{mac,win,linux}` and station `stillfail-station-release` with `--platform`),
  - `station-plan` (verify a station feed before returning the installer environment, including when the station engine cannot start),
  - `station-apply` (native station self-update apply path: SHA-256 verification followed by single-pass extraction via `tar` on Unix or streaming `zip` on Windows, `install.lock` interop, `stand_down` superseding check, same-version fast exit, updater self-reexec, Node runtime link/hardlink, rescue checks, atomic directory swap, `SIGUSR2`/named-pipe handoff with 50 ms polling and conditional rollback matching `install.sh`/`install.ps1`, `exit 76` when handoff got no answer or launcher changed after swap without rollback, and `exit 75` fallback before touching `<app>` on unsupported boundaries; service template changes, `dup_products`, and Windows `$sameTask` detection belong to the caller or fallback installer),
  - `stage` (verifies Ed25519 manifest + archive SHA-256/size outside `updater.lock`, optionally extracts atomically into `--slot-root <root>/releases/<build>` with `.updater-slot-verified`, and commits `Staged` WAL under brief lock),
  - `apply-mac` (APFS `RENAME_SWAP`, `NSWorkspace` launch returning real PID + injecting `STILLFAIL_UPDATER_NONCE`/`BUILD`/`STATE_DIR`, health-gated commit or terminate + rollback; the replaced build waits as `backup/<build>/prev.bundle`, never a `*.app` LaunchServices would list as a second app, and every bundle let go is `lsregister -u`'d before it is removed),
    A build macOS did not let run (`updater_sys`'s `Refused`, that alone) is not a crash: it is asked for again, then given back without entering `badBuilds`, and `open-failures.json` holds it longer each time (`packages/updater_cli/src/open_policy.pion`; the app reads its `build`, `retryAt` and the rest to hold the download and to report). A build that ran and ended is quarantined as before. No answer (`Pending`) is no refusal: the build may come up later and crash between two looks. Write a build as opened only once its health is committed. Never let a refusal quarantine, nor a crash pass for a refusal: a good build blocked keeps a person on the old one, a broken one let through opens for nobody.
    A staged app whose quarantine mark stays is refused before the app is told to end: macOS would ask the person before it opens it, and nobody may be there. `apply-mac` ends with 3 for this alone, and the record holds every build (`anyBuild`), as the next one would keep its mark too, while the build it was `from` runs. Never drop the answer of `strip_quarantine`.
  - `launch-slot` (Windows/Linux immutable versioned slots + thin stub launcher, optional `--run-dir <name>` fixed materialized run directory for stable Windows Firewall path, `lkg.json` fallback on missing/corrupt `state.json`, active-trial and live-instance passthrough forwarding, health-gated commit + GC),
  - `commit-health` (defaults `--pid` to parent app `ppid()`, requires `--nonce` or `STILLFAIL_UPDATER_NONCE` during watched trials unless the caller is the trial's own process running inside the target bundle (`adopts_trial`: an instance LaunchServices answered the helper's launch with), supports `--allow-cold-commit` only when `trial_pid == 0` after quit-time updates),
  - `recover` (idempotent build-identity-verified crash recovery; never sends signals to unverified persisted PIDs, preserves quit-time `trial_pid == 0` trials unless `--force-rollback-trial` is explicitly passed).

## Verification

- `sh pion/station/scripts/ensure-pionc.sh`
- `bash pion/updater/scripts/test.sh`
- `bash pion/updater/scripts/build.sh <target> <out>`
