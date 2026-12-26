#!/bin/sh
# The checks for what changed. Two kinds:
#   quick: what a commit or push touches, in seconds (icons, TypeScript); the git hooks (.githooks) run it, on
#          whoever commits or pushes, so merging stays quick.
#   full:  that, the tests, cloud's tests, the core's tests, the web against the real iroh wasm, Rust:
#          minutes. Run before a deploy on what the deploy carries.
#
#   sh scripts/check.sh commit        quick, on what is staged (pre-commit)
#   sh scripts/check.sh push <range>  quick, on what a push carries (pre-push), e.g. origin/main..HEAD
#   sh scripts/check.sh full <range>  full, on what the range changed
#   sh scripts/check.sh all           full, as if every file changed
#
# STILLFAIL_CHECK_PART="<part> …" (ts, cloud-tests, station, station-tests, core) runs only those parts of
# it: ts the icons, the clients' types and bindings, TypeScript, release notes and the tests run by node (web, scripts;
# cloud's too when no part is named); cloud-tests the cloud's tests (cloud/test);
# station the station (station/: its typecheck) and its native parts' own
# tests (station/native); station-tests the station's tests (station/test), all of them or, with
# STILLFAIL_STATION_SHARD="<i>/<n>", the i-th slice of n; core client/'s Rust (the core's native shells: iroh for the
# web and the apps' IO). Unset: all of them.
#
# The steps run side by side, each as soon as what it needs is there (a directory's node_modules: `prep`); each one's
# output is kept to itself, and they are reported in the order they are listed here, as each is done, with the seconds
# it took (the end of its output when it failed). A run takes as long as its longest step, not all of them.
#
# STILLFAIL_SKIP_RUST_TESTS=1 leaves out the native parts' Rust tests (station/native's, the mesh transport's, client/'s):
# CI runs those tests separately. STILLFAIL_CHECK_PART=rust runs the Rust tests alone. STILLFAIL_RUST_CRATE names
# one of launcher, runner, mesh, screen, screen-linux, mesh-transport or client for a CI shard.
#
set -eu
cd "$(dirname "$0")/.."
# A git hook runs this with the repository's own GIT_DIR set: a test's `git init` in a directory of its own then made
# this repository bare (every worktree of it refused after), and its commits went on the branch being committed. The
# directory says which repository this is. The index a commit names (`commit -a`: one of its own, git's still as before
# it) stays for what is read here of what it holds, and is given to the steps that say `index` alone (step).
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_PREFIX GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
export PATH="$HOME/.cargo/bin:$PATH"
# One-off builds: incremental state only fills target/, and sccache (if set as the rustc wrapper) skips
# incremental crates.
export CARGO_INCREMENTAL=0

mode=${1:-commit}
full=0
# A commit that concludes a merge (main merged into a branch) is checked against what is merged in: what the branch has
# that main does not, as CI checks it. Against HEAD it would be all main got meanwhile, none of it this commit's.
against=HEAD
if [ "$mode" = commit ] && git rev-parse -q --verify MERGE_HEAD > /dev/null; then against=MERGE_HEAD; fi
case "$mode" in
  commit) changed=$(git -c core.quotePath=false diff --cached --name-only --diff-filter=ACMRD "$against" 2>/dev/null || git -c core.quotePath=false diff --cached --name-only --diff-filter=ACMRD) ;;
  push) range=${2:?push needs a range}; changed=$(git -c core.quotePath=false diff --name-only "$range") ;;
  full) full=1; range=${2:?full needs a range}; changed=$(git -c core.quotePath=false diff --name-only "$range") ;;
  all) full=1; changed=$(git -c core.quotePath=false ls-files) ;;
  # Run the same selectors as the CI jobs. Only reaching the end proves a shortcut safe.
  plan-linux)
    full=1
    changed=$(cat)
    STILLFAIL_CHECK_PART=ts
    unset STILLFAIL_NO_PREP
    ;;
  plan-base|base-deps)
    full=1
    changed=$(cat)
    STILLFAIL_CHECK_PART="station core cloud-tests"
    STILLFAIL_SKIP_RUST_TESTS=1
    if [ "$mode" = plan-base ]; then STILLFAIL_CHECK_LINUX_RUNS=1; fi
    ;;
  *) echo "usage: sh scripts/check.sh commit | push <range> | full <range> | all" >&2; exit 2 ;;
esac
[ -n "$changed" ] || exit 0
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# Share Node's compile cache across all script checks and tests in this run so TypeScript stripping and module
# compilation (typescript, scripts/lex.ts, scripts/native.ts, etc.) happen once instead of in every child process.
case "$mode" in
  plan-linux|plan-base|base-deps) ;;
  *)
    if [ -z "${NODE_COMPILE_CACHE:-}" ]; then
      NODE_COMPILE_CACHE="$tmp/node-compile-cache"
      mkdir -p "$NODE_COMPILE_CACHE"
      export NODE_COMPILE_CACHE
    fi
    ;;
esac
touches() { printf '%s\n' "$changed" 2>/dev/null | grep -qE "$1"; }
# (those of $1 but not of $2)
touches_but() { printf '%s\n' "$changed" 2>/dev/null | grep -E "$1" | grep -qvE "$2"; }
# Under Bash (scripts/plan.sh's plan-base/plan-linux), match small change lists in-process with [[ =~ ]] instead of
# forking grep ~110 times per run. Kept inside eval so POSIX sh (dash) never parses Bash regex syntax.
if [ -n "${BASH_VERSION:-}" ]; then
  eval '
    _check_many=0
    _check_paths=()
    while IFS= read -r _cp; do
      _check_paths+=("$_cp")
      if (( ${#_check_paths[@]} > 16 )); then _check_many=1; break; fi
    done <<< "$changed"
    touches() {
      if (( _check_many )); then printf "%s\n" "$changed" 2>/dev/null | grep -qE "$1"; return; fi
      local _cp
      for _cp in "${_check_paths[@]}"; do
        [[ $_cp =~ $1 ]] && return 0
      done
      return 1
    }
    touches_but() {
      if (( _check_many )); then printf "%s\n" "$changed" 2>/dev/null | grep -E "$1" | grep -qvE "$2"; return; fi
      local _cp
      for _cp in "${_check_paths[@]}"; do
        [[ $_cp =~ $1 ]] && ! [[ $_cp =~ $2 ]] && return 0
      done
      return 1
    }
  '
fi
# The lines this run's change adds to the files given (none for `all`, which checks what is, not what changed). A line
# it only moves (taken out of one of them, put in another as it was: a part moved into web/ui) is not added.
added() {
  case "$mode" in
    commit) git diff --cached -U0 "$against" -- "$@" 2>/dev/null || git diff --cached -U0 -- "$@" ;;
    push|full) git diff -U0 "$range" -- "$@" ;;
    *) ;;
  esac > "$tmp/diff"
  grep -E '^-[^-]' "$tmp/diff" | cut -c2- > "$tmp/taken" || true
  grep -E '^\+[^+]' "$tmp/diff" | cut -c2- | grep -vxF -f "$tmp/taken" | sed 's/^/+/' || true
}
# Whether this run does a part (STILLFAIL_CHECK_PART): any when it says none.
part() { [ -z "${STILLFAIL_CHECK_PART:-}" ] || case " $STILLFAIL_CHECK_PART " in *" $1 "*) true ;; *) false ;; esac; }

failed=""
n=0
light=""
# step [--inline] <name> [after <prep>…] [index] [heavy] <command…>: started now, in the background, once the preps it names
# are done. One that reads what the commit holds or the files git lists (`git ls-files`, `--cached`, `git show :<file>`) and
# makes no repository of its own says `index`: given the commit's index, it reads no file the commit takes away, and what
# is staged. Any other gets none: a test's `git add` would write to it (test/check-parts.test.ts holds each to that). A
# heavy one (compiling: Rust, Android) waits for the light ones listed before it: those run in real time (the core's
# mesh, the station's agents, cloud's workers) and on a machine all of whose cores compile they ran out of time.
step() {
  if [ "$1" = --inline ]; then shift; fi
  n=$((n + 1))
  printf '%s\n' "$1" > "$tmp/step.$n.name"
  shift
  waits=""
  while [ "$1" = after ]; do waits="$waits $2"; shift 2; done
  own_index=0
  if [ "$1" = index ]; then own_index=1; shift; fi
  before=""
  if [ "$1" = heavy ]; then before=$light; shift; else light="$light $n"; fi
  record_root_tests "$@"
  (
    set +e
    [ $own_index = 1 ] || unset GIT_INDEX_FILE
    for k in $before; do until [ -e "$tmp/step.$k.done" ]; do sleep 0.1; done; done
    start=$(date +%s)
    echo "$start" > "$tmp/step.$n.start"
    {
      ok=1
      for w in $waits; do ready "$w" || { echo "preparing $w failed:"; cat "$tmp/prep.$w.log"; ok=0; break; }; done
      [ $ok = 1 ] && "$@"
    } > "$tmp/step.$n.log" 2>&1
    echo "$? $(( $(date +%s) - start ))" > "$tmp/step.$n.part"
    mv "$tmp/step.$n.part" "$tmp/step.$n.done"
  ) &
  echo "$!" > "$tmp/step.$n.pid"
}
# prep <name> <command…>: something steps wait for (`after <name>`), started now in the background, once.
prep() {
  [ -z "${STILLFAIL_NO_PREP:-}" ] || { echo "check.sh: STILLFAIL_NO_PREP=1 forbids prep/wasm_pkg ($*)" >&2; exit 1; }
  [ -e "$tmp/prep.$1.log" ] && return 0
  : > "$tmp/prep.$1.log"
  name=$1; shift
  ( set +e; unset GIT_INDEX_FILE; "$@" > "$tmp/prep.$name.log" 2>&1; echo $? > "$tmp/prep.$name.part"; mv "$tmp/prep.$name.part" "$tmp/prep.$name.done" ) &
}
ready() {
  until [ -e "$tmp/prep.$1.done" ]; do sleep 0.1; done
  [ "$(cat "$tmp/prep.$1.done")" = 0 ]
}
# A parser gate must have an owner even on a clean runner.
parsed() {
  pname=$1; shift
  if [ -n "${STILLFAIL_NO_PREP:-}" ]; then
    echo "check.sh: cannot run parser gate in plan: $pname" >&2
    exit 1
  fi
  prep root deps .
  step "$pname" after root "$@"
}
# The steps started and not done, with how long each has run (and with `tail`, the end of each one's output so far).
running() {
  now=$(date +%s)
  k=0
  while [ $k -lt $n ]; do
    k=$((k + 1))
    [ -e "$tmp/step.$k.start" ] && [ ! -e "$tmp/step.$k.done" ] || continue
    echo "  … $(cat "$tmp/step.$k.name"): running, $((now - $(cat "$tmp/step.$k.start"))) s"
    [ -z "${1:-}" ] || tail -20 "$tmp/step.$k.log" | sed 's/^/      /'
  done
}
# Stopped (CI's time up, ^C): which steps were still running, and where each had got to, said before it ends (a
# check stopped after 10 minutes said only the last step done, not the one it waited for: 39468530573).
# And the test files still running under it, how long each had run: a step's output says only the tests that ended, and
# the one that hung never does (the station's tests stopped at 5 minutes, feat/outflow-tailcat, 41570711413).
below() { for c in $(pgrep -P "$1" 2>/dev/null); do echo "$c"; below "$c"; done; }
open_tests() {
  for p in $(below $$); do ps -o etime= -o args= -p "$p" 2>/dev/null; done | awk 'gsub(/\.test\.(ts|mts|mjs|js)/, "&") == 1 { for (i = 2; i <= NF; i++) if ($i ~ /\.test\.(ts|mts|mjs|js)$/) print "  ◦ " $1 " " $i }'
  # Each of them asked which of its tests runs, or what it still has open (station/test/setup-env.mjs), and the processes under it: the file alone did not say which test hung
  # (41597210040, test/sandbox.test.ts; the core's had nothing to answer it, 45381066232, test/web-sql-bounds.test.ts).
  hung=""
  # (One file each: the runner above them names them all.)
  for p in $(below $$); do ps -o args= -p "$p" 2>/dev/null | awk 'gsub(/\.test\.(ts|mts|mjs|js)/, "&") != 1 { exit 1 }' && kill -USR2 "$p" 2>/dev/null && hung="$hung $p"; done
  [ -n "$hung" ] || return 0
  # Until each has answered, half a second at most: the runner ends the job about a second after its signal, and a
  # whole second waited here was all of it (42939482348: test/screens.test.ts, hung with every test passed, was named
  # and the job ended before what it had open was said).
  w=0
  while [ $w -lt 5 ]; do
    answered=1
    for p in $hung; do [ -s "$STILLFAIL_TEST_HUNG/$p" ] || answered=0; done
    [ $answered = 0 ] || break
    sleep 0.1
    w=$((w + 1))
  done
  for p in $hung; do
    # (One that wrote nothing did not get to the signal: its thread held in a call, or the process ending. Its state
    # and the CPU it takes say which.)
    [ -s "$STILLFAIL_TEST_HUNG/$p" ] || ps -o pid= -o stat= -o pcpu= -o etime= -p "$p" 2>/dev/null | sed 's/^/    did not answer (pid, state, CPU %, since): /'
    sed 's/^/    /' "$STILLFAIL_TEST_HUNG/$p" 2>/dev/null
    for c in $(below "$p"); do ps -o pid= -o etime= -o args= -p "$c" 2>/dev/null | cut -c1-200 | sed 's/^/      under it: /'; done
  done
}
export STILLFAIL_TEST_HUNG="$tmp/hung"
mkdir -p "$STILLFAIL_TEST_HUNG"
active_steps() {
  _as_out=""
  _as_k=0
  while [ $_as_k -lt $n ]; do
    _as_k=$((_as_k + 1))
    [ -e "$tmp/step.$_as_k.start" ] && [ ! -e "$tmp/step.$_as_k.done" ] || continue
    _as_out="${_as_out:+$_as_out }$_as_k"
  done
  printf '%s' "$_as_out"
}
tree_pids() {
  _tp_mode=$1
  ps -eo pid=,ppid=,args= 2>/dev/null | awk -v root="$$" -v mode="$_tp_mode" '
    {
      pid = $1; ppid = $2
      if (pid ~ /^[0-9]+$/ && ppid ~ /^[0-9]+$/) {
        children[ppid] = children[ppid] " " pid
        $1 = ""; $2 = ""
        sub(/^[ \t]+/, "")
        args[pid] = $0
      }
    }
    END {
      q[1] = root; head = 1; tail = 1
      while (head <= tail) {
        cur = q[head++]
        cnt = split(children[cur], arr, " ")
        for (i = 1; i <= cnt; i++) {
          c = arr[i]
          if (c != "" && !(c in seen)) {
            seen[c] = 1
            q[++tail] = c
            if (mode == "all") print c
            else if (mode == "cloud" && args[c] !~ /^([^ ]*\/)?(sh|dash|bash|zsh) -c / && args[c] ~ /(^|[ \/])test\/run\.ts([ ]|$)/) print c
          }
        }
      }
    }
  '
}
_ss_pre=""
stop_cloud_runners() {
  set +e
  _sc_active=$1
  _ss_pre=$(tree_pids all)
  _sc_runners=$(tree_pids cloud)
  [ -n "$_sc_runners" ] || return 0
  _sc_sent=""
  for _sc_p in $_sc_runners; do
    case "$_sc_p" in ''|*[!0-9]*) continue ;; esac
    [ "$_sc_p" -gt 0 ] || continue
    kill -TERM "$_sc_p" 2>/dev/null && _sc_sent="$_sc_sent $_sc_p"
  done
  [ -n "$_sc_sent" ] || return 0
  # Wait briefly for cloud/test/run.ts to flush its "Cloud tests:" summary line before open_tests/stop_steps run.
  _sc_w=0
  while [ $_sc_w -lt 15 ]; do
    _sc_found=0
    for _sc_k in $_sc_active; do
      [ -f "$tmp/step.$_sc_k.log" ] && grep -q '^Cloud tests: ' "$tmp/step.$_sc_k.log" 2>/dev/null && _sc_found=1
    done
    [ "$_sc_found" = 1 ] && break
    _sc_alive=0
    for _sc_p in $_sc_sent; do
      kill -0 "$_sc_p" 2>/dev/null && _sc_alive=1
    done
    [ "$_sc_alive" = 0 ] && break
    sleep 0.1
    _sc_w=$((_sc_w + 1))
  done
  for _sc_k in $_sc_active; do
    [ -f "$tmp/step.$_sc_k.log" ] || continue
    grep '^Cloud tests: ' "$tmp/step.$_sc_k.log" 2>/dev/null | tail -5 | sed 's/^/      /' || true
  done
}
stop_steps() {
  set +e
  _ss_left="$_ss_pre $(tree_pids all)"
  _ss_k=0
  while [ $_ss_k -lt $n ]; do
    _ss_k=$((_ss_k + 1))
    [ ! -e "$tmp/step.$_ss_k.done" ] && [ -f "$tmp/step.$_ss_k.pid" ] && _ss_left="$_ss_left $(cat "$tmp/step.$_ss_k.pid" 2>/dev/null)"
  done
  _ss_targets=""
  for _ss_p in $_ss_left; do
    case "$_ss_p" in ''|*[!0-9]*) continue ;; esac
    [ "$_ss_p" -gt 0 ] || continue
    case " $_ss_targets " in *" $_ss_p "*) continue ;; esac
    kill -0 "$_ss_p" 2>/dev/null || continue
    _ss_targets="$_ss_targets $_ss_p"
  done
  for _ss_p in $_ss_targets; do
    kill -TERM "$_ss_p" 2>/dev/null || true
  done
  if [ -n "$_ss_targets" ]; then
    _ss_w=0
    while [ $_ss_w -lt 10 ]; do
      _ss_alive=0
      for _ss_p in $_ss_targets; do
        kill -0 "$_ss_p" 2>/dev/null && _ss_alive=1
      done
      [ "$_ss_alive" = 0 ] && break
      sleep 0.1
      _ss_w=$((_ss_w + 1))
    done
    for _ss_p in $_ss_targets; do
      kill -0 "$_ss_p" 2>/dev/null && kill -KILL "$_ss_p" 2>/dev/null || true
    done
  fi
}
trap 'echo "stopped; still running:"; running tail; _ss_active=$(active_steps); stop_cloud_runners "$_ss_active"; open_tests; stop_steps; exit 1' INT TERM
# Give test failures the available lines first. Ordinary errors can include expected refusals.
failure_lines() {
  awk -v limit="$1" '
    /left running after its tests|the program running the sessions ended|\.test\.ts: as it ended: |^[[:space:]]*✖ |AssertionError|ERR_ASSERTION|error TS[0-9]+|error\[E[0-9]+\]|FAILED/ {
      if (printed < limit) { print; printed++ }
      next
    }
    /Error:/ && count < limit { errors[++count] = $0 }
    END { for (i = 1; i <= count && i + printed <= limit; i++) print errors[i] }
  ' "$2"
}
# A failed step said to GitHub Actions too: an `::error` annotation of the lines that say what failed (the check run's
# annotations held only "Process completed with exit code 1.", and with the REST quota spent by every session sharing
# one token, an agent reading the run by GraphQL could not tell which test failed), and a section of the job's summary.
annotate() {
  [ "${GITHUB_ACTIONS:-}" = true ] || return 0
  failure_lines 12 "$tmp/step.$1.plain" > "$tmp/step.$1.key"
  [ -s "$tmp/step.$1.key" ] || grep -v '^[[:space:]]*$' "$tmp/step.$1.plain" | tail -10 > "$tmp/step.$1.key" || true
  shard=${STATION_SLICE:-${STILLFAIL_STATION_SHARD:-}}
  # (a workflow command is one line: its message's %, CR and LF encoded, its title's colons and commas too)
  err_title=$(printf '%s' "${shard:+$shard }$2 failed (${3} s)" | awk '{ gsub(/%/, "%25"); gsub(/:/, "%3A"); gsub(/,/, "%2C"); printf "%s%s", (NR > 1 ? " " : ""), $0 }')
  err_msg=$(head -c 1500 "$tmp/step.$1.key" | awk '{ gsub(/%/, "%25"); gsub(/\r/, "%0D"); printf "%s%s", (NR > 1 ? "%0A" : ""), $0 }')
  printf '::error title=%s::%s\n' "$err_title" "$err_msg"
  [ -n "${GITHUB_STEP_SUMMARY:-}" ] || return 0
  {
    echo "### ${shard:+$shard }$2 FAILED (${3} s)"
    echo '```'
    cat "$tmp/step.$1.key"
    echo '…'
    grep -v '^[[:space:]]*$' "$tmp/step.$1.plain" | tail -30
    echo '```'
  } >> "$GITHUB_STEP_SUMMARY"
}
# Says each step, in order, as it is done; every minute spent waiting, the ones still running.
report() {
  i=0
  while [ $i -lt $n ]; do
    i=$((i + 1))
    name=$(cat "$tmp/step.$i.name")
    w=0
    until [ -e "$tmp/step.$i.done" ]; do
      sleep 0.1
      w=$((w + 1))
      [ $((w % 600)) != 0 ] || running
    done
    read -r rc took < "$tmp/step.$i.done"
    if [ "$rc" = 0 ]; then
      echo "· $name … ok (${took} s)"
      grep '^\[timing\] ' "$tmp/step.$i.log" | sed 's/^/  /' || true
    else
      echo "· $name … FAILED (${took} s)"
      # Strip color so a test reporter's failure marker is at the start of its line.
      awk '{ gsub(/\033\[[0-9;]*[A-Za-z]/, ""); sub(/\r$/, ""); print }' "$tmp/step.$i.log" > "$tmp/step.$i.plain"
      # (what a test file said of itself as it ended, before its summary: a process it left running, its station
      # ending; a file that failed whole says nothing more in the summary's last lines)
      grep -E "left running after its tests|^  [0-9]+ |the program running the sessions ended|\.test\.ts: as it ended: " "$tmp/step.$i.log" | head -20 | sed 's/^/    /'
      # (what Node's test runner and MoonBit's said failed, wherever it is: a subtest's assertion early in a long log
      # was past the tail's 40 lines below)
      failure_lines 30 "$tmp/step.$i.plain" | sed 's/^/    /'
      tail -40 "$tmp/step.$i.log" | sed 's/^/    /'
      # (what a test file left running as it ended fails that file with nothing of its own in the tail: said here
      # wherever it is in the log; main 345b3c51's station 4/6, hub-routes failed whole and nothing said why)
      grep -A6 ': left running after its tests' "$tmp/step.$i.log" | head -60 | sed 's/^/    /'
      annotate "$i" "$name" "$took"
      failed="$failed $name"
    fi
  done
  wait
}
# What this machine has no toolchain for: fine for the quick check, a failure in the full one.
later() { if [ $full = 1 ]; then failed="$failed $1(no toolchain)"; fi; }
has() { command -v "$1" > /dev/null 2>&1; }
rust_tests() { [ "${STILLFAIL_SKIP_RUST_TESTS:-}" != 1 ]; }
rust_part() { [ "${STILLFAIL_CHECK_PART:-}" = rust ] || part "$1"; }
rust_crate() { [ -z "${STILLFAIL_RUST_CRATE:-}" ] || [ "$STILLFAIL_RUST_CRATE" = "$1" ]; }

# node_modules as the lockfile says: a fresh worktree has none, an old checkout may miss what was added since.
# pnpm links from its store, and does nothing when all is there: quick either way.
deps() { (cd "$1" && pnpm install --frozen-lockfile --prefer-offline); }
# The Rust each step builds goes to a target of its own where CARGO_TARGET_DIR names one for all (CI): steps side by
# side would otherwise wait on its lock, and two workspaces' builds of the vendored crates in one target can mix.
cargo_test() { (cd "$1" && shift && if [ -n "${CARGO_TARGET_DIR:-}" ]; then CARGO_TARGET_DIR="$CARGO_TARGET_DIR/$(printf '%s' "$PWD" | cksum | cut -d' ' -f1)"; fi && cargo test "$@"); }

# Tests remembered by what goes into them: where every input is committed (none changed in the worktree), the key is
# their git trees, this script, the toolchains and the machine's kind, and a step that passed at a key on this machine
# passes there again without running (a run of every part, CI's when .github/ changed, built each Rust crate's tests
# for a minute to run them for a second, and ran every suite again). A step's inputs are all it reads: its own
# directory and what it imports or runs from outside it (the native parts, by their sources: scripts/native.ts).
passed_dir=${XDG_CACHE_HOME:-$HOME/.cache}/stillfail-check/passed
inputs_key() {
  [ -z "$(git status --porcelain -- "$@" scripts/check.sh)" ] || return 1
  { git ls-tree HEAD -- "$@" scripts/check.sh; rustc -V; node -v; uname -sm; } 2>/dev/null | cksum | tr ' ' -
}
# remember <key> <command…>: runs it, and marks the key passed when it does.
remember() {
  key=$1; shift
  "$@" || return 1
  [ -n "$key" ] && mkdir -p "$passed_dir" && : > "$passed_dir/$key"
  return 0
}
# remembered <name> <inputs> [after <prep>…] [heavy] <command…>: the step, or that it passed before at these inputs.
remembered() {
  name=$1; inputs=$2; shift 2
  # shellcheck disable=SC2086 # the inputs are paths, split on purpose
  key=$(inputs_key $inputs) && key="$(printf '%s' "$name" | cksum | cut -d' ' -f1)-$key" || key=""
  if [ -n "$key" ] && [ -e "$passed_dir/$key" ]; then
    step "$name (passed before, same inputs)" true
    return
  fi
  opts=""
  while [ "$1" = after ]; do opts="$opts after $2"; shift 2; done
  [ "$1" = heavy ] && { opts="$opts heavy"; shift; }
  # shellcheck disable=SC2086 # the options are words, split on purpose
  step "$name" $opts remember "$key" "$@"
}

# Cloudflare's types for the worker (cloud/worker-configuration.d.ts, not committed), once its dependencies are there:
# `wrangler types` takes seconds, so what it made is kept, by what it is made from, for every worktree on this machine.
after_cloud_types() {
  ready cloud || return 1
  [ -f cloud/worker-configuration.d.ts ] && return 0
  key=$(cat cloud/wrangler.jsonc cloud/pnpm-lock.yaml cloud/.dev.vars 2>/dev/null | cksum | tr ' ' -)
  cache=${XDG_CACHE_HOME:-$HOME/.cache}/stillfail-check/worker-configuration-$key.d.ts
  if [ -f "$cache" ]; then cp "$cache" cloud/worker-configuration.d.ts; return 0; fi
  (cd cloud && pnpm run types) || return 1
  mkdir -p "$(dirname "$cache")" && cp cloud/worker-configuration.d.ts "$cache.$$" && mv "$cache.$$" "$cache"
}

# The web core's iroh comes from its wasm build (web/src/core/iroh-pkg, not committed),
# prebuilt for its source (scripts/native.ts iroh-pkg). A machine that can neither get nor build it checks the web
# against stand-ins for the two modules it imports from there; main's deploy checks the real ones.
wasm_pkg() {
  [ -z "${STILLFAIL_NO_PREP:-}" ] || { echo "check.sh: STILLFAIL_NO_PREP=1 forbids prep/wasm_pkg ($*)" >&2; exit 1; }
  pkg=web/src/core/iroh-pkg
  if node scripts/native.ts iroh-pkg > /dev/null 2>"$tmp/native.log"; then return 0; fi
  sed 's/^/    /' "$tmp/native.log"
  mkdir -p "$pkg"
  cat > "$pkg/stillfail_iroh_wasm.d.ts" <<'TS'
// A stand-in written by scripts/check.sh where iroh's wasm cannot be built (client/iroh-wasm/build.sh replaces it):
// what web/src/core/worker.ts uses of its exports.
export function bind(options: { secretKey: Uint8Array; relayUrls: string[] }): Promise<unknown>;
export default function init(module_or_path?: any): Promise<unknown>;
TS
  printf 'export declare const BUILT_AT: number;\n' > "$pkg/built.d.ts"
  printf 'export const BUILT_AT = 0;\n' > "$pkg/built.js"
  : > "$pkg/.stand-in"
}


if [ "$mode" = plan-linux ]; then
  # Only marked steps can run on plan's clean checkout. Do not run commands or read the diff.
  separate() { echo linux; exit 0; }
  prep() { separate; }
  remembered() { separate; }
  parsed() { separate; }
  wasm_pkg() { separate; }
  step() { [ "$1" = --inline ] || separate; }
  added() { :; }
elif [ "$mode" = base-deps ]; then
  # Inspect the same steps as the base job, after its range and Linux owner are final.
  # Unknown steps leave all preparation enabled. Never read cache keys or run a command.
  while IFS= read -r path; do
    case "$path" in
      .github/*|client/*|cloud/*|libs/*|pion/*|scripts/*|shared/*|station/*|test/*|vendor/*|web/*|bin/*) ;;
      *) exit 0 ;;
    esac
  done <<EOF
$changed
EOF
  packages=false
  host=false
  cloud=false
  prep() {
    case "$1" in
      root|station|cloud) packages=true ;;
      *) exit 0 ;;
    esac
  }
  parsed() { packages=true; }
  remembered() {
    case "$1" in
      'tests: Pion station sessions host (G3)') host=true ;;
      'tests: cloud') cloud=true; packages=true ;;
      *) exit 0 ;;
    esac
  }
  step() {
    case "$1" in
      --inline) ;;
      'typecheck: station'|'what is deployed for each file') packages=true ;;
      *) exit 0 ;;
    esac
  }
  wasm_pkg() { exit 0; }
elif [ "$mode" = plan-base ]; then
  # Stop before installing packages, reading cache keys or spawning any check.
  prep() { exit 0; }
  remembered() { exit 0; }
  parsed() { exit 0; }
  step() { exit 0; }
  wasm_pkg() { exit 0; }
fi

tests_ran=0
root_tests_ran=""
record_root_tests() {
  _rt_saw=0
  _rt_skip=0
  for _rt_a in "$@"; do
    case "$_rt_a" in
      --test) _rt_saw=1 ;;
      --test-skip-pattern=*|--test-name-pattern=*) _rt_skip=1 ;;
    esac
  done
  [ "$_rt_saw" = 1 ] && [ "$_rt_skip" = 0 ] || return 0
  for _rt_a in "$@"; do
    case "$_rt_a" in
      test/*.test.ts) root_tests_ran="$root_tests_ran $_rt_a" ;;
    esac
  done
}
# (cloud's lock is shared's, through the rules: cloud/src/lock.ts imports shared/lock.ts and shared/log-keep.ts)
# (and the commands that uninstall: test/install-windows.test.ts holds the installer's processes to Windows', and
# test/install.test.ts runs Unix' uninstall and move)
# What the cloud's tests read, said once: the paths both select them (ts_cloud) and key what passed (cloud_inputs), a
# directory with what is under it. Every file cloud/src and cloud/test import outside cloud/ is one of them
# (test/check-parts.test.ts walks the imports): a file left out of the key let a branch skip the tests with a change to
# it once it read main's markers (shared/release-keys.ts, which cloud/src/tui-feed-verify.ts imports, was selected and
# not keyed; shared/release-signed.ts, shared/pq-sig.ts and client/limits.ts neither). shared/rules-runtime.ts loads
# pion/rules/js (its Wasm build, the default rules in Node) by a path in a list, not an import: listed by hand.
# client/i18n/catalog/zh/core-views.json is loaded dynamically via cloud/test/admin-scale.test.ts -> test/admin-words.ts
# -> web/src/admin/views/admin.ts & web/src/admin/pages.ts.
cloud_inputs="cloud client/i18n/brand.ts client/i18n/catalog/zh/common.json client/i18n/catalog/zh-TW/common.json client/i18n/catalog/en/common.json client/i18n/catalog/ja/common.json client/i18n/catalog/ko/common.json client/i18n/catalog/zh/cloud.json client/i18n/catalog/zh-TW/cloud.json client/i18n/catalog/en/cloud.json client/i18n/catalog/ja/cloud.json client/i18n/catalog/ko/cloud.json client/i18n/catalog/zh/core-views.json client/limits.ts client/calendar.ts client/format.ts client/json.ts client/whitespace.ts test/admin-words.ts web/admin-build.ts web/ui/src/words.ts web/src/channel.ts web/src/admin/error.ts web/src/admin/pages.ts web/src/admin/views shared/brotli-cache.ts shared/lock-form.ts shared/picture-relay.ts shared/plain.ts shared/whitespace.ts shared/lock.ts shared/log-keep.ts shared/pq-sig.ts shared/release-keys.ts shared/release-signed.ts shared/revocations.ts shared/rig-form.ts shared/rules-runtime.ts pion/rules/js bin/stillfail bin/stillfail.ps1 station/test/notice-for-push-golden.json shared/legal.ts web/public/privacy.html web/public/en/privacy.html"
# paths_re <paths>: the ERE `touches` takes for them: each path itself and what is under it, whatever the tree holds now
# (a directory the change deleted whole is no directory any more, and its files are what git names).
paths_re() {
  _pr_out=""
  for _pr_p in $1; do
    _pr_esc=""
    _pr_rest=$_pr_p
    while :; do
      case "$_pr_rest" in
        *.*) _pr_esc="$_pr_esc${_pr_rest%%.*}\\."; _pr_rest=${_pr_rest#*.} ;;
        *) _pr_esc="$_pr_esc$_pr_rest"; break ;;
      esac
    done
    _pr_out="${_pr_out:+$_pr_out|}^${_pr_esc}(/|$)"
  done
  printf '%s' "$_pr_out"
}
ts_cloud=$(paths_re "$cloud_inputs")
# The gates that read code by TypeScript's parser: the ts part's (check-linux), and the station part's where this run
# has no ts part (check-base): plan leaves check-linux out of a change to the station alone, and they ran nowhere then.
# Only plan can delegate these checks. A regular ts run always owns them.
delegate=false
if [ "$mode" = plan-linux ] || [ -n "${STILLFAIL_NO_PREP:-}" ]; then
  if [ "${STILLFAIL_CHECK_BASE_RUNS:-}" = true ]; then delegate=true; fi
fi
sleeps_base=""
case "$mode" in
  commit) sleeps_base="--base $against" ;;
  push|full) sleeps_base="--base ${range%%..*}" ;;
esac
sleeps_main='^(station/test|cloud/test|test|e2e)/|^pion/(.+/)?tests/|^client/shell/(src/tests|tests/.+)\.rs$|^libs/mesh-transport/tests/.+\.rs$|^station/native/rescue/tests/.+\.rs$|^scripts/(test-sleeps\.(ts|allow\.json)|side\.sh|lex\.ts)$'
parser_gates() {
  if [ "$delegate" = true ]; then return 0; fi
  # The tests wait on nothing real (AGENTS.md): what waits on the wall in them only falls (scripts/test-sleeps.ts).
  if touches "$sleeps_main"; then
    # (against the list as it was where the change starts: the commit before, the range's start; `all` has none)
    sleeps_filter=""
    if [ "${STILLFAIL_TEST_SLEEPS_WITHOUT_PION_UNIT:-}" = 1 ]; then sleeps_filter="--without-pion-unit"; fi
    parsed "the tests' real waits only fall (scripts/test-sleeps.allow.json)" index node scripts/test-sleeps.ts $sleeps_base $sleeps_filter
  fi
  if touches '^cloud/src/|^scripts/timers\.ts$'; then
    # No polling between still.fail's own parts (AGENTS.md): what a change adds to the cloud sets
    # no timer that reads something of another part again; that part tells (an event, a stream). A timer that must be
    # says on its line which it is with "timer:" (scripts/timers.ts says what a timer is). The Pion station's packages are
    # held to the same by "pion station-main: static invariants" below.
    # (each file read whole by TypeScript's parser, as the change left it)
    case "$mode" in
      commit) git diff --cached -U0 "$against" -- 'cloud/src/*.ts' > "$tmp/timers.diff"; timers_at=":" ;;
      push|full) git diff -U0 "$range" -- 'cloud/src/*.ts' > "$tmp/timers.diff"; timers_at=${range##*..}; timers_at=${timers_at:-HEAD} ;;
      *) : > "$tmp/timers.diff"; timers_at=HEAD ;;
    esac
    parsed "no polling between still.fail's parts (in what this adds)" index sh -c "node scripts/timers.ts --at '$timers_at' < '$tmp/timers.diff'"
  fi
  # No way into a station from outside (AGENTS.md): every socket a station's native parts or the cloud listen on is this
  # machine's own, read from each listening call's arguments (scripts/check-listeners.ts says which), and no tunnel is
  # named there. The Pion station's packages are held to the same by "pion station-main: static invariants" below.
  if touches '^(station/native|cloud/src)/|^scripts/check-listeners\.ts$'; then
    parsed "stations listen on this machine only, and name no tunnel" index node scripts/check-listeners.ts
  fi
}

# What makes check-linux (the ts part) read what is deployed for each file.
ts_plan_covers_paths='^(cloud/src/|shared/|client/|pion/rules/js/|pion/tui/|scripts/plan)'
if part ts; then
  ts_root='^(scripts|test|spike|shared|bin)/.*\.ts$|^(tsconfig\.json|package\.json|pnpm-lock\.yaml)$'
  ts_web='^web/'
  # (the core's own files the web imports and typechecks under its stricter settings: a change there alone, #2395's
  # util.ts import in error.ts, passed its own check and turned main red at the next change to the web, 8cb036d5)
  web_reads='^client/(base64|calendar|client-auth|collate|delta-apply|device-topics|format|host-sql|json|whitespace)\.ts$|^shared/whitespace\.ts$'
  # Core tests also run for Rust-only client changes and non-standalone files under test/.
  # Standalone root test/*.test.ts edits run only the changed test files (below) instead of all 121.
  core_tests=0
  if [ $full = 1 ] && { touches '^(client|web/src/core)/|^package\.json$' || touches_but '^test/' '^test/[A-Za-z0-9._-]+\.test\.ts$'; }; then core_tests=1; fi

  # Start the longest part-ts steps first (before launching ~50 smaller steps or blocking on wasm_pkg) so `tests: cloud`
  # does not sit ~40 s late behind CPU saturation on `range=all` check-linux runs.
  if touches "$ts_cloud"; then
    # after_cloud_types is the ts job's only user of the check cache.
    if [ "$mode" = plan-linux ]; then echo cache; exit 0; fi
    prep cloud deps cloud
    prep cloud-types after_cloud_types
    # (with a part named, the cloud's tests are part cloud-tests', below)
    if [ $full = 1 ] && [ -z "${STILLFAIL_CHECK_PART:-}" ]; then
      # shellcheck disable=SC2086 # the inputs are paths, split on purpose
      remembered "tests: cloud" "$cloud_inputs" after cloud sh -c 'cd cloud && pnpm test'
    fi
  fi
  if touches "$ts_root" || touches "$ts_web" || touches "$web_reads" || touches "$ts_cloud" || [ $core_tests = 1 ]; then prep root deps .; fi
  if touches "$ts_root" || [ $core_tests = 1 ]; then prep station deps station; fi
  if touches "$ts_root" || touches "$ts_web" || touches "$web_reads" || [ $core_tests = 1 ]; then wasm_pkg; fi
  if [ $full = 1 ] && [ $core_tests = 1 ]; then
    # The tests drive the web core itself (test/core-client.test.ts): only with a real build of it.
    if [ -f web/src/core/iroh-pkg/.stand-in ] || [ ! -f web/src/core/iroh-pkg/built.js ]; then later "tests (need the iroh wasm)"; else
      tests_ran=1
      step "tests" after root after station pnpm test
    fi
  fi

  # A web-only change need not run every root test. The console's bundle and views use root packages.
  # A deferred root suite has not run them.
  admin_web='^web/((admin|src|ui)/|public/_headers$|(vite\.config|admin-build|build-assets)\.ts$|tsconfig\.json$)'
  admin_shared='^client/((base64|calendar|format|json|limits|whitespace)\.ts$|i18n/)|^shared/whitespace\.ts$|^test/admin-.*\.ts$'
  if [ $full = 1 ] && [ $tests_ran = 0 ] && touches_but "$admin_web|$admin_shared|^(package\.json|pnpm-lock\.yaml|tsconfig\.json)$" '\.mdx?$'; then
    prep root deps .
    step "tests: admin" after root node --test --test-concurrency=1 test/admin-*.test.ts
  fi

  # The root's tests of the web's host read its sources (test/web-boot.test.ts slices core.ts): a change there alone
  # runs them, or one it broke turns red at the next change that runs the whole root suite, another's.
  if [ $full = 1 ] && [ $tests_ran = 0 ] && touches '^web/src/app/'; then
    # shellcheck disable=SC2046 # test files' names, split on purpose
    step "tests: web host" after root node --test $(grep -l 'web/src/app/' test/web-*.test.ts)
  fi

  # The clients' types are made from the shared contract (shared/shapes/schema.ts): checked in, and never other than
  # what it makes.
  if touches '^shared/shapes/|^scripts/shapes\.ts$|^web/src/core/shapes\.ts$'; then
    step "clients' types" node scripts/shapes.ts --check
  fi
  # (what reads code by TypeScript's parser: parser_gates, check-base's too)
  parser_gates
  # Pion unit tests (*_test.pion, *_test.c) need only scripts/lex.ts (no TypeScript parser or root deps), so run them inline
  # whenever the full test-sleeps.ts gate above did not already cover them (plan, or check-base's sparse checkout).
  if [ "${STILLFAIL_TEST_SLEEPS_WITHOUT_PION_UNIT:-}" != 1 ] &&
    touches '^pion/.+_test\.(pion|c)$|^scripts/(test-sleeps\.(ts|allow\.json)|side\.sh|lex\.ts)$' &&
    { [ "$delegate" = true ] || ! touches "$sleeps_main"; }; then
    step --inline "the tests' real waits only fall (pion unit tests)" index node scripts/test-sleeps.ts --only-pion-unit $sleeps_base
  fi
  # The share card's looks' files as the core fetches them, each its size and hash (scripts/share-looks.ts).
  if touches '^web/public/share-looks/|^scripts/share-looks\.ts$|^pion/client-core/packages/present/src/fonts_files\.pion$'; then
    step "the share card's looks' files" sh -c 'node scripts/share-looks.ts --self-test && node scripts/share-looks.ts --check'
  fi
  # still.fail's colours (web/ui/src/palette.ts), every ink on its grounds held to its contrast floor (scripts/tokens.ts).
  if touches '^web/ui/src/palette\.ts$|^scripts/tokens\.ts$'; then
    step "colours: each ink on its grounds" node scripts/tokens.ts --check
  fi
  # The service worker is made from its source, invar's SFDELTA1 decoder and the push words' renderer with what it imports
  # (scripts/build-sw.mjs), never edited.
  if touches '^web/(src/(sw\.js|push-notice\.ts)$|vendor/|public/sw\.js$)|^scripts/build-sw\.mjs$|^shared/plain\.ts$|^client/i18n/brand\.ts$'; then
    step "the service worker as build-sw.mjs makes it" node scripts/build-sw.mjs --check
  fi
  # The privacy policy is every released version's, not the newest's alone: it goes out with the cloud.
  if [ -n "${range:-}" ] && touches '^web/public/(en/)?privacy\.html$|^scripts/privacy-page\.ts$'; then
    step --inline "the privacy policy holds for every released version" node scripts/privacy-page.ts "$range"
  fi
  if [ $tests_ran = 0 ] && touches '^web/public/(en/)?privacy\.html$|^(scripts|test)/privacy-page(\.test)?\.ts$'; then
    step --inline "the privacy policy check's own test" node --test test/privacy-page.test.ts
  fi
  # The agents' rules name only what is there (AGENTS.md: These files are kept true): any change may move what one names.
  step --inline "AGENTS.md paths and sizes" index node scripts/agents-paths.ts
  if [ $tests_ran = 0 ] && touches '^scripts/agents-paths\.ts$|^test/agents-paths\.test\.ts$'; then
    step "AGENTS.md check's own test" node --test test/agents-paths.test.ts
  fi
  # Every test file has something that runs it, or a reason beside its name. Any change may take its runner away.
  step --inline "every test file has a runner" index node scripts/orphan-tests.ts
  if [ $tests_ran = 0 ] && touches '^scripts/orphan-tests\.ts$|^test/orphan-tests\.test\.ts$'; then
    step --inline "every test file has a runner: the check's own test" node --test test/orphan-tests.test.ts
  fi
  # Tests of a script or of sources read as text: Node or Python stdlib alone, no package install.
  if touches '^pion/station-host/tests/run-node-http-blackbox(\.test)?\.mjs$|^pion/station-host/tests/e2e/blackbox-http-|^pion/station-host/e2e/blackbox-suites\.json$'; then
    step --inline "the Pion station's black-box runner's own test" node --test pion/station-host/tests/run-node-http-blackbox.test.mjs
  fi
  if touches '^pion/station-host/(host_connects/src/chrome_screen_mic_hook\.pion|tests/browser_mic\.test\.mjs)$'; then
    step --inline "the browser microphone's page hook" node --test pion/station-host/tests/browser_mic.test.mjs
  fi
  if touches '^client/i18n/catalog/.*/station\.refused\.json$|^pion/client-core/(packages/i18n/src/catalog_gen|test/refusal-matcher-fragments\.test\.mjs$)|^scripts/gen-pion-i18n\.mjs$'; then
    step --inline "a station refusal's words are taken by no other matcher" node --test pion/client-core/test/refusal-matcher-fragments.test.mjs
  fi
  if touches '^pion/station/packages/(reader_serve/src/proto|readops_core/src/changed)\.pion$|^pion/client-core/(packages/sync/src/sync_scheduler\.pion|test/parity-b6c1-sync\.test\.mjs)$'; then
    step --inline "what the core asks of a station's changed rows" node --test pion/client-core/test/parity-b6c1-sync.test.mjs
  fi
  if touches '^pion/app/scripts/(bench-android\.sh|test_bench_android\.py)$'; then
    step --inline "Android bench script's own test" python3 pion/app/scripts/test_bench_android.py
  fi
  if touches '^pion/app/scripts/(film-pairs|test_film_pairs)\.py$'; then
    step --inline "film-pairs script's own test" python3 pion/app/scripts/test_film_pairs.py
  fi
  if [ $tests_ran = 0 ] && touches '^scripts/test-sleeps\.ts$|^test/test-sleeps\.test\.ts$|^scripts/check\.sh$'; then
    parsed "the tests' real waits check's own test" node --test test/test-sleeps.test.ts
  fi
  # Every production native Rust TLS/QUIC endpoint uses official rustls aws-lc-rs with prefer-post-quantum (X25519MLKEM768).
  if touches '\.rs$|Cargo\.toml$|^scripts/pq-tls-guard\.ts$|^test/pq-tls-guard\.test\.ts$'; then
    step --inline "pq-tls: no classical-only TLS/QUIC constructors or features in native Rust" index node scripts/pq-tls-guard.ts
  fi
  if [ $tests_ran = 0 ] && touches '^scripts/pq-tls-guard\.ts$|^test/pq-tls-guard\.test\.ts$'; then
    step "pq-tls guard test" node --test test/pq-tls-guard.test.ts
  fi
  # Release signing keys mirror SSOT byte-for-byte across TS/Pion/Rust.
  if touches '^shared/release-keys\.ts$|^pion/client-core/packages/vault/src/app_release\.pion$|^pion/station-main/packages/station_cli/src/update_signed\.pion$|^pion/updater/packages/updater_cli/src/release_policy\.pion$|^station/native/rescue/src/lifecycle\.rs$|^scripts/pq-release-guard\.ts$|^test/pq-release-guard\.test\.ts$'; then
    step "pq-release: RELEASE_KEYS byte parity across TS/Pion/Rust" node scripts/pq-release-guard.ts
  fi
  if [ $tests_ran = 0 ] && touches '^scripts/pq-release-guard\.ts$|^test/pq-release-guard\.test\.ts$'; then
    step "pq-release guard test" node --test test/pq-release-guard.test.ts
  fi
  # A front is kept across updates: a change to its source closure raises front_generation in
  # pion/launcher/launcher/src/renew.pion, or says it need not, in scripts/front-generation.json (scripts/front-generation.ts).
  # Any change may reach the closure (a package the front comes to depend on), and it reads it in a fraction of a second.
  step --inline "mesh front: a change to its sources raises GENERATION or says it need not" index node scripts/front-generation.ts --check
  if [ $tests_ran = 0 ] && touches '^scripts/front-generation\.(ts|json)$|^test/front-generation\.test\.ts$'; then step --inline "mesh front generation guard test" node --test test/front-generation.test.ts; fi
  # The Helper a person's programs share is replaced only by a newer version (scripts/helper-version.ts).
  if [ -n "${range:-}" ] && touches '^station/native/helper/|^vendor/(PermissionFlow|serve-sim)/|^scripts/native\.ts$'; then step --inline "still.fail Helper: a change raises its version" node scripts/helper-version.ts "$range"; fi
  if [ $tests_ran = 0 ] && touches '^scripts/(helper-version|native)\.ts$|^test/helper-version\.test\.ts$|^station/native/helper/Info\.plist$'; then step --inline "still.fail Helper version guard test" node --test test/helper-version.test.ts; fi
  if [ $tests_ran = 0 ] && touches '^scripts/helper-tests\.ts$|^test/helper-tests\.test\.ts$'; then step --inline "still.fail Helper tests' reader test" node --test test/helper-tests.test.ts; fi
  # The features not yet everyone's are one registry, the core's and the app's alike, each read where it decides and
  # none read once gone (shared/features.ts): any change may add or leave a branch on one.
  step --inline "features: one registry, no dead switch or branch left" index node scripts/features-check.ts

  # Every file cloud's api, the station and the beta apps' core are built from deploys them (scripts/plan.sh).
  if touches "$ts_plan_covers_paths"; then
    prep station deps station
    step "what is deployed for each file" after station index node scripts/plan-covers.ts
  fi
  # The L4ES images' scripts (station/l4es, cloud/l4es): the relay's start script, units, load wrapper and builder.
  if touches '^(cloud/l4es/|station/l4es/|scripts/l4es-image\.sh$|cloud/relay-load\.sh$)'; then
    step "L4ES images: shell syntax, the relay's start script and units" sh -c 'bash -n scripts/l4es-image.sh station/l4es/mk-image.sh cloud/l4es/mk-relay.sh cloud/l4es/mk-entry.sh && python3 cloud/l4es/test_relay.py'
  fi
  # Guarded monoid.link Worker deploy and PITR drill scripts, strict config allowlists, and real wrangler --dry-run tests.
  if touches '^(cloud/(monoid-link/|wrangler.*\.jsonc$|deploy\.py$)|\.github/workflows/(deploy-link|deploy-link-web|pitr-drill-link|release-link-cli)\.yml$)'; then
    prep cloud deps cloud
    step "monoid.link Worker deploy & PITR drill guards" after cloud sh -c 'python3 -m unittest cloud/monoid-link/deploy_test.py && python3 -m unittest cloud/monoid-link/web_deploy_test.py && python3 -m unittest cloud/monoid-link/pitr_drill_test.py && python3 -m unittest cloud/monoid-link/bundle_crypto_test.py && python3 -m unittest cloud/monoid-link/cli_release_test.py'
  fi
  if touches '^scripts/(deployed-marker|test_deployed_marker)\.py$|^\.github/workflows/(pipeline|beta-station|stable)\.yml$'; then
    step "CI: release deployment markers" python3 scripts/test_deployed_marker.py
  fi
  # Every CI job may take 5 minutes at most (only scripts/ci-timeouts.py's LONGER 10), and says so (timeout-minutes).
  if touches '^\.github/workflows/|^scripts/ci-(timeouts|needs)\.py$'; then
    step "CI jobs: 5 minutes at most" sh -c 'python3 scripts/ci-timeouts.py --self-test && python3 scripts/ci-timeouts.py'
    step "CI jobs: every needs.<job> read is a job named in needs" sh -c 'python3 scripts/ci-needs.py --self-test && python3 scripts/ci-needs.py'
  fi
  if touches '^\.github/workflows/security-checks\.yml$|^scripts/secret-scan-plan\.py$'; then
    step "CI: secret scan incremental planner" python3 scripts/secret-scan-plan.py --self-test
  fi
  if touches '^\.github/workflows/mq-cancel-stale\.yml$|^scripts/(test-)?mq-cancel-stale\.py$'; then
    step "merge_group stale-run canceller" python3 -m unittest -v scripts/test-mq-cancel-stale.py
  fi
  # pion-ui.yml's planner held to what each job reads, over the whole checkout (pion-ui-check's is sparse); full or
  # all alone, as its git repositories of its own take a few seconds.
  if [ $full = 1 ] && touches '^\.github/|(^|/)pion\.toml$|^scripts/native\.ts$|^pion/app/scripts/(test_)?ci_plan_pion_ui\.py$'; then
    step "pion-ui: every input a job reads plans that job" python3 pion/app/scripts/test_ci_plan_pion_ui.py
  fi
  # A CI step's limit to the second (its own timeout-minutes is whole minutes).
  if touches '^scripts/with-timeout'; then
    step "a command's limit to the second" bash scripts/with-timeout-test.sh
  fi
  # The stillfail-github-ci skill's waits say a failure only from a whole reading that has one (a gh that said nothing
  # or no JSON is a look not seen).
  if touches '^(station/assets/skills/stillfail-github-ci/|scripts/github-ci-wait-test\.sh$)'; then
    step "CI waits: a failure only from a whole reading" bash scripts/github-ci-wait-test.sh
  fi
  # An artifact a CI job downloads, unzipped whole by its digest or not there at all.
  if touches '^scripts/download-artifact'; then
    step "artifact download: whole by digest or nothing there" bash scripts/download-artifact-test.sh
  fi
  if touches '^scripts/e2e-local'; then
    step "CI: sparse E2E source checkout" node --test scripts/e2e-local-sparse.test.mjs
  fi
  # A sparse checkout's lazy blob fetch, retried after a network reset and failing with git's own status after three.
  if touches '^scripts/git-sparse-expand'; then
    step "CI: sparse checkout widening retries" node --test scripts/git-sparse-expand.test.mjs
  fi
  # History deepening and PLAN_RANGE fetches, bounded by per-attempt timeout and retried with real exit status.
  if touches '^scripts/git-history'; then
    step "CI: git history fetch timeout and retries" node --test scripts/git-history.test.mjs
  fi
  # A networked pionc fetch, bounded by per-attempt timeout and retried so one stalled git-remote-https cannot hang a job.
  if touches '^scripts/pion-fetch-retry'; then
    step "CI: pionc fetch timeout and retries" node --test scripts/pion-fetch-retry.test.mjs
  fi
  if touches '^scripts/(check\.sh|workflow-guards\.test\.mjs)$'; then
    step "CI: workflow-only guards" node --test scripts/workflow-guards.test.mjs
  fi
  # Workflow-only changes can skip the root test suite. Run all pipeline checks here.
  if [ $tests_ran = 0 ] && touches '^\.github/(workflows/|actions/)|^scripts/.*\.(ts|mjs|sh)$|^test/pipeline-gates\.test\.ts$'; then
    step "CI: pipeline gates" node --test test/pipeline-gates.test.ts
  fi
  # A rerun passes only after failure before work starts or infrastructure failure (pipeline.yml's gate).
  if touches '^scripts/gate-rerun-check|^\.github/workflows/pipeline\.yml$'; then
    step "CI gate: a rerun only before work or after infrastructure failure" node --test scripts/gate-rerun-check.test.mjs
  fi
  # CI timing summary retries transient GitHub API 5xx blips instead of failing runs red.
  if [ $tests_ran = 0 ] && touches '^scripts/ci-time\.ts$|^test/ci-time-retry\.test\.ts$'; then
    step "CI timing: transient GitHub API 5xx retry" node --test test/ci-time-retry.test.ts
  fi
  if [ $tests_ran = 0 ] && touches '^scripts/check\.sh$|^station/test/(run-files|setup-env)\.mjs$|^test/run-files-(compile-cache|hung)\.test\.ts$'; then
    step "CI: the station test runner's compile cache and what a hang says" node --test test/run-files-compile-cache.test.ts test/run-files-hung.test.ts
  fi
  # The Pion station's closed loop (G3) a merge check where what it runs changed, and pionc's CAS kept job by job.
  if [ $tests_ran = 0 ] && touches '^scripts/(check|plan)\.sh$|^test/g3-gate-plan\.test\.ts$|^\.github/workflows/(pipeline|pion-station-main|macos-pion-cache)\.yml$|^\.github/actions/pion-cas/'; then
    step "CI: G3 in gate, pionc's CAS by job" node --test test/g3-gate-plan.test.ts
  fi
  if [ $tests_ran = 0 ] && touches '^scripts/((check|plan|with-timeout)\.sh|pipeline-closure\.rb)$|^test/station-ci-plan\.test\.ts$|^\.github/(workflows/pipeline\.yml$|actions/(natives|node|pion-cas|setup|setup-native-linux)/)'; then
    step "CI: which changes to CI run the station's tests and the release smoke" node --test test/station-ci-plan.test.ts
  fi
  if [ $tests_ran = 0 ] && touches '^scripts/(check|plan)\.sh$|^pion/station-host/tests/ci-tap-suites\.(json|mjs)$|^test/pion-station-main-suites\.test\.ts$|^\.github/workflows/pion-station-main\.yml$'; then
    step "CI: Pion station test suites" node --test test/pion-station-main-suites.test.ts
  fi
  if touches '^scripts/pion-station-e2e-gate\.mjs$|^test/pion-station-e2e-gate-cleanup\.test\.mjs$'; then
    step "CI: Pion station real-binary E2E gate teardown" node --test test/pion-station-e2e-gate-cleanup.test.mjs
  fi
  # A prebuilt native part's download: asked again after a 5xx or a broken connection, never after a 404.
  if touches '^scripts/native(\.ts|-download-test\.mjs)$'; then
    step "natives: a download asked again after a 5xx" node scripts/native-download-test.mjs
  fi
  # (a Pion part's key, and what plans its checks, against what its binary builds from: the manifests and build scripts)
  if [ $tests_ran = 0 ] && touches '^scripts/(native\.ts|plan\.sh)$|^test/native-pion-closure\.test\.ts$|(^|/)pion\.toml$|^pion/(station|station-host|cli|runner|launcher)/scripts/build\.sh$|^pion/station-test-harness/build\.sh$|^pion/station-main/scripts/ci_plan_pion_station_main\.py$'; then
    step "natives: every Pion part's key holds what its binary builds from" node --test test/native-pion-closure.test.ts
  fi
  # (each station part's key held to the change's merge base with main: the root's tests run it too, when they run)
  if [ $tests_ran = 0 ] && touches '^scripts/native\.ts$|^test/station-pion-bundle\.test\.ts$'; then
    step "natives: the station parts' keys as at the merge base with main" node --test test/station-pion-bundle.test.ts
  fi
  if [ $tests_ran = 0 ] && touches '^scripts/native\.ts$|^test/native-rustup-lock\.test\.ts$'; then
    step "natives: rustup toolchain and target setup serialized across workers" node --test test/native-rustup-lock.test.ts
  fi
  if [ $tests_ran = 0 ] && touches '^scripts/native\.ts$|^test/native-cache-retention\.test\.ts$'; then
    step "natives: cache retention keeps each slot's latest copy ahead of superseded versions" node --test test/native-cache-retention.test.ts
  fi
  if [ $tests_ran = 0 ] && touches '^scripts/native\.ts$|^test/native-darwin-macho\.test\.ts$'; then
    step "natives: darwin-arm64 Mach-O LINKEDIT alignment and ld-strip workaround" node --test test/native-darwin-macho.test.ts
  fi
  if touches '^\.github/(actions/setup-mac/upkeep\.sh|test_setup_mac_upkeep\.sh)$'; then
    step "CI: macos-ci disk upkeep removes stale Pion caches and timed-out sft-* dirs" sh .github/test_setup_mac_upkeep.sh
  fi
  if touches '^\.github/(actions/setup-mac/(disk-floor|upkeep)\.sh|actions/disk-mark/|test_setup_mac_disk_floor\.sh)'; then
    step "CI: macos-ci jobs stop in setup-mac on a full disk, and say its free space at start and end" sh .github/test_setup_mac_disk_floor.sh
  fi
  if touches '^\.github/((test_)?cargo_(cache|mtime)\.py|workflows/(native-cargo-cache|pipeline|prebuild|main-natives-linux)\.yml)$|^scripts/native\.ts$'; then
    step "CI: native Cargo cache" python3 .github/test_cargo_cache.py
  fi
  if touches '^\.github/(mac_signing|test_mac_signing)\.py$'; then
    step "macOS notary: one submission, its verdict waited for until a bound" python3 -m unittest discover -s .github -p 'test_mac_signing.py'
  fi
  if touches '^\.github/(ensure-win-unzip\.sh|test_ensure_win_unzip\.sh)$'; then
    step "CI: Windows unzip shim extracts archives and fails closed" sh .github/test_ensure_win_unzip.sh
  fi
  if [ $tests_ran = 0 ] && touches '^\.github/deploy-enterprise\.sh$|^test/deploy-enterprise-sh\.test\.ts$'; then
    step "CI: enterprise deploy bridge fails closed and keeps public logs clean" node --test test/deploy-enterprise-sh.test.ts
  fi
  # Include new workflow checks by default. Only the planners and shared actions need the plan simulations.
  native_full_re='^scripts/(native\.ts|plan\.sh|acquire-shell-station\.sh|acquire-pipeline-natives\.sh|wait-shell\.sh)$|^\.github/workflows/main-natives-linux\.yml$|^test/native-(missing-plan|release-fallback)\.test\.ts$'
  native_plan_wf_re='^\.github/(workflows/(pipeline|pion-station-main)\.yml$|actions/)'
  native_wf_skip="^((every|one) part's key|main-natives-linux\.yml|one missing|plan\.sh triggers|native\.ts |a skipped draft|pipeline_run |only a successful shell|acquire-shell-station|wait-shell|acquire-pipeline-natives|Linux runner builds|a sparse checkout|pionGitAuthEnv|rustEnv)"
  native_wf_static_skip="$native_wf_skip|^pipeline\.yml plan "
  if [ $tests_ran = 0 ] && touches "$native_full_re"; then
    step "natives: missing/status via GraphQL, release fallback, and shell-station wait" node --test test/native-missing-plan.test.ts test/native-release-fallback.test.ts
  fi
  if [ $tests_ran = 0 ] && ! touches "$native_full_re" && touches "$native_plan_wf_re"; then
    step "CI: workflow and action plan guards" node --test --test-skip-pattern="$native_wf_skip" test/native-missing-plan.test.ts
  fi
  if [ $tests_ran = 0 ] && ! touches "$native_full_re" && ! touches "$native_plan_wf_re" && touches '^\.github/workflows/'; then
    step "CI: workflow static guards" node --test --test-skip-pattern="$native_wf_static_skip" test/native-missing-plan.test.ts
  fi
  # A release's deltas within the job's end, the package and its feed put after them (pion/app/scripts/beta.sh publish).
  if touches '^pion/app/scripts/beta\.sh$|^scripts/beta-deadline'; then
    step "preview publish: deltas bounded by the job's end" bash scripts/beta-deadline-test.sh
  fi
  # Reversible-undo guard (scripts/undone.sh) self-tests when the check or its test suite changes.
  if touches '^scripts/(undone(_test)?\.sh|(test_)?undone\.py)$'; then
    step "undone guard self-test" sh -c '
      d=$(mktemp -d)
      trap '\''rm -rf "$d"'\'' EXIT
      sh scripts/undone_test.sh > "$d/1.log" 2>&1 & p1=$!
      STILLFAIL_UNDONE_NO_PY=1 sh scripts/undone_test.sh > "$d/2.log" 2>&1 & p2=$!
      python3 -m unittest scripts/test_undone.py > "$d/3.log" 2>&1 & p3=$!
      rc=0
      wait "$p1" || { rc=$?; echo "=== undone_test.sh (python) failed ($rc) ===" >&2; cat "$d/1.log" >&2; }
      wait "$p2" || { r=$?; [ "$rc" -eq 0 ] && rc=$r; echo "=== undone_test.sh (no-py) failed ($r) ===" >&2; cat "$d/2.log" >&2; }
      wait "$p3" || { r=$?; [ "$rc" -eq 0 ] && rc=$r; echo "=== test_undone.py failed ($r) ===" >&2; cat "$d/3.log" >&2; }
      exit "$rc"
    '
  fi
  # Release included-changes manifests, signing verification, and pruning rules.
  if touches '^pion/app/scripts/mac-dmg(-layout\.py|\.sh|-bg\.swift)|^pion/app/scripts/mac_dmg_layout_test\.py$'; then
    step "macOS DMG layout generator" python3 pion/app/scripts/mac_dmg_layout_test.py
  fi
  # A replay trace made from a run's log: only the app's lines, nothing of the machine's (pion/app/scripts/rerecord.sh).
  if touches '^pion/app/scripts/trace(_test)?\.mjs$'; then
    step "replay traces: what a recording keeps and refuses" node --test pion/app/scripts/trace_test.mjs
  fi
  if touches '^pion/app/scripts/mac-dmg(-test)?\.sh$'; then
    step "macOS DMG: detach by device, hdiutil one image at a time" bash pion/app/scripts/mac-dmg-test.sh
  fi
  if [ $tests_ran = 0 ] && touches '^\.github/sign-station\.sh$|^pion/app/scripts/(mac-sign-station-tar|helper-signature)\.sh$|^test/mac-sign-station-tar\.test\.ts$'; then
    step "macOS station: its programs signed for notarization" node --test test/mac-sign-station-tar.test.ts
  fi
  if [ $tests_ran = 0 ] && touches '^\.github/release-desktop(-both)?\.sh$|^test/release-(app|mac-handoff)\.test\.ts$'; then
    step "macOS desktop release scripts" node --test test/release-app.test.ts test/release-mac-handoff.test.ts
  fi
  if touches '^scripts/(release-(included(\.test)?|prune|sign)|tui-release)\.ts$|^shared/release-signed\.ts$|^test/(release-prune|tui-release)\.test\.ts$'; then
    if [ $tests_ran = 1 ]; then
      step "release included-changes manifest test" node --test scripts/release-included.test.ts
    else
      step "release signing and pruning" node --test scripts/release-included.test.ts test/release-prune.test.ts test/tui-release.test.ts
    fi
  fi
  # What the bucket refuses: a name written once put over, a feed going back (its tests, fake R2).
  if [ $tests_ran = 0 ] && touches '^scripts/release(-put)?\.sh$|^test/release-(station-feed|by-hand|write-once|hand)\.test\.ts$'; then
    step "release put" node --test test/release-station-feed.test.ts test/release-by-hand.test.ts test/release-write-once.test.ts test/release-hand.test.ts
  fi
  # The app's variants and carried files read with no MoonBit (win.sh variant(), mac-app.sh load_variant, scripts/assets).
  if [ $tests_ran = 0 ] && touches '^pion/app/(variants\.json|scripts/(win\.sh|mac-app\.sh|assets))$|^test/app-nomoon-fallbacks\.test\.ts$'; then
    step "the app's variants and carried files with no MoonBit" node --test test/app-nomoon-fallbacks.test.ts
  fi
  # The UIs never make a request of a station or still.fail cloud themselves: they name what they want done
  # (shared/ops.ts), and the core, which knows what it changes, brings every topic that shows it up to date.
  if touches '^(web/src|web/ui|pion/app/packages|pion/ui/packages)/'; then
    step "no requests from the UIs" sh -c '! git grep -nE "(station|cloud)\.request\(" -- web/src web/ui pion/app/packages pion/ui/packages'
  fi
  # The design system (web/ui, @stillfail/ui) stands on its own: nothing of the app's (web/src: its core, station,
  # cloud, preferences), so the share page and anything else can draw with it. The app gives it what it needs (words,
  # language) through its setters.
  if touches '^web/ui/'; then
    step "the design system on its own" sh -c '! git grep -nE "(from|import) +\"(\.\./)+(src|client|station|cloud)/" -- web/ui'
  fi
  # Colours mixed in sRGB: Chromium leaves an OKLCH mix of near greys with its hue unset but a little chroma, and draws
  # it at hue 0, so the grey grounds (code, tables, tool steps) turned pink.
  if touches '^(web/src|web/ui)/'; then
    step "colours mixed in sRGB" sh -c '! git grep -n "in oklch" -- web/src web/ui'
  fi
  # Prefixes are the build's (Lightning CSS adds -webkit- where the browsers built for want it). Written by hand after
  # the standard property, Lightning CSS keeps only the last of the two, the prefixed one: Chrome drew no frosted glass
  # behind the site's bar, the composer or the viewers, and selected text the styles said not to.
  if touches '^(web/src|web/ui)/'; then
    step "prefixes from the build" sh -c '! git grep -nE "Webkit(BackdropFilter|UserSelect|Mask[A-Za-z]*|BoxDecorationBreak):" -- web/src web/ui'
  fi
  # Type sizes are the tokens' (web/ui/src/styles/tokens.css.ts: text-micro … text-display), never a style's own (an em, relative to its text, may be).
  if touches '^web/(src|ui)/'; then
    step "type sizes from tokens" sh -c '! git grep -nE "fontSize: *(\"[0-9.]+(px|rem)|[0-9])|font: *\"[^\"]*[0-9.]+px" -- "web/src/*.css.ts" "web/ui/*.css.ts"'
    # Three weights: 400, 500 to stand out, 600 for titles (the official site's hero aside).
    step "three type weights" sh -c '! git grep -nE "fontWeight: *\"?(100|200|300|[5-6][1-9]0|[5-6][0-9][1-9]|7[0-9]{2}|8[0-9]{2}|9[0-9]{2}|bold|bolder|lighter)\b" -- "web/src/*.css.ts" "web/ui/*.css.ts"'
    # The safe area is read through --safe-top … (styles/global.css.ts), never env() itself: the stories put the page on
    # each phone's by setting those.
    step "safe area through its vars" sh -c '! git grep -n "env(safe-area-inset" -- "web/src/*.ts" "web/src/*.tsx" "web/ui/*.ts" "web/ui/*.tsx" ":!web/src/styles/global.css.ts"'
    # Motion reduced is read from the page's root (@stillfail/ui styles/still.ts STILL), which the 外观 page's setting
    # decides when it says so (motion.ts followMotion, the one place that reads the system's query); a media query of
    # its own would not hear the setting.
    step "reduced motion from the root" sh -c '! git grep -n "prefers-reduced-motion" -- "web/src/*.ts" "web/src/*.tsx" "web/ui/*.ts" "web/ui/*.tsx" ":!web/ui/src/motion.ts" ":!web/ui/src/styles/still.ts"'
    # Motion reduced is one clock, not a way of its own (styles/global.css.ts): what moves does as ever, its motion only
    # taking no time, so no script asks whether it is reduced or plays a motion of its own.
    step "reduced motion as one clock" sh -c '! git grep -nE "reducedMotion\(\)|\.animate\(" -- "web/src/*.ts" "web/src/*.tsx" "web/ui/*.ts" "web/ui/*.tsx"'
    # No corner of its own in what a change adds: a corner is a token (vars.r*) or follows what it sits in (align.ts
    # surface/inner, docs/ui-panels.md); circles, capsules and marks of 4 or less may say theirs, as may a line that says
    # why with "own corner:".
    added 'web/src/*.css.ts' 'web/ui/*.css.ts' | grep -E '[bB]order[A-Za-z]*Radius: *([`"][^`"]*([5-9]|[1-9][0-9]+)(\.[0-9]+)?px|([5-9]|[1-9][0-9]+)\b)' \
      | grep -vE 'Radius: *("999px"|999\b)|own corner:' > "$tmp/corners" || true
    step "no corner of its own (in what this adds)" sh -c "! grep . '$tmp/corners'"
    # One light for the pointer in what a change adds: a hover lays the ink, `vars.hover` (lit.ts
    # `litOver` over a ground of its own), or takes a solid ground a step towards the page (`vars.primaryHover`, a colour
    # 85% mixed with the canvas); never a colour, a tint or a filter of its own. One that must says why with "own hover:".
    added 'web/src/*.css.ts' 'web/ui/*.css.ts' | grep -E ':hover[^{]*\{[^}]*(background(Color)?|filter): *' \
      | grep -vE '(background(Color)?): *(vars\.hover|vars\.primaryHover|ink|"none"|"transparent")\b|85%, \$\{vars\.canvas\}|own hover:' > "$tmp/hovers" || true
    step "one light for the pointer (in what this adds)" sh -c "! grep . '$tmp/hovers'"
    # No margin taken back by hand: a ground reaching past its words, a corner, a column, a centring is one of
    # styles/align.ts's (bleedX, surface, columns, centred…), so its numbers are said once (a var's own negative may be).
    step "no hand-written negative margins" sh -c '! git grep -nE "margin[A-Za-z]*: *(-[0-9]|[\"\`][^\"\`]*[ (]-[0-9]|[\"\`]-[0-9])" -- "web/src/*.css.ts" "web/ui/*.css.ts" | grep -v "calc(-1 \* var("'
    # A small panel stands on controls.css.ts popover: surface() only for it and the three that are not
    # popovers (a notice, ⌘K, the composer's list of chats).
    step "small panels on one ground" sh -c '! git grep -n "\.\.\.surface(" -- "web/src/*.css.ts" "web/ui/*.css.ts" ":!web/ui/src/styles/controls.css.ts" ":!web/src/SystemBubbles.css.ts" ":!web/src/Switcher.css.ts" ":!web/src/ChatRef.css.ts"'
  fi
  if [ $tests_ran = 0 ] && touches '^scripts/timers\.ts$|^test/timers\.test\.ts$'; then
    parsed "timers check's own test" node --test test/timers.test.ts
  fi
  # Route handlers never silently drop caller-supplied items via `.slice(`: reject oversized inputs with 400 instead.
  # Any legitimate `.slice(` added or modified in a route file (display cap, string/path prefix strip, ISO timestamp)
  # must explain why on the same line with `cap:` (e.g. `// cap: ...`).
  if touches '^pion/station-host/host_sessions/src/'; then
    added 'pion/station-host/host_sessions/src/*route*.pion' \
      'pion/station-host/host_sessions/src/members.pion' \
      'pion/station-host/host_sessions/src/member_*.pion' \
      'pion/station-host/host_sessions/src/delivery.pion' \
      'pion/station-host/host_sessions/src/uploads.pion' \
      'pion/station-host/host_sessions/src/message_quotes.pion' \
      ':(exclude,glob)pion/station-host/host_sessions/src/*_test.pion' \
      | grep -vE '^\+[[:space:]]*//' | grep -nE '\.slice\(' | grep -v 'cap:' > "$tmp/route_slices" || true
    step --inline "route handlers mark any added .slice( with cap: (in what this adds)" sh -c "if grep . '$tmp/route_slices'; then echo 'route .slice( requires a same-line cap: comment explaining the bound or why truncation is intended (or return 400 instead of silently dropping items)'; exit 1; fi"
  fi
  # Every part speaks every language its people do: no Chinese string literal in shared, web/src,
  # pion/client-core/packages, pion/station-main/packages, pion/station-host, pion/app/packages,
  # pion/ui/packages or pion/tui/packages beyond its list
  # (scripts/{shared,web,pion-core,pion-station,pion-station-host,pion-app,pion-ui,pion-tui}-words.allow), which only falls; a person's words go through the
  # catalog (scripts/i18n-words.ts). The web's .tsx are read by TypeScript's parser, so after the root's packages.
  # (what each list is held against, set whatever is touched: every step below reads it)
  case "$mode" in
    commit) words_args="--base $against" ;;
    push|full) words_args="$range" ;;
    all)
      if git rev-parse --verify origin/main >/dev/null 2>&1; then
        words_args="origin/main..HEAD"
      else
        words_args=""
      fi
      ;;
    *) words_args="" ;;
  esac
  if touches '^shared/|^scripts/i18n-words\.ts$|^scripts/shared-words\.allow$'; then
    # shellcheck disable=SC2086
    step "shared words: no Chinese literal in shared beyond the list that only falls" node scripts/i18n-words.ts --target shared $words_args
  fi
  if touches '^web/src/|^scripts/i18n-words\.ts$|^scripts/web-words\.allow$'; then
    prep root deps .
    # shellcheck disable=SC2086
    step "web words: no Chinese literal or JSX text in web/src beyond the list that only falls" after root node scripts/i18n-words.ts --target web $words_args
  fi
  if touches '^pion/client-core/packages/|^scripts/i18n-words\.ts$|^scripts/pion-core-words\.allow$'; then
    # shellcheck disable=SC2086
    step --inline "pion core words: no Chinese literal in pion/client-core/packages beyond the list that only falls" node scripts/i18n-words.ts --target pion-core $words_args
  fi
  if touches '^pion/station-main/packages/|^scripts/i18n-words\.ts$|^scripts/pion-station-words\.allow$'; then
    # shellcheck disable=SC2086
    step --inline "pion station words: no Chinese literal in pion/station-main/packages beyond the list that only falls" node scripts/i18n-words.ts --target pion-station $words_args
  fi
  if touches '^pion/station-host/|^scripts/i18n-words\.ts$|^scripts/pion-station-host-words\.allow$'; then
    # shellcheck disable=SC2086
    step --inline "pion station host words: no Chinese literal in pion/station-host beyond the list that only falls" node scripts/i18n-words.ts --target pion-station-host $words_args
  fi
  if touches '^pion/app/packages/|^pion/app/scripts/(gen-carried|word-tables)\.mjs$|^scripts/i18n-words\.ts$|^scripts/pion-app-words\.allow$'; then
    # shellcheck disable=SC2086
    step "pion app words: no Chinese literal in pion/app/packages beyond the list that only falls" node scripts/i18n-words.ts --target pion-app $words_args
  fi
  if touches '^pion/ui/packages/|^scripts/i18n-words\.ts$|^scripts/pion-ui-words\.allow$'; then
    # shellcheck disable=SC2086
    step "pion ui words: no Chinese literal in pion/ui/packages beyond the list that only falls" node scripts/i18n-words.ts --target pion-ui $words_args
  fi
  if touches '^pion/tui/packages/|^scripts/i18n-words\.ts$|^scripts/pion-tui-words\.allow$'; then
    # shellcheck disable=SC2086
    step "pion tui words: no Chinese literal in pion/tui/packages beyond the list that only falls" node scripts/i18n-words.ts --target pion-tui $words_args
  fi
  # The same code is still.fail and monoid (client/i18n/brand.ts): no literal of the app, the core or the station writes
  # still.fail's name out beyond scripts/brand-words.allow, which only falls.
  if touches '^(pion/(client-core|station-main|ui)/packages|pion/(station-host|app))/|^cloud/src/install(-windows)?\.ts$|^scripts/i18n-words\.ts$|^scripts/brand-words\.allow$'; then
    # shellcheck disable=SC2086
    step --inline "product name: no still.fail written out beyond the list that only falls" node scripts/i18n-words.ts --target brand $words_args
  fi
  if touches '^client/i18n/catalog/[^/]+/tui\.json$|^pion/tui/'; then
    step "TUI words_gen.pion is what the catalog generates" node pion/tui/scripts/gen-words.mjs --check
  fi
  if [ $tests_ran = 0 ] && touches '^pion/tui/scripts/gen-words\.mjs$|^test/tui-words\.test\.ts$'; then
    prep root deps .
    step "TUI words generator's own test" after root node --test test/tui-words.test.ts
  fi
  if [ $tests_ran = 0 ] && touches '^scripts/i18n-words\.ts$|^pion/app/scripts/word-tables\.mjs$|^test/i18n-words\.test\.ts$'; then
    prep root deps .
    step "words checks' own tests" after root node --test test/i18n-words.test.ts
  fi
  if [ $tests_ran = 0 ] && touches '^scripts/check-listeners\.ts$|^test/check-listeners\.test\.ts$'; then
    parsed "listeners guard test" node --test test/check-listeners.test.ts
  fi
  # The mesh's base (station/AGENTS.md, Its shape): its wire and door, and what they stand on, serve another program
  # without the station's business, so none of them imports a file outside their own set, a type's either, nor says
  # still.fail's name in its code (scripts/mesh-base.ts lists the set).
  if touches '^station/test/support/mesh/|^pion/station-main/packages/mesh_(wire|door|accept)/|^scripts/mesh-base\.ts$'; then
    step --inline "the mesh's base imports nothing of the station's business" node scripts/mesh-base.ts
  fi
  # The Node station is gone, and nothing goes back to it: any change may name it again, in whatever language
  # (scripts/station-support-apart.ts).
  if [ $full = 1 ]; then
    step --inline "the Node station is gone, and nothing goes back to it" index node scripts/station-support-apart.ts
  fi
  if [ $tests_ran = 0 ] && touches '^scripts/station-support-apart\.ts$|^test/station-support-apart\.test\.ts$'; then
    step --inline "Node station guard test" node --test test/station-support-apart.test.ts
  fi
  if [ $tests_ran = 0 ] && touches '^station/test/support/mesh/(door|wire)\.ts$|^test/mesh-door\.test\.ts$'; then
    step --inline "test servers' door test" node --test test/mesh-door.test.ts
  fi
  if touches '^pion/station-main/|^pion/station/|^scripts/pion-station-hygiene\.mjs$'; then
    case "$mode" in
      commit) hygiene_base="--base HEAD" ;;
      push|full) hygiene_base="--base ${range%%..*}" ;;
      all)
        if base=$(git merge-base origin/main HEAD 2>/dev/null); then
          hygiene_base="--base $base"
        else
          hygiene_base=""
        fi
        ;;
      *) hygiene_base="" ;;
    esac
    # shellcheck disable=SC2086
    step --inline "pion station: no wave names, no production test hooks" node scripts/pion-station-hygiene.mjs $hygiene_base
  fi
  # The apps' SQLite and the bounds that would show another one slower never move in one change (check-structure.mjs's
  # rule 25 says which SQLite the apps run).
  if touches '^pion/client-core/scripts/(check-structure|engine-bounds)\.mjs$'; then
    case "$mode" in
      commit) engine_base="--base $against --staged" ;;
      push|full)
        case "$range" in
          *..*) engine_base="--base ${range%%..*} --tip ${range##*..}" ;;
          *) engine_base="--base $range" ;;
        esac
        ;;
      all) if git rev-parse -q --verify origin/main > /dev/null; then engine_base="--base origin/main"; else engine_base=""; fi ;;
      *) engine_base="" ;;
    esac
    step --inline "client core: the engine-bounds check's own test" node pion/client-core/scripts/engine-bounds.mjs --self-test
    # shellcheck disable=SC2086
    [ -z "$engine_base" ] || step --inline "client core: no bound moved beside another SQLite" index node pion/client-core/scripts/engine-bounds.mjs $engine_base
  fi
  # The retired MoonBit compat package and transpiler names stay gone from every Pion workspace, not only those whose
  # own workflow runs pion/app/scripts/check-hygiene.sh (a pion/wasm_vm change once brought them back unseen). Git
  # quotes a non-ASCII path (core.quotePath), so the path may start with `"`.
  if touches '^"?pion/'; then
    step --inline "pion: no mbt_compat or mbt2pion names anywhere under pion/" sh pion/app/scripts/check-hygiene.sh --retired
  fi
  # The SQLite handle tables are looked up with no lock: only what changes a table takes it (station_sqlite.c's head).
  if touches '^pion/station/packages/sqlite_ffi/native/station_sqlite\.[ch]$|^scripts/sqlite-table-lock\.py$'; then
    step "sqlite_ffi: the table lock stays off the lookups" python3 scripts/sqlite-table-lock.py
    step "sqlite_ffi: the table lock check's own test" python3 scripts/sqlite-table-lock.py --self-test
  fi
  # Every route the members' read lane answers is in its equivalence run (host_connects/tests read_lane_routes_gen.pion).
  if touches '^pion/station-host/(host_sessions/src/|tests/e2e/(read_lane_routes|pion_routes|pion_cond|route_scan_common)\.py$|host_connects/tests/src/read_lane_routes_gen\.pion$)|^pion/station/packages/reader_serve/'; then
    step --inline "station-host: the read lane's routes generated anew" python3 pion/station-host/tests/e2e/read_lane_routes.py --check
  fi
  # Every member route is in the lists that say what each role is answered, and none there is gone from the sources.
  if touches '^pion/station-host/(host_[a-z_]+/src/|tests/e2e/((member_routes_check|pion_routes|pion_cond|route_scan_common)\.py|member-routes-(by-node|pion-only)\.json)$)|^pion/station/packages/reader_serve/'; then
    step --inline "station-host: every member route is listed with what each role may do" python3 pion/station-host/tests/e2e/member_routes_check.py
  fi
  if touches '^pion/station-host/tests/e2e/(member_routes_check|pion_routes|pion_cond|route_scan_common)\.py$|^scripts/check\.sh$'; then
    step --inline "station-host: the member routes check's own test" python3 pion/station-host/tests/e2e/member_routes_check.py --self-test
  fi
  if touches '^scripts/pion-station-hygiene\.mjs$|^station/test/pion-station-hygiene\.test\.ts$'; then
    step "pion station hygiene's own test" node --test station/test/pion-station-hygiene.test.ts
  fi
  # The Pion catalogs are generated from client/i18n (scripts/gen-pion-i18n.mjs): the station's every station.json key,
  # the client core's the keys its sources name and every station key (a notice's code), each a `tr` call names being in
  # the catalog.
  if touches '^client/i18n/|^scripts/gen-pion-i18n\.mjs$|^pion/station-main/scripts/gen-i18n\.mjs$|^pion/station-main/packages/station_ops/src/i18n_catalog\.pion$|^pion/client-core/packages/'; then
    step --inline "pion catalogs generated from client/i18n" node scripts/gen-pion-i18n.mjs --check
  fi
  # The shapes the Pion client core puts its values through are generated from the shared schema (shared/shapes/schema.ts:
  # pion/client-core/scripts/gen-pion-shapes.mjs).
  if touches '^shared/shapes/|^pion/client-core/scripts/gen-pion-shapes\.mjs$|^pion/client-core/packages/present/src/shapes_gen\.pion$'; then
    step "pion client core shapes generated from the shared schema" node pion/client-core/scripts/gen-pion-shapes.mjs --check
  fi
  if [ $tests_ran = 0 ] && touches '^pion/client-core/scripts/gen-pion-shapes\.mjs$|^test/gen-pion-shapes\.test\.ts$'; then
    step "pion client core shapes: what fails and how two additions merge" node --test test/gen-pion-shapes.test.ts
  fi
  # A push's words said on a device, tested by the client core from the vectors the web's worker is held to too.
  if touches '^client/i18n/push-notice-vectors\.json$|^pion/client-core/scripts/gen-push-vectors\.mjs$|^pion/client-core/packages/views/src/push_notice_vectors_test\.pion$'; then
    step "pion client core push words test from the shared vectors" node pion/client-core/scripts/gen-push-vectors.mjs --check
  fi
  # A formula's glyphs (math_font_gen.pion, MathJax's TeX font as the core lays it out) are each an outline the UIs hold
  # (pion/client-core/scripts/gen-math-font.mjs --check), or the app draws the formula as its source.
  if touches '^pion/ui/packages/sf_assets_data/src/math_glyphs\.(pion|gz)$|^pion/client-core/scripts/gen-math-font\.mjs$|^pion/client-core/packages/views/src/math_font_gen\.pion$'; then
    step "pion client core math font: every glyph an outline the UIs hold" node pion/client-core/scripts/gen-math-font.mjs --check
  fi
  # The workspace core_gate pc-scale grows is the real-size one (pion/client-core/scripts/gen-pc-scale-fixture.mjs, of
  # pion/client-core/test/scale/real-size.ts): checked in, as pion-client-core-test's sparse checkout runs no TypeScript.
  if touches '^pion/client-core/test/scale/|^pion/client-core/scripts/gen-pc-scale-fixture\.mjs$|^pion/client-core/test/fixtures/pc-scale\.json\.gz$'; then
    # real-size.ts imports the root packages. A clean checkout can reach it before pnpm links them.
    scale_wait=""
    if [ -z "${STILLFAIL_NO_PREP:-}" ]; then prep root deps .; scale_wait="after root"; fi
    # shellcheck disable=SC2086 # step takes "after root" as two arguments.
    step "pion client core scale gate fixture from the real-size workspace" $scale_wait node pion/client-core/scripts/gen-pc-scale-fixture.mjs --check
  fi
  # The app's words (sfbase's and settings' five tables) are client/i18n/catalog's, and the web's files a page of it
  # carries (viz.css, bridge.js, components.js, design/icons, the preview's page.js) are those files as they are, and
  # the iOS share extension's words (pion/app/ios/share) the catalog's and its notification service extension's
  # (pion/app/ios/notify/words) web/push-words.ts's (pion/app/scripts/gen-carried.mjs: written again by it). Each key the app's sources name is in the tables.
  if touches '^client/i18n/catalog/|^web/src/viz/(viz\.css|bridge\.js|components\.js)$|^design/icons/|^pion/app/assets/preview/page\.js$|^pion/(app|ui)/packages/[^/]+/src/[^/]+\.pion$|^pion/app/scripts/(gen-carried|word-tables)\.mjs$|^pion/app/ios/(share|notify/words)/|^web/(push-words|admin-build)\.ts$'; then
    step "the app's words from client/i18n/catalog and the web's files it carries" node pion/app/scripts/gen-carried.mjs --check
  fi
  if [ $tests_ran = 0 ] && touches '^pion/app/scripts/(gen-carried|word-tables)\.mjs$|^test/gen-carried\.test\.ts$|^web/push-words\.ts$'; then
    step "the app's words and carried files: what fails and what is written" node --test test/gen-carried.test.ts
  fi
  # The web's words, a file a language of those tables, and the page's side that fetches them.
  if [ $tests_ran = 0 ] && touches '^pion/app/(scripts/(web-words|word-tables)|web/words)\.mjs$|^pion/app/packages/(sfbase|settings)/src/words_tables\.pion$|^test/web-words\.test\.ts$'; then
    step "the web's words: a file a language, and how the page fetches them" node --test test/web-words.test.ts
  fi
  # core-alloc-gate's budgets file is one sorted line a budget, as pion/client-core/scripts/alloc-budget.mjs writes it,
  # and the script takes no argument it does not know (neither needs pionc).
  if touches '^pion/client-core/(test/core-alloc-budget\.(txt|mjs)|scripts/alloc-budget\.mjs|test/core-alloc-gate\.test\.mjs)$'; then
    step "core-alloc-gate's budgets file as alloc-budget.mjs writes it" node pion/client-core/scripts/alloc-budget.mjs --check
    step "alloc-budget.mjs's arguments and the budgets file's form" node --test --test-name-pattern='alloc-budget\.mjs|budgets file' pion/client-core/test/core-alloc-gate.test.mjs
  fi
  if [ $tests_ran = 0 ] && touches '^scripts/gen-pion-i18n\.mjs$|^test/gen-pion-i18n\.test\.ts$'; then
    step "pion catalogs' generator's own test" node --test test/gen-pion-i18n.test.ts
  fi
  # A station's coded notices as clients show them (client/i18n/notice-codes.json): station keys every language says.
  if [ $tests_ran = 0 ] && touches '^client/i18n/|^test/notice-codes\.test\.ts$'; then
    step "notice codes: station keys every language says alike" node --test test/notice-codes.test.ts
  fi
  # Symmetric static invariants for the Pion station workspace (pion/station-main/packages/):
  # Comment-stripping scanner (BSD/GNU identical) enforcing:
  # - no polling timers without a `timer:` comment on the line or previous line;
  # - no direct `"proc.run"` / `proc_run(` (use station_sys::proc_spawn), and blocking `shell_sync*`/`shell_call_wait` require `sync:`;
  # - no raw SQLite transaction SQL at statement start in string literals (case-sensitive; allows CREATE TRIGGER and prose/labels);
  # - listeners stay local ("127.0.0.1"/"::1"/"localhost", unix_listen, tcp_listen_fd, or { fd: ... }) and no tunnel names appear.
  if touches '^pion/station-main/packages/|^scripts/check\.sh$'; then
    step --inline "pion station-main: static invariants (timers, proc.run/sync, sqlite tx, local listeners, tunnels)" node --input-type=module -e '
      import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
      import { join } from "node:path";

      const root = "pion/station-main/packages";
      if (!existsSync(root)) process.exit(0);

      function walk(dir, out = []) {
        for (const e of readdirSync(dir)) {
          const p = join(dir, e);
          const st = statSync(p);
          if (st.isDirectory()) walk(p, out);
          else if (e.endsWith(".pion") && !e.endsWith("_test.pion")) out.push(p);
        }
        return out;
      }

      function stripComments(src) {
        let out = "";
        for (let i = 0; i < src.length; ) {
          const c = src[i];
          if (c === "/" && src[i + 1] === "/") {
            let j = src.indexOf("\n", i);
            if (j < 0) j = src.length;
            out += " ".repeat(j - i);
            i = j;
          } else if (c === "/" && src[i + 1] === "*") {
            let j = src.indexOf("*/", i + 2);
            j = j < 0 ? src.length : j + 2;
            out += src.slice(i, j).replace(/[^\n]/g, " ");
            i = j;
          } else if (c === "\"") {
            let j = i + 1;
            while (j < src.length) {
              if (src[j] === "\\") { j += 2; continue; }
              if (src[j] === "\"") { j++; break; }
              j++;
            }
            out += src.slice(i, j);
            i = j;
          } else {
            out += c;
            i++;
          }
        }
        return out;
      }

      const timerRe = /\b(?:effect::sleep_k|sleep_k|sleep_later_k|timer_before|arm_[A-Za-z0-9_]*timer|register_timer|sleep_ms|set_interval|timer_every)\s*\(|\bSchedule::|\bEffect::(?:repeat|forever|sleep)\s*\(/;
      const procRunRe = /"proc\.run"|\bproc_run\s*\(/;
      const syncRe = /\b(?:shell_sync|shell_sync_json|shell_call_wait|sth_shell_sync)\s*\(/;
      const sqlTxRe = /^\s*(?:BEGIN(?:\s+(?:DEFERRED|IMMEDIATE|EXCLUSIVE))?(?:\s+TRANSACTION)?|COMMIT(?:\s+TRANSACTION)?|END(?:\s+TRANSACTION)?|ROLLBACK(?:\s+TRANSACTION)?(?:\s+TO(?:\s+SAVEPOINT)?\s+\S+)?|SAVEPOINT\s+\S+|RELEASE(?:\s+SAVEPOINT)?\s+\S+)\s*$/i;
      const triggerRe = /\bCREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i;
      const listenCallRe = /(?:\b(?:tcp_listen|udp_bind)\s*\(|(?:"tcp\.listen"|"udp\.bind"))/g;
      const listenAllowedRe = /(?:\\?")(?:127\.0\.0\.1(?::\d+)?|::1|localhost(?::\d+)?)(?:\\?")|\{\s*(?:\\?")?fd(?:\\?")?\s*:/;
      const nonLocalBindRe = /(?:\\?")(?:0\.0\.0\.0(?::\d+)?|::(?::\d+)?)(?:\\?")/;
      const explicitHostKeyRe = /(?:\\?")host(?:\\?")\s*:/;
      const tunnelRe = /tailcat|ngrok|cloudflared|localtunnel|trycloudflare|tailscale\s+(?:funnel|serve)/i;
      const hasAnnotation = (rawLines, idx, tag) => {
        const re = new RegExp(`(?://[^\\n]*|/\\*[\\s\\S]*?)${tag}:`);
        return re.test(rawLines[idx] ?? "") || (idx > 0 && re.test(rawLines[idx - 1] ?? ""));
      };

      // Extract balanced call text across multiple lines starting from `(` (for `tcp_listen(` / `udp_bind(`)
      // or walking back across newlines to the enclosing `(` (for `"tcp.listen"` / `"udp.bind"` arguments).
      function callTextFrom(code, idx, token) {
        let open = -1;
        if (token.startsWith("\"")) {
          let depth = 0;
          for (let i = idx - 1; i >= 0; i--) {
            const c = code[i];
            if (c === "\"") {
              // Skip backwards over string literal.
              i--;
              while (i >= 0) {
                if (code[i] === "\"") {
                  let bs = 0;
                  for (let k = i - 1; k >= 0 && code[k] === "\\"; k--) bs++;
                  if (bs % 2 === 0) break;
                }
                i--;
              }
              continue;
            }
            if (c === ")") depth++;
            else if (c === "(") {
              if (depth === 0) { open = i; break; }
              depth--;
            }
          }
        } else {
          open = code.indexOf("(", idx);
        }
        if (open < 0 || code[open] !== "(") {
          const end = code.indexOf("\n", idx);
          return code.slice(idx, end < 0 ? code.length : end);
        }
        let depth = 0;
        for (let i = open; i < code.length; i++) {
          const c = code[i];
          if (c === "\"") {
            i++;
            while (i < code.length) {
              if (code[i] === "\\") { i += 2; continue; }
              if (code[i] === "\"") break;
              i++;
            }
            continue;
          }
          if (c === "(") depth++;
          else if (c === ")") {
            depth--;
            if (depth === 0) return code.slice(open, i + 1);
          }
        }
        return code.slice(open);
      }

      const violations = [];
      for (const file of walk(root)) {
        const raw = readFileSync(file, "utf8");
        const rawLines = raw.split("\n");
        const code = stripComments(raw);
        const codeLines = code.split("\n");
        for (let i = 0; i < codeLines.length; i++) {
          const line = codeLines[i];
          const ln = i + 1;
          if (timerRe.test(line) && !hasAnnotation(rawLines, i, "timer")) {
            violations.push(`${file}:${ln}: no polling timers without timer: (${rawLines[i].trim()})`);
          }
          if (procRunRe.test(line)) {
            violations.push(`${file}:${ln}: no proc.run on main loop`);
          }
          if (syncRe.test(line) && !hasAnnotation(rawLines, i, "sync")) {
            violations.push(`${file}:${ln}: no unmarked blocking shell sync calls (${rawLines[i].trim()})`);
          }
          for (const m of line.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
            const lit = m[1];
            if (triggerRe.test(lit)) continue;
            for (const stmt of lit.split(";")) {
              if (sqlTxRe.test(stmt)) {
                violations.push(`${file}:${ln}: no raw SQLite transaction SQL (use sql_db): "${lit}"`);
                break;
              }
            }
          }
          if (tunnelRe.test(line)) {
            violations.push(`${file}:${ln}: no tunnel into a station (${rawLines[i].trim()})`);
          }
        }
        for (const m of code.matchAll(listenCallRe)) {
          const token = m[0];
          const call = callTextFrom(code, m.index, token);
          const ln = code.slice(0, m.index).split("\n").length;
          // `client/shell` `"tcp.listen"` is hardcoded to 127.0.0.1 or inherited fd in Rust (`client/shell/src/net.rs` `"tcp.listen"`);
          // allow it unless an explicit non-local address or `"host":` key appears in the call.
          const isShellTcpListen = token === "\"tcp.listen\"" && !explicitHostKeyRe.test(call);
          if (nonLocalBindRe.test(call) || (!isShellTcpListen && !listenAllowedRe.test(call))) {
            violations.push(`${file}:${ln}: listeners on this machine only (${rawLines[ln - 1].trim()})`);
          }
        }
      }
      if (violations.length > 0) {
        console.error(violations.join("\n"));
        process.exit(1);
      }
    '
  fi
  # The base in Pion (pion/base) says the device base's own words for its mesh (scripts/pion-base-words.json), and its
  # reader of an event stream reads as the shared one in TypeScript does (shared/sse.ts): the tables and cases each
  # script writes are what those give.
  if touches '^pion/base/packages/mesh/src/|^scripts/pion-base-words\.(ts|json)$'; then
    step "the base in Pion says the device base's words" node scripts/pion-base-words.ts --check
  fi
  if touches '^pion/base/packages/wire/src/sse_made_test\.pion$|^shared/sse\.ts$|^scripts/pion-base-sse\.ts$'; then
    step "the base in Pion reads an event stream as the device base does" node scripts/pion-base-sse.ts --check
  fi
  # The stable channel's release notes (scripts/changelog.ts): each one read as CI will.
  if touches '^docs/releases/|^scripts/changelog\.ts$'; then step "release notes" sh -c 'node scripts/changelog.ts --stable > /dev/null'; fi
  # (the root's tests reach the station's sources too, test/pq-identity-mldsa87.test.ts its credentials: its
  # dependencies installed first)
  if touches "$ts_root"; then prep station deps station; step "typecheck: scripts and tests" after root after station pnpm exec tsgo -p tsconfig.json; fi
  if touches "$ts_web" || touches "$web_reads"; then
    step "typecheck: web" after root pnpm exec tsgo -p web/tsconfig.json
    [ -f web/src/core/iroh-pkg/.stand-in ] && later "web against the real iroh wasm"
  fi
  if touches "$ts_cloud"; then
    step "typecheck: cloud" after cloud after cloud-types sh -c 'cd cloud && pnpm run check'
  fi
  # The Pion core's CHAT_COLUMNS stay append-only, and its ensure* cold-open steps write nothing unbounded.
  if touches '^(pion/client-core/packages/store/src/(schema|schema_open|chat_tag|slack_said)\.pion|pion/client-core/scripts/open-o1-guard\.mjs)$'; then step "CHAT_COLUMNS append-only and ensure* O(1) guard" node pion/client-core/scripts/open-o1-guard.mjs --self-test --check; fi

fi

# Host-only changes can skip check-linux. When both jobs run, leave the scan to its ts part.
if [ "$delegate" = false ] && { part ts || { part station && [ "${STILLFAIL_CHECK_LINUX_RUNS:-0}" != 1 ]; }; } &&
   touches '^pion/station-host/|^scripts/station-shared-table-guard\.ts$|^test/station-shared-table-guard\.test\.ts$'; then
  step --inline "station: shared table writes go through host_sessions" index node scripts/station-shared-table-guard.ts
  if [ $tests_ran = 0 ]; then
    step --inline "station shared table guard test" node --test test/station-shared-table-guard.test.ts
  fi
fi

# Host-only changes can skip check-linux. When both jobs run, leave the scan to its ts part.
if [ "$delegate" = false ] && { part ts || { part station && [ "${STILLFAIL_CHECK_LINUX_RUNS:-0}" != 1 ]; }; } &&
   touches '^pion/station-host/|^scripts/station-windows-posix-guard\.ts$|^test/station-windows-posix-guard\.test\.ts$'; then
  step --inline "station: Windows paths and environment reads" index node scripts/station-windows-posix-guard.ts
  if [ $tests_ran = 0 ]; then
    step --inline "station Windows POSIX guard test" node --test test/station-windows-posix-guard.test.ts
  fi
fi

# Host-only changes can skip check-linux. When both jobs run, leave the scan to its ts part.
if [ "$delegate" = false ] && { part ts || { part station && [ "${STILLFAIL_CHECK_LINUX_RUNS:-0}" != 1 ]; }; } &&
   touches '^pion/station-host/|^pion/station-main/packages/|^pion/station/packages/|^scripts/(pion-station-gaps\.(ts|allow)|lex\.ts)$|^test/pion-station-gaps\.test\.ts$'; then
  step --inline "station: what the Pion station only looks like it does" index node scripts/pion-station-gaps.ts
  if [ $tests_ran = 0 ]; then
    step --inline "Pion station gaps test" node --test test/pion-station-gaps.test.ts
  fi
fi

# Host-only changes can skip check-linux and never run check-station. Run the refusal-code guards inline
# (pure Node, no natives or node_modules) whenever non-test Pion station sources, station refusal catalogs, or
# the guard files themselves change.
refusal_guard_paths='^pion/(station|station-main|station-host)/.*\.pion$|^client/i18n/catalog/[^/]+/station(\.refused)?\.json$|^station/test/(refusal-catalog\.test\.ts|support/ops/(generic-key|notice-code)\.ts|pion-refusal-calls\.test\.ts|fixtures/refusal-routes\.json)$|^scripts/check\.sh$'
refusal_guard_but='_test\.pion$|_codec_gen\.pion$|(^|/)(i18n_catalog|catalog_gen[^/]*)\.pion$|^pion/(station|station-main|station-host)/(.*/)?(tests|integration|scripts)/'
if [ "$delegate" = false ] && { part ts || { part station && [ "${STILLFAIL_CHECK_LINUX_RUNS:-0}" != 1 ]; }; } &&
   touches_but "$refusal_guard_paths" "$refusal_guard_but"; then
  step --inline "station: refusal codes and Pion refusal calls" node --test --test-timeout=60000 station/test/refusal-catalog.test.ts station/test/pion-refusal-calls.test.ts
fi

# The cloud's tests on their own (part cloud-tests: CI's check-base, beside the station's and the core's checks, not
# check-linux): there beside the root's tests the two shared its four vCPUs, 181 s together where each took 125 and 60
# alone, and a run that changed CI (every test: range=all) passed check-linux's five minutes six times in eleven
# (2026-12-10). While install and admin-scale wait on child processes and I/O, other files can use the CPU.
# Six files at a time used 93–95% of four Linux vCPUs without running out of memory or timing out.
if [ -n "${STILLFAIL_CHECK_PART:-}" ] && part cloud-tests && [ $full = 1 ] && touches "$ts_cloud"; then
  prep cloud deps cloud
  # shellcheck disable=SC2086 # the inputs are paths, split on purpose
  remembered "tests: cloud" "$cloud_inputs" after cloud env STILLFAIL_NODE_TEST_JOBS=6 sh -c 'cd cloud && pnpm test'
fi

if [ $full = 1 ]; then
  # `stillfail admin`, through stillfail-cli (its test is one of those, run alone where only the commands or the test changed).
  if part ts && [ $tests_ran = 0 ] && touches_but '^bin/(stillfail|stillfail\.(cmd|ps1)|admin-cli\.ts)$|^pion/cli/|^test/stillfail-admin-wrapper\.test\.ts$' '^pion/cli/.*(_test\.pion|\.md)$'; then step "stillfail admin wrapper test" node scripts/native.ts run cli -- node --test test/stillfail-admin-wrapper.test.ts; fi
  # Run standalone changed root test/*.test.ts files not already executed by a targeted rule above.
  if [ $full = 1 ] && part ts && [ $tests_ran = 0 ] && [ $core_tests = 0 ]; then
    changed_root_tests=""
    while IFS= read -r _rt_f; do
      case "$_rt_f" in
        test/*/*.test.ts) continue ;;
        test/*.test.ts)
          [ -f "$_rt_f" ] || continue
          case " $root_tests_ran " in *" $_rt_f "*) continue ;; esac
          case " $changed_root_tests " in *" $_rt_f "*) continue ;; esac
          if [ "$_rt_f" = "test/core-client.test.ts" ] && { [ -f web/src/core/iroh-pkg/.stand-in ] || [ ! -f web/src/core/iroh-pkg/built.js ]; }; then
            later "tests (need the iroh wasm)"
            continue
          fi
          changed_root_tests="${changed_root_tests:+$changed_root_tests }$_rt_f"
          ;;
      esac
    done <<EOF
$changed
EOF
    if [ -n "$changed_root_tests" ]; then
      # shellcheck disable=SC2086 # safe names enforced by core_tests' regex
      step "tests: changed" after root after station node --test --test-timeout=60000 $changed_root_tests
    fi
  fi
  # The station: it and its tests run whenever it, one of its native parts (the Pion reader's sources and the shell's
  # Cargo files among them, as plan.sh's station says them) or the words it says changed (station_paths and
  # station_paths_but: scripts/plan.sh reads them from these lines for CI's check-station).
  station_paths='^station/|^shared/|^vendor/|^client/whitespace\.ts$|^client/i18n/(catalog/[^/]+/station(\.refused)?\.json|brand\.ts|notice-code\.ts|notice-codes\.json|notice-edit-vectors\.json)$|^client/shell/|^libs/mesh-transport/|^pion/rules/js/|^scripts/native\.ts$|^scripts/station-slice\.sh$|^scripts/check\.sh$|^client/Cargo\.(toml|lock)$|^pion/station/(packages|pion\.(toml|lock)|TOOLCHAIN|scripts/)|^pion/base/packages/base_codec/|^pion/cli/|^pion/runner/(packages/|pion\.(toml|lock)$|scripts/build\.sh$)|^pion/launcher/(launcher/|pion\.(toml|lock)$|scripts/build\.sh$)|^bin/stillfail$|^scripts/scale-gate\.ts$'
  # (of the Pion reader's sources, its own tests and READMEs, which no station test runs: as plan.sh's station leaves them)
  station_paths_but='^pion/(station|runner|launcher|base/packages/base_codec)/(.*_test\.(pion|c)|(.*/)?README\.md)$|^pion/station/scripts/(ci_plan_pion_station|test_ci_plan_pion_station)\.py$'
  # Its tests' native parts, prebuilt (mesh addon, runner, the reader, and for darwin-arm64 and linux-x64 the Rust
  # station's archive command and the launcher).
  _check_uname_s=$(uname -s)
  _check_os="$_check_uname_s-$(uname -m)"
  station_natives="mesh runner pion-reader cli"
  case "$_check_os" in Darwin-*|Linux-x86_64) station_natives="mesh runner archive-rs launcher pion-reader cli" ;; esac
  if part station && touches_but "$station_paths" "$station_paths_but"; then
    prep station deps station
    step "typecheck: station" after station sh -c 'cd station && pnpm exec tsgo --noEmit'
  fi
  # A PR runs none of station-tests (the queue's check-station does): of them, these read sources alone, in seconds
  # and with nothing installed, so a PR hears of them here. station/test/static-guards-reads.mjs holds static_guards to
  # what they read.
  static_guards='^pion/(station|station-main)/packages/.*\.pion$|^pion/station-host/.*\.pion$|^station/test/(pion-static-guards\.test\.ts|pion-sqlite-tx-scanner\.ts|mb-reader-asked-coverage\.test\.ts|sessions-host-ops\.json|static-guards-reads\.mjs)$'
  static_guards_but='_test\.pion$|^pion/station-(main|host)/(.*/)?tests?/'
  if part station && ! part station-tests && [ "${GITHUB_EVENT_NAME:-}" = pull_request ] && touches_but "$static_guards" "$static_guards_but"; then
    step --inline "station: static guards" env STILLFAIL_GUARD_READS="$static_guards" STILLFAIL_GUARD_READS_BUT="$static_guards_but" node --import ./station/test/static-guards-reads.mjs --test --test-timeout=60000 station/test/pion-static-guards.test.ts station/test/mb-reader-asked-coverage.test.ts
  fi
  # (check-linux, run beside it whenever plan sets STILLFAIL_CHECK_LINUX_RUNS, reads them in its own ts part)
  if part station && ! part ts && [ "${STILLFAIL_CHECK_LINUX_RUNS:-0}" != 1 ]; then parser_gates; fi
  # A station test wanting the reader skips through station/test/prereq.ts, failing in CI (station/AGENTS.md, Tests).
  if part station && touches '^station/test/|^scripts/reader-skips\.ts$|^test/reader-skips\.test\.ts$'; then
    parsed "station tests: the reader's skips through prereq.ts" index node scripts/reader-skips.ts
    if [ $tests_ran = 0 ] && touches '^scripts/reader-skips\.ts$|^test/reader-skips\.test\.ts$'; then parsed "reader skips guard test" node --test test/reader-skips.test.ts; fi
  fi
  # The station's tests (station/test): every file, or one slice of them (STILLFAIL_STATION_SHARD="<i>/<n>": the
  # files dealt by what each costs, the longest first, each onto the slice with the least: scripts/station-slice.sh). CI runs them in slices on Linux runners of their own (pipeline.yml,
  # check-station), not on macos-ci, whose four runners share one Mac. A machine to itself, a slice takes the same every
  # run.
  if part station-tests && touches_but "$station_paths" "$station_paths_but"; then
    prep station deps station
    station_files=$(printf '%s' "${STILLFAIL_STATION_FILES:-}" | tr '\n\t' '  ' | sed 's/^ *//; s/ *$//')
    if [ -n "$station_files" ]; then
      # Targeted PR mode: run only the specified station test files without polluting the full-shard cache.
      # shellcheck disable=SC2016 # the command's own variables, expanded by its shell
      step "tests: station (pr)" after station env STATION_FILES="$station_files" STATION_NATIVES="$station_natives" sh -c 'cd station && set -- $STATION_FILES && [ "$#" -gt 0 ] && node ../scripts/native.ts run $STATION_NATIVES -- node ./test/run-files.mjs "$@"'
    else
      slice=${STILLFAIL_STATION_SHARD:-}
      # Node --test sorts its file arguments; run-files preserves the slice's longest-first order.
      # (STILLFAIL_NODE_TEST_JOBS: that many files at a time rather than Node's own count)
      # shellcheck disable=SC2016 # the command's own variables, expanded by its shell
      remembered "tests: station${slice:+ $slice}" "scripts/scale-gate.ts station shared client/i18n/brand.ts client/i18n/notice-code.ts client/i18n/notice-codes.json client/i18n/notice-edit-vectors.json client/i18n/catalog/zh/station.json client/i18n/catalog/zh-TW/station.json client/i18n/catalog/en/station.json client/i18n/catalog/ja/station.json client/i18n/catalog/ko/station.json client/i18n/catalog/zh/station.refused.json client/i18n/catalog/zh-TW/station.refused.json client/i18n/catalog/en/station.refused.json client/i18n/catalog/ja/station.refused.json client/i18n/catalog/ko/station.refused.json client/whitespace.ts client/shell libs/mesh-transport vendor pion/rules/js scripts/native.ts scripts/station-slice.sh pion/station pion/base/packages/base_codec pion/cli pion/runner pion/launcher bin/stillfail client/Cargo.toml client/Cargo.lock" after station env STATION_SLICE="$slice" STATION_NATIVES="$station_natives" sh -c 'cd station && files=$(sh ../scripts/station-slice.sh "${STATION_SLICE:-0/1}") && [ -n "$files" ] && node ../scripts/native.ts run $STATION_NATIVES -- node ./test/run-files.mjs $files'
    fi
  fi
  # The Pion station's real-process closed loop (G3, station/side/pion-station-sessions-host-e2e.test.ts): the
  # prebuilt stillfail-station-pion (pion/station-host on Linux and macOS, so STILLFAIL_STATION_HOST=1 holds it to
  # what the host does) with STILLFAIL_PION_SESSIONS_HOST=1 running real stillfail-runner turns, a handover and a
  # fail-stop, in seconds (none of them skipped: a skip fails it; each test held to 15 s). Part station: CI's
  # check-base, in gate.needs, runs it on every branch where what it runs changed (g3_paths; the binaries come from
  # this run's natives jobs when their keys changed, plan.sh's station).
  g3_paths='^pion/station-main/|^pion/station-host/|^pion/plugin_registry/(packages/plugin_registry/|pion\.toml$)|^pion/plugin_sdk/packages/plugin_proto/|^pion/tools/codecgen/(packages/codecgen_rt/|pion\.toml$)|^pion/station/(TOOLCHAIN$|pion\.(toml|lock)$|scripts/|packages/)|^pion/rules/packages/|^pion/sched/(packages/(sched_core|sched_plugin)/|pion\.toml$)|^pion/base/(packages/(base_codec|wire)/|pion\.toml$)|^station/side/pion-station-sessions-host-e2e\.test\.ts$|^pion/runner/(packages/|pion\.(toml|lock)$|scripts/build\.sh$)|^pion/launcher/(launcher/|pion\.(toml|lock)$|scripts/build\.sh$)|^pion/cli/scripts/pe-imports\.py$|^station/native/mesh/|^station/test/support/mesh/endpoint\.ts$|^station/test/(setup-env\.mjs|left-running\.ts|pion-pinned\.ts|sessions-host-ops\.json)$|^client/shell/|^client/Cargo\.(toml|lock)$|^libs/mesh-transport/|^client/i18n/(catalog/[^/]+/station\.json|brand\.ts)$|^vendor/|^scripts/(native\.ts|g3-timeout\.mjs|check\.sh)$'
  g3_paths_but='^pion/.*(_test\.(pion|c)|/(README|AGENTS|CLAUDE)\.md)$|^pion/station-host/(.*/)?(tests|integration)/|^pion/sched/packages/sched_plugin/testdata/|^pion/station-main/scripts/(ci_plan_pion_station_main|test_ci_plan_pion_station_main)\.py$|^pion/station/scripts/(ci_plan_pion_station|test_ci_plan_pion_station)\.py$'
  case "$_check_os" in Darwin-arm64|Linux-x86_64) g3_host=1 ;; *) g3_host="" ;; esac
  case "$mode" in plan-base|base-deps) g3_host=1 ;; esac
  if part station && [ -n "$g3_host" ] && touches_but "$g3_paths" "$g3_paths_but"; then
    # The host test imports only Node built-ins and local files. Its four binaries come from native.ts.
    remembered "tests: Pion station sessions host (G3)" "pion/station-main pion/station-host pion/plugin_registry/packages/plugin_registry pion/plugin_registry/pion.toml pion/sched/packages/sched_plugin pion/sched/pion.toml pion/base/packages/wire pion/base/pion.toml pion/plugin_sdk/packages/plugin_proto pion/tools/codecgen/packages/codecgen_rt pion/tools/codecgen/pion.toml pion/station pion/rules/packages pion/sched/packages/sched_core pion/base/packages/base_codec station/side/pion-station-sessions-host-e2e.test.ts pion/runner pion/launcher pion/cli/scripts/pe-imports.py station/native/mesh station/test/support/mesh/endpoint.ts station/test/setup-env.mjs station/test/left-running.ts station/test/pion-pinned.ts station/test/sessions-host-ops.json client/shell client/Cargo.toml client/Cargo.lock libs/mesh-transport client/i18n vendor scripts/native.ts scripts/g3-timeout.mjs" sh -c 'cd station && tap=$(mktemp) && STILLFAIL_PION_SESSIONS_HOST=1 STILLFAIL_STATION_HOST=1 node ../scripts/g3-timeout.mjs 120000 -- node ../scripts/native.ts run mesh runner pion-reader station-pion -- node --disable-warning=ExperimentalWarning --import ./test/setup-env.mjs --test --test-reporter=tap --test-timeout=15000 side/pion-station-sessions-host-e2e.test.ts > "$tap" 2>&1; rc=$?; cat "$tap"; grep -qx "# skipped 0" "$tap" || { echo "G3: a case was skipped, none may be"; rc=1; }; rm -f "$tap"; exit $rc'
  fi
  # stillfail-cli (pion/cli): each job's stillfail-job, built for this machine and driven against a stand-in station, and
  # `stillfail` through bin/stillfail, held call by call to the sh it was.
  if part station && [ -n "$g3_host" ] && touches '^pion/cli/|^pion/runner/(packages/|pion\.(toml|lock)$|scripts/build\.sh$)|^bin/stillfail$|^pion/station/(TOOLCHAIN|scripts/ensure-pionc\.sh)$'; then
    step "pion/cli: stillfail-cli's checks, build, stillfail-job and stillfail tests" bash pion/cli/scripts/test.sh
  fi
  if [ "${STILLFAIL_CHECK_PART:-}" = rust ] && touches '\.rs$|Cargo\.toml$|^scripts/pq-tls-guard\.ts$|^test/pq-tls-guard\.test\.ts$' && has node; then
    step "pq-tls: no classical-only TLS/QUIC constructors or features in native Rust" index node scripts/pq-tls-guard.ts
  fi
  # The native parts' own tests, where their Rust changed (the mesh addon's: the vendored crates it patches in, too;
  # STILLFAIL_SKIP_RUST_TESTS leaves these and the core's Rust below out).
  for crate in mesh rescue screen screen-linux; do
    also='^$'; [ $crate = mesh ] && also='^vendor/|^client/shell/src/(mesh|screen_dgram)\.rs$|^libs/mesh-transport/'
    if rust_part station && rust_tests && rust_crate "$crate" && { touches "^station/native/$crate/" || touches "$also"; }; then
      inputs="station/native/$crate"; [ $crate = mesh ] && inputs="$inputs vendor client/shell/src/mesh.rs client/shell/src/screen_dgram.rs libs/mesh-transport"
      if has cargo; then remembered "Rust: station/native/$crate" "$inputs" heavy cargo_test "station/native/$crate" --locked -q; else later "Rust: station/native/$crate"; fi
    fi
  done
  # still.fail Helper (Swift, station/native/helper and the PermissionFlow/serve-sim it uses): built where it changed, on a Mac
  # (Linux runners ship a swift too, but the Helper only builds for macOS).
  if part station && [ "$_check_uname_s" = Darwin ] && touches '^station/native/helper/|^vendor/(PermissionFlow|serve-sim)/' && has swift; then step "Swift: station/native/helper" node scripts/native.ts path helper; fi
  if rust_part core && rust_tests && rust_crate mesh-transport && touches '^libs/mesh-transport/'; then
    if has cargo; then remembered "Rust: mesh transport" "libs/mesh-transport vendor/noq-udp" heavy cargo_test libs/mesh-transport --lib -q; else later "Rust: mesh transport"; fi
  fi
  # The core's native shells (client/shell for Android, client/iroh-wasm for the web).
  if rust_part core && rust_tests && rust_crate client && touches '^client/(shell|iroh-wasm)/|^libs/mesh-transport/|^client/Cargo\.(toml|lock)$|^vendor/'; then
    if has cargo; then remembered "Rust: client" "client libs/mesh-transport vendor" heavy cargo_test client --workspace --features stillfail-shell/station -q; else later "Rust: client"; fi
  fi
fi

report
if [ -n "$failed" ]; then
  echo "failed:$failed"
  [ $full = 0 ] && echo "(fix it; or, knowing why, skip once with git's --no-verify)"
  exit 1
fi
if [ "$mode" = plan-base ]; then echo empty; fi
if [ "$mode" = plan-linux ]; then echo inline; fi

if [ "$mode" = base-deps ]; then
  if [ "$host" = true ]; then
    if [ "$packages" = false ]; then echo host-only; fi
  elif [ "$cloud" = true ]; then
    echo cloud
  elif [ "$packages" = true ]; then
    echo packages
  fi
fi
