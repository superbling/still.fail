#!/usr/bin/env bash
# Build standalone native `stillfail-updater` binary (`pion/updater/packages/updater_cli`).
# Supports: darwin-arm64, linux-x64 (glibc 2.28), linux-arm64 (glibc 2.28), win32-x64 and win32-arm64 (MinGW GNU).
# Zero dependency on libstillfail_shell.a, Node, or SQLite.
#
# Usage:
#   bash pion/updater/scripts/build.sh [target] [out]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
UPDATER_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ROOT="$(cd "$UPDATER_DIR/../.." && pwd)"
STATION_PION_DIR="$ROOT/pion/station"

default_target="darwin-arm64"
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) default_target="linux-x64" ;;
  Linux-aarch64|Linux-arm64) default_target="linux-arm64" ;;
esac

target="${1:-$default_target}"
default_ext=""
case "$target" in win32-*) default_ext=".exe" ;; esac
out="${2:-$UPDATER_DIR/_build/stillfail-updater-$target$default_ext}"

# Reuse pion/station's single pinned pionc toolchain.
ENV_OUT="$(sh "$STATION_PION_DIR/scripts/ensure-pionc.sh" --print-env)" || exit $?
eval "$ENV_OUT"

if [ "${PION_REQUIRE_PINNED:-0}" = "1" ] && [ "$PION_BUILD_SHA" != "$PION_PINNED_SHA" ]; then
  echo "build.sh: PION_REQUIRE_PINNED=1 refuses non-pinned toolchain ($PION_BUILD_SHA != $PION_PINNED_SHA)" >&2
  exit 1
fi

with_lock() {
  local lock_file="$1"
  shift
  mkdir -p "$(dirname "$lock_file")"
  if command -v flock >/dev/null 2>&1; then
    (
      exec 9>"$lock_file" && flock 9 && exec "$@"
    )
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import fcntl, os, sys
fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o666)
fcntl.flock(fd, fcntl.LOCK_EX)
os.set_inheritable(fd, True)
os.execvp(sys.argv[2], sys.argv[2:])
' "$lock_file" "$@"
  else
    "$@"
  fi
}

ensure_zig() {
  local zver="0.16.0"
  if [ -n "${ZIG_BIN:-}" ] && [ -x "$ZIG_BIN" ]; then
    printf '%s\n' "$ZIG_BIN"
    return 0
  fi
  if command -v zig >/dev/null 2>&1; then
    local path_zig
    path_zig="$(command -v zig)"
    if [ "${PION_REQUIRE_PINNED:-0}" != "1" ] || [ "$("$path_zig" version 2>/dev/null || true)" = "$zver" ]; then
      printf '%s\n' "$path_zig"
      return 0
    fi
  fi
  if [ "$(uname -s)-$(uname -m)" != "Linux-x86_64" ]; then
    echo "build.sh: zig $zver required for cross-target $target (install zig $zver or set ZIG_BIN)" >&2
    return 1
  fi
  local zsha="70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00"
  local zbase="${XDG_CACHE_HOME:-$HOME/.cache}/pion-station-zig/$zver"
  local zdir="$zbase/zig-x86_64-linux-$zver"
  local zbin="$zdir/zig"
  if [ ! -x "$zbin" ]; then
    with_lock "$zbase.flock" bash -euo pipefail -c '
      zver="$1"; zsha="$2"; zbase="$3"; zdir="$4"; zbin="$5"
      if [ -x "$zbin" ]; then exit 0; fi
      mkdir -p "$zbase"
      stage="$(mktemp -d "$zbase/.stage.XXXXXX")"
      trap '\''rm -rf "$stage"'\'' EXIT
      tmp="$stage/zig.tar.xz"
      echo "build.sh: downloading zig $zver..." >&2
      curl -fsSL --retry 5 --retry-all-errors --speed-limit 1024 --speed-time 20 \
        -o "$tmp" "https://ziglang.org/download/$zver/zig-x86_64-linux-$zver.tar.xz"
      echo "$zsha  $tmp" | sha256sum -c --quiet
      tar -xf "$tmp" -C "$stage"
      rm -rf "$zdir"
      mv "$stage/zig-x86_64-linux-$zver" "$zdir"
    ' _ "$zver" "$zsha" "$zbase" "$zdir" "$zbin" || return 1
  fi
  if [ ! -x "$zbin" ]; then
    echo "build.sh: zig install failed: $zbin" >&2
    return 1
  fi
  printf '%s\n' "$zbin"
}

work="$(mktemp -d "${TMPDIR:-/tmp}/pion-updater-build-$target.XXXXXX")"
trap 'rm -rf "$work"' EXIT
mkdir -p "$(dirname "$out")"

case "$target" in
  darwin-arm64)
    export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-12.0}"
    identifier="fail.still.updater"
    qbe_target="arm64_apple"
    cc=(cc -arch arm64 "-mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET")
    cc_extra=(-ffunction-sections -fdata-sections)
    libs=(-framework AppKit -framework Foundation -framework Security -lobjc -lm -Wl,-dead_strip "-Wl,-final_output,$identifier")
    ;;
  linux-x64)
    qbe_target="amd64_sysv"
    if [ "${UPDATER_HOST_CC:-0}" = "1" ] && [ "$(uname -s)-$(uname -m)" = "Linux-x86_64" ]; then
      cc=(cc)
      cc_extra=(-ffunction-sections -fdata-sections)
    else
      zig_exe="$(ensure_zig)"
      cc=("$zig_exe" cc -target x86_64-linux-gnu.2.28)
      cc_extra=(-fno-sanitize=undefined -ffunction-sections -fdata-sections)
    fi
    libs=(-lpthread -lm -ldl -lc -Wl,--gc-sections -s)
    ;;
  linux-arm64)
    zig_exe="$(ensure_zig)"
    qbe_target="arm64"
    cc=("$zig_exe" cc -target aarch64-linux-gnu.2.28)
    cc_extra=(-fno-sanitize=undefined -ffunction-sections -fdata-sections)
    libs=(-lpthread -lm -ldl -lc -Wl,--gc-sections -s)
    ;;
  win32-x64)
    zig_exe="$(ensure_zig)"
    qbe_target="amd64_win"
    cc=("$zig_exe" cc -target x86_64-windows-gnu)
    cc_extra=(-fno-sanitize=undefined -ffunction-sections -fdata-sections)
    libs=(-lwinhttp -lbcrypt -luserenv -lshell32 -lws2_32 -ladvapi32 -lkernel32 -lntdll -Wl,--gc-sections -s)
    ;;
  win32-arm64)
    zig_exe="$(ensure_zig)"
    qbe_target="arm64_win"
    cc=("$zig_exe" cc -target aarch64-windows-gnu)
    cc_extra=(-fno-sanitize=undefined -ffunction-sections -fdata-sections)
    libs=(-lwinhttp -lbcrypt -luserenv -lshell32 -lws2_32 -ladvapi32 -lkernel32 -lntdll -Wl,--gc-sections -s)
    ;;
  *)
    echo "build.sh: unsupported target '$target' (expected darwin-arm64, linux-x64, linux-arm64, win32-x64, win32-arm64)" >&2
    exit 2
    ;;
esac

cat > "$work/target-cc.sh" <<EOF
#!/bin/sh
exec $(printf '%q ' "${cc[@]}" "${cc_extra[@]}") "\$@"
EOF

# The CC wrapper hides Zig from pionc. Use its archiver to index ARM64 COFF before pionc checks the archive.
if [ "$target" = win32-arm64 ]; then export AR="${cc[0]}"; fi
sh "$ROOT/pion/station/scripts/ensure-pionc.sh" --with-cc "$work/target-cc.sh" \
  "$PIONC" build --release --target "$qbe_target" \
  --emit-staticlib "$work/libupdater_cli.a" \
  "$UPDATER_DIR/packages/updater_cli"

rt_extra=()
if [ "$target" = "linux-x64" ] || [ "$target" = "win32-x64" ]; then
  rt_extra+=('-D__builtin_cpu_supports(x)=0')
fi

"${cc[@]}" -std=c11 -O2 "${cc_extra[@]}" ${rt_extra[@]+"${rt_extra[@]}"} -I"$PION_RT_DIR" \
  -DPION_RT_WITH_MATH -DPION_RT_WITH_BUDGET_STUB -c "$PION_RT_DIR/pion_rt.c" -o "$work/pion_rt.o"

# The archive also carries `updater_sys`'s natives (its pion.toml's `c_sources`), compiled by the same `target-cc.sh`.
objs=("$work/libupdater_cli.a" "$work/pion_rt.o")

case "$target" in win32-*) is_win=1 ;; *) is_win=0 ;; esac
if [ "$is_win" = 1 ]; then
  # Embed an asInvoker UAC manifest so Windows Installer Detection does not
  # reject CreateProcessW on stillfail-updater.exe with ERROR_ELEVATION_REQUIRED (740).
  cat > "$work/asinvoker.manifest" <<'MANIFEST'
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
</assembly>
MANIFEST
  # The same bytes as `zig rc`'s for `1 24 "asinvoker.manifest"`. Zig compiles its rc from source for the machine's own
  # CPU (a minute on one thread), so a cache from another machine does not have it.
  le32() {
    local n b
    for n in "$@"; do
      for b in 0 8 16 24; do printf "\\x$(printf %02x $((n >> b & 255)))"; done
    done
  }
  size=$(($(wc -c < "$work/asinvoker.manifest")))
  {
    # the empty entry a .res begins with, then type 24 (RT_MANIFEST), name 1, language 0x409, as RESOURCEHEADER has them
    le32 0 32 0xffff 0xffff 0 0 0 0
    le32 "$size" 32 0x18ffff 0x1ffff 0 0x4090030 0 0
    cat "$work/asinvoker.manifest"
    head -c $((-size & 3)) /dev/zero
  } > "$work/updater.res"
  objs+=("$work/updater.res")
fi

"${cc[@]}" -O2 "${cc_extra[@]}" -o "$out" "${objs[@]}" "${libs[@]}"
if [ "$target" = "darwin-arm64" ]; then
  strip -S -x "$out"
  # Replacing the signature in place can leave bytes from the name strip used.
  codesign --remove-signature "$out"
  codesign --force --sign - --identifier "$identifier" "$out"
fi
if [ "$is_win" = 1 ]; then
  grep -qa 'requestedExecutionLevel level="asInvoker"' "$out" || {
    echo "build.sh: missing asInvoker UAC manifest in $out" >&2
    exit 1
  }
fi
echo "$out"
