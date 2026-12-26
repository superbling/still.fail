#!/bin/bash
# The Android APK (scripts/android.sh build): the pure-Pion UI on the pure-Pion core (packages/stillfail_host,
# STILLFAIL_CORE=pion: no Hermes, fbjni or core.hbc), with the identity and variants of android/apk.json, into
# out/pion-ui/android/app-$VARIANT.apk.
#
# The UI's host is invar's (invar/packages/host's android_host.c, at pion/app's pinned rev): its Java is invar's
# (dev.invar.*, its android/app/src/main/java and jzlib). still.fail's own Java (android/app/src/main/java: StillfailApp,
# CoreHost, Reports, Crashes, BarTiming, Push, Adb*, ...) stays in its own package, dev.mbui, as in the MoonBit app's APK, and
# reaches invar's host through its public API (dev.invar.Host, MainActivity, Native, Natives, NativeViews, Notices,
# Keeps, Picks, Loopback): each file built with `import dev.invar.*;` after its package line, CoreHost loading the JNI
# library invar's Native loads (libinvar_android.so, where the MoonBit app's was libmbui.so); nothing else of it changed. So an
# installed APK of the MoonBit app's updates to this one in place: its classes, keys, files, Keystore aliases and preferences the
# app's as before. The JNI library is the UI's library, the Pion core, Pion's runtime and
# packages/stillfail_host/native/stillfail_host_android.c (still.fail's dev.mbui.CoreHost natives), linked by
# pion/app/scripts/link-stillfail.sh android against the Rust shell (libstillfail_shell.so), beside it. The APK is packed by platform/apk (pion/tools/apptools' apk) from
# out/pion-ui/android/apk.json: android/apk.json with invar's namespace (R in dev.invar, which the app's Java sees
# through its import), these Java sources and resources (invar's first, then the MoonBit app's and this app's over them), the app's
# manifest with its components named whole (still.fail's dev.mbui.*, the host's dev.invar.*; each of the host's
# activities under its old name too, dev.mbui.<name>, an <activity-alias> carrying its intent filters, so the launcher's
# icon, links and shares an installed app had keep reaching it) and its meta-data under the names invar's MainActivity
# reads (dev.invar.*), and R8 rules keeping dev.invar.** beside dev.mbui.**. Repacked by the app's Delta (dev.mbui.Delta)
# (scripts/apk), the deflater installed apps apply deltas with and invar's the same, so a release's deltas to it apply.
#
#   STILLFAIL_CORE  pion alone (the default; anything else refused)
#   VARIANT  android/apk.json's variant (default debug); INVAR_BUILD its number (default 1)
#   STILLFAIL_SYMBOLS=<file>: libinvar_android.so's function symbols written there, as the MoonBit app's scripts/android.sh writes
#            libmbui.so's (still.fail's release keeps them: scripts/crash-symbols.ts)
#   PIONC, PION_RT_SRC, ANDROID_NDK_HOME: as pion/app/scripts/link-stillfail.sh takes them
#   ANDROID_PION_SAVE_JNI / ANDROID_PION_PREBUILT_JNI: save or reuse the checked libraries and runtime
#            between the two brands of the same release job. Never take a manifest from another build.
#   ANDROID_PION_STAGE_ONLY=1: stage Java, res-invar, proguard-rules.pro, AndroidManifest.xml, apk.json and apk.lock
#            into $ANDROID_PION_OUT (default out/pion-ui/android) without NDK, native linking, or platform/apk
#            (used by scripts/check-android-java.py so the PR compile gate shares this exact staging logic).
set -e
D="$(cd "$(dirname "$0")" && pwd)"
. "$D/env.sh"
if [ -n "${ANDROID_PION_APP_DIR:-}" ]; then
  A="$(cd "$ANDROID_PION_APP_DIR" && pwd)"
fi
cd "$A"
export VARIANT=${VARIANT:-debug}
export STILLFAIL_CORE=${STILLFAIL_CORE:-pion}
STAGE_ONLY=${ANDROID_PION_STAGE_ONLY:-0}
[ "$STILLFAIL_CORE" = pion ] || { echo "android-pion.sh: STILLFAIL_CORE must be pion, not $STILLFAIL_CORE" >&2; exit 2; }
if [ "$STAGE_ONLY" != 1 ]; then
  SDK=${ANDROID_HOME:-$HOME/Library/Android/sdk}
  NDK=${ANDROID_NDK_HOME:-${ANDROID_NDK_LATEST_HOME:-$SDK/ndk/28.2.13676358}}
  [ -d "$NDK" ] || NDK=$(ls -d "$SDK"/ndk/* 2>/dev/null | sort -V | tail -1)
  [ -d "$NDK" ] || { echo "android-pion.sh: no Android NDK (ANDROID_NDK_HOME)" >&2; exit 1; }
  export ANDROID_NDK_HOME=$NDK ANDROID_HOME=$SDK
  HOST_TAG=$([ "$(uname)" = Darwin ] && echo darwin-x86_64 || echo linux-x86_64)
  CC="$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin/aarch64-linux-android30-clang"
  [ -z "${JAVA_HOME:-}" ] && [ -x /usr/libexec/java_home ] && export JAVA_HOME=$(/usr/libexec/java_home -v 20 2>/dev/null || /usr/libexec/java_home)
fi
size() { wc -c < "$1" | tr -d ' '; }
now() { node -p "Date.now() / 1000"; }
secs() { node -p "($2 - $1).toFixed(1)"; }

OUT=${ANDROID_PION_OUT:-$A/out/pion-ui/android}
apk=$OUT/apk
jni=$apk/jniLibs/arm64-v8a
APK_FILE=$OUT/app-$VARIANT.apk
if [ "$STAGE_ONLY" != 1 ]; then
  T0=$(now)
fi
rm -rf "${apk:?}" "$OUT/java" "$OUT/res-invar"
mkdir -p "$OUT"
if [ "$STAGE_ONLY" != 1 ]; then
  mkdir -p "$jni" "$apk/assets"
  prebuilt=${ANDROID_PION_PREBUILT_JNI:-}
  save=${ANDROID_PION_SAVE_JNI:-}
  snapshot() {
    ln -f "$1" "$2" 2>/dev/null || cp -f "$1" "$2"
  }
  check_names() {
    for bad in libhermes.so libstillfail_hermes.so libjsi.so libfbjni.so libc++_shared.so core.hbc; do
      if [ -e "$1/$bad" ] || [ -L "$1/$bad" ]; then
        echo "android-pion.sh: STILLFAIL_CORE=pion must not ship $bad" >&2
        exit 1
      fi
    done
  }
  if [ -n "$prebuilt" ]; then
    [ -d "$prebuilt" ] || { echo "android-pion.sh: missing JNI directory $prebuilt" >&2; exit 1; }
    check_names "$prebuilt"
    for f in libinvar_android.so libstillfail_shell.so pion_rt.o; do
      if [ ! -f "$prebuilt/$f" ] || [ ! -s "$prebuilt/$f" ] || [ -L "$prebuilt/$f" ]; then
        echo "android-pion.sh: invalid JNI input $prebuilt/$f" >&2
        exit 1
      fi
    done
    mkdir -p "$OUT/ui"
    rm -f "$OUT/ui/pion_rt.o"
    snapshot "$prebuilt/libinvar_android.so" "$jni/libinvar_android.so"
    snapshot "$prebuilt/libstillfail_shell.so" "$jni/libstillfail_shell.so"
    snapshot "$prebuilt/pion_rt.o" "$OUT/ui/pion_rt.o"
  else
    # the Pion core's one .so of its own: the Rust shell (zero Hermes / fbjni / JSI / core.hbc)
    SHELL_DIR="${STILLFAIL_SHELL_DIR:-$(cd "$SF_SRC" && node scripts/native.ts path shell android-arm64)}"
    [ -f "$SHELL_DIR/libstillfail_shell.so" ] || { echo "android-pion.sh: no $SHELL_DIR/libstillfail_shell.so" >&2; exit 1; }
    cp "$SHELL_DIR/libstillfail_shell.so" "$jni/libstillfail_shell.so"
    chmod u+w "$jni/libstillfail_shell.so"
  fi
fi

# invar's checkout at pion/app's pin (its host package's, as pionc fetch resolves it; ANDROID_PION_INVAR overrides)
if [ -n "${ANDROID_PION_INVAR:-}" ]; then
  INVAR=$(cd "$ANDROID_PION_INVAR" && pwd)
else
  PIONC_BIN="${PIONC:-$(command -v pionc || echo "$HOME/.pion/bin/pionc")}"
  HOST_DIR=$(cd "$SF_SRC" && "$PIONC_BIN" fetch pion/app | node -e '
let s = ""; process.stdin.on("data", d => (s += d)).on("end", () =>
  console.log(JSON.parse(s).packages.find(p => p.name === "host").dir))')
  INVAR=$(cd "$HOST_DIR/../.." && pwd)
fi
[ -d "$INVAR/android/app/src/main/java/dev/invar" ] || { echo "android-pion.sh: no invar Java at $INVAR/android" >&2; exit 1; }

# the Java: invar's, and still.fail's in its own package over invar's public API
mkdir -p "$OUT/java/dev/mbui"
cp -R "$INVAR/android/app/src/main/java/." "$OUT/java/"
if [ -d "$INVAR/android/jzlib/src" ]; then
  cp -R "$INVAR/android/jzlib/src/." "$OUT/java/"
fi
for f in android/app/src/main/java/dev/mbui/*.java; do
  n=$(basename "$f")
  # (a class of the app's named as one of invar's would hide it from the app's other files: their import is on demand)
  [ ! -e "$OUT/java/dev/invar/$n" ] || { echo "android-pion.sh: $n is both invar's and the app's" >&2; exit 1; }
  sed -e 's/^package dev\.mbui;$/package dev.mbui;\
\
import dev.invar.*;/' "$f" > "$OUT/java/dev/mbui/$n"
  # (the app carries neither Hermes nor fbjni: none of its Java may load them)
  awk '!/^[[:space:]]*\/\// && /com\.facebook\.|NativeLoader|loadLibrary\("fbjni"\)/ { print FILENAME ":" NR ":" $0; found=1 } END { exit found }' "$OUT/java/dev/mbui/$n" \
    || { echo "android-pion.sh: $n references Hermes's Java (com.facebook, NativeLoader or fbjni)" >&2; exit 1; }
  if [ "$n" = "CoreHost.java" ]; then
    # (its natives kept whole: stillfail_host_android.c answers them for a push's core and the core started ahead)
    for nat in 'static native boolean startAlone(String cloud, boolean beta);' \
      'static native boolean startAloneHidden(String cloud, boolean beta);' \
      'static native void setHostVisible(boolean visible);' \
      'static native void stopAlone();' \
      'static native long acquireAlone(String cloud, boolean beta);' 'static native void releaseAlone(long token);' \
      'static native boolean running();'; do
      grep -qF "$nat" "$OUT/java/dev/mbui/$n" || { echo "android-pion.sh: $n lost \`$nat\` under STILLFAIL_CORE=pion" >&2; exit 1; }
    done
  fi
  grep -q '^import dev\.invar\.\*;$' "$OUT/java/dev/mbui/$n" || { echo "android-pion.sh: $f has no package dev.mbui" >&2; exit 1; }
  ! grep -n 'loadLibrary("mbui")\|"libmbui' "$OUT/java/dev/mbui/$n" || { echo "android-pion.sh: $f loads the MoonBit app's library" >&2; exit 1; }
done
# (platform/apk repacks the APK with the deflater an installed app applies its update's delta with: dev.mbui.Delta
# and JZlib, which it finds among the Java, so the release's deltas to this APK apply; carried for that alone, invar's
# own Delta, which this app's updates use from then on, the same but for its package)
DELTA=$A/android/delta/dev/mbui/Delta.java
sed 's/dev\.invar/dev.mbui/g' "$INVAR/android/app/src/main/java/dev/invar/Delta.java" | cmp -s - "$DELTA" \
  || { echo "android-pion.sh: invar's Delta.java is not the app's ($DELTA): an update's delta would not apply" >&2; exit 1; }
cp "$DELTA" "$OUT/java/dev/mbui/Delta.java"
cp -R "$INVAR/android/app/src/main/res" "$OUT/res-invar"

if [ "$STAGE_ONLY" != 1 ]; then
if [ -z "$prebuilt" ]; then
  # Pion's runtime allocates with mimalloc, as MoonBit's did in the MoonBit app's libmbui.so (the same release by its checksum, built
  # the same way through android/mimalloc_android.c): pion_rt.c
  # built with PION_RT_MALLOC/CALLOC/REALLOC/FREE naming mimalloc's, for what the runtime owns alone (its slabs, objects
  # and backings; pion_ptr_alloc/pion_ptr_free and libc's own buffers stay libc's, as C on either side frees them). No
  # override of malloc: the JVM, the shell and the host's C keep scudo, and mimalloc's symbols stay hidden.
  MI_VERSION=2.1.7
  MI=${STILLFAIL_BUILD_CACHE:-$HOME/Library/Caches/stillfail-build}/mimalloc-$MI_VERSION
  if [ ! -f "$MI/src/static.c" ]; then
    mkdir -p "$(dirname "$MI")"
    mi_tmp=$(mktemp -d "$MI.XXXXXX")
    trap 'rm -rf "$mi_tmp"' EXIT
    curl -fsSL --connect-timeout 15 --max-time 120 --retry 5 --retry-all-errors -o "$mi_tmp/mimalloc.tar.gz" \
      "https://github.com/microsoft/mimalloc/archive/refs/tags/v$MI_VERSION.tar.gz"
    [ "$(shasum -a 256 "$mi_tmp/mimalloc.tar.gz" | awk '{print $1}')" = 0eed39319f139afde8515010ff59baf24de9e47ea316a315398e8027d198202d ] \
      || { echo "android-pion.sh: mimalloc: not the release asked for" >&2; exit 1; }
    tar xzf "$mi_tmp/mimalloc.tar.gz" -C "$mi_tmp"
    # (another build may have put it there meanwhile: theirs kept)
    if [ -d "$MI" ]; then
      rm -rf "$mi_tmp"
    else
      mv "$mi_tmp/mimalloc-$MI_VERSION" "$MI" 2>/dev/null || true
      rm -rf "$mi_tmp"
    fi
    [ -f "$MI/src/static.c" ] || { echo "android-pion.sh: mimalloc: cache publish failed at $MI" >&2; exit 1; }
    trap - EXIT
  fi
  cc_version=$("$CC" --version)
  mi_key=$(set -o pipefail; { printf '%s\n' "$MI_VERSION" "${cc_version%%$'\n'*}"; cat "$A/android/mimalloc_android.c"; } | shasum -a 256 | cut -c1-24)
  mi_obj="$(dirname "$MI")/mimalloc-o-$MI_VERSION-$mi_key.o"
  if [ ! -s "$mi_obj" ]; then
    trap 'rm -f "$mi_obj.tmp.$$"' EXIT
    "$CC" -O3 -fPIC -DNDEBUG -DMI_SECURE=0 -fvisibility=hidden -I"$MI/include" -I"$MI/src" \
      -c "$A/android/mimalloc_android.c" -o "$mi_obj.tmp.$$"
    mv -f "$mi_obj.tmp.$$" "$mi_obj"
    trap - EXIT
    for old in "$(dirname "$MI")"/mimalloc-o-*.o; do
      [ "$old" = "$mi_obj" ] || rm -f "$old"
    done
  fi
  cp -f "$mi_obj" "$OUT/mimalloc.o"

  # (PION_RT_LIB emptied: a libpionrt.a the environment names, the host's or one built without these flags, would be
  # linked in place of the runtime built here for Android with mimalloc)
  rm -f "$OUT/ui/pion_rt.o"
  PION_RT_LIB= \
  PION_RT_CFLAGS="-I$MI/include -DPION_RT_ALLOC_HEADER=\"mimalloc.h\" -DPION_RT_MALLOC=mi_malloc -DPION_RT_CALLOC=mi_calloc -DPION_RT_REALLOC=mi_realloc -DPION_RT_FREE=mi_free" \
  STILLFAIL_CORE=pion STILLFAIL_UI_WORK=$OUT/ui sh "$D/link-stillfail.sh" android "$jni/libinvar_android.so" \
    "$OUT/mimalloc.o" -L"$jni" -lstillfail_shell
fi
check_names "$jni"
[ ! -e "$apk/assets/core.hbc" ] || { echo "android-pion.sh: STILLFAIL_CORE=pion must not ship core.hbc" >&2; exit 1; }
# Only the first build in this job writes the manifest. shasum -c alone accepts a partial list.
if [ -n "$prebuilt" ] && { [ -e "$prebuilt/.verified.sha256" ] || [ -L "$prebuilt/.verified.sha256" ]; }; then
  (
    cd "$prebuilt"
    if [ ! -f .verified.sha256 ] || [ -L .verified.sha256 ] ||
      ! perl -0777 -e 'exit 1 unless <> =~ /\A[0-9a-f]{64}  libinvar_android\.so\n[0-9a-f]{64}  libstillfail_shell\.so\n[0-9a-f]{64}  pion_rt\.o\n\z/' .verified.sha256; then
      echo "android-pion.sh: invalid JNI manifest in $prebuilt" >&2
      exit 1
    fi
    shasum -a 256 -c .verified.sha256 > /dev/null
  )
else
  # (its libraries as linked, before platform/apk strips them (--strip-unneeded): a local symbol of the engine's is
  # seen here, which the packed APK's check below no longer could)
  READELF="$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin/llvm-readelf" NM="$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin/llvm-nm" \
    sh "$D/check-zero-hermes.sh" linux "$jni" "$jni/"*.so || exit 1
  # (the runtime itself calls mimalloc: its object asks for mi_malloc. The library's own mi_malloc proves nothing, as
  # mimalloc.o's initializers keep it whether or not the runtime calls it)
  [ -f "$OUT/ui/pion_rt.o" ] || { echo "android-pion.sh: link-stillfail.sh built no runtime at $OUT/ui/pion_rt.o" >&2; exit 1; }
  "$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin/llvm-nm" --undefined-only "$OUT/ui/pion_rt.o" | grep -q '^ *U mi_malloc$' \
    || { echo "android-pion.sh: the Pion runtime (pion_rt.o) does not allocate with mimalloc" >&2; exit 1; }
  if [ -z "$prebuilt" ] && [ -n "$save" ]; then
    mkdir -p "$save"
    rm -f "$save/.verified.sha256"
    snapshot "$jni/libinvar_android.so" "$save/libinvar_android.so"
    snapshot "$jni/libstillfail_shell.so" "$save/libstillfail_shell.so"
    snapshot "$OUT/ui/pion_rt.o" "$save/pion_rt.o"
    (cd "$save" && shasum -a 256 libinvar_android.so libstillfail_shell.so pion_rt.o > .verified.sha256.tmp &&
      mv -f .verified.sha256.tmp .verified.sha256)
  fi
fi
T1=$(now)
# (its function symbols, as the MoonBit app's scripts/android.sh writes libmbui.so's: read from the library as linked, before the
# APK's packing strips it; never the build's failure)
syms_pid=
wait_symbols() {
  if [ -n "$syms_pid" ]; then
    wait "$syms_pid" || true
    syms_pid=
  fi
}
if [ -n "${STILLFAIL_SYMBOLS:-}" ]; then
  (
    rm -f "$STILLFAIL_SYMBOLS"
    NM="$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin/llvm-nm"
    if mkdir -p "$(dirname "$STILLFAIL_SYMBOLS")" && "$NM" -n --defined-only "$jni/libinvar_android.so" > "$OUT/symbols.nm" \
      && awk '$2 ~ /^[tTwW]$/ { print $1, $3 }' "$OUT/symbols.nm" | xz -6 > "$STILLFAIL_SYMBOLS.part" \
      && [ -s "$STILLFAIL_SYMBOLS.part" ] && mv -f "$STILLFAIL_SYMBOLS.part" "$STILLFAIL_SYMBOLS"; then
      echo "android-pion.sh: symbols $(size "$STILLFAIL_SYMBOLS") bytes ($(awk '$2 ~ /^[tTwW]$/' "$OUT/symbols.nm" | wc -l | tr -d ' ') functions): $STILLFAIL_SYMBOLS"
    else
      rm -f "$STILLFAIL_SYMBOLS.part"
      echo "android-pion.sh: warning: no symbols written to $STILLFAIL_SYMBOLS" >&2
    fi
  ) &
  syms_pid=$!
  trap wait_symbols EXIT
fi
fi

# apk.json for this APK: android/apk.json's, its paths from here, with the sources and libraries above
# (the app's rules, and the same kept of invar's host as of the app's own Java)
{ cat android/app/proguard-rules.pro; grep 'dev\.mbui\.\*\*' android/app/proguard-rules.pro | sed 's/dev\.mbui\.\*\*/dev.invar.**/g'; } \
  > "$OUT/proguard-rules.pro"
! grep -n 'com\.facebook\.' "$OUT/proguard-rules.pro" || { echo "android-pion.sh: the R8 rules keep Hermes's Java" >&2; exit 1; }
grep -q 'dev\.invar\.\*\*' "$OUT/proguard-rules.pro" || { echo "android-pion.sh: the R8 rules keep nothing of dev.invar.**" >&2; exit 1; }
node - "$A/android" "$OUT" "$INVAR/android/app/src/main/java/dev/invar" "$STILLFAIL_CORE" << 'NODE'
const fs = require("fs"), path = require("path");
const [android, out, invarJava, stillfailCore] = process.argv.slice(2);
const rel = p => path.relative(out, path.resolve(android, p));
const cfg = JSON.parse(fs.readFileSync(path.join(android, "apk.json"), "utf8"));
// (its env, ground and edge under the names invar's MainActivity and the app's Push read: dev.invar.*)
let man = fs.readFileSync(path.resolve(android, cfg.manifest), "utf8");
if (!man.includes('"dev.invar.env"')) throw new Error("android-pion.sh: the manifest has no dev.invar.env");
// Its components named whole: the app's own Java's (dev.mbui, as before), else invar's host's (dev.invar).
const appJava = path.join(android, "app/src/main/java/dev/mbui");
const whole = name => {
  const cls = name.split("$")[0];
  if (fs.existsSync(path.join(appJava, cls + ".java"))) return "dev.mbui." + name;
  if (fs.existsSync(path.join(invarJava, cls + ".java"))) return "dev.invar." + name;
  throw new Error(`android-pion.sh: the manifest's .${name} is neither the app's nor invar's`);
};
// A host's activity is invar's class, kept under its old name too: an <activity-alias> dev.mbui.<name>, exported, with
// its intent filters (the launcher's icon, links, shares), the activity itself keeping its attributes and none of them.
man = man.replace(/^(\s*)<activity\b([^>]*?)android:name="\.([A-Za-z0-9_$]+)"([^>]*?)(?<!\/)>([\s\S]*?)<\/activity>/gm,
  (m, sp, before, name, after, body) => {
    const cls = whole(name);
    if (cls.startsWith("dev.mbui.")) return m;
    const filters = body.match(/^\s*<intent-filter[\s\S]*?<\/intent-filter>\n?/gm) || [];
    const rest = filters.reduce((b, f) => b.replace(f, ""), body);
    if (!filters.length) return `${sp}<activity${before}android:name="${cls}"${after}>${rest}</activity>`;
    return `${sp}<activity${before}android:name="${cls}"${after}>${rest}</activity>\n` +
      `${sp}<activity-alias android:name="dev.mbui.${name}" android:targetActivity="${cls}" android:exported="true">\n` +
      filters.join("") + `${sp}</activity-alias>`;
  });
man = man.replace(/(<(?:application|activity|service|receiver|provider)\b[^>]*?android:name=")\.([A-Za-z0-9_$]+)"/g,
  (m, head, name) => `${head}${whole(name)}"`);
if (/android:name="\.[A-Za-z]/.test(man)) throw new Error("android-pion.sh: a component of the manifest is not named whole");
for (const n of ["dev.mbui.StillfailApp", "dev.invar.MainActivity", "dev.mbui.MainActivity"])
  if (!man.includes(`"${n}"`)) throw new Error(`android-pion.sh: the manifest has no ${n}`);
fs.writeFileSync(path.join(out, "AndroidManifest.xml"), man);
cfg["//"] = `made by scripts/android-pion.sh from android/apk.json (STILLFAIL_UI=pion STILLFAIL_CORE=${stillfailCore}): do not edit`;
cfg.namespace = "dev.invar";
cfg.manifest = "AndroidManifest.xml";
cfg.java = ["java"];
cfg.res = ["res-invar", ...cfg.res.map(rel)];
cfg.assets = ["apk/assets"];
cfg.jniLibs = ["apk/jniLibs"];
cfg.rules = ["proguard-rules.pro"];
// (zero Facebook/Hermes bytecode: neither a dependency nor a locked artifact of it)
if ((cfg.deps || []).some(d => d.startsWith("com.facebook.")) ||
    /^com\.facebook\./m.test(fs.readFileSync(path.resolve(android, cfg.lock), "utf8")))
  throw new Error("android-pion.sh: android/apk.json or its lock carries Hermes's Java (com.facebook.*)");
cfg.lock = rel(cfg.lock);
if (cfg.baselineProfile) cfg.baselineProfile = rel(cfg.baselineProfile);
for (const v of Object.values(cfg.variants || {})) if (v.res) v.res = v.res.map(rel);
fs.writeFileSync(path.join(out, "apk.json"), JSON.stringify(cfg, null, 2) + "\n");
NODE
if [ "$STAGE_ONLY" = 1 ]; then
  exit 0
fi
T2=$(now)
n=${INVAR_BUILD:-1}
rm -f "$APK_FILE"
"$D/platform/apk" build "$OUT/apk.json" --variant "$VARIANT" --version-code "$n" --version-name "0.1.$n" \
  --abi arm64-v8a --out "$APK_FILE"
ls -la "$APK_FILE"
{
  # Gate: the APK whole (what platform/apk packed, its dependencies' too) carries nothing of Hermes: its entries read
  # back, a listing that cannot be read failing as one that names them would.
  entries=$(unzip -Z1 "$APK_FILE") || { echo "android-pion.sh: $APK_FILE cannot be listed" >&2; exit 1; }
  [ -n "$entries" ] || { echo "android-pion.sh: $APK_FILE lists nothing" >&2; exit 1; }
  if printf '%s\n' "$entries" | grep -Ei '(^|/)(lib(hermes|stillfail_hermes|jsi|fbjni|c\+\+_shared)[^/]*\.so|core\.hbc)$|com/facebook/'; then
    echo "android-pion.sh: STILLFAIL_CORE=pion's $APK_FILE carries the above of Hermes" >&2
    exit 1
  fi
  # (and every native library it carries, whatever its name: what it loads and what it names, read with the NDK's tools)
  sos=$(printf '%s\n' "$entries" | grep -E '^lib/[^/]+/[^/]+\.so$' || true)
  [ -n "$sos" ] || { echo "android-pion.sh: $APK_FILE carries no native library" >&2; exit 1; }
  rm -rf "$OUT/apk-libs" && mkdir -p "$OUT/apk-libs"
  unzip -q -o "$APK_FILE" 'lib/*' -d "$OUT/apk-libs"
  NDK_BIN="$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin"
  printf '%s\n' "$sos" | sed "s|^|$OUT/apk-libs/|" | tr '\n' '\0' |
    READELF="$NDK_BIN/llvm-readelf" NM="$NDK_BIN/llvm-nm" xargs -0 sh "$D/check-zero-hermes.sh" linux "$OUT/apk-libs" || exit 1
}
wait_symbols
echo "android-pion.sh: STILLFAIL_UI=pion STILLFAIL_CORE=$STILLFAIL_CORE APK in $(secs $T0 $(now)) s (libinvar_android.so $(size "$jni/libinvar_android.so") B:$(secs $T0 $T1) s, packed $(secs $T2 $(now)) s)"
