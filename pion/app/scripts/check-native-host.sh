#!/bin/sh
# Native build gate for `pion/app/packages/stillfail_host` on Android arm64 and Windows x64 / ARM64: builds the staticlib
# with `build-stillfail.sh`, checks the host / core / JNI symbols it must define, and links it whole (with a
# target-built `libpionrt`, a stand-in `sf_shell_*` and the platform's system libraries) so that no symbol is left
# unresolved.
#
# Usage:
#   sh pion/app/scripts/check-native-host.sh <android|windows> [out_dir]
#   sh pion/app/scripts/check-native-host.sh shell-stub <out.c>   (the stand-in shell alone, for another job's link)
#
# Environment:
#   PIONC          pionc (as build-stillfail.sh)
#   PION_RT_SRC    pion_rt.c to build the target's libpionrt from (default: <pionc>/../share/pion/runtime/pion_rt.c)
#   android: ANDROID_NDK_HOME / ANDROID_NDK_LATEST_HOME / ANDROID_NDK_ROOT (or an NDK under ~/Library/Android/sdk/ndk)
#   windows: STILLFAIL_WIN_ARCH x64 (default) or arm64; CC / CXX clang for x86_64-pc-windows-msvc, or aarch64-pc-windows-msvc
#            for arm64 (Windows SDK + MSVC headers and that machine's libraries; default clang / clang++)
set -eu

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname "$0")" && pwd)"
APP_DIR="$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$APP_DIR/../.." && pwd)"

# The ABI of the Rust shell (`client/shell/src/ffi.rs`) as the host calls it, answering nothing.
write_shell_stub() {
  cat > "$1" << 'STUB'
#include <stddef.h>
#include <stdint.h>
void *sf_shell_start(const char *d, void (*c)(void *, uint64_t, const uint8_t *, size_t, const uint8_t *, size_t), void *x) { (void)d; (void)c; (void)x; return NULL; }
void sf_shell_stop(void *s) { (void)s; }
void sf_shell_set_say(const void *s, void (*f)(void *, const uint8_t *, size_t, const uint8_t *, size_t), void *x) { (void)s; (void)f; (void)x; }
void sf_shell_set_media(const void *s, uint8_t (*f)(void *, uint64_t, uint8_t, uint8_t, uint64_t, uint64_t, const uint8_t *, size_t), void *x) { (void)s; (void)f; (void)x; }
void sf_shell_call(const void *s, uint64_t i, const uint8_t *o, size_t ol, const uint8_t *j, size_t jl, const uint8_t *b, size_t bl) { (void)s; (void)i; (void)o; (void)ol; (void)j; (void)jl; (void)b; (void)bl; }
uint8_t *sf_shell_call_sync(const void *s, const uint8_t *o, size_t ol, const uint8_t *j, size_t jl, size_t *out) { (void)s; (void)o; (void)ol; (void)j; (void)jl; if (out) *out = 0; return NULL; }
uint8_t sf_shell_screen_ack(const void *s, uint64_t c, double t) { (void)s; (void)c; (void)t; return 0; }
uint8_t sf_shell_screen_ack_wait(const void *s, uint64_t c, double t, uint32_t w) { (void)s; (void)c; (void)t; (void)w; return 0; }
uint8_t sf_shell_screen_input(const void *s, uint64_t c, const uint8_t *j, size_t l) { (void)s; (void)c; (void)j; (void)l; return 0; }
void sf_shell_set_waiting(const void *s, const int64_t *w) { (void)s; (void)w; }
void sf_free(uint8_t *p, size_t l) { (void)p; (void)l; }
/* (the bundled SQLite `libstillfail_shell` exports as `sf_sqlite3_*`: `sql_native`'s `station_sqlite.c` calls these in the app) */
typedef struct sqlite3 sqlite3;
typedef struct sqlite3_stmt sqlite3_stmt;
typedef struct sqlite3_backup sqlite3_backup;
int sf_sqlite3_open_v2(const char *filename, sqlite3 **db, int flags, const char *vfs) { (void)filename; (void)db; (void)flags; (void)vfs; return 1; }
int sf_sqlite3_close_v2(sqlite3 *db) { (void)db; return 1; }
int sf_sqlite3_busy_timeout(sqlite3 *db, int ms) { (void)db; (void)ms; return 1; }
int sf_sqlite3_exec(sqlite3 *db, const char *sql, void *callback, void *arg, char **errmsg) { (void)db; (void)sql; (void)callback; (void)arg; (void)errmsg; return 1; }
const char *sf_sqlite3_errmsg(sqlite3 *db) { (void)db; return NULL; }
int sf_sqlite3_errcode(sqlite3 *db) { (void)db; return 1; }
const char *sf_sqlite3_errstr(int rc) { (void)rc; return NULL; }
int sf_sqlite3_changes(sqlite3 *db) { (void)db; return 1; }
int64_t sf_sqlite3_total_changes64(sqlite3 *db) { (void)db; return 1; }
int sf_sqlite3_get_autocommit(sqlite3 *db) { (void)db; return 1; }
int sf_sqlite3_wal_checkpoint_v2(sqlite3 *db, const char *zDb, int eMode, int *pnLog, int *pnCkpt) { (void)db; (void)zDb; (void)eMode; (void)pnLog; (void)pnCkpt; return 1; }
sqlite3_backup *sf_sqlite3_backup_init(sqlite3 *dst, const char *dst_name, sqlite3 *src, const char *src_name) { (void)dst; (void)dst_name; (void)src; (void)src_name; return NULL; }
int sf_sqlite3_backup_step(sqlite3_backup *b, int pages) { (void)b; (void)pages; return 1; }
int sf_sqlite3_backup_finish(sqlite3_backup *b) { (void)b; return 1; }
int sf_sqlite3_prepare_v2(sqlite3 *db, const char *sql, int bytes, sqlite3_stmt **stmt, const char **tail) { (void)db; (void)sql; (void)bytes; (void)stmt; (void)tail; return 1; }
int sf_sqlite3_finalize(sqlite3_stmt *stmt) { (void)stmt; return 1; }
int sf_sqlite3_reset(sqlite3_stmt *stmt) { (void)stmt; return 1; }
int sf_sqlite3_clear_bindings(sqlite3_stmt *stmt) { (void)stmt; return 1; }
int sf_sqlite3_step(sqlite3_stmt *stmt) { (void)stmt; return 1; }
int sf_sqlite3_stmt_readonly(sqlite3_stmt *stmt) { (void)stmt; return 1; }
int sf_sqlite3_stmt_status(sqlite3_stmt *stmt, int op, int resetFlg) { (void)stmt; (void)op; (void)resetFlg; return 1; }
void sf_sqlite3_progress_handler(sqlite3 *db, int n, int (*cb)(void *), void *arg) { (void)db; (void)n; (void)cb; (void)arg; }
int sf_sqlite3_busy_handler(sqlite3 *db, int (*cb)(void *, int), void *arg) { (void)db; (void)cb; (void)arg; return 1; }
int sf_sqlite3_db_status(sqlite3 *db, int op, int *cur, int *hiwtr, int resetFlg) { (void)db; (void)op; (void)cur; (void)hiwtr; (void)resetFlg; return 1; }
int sf_sqlite3_bind_parameter_count(sqlite3_stmt *stmt) { (void)stmt; return 1; }
int sf_sqlite3_bind_null(sqlite3_stmt *stmt, int i) { (void)stmt; (void)i; return 1; }
int sf_sqlite3_bind_int64(sqlite3_stmt *stmt, int i, int64_t v) { (void)stmt; (void)i; (void)v; return 1; }
int sf_sqlite3_bind_double(sqlite3_stmt *stmt, int i, double v) { (void)stmt; (void)i; (void)v; return 1; }
int sf_sqlite3_bind_text(sqlite3_stmt *stmt, int i, const char *v, int n, void (*destructor)(void *)) { (void)stmt; (void)i; (void)v; (void)n; (void)destructor; return 1; }
int sf_sqlite3_bind_blob(sqlite3_stmt *stmt, int i, const void *v, int n, void (*destructor)(void *)) { (void)stmt; (void)i; (void)v; (void)n; (void)destructor; return 1; }
int sf_sqlite3_column_count(sqlite3_stmt *stmt) { (void)stmt; return 1; }
const char *sf_sqlite3_column_name(sqlite3_stmt *stmt, int i) { (void)stmt; (void)i; return NULL; }
int sf_sqlite3_column_type(sqlite3_stmt *stmt, int i) { (void)stmt; (void)i; return 1; }
int64_t sf_sqlite3_column_int64(sqlite3_stmt *stmt, int i) { (void)stmt; (void)i; return 1; }
double sf_sqlite3_column_double(sqlite3_stmt *stmt, int i) { (void)stmt; (void)i; return 1; }
const unsigned char *sf_sqlite3_column_text(sqlite3_stmt *stmt, int i) { (void)stmt; (void)i; return NULL; }
const void *sf_sqlite3_column_blob(sqlite3_stmt *stmt, int i) { (void)stmt; (void)i; return NULL; }
int sf_sqlite3_column_bytes(sqlite3_stmt *stmt, int i) { (void)stmt; (void)i; return 1; }
int sf_sqlite3_libversion_number(void) { return 1; }
void *sf_sqlite3_vfs_find(const char *name) { (void)name; return NULL; }
void *sf_sqlite3_wal_hook(sqlite3 *db, int (*cb)(void *, sqlite3 *, const char *, int), void *arg) { (void)db; (void)cb; (void)arg; return NULL; }
STUB
}

[ "$#" -ge 1 ] || { echo "usage: $0 <android|windows> [out_dir] | shell-stub <out.c>" >&2; exit 2; }
PLATFORM="$1"
if [ "$PLATFORM" = shell-stub ]; then
  [ "$#" -eq 2 ] || { echo "usage: $0 shell-stub <out.c>" >&2; exit 2; }
  write_shell_stub "$2"
  exit 0
fi
OUT_DIR="${2:-$APP_DIR/out/native-$PLATFORM}"
mkdir -p "$OUT_DIR"
OUT_DIR="$(CDPATH='' cd -- "$OUT_DIR" && pwd)"

PIONC_BIN="${PIONC:-$(command -v pionc)}"
export PIONC="$PIONC_BIN"
RT_SRC="${PION_RT_SRC:-$(dirname "$PIONC_BIN")/../share/pion/runtime/pion_rt.c}"
[ -f "$RT_SRC" ] || { echo "check-native-host.sh: pion_rt.c not found at $RT_SRC (set PION_RT_SRC)" >&2; exit 1; }

# The voice input's readers are detached: a stop only moves their generation on, so the UI's thread that tells it never
# waits on the device (a join, or an endless wait, there holds a frame for as long as the microphone takes).
NATIVE="$APP_DIR/packages/stillfail_host/native"
if grep -nE 'pthread_join|INFINITE' "$NATIVE/stillfail_speech_linux.c" "$NATIVE/stillfail_speech_win.c"; then
  echo "check-native-host.sh: a speech reader waited for on the thread that stops it (leave it detached)" >&2
  exit 1
fi

# check_syms <nm> <archive> <symbol>...: each symbol is defined (and global) in the archive.
check_syms() {
  nm_bin="$1"
  lib="$2"
  shift 2
  [ -f "$lib" ] || { echo "check-native-host.sh: $lib not found" >&2; exit 1; }
  out="$("$nm_bin" -g --defined-only "$lib" 2>/dev/null | awk -v want="$*" '
    BEGIN { n = split(want, req, " ") }
    NF >= 2 && $0 !~ /:$/ {
      s = $NF
      sub(/\r$/, "", s)
      if (s != "") def[s] = 1
    }
    END {
      missing = ""
      for (i = 1; i <= n; i++) {
        if (!(req[i] in def)) missing = missing " " req[i]
      }
      if (missing != "") {
        print "MISSING" missing
        exit 1
      }
      total = 0
      for (k in def) total++
      print total
    }
  ')" || {
    if [ -n "$out" ]; then
      echo "check-native-host.sh: $lib lacks:${out#MISSING}" >&2
    else
      echo "check-native-host.sh: failed to inspect symbols in $lib" >&2
    fi
    exit 1
  }
  echo "OK: $# symbols defined in $(basename "$lib") ($out global)"
}

size_of() {
  wc -c < "$1" | tr -d ' '
}

case "$PLATFORM" in
  android)
    NDK="${ANDROID_NDK_HOME:-${ANDROID_NDK_LATEST_HOME:-${ANDROID_NDK_ROOT:-}}}"
    if [ -z "$NDK" ]; then
      for cand in "$HOME/Library/Android/sdk/ndk"/* "$HOME/Android/Sdk/ndk"/*; do
        [ -d "$cand/toolchains/llvm/prebuilt" ] && NDK="$cand"
      done
    fi
    [ -n "$NDK" ] || { echo "check-native-host.sh: no Android NDK (set ANDROID_NDK_HOME)" >&2; exit 1; }
    export ANDROID_NDK_HOME="$NDK"
    BIN=""
    for cand in "$NDK/toolchains/llvm/prebuilt"/*/bin; do
      if [ -d "$cand" ]; then BIN="$cand"; break; fi
    done
    [ -n "$BIN" ] || { echo "check-native-host.sh: no LLVM bin directory under $NDK" >&2; exit 1; }
    NDK_CC="$BIN/aarch64-linux-android24-clang"
    LIB="$OUT_DIR/libstillfail_android_arm64.a"

    # Compile pion_rt.o + libpionrt.a, the stand-in shell, and the three -Werror C checks in parallel
    # beside build-stillfail.sh android so they do not add serial latency after the Pion build finishes.
    write_shell_stub "$OUT_DIR/sf_shell_stub.c"
    WARN="$OUT_DIR/warn"
    mkdir -p "$WARN"
    SH="$APP_DIR/packages/stillfail_host/native"
    RT_DIR="$(dirname "$RT_SRC")"
    RT_COMPILE_SRC="$RT_SRC"
    RT_INC_FLAG=""
    if [ -f "$RT_DIR/pion_budget_stub.c" ]; then
      printf '#include "pion_rt.c"\n#include "pion_budget_stub.c"\n' > "$OUT_DIR/pion_rt_unit.c"
      RT_COMPILE_SRC="$OUT_DIR/pion_rt_unit.c"
      RT_INC_FLAG="-I$RT_DIR"
    fi
    (
      set -eu
      "$NDK_CC" -O2 -fPIC -DPION_RT_WITH_MATH ${RT_INC_FLAG:+"$RT_INC_FLAG"} -c "$RT_COMPILE_SRC" -o "$OUT_DIR/pion_rt.o"
      "$BIN/llvm-ar" rcs "$OUT_DIR/libpionrt.a" "$OUT_DIR/pion_rt.o"
      "$NDK_CC" -O2 -fPIC -shared -o "$OUT_DIR/libstillfail_shell.so" "$OUT_DIR/sf_shell_stub.c"
      for src in "$SH/stillfail_host_android.c" "$SH/stillfail_host_glue.c" "$SH/stillfail_speech_android.c"; do
        "$NDK_CC" -std=c11 -O2 -fPIC -Wall -Wextra -Werror -DPION_CORE_IN_PION_APP -I"$REPO_ROOT/pion/client-core/packages/core_abi/native" \
          -I"$APP_DIR/native" -I"$APP_DIR/packages/core/native" -c "$src" -o "$WARN/$(basename "$src" .c).o"
      done
    ) > "$OUT_DIR/android_aux.log" 2>&1 &
    PID_AUX=$!
    trap 'kill "$PID_AUX" 2>/dev/null || true' INT TERM

    RC_BUILD=0
    sh "$SCRIPT_DIR/build-stillfail.sh" android "$LIB" || RC_BUILD=$?
    RC_SYM=0
    if [ "$RC_BUILD" -eq 0 ]; then
      check_syms "$BIN/llvm-nm" "$LIB" \
        invar_main stillfail_pion_main JNI_OnLoad Java_dev_invar_Native_start \
        Java_dev_mbui_CoreHost_startAlone Java_dev_mbui_CoreHost_startAloneHidden Java_dev_mbui_CoreHost_setHostVisible Java_dev_mbui_CoreHost_stopAlone Java_dev_mbui_CoreHost_acquireAlone Java_dev_mbui_CoreHost_releaseAlone Java_dev_mbui_CoreHost_running \
        Java_dev_mbui_AdbCore_send stillfail_host_android_core_start stillfail_host_android_core_send stillfail_host_android_core_stop \
        pion_stillfail_host_attach stillfail_host_android_init stillfail_host_android_data_dir \
        pion_sf_android_tell pion_sf_android_detail pion_core_runtime_start pion_core_secure_get pion_core_secure_take pion_core_secure_android_use \
        mb_core_start mb_core_send mb_core_stop mb_core_screen_ack mb_core_screen_ack_wait mb_core_route_media \
        mb_post mb_host_run mb_host_web_auth mb_host_web_auth_take_pending mb_host_app_scheme mb_stream_route_take mb_stream_route_acks mb_stream_route_acks_wait \
        bsh_start bsh_random || RC_SYM=$?
    fi
    RC_AUX=0
    wait "$PID_AUX" || RC_AUX=$?
    trap - INT TERM
    cat "$OUT_DIR/android_aux.log"
    [ "$RC_BUILD" -eq 0 ] || exit "$RC_BUILD"
    [ "$RC_SYM" -eq 0 ] || exit "$RC_SYM"
    [ "$RC_AUX" -eq 0 ] || exit "$RC_AUX"
    # QBE addresses Pion's own globals PC-relatively, so the app's JNI library binds its own definitions
    # (`-Bsymbolic`) instead of leaving them preemptible.
    INIT_SYM="$(sh "$SCRIPT_DIR/core-init-sym.sh" "$BIN/llvm-nm" "$LIB")"
    "$NDK_CC" -shared -o "$OUT_DIR/libstillfail.so" "$INIT_SYM" \
      -Wl,-Bsymbolic -Wl,--no-undefined -Wl,--gc-sections \
      -Wl,--whole-archive "$LIB" -Wl,--no-whole-archive "$OUT_DIR/libpionrt.a" \
      -L"$OUT_DIR" -lstillfail_shell -lEGL -lGLESv3 -landroid -llog -ljnigraphics -ldl -lz -lm
    "$BIN/llvm-nm" -D --defined-only "$OUT_DIR/libstillfail.so" | awk '{print $NF}' > "$OUT_DIR/dynsym.txt"
    for sym in JNI_OnLoad Java_dev_invar_Native_start invar_main Java_dev_mbui_CoreHost_startAlone \
      Java_dev_mbui_CoreHost_startAloneHidden Java_dev_mbui_CoreHost_setHostVisible Java_dev_mbui_CoreHost_stopAlone Java_dev_mbui_CoreHost_acquireAlone \
      Java_dev_mbui_CoreHost_releaseAlone Java_dev_mbui_CoreHost_running Java_dev_mbui_AdbCore_send; do
      grep -qx "$sym" "$OUT_DIR/dynsym.txt" || { echo "check-native-host.sh: libstillfail.so does not export $sym" >&2; exit 1; }
    done
    "$BIN/llvm-strip" -o "$OUT_DIR/libstillfail.stripped.so" "$OUT_DIR/libstillfail.so"
    echo "OK: Android arm64 staticlib $(size_of "$LIB") B; JNI library linked with no undefined symbols:" \
      "$(size_of "$OUT_DIR/libstillfail.so") B ($(size_of "$OUT_DIR/libstillfail.stripped.so") B stripped)"
    ;;

  windows)
    export CC="${CC:-clang}"
    export CXX="${CXX:-clang++}"
    case "${STILLFAIL_WIN_ARCH:-x64}" in
      x64) WIN_ARCH=x64 WIN_TRIPLE=x86_64 ;;
      arm64) WIN_ARCH=arm64 WIN_TRIPLE=aarch64 ;;
      *) echo "check-native-host.sh: STILLFAIL_WIN_ARCH is x64 or arm64, not $STILLFAIL_WIN_ARCH" >&2; exit 2 ;;
    esac
    case "$("$CC" -dumpmachine | tr -d '\r')" in
      "$WIN_TRIPLE"-*-windows-msvc) ;;
      *) echo "check-native-host.sh: $CC targets $("$CC" -dumpmachine | tr -d '\r'), not $WIN_TRIPLE-pc-windows-msvc" >&2; exit 1 ;;
    esac
    # invar's Windows host includes WebView2's SDK from its own checkout (packages/host/tools/fetch-webview2.sh).
    # Fast-path when the locked host checkout already has WebView2LoaderStatic.lib in the pion cache so Windows
    # runners avoid spawning `pionc fetch` + python3 + `fetch-webview2.sh` on every warm run.
    HOST_DIR=""
    WV2_LIB=""
    host_loc="$(awk '
      function flush() { if (n == "host" && r != "") { print r "\t" s; found = 1; exit } n = r = s = "" }
      /^\[\[/ { flush(); next }
      /^name = / { n = $3; gsub(/"/, "", n) }
      /^rev = / { r = $3; gsub(/"/, "", r) }
      /^subdir = / { s = $3; gsub(/"/, "", s) }
      END { if (!found) flush() }
    ' "$APP_DIR/pion.lock" 2>/dev/null | tr -d '\r' || true)"
    if [ -n "$host_loc" ]; then
      host_rev="$(printf '%s\n' "$host_loc" | cut -f1)"
      host_sub="$(printf '%s\n' "$host_loc" | cut -f2)"
      cand="${PION_CACHE_DIR:-$HOME/.cache/pion}/git/checkouts/$host_rev${host_sub:+/$host_sub}"
      for f in "$cand"/native/webview2/*/build/native/"$WIN_ARCH"/WebView2LoaderStatic.lib; do
        if [ -f "$f" ]; then
          HOST_DIR="$cand"
          WV2_LIB="$f"
          break
        fi
      done
    fi
    if [ -z "$WV2_LIB" ]; then
      HOST_DIR="$(cd "$REPO_ROOT" && "$PIONC_BIN" fetch pion/app | python3 -c '
import json, sys
print(next(p["dir"] for p in json.load(sys.stdin)["packages"] if p["name"] == "host"))')"
      sh "$HOST_DIR/tools/fetch-webview2.sh"
      for f in "$HOST_DIR"/native/webview2/*/build/native/"$WIN_ARCH"/WebView2LoaderStatic.lib; do
        if [ -f "$f" ]; then
          WV2_LIB="$f"
          break
        fi
      done
      [ -n "$WV2_LIB" ] || { echo "check-native-host.sh: WebView2LoaderStatic.lib ($WIN_ARCH) not found under $HOST_DIR/native/webview2" >&2; exit 1; }
    fi
    LIB="$OUT_DIR/libstillfail_win_$WIN_ARCH.a"

    # Link-only symbol gate (never executed): skip -O2 optimization on the runtime and no-op stub and compile
    # both beside build-stillfail.sh so slow Windows runners do not spend ~15-20 s serially before lld-link.
    # When exporting prebuilt outputs for release reuse (STILLFAIL_EXPORT_PREBUILT_DIR), compile pion_rt.c with
    # -O3 so the exported pion_rt.obj matches link-stillfail.sh's release runtime optimization.
    RT_FLAGS="${PION_RT_CFLAGS:--O0}"
    if [ -n "${STILLFAIL_EXPORT_PREBUILT_DIR:-}" ]; then
      RT_FLAGS="${PION_RT_CFLAGS:-} -O3"
    fi
    RT_DIR="$(dirname "$RT_SRC")"
    RT_COMPILE_SRC="$RT_SRC"
    RT_INC_FLAG=""
    if [ -f "$RT_DIR/pion_budget_stub.c" ]; then
      printf '#include "pion_rt.c"\n#include "pion_budget_stub.c"\n' > "$OUT_DIR/pion_rt_unit.c"
      RT_COMPILE_SRC="$OUT_DIR/pion_rt_unit.c"
      RT_INC_DIR="$RT_DIR"
      ! command -v cygpath > /dev/null 2>&1 || RT_INC_DIR="$(cygpath -m "$RT_INC_DIR")"
      RT_INC_FLAG="-I$RT_INC_DIR"
    fi
    write_shell_stub "$OUT_DIR/sf_shell_stub.c"
    (
      # shellcheck disable=SC2086 # RT_FLAGS may hold multiple compiler flags
      "$CC" $RT_FLAGS -DPION_RT_WITH_MATH ${RT_INC_FLAG:+"$RT_INC_FLAG"} -c "$RT_COMPILE_SRC" -o "$OUT_DIR/pion_rt.obj"
      "$CC" -O0 -c "$OUT_DIR/sf_shell_stub.c" -o "$OUT_DIR/sf_shell_stub.obj"
    ) > "$OUT_DIR/rt_compile.log" 2>&1 &
    PID_RT=$!
    trap 'kill "$PID_RT" 2>/dev/null || true' INT TERM

    RC_BUILD=0
    if [ "${STILLFAIL_WIN_DIAG:-}" = 1 ]; then
      diag="$(cygpath -m "$OUT_DIR/compile.json")"
      echo "Phase Windows $WIN_ARCH staticlib start"
      PION_DIAG_COMPILE="$diag" sh "$SCRIPT_DIR/build-stillfail.sh" windows "$LIB" || RC_BUILD=$?
      echo "Phase Windows $WIN_ARCH staticlib end rc=$RC_BUILD"
      if [ -f "$diag" ]; then
        python -c '
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    report = json.load(f)
phases = report["critical_path"]
print("Windows staticlib (ms):", "wall=" + str(report["wall_ms"]),
      *(name + "=" + str((phases.get(name) or {}).get("ms", "n/a"))
        for name in ("ws_load", "workspace_objects", "ws_cstub_finish", "link")))
' "$diag" || true
      fi
    else
      sh "$SCRIPT_DIR/build-stillfail.sh" windows "$LIB" || RC_BUILD=$?
    fi
    # Verify exported symbols in parallel with waiting for pion_rt.c and running lld-link / llvm-readobj;
    # lld-link and hard-link export only read $LIB. Keep EXIT trap fail-closed so syms.log is always reaped and printed.
    PID_SYM=""
    rm -f "$OUT_DIR/syms.log"
    if [ "$RC_BUILD" -eq 0 ]; then
      (
        check_syms llvm-nm "$LIB" \
          main pion_stillfail_host_attach pion_sf_win_tell pion_core_runtime_start pion_core_secure_get pion_core_secure_take \
          mb_core_start mb_core_send mb_core_stop mb_core_screen_ack mb_core_screen_ack_wait mb_core_route_media \
          mb_post mb_host_run mb_stream_route_take mb_stream_route_acks mb_stream_route_acks_wait \
          stillfail_host_station_win_init invar_host_app_calls_utf8 bsh_start bsh_random
      ) > "$OUT_DIR/syms.log" 2>&1 &
      PID_SYM=$!
      trap '[ -z "${PID_RT:-}" ] || kill "$PID_RT" 2>/dev/null || true; [ -z "${PID_SYM:-}" ] || kill "$PID_SYM" 2>/dev/null || true' INT TERM
      trap '_rc=$?; if [ -n "${PID_SYM:-}" ]; then wait "$PID_SYM" 2>/dev/null || true; PID_SYM=""; cat "$OUT_DIR/syms.log" 2>/dev/null || true; fi; exit "$_rc"' EXIT
    fi
    RC_RT=0
    wait "$PID_RT" || RC_RT=$?
    PID_RT=""
    cat "$OUT_DIR/rt_compile.log"
    [ "$RC_BUILD" -eq 0 ] || exit "$RC_BUILD"
    [ "$RC_RT" -eq 0 ] || exit "$RC_RT"
    echo "Phase Windows $WIN_ARCH link start"
    # `main` comes from the archive; lld-link pulls the rest by reference and fails on any unresolved symbol. (Never
    # run, so no identical-code folding: /OPT:NOICF spares lld-link that pass over the whole program.)
    # The system's libraries are what the packages' `[link.windows]` name, as the shipped app's link takes them
    # (link-stillfail.sh's sys-args.txt), never a list kept here. When STILLFAIL_EXPORT_PREBUILT_DIR is set (PR /
    # merge_group) the archive and the runtime are exported beside them (hard-linked when on the same volume), and this
    # one lld-link takes them from there, so it checks the exported directory too.
    LINK_DIR="${STILLFAIL_EXPORT_PREBUILT_DIR:-$OUT_DIR/link}"
    mkdir -p "$LINK_DIR"
    ln -f "$LIB" "$LINK_DIR/libstillfail_win_$WIN_ARCH.a" 2>/dev/null ||
      cp -f "$LIB" "$LINK_DIR/libstillfail_win_$WIN_ARCH.a"
    ln -f "$OUT_DIR/pion_rt.obj" "$LINK_DIR/pion_rt.obj" 2>/dev/null ||
      cp -f "$OUT_DIR/pion_rt.obj" "$LINK_DIR/pion_rt.obj"
    sh "$SCRIPT_DIR/link-stillfail.sh" --export-prebuilt-meta windows "$LINK_DIR"
    PREBUILT_DIR_WIN="$LINK_DIR"
    ! command -v cygpath > /dev/null 2>&1 || PREBUILT_DIR_WIN="$(cygpath -m "$PREBUILT_DIR_WIN")"
    PY_BIN="$(command -v python3 || command -v python)"
    "$PY_BIN" -c '
import os, subprocess, sys
cxx, out_exe, prebuilt_dir, lib_name, stub_obj = sys.argv[1:6]
args = [cxx, "-fuse-ld=lld", "-o", out_exe,
        prebuilt_dir + "/pion_rt.obj",
        prebuilt_dir + "/" + lib_name,
        stub_obj]
with open(os.path.join(prebuilt_dir, "sys-args.txt"), encoding="utf-8") as f:
    for raw in f:
        line = raw.strip()
        if not line:
            continue
        if line.startswith("-L") and "@PREBUILT_DIR@" in line:
            p = line.replace("@PREBUILT_DIR@", prebuilt_dir)
            if not os.path.isdir(p[2:]):
                sys.exit("check-native-host.sh: prebuilt search_path missing: " + p[2:])
            args.append(p)
        elif "@PREBUILT_DIR@" in line:
            p = line.replace("@PREBUILT_DIR@", prebuilt_dir)
            if not os.path.isfile(p):
                sys.exit("check-native-host.sh: prebuilt object missing: " + p)
            args.append(p)
        else:
            args.append(line)
args.extend(["-Wl,/STACK:16777216", "-Wl,/OPT:NOICF"])
rc = subprocess.call(args)
if rc != 0:
    sys.exit(rc)
' "$CXX" "$OUT_DIR/stillfail.exe" "$PREBUILT_DIR_WIN" "libstillfail_win_$WIN_ARCH.a" "$OUT_DIR/sf_shell_stub.obj"
    # (the program is the machine's asked for: an x64 object or library linked in would have failed above)
    llvm-readobj --file-headers "$OUT_DIR/stillfail.exe" | tr -d '\r' | grep -E '^ *Machine: ' | tee "$OUT_DIR/machine.txt"
    grep -qi "IMAGE_FILE_MACHINE_$(echo "$WIN_ARCH" | sed 's/x64/AMD64/' | tr '[:lower:]' '[:upper:]')" "$OUT_DIR/machine.txt" ||
      { echo "check-native-host.sh: stillfail.exe is not $WIN_ARCH" >&2; exit 1; }
    RC_SYM=0
    wait "$PID_SYM" || RC_SYM=$?
    PID_SYM=""
    trap - INT TERM EXIT
    cat "$OUT_DIR/syms.log"
    [ "$RC_SYM" -eq 0 ] || exit "$RC_SYM"
    echo "OK: Windows $WIN_ARCH staticlib $(size_of "$LIB") B; stillfail.exe linked with no unresolved symbols: $(size_of "$OUT_DIR/stillfail.exe") B"
    if [ -n "${STILLFAIL_EXPORT_PREBUILT_DIR:-}" ]; then
      echo "OK: exported and lld-link verified Windows $WIN_ARCH prebuilt host artifacts in $STILLFAIL_EXPORT_PREBUILT_DIR"
    fi
    ;;

  *)
    echo "usage: $0 <android|windows> [out_dir]" >&2
    exit 2
    ;;
esac
