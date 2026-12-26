#!/usr/bin/env bash
# Run from the repository root. macOS tests belong on a disposable hosted VM.
set -euo pipefail
bin="${1:?path to the launcher}"
manifest=pion/launcher/tests/blackbox/Cargo.toml
if [[ $OSTYPE == linux* ]]; then
  isolated() { bash pion/launcher/scripts/isolated.sh "$@"; }
elif [[ $OSTYPE == darwin* && ${CI_RUNNER_ENVIRONMENT:-} == github-hosted ]]; then
  isolated() { "$@"; }
else
  echo 'Use a private Linux PID namespace or a hosted Mac runner.' >&2
  exit 1
fi
suite() {
  local launcher=$1 renew=$2
  shift 2
  isolated env STILLFAIL_LAUNCHER_TEST_BIN="$launcher" STILLFAIL_LAUNCHER_TEST_RENEW_BIN="$renew" \
    cargo test --manifest-path "$manifest" --locked --test launcher -- --test-threads=4 "$@"
}
suite "$bin" "$bin"
suite "$bin" "$bin" --ignored
cargo test --manifest-path "$manifest" --locked --test station_flags
bash pion/launcher/scripts/test-no-node-self-heal.sh "$bin"
