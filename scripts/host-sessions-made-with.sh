#!/bin/bash
# Say as one hash all that decides what the `host_sessions` tests answer on this machine (a Mac or Linux) and that their
# snapshot (`pionc test --write-reach`) does not hold: the system and its C compiler and libraries (on a Mac, Xcode and its
# SDK), Node and the other programs the tests start, the prebuilt native parts, and the files they read that are not Pion.
# A snapshot made with another hash is no baseline: `--affected-from` would skip a test that this machine never ran. The
# compiler (and the Mac's shell) are in the caches' own keys. Both systems read one list of files.
# `station-host-macos` as an argument: the system alone, for that job's tests, which start no `cli` and whose own files
# `pipeline.yml` and `macos-pion-cache.yml` list.
# The parts go to stderr. One that cannot be read fails it (`&&`: bash 3.2 has no errexit in a substitution).
set -euo pipefail
case "${1-}" in
  '' | station-host-macos) ;;
  *) echo "host-sessions-made-with.sh: unknown tests: $1" >&2; exit 1 ;;
esac
files() {
  find \
    station/test/golden-corpus \
    station/test/golden-corpus-gates.test.ts \
    station/side/pion-scale-gate.test.ts \
    station/test/fixtures/agy-kept.json \
    station/test/fixtures/claude-left-by-pion.json \
    station/test/fixtures/mention-vectors.json \
    station/test/fixtures/notice-reader-page.json \
    station/test/fixtures/thumbs \
    station/test/fake/generic-acp.mjs \
    station/test/fake/fx.mjs \
    station/assets/skills \
    station/assets/agents/dsh-bridge.mjs \
    pion/sched/packages/sched_cli/testdata/station_shadow_samples.ndjson \
    pion/sched/packages/sched_plugin/testdata \
    pion/station-host/host_plugins/testdata \
    pion/plugin_sdk/examples/sched_model_router/manifest.json \
    pion/plugin_sdk/examples/sched_vn_affinity/manifest.json \
    pion/plugin_sdk/examples/hook_audit/manifest.json \
    pion/plugin_sdk/examples/connect_echo_demo/manifest.json \
    -type f -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256 | shasum -a 256
}
mac_system() {
  uname -m &&
    sw_vers &&
    xcode=$(xcode-select -p) &&
    plutil -extract ProductBuildVersion raw "$xcode/../version.plist" &&
    xcrun --sdk macosx --show-sdk-build-version &&
    node -v &&
    node scripts/native.ts key runner darwin-arm64
}
mac() {
  mac_system &&
    node scripts/native.ts key cli darwin-arm64
}
linux() {
  uname -m &&
    cat /etc/os-release &&
    ldd --version &&
    cc --version &&
    git --version &&
    python3 --version &&
    sqlite3 --version &&
    node -v &&
    node scripts/native.ts key shell-station linux-x64 &&
    node scripts/native.ts key runner linux-x64 &&
    node scripts/native.ts key cli linux-x64
}
case $(uname -s) in
  Darwin) system=mac ;;
  Linux) system=linux ;;
  *) echo "host-sessions-made-with.sh: neither a Mac nor Linux" >&2; exit 1 ;;
esac
if [ "${1-}" = station-host-macos ]; then
  [ "$system" = mac ] || { echo "host-sessions-made-with.sh: station-host-macos is a Mac's" >&2; exit 1; }
  parts=$(mac_system)
else
  listed=$(files)
  parts=$(printf 'files %s\n' "$listed" && "$system")
fi
printf '%s tests are made with:\n%s\n' "${1:-host_sessions}" "$parts" >&2
printf '%s\n' "$parts" | shasum -a 256 | cut -c1-64
