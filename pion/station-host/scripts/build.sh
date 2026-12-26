#!/usr/bin/env bash
# Build the station host (`pion/station-host/host_main`) as a release binary that needs no library but the system's:
# SQLite, HTTP and TLS come from the static `libstillfail_shell.a` (AGENTS.md), and the build refuses a binary that
# links anything else.
#   darwin-arm64  Apple's frameworks and /usr/lib alone (otool -L)
#   win32-x64     zig 0.16.0 x86_64-windows-gnu: Windows' own DLLs alone (the UCRT's api-ms-win-* included)
#   win32-arm64   zig 0.16.0 aarch64-windows-gnu: the same
#   linux-x64     zig 0.16.0 x86_64-linux-gnu.2.28: glibc's libraries alone, no symbol newer than GLIBC_2.28 (readelf)
#   linux-arm64   zig 0.16.0 aarch64-linux-gnu.2.28: the same
#
# Usage: bash pion/station-host/scripts/build.sh [target] [out]
# Environment: SHELL_LIB (libstillfail_shell.a), ZIG_BIN (zig 0.16.0), ZIG_URL (where zig 0.16.0 is downloaded from;
# its pinned SHA-256 still decides), PIONC (as ensure-pionc.sh takes it).
set -euo pipefail

HOST_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$HOST_DIR/../.." && pwd)"

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) default_target="linux-x64" ;;
  Linux-aarch64|Linux-arm64) default_target="linux-arm64" ;;
  *) default_target="darwin-arm64" ;;
esac
target="${1:-$default_target}"
ext=""
case "$target" in win32-*) ext=".exe" ;; esac
out="${2:-$HOST_DIR/_build/stillfail-station-host-$target$ext}"

work="$(mktemp -d "${TMPDIR:-/tmp}/station-host-build-$target.XXXXXX")"
trap 'rm -rf "$work"' EXIT

# The host's compiler is the revision its pion.lock pins for std/net (as pion-station-main.yml's jobs take it).
node -e 'const m = require("fs").readFileSync(process.argv[1], "utf8").match(/name = "net"\n[\s\S]*?rev = "([0-9a-f]{40})"/);
  if (!m) process.exit(1); console.log(m[1]);' "$HOST_DIR/pion.lock" > "$work/toolchain"
PION_SHA="$(cat "$work/toolchain")"
if [ -n "${PIONC:-}" ] && [ -x "$PIONC" ] \
  && [ -n "${PION_QBE:-}" ] && [ -x "$PION_QBE" ] \
  && [ -n "${PION_TOOLCHAIN_DIR:-}" ] && [ -f "$PION_TOOLCHAIN_DIR/SHA256SUMS" ] \
  && [ "$(cat "$PION_TOOLCHAIN_DIR/TOOLCHAIN_SHA" 2>/dev/null || true)" = "$PION_SHA" ] \
  && [ -n "${PION_RT_DIR:-}" ] && [ -f "$PION_RT_DIR/pion_rt.c" ] && [ -f "$PION_RT_DIR/pion_rt.h" ] \
  && [ "${PION_PINNED_SHA:-}" = "$PION_SHA" ] && [ "${PION_BUILD_SHA:-}" = "$PION_SHA" ]; then
  :
else
  if [ -n "${PION_PINNED_SHA:-}" ] && [ "${PION_PINNED_SHA}" != "$PION_SHA" ]; then
    ENV_OUT="$(env -u PIONC -u PION_QBE -u PION_TOOLCHAIN_DIR -u PION_RT_DIR -u PION_PINNED_SHA -u PION_BUILD_SHA \
      PION_TOOLCHAIN_FILE="$work/toolchain" sh "$ROOT/pion/station/scripts/ensure-pionc.sh" --print-env)" || exit $?
  else
    ENV_OUT="$(PION_TOOLCHAIN_FILE="$work/toolchain" sh "$ROOT/pion/station/scripts/ensure-pionc.sh" --print-env)" || exit $?
  fi
  eval "$ENV_OUT"
fi

# One install at a time into the shared cache (pion/station-main/scripts/build.sh's): flock where there is one, else a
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
  curl -fsSL --connect-timeout 15 --speed-limit 1024 --speed-time 20 --retry 5 --retry-all-errors -o "$stage/zig.tar.xz" "${ZIG_URL:-https://ziglang.org/download/$zver/zig-x86_64-linux-$zver.tar.xz}" \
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
    export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-11.0}"
    identifier="fail.still.station-pion"
    qbe_target="arm64_apple"
    cc=(cc -arch arm64 "-mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET")
    cc_extra=(-ffunction-sections -fdata-sections)
    part="shell-apple-station"
    libs=(-framework CoreServices -framework SystemConfiguration -framework Security -framework CoreFoundation
      -framework Foundation -framework CoreGraphics -framework ImageIO -liconv -lobjc -lpthread -lm -Wl,-dead_strip "-Wl,-final_output,$identifier")
    ;;
  linux-x64|linux-arm64)
    zig="$(ensure_zig)" || exit 1
    if [ "$target" = "linux-x64" ]; then
      qbe_target="amd64_sysv"; cc=("$zig" cc -target x86_64-linux-gnu.2.28)
    else
      qbe_target="arm64"; cc=("$zig" cc -target aarch64-linux-gnu.2.28)
    fi
    cc_extra=(-fno-sanitize=undefined -ffunction-sections -fdata-sections)
    part="shell-station"
    libs=(-lunwind -lutil -lrt -lpthread -lm -ldl -lc -Wl,--gc-sections -s)
    ;;
  win32-x64|win32-arm64)
    zig="$(ensure_zig)" || exit 1
    if [ "$target" = "win32-x64" ]; then
      qbe_target="amd64_win"; cc=("$zig" cc -target x86_64-windows-gnu)
    else
      qbe_target="arm64_win"; cc=("$zig" cc -target aarch64-windows-gnu)
    fi
    cc_extra=(-fno-sanitize=undefined -ffunction-sections -fdata-sections)
    part="shell-station"
    libs=(-lshell32 -liphlpapi -lbcrypt -ladvapi32 -lkernel32 -lntdll -luserenv -lws2_32 -ldbghelp -lunwind
      -Wl,--gc-sections -Wl,--stack,16777216 -s)
    ;;
  *)
    echo "build.sh: unsupported target '$target' (expected darwin-arm64, linux-x64, linux-arm64, win32-x64, win32-arm64)" >&2
    exit 2
    ;;
esac

cc_extra+=(-DSTH_TARGET_NAME="\"$target\"" -DSTH_PION_SHA="\"$PION_SHA\"")

if [ -n "${SHELL_LIB:-}" ]; then
  shell_lib="$SHELL_LIB"
else
  shell_lib="$(node "$ROOT/scripts/native.ts" ensure "$part:$target" >/dev/null && node "$ROOT/scripts/native.ts" path "$part" "$target")/libstillfail_shell.a"
fi
[ -f "$shell_lib" ] || { echo "build.sh: missing shell static library: $shell_lib" >&2; exit 1; }

rt_extra=()
if [ "$target" = "linux-x64" ] || [ "$target" = "win32-x64" ]; then rt_extra+=('-D__builtin_cpu_supports(x)=0'); fi
# The manifest hashes this object before strip. Keep Zig's working directory out of its debug info.
"${cc[@]}" -std=c11 -O2 -g0 "${cc_extra[@]}" ${rt_extra[@]+"${rt_extra[@]}"} -I"$PION_RT_DIR" -DPION_RT_WITH_BUDGET_STUB -c "$PION_RT_DIR/pion_rt.c" -o "$work/pion_rt.o"

# Use the target runtime for both the manifest and the final link.
export PION_RT_LIB="$work/pion_rt.o"
prov=(--emit-provenance-input "$work/provenance.o" --strip)
if [ "$target" = darwin-arm64 ]; then
  prov+=(--sign-id "$identifier")
  libs+=(-Xlinker -sectcreate -Xlinker __PIONPROV -Xlinker __manifest -Xlinker "$work/provenance.o"
    -Xlinker -segprot -Xlinker __PIONPROV -Xlinker r -Xlinker r)
else
  libs+=("$work/provenance.o" -Wl,-u,pion_prov_anchor)
fi
# pionc recognizes Zig by name. It selects lld and zig ar, and keys C objects by version and target flags.
# CC splits on whitespace. Preserve overrides with spaces or a different executable name.
if [[ "$target" != darwin-arm64 && ( "${cc[0]}" == *[[:space:]]* || "${cc[0]##*/}" != zig ) ]]; then
  driver="${cc[0]}"
  [[ "$driver" = /* ]] || driver="$PWD/$driver"
  ln -s "$driver" "$work/zig"
  export PATH="$work:$PATH"
  cc[0]=zig
fi
export CC="${cc[*]} ${cc_extra[*]}"
"$PIONC" build --release --target "$qbe_target" "${prov[@]}" \
  --emit-staticlib "$work/libhost.a" "$HOST_DIR/host_main"
mkdir -p "$(dirname "$out")"
"${cc[@]}" -O2 "${cc_extra[@]}" -o "$out" "$work/libhost.a" "$PION_RT_LIB" "$shell_lib" "${libs[@]}"
if [ "$target" = "darwin-arm64" ] && { [ -n "${STATION_HOST_SYMMAP:-}" ] || [ -n "${STATION_HOST_SYMMAP_DIR:-}" ]; }; then
  symmap="${STATION_HOST_SYMMAP:-$STATION_HOST_SYMMAP_DIR/station-pion-$target.nm.gz}"
  # Chain with && inside the subshell because bash ignores set -e inside `if ! ( ... )`.
  if ! (
    set -euo pipefail
    mkdir -p "$(dirname "$symmap")" &&
      LC_ALL=C nm -n "$out" | gzip -n -c > "$symmap.tmp" &&
      mv -f "$symmap.tmp" "$symmap"
  ); then
    rm -f "$symmap.tmp" || true
    echo "build.sh: warning: failed to generate symbol map $symmap; continuing build" >&2
  fi
fi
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
    echo "$deps"
    while IFS= read -r dep; do
      case "$dep" in
        *curl*|*ssl*|*crypto*|*sqlite*) fail "links $dep" ;;
        /usr/lib/*|/System/Library/Frameworks/*) ;;
        *) fail "links $dep, which is not Apple's" ;;
      esac
    done <<< "$deps"
    ;;
  win32-*)
    # The PE's import table (machine and DLLs) read here: binutils' objdump does not read an ARM64 PE.
    imports="$(python3 - "$out" <<'PY'
import struct, sys
d = open(sys.argv[1], "rb").read()
pe = struct.unpack_from("<I", d, 0x3C)[0]
if d[pe:pe + 4] != b"PE\0\0": sys.exit("not a PE")
machine, nsec = struct.unpack_from("<HH", d, pe + 4)
opt = pe + 24
optsz = struct.unpack_from("<H", d, pe + 20)[0]
dirs = opt + (112 if struct.unpack_from("<H", d, opt)[0] == 0x20B else 96)
secs = [struct.unpack_from("<8sIIII", d, opt + optsz + i * 40) for i in range(nsec)]
def at(rva):
    for _, vsz, va, rsz, raw in secs:
        if va <= rva < va + max(vsz, rsz): return rva - va + raw
    sys.exit("import table outside every section")
print("machine:%04x" % machine)
o = at(struct.unpack_from("<I", d, dirs + 8)[0])
while struct.unpack_from("<I", d, o + 12)[0]:
    n = at(struct.unpack_from("<I", d, o + 12)[0])
    print(d[n:d.index(b"\0", n)].decode().lower())
    o += 20
PY
)" || fail "is not a PE this script can read"
    echo "$imports"
    want="machine:8664"; [ "$target" = "win32-arm64" ] && want="machine:aa64"
    [ "$(head -1 <<< "$imports")" = "$want" ] || fail "is not built for $target ($(head -1 <<< "$imports"))"
    while IFS= read -r dll; do
      case "$dll" in
        machine:*) ;;
        *curl*|*ssl*|libcrypto*|*sqlite*) fail "links $dll" ;;
        api-ms-win-*.dll|kernel32.dll|ntdll.dll|ws2_32.dll|advapi32.dll|bcrypt.dll|bcryptprimitives.dll|crypt32.dll) ;;
        iphlpapi.dll|userenv.dll|shell32.dll|ole32.dll|oleaut32.dll|combase.dll|propsys.dll|rpcrt4.dll|ktmw32.dll) ;;
        dbghelp.dll|secur32.dll|ncrypt.dll|mswsock.dll|user32.dll|shlwapi.dll|version.dll) ;;
        *) fail "links $dll, which is not Windows' own" ;;
      esac
    done <<< "$imports"
    ;;
  *)
    needed="$(readelf -d "$out" | sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p')"
    echo "$needed"
    while IFS= read -r lib; do
      case "$lib" in
        libc.so.6|libm.so.6|libpthread.so.0|libdl.so.2|librt.so.1|libutil.so.1|ld-linux-*.so.*) ;;
        *) fail "needs $lib, which is not glibc's" ;;
      esac
    done <<< "$needed"
    newest="$(readelf -V -W "$out" | grep -o 'GLIBC_[0-9][0-9.]*' | sort -uV | tail -1)"
    echo "newest symbol version: $newest"
    [ "$(printf '%s\nGLIBC_2.28\n' "$newest" | sort -V | tail -1)" = "GLIBC_2.28" ] || fail "needs $newest (newer than GLIBC_2.28)"
    ;;
esac
sh "$ROOT/pion/station/scripts/ensure-pionc.sh" --verify-provenance "$out" "$qbe_target"
echo "$out"
