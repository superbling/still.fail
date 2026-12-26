#!/bin/sh
# Build pure-Pion + Invar `still.fail` client (`pion/app/packages/stillfail_host`)
# with zero MoonBit and zero Hermes dependencies across macOS, iOS, Linux, Windows,
# Android, and Web (wasm32).
#
# Usage:
#   sh pion/app/scripts/build-stillfail.sh <macos|ios-sim|ios|linux|windows|android|web> [out_path]
#
# `web` writes a directory (default out/web) ready for a browser or still.fail's web (/mbui/).
#
# The core the native UI runs on (`STILLFAIL_CORE`, `pion/app/packages/core/native/pion_core_engine.h`): pion alone,
# `packages/stillfail_host`: `pion/client-core` (`core_runtime`) and the Rust shell linked in, zero Hermes; macOS and
# Linux build an executable. The web runs the page's core.
#
# Environment overrides:
#   PIONC              Path to pionc binary (default: pionc on PATH or ~/.pion/bin/pionc)
#   STILLFAIL_SHELL_DIR Directory containing prebuilt libstillfail_shell.{a,so,lib}
#   BUILD_MODE         --release (default) or --dev
#   STILLFAIL_RERECORD 1 on Linux: `packages/stillfail_host_rerecord` (the Pion core's app with scripted runs opted
#                      into, for `scripts/rerecord.sh` alone; no release builds it)
#   PIONC_JOBS         pionc --jobs (default: pionc's own)
#   STILLFAIL_CORE     pion (the default and the only one)
#   STILLFAIL_STATICLIB 1: macOS and Linux build the Pion core's app as a static library too (link-stillfail.sh)
#   PION_WASM_OPT      web: the wasm-opt pionc runs on the release wasm (else `wasm-opt`/`moon-wasm-opt` on PATH or
#                      ~/.moon/bin). A release web build without one fails: unoptimized it is ~6 MB larger raw.
#                      PION_NO_WASM_OPT=1 builds without it on purpose.
#   ESBUILD            web: the esbuild that minifies the bundle's JS (else `esbuild` on PATH; set, it must run).
#                      STILLFAIL_WEB_JS_MINIFY=0 copies the JS as it is; =1 fails when there is no esbuild.
set -eu
# shellcheck disable=SC2086 # BUILD_MODE carries pionc flags

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
APP_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$APP_DIR/../.." && pwd)"
BUILD_MODE="${BUILD_MODE:---release}"
if [ -n "${PIONC_JOBS:-}" ]; then
  BUILD_MODE="$BUILD_MODE --jobs $PIONC_JOBS"
fi

usage() {
  echo "usage: $0 <macos|ios-sim|ios|linux|windows|android|web> [out_path]" >&2
  exit 2
}

[ "$#" -ge 1 ] || usage
PLATFORM="$1"
OUT_ARG="${2:-}"

find_pionc() {
  if [ -n "${PIONC:-}" ]; then
    printf '%s\n' "$PIONC"
  elif command -v pionc >/dev/null 2>&1; then
    command -v pionc
  elif [ -x "$HOME/.pion/bin/pionc" ]; then
    printf '%s\n' "$HOME/.pion/bin/pionc"
  else
    echo "build-stillfail.sh: pionc not found (set PIONC)" >&2
    exit 1
  fi
}

PIONC_BIN="$(find_pionc)"
OUT_ROOT="${OUT_ROOT:-$APP_DIR/out}"
STILLFAIL_CORE="${STILLFAIL_CORE:-pion}"
case "$STILLFAIL_CORE" in
  pion) HOST_PKG="$APP_DIR/packages/stillfail_host"; LIB_TAG=""; CORE_LINK=""
        # (STILLFAIL_RERECORD=1: the same with scripted runs opted into, packages/stillfail_host_rerecord: rerecord.sh's)
        [ "${STILLFAIL_RERECORD:-}" != 1 ] || { HOST_PKG="$APP_DIR/packages/stillfail_host_rerecord"; LIB_TAG="_ui_rerecord"; } ;;
  *) echo "build-stillfail.sh: STILLFAIL_CORE must be pion, not $STILLFAIL_CORE" >&2; exit 2 ;;
esac

# With STILLFAIL_STATICLIB=1 (link-stillfail.sh's) on macOS and Linux, the Pion core's app as a static library, which
# the platform's script links with the shell as the app's own way of linking says (mac-app.sh, linux.sh), never
# pionc's executable.
build_staticlib() {
  out="${OUT_ARG:-$OUT_ROOT/libstillfail${LIB_TAG}_$1.a}"
  mkdir -p "$(dirname "$out")"
  "$PIONC_BIN" build $BUILD_MODE --emit-staticlib "$out" "$HOST_PKG"
  echo "Built pure-Pion $1 staticlib (STILLFAIL_CORE=$STILLFAIL_CORE): $out"
}

resolve_shell_dir() {
  kind="$1"
  target="$2"
  if [ -n "${STILLFAIL_SHELL_DIR:-}" ]; then
    printf '%s\n' "$STILLFAIL_SHELL_DIR"
    return 0
  fi
  (cd "$REPO_ROOT" && node scripts/native.ts path "$kind" "$target")
}

case "$PLATFORM" in
  macos)
    export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-12.0}"
    if [ "${STILLFAIL_STATICLIB:-}" = 1 ]; then
      build_staticlib macos
      exit 0
    fi
    ARCH="$(uname -m)"
    case "$ARCH" in
      arm64|aarch64) SHELL_TARGET="darwin-arm64" ;;
      x86_64|amd64)  SHELL_TARGET="darwin-x64" ;;
      *) echo "build-stillfail.sh: unsupported macOS arch: $ARCH" >&2; exit 1 ;;
    esac
    OUT="${OUT_ARG:-$OUT_ROOT/stillfail-macos}"
    mkdir -p "$(dirname "$OUT")"
    SHELL_DIR="$(resolve_shell_dir shell-apple "$SHELL_TARGET")"
    # pionc links this standalone executable itself. Give ld a fixed basename.
    stage=$(mktemp -d "$(dirname "$OUT")/.stillfail.XXXXXX")
    trap 'rm -rf "$stage"' EXIT
    LIBRARY_PATH="$SHELL_DIR${LIBRARY_PATH:+:$LIBRARY_PATH}" \
      "$PIONC_BIN" build $BUILD_MODE "$HOST_PKG" \
      -l stillfail_shell \
      -o "$stage/stillfail-macos"
    mv -f "$stage/stillfail-macos" "$OUT"
    echo "Built pure-Pion macOS client: $OUT"
    ;;

  ios-sim|ios)
    if [ "$PLATFORM" = "ios-sim" ]; then
      SDK="iphonesimulator"
      PION_TARGET="ios_sim_arm64"
      DEFAULT_OUT="$OUT_ROOT/libstillfail${LIB_TAG}_ios_sim.a"
    else
      SDK="iphoneos"
      PION_TARGET="ios_arm64"
      DEFAULT_OUT="$OUT_ROOT/libstillfail${LIB_TAG}_ios.a"
    fi
    OUT="${OUT_ARG:-$DEFAULT_OUT}"
    mkdir -p "$(dirname "$OUT")"
    SDK_PATH="$(xcrun --sdk "$SDK" --show-sdk-path)"
    "$PIONC_BIN" build $BUILD_MODE \
      --target "$PION_TARGET" \
      --sysroot "$SDK_PATH" \
      --emit-staticlib "$OUT" \
      "$HOST_PKG"
    echo "Built pure-Pion $PLATFORM staticlib: $OUT (link with ${CORE_LINK:-libstillfail_shell.a} in the Xcode app target)"
    ;;

  linux)
    if [ "${STILLFAIL_STATICLIB:-}" = 1 ]; then
      build_staticlib linux
      exit 0
    fi
    ARCH="$(uname -m)"
    case "$ARCH" in
      x86_64|amd64)  SHELL_TARGET="linux-x64" ;;
      arm64|aarch64) SHELL_TARGET="linux-arm64" ;;
      *) echo "build-stillfail.sh: unsupported Linux arch: $ARCH" >&2; exit 1 ;;
    esac
    OUT="${OUT_ARG:-$OUT_ROOT/stillfail-linux}"
    mkdir -p "$(dirname "$OUT")"
    SHELL_DIR="$(resolve_shell_dir shell "$SHELL_TARGET")"
    LIBRARY_PATH="$SHELL_DIR${LIBRARY_PATH:+:$LIBRARY_PATH}" \
      "$PIONC_BIN" build $BUILD_MODE "$HOST_PKG" \
      -l stillfail_shell \
      -o "$OUT"
    echo "Built pure-Pion Linux client: $OUT (run with LD_LIBRARY_PATH=$SHELL_DIR)"
    ;;

  windows)
    # STILLFAIL_WIN_ARCH (as scripts/win.sh): x64 (default, pionc's amd64_win) or arm64 (arm64_win)
    case "${STILLFAIL_WIN_ARCH:-x64}" in
      x64) WIN_ARCH=x64 PION_TARGET=amd64_win ;;
      arm64) WIN_ARCH=arm64 PION_TARGET=arm64_win ;;
      *) echo "build-stillfail.sh: STILLFAIL_WIN_ARCH is x64 or arm64, not $STILLFAIL_WIN_ARCH" >&2; exit 2 ;;
    esac
    OUT="${OUT_ARG:-$OUT_ROOT/libstillfail${LIB_TAG}_win_$WIN_ARCH.a}"
    mkdir -p "$(dirname "$OUT")"
    # invar's Windows host is MSVC-ABI C++ (WRL, WebView2): compile everything with clang for
    # x86_64-pc-windows-msvc, or aarch64-pc-windows-msvc for arm64 (MinGW gcc lacks those headers), after invar's
    # packages/host/tools/fetch-webview2.sh. pionc runs CC and CXX as they are, with no target flag: for arm64 they
    # are a clang that targets aarch64-pc-windows-msvc by itself (Visual Studio's ARM64 LLVM on ARM64 Windows, or
    # a clang named aarch64-pc-windows-msvc-clang(++) beside x64's: clang takes its target from that prefix).
    CC="${CC:-clang}" CXX="${CXX:-clang++}" "$PIONC_BIN" build $BUILD_MODE \
      --target "$PION_TARGET" \
      --emit-staticlib "$OUT" \
      "$HOST_PKG"
    echo "Built pure-Pion Windows $WIN_ARCH staticlib: $OUT (link with ${CORE_LINK:-stillfail_shell.lib} + WebView2LoaderStatic.lib)"
    ;;

  android)
    OUT="${OUT_ARG:-$OUT_ROOT/libstillfail${LIB_TAG}_android_arm64.a}"
    mkdir -p "$(dirname "$OUT")"
    SYSROOT_ARGS=""
    if [ -n "${ANDROID_NDK_SYSROOT:-}" ]; then
      SYSROOT_ARGS="--sysroot $ANDROID_NDK_SYSROOT"
    fi
    # shellcheck disable=SC2086
    # invar's android_host.c starts the app through `invar_main` (`Java_dev_invar_Native_start`):
    # `stillfail_host_android.c`'s `invar_main` sets the core's package constants under the lock `CoreHost.startAlone`
    # takes too (a push's process, or the core started ahead, may start it first) before pionc's entry sets the rest.
    ENTRY=stillfail_pion_main
    "$PIONC_BIN" build $BUILD_MODE \
      --target android_arm64 \
      --entry-symbol "$ENTRY" \
      $SYSROOT_ARGS \
      --emit-staticlib "$OUT" \
      "$HOST_PKG"
    echo "Built pure-Pion Android arm64 staticlib: $OUT (link into the JNI library with libpionrt, ${CORE_LINK:-libstillfail_shell.so} and -Wl,-Bsymbolic: scripts/check-native-host.sh android)"
    ;;

  web)
    # A directory the browser loads as it is (or still.fail's web serves as /mbui/, web/src/app/core.ts loading its
    # host.js and app.js): Invar's browser host and runtime from the pinned invar checkout, this app's bridge and loader
    # (pion/app/web), and packages/stillfail_web built to wasm32.
    OUT="${OUT_ARG:-$OUT_ROOT/web}"
    mkdir -p "$OUT"
    # pionc's own lookup (main.pion drv_resolve_wasm_opt): PION_WASM_OPT, then PATH, then ~/.moon/bin. Refuse here
    # what pionc would only warn about, so no release bundle ships unoptimized by a runner missing binaryen.
    case " $BUILD_MODE " in
      *" --release "*)
        if [ "${PION_NO_WASM_OPT:-0}" != "1" ]; then
          if [ -n "${PION_WASM_OPT:-}" ]; then
            if [ ! -x "$PION_WASM_OPT" ]; then
              echo "build-stillfail.sh: PION_WASM_OPT=$PION_WASM_OPT is not an executable" >&2
              exit 1
            fi
          elif ! command -v wasm-opt >/dev/null 2>&1 && ! command -v moon-wasm-opt >/dev/null 2>&1 &&
            [ ! -x "$HOME/.moon/bin/moon-wasm-opt" ]; then
            echo "build-stillfail.sh: no wasm-opt for the release wasm (install binaryen or set PION_WASM_OPT; PION_NO_WASM_OPT=1 builds without it)" >&2
            exit 1
          fi
        fi
        ;;
    esac
    ESBUILD_BIN=""
    if [ "${STILLFAIL_WEB_JS_MINIFY:-}" != "0" ]; then
      if [ -n "${ESBUILD:-}" ]; then
        ESBUILD_BIN="$ESBUILD"
        if ! "$ESBUILD_BIN" --version >/dev/null 2>&1; then
          echo "build-stillfail.sh: ESBUILD=$ESBUILD does not run" >&2
          exit 1
        fi
      elif command -v esbuild >/dev/null 2>&1; then
        ESBUILD_BIN="$(command -v esbuild)"
      elif [ "${STILLFAIL_WEB_JS_MINIFY:-}" = "1" ]; then
        echo "build-stillfail.sh: STILLFAIL_WEB_JS_MINIFY=1 but no esbuild (set ESBUILD or put esbuild on PATH)" >&2
        exit 1
      fi
    fi
    # The page's wasm32 modules (the app, its core, the PDF worker) are independent builds, each its own workspace and
    # wasm-opt, over pionc's one CAS (safe to share between processes, as worktrees share it): they run side by side,
    # each into a log of its own shown whole as it ends, and the first to fail fails the build once all have ended.
    # STILLFAIL_WEB_SERIAL=1 builds them one after another.
    # A step failing before they are waited for (a missing file, a copy) still waits for them as the script exits, so
    # none goes on writing into $OUT once it has.
    WASM_LOGS="$(mktemp -d "${TMPDIR:-/tmp}/build-stillfail-web.XXXXXX")"
    WASM_JOBS=""
    GVT_PID=""
    PDF_BUILT=0
    wasm_exit() {
      wasm_rc=$?
      trap - EXIT
      for wasm_job_entry in $WASM_JOBS; do
        wait "${wasm_job_entry##*:}" 2>/dev/null || true
      done
      if [ -n "${GVT_PID:-}" ]; then
        wait "$GVT_PID" 2>/dev/null || true
      fi
      rm -rf "$WASM_LOGS"
      exit "$wasm_rc"
    }
    trap wasm_exit EXIT
    wasm_job() {
      wasm_name="$1"
      shift
      if [ "${STILLFAIL_WEB_SERIAL:-0}" = "1" ]; then
        wasm_t0="$(date +%s)"
        "$@"
        echo "build-stillfail.sh: $wasm_name built in $(($(date +%s) - wasm_t0))s"
        return 0
      fi
      (
        wasm_t0="$(date +%s)"
        "$@"
        echo "build-stillfail.sh: $wasm_name built in $(($(date +%s) - wasm_t0))s"
      ) > "$WASM_LOGS/$wasm_name.log" 2>&1 &
      WASM_JOBS="$WASM_JOBS $wasm_name:$!"
    }
    wasm_jobs_wait() {
      wasm_failed=""
      for wasm_job_entry in $WASM_JOBS; do
        wasm_name="${wasm_job_entry%%:*}"
        if wait "${wasm_job_entry##*:}"; then
          cat "$WASM_LOGS/$wasm_name.log"
        else
          wasm_failed="$wasm_failed $wasm_name"
          echo "build-stillfail.sh: $wasm_name failed:" >&2
          cat "$WASM_LOGS/$wasm_name.log" >&2
        fi
      done
      WASM_JOBS=""
      if [ -n "$wasm_failed" ]; then
        echo "build-stillfail.sh: wasm32 builds failed:$wasm_failed" >&2
        exit 1
      fi
    }
    wasm_job stillfail_web.wasm "$PIONC_BIN" build $BUILD_MODE \
      --target wasm32 \
      "$APP_DIR/packages/stillfail_web" \
      -o "$OUT/stillfail_web.wasm"
    if [ "${STILLFAIL_NO_CORE_WASM:-0}" != "1" ]; then
      wasm_job core.wasm "$PIONC_BIN" build $BUILD_MODE \
        --target wasm32 \
        "$REPO_ROOT/pion/client-core/packages/core_runtime" \
        -o "$OUT/core.wasm"
    fi
    # Match pionc's dependency cache even when each build has a fresh object cache.
    PION_GIT_CACHE="${PION_GIT_CACHE_DIR:-${PION_DEP_CACHE_DIR:-${PION_CACHE_DIR:-$HOME/.cache/pion}}/git}"
    # Where pionc keeps the pinned package $1, as it says itself: which part of its cache a checkout goes in is its own
    # to choose.
    PIN_DIRS="$("$PIONC_BIN" fetch --locked --json "$APP_DIR")"
    pin_dir() {
      printf '%s' "$PIN_DIRS" | node -e 'const name = process.argv[1]; const p = JSON.parse(require("node:fs").readFileSync(0, "utf8")).packages.find((p) => p.name === name); if (!p) { console.error(`build-stillfail.sh: pion.lock pins no ${name}`); process.exit(1); } console.log(p.dir);' "$1"
    }
    if [ -z "${INVAR_WEB_DIR:-}" ]; then
      HOST_WEB_DIR="$(pin_dir host_web)"
      INVAR_WEB_DIR="${HOST_WEB_DIR%/packages/host_web}/web"
    fi
    # The JS goes out as invar's own web build sends it (`invar web build`, invar#340): esbuild --minify for es2022,
    # each file on its own (no bundling: the files import one another by name, and app.js stays a classic script).
    put_js() {
      if [ -n "$ESBUILD_BIN" ]; then
        "$ESBUILD_BIN" "$1" --minify --target=es2022 --log-level=warning --outfile="$2"
      else
        cp -f "$1" "$2"
      fi
      chmod u+w "$2"
    }
    if [ "${STILLFAIL_NO_CORE_WASM:-0}" != "1" ]; then
      CORE_WASM_RT="${PION_WASM_RT:-}"
      if [ -z "$CORE_WASM_RT" ]; then
        PIONC_REAL="$(readlink -f "$PIONC_BIN" 2>/dev/null || printf '%s\n' "$PIONC_BIN")"
        PIONC_DIR="$(CDPATH= cd -- "$(dirname "$PIONC_REAL")" && pwd)"
        for cand in \
          "$PIONC_DIR/../share/pion/pion_wasm_rt.mjs" \
          "$PIONC_DIR/pion_wasm_rt.mjs" \
          "$PIONC_DIR/../runtime/pion_wasm_rt.mjs"
        do
          if [ -f "$cand" ]; then
            CORE_WASM_RT="$cand"
            break
          fi
        done
      fi
      if [ -z "$CORE_WASM_RT" ] || [ ! -f "$CORE_WASM_RT" ]; then
        echo "build-stillfail.sh: pion_wasm_rt.mjs not found beside $PIONC_BIN (set PION_WASM_RT or STILLFAIL_NO_CORE_WASM=1)" >&2
        exit 1
      fi
      put_js "$CORE_WASM_RT" "$OUT/pion_wasm_rt.mjs"
    fi
    for f in host.js host_webgpu.js pion_host_bridge.mjs pion_wasm_rt_web.mjs; do
      if [ ! -f "$INVAR_WEB_DIR/$f" ]; then
        echo "build-stillfail.sh: $INVAR_WEB_DIR/$f not found (set INVAR_WEB_DIR to the pinned invar checkout's web/)" >&2
        exit 1
      fi
      put_js "$INVAR_WEB_DIR/$f" "$OUT/$f"
    done
    # The service worker carries invar's SFDELTA1 decoder (web/vendor, inlined by scripts/build-sw.mjs): the pinned
    # invar's own, byte for byte. Both files must be there: a checkout that left either out fails here, never passes.
    for f in "$INVAR_WEB_DIR/wasm-delta.mjs" "$REPO_ROOT/web/vendor/invar-wasm-delta.mjs"; do
      if [ ! -f "$f" ]; then
        echo "build-stillfail.sh: $f not found (the web build holds web/vendor/invar-wasm-delta.mjs to the pinned invar's web/wasm-delta.mjs; a sparse checkout needs web/vendor)" >&2
        exit 1
      fi
    done
    if ! cmp -s "$INVAR_WEB_DIR/wasm-delta.mjs" "$REPO_ROOT/web/vendor/invar-wasm-delta.mjs"; then
      echo "build-stillfail.sh: web/vendor/invar-wasm-delta.mjs differs from the pinned invar's web/wasm-delta.mjs: run node scripts/build-sw.mjs --sync-from \"$INVAR_WEB_DIR\"" >&2
      exit 1
    fi
    for f in pion_mbcore_bridge.mjs stillfail_web.mjs words.mjs pdf_provider.mjs pdf_worker.mjs app.js; do
      put_js "$APP_DIR/web/$f" "$OUT/$f"
    done
    # ThreeP's device on the page (the Christmas recap's scene): pion-native's WebGL2 bridge of the `gpu` the lock pins,
    # whose `pion_gpu_*` imports stillfail_web.mjs attaches (GPU_WEB_DIR another checkout's packages/gpu/web).
    if [ -z "${GPU_WEB_DIR:-}" ]; then
      GPU_WEB_DIR="$(pin_dir gpu)/web"
    fi
    if [ ! -f "$GPU_WEB_DIR/pion_gpu_webgl2.mjs" ]; then
      echo "build-stillfail.sh: $GPU_WEB_DIR/pion_gpu_webgl2.mjs not found (set GPU_WEB_DIR to the pinned pion-native checkout's packages/gpu/web)" >&2
      exit 1
    fi
    put_js "$GPU_WEB_DIR/pion_gpu_webgl2.mjs" "$OUT/pion_gpu_webgl2.mjs"
    if [ -n "${PDF_WASM_DIR:-}" ] && [ -f "$PDF_WASM_DIR/pdf-worker.wasm" ]; then
      cp -f "$PDF_WASM_DIR/pdf-worker.wasm" "$OUT/pdf-worker.wasm"
      chmod u+w "$OUT/pdf-worker.wasm"
    elif [ "${STILLFAIL_NO_PDF_WASM:-0}" != "1" ]; then
      FOLIO_WORKER_REV="$(awk '/^name = "folio_worker"$/ {f=1} f && /^rev = / {gsub(/"/, "", $3); print $3; exit}' "$APP_DIR/pion.lock")"
      if [ -z "$FOLIO_WORKER_REV" ]; then
        FOLIO_WORKER_REV="$(awk '/^name = "folio_text"$/ {f=1} f && /^rev = / {gsub(/"/, "", $3); print $3; exit}' "$APP_DIR/pion.lock")"
      fi
      if [ -z "$FOLIO_WORKER_REV" ]; then
        echo "build-stillfail.sh: folio_worker revision not found in $APP_DIR/pion.lock" >&2
        exit 1
      fi
      FOLIO_WORKER_DIR="$PION_GIT_CACHE/checkouts/$FOLIO_WORKER_REV/packages/folio/worker"
      if [ ! -f "$FOLIO_WORKER_DIR/build.sh" ] && [ -f "$PION_GIT_CACHE/sparse/$FOLIO_WORKER_REV/packages/folio/worker/build.sh" ]; then
        FOLIO_WORKER_DIR="$PION_GIT_CACHE/sparse/$FOLIO_WORKER_REV/packages/folio/worker"
      fi
      if [ ! -f "$FOLIO_WORKER_DIR/build.sh" ]; then
        "$PIONC_BIN" fetch "$APP_DIR" > /dev/null
        if [ ! -f "$FOLIO_WORKER_DIR/build.sh" ] && [ -f "$PION_GIT_CACHE/sparse/$FOLIO_WORKER_REV/packages/folio/worker/build.sh" ]; then
          FOLIO_WORKER_DIR="$PION_GIT_CACHE/sparse/$FOLIO_WORKER_REV/packages/folio/worker"
        fi
      fi
      if [ ! -f "$FOLIO_WORKER_DIR/build.sh" ]; then
        echo "build-stillfail.sh: $FOLIO_WORKER_DIR/build.sh not found (set PDF_WASM_DIR or STILLFAIL_NO_PDF_WASM=1)" >&2
        exit 1
      fi
      PDF_WASM_OPT="${PION_WASM_OPT:-}"
      if [ -z "$PDF_WASM_OPT" ]; then
        if command -v wasm-opt >/dev/null 2>&1; then
          PDF_WASM_OPT="$(command -v wasm-opt)"
        elif command -v moon-wasm-opt >/dev/null 2>&1; then
          PDF_WASM_OPT="$(command -v moon-wasm-opt)"
        elif [ -x "$HOME/.moon/bin/moon-wasm-opt" ]; then
          PDF_WASM_OPT="$HOME/.moon/bin/moon-wasm-opt"
        fi
      fi
      PDF_BUILT=1
      if [ "${PION_NO_WASM_OPT:-0}" = "1" ] || [ -z "$PDF_WASM_OPT" ]; then
        wasm_job pdf-worker.wasm env PION_NO_WASM_OPT=1 \
          "$PIONC_BIN" build --release --target wasm32 --wasm-plugin \
          -o "$OUT/pdf-worker.wasm" "$FOLIO_WORKER_DIR"
      else
        wasm_job pdf-worker.wasm env PIONC="$PIONC_BIN" PION_WASM_OPT="$PDF_WASM_OPT" \
          sh "$FOLIO_WORKER_DIR/build.sh" "$OUT"
      fi
    fi
    # The page's terminals: invar's host.js fetches ghostty-vt.wasm beside itself as a terminal first opens, and
    # without it opens one that closes at once (scripts/native.ts's ghostty-vt wasm32; GHOSTTY_VT_WASM another one).
    # Fetch in parallel with the wasm32 builds when not serialized.
    GVT_WASM="${GHOSTTY_VT_WASM:-}"
    if [ -z "$GVT_WASM" ] && [ "${STILLFAIL_WEB_SERIAL:-0}" != "1" ]; then
      (
        if GVT_DIR="$(node "$REPO_ROOT/scripts/native.ts" fetch ghostty-vt wasm32)"; then
          printf '%s\n' "$GVT_DIR/bin/ghostty-vt.wasm" > "$WASM_LOGS/ghostty-vt.path"
        fi
      ) > "$WASM_LOGS/ghostty-vt.log" 2>&1 &
      GVT_PID=$!
    fi
    wasm_jobs_wait
    [ "${STILLFAIL_NO_CORE_WASM:-0}" = "1" ] || chmod u+w "$OUT/core.wasm"
    [ "$PDF_BUILT" = 0 ] || chmod u+w "$OUT/pdf-worker.wasm"
    if [ -n "$GVT_PID" ]; then
      wait "$GVT_PID" || true
      GVT_PID=""
      if [ -s "$WASM_LOGS/ghostty-vt.log" ]; then
        cat "$WASM_LOGS/ghostty-vt.log"
      fi
      if [ -f "$WASM_LOGS/ghostty-vt.path" ]; then
        IFS= read -r GVT_WASM < "$WASM_LOGS/ghostty-vt.path" || true
      fi
    elif [ -z "$GVT_WASM" ] && GVT_DIR="$(node "$REPO_ROOT/scripts/native.ts" fetch ghostty-vt wasm32)"; then
      GVT_WASM="$GVT_DIR/bin/ghostty-vt.wasm"
    fi
    if [ -n "$GVT_WASM" ] && [ -f "$GVT_WASM" ]; then
      cp -f "$GVT_WASM" "$OUT/ghostty-vt.wasm"
      chmod u+w "$OUT/ghostty-vt.wasm"
    else
      echo "build-stillfail.sh: no ghostty-vt.wasm (scripts/native.ts fetch ghostty-vt wasm32, or GHOSTTY_VT_WASM): the page opens no terminal" >&2
      case " $BUILD_MODE " in *" --release "*) exit 1 ;; esac
    fi
    cp -f "$APP_DIR/web/index.html" "$OUT/index.html"
    # The words, a file a language: the wasm carries none and the page fetches the one it says.
    node "$APP_DIR/scripts/web-words.mjs" "$OUT"
    JS_HOW="as is"
    [ -z "$ESBUILD_BIN" ] || JS_HOW="minified"
    CORE_WASM_MSG=""
    [ "${STILLFAIL_NO_CORE_WASM:-0}" = "1" ] || CORE_WASM_MSG="core.wasm + pion_wasm_rt.mjs + "
    echo "Built pure-Pion web bundle: $OUT (stillfail_web.wasm + ${CORE_WASM_MSG}ghostty-vt.wasm + Invar host.js/host_webgpu.js/pion_host_bridge.mjs/pion_wasm_rt_web.mjs + pion_mbcore_bridge.mjs/stillfail_web.mjs/pion_gpu_webgl2.mjs/pdf_provider.mjs/pdf_worker.mjs/app.js/index.html; JS $JS_HOW)"
    ;;

  *)
    usage
    ;;
esac
