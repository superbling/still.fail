#!/usr/bin/env bash
# Build a portable union Git object-pack seed (.git-pack-seed/*.{pack,idx}) on main push/schedule.
# Stores only immutable pack+idx pairs (zero config, refs, HEAD, index, promisor, or credentials).
set -euo pipefail

left=$(( ${JOB_END:-$(( JOB_START_EPOCH + 150 ))} - $(date +%s) ))
if [ "$left" -lt 15 ]; then
  echo "Skipping ui-pack-seed build (${left}s left, 15 s reserve required)"
  echo "ok=false" >> "$GITHUB_OUTPUT"
  exit 0
fi

work="$RUNNER_TEMP/ui-pack-seed-work"
out=".git-pack-seed"
cleanup() {
  if [ -e "$work" ]; then
    chmod -R u+w "$work" 2>/dev/null || true
    rm -rf "$work"
  fi
}
trap cleanup EXIT
cleanup
if [ -e "$out" ]; then
  chmod -R u+w "$out" 2>/dev/null || true
  rm -rf "$out"
fi
mkdir -p "$work" "$out"

base_sparse="$(python3 -c '
import sys
sys.path.insert(0, "pion/app/scripts")
from ci_plan_pion_ui import checkouts
with open(".github/workflows/pion-ui.yml", encoding="utf-8") as fh:
    entries = checkouts(fh.read()).get("pion-ui-check") or []
if not entries:
    sys.exit("ui-pack-seed: missing pion-ui-check sparse-checkout")
print("\n".join(entries))
')" || { echo "ui-pack-seed: failed to read pion-ui-check sparse-checkout"; rm -rf "$out"; echo "ok=false" >> "$GITHUB_OUTPUT"; exit 0; }

git -C "$work" init -q
git -C "$work" config gc.auto 0
git -C "$work" remote add origin "${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}.git"

auth_b64="$(printf 'x-access-token:%s' "$INPUT_TOKEN" | base64 | tr -d '\n\r')"
GIT_CONFIG_COUNT=1 \
GIT_CONFIG_KEY_0="http.${GITHUB_SERVER_URL}/.extraheader" \
GIT_CONFIG_VALUE_0="Authorization: Basic $auth_b64" \
  git -C "$work" -c protocol.version=2 fetch --no-tags --prune --no-recurse-submodules --filter=blob:none --depth=1 origin "$GITHUB_SHA"
git -C "$work" config core.sparseCheckout true
git -C "$work" config core.sparseCheckoutCone false
# Every directory rule uses /** (not trailing /): non-cone /* + !/*/* masks trailing-slash rules.
{
  printf '%s\n' "$base_sparse"
  cat <<'SPARSE'
/client/i18n/**
/client/math/**
/cloud/package.json
/cloud/pnpm-lock.yaml
/cloud/tsconfig.json
/cloud/src/**
/pion/app/e2e/flows/**
/pion/app/e2e/tapes/**
/pion/app/e2e/traces/**
/pion/app/e2e/win/setup.sh
/pion/app/ios/**
/pion/client-core/test/**
/pion/fullstack/**
/pion/station-host/pion.lock
/pion/station-host/pion.toml
/pion/station-host/host_mesh/pion.lock
/pion/station-host/host_mesh/pion.toml
/pion/station-host/host_mesh/src/ws_records_plane.pion
/pion/station-host/host_plugins/pion.toml
/pion/station-host/host_plugins/src/asks.pion
/pion/station-host/host_plugins/src/install.pion
/pion/station-host/host_sessions/pion.toml
/pion/station-host/host_sessions/src/git_identities.pion
/pion/station-host/host_sessions/src/member_reads.pion
/pion/station-host/host_sessions/src/move_member.pion
/pion/station-host/host_sessions/src/plugins_door.pion
/pion/station-host/host_sessions/src/runtime_compat.pion
/pion/station-host/host_sessions/src/scheduling_door.pion
/pion/station-host/host_sessions/src/switch_station.pion
/pion/station-host/host_vault/src/member_routes.pion
/pion/station-main/**
/pion/station/packages/**
/shared/fixtures/**
/station/package.json
/station/pnpm-lock.yaml
/station/pnpm-workspace.yaml
/station/tsconfig.json
/station/test/fixtures/vault-vectors.json
/station/test/support/ops/**
/web/*
!/web/*/*
/web/public/avatars/**
/web/src/app/**
/web/src/core/**
/web/vendor/**
/website/**
SPARSE
} > "$work/.git/info/sparse-checkout"
GIT_CONFIG_COUNT=1 \
GIT_CONFIG_KEY_0="http.${GITHUB_SERVER_URL}/.extraheader" \
GIT_CONFIG_VALUE_0="Authorization: Basic $auth_b64" \
  git -C "$work" checkout --force --detach FETCH_HEAD

got_head="$(git -C "$work" rev-parse HEAD)"
[ "$got_head" = "$GITHUB_SHA" ] || { echo "ui-pack-seed: HEAD $got_head != $GITHUB_SHA"; rm -rf "$out"; echo "ok=false" >> "$GITHUB_OUTPUT"; exit 0; }
[ -n "$(git -C "$work" ls-files | head -n 1)" ] || { echo "ui-pack-seed: empty index"; rm -rf "$out"; echo "ok=false" >> "$GITHUB_OUTPUT"; exit 0; }

# Copy only immutable pack+idx pairs (zero config, refs, HEAD, index, promisor, or credentials).
shopt -s nullglob
out_packs=("$work/.git/objects/pack"/*.pack)
shopt -u nullglob
pairs=0
total_bytes=0
for p in "${out_packs[@]}"; do
  idx="${p%.pack}.idx"
  if [ ! -f "$p" ] || [ ! -f "$idx" ]; then
    continue
  fi
  base="$(basename "$p")"
  cp "$p" "$out/$base"
  cp "$idx" "$out/${base%.pack}.idx"
  ps="$(wc -c < "$out/$base")"
  is="$(wc -c < "$out/${base%.pack}.idx")"
  total_bytes=$((total_bytes + ps + is))
  pairs=$((pairs + 1))
done
max_bytes=83886080
if [ "$pairs" -lt 1 ] || [ "$total_bytes" -le 0 ] || [ "$total_bytes" -gt "$max_bytes" ]; then
  echo "ui-pack-seed: invalid pack set (pairs=$pairs bytes=$total_bytes max=$max_bytes)"
  chmod -R u+w "$out" 2>/dev/null || true
  rm -rf "$out"
  echo "ok=false" >> "$GITHUB_OUTPUT"
  exit 0
fi
echo "ui-pack-seed: built $pairs pack+idx pair(s), ${total_bytes} B for ${PACK_SEED_KEY} (${left}s left)"
echo "ok=true" >> "$GITHUB_OUTPUT"
