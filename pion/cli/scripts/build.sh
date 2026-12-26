#!/usr/bin/env bash
# Build the standalone `stillfail-cli` (`pion/cli/packages/stillfail_cli`) for one station platform. It links nothing
# but the system's (no libstillfail_shell.a, Node, SQLite or ghostty-vt), and the build refuses a binary that does:
#   darwin-arm64  Apple's /usr/lib alone (otool -L)
#   linux-x64     zig 0.16.0 x86_64-linux-gnu.2.28: glibc's libraries alone, no symbol newer than GLIBC_2.28 (readelf)
#   linux-arm64   zig 0.16.0 aarch64-linux-gnu.2.28: the same
#   win32-x64     zig 0.16.0 x86_64-windows-gnu: Windows' kernel32, ws2_32 and the UCRT's api-ms-win-* alone
#   win32-arm64   zig 0.16.0 aarch64-windows-gnu: the same
# and one larger than 200 KiB on win32-x64, 192 KiB on darwin-arm64 or 176 KiB elsewhere.
# On darwin-arm64, __TEXT occupies whole 16 KiB pages. With Pion fa0e49da it takes 9 pages and the binary
# measures 191,952 bytes. The runtime builds with -Os to keep the command small for each job.
# Zig's -O2 for Windows made win32-x64 19 KB larger.
#
# Usage: bash pion/cli/scripts/build.sh [target] [out]
# Environment: ZIG_BIN (zig 0.16.0), PIONC (as ensure-pionc.sh takes it), PION_REQUIRE_PINNED=1 (refuse any compiler
# but pion/station/TOOLCHAIN's), CLI_HOST_CC=1 (linux-x64 on a Linux x86-64 machine with its own cc: tests).
set -euo pipefail

CLI_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$CLI_DIR/../.." && pwd)"

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) default_target="linux-x64" ;;
  Linux-aarch64|Linux-arm64) default_target="linux-arm64" ;;
  *) default_target="darwin-arm64" ;;
esac
target="${1:-$default_target}"
ext=""
case "$target" in win32-*) ext=".exe" ;; esac
out="${2:-$CLI_DIR/_build/stillfail-cli-$target$ext}"

ENV_OUT="$(sh "$ROOT/pion/station/scripts/ensure-pionc.sh" --print-env)" || exit $?
eval "$ENV_OUT"
if [ "${PION_REQUIRE_PINNED:-0}" = "1" ] && [ "$PION_BUILD_SHA" != "$PION_PINNED_SHA" ]; then
  echo "build.sh: PION_REQUIRE_PINNED=1 refuses a compiler other than the pinned one ($PION_BUILD_SHA != $PION_PINNED_SHA)" >&2
  exit 1
fi

work="$(mktemp -d "${TMPDIR:-/tmp}/stillfail-cli-build-$target.XXXXXX")"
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
    identifier="fail.still.cli"
    qbe_target="arm64_apple"
    cc=(cc -arch arm64 "-mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET")
    cc_extra=(-ffunction-sections -fdata-sections)
    libs=(-lpthread -lm -Wl,-dead_strip "-Wl,-final_output,$identifier")
    ;;
  linux-x64|linux-arm64)
    if [ "$target" = "linux-x64" ]; then qbe_target="amd64_sysv"; else qbe_target="arm64"; fi
    if [ "${CLI_HOST_CC:-0}" = "1" ] && [ "$target" = "$default_target" ]; then
      cc=(cc)
      cc_extra=(-ffunction-sections -fdata-sections)
    else
      zig="$(ensure_zig)" || exit 1
      if [ "$target" = "linux-x64" ]; then cc=("$zig" cc -target x86_64-linux-gnu.2.28); else cc=("$zig" cc -target aarch64-linux-gnu.2.28); fi
      cc_extra=(-fno-sanitize=undefined -ffunction-sections -fdata-sections)
    fi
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

# pionc compiles every package's C sources (std/os, std/proc) with this compiler into the static library; the runtime
# is compiled here for the target (the toolchain's libpionrt.a is the build machine's).
cat > "$work/cc.sh" <<EOF
#!/bin/sh
exec $(printf '%q ' "${cc[@]}" "${cc_extra[@]}") "\$@"
EOF
# The CC wrapper hides Zig from pionc. Use its archiver to index ARM64 COFF before pionc checks the archive.
if [ "$target" = win32-arm64 ]; then export AR="${cc[0]}"; fi
sh "$ROOT/pion/station/scripts/ensure-pionc.sh" --with-cc "$work/cc.sh" \
  "$PIONC" build --release --target "$qbe_target" --emit-staticlib "$work/libcli.a" "$CLI_DIR/packages/stillfail_cli"
rt_extra=()
if [ "$target" = "linux-x64" ] || [ "$target" = "win32-x64" ]; then rt_extra+=('-D__builtin_cpu_supports(x)=0'); fi
"${cc[@]}" -std=c11 -Os "${cc_extra[@]}" ${rt_extra[@]+"${rt_extra[@]}"} -I"$PION_RT_DIR" -DPION_RT_WITH_BUDGET_STUB -c "$PION_RT_DIR/pion_rt.c" -o "$work/pion_rt.o"
mkdir -p "$(dirname "$out")"
"${cc[@]}" -Os "${cc_extra[@]}" -o "$out" "$work/libcli.a" "$work/pion_rt.o" "${libs[@]}"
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
    # The PE's import table (machine and DLLs) read here: binutils' objdump does not read an ARM64 PE.
    imports="$(python3 "$ROOT/pion/cli/scripts/pe-imports.py" "$out")" || fail "is not a PE this script can read"
    want="machine:8664"; [ "$target" = "win32-arm64" ] && want="machine:aa64"
    [ "$(head -1 <<< "$imports")" = "$want" ] || fail "is not built for $target ($(head -1 <<< "$imports"))"
    while IFS= read -r dll; do
      case "$dll" in
        machine:*) ;;
        api-ms-win-*.dll|kernel32.dll|ws2_32.dll) ;;
        *) fail "links $dll, more than Windows' kernel32, ws2_32 and C runtime (each stillfail and stillfail-job loads it)" ;;
      esac
    done <<< "$imports"
    ;;
  *)
    if [ "${CLI_HOST_CC:-0}" != "1" ]; then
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

# How large it may be: small enough to start at once and to be copied into every station's jobs/bin.
most=180224
case "$target" in
  win32-x64) most=204800 ;;
  darwin-arm64) most=196608 ;;
esac
size="$(wc -c < "$out" | tr -d ' ')"
[ "$size" -le "$most" ] || fail "is $size bytes, more than $target's $most"
echo "build.sh: $target $size bytes (at most $most)" >&2
echo "$out"
