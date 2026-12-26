#!/usr/bin/env bash
# `bin/stillfail` with stillfail-cli behind it against the sh it was (scripts/reference-stillfail.sh, or the script named
# as the second argument: `git show 2dee5a1e60:bin/stillfail`, whole). Each case runs both from the same paths, with
# stand-ins for the launcher, the Pion station and Node that say what they were run as: their arguments byte by byte,
# every STILLFAIL_ variable, the folder, the signals ignored, and whether they are the very process that was started (a
# service's or a caller's pid). What the two print, on stdout and stderr, and their exit codes are the same or this fails.
# Usage: bash pion/cli/scripts/parity-stillfail.sh <stillfail-cli> [<reference>]
set -euo pipefail

CLI_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$CLI_DIR/../.." && pwd)"
cli="$(cd "$(dirname "${1:?usage: parity-stillfail.sh <stillfail-cli> [<reference>]}")" && pwd)/$(basename "$1")"
reference="${2:-$CLI_DIR/scripts/reference-stillfail.sh}"

work="$(cd "$(mktemp -d "${TMPDIR:-/tmp}/stillfail-parity.XXXXXX")" && pwd -P)"
trap 'rm -rf "$work"' EXIT
home="$work/home"
mkdir -p "$home/.local/bin" "$home/a dir" "$work/tools" "$work/path" "$work/out/old" "$work/out/new"
# (no Node but the stand-ins')
# (and what the sh's `replace` copied itself out of the release with)
for tool in sh readlink dirname basename env grep sort sed cat mktemp cp rm; do ln -s "$(command -v "$tool")" "$work/tools/$tool"; done

cat > "$work/fake" <<'FAKE'
#!/bin/sh
# (a launcher's `update`: what it was asked on stderr, its plan for the installer on stdout)
[ -z "${FAKE_PLAN:-}" ] || { for a in "$@"; do printf 'asked=<%s>\n' "$a" >&2; done; cat "$FAKE_PLAN"; }
echo "ran $0"
for a in "$@"; do printf 'arg=<%s>\n' "$a"; done
env | grep '^STILLFAIL_' | sort
echo "cwd=$(pwd -P)"
[ ! -r /proc/self/status ] || sed -n '/^SigIgn:/p' "/proc/$$/status"
[ "$$" = "$(cat "$PID_FILE")" ] && echo "the process started" || echo "another process"
[ -z "${FAKE_STDIN:-}" ] || { printf 'stdin=<'; cat; echo '>'; }
echo "to stderr" >&2
exit "${FAKE_EXIT:-0}"
FAKE
chmod +x "$work/fake"
# (stdin a file: a pipe's writer is ended by SIGPIPE, and its code taken for the call's, when the call reads none)
printf 'typed\n' > "$work/typed"
cp "$work/fake" "$work/path/node"
cp "$work/fake" "$work/other-node"
cp "$work/fake" "$work/other-station"
cp "$work/fake" "$work/other-pion"
printf '#!/bin/sh\n' > "$work/not-executable"
# What a launcher's `update` says to run: the installer (the stand-in, run by sh), what it must hash to and the like,
# and a variable the installer is never told.
printf 'script=%s\nSTILLFAIL_ORIGIN=https://cloud.example.test\nSTILLFAIL_CHANNEL=beta\nSTILLFAIL_RELEASE_SHA256=aa11\nSTILLFAIL_RELEASE_BUILD=8164\nSTILLFAIL_NODE_SHA256=bb22\nSTILLFAIL_INSTALL_LANG=zh\nSTILLFAIL_ARCHIVE=%s\nSTILLFAIL_EVIL=1\nPATH=/nowhere\n' "$work/fake" "$work/a b.tar" > "$work/plan"
printf 'STILLFAIL_CHANNEL=beta\n' > "$work/plan-none"

# release <app>: one whole, as station-bundle.sh lays it out.
release() {
  mkdir -p "$1/bin" "$1/station" "$1/mesh/target/release" "$1/node/bin"
  cp "$work/fake" "$1/mesh/target/release/stillfail-station"
  cp "$work/fake" "$1/station/stillfail-station-pion"
  cp "$work/fake" "$1/node/bin/node"
  cp "$cli" "$1/station/stillfail-cli"
}
# clone <app>: a checkout with a Node: the admin command's source, and no Pion station.
clone() {
  release "$1"; rm "$1/station/stillfail-station-pion"
  : > "$1/bin/admin-cli.ts"
}
release "$home/.stillfail/app"
release "$home/.monoid/app"
release "$work/disk/acme/app"                       # ~/.acme moved to another disk
ln -s "$work/disk/acme" "$home/.acme"
release "$home/plain/app"                           # in no product's directory
release "$home/.deep/er/app"
release "$home/.../app"                            # a folder named `...`
release "$home/.no-pion/app"; rm "$home/.no-pion/app/station/stillfail-station-pion"
: > "$home/.no-pion/app/station/main.js"; : > "$home/.no-pion/app/station/admin-cli.js" # (an older release's: no station)
release "$home/.no-station/app"; rm "$home/.no-station/app/mesh/target/release/stillfail-station"
clone "$home/a clone"
clone "$home/a clone without Node"; rm -r "$home/a clone without Node/node"
apps=("$home/.stillfail/app" "$home/.monoid/app" "$work/disk/acme/app" "$home/plain/app" "$home/.deep/er/app" "$home/.../app" "$home/.no-pion/app" "$home/.no-station/app" "$home/a clone" "$home/a clone without Node")
bin="$home/.local/bin"
ln -s "$home/.stillfail/app/bin/stillfail" "$bin/stillfail"
ln -s "$home/.stillfail/app/bin/stillfail" "$bin/ember"
ln -s "$home/.monoid/app/bin/stillfail" "$bin/monoid"
ln -s "$home/.monoid/app/bin/stillfail" "$bin/stillfail-beta"
ln -s "$home/plain/app/bin/stillfail" "$bin/other"
sf="$home/.stillfail/app/bin/stillfail"
mo="$home/.monoid/app/bin/stillfail"

side="" count=0 failed=0
names=()
# c <name> [VAR=value…] -- <command…>: one call, in $at (default: the home), with $path before the tools on PATH.
at="$home" path=""
c() {
  local name="$1"; shift
  local vars=()
  while [ "$1" != -- ]; do vars+=("$1"); shift; done
  shift
  count=$((count + 1))
  names[count]="$name"
  local out="$work/out/$side/$count"
  local code=0
  (cd "$at" && env -i HOME="$home" PATH="$path$work/tools" PID_FILE="$work/pid" ${vars[@]+"${vars[@]}"} \
    sh -c 'echo $$ > "$PID_FILE"; exec "$@"' sh "$@") < "$work/typed" > "$out.stdout" 2> "$out.stderr" || code=$?
  echo "$code" > "$out.code"
}

cases() {
  # Whose station: the command's name, the path it was called by, the release's place.
  c "status, by the release's path" -- "$sf" status
  c "status, by ~/.local/bin" -- "$bin/stillfail" status --json
  c "monoid's command" -- "$bin/monoid" status
  c "ember, its name before" -- "$bin/ember" status
  c "stillfail-beta linked to monoid's release" -- "$bin/stillfail-beta" status
  c "another product's command, its data not there" -- "$bin/other" status
  c "~/.monoid/app/bin/stillfail" -- "$mo" status
  c "data moved to another disk, called by the home's name" -- "$home/.acme/app/bin/stillfail" status
  c "data moved to another disk, called by its own path" -- "$work/disk/acme/app/bin/stillfail" status
  c "a release in no product's directory" -- "$home/plain/app/bin/stillfail" status
  c "a release deeper in a dot directory" -- "$home/.deep/er/app/bin/stillfail" status
  c "a release in a folder named ..." -- "$home/.../app/bin/stillfail" status
  c "run by sh, as the desktop apps do" -- sh "$mo" status
  at="$home/.monoid/app/bin" c "by a relative path" -- ./stillfail status
  at="$home/.monoid" c "by a path with .." -- app/station/../bin/stillfail status
  at="$home/.acme/app" c "by a relative path, in a folder reached through a link" "PWD=$home/.acme/app" -- bin/stillfail status
  path="$bin:" c "found on PATH" -- monoid status
  c "STILLFAIL_DATA" "STILLFAIL_DATA=$work/data of mine" -- "$sf" status
  c "STILLFAIL_DATA empty" STILLFAIL_DATA= -- "$mo" status
  c "STILLFAIL_REPLACE_APP" "STILLFAIL_REPLACE_APP=$home/.monoid/app" -- "$sf" status
  c "STILLFAIL_STATION_BIN" "STILLFAIL_STATION_BIN=$work/other-station" -- "$sf" status
  path="$work/path:" c "STILLFAIL_STATION_BIN found on PATH" STILLFAIL_STATION_BIN=node -- "$sf" status
  # The launcher's commands.
  c "start" -- "$sf" start --port 4761
  c "status with options" -- "$sf" status --json "a b" ''
  c "status' exit code" FAKE_EXIT=3 -- "$sf" status
  c "status by the signal's code" FAKE_EXIT=143 -- "$sf" status
  c "station status" -- "$sf" station status --json
  c "station id" -- "$sf" station id
  c "station id --json, monoid's" -- "$bin/monoid" station id --json
  c "station enroll" -- "$sf" station enroll https://cloud.example.test tok-1 --provider comma --lock abc --join
  c "station enroll, its stdin" FAKE_STDIN=1 -- "$sf" station enroll https://cloud.example.test -
  c "lock status" -- "$sf" lock status
  c "lock reset" -- "$sf" lock reset --workspace "w 1"
  c "engine" -- "$sf" engine
  c "heap" -- "$sf" heap
  c "heap --json" -- "$sf" heap --json
  # worktree: the Pion station's.
  c "worktree" -- "$sf" worktree add --detach "a path/x" HEAD
  c "worktree with nothing more" -- "$sf" worktree
  c "-C <repo> worktree" -- "$sf" -C "$home/a dir" worktree add -b topic x
  c "-C<repo> worktree" -- "$sf" "-C$home/a dir" worktree add -B topic x origin/main
  c "-C '' worktree" -- "$sf" -C '' worktree add x
  c "worktree, STILLFAIL_STATION_PION" "STILLFAIL_STATION_PION=$work/other-pion" -- "$sf" worktree add x
  c "worktree, STILLFAIL_STATION_PION not executable" "STILLFAIL_STATION_PION=$work/not-executable" -- "$sf" worktree add x
  c "worktree, STILLFAIL_STATION_PION a folder" "STILLFAIL_STATION_PION=$work" -- "$sf" worktree add x
  c "worktree, STILLFAIL_STATION_ENGINE=node" STILLFAIL_STATION_ENGINE=node -- "$sf" -C repo worktree add x
  c "worktree, STILLFAIL_STATION_ENGINE=pion" STILLFAIL_STATION_ENGINE=pion -- "$sf" worktree add x
  c "worktree, a release without the Pion station" -- "$home/.no-pion/app/bin/stillfail" worktree add x
  c "worktree, a clone" -- "$home/a clone/bin/stillfail" worktree add x
  c "worktree's exit code" FAKE_EXIT=128 -- "$sf" worktree add x
  c "-C <repo> something else" -- "$sf" -C repo status
  c "-C <repo> alone" -- "$sf" -C repo
  c "-C alone" -- "$sf" -C
  c "-C<repo> alone" -- "$sf" -Crepo
  c "-C<repo> something else" -- "$sf" -Crepo status
  # admin: the Pion station, else a clone's admin CLI by Node.
  c "admin" -- "$sf" admin
  c "admin, every kind of argument" -- "$sf" admin users get '' 'a b' 'say "hi"' "it's" 'back\slash\' $'a\nline' '*' '$HOME' '--json' -- 'é 中文'
  c "admin as monoid" -- "$bin/monoid" admin whoami
  c "admin by monoid's release path" -- "$mo" admin whoami
  c "admin, STILLFAIL_CMD" STILLFAIL_CMD=acme -- "$sf" admin whoami
  c "admin, STILLFAIL_DATA and a --data" "STILLFAIL_DATA=$work/d" -- "$sf" admin --data mine whoami
  c "admin, STILLFAIL_STATION_PION" "STILLFAIL_STATION_PION=$work/other-pion" -- "$sf" admin whoami
  c "admin, STILLFAIL_STATION_PION not executable" "STILLFAIL_STATION_PION=$work/not-executable" -- "$sf" admin whoami
  c "admin, STILLFAIL_STATION_PION a folder" "STILLFAIL_STATION_PION=$work" -- "$sf" admin whoami
  c "admin, STILLFAIL_STATION_ENGINE=node" STILLFAIL_STATION_ENGINE=node -- "$sf" admin whoami
  c "admin, a release without the Pion station" -- "$home/.no-pion/app/bin/stillfail" admin users get 'a b' ''
  c "admin, its stdin and exit code" FAKE_STDIN=1 FAKE_EXIT=9 -- "$sf" admin whoami
  c "admin, STILLFAIL_NODE" "STILLFAIL_NODE=$work/other-node" -- "$home/a clone/bin/stillfail" admin whoami
  path="$work/path:" c "admin, STILLFAIL_NODE not there: the clone's own, not PATH's" "STILLFAIL_NODE=$work/none" -- "$home/a clone/bin/stillfail" admin whoami
  c "admin, STILLFAIL_NODE a folder" "STILLFAIL_NODE=$work" -- "$home/a clone/bin/stillfail" admin whoami
  path="$work/path:" c "admin, PATH's Node" -- "$home/a clone without Node/bin/stillfail" admin whoami
  c "admin, a clone (admin-cli.ts)" -- "$home/a clone/bin/stillfail" admin whoami
  c "admin, a clone with no Node" -- "$home/a clone without Node/bin/stillfail" admin whoami
  c "admin, a clone with no Node, STILLFAIL_CMD" STILLFAIL_CMD=acme -- "$home/a clone without Node/bin/stillfail" admin whoami
  # update: the launcher's word for the installer, which it becomes, told the data and what the launcher said.
  c "update" FAKE_PLAN="$work/plan" -- "$sf" update
  c "update --beta" FAKE_PLAN="$work/plan" -- "$sf" update --beta
  c "update --stable, monoid's" FAKE_PLAN="$work/plan" -- "$bin/monoid" update --stable
  c "update, STILLFAIL_DATA and STILLFAIL_STATION_BIN" FAKE_PLAN="$work/plan" "STILLFAIL_DATA=$work/d" "STILLFAIL_STATION_BIN=$work/other-station" -- "$sf" update
  c "update, the launcher's exit code" FAKE_PLAN="$work/plan" FAKE_EXIT=7 -- "$sf" update
  c "update, no installer named" FAKE_PLAN="$work/plan-none" -- "$sf" update
  c "update with no launcher" FAKE_PLAN="$work/plan" -- "$home/.no-station/app/bin/stillfail" update
  c "update --nightly" -- "$sf" update --nightly
  c "update --Beta" -- "$sf" update --Beta
  c "update --beta and more" -- "$sf" update --beta x
  c "update ''" -- "$sf" update ''
  # replace: the launcher's --status and --wait (a child of the sh's, the program itself now), --restore's installer, and
  # what is wrong with what it was given.
  c "child: replace --status" -- "$sf" replace --status
  c "child: replace --status, its exit code" FAKE_EXIT=4 -- "$sf" replace --status
  c "child: replace --wait" -- "$sf" replace --wait --until-pr 8270 --until-fix FB-1 --until-commit abc --until-version 1.2 --until-after 1.1 --hold --clear
  c "child: replace --status, monoid's, STILLFAIL_DATA" "STILLFAIL_DATA=$work/d" -- "$bin/monoid" replace --status
  c "replace --status with no launcher" -- "$home/.no-station/app/bin/stillfail" replace --status
  c "replace --wait alone" -- "$sf" replace --wait
  c "replace --wait --no-hold" -- "$sf" replace --wait --no-hold
  c "replace --restore" FAKE_PLAN="$work/plan" -- "$sf" replace --restore
  c "replace --restore, no installer named" FAKE_PLAN="$work/plan-none" -- "$sf" replace --restore
  c "replace --status --bogus" -- "$sf" replace --status --bogus
  c "replace --dist with no directory" -- "$sf" replace --dist
  c "replace --main with no file" -- "$sf" replace --main
  c "replace --reader with no file" -- "$sf" replace --reader
  c "replace --note with no text" -- "$sf" replace --note
  c "replace --until-pr with no number" -- "$sf" replace --until-pr
  c "replace --until-fix with nothing" -- "$sf" replace x --until-fix
  c "replace --until-commit with nothing" -- "$sf" replace --until-commit
  c "replace --until-version with nothing" -- "$sf" replace --until-version
  c "replace --until-after with nothing" -- "$sf" replace --until-after
  c "replace --until-what" -- "$sf" replace --until-what 1
  c "replace, two sources" -- "$sf" replace a b
  c "replace --" -- "$sf" replace --
  # What is no command: the usage, 2.
  c "nothing" -- "$sf"
  c "an unknown word" -- "$sf" frobnicate
  c "--help" -- "$sf" --help
  c "--version" -- "$sf" --version
  c "job, stillfail-cli's own word" -- "$sf" job notify x
  c "stillfail, stillfail-cli's own word" -- "$sf" stillfail status
  c "an empty word" -- "$sf" ''
  c "station alone" -- "$sf" station
  c "station something else" -- "$sf" station frobnicate
  c "lock alone" -- "$sf" lock
  c "lock something else" -- "$sf" lock open
  c "STATUS in capitals" -- "$sf" STATUS
  c "screen-service, Windows' own" -- "$sf" screen-service status
  # What cannot be run, which each shell says in words of its own: the file named, and POSIX' code for it.
  c "exec 127: the launcher not there" -- "$home/.no-station/app/bin/stillfail" status
  c "exec 126: STILLFAIL_STATION_BIN not executable" "STILLFAIL_STATION_BIN=$work/not-executable" -- "$sf" station id
}

put() { for app in "${apps[@]}"; do cp "$1" "$app/bin/stillfail"; chmod 755 "$app/bin/stillfail"; done; }
side=old count=0; put "$reference"; cases
side=new count=0; put "$ROOT/bin/stillfail"; cases

for i in $(seq 1 "$count"); do
  old="$work/out/old/$i" new="$work/out/new/$i"
  case "${names[i]}" in
    "exec "*)
      posix="${names[i]#exec }"; posix="${posix%%:*}"
      # (macOS' sh, bash 3.2, ends 1 on either)
      case "$(cat "$old.code")" in "$posix"|1) ;; *) echo "FAIL: ${names[i]}: was $(cat "$old.code")" >&2; failed=1 ;; esac
      [ "$(cat "$new.code")" = "$posix" ] || { echo "FAIL: ${names[i]}: is $(cat "$new.code")" >&2; failed=1; }
      for f in "$old" "$new"; do grep -o "$work/[^:]*" "$f.stderr" | grep -v '/bin/stillfail$' | head -1 > "$f.named"; done
      what="stdout named"; [ -s "$new.named" ] || { echo "FAIL: ${names[i]}: the file is not named" >&2; failed=1; } ;;
    "child: "*)
      # (run by the sh as its child, become now: all but which process it is)
      for f in "$old" "$new"; do grep -v '^the process started$\|^another process$' "$f.stdout" > "$f.stdout-pid" || true; done
      what="code stdout-pid stderr" ;;
    *) what="code stdout stderr" ;;
  esac
  for part in $what; do
    if ! cmp -s "$old.$part" "$new.$part"; then
      failed=1
      echo "FAIL: ${names[i]}: $part is not the same (- as it was, + now)" >&2
      diff -u "$old.$part" "$new.$part" | tail -n +3 >&2 || true
    fi
  done
done
# (a case that ran nothing the same way on both sides proves nothing)
ran="$(grep -l '^ran ' "$work"/out/new/*.stdout | wc -l | tr -d ' ')"
grep -L 'the process started' $(grep -l '^ran ' "$work"/out/new/*.stdout) | grep . >&2 && { echo "FAIL: not the process started" >&2; failed=1; }
# (and each launcher's `update` asked the same of it)
asked="$(cat "$work"/out/new/*.stderr | grep -c '^asked=<update>$' || true)"
[ "$asked" -ge 8 ] || { echo "FAIL: the launcher's update asked $asked times" >&2; failed=1; }
[ "$failed" = 0 ] || exit 1
[ "$count" -ge 40 ] && [ "$ran" -ge 40 ] || { echo "FAIL: $count cases, $ran of them run" >&2; exit 1; }
echo "[PASS] bin/stillfail and stillfail-cli: $count calls as they were ($ran run a program, the others answer by themselves)"
