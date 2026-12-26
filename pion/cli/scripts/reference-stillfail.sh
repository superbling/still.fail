#!/bin/sh
# What stillfail-cli's `stillfail` (packages/main_cli) is held to on Unix: the commands it took over, word for word as
# bin/stillfail had them in sh (git show 2dee5a1e60:bin/stillfail; `update` and `replace`: git show 82b11c2ca2:bin/stillfail),
# which parity-stillfail.sh runs beside it. A command meant to change changes here too.
set -eu
# Called through a link (~/.local/bin/stillfail): the app is where the link points.
# Avoid `$(readlink -f ... || echo "$0")`: macOS BSD `readlink -f` prints a partial path to stdout before exiting
# non-zero when a target component is missing or mid-swap, which would concatenate two lines into `self`.
if ! self=$(readlink -f "$0" 2>/dev/null) || [ -z "$self" ]; then
  self=$0
fi
here=${STILLFAIL_REPLACE_APP:-$(cd "$(dirname "$self")/.." && pwd)}
# (this call's alone: no program it runs is told it, as stillfail-cli takes it out)
unset STILLFAIL_REPLACE_APP
# Whose station this is: its product's data directory beside still.fail's (~/.monoid, client/i18n/brand.ts). Called as
# another product's command (`monoid`: the installer links it so), that product's, whether its data is there now or not
# (on a disk not connected, or taken away): never still.fail's instead. Called as stillfail (ember its name before) from
# a release in such a directory (~/.monoid/app/bin/stillfail, as the app calls it), that directory's, by the path it was
# called by before any link is followed (data moved to another disk is called by its home's name still). `named` when
# either said whose.
own=$HOME/.stillfail
named=""
case "$(basename "$0")" in
  stillfail|stillfail-*|ember)
    for at in "$(cd "$(dirname "$0")/.." 2>/dev/null && pwd -L)" "$here"; do
      case "$at" in "$HOME"/.*/app) ;; *) continue ;; esac
      name=${at#"$HOME"/.}
      name=${name%/app}
      case "$name" in ""|.|..|*/*) continue ;; esac
      own=$HOME/.$name named=yes
      break
    done ;;
  *) own=$HOME/.$(basename "$0") named=yes ;;
esac
data=${STILLFAIL_DATA:-$own}
station=${STILLFAIL_STATION_BIN:-$here/mesh/target/release/stillfail-station}

# Runs `stillfail-station`.
run_station_update() {
  [ -x "$station" ] || { echo "stillfail: $here is not an installed release (no $station)" >&2; exit 1; }
  "$station" update "$@"
}

# stillfail replace: local bundle or overlay replacement, conditional auto-update wait, status, revert, and restore.
replace_cmd() {
  app=$here
  mode="" source="" dist="" main_f="" reader_f="" note="" no_hold="" clear="" hold=""
  set -- "$@"
  # Parse arguments into mode and wait specs (newline-separated in $waits).
  waits=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --status) mode=status; shift ;;
      --revert) mode=revert; shift ;;
      --restore) mode=restore; shift ;;
      --wait) mode=wait; shift ;;
      --clear) clear=yes; shift ;;
      --hold) hold=yes; shift ;;
      --no-hold) no_hold=yes; shift ;;
      --dist) [ $# -ge 2 ] || { echo "stillfail replace: --dist requires a directory" >&2; exit 2; }; dist=$2; shift 2 ;;
      --main) [ $# -ge 2 ] || { echo "stillfail replace: --main requires a file" >&2; exit 2; }; main_f=$2; shift 2 ;;
      --reader) [ $# -ge 2 ] || { echo "stillfail replace: --reader requires a file" >&2; exit 2; }; reader_f=$2; shift 2 ;;
      --note) [ $# -ge 2 ] || { echo "stillfail replace: --note requires text" >&2; exit 2; }; note=$2; shift 2 ;;
      --until-pr) [ $# -ge 2 ] || { echo "stillfail replace: --until-pr requires a number" >&2; exit 2; }; waits="${waits}pr:$2
"; shift 2 ;;
      --until-fix) [ $# -ge 2 ] || { echo "stillfail replace: --until-fix requires FB-N" >&2; exit 2; }; waits="${waits}fix:$2
"; shift 2 ;;
      --until-commit) [ $# -ge 2 ] || { echo "stillfail replace: --until-commit requires a commit SHA" >&2; exit 2; }; waits="${waits}commit:$2
"; shift 2 ;;
      --until-version) [ $# -ge 2 ] || { echo "stillfail replace: --until-version requires a version" >&2; exit 2; }; waits="${waits}version:$2
"; shift 2 ;;
      --until-after) [ $# -ge 2 ] || { echo "stillfail replace: --until-after requires a version" >&2; exit 2; }; waits="${waits}after:$2
"; shift 2 ;;
      --*) echo "stillfail replace: unknown option $1" >&2; exit 2 ;;
      *)
        if [ -n "$source" ]; then echo "stillfail replace: unexpected argument $1" >&2; exit 2; fi
        source=$1; shift ;;
    esac
  done

  if [ "$mode" = status ]; then
    run_station_update --replace-status --app "$app" --data "$data"
    return $?
  fi
  if [ "$mode" = restore ]; then
    plan=$(run_station_update --app "$app" --data "$data") || exit $?
    script=""
    while IFS='=' read -r key value; do
      case $key in
        script) script=$value ;;
        STILLFAIL_ORIGIN|STILLFAIL_CHANNEL|STILLFAIL_RELEASE_SHA256|STILLFAIL_RELEASE_BUILD|STILLFAIL_NODE_SHA256|STILLFAIL_INSTALL_LANG|STILLFAIL_ARCHIVE) export "$key=$value" ;;
      esac
    done <<PLAN
$plan
PLAN
    [ -n "$script" ] || { echo "stillfail replace --restore: no installer to run" >&2; exit 1; }
    STILLFAIL_DATA=$data exec sh "$script"
  fi
  if [ "$mode" = wait ]; then
    if [ -z "$clear" ] && [ -z "$hold" ] && [ -z "$waits" ]; then
      echo "usage: stillfail replace --wait (--until-pr N | --until-fix FB-N | --until-commit SHA | --until-version V | --until-after V | --hold | --clear)" >&2
      exit 2
    fi
    set -- --replace-wait --data "$data"
    [ -z "$clear" ] || set -- "$@" --clear
    [ -z "$hold" ] || set -- "$@" --hold
    if [ -n "$waits" ]; then
      old_ifs=$IFS; IFS='
'
      for w in $waits; do [ -n "$w" ] && set -- "$@" --until "$w"; done
      IFS=$old_ifs
    fi
    run_station_update "$@"
    return $?
  fi

  # Acquire install.lock to serialize with official updates and concurrent replacements.
  tmp=$(mktemp -d)
  lock_dir="$data/run/install.lock"
  mkdir -p "$data/run"
  waited=0
  until mkdir "$lock_dir" 2>/dev/null; do
    holder=$(cat "$lock_dir/pid" 2>/dev/null || true)
    if { [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; } || [ "$waited" -ge 300 ]; then rm -rf "$lock_dir"; continue; fi
    sleep 1
    waited=$((waited + 1))
  done
  echo $$ > "$lock_dir/pid"
  trap 'rm -rf "$tmp" "$lock_dir" "$app.new" "${STILLFAIL_REPLACE_COPY:-}"' EXIT

  station_json="$data/run/station.json"
  said() { sed -n "s/.*\"$1\": *\([0-9]*\).*/\1/p" "$station_json" 2>/dev/null | head -1; }
  pid=""
  if [ -f "$station_json" ]; then
    pid=$(said pid)
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      case "$(ps -p "$pid" -o command= 2>/dev/null)" in
        *stillfail-station*) ;;
        *) [ -n "${STILLFAIL_REPLACE_ALLOW_PID:-}" ] || pid="" ;;
      esac
    else
      pid=""
    fi
  fi

  if [ "$mode" = revert ]; then
    [ -d "$data/app.before-replace" ] || { echo "stillfail replace --revert: no backup at $data/app.before-replace" >&2; exit 1; }
    started=$(said startedAt)
    rm -rf "$app.old"
    [ -d "$app" ] && mv "$app" "$app.old"
    mv "$data/app.before-replace" "$app"
    if [ -n "$pid" ] && [ -n "$(said handoff)" ]; then
      rm -f "$data/run/handoff-failed"
      kill -USR2 "$pid"
      handed=""
      limit=${STILLFAIL_REPLACE_WAIT:-180}
      poll=${STILLFAIL_REPLACE_POLL:-1}
      i=0
      while [ "$i" -lt "$limit" ]; do
        sleep "$poll"
        i=$((i + 1))
        if [ "$(said startedAt)" != "$started" ]; then handed=yes; break; fi
        [ -f "$data/run/handoff-failed" ] && break
      done
      if [ -z "$handed" ]; then
        mv "$app" "$data/app.before-replace"
        [ -d "$app.old" ] && mv "$app.old" "$app"
        echo "stillfail replace --revert: handoff failed; kept previous build" >&2
        exit 1
      fi
    fi
    rm -rf "$app.old"
    run_station_update --replace-reconcile-revert --data "$data"
    echo "stillfail replace: reverted to official backup"
    return 0
  fi

  # Bundle or overlay replacement.
  set -- --replace-prepare --app "$app" --data "$data" --stage "$tmp/stage"
  [ -z "$source" ] || set -- "$@" --source "$source"
  [ -z "$dist" ] || set -- "$@" --dist "$dist"
  [ -z "$main_f" ] || set -- "$@" --main "$main_f"
  [ -z "$reader_f" ] || set -- "$@" --reader "$reader_f"
  [ -z "$note" ] || set -- "$@" --note "$note"
  run_station_update "$@" >/dev/null

  # Preserve official baseline backup once (never overwrite on consecutive replacements).
  created_backup=""
  if [ ! -d "$data/app.before-replace" ] && [ ! -f "$app/OVERRIDE" ] && [ -d "$app" ]; then
    cp -pPR "$app" "$data/app.before-replace"
    created_backup=yes
  fi

  started=$(said startedAt)
  rm -rf "$app.old" "$app.new"
  if ! mv "$tmp/stage" "$app.new"; then
    rm -rf "$app.new"
    exit 1
  fi
  if [ -d "$app" ]; then
    if ! mv "$app" "$app.old"; then
      rm -rf "$app.new"
      exit 1
    fi
  fi
  if ! mv "$app.new" "$app"; then
    [ -d "$app.old" ] && [ ! -e "$app" ] && mv "$app.old" "$app"
    rm -rf "$app.new"
    exit 1
  fi

  # Write autoUpdateWhen (pausing autoUpdate) BEFORE handover so even an older hotfix bundle boots paused.
  cfg_file="${STILLFAIL_CONFIG:-$data/config.json}"
  had_cfg=""
  if [ -f "$cfg_file" ]; then
    cp -p "$cfg_file" "$tmp/config.before.json"
    had_cfg=yes
  fi
  if [ -z "$no_hold" ]; then
    set -- --replace-wait --direct --app "$app" --data "$data"
    if [ -n "$waits" ]; then
      old_ifs=$IFS; IFS='
'
      for w in $waits; do [ -n "$w" ] && set -- "$@" --until "$w"; done
      IFS=$old_ifs
    else
      set -- "$@" --hold
    fi
    if ! run_station_update "$@"; then
      rm -rf "$app.failed"
      mv "$app" "$app.failed" && { mv "$app.old" "$app" || mv "$app.failed" "$app"; }
      rm -rf "$app.failed"
      [ -n "$created_backup" ] && rm -rf "$data/app.before-replace"
      if [ -n "$had_cfg" ]; then cp -p "$tmp/config.before.json" "$cfg_file"; else rm -f "$cfg_file"; fi
      exit 1
    fi
  fi

  if [ -n "$pid" ] && [ -n "$(said handoff)" ]; then
    rm -f "$data/run/handoff-failed"
    kill -USR2 "$pid"
    handed=""
    limit=${STILLFAIL_REPLACE_WAIT:-180}
    poll=${STILLFAIL_REPLACE_POLL:-1}
    i=0
    while [ "$i" -lt "$limit" ]; do
      sleep "$poll"
      i=$((i + 1))
      if [ "$(said startedAt)" != "$started" ]; then handed=yes; break; fi
      [ -f "$data/run/handoff-failed" ] && break
    done
    if [ -z "$handed" ]; then
      rm -rf "$app.failed"
      mv "$app" "$app.failed" && { mv "$app.old" "$app" || mv "$app.failed" "$app"; }
      rm -rf "$app.failed"
      [ -n "$created_backup" ] && rm -rf "$data/app.before-replace"
      if [ -n "$had_cfg" ]; then cp -p "$tmp/config.before.json" "$cfg_file"; else rm -f "$cfg_file"; fi
      echo "stillfail replace: handoff failed; rolled back to previous build" >&2
      exit 1
    fi
  fi
  rm -rf "$app.old"
  echo "stillfail replace: replaced $app"
}

case "${1:-} ${2:-}" in
  "replace "*)
    shift
    case "${1:-}" in
      --status|--wait|--restore) replace_cmd "$@" ;;
      *)
        if [ -z "${STILLFAIL_REPLACE_COPY:-}" ]; then
          dir=$(mktemp -d "${TMPDIR:-/tmp}/stillfail-replace.XXXXXX")
          cp "$self" "$dir/stillfail"
          STILLFAIL_REPLACE_COPY=$dir STILLFAIL_REPLACE_APP=$here STILLFAIL_DATA=$data exec sh "$dir/stillfail" replace "$@"
        fi
        trap 'rm -rf "$STILLFAIL_REPLACE_COPY"' EXIT
        replace_cmd "$@" ;;
    esac ;;
  "update "*)
    # The channel's latest release, verified by this release's station (its `update`: its signature, newer than this
    # one) and installed by the installer this release carries, told what it must hash to (scripts/release-sign.ts).
    # Not the cloud's installer: whoever serves it could put anything here.
    # (one flag at most, as Windows' had it: the sh before took `update --beta <anything>` on to the launcher)
    case "$#:${2:-}" in 1:|2:--beta|2:--stable) ;; *) echo "usage: stillfail update [--beta|--stable]" >&2; exit 2 ;; esac
    shift
    [ -x "$station" ] || { echo "stillfail update: $here is not an installed release (no $station)" >&2; exit 1; }
    plan=$("$station" update "$@" --app "$here" --data "$data") || exit $?
    script=""
    while IFS='=' read -r key value; do
      case $key in
        script) script=$value ;;
        STILLFAIL_ORIGIN|STILLFAIL_CHANNEL|STILLFAIL_RELEASE_SHA256|STILLFAIL_RELEASE_BUILD|STILLFAIL_NODE_SHA256|STILLFAIL_INSTALL_LANG|STILLFAIL_ARCHIVE) export "$key=$value" ;;
      esac
    done <<PLAN
$plan
PLAN
    [ -n "$script" ] || { echo "stillfail update: no installer to run" >&2; exit 1; }
    STILLFAIL_DATA=$data exec sh "$script" ;;
  "start "*) shift; exec "$station" run --app "$here" --data "$data" "$@" ;;
  "station enroll") shift 2; exec "$station" enroll "$@" --data "$data" ;;
  "status "*) shift; exec "$station" status "$@" --data "$data" ;;
  "station status") shift 2; exec "$station" status "$@" --data "$data" ;;
  "station id") shift 2; exec "$station" id "$@" --data "$data" ;;
  "lock status"|"lock reset") what=$2; shift 2; exec "$station" lock "$what" "$@" --data "$data" ;;
  "engine "*) shift; exec "$station" engine "$@" --data "$data" ;;
  "heap "*) shift; exec "$station" heap "$@" --data "$data" ;;
  "worktree "*|"worktree"|"-C "*|"-C"*)
    if [ "${1:-}" = "-C" ]; then
      [ $# -ge 3 ] && [ "${3:-}" = "worktree" ] || { echo "usage: stillfail [-C <repo>] worktree add [--detach|-d|-b <branch>|-B <branch>] <path> [<commit-ish>]" >&2; exit 2; }
      repo_dir=$2
      shift 3
      set -- -C "$repo_dir" "$@"
    elif [ "${1:-}" != "worktree" ]; then
      case "${1:-}" in
        -C?*)
          [ $# -ge 2 ] && [ "${2:-}" = "worktree" ] || { echo "usage: stillfail [-C <repo>] worktree add [--detach|-d|-b <branch>|-B <branch>] <path> [<commit-ish>]" >&2; exit 2; }
          repo_dir=${1#-C}
          shift 2
          set -- -C "$repo_dir" "$@" ;;
        *)
          echo "usage: stillfail [-C <repo>] worktree add [--detach|-d|-b <branch>|-B <branch>] <path> [<commit-ish>]" >&2; exit 2 ;;
      esac
    else
      shift
    fi
    pion_bin=${STILLFAIL_STATION_PION:-$here/station/stillfail-station-pion}
    if [ -x "$pion_bin" ] && [ ! -d "$pion_bin" ]; then
      exec "$pion_bin" worktree "$@"
    fi
    echo "stillfail worktree: $pion_bin cannot be run; reinstall still.fail" >&2
    exit 1 ;;
  "admin "*)
    # The Pion station's admin CLI, else in a clone Node's (bin/admin-cli.ts), told the data as
    # $STILLFAIL_DATA; a --data of the person's own wins.
    shift
    cmd=${STILLFAIL_CMD:-$(basename "$0")}
    pion_bin=${STILLFAIL_STATION_PION:-$here/station/stillfail-station-pion}
    if [ -x "$pion_bin" ] && [ ! -d "$pion_bin" ]; then
      STILLFAIL_CMD=$cmd STILLFAIL_DATA=$data exec "$pion_bin" admin "$@"
    fi
    # Node: $STILLFAIL_NODE, else the release's own, else the PATH's.
    node=""
    for at in "${STILLFAIL_NODE:-}" "$here/node/bin/node"; do
      [ -n "$at" ] && [ -x "$at" ] && [ ! -d "$at" ] && { node=$at; break; }
    done
    [ -n "$node" ] || node=$(command -v node 2>/dev/null || true)
    entry=""
    [ ! -f "$here/bin/admin-cli.ts" ] || entry=$here/bin/admin-cli.ts
    if [ -n "$node" ] && [ -n "$entry" ]; then
      STILLFAIL_CMD=$cmd STILLFAIL_DATA=$data exec "$node" "$entry" "$@"
    fi
    echo "stillfail admin: $pion_bin cannot be run; update ($cmd update) or reinstall still.fail" >&2
    exit 1 ;;
  *) echo "usage: stillfail start [--port N] | stillfail move <folder> | stillfail status | stillfail engine | stillfail update [--beta|--stable] | stillfail station enroll <cloud-origin> <token> [--provider comma] [--lock <hash>] [--join | --stay] | stillfail station id | stillfail lock status | stillfail lock reset [--workspace <id>] | stillfail heap | stillfail [-C <repo>] worktree <args> | stillfail admin <command>" >&2; exit 2 ;;
esac
