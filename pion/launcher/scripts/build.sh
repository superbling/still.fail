#!/usr/bin/env bash
# Build the standalone station launcher using the station toolchain.
#   win32-x64, win32-arm64    console launcher and task wrapper in the same directory
#   darwin-arm64  Apple's /usr/lib alone (otool -L)
#   linux-x64     zig 0.16.0 x86_64-linux-gnu.2.28: glibc's libraries alone, no symbol newer than GLIBC_2.28 (readelf)
#   linux-arm64   zig 0.16.0 aarch64-linux-gnu.2.28: the same
set -euo pipefail

LAUNCHER_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$LAUNCHER_DIR/../.." && pwd)"

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) default_target="linux-x64" ;;
  Linux-aarch64|Linux-arm64) default_target="linux-arm64" ;;
  *) default_target="darwin-arm64" ;;
esac
target="${1:-$default_target}"
if [[ "$target" == win32-* ]]; then
  out="${2:-$LAUNCHER_DIR/_build/$target/stillfail-station.exe}"
else
  out="${2:-$LAUNCHER_DIR/_build/stillfail-launcher-$target}"
fi

ENV_OUT="$(sh "$ROOT/pion/station/scripts/ensure-pionc.sh" --print-env)" || exit $?
eval "$ENV_OUT"
if [ "$PION_BUILD_SHA" != "$PION_PINNED_SHA" ]; then
  echo "build.sh: PION_REQUIRE_PINNED=1 refuses a compiler other than the pinned one ($PION_BUILD_SHA != $PION_PINNED_SHA)" >&2
  exit 1
fi

work="$(mktemp -d "${TMPDIR:-/tmp}/stillfail-launcher-build-$target.XXXXXX")"
trap 'rm -rf "$work"' EXIT

# One install at a time into the shared cache (pion/station-host/scripts/build.sh's): flock where there is one, else a
# lock directory.
with_lock() {
  local lock="$1"; shift
  mkdir -p "$(dirname "$lock")"
  if command -v flock >/dev/null 2>&1; then
    ( exec 9>"$lock" && flock 9 && "$@" )
  else
    until mkdir "$lock.d" 2>/dev/null; do sleep 1; done
    local rc=0
    "$@" || rc=$?
    rmdir "$lock.d"
    return "$rc"
  fi
}

# Installs zig into `$zdir` only once its archive matched the pinned digest; any failed step leaves nothing behind.
install_zig() {
  local zver="$1" zsha="$2" zbase="$3" zdir="$4"
  [ -x "$zdir/zig" ] && return 0
  mkdir -p "$zbase" || return 1
  local stage
  stage="$(mktemp -d "$zbase/.stage.XXXXXX")" || return 1
  echo "build.sh: downloading zig $zver..." >&2
  curl -fsSL --retry 5 --retry-all-errors -o "$stage/zig.tar.xz" "${ZIG_URL:-https://ziglang.org/download/$zver/zig-x86_64-linux-$zver.tar.xz}" \
    || { rm -rf "$stage"; echo "build.sh: zig download failed" >&2; return 1; }
  echo "$zsha  $stage/zig.tar.xz" | sha256sum -c --quiet \
    || { rm -rf "$stage"; echo "build.sh: zig archive does not match its pinned SHA-256" >&2; return 1; }
  tar -xf "$stage/zig.tar.xz" -C "$stage" || { rm -rf "$stage"; return 1; }
  rm -rf "$zdir"
  mv "$stage/zig-x86_64-linux-$zver" "$zdir" || { rm -rf "$stage"; return 1; }
  rm -rf "$stage"
}

ensure_zig() {
  local zver="0.16.0" zsha="70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00"
  if [ -n "${ZIG_BIN:-}" ] && [ -x "$ZIG_BIN" ]; then printf '%s\n' "$ZIG_BIN"; return 0; fi
  if command -v zig >/dev/null 2>&1 && [ "$(zig version)" = "$zver" ]; then command -v zig; return 0; fi
  if [ "$(uname -s)-$(uname -m)" != "Linux-x86_64" ]; then
    echo "build.sh: zig $zver is required for $target (install it or set ZIG_BIN)" >&2
    return 1
  fi
  local zbase="${XDG_CACHE_HOME:-$HOME/.cache}/pion-station-zig/$zver"
  local zdir="$zbase/zig-x86_64-linux-$zver"
  with_lock "$zbase.flock" install_zig "$zver" "$zsha" "$zbase" "$zdir" || return 1
  [ -x "$zdir/zig" ] || return 1
  printf '%s\n' "$zdir/zig"
}

case "$target" in
  darwin-arm64)
    # (pionc's objects too, or ld says they were built for the build machine's macOS)
    export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-11.0}"
    identifier="fail.still.station"
    qbe_target="arm64_apple"
    cc=(cc -arch arm64 "-mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET")
    cc_extra=(-ffunction-sections -fdata-sections)
    libs=(-lpthread -lm -Wl,-dead_strip "-Wl,-final_output,$identifier")
    ;;
  linux-x64|linux-arm64)
    if [ "$target" = "linux-x64" ]; then qbe_target="amd64_sysv"; else qbe_target="arm64"; fi
    if [ "${LAUNCHER_HOST_CC:-0}" = "1" ] && [ "$target" = "$default_target" ]; then
      cc=(cc)
      cc_extra=(-ffunction-sections -fdata-sections)
    else
      zig="$(ensure_zig)" || exit 1
      if [ "$target" = "linux-x64" ]; then cc=("$zig" cc -target x86_64-linux-gnu.2.28); else cc=("$zig" cc -target aarch64-linux-gnu.2.28); fi
      cc_extra=(-fno-sanitize=undefined -ffunction-sections -fdata-sections)
    fi
    cc_extra+=(-DSF_SPARSE_MAPS)
    libs=(-lpthread -lm -ldl -lc -Wl,--gc-sections -s)
    ;;
  win32-x64|win32-arm64)
    zig="$(ensure_zig)" || exit 1
    if [ "$target" = "win32-x64" ]; then
      qbe_target="amd64_win"; cc=("$zig" cc -target x86_64-windows-gnu)
    else
      qbe_target="arm64_win"; cc=("$zig" cc -target aarch64-windows-gnu)
    fi
    cc_extra=(-fno-sanitize=undefined -ffunction-sections -fdata-sections)
    libs=(-lws2_32 -lbcrypt -ladvapi32 -lkernel32 -lntdll -luserenv -lshell32 -Wl,--gc-sections -s)
    ;;
  *)
    echo "build.sh: unsupported target '$target' (expected darwin-arm64, linux-x64, linux-arm64, win32-x64, win32-arm64)" >&2
    exit 2
    ;;
esac

# pionc compiles the target's C adapter with this compiler into the static library; the runtime
# is compiled here for the target (the toolchain's libpionrt.a is the build machine's).
cat > "$work/cc.sh" <<EOF
#!/bin/sh
exec $(printf '%q ' "${cc[@]}" "${cc_extra[@]}") "\$@" "${LAUNCHER_OPT:--Os}"
EOF
# The CC wrapper hides Zig from pionc. Use its archiver to index ARM64 COFF before pionc checks the archive.
if [ "$target" = win32-arm64 ]; then export AR="${cc[0]}"; fi
sh "$ROOT/pion/station/scripts/ensure-pionc.sh" --with-cc "$work/cc.sh" \
  "$PIONC" build --release --target "$qbe_target" --emit-staticlib "$work/liblauncher.a" "$LAUNCHER_DIR/launcher"
rt_extra=()
if [[ "$target" == linux-* ]]; then rt_extra+=(-Dmmap=sf_mmap); fi
if [ "$target" = "linux-x64" ] || [ "$target" = win32-x64 ]; then rt_extra+=('-D__builtin_cpu_supports(x)=0'); fi
"${cc[@]}" -std=c11 "${LAUNCHER_OPT:--Os}" "${cc_extra[@]}" ${rt_extra[@]+"${rt_extra[@]}"} -I"$PION_RT_DIR" -DPION_RT_WITH_BUDGET_STUB -c "$PION_RT_DIR/pion_rt.c" -o "$work/pion_rt.o"
mkdir -p "$(dirname "$out")"
"${cc[@]}" "${LAUNCHER_OPT:--Os}" "${cc_extra[@]}" -o "$out" "$work/liblauncher.a" "$work/pion_rt.o" "${libs[@]}"
if [ "$target" = "darwin-arm64" ]; then
  strip "$out"
  # Replacing the signature in place can leave bytes from the name strip used.
  codesign --remove-signature "$out"
  codesign --force --sign - --identifier "$identifier" "$out"
fi

# What the binary links: the system's alone.
fail() { echo "build.sh: $out $1" >&2; rm -f "$out"; exit 1; }
case "$target" in
  darwin-arm64)
    deps="$(otool -L "$out" | tail -n +2 | awk '{print $1}')"
    while IFS= read -r dep; do
      case "$dep" in
        /usr/lib/libSystem.B.dylib|/usr/lib/libobjc.A.dylib) ;;
        *) fail "links $dep, which is not Apple's libSystem" ;;
      esac
    done <<< "$deps"
    ;;
  win32-*)
    hidden="$(dirname "$out")/stillfail-station-w.exe"
    [[ "$hidden" != "$out" ]] || fail "uses the wrapper's name"
    "${cc[@]}" -std=c11 -Os "${cc_extra[@]}" -o "$hidden" "$LAUNCHER_DIR/launcher/csrc/win_hidden.c" -Wl,--subsystem,windows -Wl,--gc-sections -s -lshell32 -lole32 -loleaut32
    want="machine:8664"
    if [[ "$target" == win32-arm64 ]]; then want="machine:aa64"; fi
    for file in "$out" "$hidden"; do
      imports="$(python3 "$ROOT/pion/cli/scripts/pe-imports.py" "$file")" || fail "invalid PE: $file"
      [[ "$(head -1 <<< "$imports")" == "$want" ]] || fail "wrong PE machine: $file"
      while IFS= read -r dll; do
        case "$dll" in
          machine:*|api-ms-win-*.dll|kernel32.dll|ws2_32.dll|advapi32.dll|shell32.dll) ;;
          ole32.dll|oleaut32.dll) [[ "$file" == "$hidden" ]] || fail "unexpected DLL $dll in $file" ;;
          *) fail "unexpected DLL $dll in $file" ;;
        esac
      done <<< "$imports"
      subsystem=3
      if [[ "$file" == "$hidden" ]]; then subsystem=2; fi
      python3 - "$file" "$subsystem" <<'PYTHON' || fail "wrong PE subsystem: $file"
from pathlib import Path
import struct, sys
pe = Path(sys.argv[1]).read_bytes()
header, = struct.unpack_from("<I", pe, 60)
subsystem, = struct.unpack_from("<H", pe, header + 24 + 68)
print(sys.argv[1], "subsystem", subsystem)
if subsystem != int(sys.argv[2]):
    sys.exit(1)
PYTHON
    done
    ;;
  *)
    if [ "${LAUNCHER_HOST_CC:-0}" != "1" ]; then
      needed="$(readelf -d "$out" | sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p')"
      while IFS= read -r lib; do
        case "$lib" in
          libc.so.6|libm.so.6|libpthread.so.0|libdl.so.2|ld-linux-*.so.*) ;;
          *) fail "needs $lib, which is not glibc's" ;;
        esac
      done <<< "$needed"
      newest="$(readelf -V -W "$out" | grep -o 'GLIBC_[0-9][0-9.]*' | sort -uV | tail -1)"
      [ "$(printf '%s\nGLIBC_2.28\n' "$newest" | sort -V | tail -1)" = "GLIBC_2.28" ] || fail "needs $newest (newer than GLIBC_2.28)"
    fi
    ;;
esac
echo "$out"
