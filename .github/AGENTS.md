# Working on CI (for agents)

- Ready same-repo PRs to main run Linux checks (ARM64 shell for portable tests). Forks use `contributions` (`*-cloud` on cloud), drafts skip. Merge groups test Linux/Mac/Windows. Both require `gate`. Release smoke runs for release CI changes, `release/*` or `-f release_smoke=true`. Manual checks: `workflow_dispatch`. `scripts/plan.sh` selects parts.
- Hosted jobs record GitHub deployments (`deployed/beta`, `deployed/beta-station`, `deployed/stable`). Require a valid success. Only a full scan with no statuses allows old tags, then beta for Station. API errors stop planning. Deployments do not prevent Git GC. Keep refs like `release/*` so `git cat-file -e` can find old release SHAs.
- `scripts/wait-shell.sh` and `scripts/acquire-*` find runs by head SHA (`event=schedule` on main, `event=merge_group` in queue, else PR/push); verify receipts by artifact suffix (PR merge SHA) and keep checkout/OIDC/uploads on `github.sha`.
- `workflows/preview.yml` is `main` push/dispatch only. Standalone workflows (`pion-updater`, `pion-launcher`, `pion-runner`, `rules`, `apptools`, `pion-plugin-registry`, `pion-plugin-sdk`, `station-docker`, `pion-ui`, `pion-station-main`, `pion-station`) use `push: [main]` + `pull_request: [main]` (matching `paths` except `pion-ui`/`pion-station-main`/`pion-station` omit `pull_request.paths` for Ruleset `*-gate`, PR concurrency, draft/fork guards; L4ES excludes `pull_request`; `pion-station*` pass `PIPELINE_HEAD_SHA`). `pion-ui`, `pion-station-main`, and `pion-station` add `merge_group`, PR tiering, `main` `tree_id`/skip reuse (`pion-station-main`: +4h CAS freshness, 5d idle-skip `schedule`; `pion-ui`: 4h cache-warm `schedule`), and `*-gate`. `cache-prune.yml` uses schedule/dispatch. Stay under `GITHUB_TOKEN`'s 1,000 req/hr REST limit: prefer git/GraphQL, poll 15 s (skip `/artifacts` while queued), save caches on change only.
- Every job sets `timeout-minutes` <= 5 except `scripts/ci-timeouts.py`'s `LONGER` (10m; 15m: `prebuild.yml` `build`,
  `security-checks.yml` `codeql`, `secret-scan`). Pion workflows (`pion-*.yml`, `PION_WORKFLOWS`) cap jobs at 3m (`PION_LIMIT`),
  total slots at `MAX_PION_WORKFLOW_SLOTS` (`DYNAMIC_SLOTS` for dynamic matrices; caps only fall), and warn `> 60s`
  (`if: always()`). Never split runs. CAS saves (Windows Pion, `pion-client-core-test`): main/dispatch/schedule, or ready same-repo PRs (no `fork-pr-*`, `refs/pull/<N>/merge`: core empty match `JOB_END - 14`; both Windows host `cas_warm != 'true'` `DEADLINE=152`). Pass: full key; cut/fail: `<prefix>-<run_id>-<attempt>`. Minutes truncate (3.8→3): trailing saves use `scripts/with-timeout.sh`
  `@$((JOB_END - 35))` (by what follows it), `JOB_END` set by the first step minus 5 s setup (preview ios/windows 8). Linux and iOS (`xcode-27`) unit stores
  key on compiler (`IMG`: `cc`, 12 hex of clang `--version`, preprocessed C standard headers, plus iOS SDK build — not
  `linux-libc-dev` or `ImageVersion`) to avoid mixed-compiler overwrites and same-compiler store splits.
- Pion station jobs use `actions/pion-cas` (one `pion-cas-v2-*` slot per writer; `station-host-linux-bin` builds once on `station-host-e2e-faults-0` for e2e/engines/rows-parity/token). Share `pion.lock` checkouts (`pion-station-git-v2-*` for station/station-main/harness, `pion-station-git-host-v3-*` for `pion/station-host` and `station-pion`); drop bare mirrors first; save only on main, `reserve` s before `JOB_END`; skip self-hosted caches. `station/side/pion-station-sessions-host-e2e.test.ts` runs in `check-base` (`scripts/check.sh` part station, `g3_paths`; `test/g3-gate-plan.test.ts`), not its own job.
- Use GitHub's standard `ubuntu-24.04` runners for Linux CI; do not use paid runners. Exception: `workflows/pion-ui.yml`
  (Linux jobs except JDK/Android-SDK `pion-ui-check`, `pion-app-host-build`, `pion-client-core-test`) and
  `workflows/pion-station-main.yml` (Linux jobs; `actions/ensure-sqlite-dev` installs `libsqlite3-dev` when absent)
  route via `vars.L4ES_PION_UI_RUNNER` / `vars.L4ES_PION_STATION_RUNNER` / `vars.L4ES_LINUX_RUNNER` (empty or `off`
  falls back to `ubuntu-24.04` for new runs only; cancel queued runs to roll back; stalled pools do not auto-failover).
  Before enabling any `L4ES_*` var: provision a `>=4 vCPU` high-CPU/low-RAM `runner-ubuntu24` pool (`max_runners >= 30`),
  restrict its org Runner Group to `AFK-surf/monoid` and only those two workflows + require external fork PR approval
  (workflow expressions are not a fork boundary), and pass a `workflow_dispatch` canary (incl. `pion-main-unit` TSan).
  Every native part made of Rust (`scripts/native.ts` `apart`) is built by `workflows/prebuild.yml` alone, run by hand on
  the branch that changes it (`stable.yml`: on the release branch); all other jobs fetch it or fail saying so. Two merged
  changes of one part's sources need it run again after a rebase. The pipeline builds only missing Pion, zig and Swift
  parts: `natives-build-linux` (`linux-x64`) and `natives-build` (Linux ARM64 and Windows). `check-linux` needs their
  Linux x64 builds and readers. `workflows/native-cargo-cache.yml` warms `launcher-windows` and `shell-apple*` Cargo targets.
  Main jobs bypass the `natives` join used by other workflows and `gate`; queue runs scope `win32-*` to `station`/`station_windows_test`
  and skip `android-arm64`. On main, `workflows/main-natives-linux.yml` publishes
  missing `--linux`/`--mac` archives between `pipeline.yml`'s runs (push + 15m schedule, <=2 fails/SHA; skips active
  `plan`). Main publishes by source key; branches stage in R2 with per-slot receipt artifacts.
  `natives-readers-linux` keeps pionc's CAS via `actions/pion-cas`. Each Rust check shard uses its own runner
  and Cargo target; `plan.sh` selects Rust checks when inputs change.
- Run Apple jobs on Macs. Queue `check-mac`, `helper-tests`, `station-host-macos*` and `desktop-build` on
  `macos-26` (main uses `macos-ci` unless `vars.MINI1 = 'off'`). Keep stable R2 `--hand` on hosted Macs.
  Only `workflows/macos-pion-cache.yml` saves hosted CAS on `release/*`, by hand. Run it on main with `ref` before you
  queue a new station compiler.
  Keep `natives-mac*` separate for the 5m cap. Use `--publish` on main's hosted Macs. With the production token,
  use `--publish-store` on main's self-hosted Macs and stable's `station-natives-*` for faster uploads and reruns. Build Android on `ubuntu-24.04` and sign Mac builds on `macos-26`.
- A job that needs another job's output says that job's result in its `if:` (`contains(fromJSON('["success","skipped"]'),
  needs.natives.result)`): one cut at its `timeout-minutes` is `cancelled`, not `failure`, so `!cancelled() && !failure()`
  alone runs downstream jobs without the readers. A `skipped` upstream with `needs:` of its own may be skipped by their
  failure: distinguish planned vs cascading skips via the planner output (`pion-station.yml`'s gates).
- A check that failed and passed on the same commit is never rerun green (the root AGENTS.md): a branch's `gate`, in a
  run attempted again, fails unless every job that failed or was cancelled before failed for GitHub's or the network's
  sake, was cancelled by GitHub idle after its steps passed, timed out as the runner got its action, or stopped only at
  `native.ts`'s exact missing-prebuild diagnostic (`scripts/gate-rerun-check.mjs`; `natives` goes by the jobs it joins).
  Do not rerun an old commit's main pipeline: it deploys that beta over the newer one.
- An artifact uploaded for people to look at (pictures, logs, what moved) says `continue-on-error: true` so a transient
  upload reset does not fail a passed check. One a later job downloads does not, unless that job is skipped without it
  (monoid's betas, `monoid-upload`'s outcome in the job's outputs). `.github/actions/natives` downloads branch native
  receipts via `scripts/download-artifact.sh --merge --allow-empty` instead of actions/download-artifact (which can
  leave truncated zips or hang 180 s on retried sockets): each zip is verified by size and digest, resumed by Range,
  and exposed only when every matched zip completes.
- Client `put-*` jobs make deltas with `scripts/release-deltas.ts --deadline 150` and upload them before they replace
  the feed. Both steps use `continue-on-error: true` so either can fail without blocking the release.
  Keep `deltas-web` and `beta-station.yml`'s `deltas-station-{mac,other}` separate. All run on `ubuntu-24.04` for fast R2 transfers
  and Android's `javac`. Keep deadlines inside 5m. Split work (station uses 3 platform shards) or trim bases (max 10).
- Stable (`workflows/stable.yml`) runs from main's head against the release's older checkout: a step that needs newer
  scripts takes them from `$GITHUB_SHA` (`git show`, a sparse checkout). Its station is built into a directory and
  staged; only `station-put` puts it, packages then `station.json` seconds apart, so a run cut before leaves the channel
  as it was. `station-natives-*` restore R2-staged pipeline natives (`plan.outputs.pipeline_run`) and build only what
  `native-artifacts`, the store (`natives/`), and that handoff lack.
- In `workflows/rules.yml`, `built` runs independently (gets Pion itself). `tools` publishes
  upstream Lean on `main` to the immutable public GitHub Release `rules-lean-cache` (passing misses by run artifact;
  `proved` verifies the archive's SHA-256 and falls back to the artifact on miss) and proves fresh code; Tamarin stays
  independent. Keep `station-node-0.1.17960-cache` (`scripts/last-node-release.sh`).
- Stable builds the Pion apps with the release's own scripts in `pion/app/scripts`. Android, macOS and Windows read the beta's CAS
  slots without saving; a release whose checkout still has the Hermes core's `win_core.c` (from before the native apps
  dropped Hermes) still gets the engine and `core.hbc` it builds with. Validate both toolchain pins bytewise as `check-toolchain.sh --read` does.
  Promote the beta web artifact (`cloud-web-pion-<sha>`, prefixed with `monoid-` for monoid) unchanged when present.
  Use main's `scripts/promote-web.py` with `STILLFAIL_REPO_ROOT` set to the release checkout. Otherwise build it there.
- Every beta and preview ships the pure-Pion app: `pipeline.yml`'s `app-web` (sparse checkout, `actions/node`,
  `pion/app/scripts/web-app.sh` with no MoonBit or pnpm), `desktop-build` (links it in its bundling step), `desktop-win`
  and `desktop-win-arm64` (no MoonBit installed; `setup-bare.exe` cached by exact source hash and shared with
  `preview.yml`'s `windows`/`windows-arm64`) and `android`,
  `testflight.yml` (its `tests` `pion-ui.yml`'s jobs, called) and `preview.yml`'s Linux, Windows and iOS apps (the
  unsigned iOS app's CAS slot `preview-ios` seeds the TestFlight's `testflight-ios`). Their pionc, the lockfiles'
  checkouts and each job's CAS slot come from `actions/pion-ui` (a slot falls back to `pion-ui.yml`'s job building the
  same library; main saves).
- `desktop-build` waits on `natives-mac` alone (Apple parts); `desktop` waits on it alone and signs its unsigned
  bundle (R2 `--hand` on Mini1, `mac-unsigned-<sha>` on `macos-26`) as still.fail's and monoid's at once on one Mac
  (`release-desktop-both.sh`, monoid's failing warns; `monoid-desktop-put` deltas on `ubuntu-24.04`),
  never waiting on Linux `natives` or readers. On main, `api`, `static`, `monoid-*`, `put-*`, and `changelog` deploy
  directly after their builds without waiting on `check*` (`done` still waits on them: `deployed/beta` never
  passes red checks). Upload jobs (`deltas-*`, `desktop`, `monoid-desktop-put`,
  `monoid-android`, `monoid-desktop-win*`, `put-*`, `changelog`) take `.github/actions/node` alone (no pnpm; Cloudflare
  API with token, wrangler only without). `release-prune` and `timing` run after the run ends
  (`workflows/pipeline-after.yml`).
- Betas go out every half hour (`pipeline.yml` and `beta-station.yml` on `schedule`, never on `push`): a run with
  nothing after its deployment marker releases nothing, and the marker stays until every part is out, so the next run
  makes up a failed one (`make-up`). Run `workflow_dispatch` to release sooner.
- Each part's `put-*` needs its own chain alone (`pipeline.yml` clients, `beta-station.yml` station); failed/cancelled
  parts leave feeds unchanged, stay red, and hold `done` (`deployed/beta`) or `done-station` (`deployed/beta-station`).
  Only each workflow's concurrency group (`pipeline-refs/heads/main`, `beta-station-refs/heads/main`) serializes puts:
  no `put-*` takes its own group or moves to `workflows/pipeline-after.yml` (which runs after both).
- The Monoid TUI publishes three content-addressed archives to the shared releases bucket before `tui-put` publishes
  either signed feed. Its beta jobs wait only for their native inputs, and the stable jobs build the revision selected
  in `plan`. The deploy marker waits for a requested TUI feed. Keep each of these jobs within five minutes.
- The Android delta's deflater is part of the format: JZlib's version (`pion/app/android/jzlib`) and the level and settings
  `Delta.java` deflates with must be what every installed app carries, or what it makes no longer is the release's APK
  (each delta is checked by the Java applier before it is published, so such a change only stops Android's deltas).
- `pion-ui.yml`'s `pion-app-host-build` runs `pion/app/scripts/check-android-java.py` (`ANDROID_PION_STAGE_ONLY=1
  android-pion.sh` staging of the Pion core's app on variant `beta`, `aapt2` + `javac 17`, no Hermes Java) beside the
  Android arm64 link gate, so `invar` Java or `apk.lock` drift fails on PRs, not `main`'s Android release. Its pruned Maven/AAR cache (`~/.cache/stillfail-android-java-gate`,
  `pion-ui-android-java-v1-<hashFiles('pion/app/android/apk.lock')>`, saved on `main`/`workflow_dispatch` only) avoids
  network fetches on warm hits; on a cache miss or `apk.lock` change it intentionally fetches from Google Maven and
  Maven Central fail-closed.
- Keep `fetch-depth: 0` and a complete checkout on persistent `macos-ci` workspaces. A shallow job leaves
  `.git/shallow` and sends the next full-depth job through an expensive unshallow. On ephemeral hosted runners that need commit history, use a
  shallow actions/checkout@v7 followed by `bash scripts/git-history.sh [--tags] [branch...]` instead of
  `filter: "blob:none"` on actions/checkout (checkout's lazy promisor blob fetch has no retries). Quote `'0'` in
  GitHub Actions expressions because numeric `0` is falsy in `&&` and `||`.
- Windows on ARM64's app (`preview.yml` `windows-arm64`, `pipeline.yml` and `stable.yml` `desktop-win-arm64`) is
  cross-built on `windows-2025` (`STILLFAIL_WIN_ARCH=arm64`, `pion/app/scripts/win.sh`, Visual Studio's x64 clang named
  `aarch64-pc-windows-msvc-clang`); its native shell (`shell`:
  `win32-arm64`) is built natively on `windows-11-arm` by `prebuild.yml`, whose shell tests run there in `windows-natives`.
  Windows on ARM64's station parts (`launcher`, `runner`, `pion-reader`, `station-pion`; the Rust ones in
  `prebuild.yml`) are cross-built on Linux in `natives-build` as x64's are (`aarch64-pc-windows-gnullvm`, zig's
  `aarch64-windows-gnu`), and the queue runs changed station parts on `windows-11-arm` in `station-win-arm64` (installer test in `station-win-arm64-installer`). A
  new target needs initial static-shell and mesh archives in `native-artifacts` by key before CI can meet 5m.
  Give it its own pionc CAS slot
  (`desktop-win-arm64`, `preview-win-arm64`): an x64 object never passes for an ARM64 one.
- GitHub's Windows images fill C: lazily from remote storage: a file's first read runs at 2-3 MB/s across small
  headers on most runners (clang.exe alone 8-14 s to start), 200 MB/s once read, so a Windows build's time is mostly
  its first reads of Visual Studio, the SDK and their libraries, not its CPU. Jobs that build the app on Windows
  (`pion-ui.yml`'s two, and `actions/pion-ui`'s users) read those ahead in the background with `.github/win-warm.py`
  (LLVM's programs, the headers the restored CAS's `cstub_dep_*.deps` name, the libraries' heads), at background I/O
  priority and only after a cache's restore has begun, as reads beside its writes to C: slowed it several times over.
  Read what a build reads, never whole directories: the SDK's headers alone take minutes cold.
