#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname "$0")/../../.." && pwd)
fail() { echo "build-monoid-tui: $*" >&2; exit 1; }

case "${1:-}" in
    linux-x64|linux-arm64|darwin-arm64) target=$1; shift ;;
    *)
        case "$(uname -sm)" in
            'Linux x86_64') target=linux-x64 ;;
            'Linux aarch64'|'Linux arm64') target=linux-arm64 ;;
            'Darwin arm64') target=darwin-arm64 ;;
            *) fail "Use Linux x64, Linux arm64, or Apple Silicon macOS." ;;
        esac ;;
esac
[ "$#" -le 1 ] || fail "Usage: $0 [linux-x64|linux-arm64|darwin-arm64] [output]"
output=${1:-"$PWD/monoid-tui"}
case "$output" in /*) ;; *) output="$PWD/$output" ;; esac
version=${MONOID_TUI_VERSION:-0.1.0-dev}
case "$version" in *[!a-zA-Z0-9.+-]*) fail "Invalid MONOID_TUI_VERSION: $version" ;; esac

if [ -z "${PIONC:-}" ] || [ -z "${PION_RT_SRC:-}" ]; then
    env_out=$(PION_TOOLCHAIN_FILE="$root/pion/app/TOOLCHAIN" sh "$root/pion/station/scripts/ensure-pionc.sh" --print-env)
    eval "$env_out"
    PION_RT_SRC=${PION_RT_SRC:-"$PION_RT_DIR/pion_rt.c"}
fi

case "$target" in
    darwin-arm64)
        [ "$(uname -s)" = Darwin ] || fail "Build darwin-arm64 on macOS."
        # Pion's Mach-O assembler also uses the deployment target.
        export MACOSX_DEPLOYMENT_TARGET=11.0
        qbe_target=arm64_apple
        part=shell-apple-station
        set -- cc -arch arm64 -mmacosx-version-min=11.0
        ;;
    linux-*)
        zig=${ZIG_BIN:-$(command -v zig || true)}
        if [ -z "$zig" ]; then
            zig="${XDG_CACHE_HOME:-$HOME/.cache}/pion-station-zig/0.16.0/zig-$(uname -m)-linux-0.16.0/zig"
        fi
        [ -x "$zig" ] && [ "$("$zig" version)" = 0.16.0 ] || fail "Install Zig 0.16.0 or set ZIG_BIN to its executable."
        part=shell-station
        case "$target" in
            linux-x64) qbe_target=amd64_sysv; triple=x86_64-linux-gnu.2.28 ;;
            linux-arm64) qbe_target=arm64; triple=aarch64-linux-gnu.2.28 ;;
        esac
        set -- "$zig" cc -target "$triple" -fno-sanitize=undefined
        ;;
esac
set -- "$@" -ffunction-sections -fdata-sections

shell=${MONOID_TUI_SHELL_LIB:-}
if [ -z "$shell" ]; then
    node "$root/scripts/native.ts" ensure "$part:$target" >&2
    shell=$(node "$root/scripts/native.ts" path "$part" "$target")/libstillfail_shell.a
fi
[ -f "$shell" ] || fail "Missing shell archive: $shell. Set MONOID_TUI_SHELL_LIB to a prebuilt archive."
case "$shell" in /*) ;; *) shell="$PWD/$shell" ;; esac

mkdir -p "$(dirname "$output")"
work=$(mktemp -d "$(dirname "$output")/.monoid-tui.XXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM

# pionc runs CC for the target's C stubs. ARC is only meaningful for Objective-C.
# Compile the versioned stub separately so changing the version cannot reuse its cached default.
{
    printf '#!/bin/bash\ncompiler=('
    bash -c 'printf "%q " "$@"' cc "$@"
    printf ')\n'
    cat <<'CC'
args=()
objc=false
for arg in "$@"; do
    case "$arg" in
        -fobjc-arc) ;;
        *.m|*.mm) objc=true; args+=("$arg") ;;
        *) args+=("$arg") ;;
    esac
done
if "$objc"; then args+=(-fobjc-arc); fi
exec "${compiler[@]}" "${args[@]}"
CC
} > "$work/cc"
sh "$root/pion/station/scripts/ensure-pionc.sh" --with-cc "$work/cc" \
    "$PIONC" build --release --locked --target "$qbe_target" --emit-staticlib "$work/libtui.a" "$root/pion/tui/packages/monoid_app"

"$@" -std=c11 -O2 "-DMONOID_TUI_VERSION=\"$version\"" -c "$root/pion/tui/packages/monoid_app/native/platform_posix.c" -o "$work/platform.o"
if [ "$target" = linux-x64 ]; then
    "$@" -std=c11 -O2 '-D__builtin_cpu_supports(x)=0' -DPION_RT_WITH_MATH -DPION_RT_WITH_BUDGET_STUB -c "$PION_RT_SRC" -o "$work/pion_rt.o"
else
    "$@" -std=c11 -O2 -DPION_RT_WITH_MATH -DPION_RT_WITH_BUDGET_STUB -c "$PION_RT_SRC" -o "$work/pion_rt.o"
fi

# Resolve the platform calls with the versioned object before scanning pionc's archive.
bin="$work/monoid-tui"
set -- "$@" -O2 -o "$bin" "$work/platform.o" "$work/libtui.a" "$work/pion_rt.o" "$shell"
case "$target" in
    darwin-arm64)
        "$@" -framework Foundation -framework Security -framework LocalAuthentication -framework CoreFoundation \
            -framework SystemConfiguration -framework CoreServices -framework CoreGraphics -framework ImageIO \
            -liconv -lobjc -lresolv -lpthread -lm -Wl,-dead_strip -Wl,-final_output,monoid-tui
        linked=$(otool -L "$bin")
        deps=$(printf '%s\n' "$linked" | awk 'NR > 1 {print $1}')
        [ -n "$deps" ] || fail "No Mach-O dependencies found."
        for dep in $deps; do
            case "$dep" in
                /usr/lib/*|/System/Library/Frameworks/*) ;;
                *) fail "Unexpected Mach-O dependency: $dep" ;;
            esac
        done
        printf '%s\n' "$linked"
        ;;
    linux-*)
        "$@" -lunwind -lutil -lrt -lpthread -lm -ldl -lc -Wl,--gc-sections -s
        dynamic=$(LC_ALL=C readelf -d "$bin")
        deps=$(printf '%s\n' "$dynamic" | sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p')
        [ -n "$deps" ] || fail "No ELF dependencies found."
        for dep in $deps; do
            case "$dep" in
                libc.so.6|libm.so.6|libpthread.so.0|libdl.so.2|librt.so.1|libutil.so.1|ld-linux-*.so.*) ;;
                *) fail "Unexpected ELF dependency: $dep" ;;
            esac
        done
        versions=$(LC_ALL=C readelf -VW "$bin")
        newest=$(printf '%s\n' "$versions" | grep -o 'GLIBC_[0-9][0-9.]*' | sort -Vu | tail -n 1)
        [ -n "$newest" ] && [ "$(printf '%s\nGLIBC_2.28\n' "$newest" | sort -V | tail -n 1)" = GLIBC_2.28 ] ||
            fail "Expected GLIBC_2.28 or earlier, found: $newest"
        printf '%s\nnewest symbol version: %s\n' "$deps" "$newest"
        ;;
esac
mv -f "$bin" "$output"
printf '%s\n' "$output"
