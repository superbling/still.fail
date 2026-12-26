#!/usr/bin/env bash
# Prewarm and pack the Windows cold-pin pionc CAS artifact (`x64` or `arm64`).
# Stage 1 commits `pion/app/packages/stillfail` before Stage 2 runs the full
# `stillfail_host` build, so a Stage 2 timeout keeps Stage 1's indexed entries.
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "usage: $0 <x64|arm64>" >&2
  exit 2
fi

ARCH="$1"
case "$ARCH" in
  x64)
    LABEL="x64"
    PION_TARGET="amd64_win"
    ;;
  arm64)
    LABEL="ARM64"
    PION_TARGET="arm64_win"
    ;;
  *)
    echo "ci_win_cold_cas_prewarm.sh: arch must be x64 or arm64, not $ARCH" >&2
    exit 2
    ;;
esac

T0="$(date +%s)"
: > "$RUNNER_TEMP/cas-build-start"
if [ -n "${VS_LLVM_DIR:-}" ]; then
  LLVM="$(cygpath -u "$VS_LLVM_DIR")"
else
  VS="$("/c/Program Files (x86)/Microsoft Visual Studio/Installer/vswhere.exe" -latest -products '*' -property installationPath | tr -d '\r')"
  LLVM="$(cygpath -u "$VS")/VC/Tools/Llvm/x64/bin"
fi
test -x "$LLVM/clang.exe"
if [ "$ARCH" = "arm64" ]; then
  for n in clang clang++; do
    ln -f "$LLVM/clang.exe" "$LLVM/aarch64-pc-windows-msvc-$n.exe" 2>/dev/null || cp -f "$LLVM/clang.exe" "$LLVM/aarch64-pc-windows-msvc-$n.exe"
  done
  export PATH="$LLVM:$PATH"
  export CC=aarch64-pc-windows-msvc-clang CXX=aarch64-pc-windows-msvc-clang++ AR=llvm-ar PIONC_JOBS=4 STILLFAIL_WIN_ARCH=arm64
  "$CC" --version | head -n 2
  test "$("$CC" -dumpmachine | tr -d '\r')" = aarch64-pc-windows-msvc
else
  export PATH="$LLVM:$PATH"
  clang --version | head -n 1
  export CC=clang CXX=clang++ AR=llvm-ar PIONC_JOBS=4
fi

# pack-ci, tar, and upload took 6-8s; 150s leaves 30s headroom within 3m.
DEADLINE=150
committed=0
rc=0
left=$(( JOB_START_EPOCH + DEADLINE - $(date +%s) ))
if [ "$left" -le 0 ]; then
  echo "::error::Windows ${LABEL} cold CAS prewarm ran out of time before starting"
  exit 1
fi
echo "Phase Windows ${LABEL} cold CAS stage=stillfail LEFT=${left}s"
stage_rc=0
timeout "$left" "$PIONC" build --release --jobs "$PIONC_JOBS" --target "$PION_TARGET" --emit-staticlib "$RUNNER_TEMP/prewarm-stillfail-${ARCH}.a" pion/app/packages/stillfail >/dev/null || stage_rc=$?
echo "Phase Windows ${LABEL} cold CAS stage=stillfail end rc=$stage_rc elapsed=$(( $(date +%s) - T0 ))s"
rm -f "$RUNNER_TEMP/prewarm-stillfail-${ARCH}.a" 2>/dev/null || true
if [ "$stage_rc" -ne 0 ] && [ "$stage_rc" -ne 124 ]; then
  echo "::error::Windows ${LABEL} cold CAS stage=stillfail failed (pionc=$stage_rc)"
  exit 1
fi
if [ "$stage_rc" -eq 0 ]; then
  committed=$(( committed + 1 ))
  left=$(( JOB_START_EPOCH + DEADLINE - $(date +%s) ))
  if [ "$left" -le 0 ]; then
    echo "Phase Windows ${LABEL} cold CAS prewarm skipped (LEFT=${left}s)"
    rc=124
  else
    echo "Phase Windows ${LABEL} cold CAS prewarm LEFT=${left}s"
    timeout "$left" sh pion/app/scripts/build-stillfail.sh windows "$RUNNER_TEMP/libstillfail_win_${ARCH}.a" || rc=$?
    echo "Phase Windows ${LABEL} cold CAS prewarm end rc=$rc elapsed=$(( $(date +%s) - T0 ))s"
    if [ "$rc" -ne 0 ] && [ "$rc" -ne 124 ]; then
      echo "::error::Windows ${LABEL} cold CAS prewarm failed (build-stillfail=$rc)"
      exit 1
    fi
    if [ "$rc" -eq 0 ]; then
      committed=$(( committed + 1 ))
    fi
  fi
else
  rc=124
fi
if [ "$ARCH" = "arm64" ]; then
  taskkill //F //IM pionc.exe //IM qbe.exe //IM clang.exe //IM clang++.exe //IM aarch64-pc-windows-msvc-clang.exe //IM aarch64-pc-windows-msvc-clang++.exe //IM lld-link.exe > /dev/null 2>&1 || true
else
  taskkill //F //IM pionc.exe //IM qbe.exe //IM clang.exe //IM clang++.exe //IM lld-link.exe > /dev/null 2>&1 || true
fi
sleep 1
if [ ! -f "$RUNNER_TEMP/cas-build-start" ] || [ -z "$(find ~/.cache/pion/cas -type f -newer "$RUNNER_TEMP/cas-build-start" -print -quit 2>/dev/null)" ]; then
  echo "::error::Windows ${LABEL} cold CAS prewarm produced no new CAS entries (rc=$rc)"
  exit 1
fi
# Stage 1 (`stillfail`) never touches cross-pin rows reused by `stillfail_host`.
# Pass `--used-since "$JOB_START_EPOCH"` only when Stage 2 finishes with rc=0.
used_since=()
if [ "$rc" -eq 0 ]; then
  used_since=(--used-since "$JOB_START_EPOCH")
fi
before="$(du -sh ~/.cache/pion/cas 2>/dev/null | cut -f1)"
rm -rf "$HOME/.cache/pion/cas/ssa_tmp" "$HOME/.cache/pion/cas/ws_stage" 2>/dev/null || true
"$PIONC" cache pack-ci --drop-ssa --drop-testbin --drop-bin "${used_since[@]}" \
  --max-mb "$PION_CACHE_MAX_MB" --git-dir "$(cygpath -m "$RUNNER_TEMP/pion-pack-ci-no-git")"
after="$(du -sh ~/.cache/pion/cas 2>/dev/null | cut -f1)"
echo "Packed cold Windows ${LABEL} CAS: ${before} -> ${after} (cap ${PION_CACHE_MAX_MB} MB, rc=${rc}, committed=${committed})"
WIN_TAR="$(cygpath -u "${SystemRoot:-${SYSTEMROOT:-C:/Windows}}/System32/tar.exe" 2>/dev/null || true)"
if [ -n "$WIN_TAR" ] && [ -x "$WIN_TAR" ]; then
  "$WIN_TAR" -cf "$(cygpath -m "$RUNNER_TEMP/pion-app-host-win-${ARCH}-cold-cas.tar")" -C "$(cygpath -m "$HOME/.cache/pion")" cas
else
  tar -cf "$(cygpath -u "$RUNNER_TEMP/pion-app-host-win-${ARCH}-cold-cas.tar")" -C "$HOME/.cache/pion" cas
fi
ls -lh "$RUNNER_TEMP/pion-app-host-win-${ARCH}-cold-cas.tar"
