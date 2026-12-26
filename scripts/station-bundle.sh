#!/bin/sh
# Lays out the still.fail station's release in DIR/stillfail for PLATFORM (default darwin-arm64): the Pion station
# (pion/station-host) with its native parts, prebuilt (scripts/native.ts: launcher, runner, …), the scripts and skills
# it gives its agents (station/assets, by station/package.json's `build`), and the version of the Node those scripts run
# on, which is not in it: the installer gets that once per version (scripts/node-dist.sh, cloud/src/install.ts) and
# links it at stillfail/node. scripts/release.sh packs it for install.sh. The layout:
#   stillfail/bin/stillfail                               (the command people and services run)
#   stillfail/bin/install.{zh,en}.sh                      (the installer the station updates itself by, verified with
#                                                          the release: scripts/installers.ts, scripts/release-sign.ts)
#   stillfail/mesh/target/release/stillfail-station       (the launcher, with the Rust station's command line and path:
#                                                          what the installer, bin/stillfail, the desktop app and
#                                                          services run)
#   stillfail/station/{the agents' bridges and workers (*.mjs, *.py), skills/, stillfail-runner,
#                      stillfail-pion, stillfail-station-pion, stillfail-cli (pion/cli: each job's stillfail-job,
#                      and what bin/stillfail and bin/stillfail.cmd run), stillfail-updater, mar, package.json}
#                                                         (and on darwin-arm64 "still.fail Helper.app" and
#                                                          "monoid Helper.app", one a product: the station's
#                                                          macOS app for what macOS grants §4;
#                                                          on win32-x64 and win32-arm64 stillfail-screen.exe: the desktop's screen,
#                                                          and agent-desktop.exe: its apps'
#                                                          accessibility trees, which the Helper carries on macOS)
#   stillfail/NODE_VERSION                                (the version of the Node its scripts run on: .node-version's)
#   stillfail/APP_DOOR                                    (it answers the app beside it on its local port: scripts/app-station.ts)
#   stillfail/VERSION, BUILD, BUILT_AT                    (the commit; commits in its history; commit Unix ms timestamp)
# On darwin-arm64 the native parts are signed when $STILLFAIL_SIGN_STATION is set (the station release job).
# Its Node is the station's own: the agents' PATH never has it (a runtime installed with it would land there).
# On win32-x64 and win32-arm64 the executables are .exe, and the command is bin/stillfail.cmd (bin/stillfail.ps1 beside
# it for some); its installers are bin/install.{zh,en}.ps1. Every .exe, .dll and .node of it is checked to be for its machine
# (x64's or ARM64's) and to need no Visual C++ redistributable (scripts/native.ts check-win), agent-desktop.exe (its
# upstream's MSVC build) apart. On win32-arm64 the runner's ghostty-vt.dll is beside it (scripts/native.ts withGhosttyVt).
# STILLFAIL_STATION_BUILT=1: station/dist was built by the caller already (scripts/release.sh, once for
# the platforms it bundles side by side), used as they are.
#   station-bundle.sh DIR [darwin-arm64|linux-x64|linux-arm64|win32-x64|win32-arm64]
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
out=${1:?usage: station-bundle.sh DIR [PLATFORM]}
platform=${2:-darwin-arm64}
case "$platform" in
  darwin-arm64|linux-x64|linux-arm64|win32-x64|win32-arm64) ;;
  *) echo "no such platform: $platform" >&2; exit 1 ;;
esac
if [ -n "${STILLFAIL_MAC_SIGN_ONLY:-}" ] && [ -n "${STILLFAIL_MAC_SIGNED_DIR:-}" ]; then
  echo "station-bundle.sh: STILLFAIL_MAC_SIGN_ONLY and STILLFAIL_MAC_SIGNED_DIR are mutually exclusive" >&2
  exit 1
fi
if [ -n "${STILLFAIL_MAC_SIGN_ONLY:-}${STILLFAIL_MAC_SIGNED_DIR:-}" ] && [ "$platform" != darwin-arm64 ]; then
  echo "station-bundle.sh: STILLFAIL_MAC_SIGN_ONLY / STILLFAIL_MAC_SIGNED_DIR require darwin-arm64" >&2
  exit 1
fi
if [ -z "${STILLFAIL_MAC_SIGN_ONLY:-}" ]; then
  if [ "${STILLFAIL_STATION_BUILT:-}" = 1 ]; then
    for rel in colab-sandbox.mjs browser-run.mjs skills; do
      case $rel in skills) [ -d "$root/station/dist/$rel" ] ;; *) [ -f "$root/station/dist/$rel" ] ;; esac ||
        { echo "Missing station/dist/$rel. Run pnpm --dir station run build before bundling." >&2; exit 1; }
    done
  fi
  if [ -n "${STILLFAIL_BUILD:-}" ]; then
    case "$STILLFAIL_BUILD" in ''|*[!0-9]*|0*) echo "station-bundle.sh: invalid STILLFAIL_BUILD: $STILLFAIL_BUILD" >&2; exit 1 ;; esac
    build=$STILLFAIL_BUILD
  else
    build=$(git -C "$root" rev-list --count HEAD)
  fi
fi
# Resolve all parts against one Git listing. Read whole lines (including spaces and Windows backslashes).
win=; x=; helper=; screen=; screen_linux=; tree=
if [ -n "${STILLFAIL_MAC_SIGNED_DIR:-}" ]; then
  signed_app="$STILLFAIL_MAC_SIGNED_DIR/stillfail"
  [ -d "$signed_app" ] || { echo "station-bundle.sh: missing signed native directory $signed_app" >&2; exit 1; }
  for rel in \
    mesh/target/release/stillfail-station \
    station/stillfail-runner \
    rescue/stillfail-rescue \
    station/stillfail-station-pion \
    station/stillfail-cli \
    station/stillfail-updater \
    station/mar; do
    [ -f "$signed_app/$rel" ] || { echo "station-bundle.sh: missing signed native $rel in $signed_app" >&2; exit 1; }
  done
  for helper_app in "still.fail Helper.app" "monoid Helper.app"; do
    bundle="$signed_app/station/$helper_app"
    [ -d "$bundle" ] || { echo "station-bundle.sh: missing signed $helper_app in $signed_app/station" >&2; exit 1; }
    [ -s "$bundle/Contents/_CodeSignature/CodeResources" ] || { echo "station-bundle.sh: missing _CodeSignature/CodeResources in $helper_app" >&2; exit 1; }
  done
  helper=1
else
  set -- launcher runner rescue cli updater mar station-pion
  case "$platform" in
    darwin-arm64) set -- "$@" helper ;;
    linux-*) set -- "$@" screen-linux ;;
    win32-*) win=1; x=.exe; set -- "$@" screen agent-desktop ;;
  esac
  files=$(node "$root/scripts/native.ts" files "$platform" "$@")
  {
    IFS= read -r launcher
    IFS= read -r runner
    IFS= read -r rescue
    IFS= read -r cli
    IFS= read -r updater
    IFS= read -r mar
    IFS= read -r station_pion
    case "$platform" in
      darwin-arm64) IFS= read -r helper ;;
      linux-*) IFS= read -r screen_linux ;;
      win32-*) IFS= read -r screen; IFS= read -r tree ;;
    esac
  } <<EOF
$files
EOF
fi
# The build's output is the complete set of station files for this release, not a previous build's leftover workers.
if [ -z "${STILLFAIL_MAC_SIGN_ONLY:-}" ] && [ "${STILLFAIL_STATION_BUILT:-}" != 1 ]; then
  rm -rf "$root/station/dist"
  (cd "$root/station" && pnpm run build >&2)
fi
app="$out/stillfail"
rm -rf "$app"
if [ -n "${STILLFAIL_MAC_SIGN_ONLY:-}" ]; then
  mkdir -p "$app/mesh/target/release" "$app/station" "$app/rescue"
  cp "$launcher" "$app/mesh/target/release/stillfail-station"
  cp "$runner" "$station_pion" "$cli" "$updater" "$mar" "$app/station/"
  cp "$rescue" "$app/rescue/stillfail-rescue"
  cp -R "$(dirname "$helper")"/*" Helper.app" "$app/station/"
  [ -n "${STILLFAIL_SIGN_STATION:-}" ] || { echo "station-bundle.sh: STILLFAIL_MAC_SIGN_ONLY requires STILLFAIL_SIGN_STATION=1" >&2; exit 1; }
  set --
  for bundle in "$app/station"/*" Helper.app"; do
    set -- "$@" "$bundle/Contents/MacOS/agent-desktop" fail.still.agent-desktop \
      "$bundle/Contents/MacOS/agent-desktop-macos-helper" fail.still.agent-desktop-macos-helper "$bundle" fail.still.helper
  done
  sh "$root/.github/sign-station.sh" "$app/mesh/target/release/stillfail-station" fail.still.station \
    "$app/station/$(basename "$runner")" fail.still.runner \
    "$app/rescue/stillfail-rescue" fail.still.rescue \
    "$app/station/stillfail-station-pion" fail.still.station-pion "$app/station/stillfail-cli" fail.still.cli \
    "$app/station/stillfail-updater" fail.still.updater "$app/station/mar" fail.still.mar \
    "$@" >&2
  exit 0
fi
mkdir -p "$app/bin" "$app/mesh/target/release" "$app/station" "$app/rescue"
if [ -n "$win" ]; then
  cp "$root/bin/stillfail.cmd" "$root/bin/stillfail.ps1" "$app/bin/"
else
  cp "$root/bin/stillfail" "$app/bin/"
fi
node "$root/scripts/installers.ts" "$app/bin" "$platform"
if [ -n "${STILLFAIL_MAC_SIGNED_DIR:-}" ]; then
  cp -p "$signed_app/mesh/target/release/stillfail-station" "$app/mesh/target/release/stillfail-station"
  cp -p "$signed_app/station/stillfail-runner" \
    "$signed_app/station/stillfail-station-pion" "$signed_app/station/stillfail-cli" \
    "$signed_app/station/stillfail-updater" "$signed_app/station/mar" "$app/station/"
  cp -p "$signed_app/rescue/stillfail-rescue" "$app/rescue/stillfail-rescue"
  ln -sf stillfail-station-pion "$app/station/stillfail-pion"
  cp -Rp "$signed_app/station"/*" Helper.app" "$app/station/"
else
  cp "$launcher" "$app/mesh/target/release/stillfail-station$x"
  # And on Windows the launcher with no window beside it (what install.ps1's scheduled task runs; scripts/native.ts keeps
  # it in the launcher's artifact).
  [ -z "$win" ] || cp "$(dirname "$launcher")/stillfail-station-w.exe" "$app/mesh/target/release/"
  cp "$runner" "$app/station/"
  [ "$platform" != win32-arm64 ] || cp "$(dirname "$runner")/ghostty-vt.dll" "$app/station/"
  cp "$rescue" "$app/rescue/stillfail-rescue$x"
  cp "$station_pion" "$app/station/"
  cp "$cli" "$updater" "$mar" "$app/station/"
  # Unix ships `stillfail-pion` as a symlink to the multi-call `stillfail-station-pion` binary (0 extra bytes);
  # Windows resolves `stillfail-station-pion.exe` directly in mb-reader.ts because zip does not preserve symlinks.
  [ -n "$win" ] || ln -sf stillfail-station-pion "$app/station/stillfail-pion"
  # (the Helper under each product's name: scripts/native.ts HELPER_APPS)
  [ -z "$helper" ] || cp -R "$(dirname "$helper")"/*" Helper.app" "$app/station/"
  [ -z "$screen" ] || cp "$screen" "$app/station/"
  [ -z "$screen" ] || [ ! -f "$(dirname "$screen")/stillfail-screen-svc.exe" ] || cp "$(dirname "$screen")/stillfail-screen-svc.exe" "$app/station/"
  [ -z "$screen_linux" ] || cp "$screen_linux" "$app/station/"
  [ -z "$tree" ] || cp "$tree" "$app/station/"
fi
# macOS asks "find devices on local networks?" (the mesh's mDNS) for the launcher: Node and everything it starts are
# its. Ad hoc, the grant was its hash's: each new launcher asked again, and every Node it started while unanswered put
# up one more. The station release job signs the native parts ($STILLFAIL_SIGN_STATION: .github/sign-station.sh), so
# a grant stays. Not signed is a warning, not a release missed: they are put again as they were (ad hoc), which works.
if [ "$platform" = darwin-arm64 ] && [ -z "${STILLFAIL_MAC_SIGNED_DIR:-}" ] && [ -n "${STILLFAIL_SIGN_STATION:-}" ]; then
  # The Helper's agent-desktop before the Helper, which seals it.
  set --
  for bundle in "$app/station"/*" Helper.app"; do
    set -- "$@" "$bundle/Contents/MacOS/agent-desktop" fail.still.agent-desktop \
      "$bundle/Contents/MacOS/agent-desktop-macos-helper" fail.still.agent-desktop-macos-helper "$bundle" fail.still.helper
  done
  sh "$root/.github/sign-station.sh" "$app/mesh/target/release/stillfail-station" fail.still.station \
    "$app/station/$(basename "$runner")" fail.still.runner \
    "$app/rescue/stillfail-rescue" fail.still.rescue \
    "$app/station/stillfail-station-pion" fail.still.station-pion "$app/station/stillfail-cli" fail.still.cli \
    "$app/station/stillfail-updater" fail.still.updater "$app/station/mar" fail.still.mar \
    "$@" >&2 ||
    { echo "::warning::the station's native parts were not signed (.github/sign-station.sh): ad hoc" >&2
      cp "$launcher" "$app/mesh/target/release/stillfail-station"; cp "$runner" "$station_pion" "$cli" "$updater" "$mar" "$app/station/"; cp "$rescue" "$app/rescue/stillfail-rescue"
      for bundle in "$app/station"/*" Helper.app"; do rm -rf "$bundle"; done; cp -R "$(dirname "$helper")"/*" Helper.app" "$app/station/"; }
fi
# What the Helpers hold alike (all but their names and what is signed with them) is one file, which the tar then holds
# once (2.3 MB of the download). Not where the parts are signed later: that may write one Helper's into the other's seal.
if [ -n "$helper" ] && [ -z "${STILLFAIL_SIGN_RECORD:-}" ]; then
  one=
  for bundle in "$app/station"/*" Helper.app"; do
    if [ -z "$one" ]; then one=$bundle; continue; fi
    (cd "$bundle" && find . -type f) | while IFS= read -r f; do
      if [ -f "$one/$f" ] && cmp -s "$one/$f" "$bundle/$f"; then ln -f "$one/$f" "$bundle/$f"; fi
    done
  done
fi
# Copy all files produced by the station build, including workers in new directories. Naming individual workers here
# left workspace activity, chat export and sign-in recovery without their programs in released stations.
cp -R "$root/station/dist/." "$app/station/"
case "$platform" in linux-*) ;; *) rm -f "$app/station/linux-portal.py" "$app/station/linux-x11.py" "$app/station/linux-gamepad.py" ;; esac
# Its scripts are ES modules: said, so Node neither guesses nor takes the type of a package.json above the release
# (the Electron app had one around the station it carried: every command warned).
printf '{"type":"module"}\n' > "$app/station/package.json"
# The Node its scripts run on, every release and CI alike (.node-version): what the tests ran on.
cp "$root/.node-version" "$app/NODE_VERSION"
git -C "$root" rev-parse HEAD > "$app/VERSION"
printf '%s\n' "$build" > "$app/BUILD"
# (its local door for an app beside it, pion/station-host/host_main/src/local_door.pion: an app carries only one that has it)
echo 1 > "$app/APP_DOOR"
printf '%s000\n' "$(git -C "$root" show -s --format=%ct HEAD)" > "$app/BUILT_AT"
[ -z "$win" ] || node "$root/scripts/native.ts" check-win "$app" "$platform" --redist agent-desktop.exe >&2
# What a release must hold for the station to serve its agents, and the TypeScript station it must not hold any more: a
# station/dist left from when a checkout still built it would bring it back.
for rel in NODE_VERSION station/colab-sandbox.mjs station/browser-run.mjs "station/stillfail-station-pion$x"; do
  [ -f "$app/$rel" ] && [ -s "$app/$rel" ] || { echo "station-bundle.sh: the release lacks $rel" >&2; exit 1; }
done
[ -d "$app/station/skills" ] && [ -n "$(ls -A "$app/station/skills" 2> /dev/null)" ] || { echo "station-bundle.sh: the release lacks station/skills" >&2; exit 1; }
for rel in station/main.js station/admin-cli.js station/pion-rules station/mesh.node; do
  [ ! -e "$app/$rel" ] && [ ! -L "$app/$rel" ] || { echo "station-bundle.sh: the release holds the retired Node station's $rel. Run pnpm --dir station run build before bundling." >&2; exit 1; }
done
