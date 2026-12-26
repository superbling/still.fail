#!/usr/bin/env bash
# Which parts a change deploys and which checks it runs (pipeline.yml's plan): the paths it changed on stdin, one a
# line; `range` (all: every file, as when there is no deployed/beta) and GITHUB_REF, GITHUB_EVENT_NAME from the
# environment. Prints key=value lines (GITHUB_OUTPUT's). scripts/plan-covers.ts checks, path by path, that every file a
# deployed part is built from deploys it (sourced with PLAN_SOURCE=1: `decide` for `changed`, one path).
set -eu

# Bash compiles each ERE per match. For a few paths that costs less than
# starting grep for each question. For a large change grep compiles it once.
has() {
  if [ "$many" = true ]; then printf '%s\n' "$changed" | grep -qE "$1"; return; fi
  local path
  for path in "${paths[@]}"; do
    if [[ $path =~ $1 ]]; then return 0; fi
  done
  return 1
}
has_but() {
  if [ "$many" = true ]; then printf '%s\n' "$changed" | grep -E "$1" | grep -qvE "$2"; return; fi
  local path
  for path in "${paths[@]}"; do
    if [[ $path =~ $1 ]] && ! [[ $path =~ $2 ]]; then return 0; fi
  done
  return 1
}

# Every nonempty path is allowed and none is excluded.
only_safe() {
  if [ "$many" = true ]; then
    ! printf '%s\n' "$changed" | grep . | grep -vE "$1" | grep -q . && ! has "$2"
    return
  fi
  local path
  for path in "${paths[@]}"; do
    if [[ -n $path ]] && ! [[ $path =~ $1 ]]; then return 1; fi
    if [[ $path =~ $2 ]]; then return 1; fi
  done
  return 0
}

# Read all four patterns in one pass. Treat the values as data, not shell code.
_plan_check_sh="${BASH_SOURCE[0]%/*}/check.sh"
if [[ ${BASH_SOURCE[0]} != */* ]]; then _plan_check_sh=./check.sh; fi
read_patterns() {
  local name pattern lines
  unset _plan_station_paths _plan_station_paths_but _plan_g3_paths _plan_g3_paths_but
  lines=$(sed -nE "s/^ *((station|g3)_paths(_but)?)='(.*)'$/\\1=\\4/p" "$_plan_check_sh")
  while IFS='=' read -r name pattern; do
    if [ -n "$name" ]; then printf -v "_plan_$name" '%s' "$pattern"; fi
  done <<< "$lines"
  for name in _plan_station_paths _plan_station_paths_but _plan_g3_paths _plan_g3_paths_but; do
    [ -n "${!name:-}" ] || { echo "scripts/plan.sh: no ${name#_plan_} in scripts/check.sh" >&2; return 1; }
  done
}
read_patterns

# Limit the shortcut to known trees. A workflow outside standalone_wf widens the
# check to all files. Use the original paths, before decide drops rules files.
base_empty() {
  local path selection
  while IFS= read -r path; do
    case "$path" in
      .github/*) [[ $path =~ $standalone_wf ]] || return 1 ;;
      client/i18n/catalog/*|pion/launcher/*|pion/client-core/*|web/public/*)
        [[ ${range:-} =~ ^[0-9a-f]{40}\.\.[0-9a-f]{40}$ ]] || return 1 ;;
      scripts/*|test/*|web/src/*|web/ui/*|pion/app/*|pion/ui/*|pion/fullstack/*|pion/tui/*|pion/rules/*) ;;
      *) return 1 ;;
    esac
  done <<< "$1"
  selection=$(bash "$_plan_check_sh" plan-base <<< "$1" 2>&1) && [ "$selection" = empty ]
}

# Use the unfiltered paths, including rules files. Only extend inline checks to known trees.
linux_plan() {
  local path selection inline=true bounded=true
  while IFS= read -r path; do
    case "$path" in
      .github/*) [[ $path =~ $standalone_wf ]] || return 0; inline=false ;;
      # The stable changelog counts commits back to the start of the repository.
      docs/releases/*|scripts/changelog.ts) inline=false; bounded=false ;;
      station/test/*|station/native/*|pion/station/*|pion/station-main/*|pion/station-host/*|pion/client-core/*|pion/launcher/*|scripts/front-generation.json) ;;
      client/*|cloud/*|pion/*|scripts/*|shared/*|station/*|test/*|web/*|package.json|pnpm-lock.yaml|tsconfig.json) inline=false ;;
      *) inline=false; bounded=false ;;
    esac
  done <<< "$1"
  selection=$(STILLFAIL_CHECK_BASE_RUNS=$check_base bash "$_plan_check_sh" plan-linux <<< "$1" 2>&1) || return 0
  case "$selection" in
    inline|linux) check_linux_cache=false ;;
    cache) ;;
    *) return 0 ;;
  esac
  if [ "$selection" = inline ] && [ "$inline" = true ]; then check_linux=false; fi
  check_linux_bounded=$bounded
}

# What pipeline.yml, changed, turns on for a branch: each flag with the jobs that read it there (station_tests with
# station_tests_pr's). test/station-ci-plan.test.ts holds this list to pipeline.yml. check_base, check_base_g3 and
# check_linux are not here: their jobs check the file itself. Nor is tui, which only main's jobs read.
pipeline_flags=(
  station_tests=check-station,check-station-pr
  release_smoke=app-web,static,mac-build,desktop-updater-mac,desktop-build,desktop
  launcher_windows=launcher-windows
  pion_scale=pion-scale-gate
  check_mac=check-mac
  helper_tests=helper-tests
  win_installer_test=station-win-arm64-installer
  station_host_macos_unit=station-host-macos
  station_host_macos_sessions=station-host-macos-sessions
  station_host_macos_build=station-host-macos-build
  station_host_sessions=station-host-sessions
)

# Says the flags whose jobs, and all those need, pipeline.yml runs alike at the change's two commits, one a line: all in
# one Ruby, as each reads the whole file twice. None when the commits cannot be compared, and on main, which skips
# nothing for this.
pipeline_same() {
  if ! has '^\.github/workflows/pipeline\.yml$' || [ "${GITHUB_REF:-}" = refs/heads/main ]; then return 0; fi
  # (one path at a time, scripts/plan-covers.ts, there are no two commits)
  if [ -n "${PLAN_SOURCE:-}" ] || ! [[ ${range:-} =~ ^([0-9a-f]{40})\.\.([0-9a-f]{40})$ ]]; then return 0; fi
  local dir=${_plan_check_sh%/*} same
  # (the base's file is fetched here when the checkout left it out)
  same=$(bash "$dir/with-timeout.sh" 20 ruby --disable-gems "$dir/pipeline-closure.rb" "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${pipeline_flags[@]}") || return 0
  printf '%s\n' "$same"
}

# Whether the change to pipeline.yml, if there is one, reaches the flag's jobs (`same_flags`: decide's, pipeline_same's).
pipeline_runs() {
  has '^\.github/workflows/pipeline\.yml$' && [[ $'\n'$same_flags$'\n' != *$'\n'"$1"$'\n'* ]]
}

# Whether the change to .github/ reaches check-station or check-station-pr: an action they or the jobs they need use
# (test/station-ci-plan.test.ts holds this list to the jobs), or what pipeline.yml says of those jobs, its two commits
# compared (pipeline_runs). Their checkout leaves out every other file there but pion-station-main.yml,
# which a test reads and its own workflow checks.
station_ci() {
  if has '^\.github/actions/(natives|node|pion-cas|setup|setup-native-linux)/'; then return 0; fi
  pipeline_runs station_tests
}

# Whether a branch exercises the GitHub-hosted web and Mac release paths, without secrets or publishing: in the queue and
# in a run by hand alike, when their CI changes. A release branch always does, and a run by hand when asked
# (its release_smoke input, RELEASE_SMOKE here).
release_ci() {
  if [ "${GITHUB_REF:-}" = refs/heads/main ] || [ "${GITHUB_EVENT_NAME:-}" = pull_request ]; then return 1; fi
  if [ "${RELEASE_SMOKE:-}" = true ] || [[ ${GITHUB_REF:-} == refs/heads/release/* ]] || [ "${range:-}" = all ]; then return 0; fi
  if has '^(\.github/deploy\.sh$|\.github/actions/(setup|setup-mac|natives|pion-ui)/|scripts/release\.sh$)'; then return 0; fi
  pipeline_runs release_smoke
}

decide() {
  # The agents' rules (AGENTS.md, CLAUDE.md) are built into nothing, and kept true by small changes of their own: one
  # deploys and releases nothing (the TypeScript core's AGENTS.md alone once put out the web, the admin and three apps'
  # betas, by its directory). scripts/plan-covers.ts holds it.
  # (the right side reads the caller's `changed`: it is expanded before the local one is made)
  local raw_changed="$changed" changed="$changed"
  if [[ $changed != *$'\n'* ]]; then
    if [[ $changed =~ (^|/)(AGENTS|CLAUDE)\.md$ ]]; then changed=""; fi
  else
    changed="$(printf '%s\n' "$changed" | grep -vE '(^|/)(AGENTS|CLAUDE)\.md$' || true)"
  fi
  local many=false path
  local -a paths=()
  if [[ $changed != *$'\n'* ]]; then
    paths=("$changed")
  else
    while IFS= read -r path; do
      paths+=("$path")
      if (( ${#paths[@]} > 16 )); then many=true; break; fi
    done <<< "$changed"
  fi
  local same_flags
  same_flags=$(pipeline_same)
  # Part by part.
  static=()
  local pion_nonshipped_app='^pion/app/packages/(app_state|sf_smoke|sfapp_pages_test|sfapp_realsize|sfapptest|sfbench|sffilm|sffixture|sfkept|sfplugin_fixture|sfrealsize|sfreplay|sfreplay_flows|sfscreens|sfstorybook|stillfail_host_rerecord)/'
  local pion_nonshipped_core='^pion/client-core/packages/(alloc_gate|core_gate|live_shell_smoke|sqlite_shell)/'
  local pion_beta_excl='(_test\.(pion|c)$|/test_[^/]+\.py$|/ci_plan_[^/]+\.py$|/README\.md$|'"${pion_nonshipped_app}|${pion_nonshipped_core}"')'
  # A reviewed stable release gets a fresh, pinned web artifact even when only its notes changed.
  if has '^docs/releases/'; then static+=(web-beta); fi
  # (the app's page, each of the web app's pages: the pure-Pion app built into it, pion/app/scripts/web-app.sh; the
  # Worker that serves them, cloud/src/web.ts: pion/app and pion/ui (their packages, their invar pin, the bundle's own
  # JS in pion/app/web, the files it carries), the Wasm VM its mini-programs run on (pion-packages' wasm_vm, pinned
  # in pion/app's pion.toml and pion.lock, every app's too) and the pionc it is built with (pion/app/TOOLCHAIN) are
  # what it is made of)
  if [ ${#static[@]} = 0 ] && { has_but '^(web/|client/)' '^(web/(admin/|src/(admin|annotate)/)|client/shell/)' || has '^(libs/mesh-transport/|vendor/(iroh-mainline-address-lookup|iroh-mdns-address-lookup|n0-mainline|netwatch|noq-udp|swarm-discovery)/|scripts/native\.ts$|shared/(brotli-cache|whitespace)\.ts$|package\.json$|pnpm-lock\.yaml$|cloud/(deploy\.py|build-static\.ts|pack-web\.ts|wrangler\.web-beta\.jsonc|src/(web|web-assets|compat|guests|hsts)\.ts)$|pion/app/TOOLCHAIN(_SEED)?$)' || has_but '^(pion/(app|ui)/(packages/|scripts/|web/|pion\.(toml|lock)$)|pion/(client-core|base|rules|plugin_sdk|plugin_registry)/(packages/|pion\.(toml|lock)$))' "$pion_beta_excl"; }; then static+=(web-beta); fi
  # (the operator's console, vite's cloud-admin build: web/admin, the web's pages and styles it shares, web/ui, the
  # client's words (every catalog: web/admin-build.ts) and helpers, web/public but the app's build in public/mbui; and its Worker,
  # cloud/src/admin-web.ts with what it imports. Not the app's host (src/app, src/core: only types of the core reach
  # it), the web's own pages, the native shell or the browser's iroh)
  if has_but '^(web/|client/)' '^(web/(src/(core|app|pages|annotate|viz)/|src/main\.tsx$|(app|index)\.html$|public/mbui/)|client/(shell|iroh-wasm|math|fixtures)/|client/Cargo\.(toml|lock)$)' || has '^(shared/whitespace\.ts$|package\.json$|pnpm-lock\.yaml$|cloud/(deploy\.py|build-static\.ts|wrangler\.admin\.jsonc|src/(web|web-assets|compat|guests|hsts|admin-web)\.ts)$)'; then static+=(admin); fi
  # (the preview host, cloud/src/preview.ts's files written by cloud/build-static.ts: its words (cloud/src/i18n.ts, the
  # client's common and cloud catalogs, the brand), its socket's script, and web/src/annotate bundled into it by vite
  # with what the lockfiles pin)
  if has '^(cloud/(src/(preview|previewSocket|i18n|here)\.ts|build-static\.ts|wrangler\.preview\.jsonc|package\.json|pnpm-lock\.yaml)$|web/src/annotate/|client/i18n/(brand\.ts|catalog/[^/]+/(common|cloud)\.json)$|package\.json$|pnpm-lock\.yaml$)'; then static+=(preview); fi
  # (the official site, website/, with the legal pages it serves from web/public)
  if has '^website/' || has '^(shared/legal\.ts$|web/public/((en/)?(terms|privacy|trademark|support)\.html|legal\.css|favicon-beta\.svg|favicon-beta-32\.png|apple-touch-icon-beta\.png)$|cloud/wrangler\.site-beta\.jsonc$)'; then static+=(site-beta); fi
  if has '^cloud/(status/|wrangler\.status\.jsonc$)'; then static+=(status); fi
  # (whether the web app goes out: only then do the static jobs need the app's page (app-web) and the browser's iroh)
  web_beta=false
  case " ${static[*]-} " in *" web-beta "*) web_beta=true ;; esac
  api=false
  if has_but '^cloud/(src/|wrangler\.jsonc$|package\.json$|deploy\.py$)' '^cloud/src/(relay|relay-worker|preview|admin-web)\.ts$'; then api=true; fi
  # (and what cloud/src takes from outside cloud/: the lock's rules through shared/lock.ts, how the station keeps
  # a lock's forks, the client's words and limits; none of them deployed it, so a change to the rules alone reached no
  # cloud, 2026-11-05)
  if has '^(pion/rules/js/|shared/(lock|lock-form|log-keep|picture-relay|plain|release-keys|revocations|rig-form|pq-sig|rules-runtime|whitespace)\.ts$|client/(i18n/(catalog/[^/]+/(common|cloud)\.json|brand\.ts)$|limits\.ts$))'; then api=true; fi
  # (the privacy policy goes out with the API: cloud/src/privacy.ts)
  if has '^(web/public/(en/)?privacy\.html|shared/legal\.ts)$'; then api=true; fi
  # deploy.py --dry-run (pipeline.yml's bundle) bundles neither pion/app nor pion/ui: skip it for pure-Pion changes,
  # and defer non-cloud/deploy.sh changes to merge_group on pull_request.
  bundle=false
  if [ "$api" = true ] || has '^(docs/releases/|web/|client/|libs/mesh-transport/|vendor/(iroh-mainline-address-lookup|iroh-mdns-address-lookup|n0-mainline|netwatch|noq-udp|swarm-discovery)/|scripts/native\.ts$|shared/(brotli-cache|whitespace)\.ts$|package\.json$|pnpm-lock\.yaml$|cloud/|website/|\.github/deploy\.sh$)'; then bundle=true; fi
  relay=false
  if has '^(cloud/(src/(relay|relay-worker|limits|auth)\.ts|Dockerfile|relay-entrypoint\.sh|wrangler\.relay\.jsonc)|shared/(release-keys|pq-sig)\.ts)$'; then relay=true; fi
  station=false
  local updater_paths='^pion/(updater/|base/(packages/base_codec/|pion\.toml$))'
  local updater_excl='(_test\.(pion|c)$|/(AGENTS|CLAUDE|README)\.md$|^pion/updater/scripts/test\.sh$)'
  if has_but "$updater_paths" "$updater_excl"; then station=true; fi
  # The station's assets, its native parts (vendor/: the mesh addon's iroh; the shell its Pion programs link, client/shell
  # and the Cargo files of its workspace), its Pion reader/builder
  # (pion/station and pion/base/packages/base_codec), its runner (pion/runner), launcher (pion/launcher) and jobs' stillfail-cli (pion/cli), the station itself (pion/station-host, the pion/station-main packages it links, pion/rules/packages, pion/sched's sched_core and sched_plugin, pion/base's wire), the rules it checks the lock and
  # vaults by (pion/rules/js), what it shares with the core (shared/), the words it says, the installer it carries (cloud/src/install*.ts: scripts/installers.ts), its deltas (scripts/delta.ts, delta-fast.c, release-deltas.ts) and what signs it (scripts/release-sign.ts with the words of release-included.ts and changelog.ts; its Mac programs, .github/sign-station.sh).
  if has '^(station/(native|assets)/|shared/|client/shell/|libs/mesh-transport/|pion/rules/js/|client/whitespace\.ts$|station/(package\.json|pnpm-lock\.yaml)$|vendor/|client/i18n/(catalog/[^/]+/station(\.refused)?\.json|brand\.ts|notice-code\.ts|notice-codes\.json|notice-edit-vectors\.json)$|bin/|client/Cargo\.(toml|lock)$|scripts/(release|station-bundle)\.sh$|scripts/(native|installers|release-sign|release-included|changelog|delta|release-deltas)\.ts$|scripts/delta-fast\.c$|cloud/src/(install|install-windows|i18n)\.ts$|\.github/sign-station\.sh$)'; then station=true; fi
  if has_but '^(pion/station/(TOOLCHAIN$|pion\.(toml|lock)$|scripts/(build|ensure-pionc)\.sh$|packages/)|pion/station-main/|pion/station-host/|pion/cli/|pion/runner/(packages/|pion\.(toml|lock)$|scripts/build\.sh$)|pion/launcher/(launcher/|pion\.(toml|lock)$|scripts/build\.sh$)|pion/rules/packages/|pion/sched/(packages/(sched_core|sched_plugin)/|pion\.toml$)|pion/base/packages/wire/|pion/plugin_registry/(packages/plugin_registry/|pion\.toml$)|pion/plugin_sdk/packages/plugin_proto/|pion/tools/codecgen/(packages/codecgen_rt/|pion\.toml$))' '(_test\.(pion|c)$|-interop\.mjs$|/README\.md$|^pion/sched/packages/sched_plugin/testdata/|^pion/tools/codecgen/packages/codecgen_rt/(.*/)?(AGENTS|CLAUDE)\.md$|^pion/station-host/(.*/)?(tests|integration)/|^pion/station-main/scripts/(ci_plan_pion_station_main|test_ci_plan_pion_station_main)\.py$)'; then station=true; fi
  # The TUI's standalone client, its local Pion dependencies (by path or inherited from a workspace's manifest:
  # scripts/plan-covers.ts walks both), Shell archives, toolchain and release scripts.
  tui=false
  if has_but '^(pion/(tui/|app/(packages/core/|native/electron_sealed\.h$|TOOLCHAIN(_SEED)?$|pion\.toml$)|client-core/|base/|rules/packages/|plugin_registry/(packages/plugin_registry/|pion\.toml$)|plugin_sdk/packages/plugin_proto/|station/(scripts/ensure-pionc\.sh$|packages/sqlite_ffi/))|client/(shell/|Cargo\.(toml|lock)$)|libs/mesh-transport/(src/|Cargo\.toml$)|vendor/(iroh|iroh-mainline-address-lookup|iroh-mdns-address-lookup|n0-mainline|netwatch|noq-udp|swarm-discovery|libadb)/|scripts/(tui-release\.ts|release-sign\.ts|release-put\.sh|native\.ts)$|shared/release-(signed|keys)\.ts$|\.github/(sign-station\.sh$|workflows/pipeline\.yml$|actions/(pion-ui|setup-native-linux)/))' '(/(tests?|docs)/|\.md$|[._-]test\.[^/]+$|^pion/tui/(packages/(demo|tuitest)/|scripts/test-)|'"${pion_nonshipped_core}"')'; then tui=true; fi
  # The beta Android app: pion/app's in the Kotlin one's place (scripts/release.sh --beta android), released for a
  # change to what its beta is made of (pion/app/scripts/beta.sh APP_SRC: its code, its Android host's Java, JZlib
  # among it, the client's shell, words and the core_api.h headers, media's, vendor's), to the tool that packs and
  # repacks its APK (pion/tools/apptools' apk: the repacked APK is what the app's delta applier makes byte for byte), or
  # to how it is released (its deltas too). pion/app and pion/ui (their packages, their invar pin) and how its APK is
  # made (android-pion.sh, pion/app/scripts, and the pionc it is built with: pion/app/TOOLCHAIN, bootstrapped by
  # pion/station/scripts/ensure-pionc.sh) are what it is made of too, and the Pion core it carries (STILLFAIL_CORE=pion:
  # pion/client-core and the workspaces it is built on), here and for the Mac's and Windows' below.
  android_beta=false
  if has '^(pion/app/(android|ios|native|assets)/|pion/tools/apptools/|pion/app/variants\.json$|client/(shell/|i18n/|Cargo\.(toml|lock)$)|libs/mesh-transport/|web/public/avatars/index\.json$|media/|vendor/|scripts/(release\.sh|native\.ts|delta\.ts|delta-fast\.c|release-deltas\.ts)$|shared/delta\.ts$|\.github/release\.sh$|pion/app/TOOLCHAIN(_SEED)?$|pion/station/scripts/ensure-pionc\.sh$)' || has_but '^(pion/(app|ui)/(packages/|scripts/|pion\.(toml|lock)$)|pion/(client-core|base|rules|sched)/(packages/|pion\.(toml|lock)$))' "$pion_beta_excl"; then android_beta=true; fi
  # The beta Mac app: pion/app's in the Electron one's place (scripts/release.sh --beta desktop), released, as the
  # Android one, for a change to what its Mac app is made of (its code, its Mac host, the client's, media's, vendor's)
  # or to how it is built and released, as Windows' below: pion/app and pion/ui, their invar pin and the pionc they are
  # built with (pion/app/TOOLCHAIN, .github/actions/pion-ui) are what both are made of too, and, as Android's, the Pion
  # core both carry (STILLFAIL_CORE=pion: pion/client-core and the workspaces it is built on).
  mac_beta=false
  if has '^(pion/app/(macos|native|assets)/|station/native/helper/|pion/app/variants\.json$|client/(shell/|i18n/|Cargo\.(toml|lock)$)|libs/mesh-transport/|web/public/avatars/index\.json$|media/|vendor/|scripts/(release|mac-feeds)\.sh$|scripts/(native|delta|release-deltas|release-sign|release-included|changelog)\.ts$|shared/(release-(keys|signed)|delta)\.ts$|scripts/delta-fast\.c$|\.github/(release-desktop(-both)?\.sh|mac_signing\.py)$|pion/station/(TOOLCHAIN|scripts/ensure-pionc\.sh)$|pion/app/TOOLCHAIN(_SEED)?$|\.github/actions/pion-ui/)' || has_but '^(pion/(app|ui)/(packages/|scripts/|pion\.(toml|lock)$)|pion/(client-core|base|rules|sched)/(packages/|pion\.(toml|lock)$))' "$pion_beta_excl" || has_but '^(pion/updater/(packages/|scripts/build\.sh$|pion\.(toml|lock)$)|pion/base/packages/base_codec/)' '(_test\.(pion|c)$|/README\.md$)'; then mac_beta=true; fi
  # Prebuild the macOS Pion updater in its own job only when its inputs or station toolchain changed (<1% of commits);
  # otherwise desktop-build restores app-mac-updater-v2-* inline from cache without spending a hosted macos-26 slot.
  mac_updater=false
  if has '^pion/station/(TOOLCHAIN|scripts/ensure-pionc\.sh)$' || has_but '^(pion/updater/(packages/|scripts/build\.sh$|pion\.(toml|lock)$)|pion/base/packages/base_codec/)' '(_test\.(pion|c)$|/README\.md$)'; then mac_updater=true; fi
  # The beta Windows app: pion/app's in the Electron one's place (scripts/release.sh --beta desktop-win), released, as
  # the Mac one, for a change to what its Windows app is made of (its code, its Windows host, its installer, the
  # client's, media's, vendor's, the Pion core it carries) or to how it is built and released.
  win_beta=false
  if has '^(pion/app/(windows|native|assets)/|pion/app/variants\.json$|client/(shell/|i18n/|Cargo\.(toml|lock)$)|libs/mesh-transport/|web/public/avatars/index\.json$|media/|vendor/|scripts/(release|win-feeds)\.sh$|scripts/(native|delta|release-deltas|release-sign|release-included|changelog)\.ts$|shared/(release-(keys|signed)|delta)\.ts$|scripts/delta-fast\.c$|pion/station/(TOOLCHAIN|scripts/ensure-pionc\.sh)$|pion/app/TOOLCHAIN(_SEED)?$|\.github/actions/pion-ui/)' || has_but '^(pion/(app|ui)/(packages/|scripts/|pion\.(toml|lock)$)|pion/(client-core|base|rules|sched)/(packages/|pion\.(toml|lock)$))' "$pion_beta_excl" || has_but '^(pion/updater/(packages/|scripts/build\.sh$|pion\.(toml|lock)$)|pion/base/packages/base_codec/)' '(_test\.(pion|c)$|/README\.md$)'; then win_beta=true; fi
  # The app's Windows shell, prebuilt: fetched and its tests run (windows-natives), for a change to what it is made of.
  windows_natives=false
  if has '^(client/shell/|libs/mesh-transport/|client/Cargo\.(toml|lock)$|vendor/|scripts/native\.ts$)'; then windows_natives=true; fi
  # Standalone workflows and actions that never affect launcher-windows or check-mac.
  local standalone_wf='^\.github/(deploy-enterprise\.sh$|release-desktop(-both)?\.sh$|workflows/(testflight(-distribute)?\.yml$|preview\.yml$|scale-(corpus|daily)\.yml$|cache-prune\.yml$|apptools\.yml$|side\.yml$|main-natives-linux\.yml$|macos-pion-cache\.yml$|monoid(-ci-r2-signer|-station-image)?\.yml$|beta-station\.yml$|contributions(-cloud)?\.yml$|deploy-enterprise\.yml$|move-cloud\.yml$|native-cargo-cache\.yml$|mq-cancel-stale\.yml$|pipeline-after\.yml$|prebuild\.yml$|relay\.yml$|release-link-cli\.yml$|rules\.yml$|security-checks\.yml$|stable(-release-drop|-updater-cache)?\.yml$|station-(docker|sign-parity)\.yml$|status-incidents\.yml$|pion-(ui|station|station-main|updater|runner|launcher|tui|plugin-registry|plugin-sdk|wasm-vm)\.yml$)|actions/(apt|ensure-sqlite-dev|pion-ui)/)'
  # (pipeline.yml asks for itself what it reaches: pipeline_runs)
  local not_ci="$standalone_wf"'|^\.github/workflows/pipeline\.yml$'
  # The screen's tests on Windows (launcher-windows: the screen's service pipe and view), for a change to the screen
  # or to CI's own files.
  launcher_windows=false
  if has '^station/native/screen/' || has_but '^\.github/' "$not_ci" || pipeline_runs launcher_windows; then launcher_windows=true; fi
  # The station's tests (check-station: scripts/check.sh's station-tests, in slices on Linux runners): for a change to
  # what they read, as check.sh says it (its station_paths, read from there: said once), to the check itself, or to
  # what CI runs them with (station_ci).
  station_tests=false
  station_tests_pr=false
  station_paths=$_plan_station_paths
  station_paths_but=$_plan_station_paths_but
  local station_ci_changed=false
  if station_ci; then station_ci_changed=true; fi
  if [ "$station_ci_changed" = true ] || has_but "$station_paths" "$station_paths_but" || has '^scripts/check\.sh$'; then station_tests=true; fi
  # The Pion core's scale gate (pipeline.yml's pion-scale-gate, a branch's alone: on main its corpus is made by
  # scale-corpus.yml): for a change to the Pion core or what it is built on, to the gate's own files and the rig its
  # corpus is made by (test/scale, by the Pion core alone), or to how it runs.
  pion_scale=false
  local pion_scale_excl='(_test\.pion$|_wbtest_test\.pion$|/(README|AGENTS|CLAUDE)\.md$|^pion/client-core/packages/(alloc_gate|live_shell_smoke|sqlite_shell)/)'
  if [ "${GITHUB_REF:-}" != refs/heads/main ] && { has '^(pion/client-core/(pion\.(toml|lock)$|scripts/(maint-sql|pion-scale-corpus-gen)\.mjs$|test/(pion-scale-[a-z.]+|wasm-sql-support|real-size-replay|scale-rpc-support)\.mjs$|test/chat-counts-scale\.ts$|test/scale/)|pion/(base|rules|sched)/pion\.(toml|lock)$|web/src/core/(sql-meter|wasm-sql)\.ts$|scripts/(scale-gate\.ts|plan\.sh)$|pion/app/TOOLCHAIN$|(package\.json|pnpm-lock\.yaml|\.node-version)$|\.github/workflows/scale-corpus\.yml$|\.github/actions/pion-ui/)' || has_but '^(pion/(client-core|base|rules|sched)/packages/|pion/plugin_sdk/packages/plugin_proto/|pion/plugin_registry/packages/plugin_registry/|pion/station/packages/sqlite_ffi/)' "$pion_scale_excl" || pipeline_runs pion_scale; }; then pion_scale=true; fi
  release_smoke=false
  if release_ci; then release_smoke=true; fi
  # The checks only a Mac can run (check-mac: Swift's still.fail Helper, the iOS app's product test, and Apple native
  # host tests; `check` runs them on Linux): only when one of them or CI's own files changed.
  check_mac=false
  if has '^(station/native/helper/|vendor/(PermissionFlow|serve-sim)/|pion/app/scripts/(ios-product-test\.(sh|m)|ios-notify-(test\.m|corpus\.mjs|gate\.sh)|ios-bundle\.sh)$|pion/app/native/(apple_product|push_lang)\.h$|pion/app/ios/|client/i18n/(push-notice-vectors\.json|brand\.ts)$|web/src/push-notice\.ts$|shared/plain\.ts$|pion/app/packages/stillfail_host/native/stillfail_(reports_apple|move_applications_mac|browser_mac)(_test)?\.m$|pion/app/packages/stillfail_host/native/stillfail_host_pushed_apple(_test)?\.m$|pion/client-core/packages/core_abi/native/(core_pion|core_watch_test)\.c$)' || has_but '^\.github/' "$not_ci" || pipeline_runs check_mac; then check_mac=true; fi
  # The Helper's own Swift tests (helper-tests), where it, what it is built of, what runs them or their job changed.
  helper_tests=false
  if has '^(station/native/helper/|vendor/(PermissionFlow|serve-sim)/|scripts/helper-tests\.ts$)' || pipeline_runs helper_tests; then helper_tests=true; fi
  # Queue only the Rust test shards whose sources, vendored crates, or build setup changed
  # (all 6 crates when range=all or setup-native-linux/setup-linux/setup-mac changed).
  local rust_all=false
  if [ "${range:-}" = all ] || has '^\.github/actions/setup-(native-linux|linux|mac)/'; then rust_all=true; fi
  local rust_crates=()
  if [ "$rust_all" = true ] || has '^(station/native/mesh/|vendor/|client/shell/src/(mesh|screen_dgram)\.rs$|libs/mesh-transport/)'; then rust_crates+=('{"crate":"mesh","dir":"station/native/mesh"}'); fi
  if [ "$rust_all" = true ] || has '^station/native/rescue/'; then rust_crates+=('{"crate":"rescue","dir":"station/native/rescue"}'); fi
  if [ "$rust_all" = true ] || has '^station/native/screen/'; then rust_crates+=('{"crate":"screen","dir":"station/native/screen"}'); fi
  if [ "$rust_all" = true ] || has '^station/native/screen-linux/'; then rust_crates+=('{"crate":"screen-linux","dir":"station/native/screen-linux"}'); fi
  if [ "$rust_all" = true ] || has '^libs/mesh-transport/'; then rust_crates+=('{"crate":"mesh-transport","dir":"libs/mesh-transport"}'); fi
  if [ "$rust_all" = true ] || has '^(client/(shell|iroh-wasm)/|libs/mesh-transport/|client/Cargo\.(toml|lock)$|vendor/)'; then rust_crates+=('{"crate":"client","dir":"client"}'); fi
  if [ ${#rust_crates[@]} -gt 0 ]; then
    check_rust=true
    local _saved_ifs="$IFS"
    IFS=,
    check_rust_matrix="{\"include\":[${rust_crates[*]}]}"
    IFS="$_saved_ifs"
  else
    check_rust=false
    check_rust_matrix='{"include":[]}'
  fi
  # Run the Windows on ARM64 PowerShell installer tests when any file in its transitive closure changes (without triggering a station release on main).
  win_installer_test=false
  if has '^(cloud/(package\.json|test/install-windows\.test\.ts|src/(install-windows|i18n|here)\.ts)|client/i18n/(brand\.ts|catalog/[^/]+/(common|cloud)\.json)|bin/stillfail\.ps1|\.node-version|scripts/plan\.sh)$' || has_but '^\.github/' "$not_ci" || pipeline_runs win_installer_test; then win_installer_test=true; fi
  # Run the station's Windows tests (ui-windows, station-win-arm64) when only those tests, or the support modules they import, change,
  # which plan no station (and release none on main).
  station_windows_test=false
  if has '^scripts/windows-checks\.ts$|^cloud/test/install-windows-waiting\.test\.ts$|^test/stillfail-admin-wrapper\.test\.ts$|^station/test/(runner-windows|job-cli|ui-live)\.test\.ts$|^station/test/support/|^pion/station-host/(tests/(windows_[a-z_]+\.mjs|e2e/member-door\.ts)|host_connects/native/drive_write_win_test\.c|host_upkeep/native/command_win_test\.c|host_upkeep/native/memory_watch_win_test\.c|host_upkeep/native/share_files_win_test\.c|host_upkeep/native/runner_proc_win_test\.c|host_runtime/native/tree_win_test\.c|host_main/native/identity_win_test\.c|host_native/native/net_wake_win_test\.c|host_sessions/native/runner_socket_win_test\.c)$'; then station_windows_test=true; fi
  # Run station-win-arm64-tests only when its transitive inputs (runner, pion-reader, cli, and its tests; jobs.pion,
  # whose words job-cli.test.ts holds the job command to)
  # change, decoupling it from pion/station-host/, pion/station-main/, cloud/src/install*.ts, and release scripts.
  station_win_arm64_tests=false
  if [ "${range:-}" = all ] || has '^(station/(package\.json$|pnpm-lock\.yaml$|test/support/|test/(setup-env\.mjs|(kill-groups|left-running|pion-pinned)\.ts|runner-windows\.test\.ts|job-cli\.test\.ts)$)|shared/|client/shell/|libs/mesh-transport/|pion/rules/js/|client/whitespace\.ts$|vendor/|client/i18n/(catalog/[^/]+/station(\.refused)?\.json|brand\.ts|notice-code\.ts|notice-codes\.json|notice-edit-vectors\.json)$|client/Cargo\.(toml|lock)$|scripts/native\.ts$|pion/station-main/packages/station_jobs/src/jobs\.pion$)' || has_but '^(pion/station/(TOOLCHAIN$|pion\.(toml|lock)$|scripts/(build|ensure-pionc)\.sh$|packages/)|pion/cli/|pion/runner/(packages/|pion\.(toml|lock)$|scripts/build\.sh$)|pion/launcher/(launcher/|pion\.(toml|lock)$|scripts/build\.sh$)|pion/rules/packages/(usage_summary|person_match)/|pion/base/(packages/base_codec/|pion\.toml$))' '(_test\.(pion|c)$|-interop\.mjs$|/(AGENTS|CLAUDE|README)\.md$)'; then station_win_arm64_tests=true; fi
  # Branch PR non-blocking signal: run side rigs + locks-moved suites when the shared client auth/delta paths, station lock paths, or e2e harnesses
  # (e2e/, the Pion core's stdio driver they run) change.
  # Skip standalone check-base / check-linux runners when every changed path is proven a no-op for their heavy steps
  # (inline lightweight guards run in plan instead, backed by STILLFAIL_NO_PREP=1 in scripts/check.sh).
  check_base=true
  check_linux=true
  if [ "${GITHUB_REF:-}" != refs/heads/main ] && [ "${GITHUB_EVENT_NAME:-}" != workflow_dispatch ] && [ "${range:-}" != all ]; then
    if [ -z "${changed//[[:space:]]/}" ]; then
      check_base=false
      check_linux=false
    else
      local pure_safe='^(pion/app/packages/.*\.pion$|pion/ui/packages/.*\.pion$|pion/client-core/packages/.*\.pion$|pion/base/packages/.*\.pion$|pion/(app|ui|client-core|base)/packages/[^/]+/pion\.toml$|pion/(app|ui|fullstack|client-core)/pion\.(toml|lock)$|pion/base/pion\.lock$|pion/app/tests/replay/.*\.trace$|pion/(app|ui|client-core)/packages/.*/native/.*\.(c|h|m)$|pion/app/scripts/.*\.(sh|py|mjs)$|pion/client-core/scripts/.*\.(mjs|sh|json)$|pion/station-main/scripts/(ci_plan_pion_station_main|test_ci_plan_pion_station_main)\.py$|pion/station/scripts/(ci_plan_pion_station|test_ci_plan_pion_station)\.py$|pion/station-host/tests/(e2e|steady)/.*\.test\.ts$|scripts/(test-)?mq-cancel-stale\.py$|scripts/(test_)?ci_mq_native_artifact\.py$|scripts/(test_)?undone\.py$|pion/(station|rules|sched|plugin_sdk|plugin_registry)/packages/.*_test\.(pion|c)$|pion/client-core/test/.*\.(mjs|txt|json)$|\.github/workflows/(pion-ui|pion-station|pion-station-main|mq-cancel-stale|preview|beta-station)\.yml$|\.github/actions/(apt|ensure-sqlite-dev|pion-ui)/.*\.yml$|docs/|[^/]+\.md$|pion/[^/]+/.*\.md$)'
      local pure_excl='^pion/base/packages/(base_codec|wire)/'
      local base_safe="${pure_safe}|^pion/(station-main|station-host)/.*_test\.(pion|c)$|^pion/tui/(packages/[^/]+/)?pion\.(toml|lock)$"
      # This shortcut must work without a base job. Only the probe below can delegate parser gates.
      local linux_safe="${pure_safe}|^pion/base/pion\.toml$|^pion/station-main/packages/.*\.pion$|^pion/station-host/host_[^/]+/.*\.pion$|^pion/station-host/host_[^/]+/native/.*\.(c|h|m)$|^pion/(station|rules|sched|plugin_sdk|plugin_registry)/packages/.*\.pion$"
      local linux_excl="${pure_excl}|^pion/station-main/packages/station_cli/src/release_keys|^pion/tui/|^pion/client-core/scripts/gen-pc-scale-fixture\.mjs$|^pion/(.+/)?tests/"
      if [ "$station_tests" = false ] && only_safe "$base_safe" "$pure_excl"; then check_base=false; fi
      if only_safe "$linux_safe" "$linux_excl"; then check_linux=false; fi
    fi
  fi
  # Pipeline PRs and queue runs provide both full SHAs. A missing or symbolic range is not proof.
  check_linux_bounded=false
  check_linux_cache=true
  if [ "$check_linux" = true ] && [ "${GITHUB_REF:-}" != refs/heads/main ] &&
     [[ ${GITHUB_EVENT_NAME:-} = pull_request || ${GITHUB_EVENT_NAME:-} = merge_group ]] &&
     [[ ${range:-} =~ ^[0-9a-f]{40}\.\.[0-9a-f]{40}$ ]]; then
    linux_plan "$raw_changed"
  fi
  # Decide after Linux: an inline Linux check can delegate parser gates to the base job.
  # With no base steps, plan already runs stable selection, undone and changelog.
  if [ "$check_base" = true ] && [ "$check_linux" = true ] &&
     [ "${GITHUB_REF:-}" != refs/heads/main ] && [[ ${GITHUB_EVENT_NAME:-} = pull_request || ${GITHUB_EVENT_NAME:-} = merge_group ]] &&
     [[ ${range:-} = ?*..?* ]] && base_empty "$raw_changed"; then
    check_base=false
  fi
  # Keep G3 native binary planning scoped to changes that actually run check.sh's G3 step. A change to CI's own files
  # outside standalone_wf does: check-base then checks every file (its range=all, read off the unfiltered paths).
  local g3_paths=$_plan_g3_paths g3_paths_but=$_plan_g3_paths_but
  check_base_g3=false
  if [ "$check_base" = true ] && { [ "${GITHUB_REF:-}" = refs/heads/main ] || [ "${range:-}" = all ] || has_but "$g3_paths" "$g3_paths_but" ||
     grep '^\.github/' <<< "$raw_changed" | grep -vE "$standalone_wf" > /dev/null; }; then
    check_base_g3=true
  fi
  side_core=false
  if [ "${GITHUB_REF:-}" != refs/heads/main ] && has '^(pion/station-main/packages/(station_cloud/src/(lock_bodies|log_keep|presence|person_sync|vault_lock)|station_vault/src/device_keys)\.pion$|pion/station-host/host_mesh/src/(lock_events|member_(builds|lock|lock_parts|moved|person)|peer_(lock_cloud_level|lock_sync|moved_pin|person_sync))\.pion$|client/(client-auth|delta-apply)\.ts$|e2e/|shared/moved-from\.ts$|pion/client-core/(packages/core_runtime/native/(core_runtime_stdio|core_secure_e2e)\.c|scripts/build-e2e-stdio\.sh)$|station/test/move-db-fixture\.ts$|scripts/side\.sh$|scripts/e2e-local\.sh$|\.github/actions/pion-ui/)'; then side_core=true; fi
  # Keep mac-build on macOS when macOS-specific station startup or bundle layout inputs change.
  mac_build_macos=false
  if has '^(scripts/station-bundle\.sh$|bin/stillfail$|pion/cli/(packages/|scripts/build\.sh$|pion\.(toml|lock)$)|station/native/helper/|station/test/(station-bundle-builders\.test\.ts|fixtures/node-store\.sql|support/(read/(every-builder|reader)|store/fresh)\.ts)$)' || has_but "$updater_paths" "$updater_excl"; then mac_build_macos=true; fi
  # Linux also tests changes to the host even when the PR skips all Mac jobs.
  # Split macOS station-host into 3 independent shards (unit, sessions, build) and exclude external unit tests/docs.
  local station_host_all=false
  if [ "${range:-}" = all ] || has '^(client/shell/|client/Cargo\.(toml|lock)$|libs/mesh-transport/|vendor/|scripts/(native\.ts|station-host-macos-cleanup\.sh|host-sessions-(guards|made-with)\.sh)$|\.github/actions/pion-cas/|pion/station-host/pion\.(toml|lock)$)' || has_but '^(pion/runner/(packages/|pion\.(toml|lock)$|scripts/build\.sh$)|pion/launcher/(launcher/|pion\.(toml|lock)$|scripts/build\.sh$)|pion/station/(TOOLCHAIN$|pion\.toml$|scripts/ensure-pionc\.sh$|packages/)|pion/station-main/(packages/|pion\.(toml|lock)$)|pion/rules/packages/|pion/sched/(packages/(sched_core|sched_plugin)/|pion\.toml$)|pion/base/(packages/(base_codec|wire)/|pion\.toml$)|pion/plugin_registry/(packages/plugin_registry/|pion\.toml$)|pion/plugin_sdk/packages/plugin_proto/|pion/tools/codecgen/(packages/codecgen_rt/|pion\.toml$))' '(_test\.(pion|c)$|/README\.md$|^pion/sched/packages/sched_plugin/testdata/|^pion/station/packages/smoke/)' || has_but '^pion/station-host/host_[^/]+/' '(^pion/station-host/host_main/|_test\.(pion|c)$|/(tests|integration)/|/README\.md$)'; then station_host_all=true; fi
  station_host_macos_unit=$station_host_all
  station_host_macos_sessions=$station_host_all
  station_host_macos_build=$station_host_all
  if has_but '^pion/station-host/host_main/' '(_test\.(pion|c)$|/README\.md$)'; then
    station_host_macos_unit=true
    station_host_macos_build=true
  fi
  if has '^pion/station-host/host_sessions/.*_test\.(pion|c)$'; then
    station_host_macos_sessions=true
  fi
  if has_but '^pion/station-host/host_[^/]+/.*_test\.(pion|c)$' '(^pion/station-host/host_sessions/|/(tests|integration)/)'; then
    station_host_macos_unit=true
  fi
  if has_but '^pion/station-host/(tests/(hub_rig|runtime|streams)/|host_upkeep/tests/|host_connects/tests/|host_mesh/integration/|scripts/build\.sh$)' '/README\.md$'; then
    station_host_macos_build=true
  fi
  local station_host_sessions_changed=false
  if [ "${range:-}" = all ] || [ "$station_host_all" = true ] || [ "$station_host_macos_sessions" = true ] || has '^(pion/tools/codecgen/|client/i18n/(catalog/[^/]+/station\.json|brand\.ts)$|station/test/(mb-admin-cli\.test\.ts|mb-station-e2e\.test\.ts|sessions-host-ops\.json|mb-harness\.ts)$|scripts/(acquire-shell-station|acquire-pipeline-natives|wait-shell|plan)\.sh$)' || pipeline_runs station_host_sessions; then station_host_sessions_changed=true; fi
  # (after Linux's own: a change to a Mac job of pipeline.yml is no change to Linux's)
  if pipeline_runs station_host_macos_unit; then station_host_macos_unit=true; fi
  if pipeline_runs station_host_macos_sessions; then station_host_macos_sessions=true; fi
  if pipeline_runs station_host_macos_build; then station_host_macos_build=true; fi
  if [ "$station_host_macos_unit" = true ] || [ "$station_host_macos_sessions" = true ] || [ "$station_host_macos_build" = true ]; then
    station_host_macos=true
  else
    station_host_macos=false
  fi
  station_host_sessions=$station_host_sessions_changed
  if [ "${GITHUB_REF:-}" = refs/heads/main ]; then station_host_sessions=true; fi
  if [ "${GITHUB_EVENT_NAME:-}" = pull_request ]; then
    station_host_macos=false
    station_host_macos_unit=false
    station_host_macos_sessions=false
    station_host_macos_build=false
    check_mac=false
    helper_tests=false
    mac_build_macos=false
    windows_natives=false
    launcher_windows=false
    station_windows_test=false
    station_win_arm64_tests=false
    win_installer_test=false
    if [ "$station_tests" = true ]; then
      if has '^(scripts/(check\.sh|station-slice\.sh|scale-gate\.ts)|station/test/(run-files|setup-env)\.mjs)$' || [ "$station_ci_changed" = true ]; then
        station_tests=true
        station_tests_pr=false
      else
        station_tests=false
        if has '^station/test/.*\.test\.ts$'; then
          station_tests_pr=true
        fi
      fi
    fi
    if [ "$station_host_sessions" = true ]; then
      if ! has '^pion/station-host/host_sessions/' && ! pipeline_runs station_host_sessions; then
        station_host_sessions=false
      fi
    fi
    if ! has '^(cloud/|\.github/deploy\.sh$)'; then
      bundle=false
    fi
    if [ "$pion_scale" = true ]; then
      if ! has '^(pion/client-core/(scripts/(maint-sql|pion-scale-corpus-gen)\.mjs$|test/(pion-scale-[a-z.]+|wasm-sql-support|real-size-replay|scale-rpc-support)\.mjs$|test/chat-counts-scale\.ts$|test/scale/)|web/src/core/(sql-meter|wasm-sql)\.ts$|scripts/(scale-gate\.ts|plan\.sh)$|pion/app/TOOLCHAIN$|(package\.json|pnpm-lock\.yaml|\.node-version)$|\.github/workflows/scale-corpus\.yml$|\.github/actions/pion-ui/)' && ! pipeline_runs pion_scale; then
        pion_scale=false
      fi
    fi
  elif [ "${GITHUB_REF:-}" = refs/heads/main ] && [ "${GITHUB_EVENT_NAME:-}" = schedule ]; then
    station_host_macos=false
    station_host_macos_unit=false
    station_host_macos_sessions=false
    station_host_macos_build=false
    station_host_sessions=$station_host_sessions_changed
  fi
}

print() {
  {
    echo "range=$range"
    echo "parts=${static[*]-}"
    if (( ${#static[@]} )); then echo static=true; else echo static=false; fi
    echo "web_beta=${web_beta:-false}"
    echo "api=$api"
    echo "bundle=$bundle"
    echo "relay=$relay"
    echo "station=$station"
    echo "tui=$tui"
    echo "android_beta=$android_beta"
    echo "mac_beta=$mac_beta"
    echo "mac_updater=$mac_updater"
    echo "win_beta=$win_beta"
    echo "windows_natives=$windows_natives"
    echo "launcher_windows=$launcher_windows"
    echo "station_tests=$station_tests"
    echo "station_tests_pr=$station_tests_pr"
    echo "pion_scale=$pion_scale"
    echo "release_smoke=$release_smoke"
    echo "check_mac=$check_mac"
    echo "helper_tests=$helper_tests"
    echo "check_base=$check_base"
    echo "check_base_g3=$check_base_g3"
    echo "check_linux=$check_linux"
    echo "check_linux_bounded=$check_linux_bounded"
    echo "check_linux_cache=$check_linux_cache"
    echo "check_rust=$check_rust"
    echo "check_rust_matrix=$check_rust_matrix"
    echo "win_installer_test=$win_installer_test"
    echo "station_windows_test=$station_windows_test"
    echo "station_win_arm64_tests=$station_win_arm64_tests"
    echo "side_core=$side_core"
    echo "mac_build_macos=$mac_build_macos"
    echo "station_host_macos=$station_host_macos"
    echo "station_host_macos_unit=$station_host_macos_unit"
    echo "station_host_macos_sessions=$station_host_macos_sessions"
    echo "station_host_macos_build=$station_host_macos_build"
    echo "station_host_sessions=$station_host_sessions"
  }
}

if [ -z "${PLAN_SOURCE:-}" ]; then
  changed=$(cat)
  range=${range:-}
  decide
  print
fi
