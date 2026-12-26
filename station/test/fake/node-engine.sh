#!/bin/sh
# The last release on Node given to the launcher where a release has `station/stillfail-station-pion`, the one station it
# starts: for the tests that hand a station from it to the Pion one (station/test/node-engine.ts).
# It answers the launcher's `--version` as that station does, at the release's BUILD, and is else Node running main.js:
# $STILLFAIL_TEST_NODE_MAIN, else the one beside this file (installed in a release), else the release's (`--app`).
# (shell builtins alone: a test's PATH may hold its fakes and nothing else)
here=${0%/*}
if [ "$1" = "--version" ]; then
  build=0
  [ ! -r "$here/../BUILD" ] || read -r build <"$here/../BUILD"
  echo "stillfail-station-pion 0.1.${build:-0} roles:whole,rig commands:enroll,status,id,channel,update,lock,heap,cpu-profile"
  exit 0
fi
app= last=
for arg in "$@"; do
  [ "$last" != "--app" ] || app=$arg
  last=$arg
done
main=${STILLFAIL_TEST_NODE_MAIN:-$here/main.js}
[ -e "$main" ] || main=$app/station/main.js
for node in "${STILLFAIL_NODE:-}" "$app/node/bin/node" "$here/../node/bin/node" "$(command -v node)"; do
  [ ! -x "$node" ] || break
done
[ -x "$node" ] || { echo "node-engine.sh: no Node: set STILLFAIL_NODE" >&2; exit 1; }
# (nothing the station starts is to take this file for the Pion one)
unset STILLFAIL_STATION_PION
exec "$node" "$main" "$@"
