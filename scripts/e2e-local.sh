#!/bin/bash
# still.fail's core end to end against a still.fail of its own on this machine: still.fail's local cloud
# (cloud/test/dev.ts: its Workers in Miniflare, Google mocked, the test identities and the "Dev" workspace), an
# iroh-relay of its own, a test station enrolled there from a checkout of still.fail, with still.fail's fake claude
# (station/test/fake) as its agent, and a second client of alice's (e2e/peer.ts, still.fail's Pion core) that makes
# the chat and says things in it. Nothing reaches app.still.fail, the machine's own station or ~/.stillfail: every part
# has its own ports and directories under $E2E_WORK, the station its own HOME.
#
#   scripts/e2e-local.sh install    what `up` installs first, alone: still.fail's packages, the station's files, the natives
#                                   (fetched or built): ios-smoke.sh's, while the app builds
#  scripts/e2e-local.sh up the cloud, relay, station, the chat
#   scripts/e2e-local.sh down       stops what `up` started
#   scripts/e2e-local.sh locks      the locks end to end against what `up` started (e2e/locks.ts: alice's and
#                                   bob's devices, apps and a web page, each still.fail's core in Node; it freezes
#                                   and starts anew the station and the cloud, and enrolls a second station),
#                                   pass/fail per step
#   scripts/e2e-local.sh locks-all  up, locks, down (the side run's, scripts/side.sh locks); locks failed, what the run
#                                   wrote is kept before down (`kept locks`)
#   scripts/e2e-local.sh locks-moved-all  up, e2e/locks-moved.ts (a workspace's chain handed over to its people's own
#                                   logs, and its acts after), down (scripts/side.sh locks-moved); kept as locks-all's.
#                                   handed over by itself as A answers an ask for something else, nothing calling
#                                   lock.handOver (E2E_HANDOVER=call: the call, as before HAND_OVER_FROM)
#   scripts/e2e-local.sh rigs       a rig end to end against what `up` started (e2e/rigs.ts: a machine enrolled as
#                                   alice's rig beside the test station, asked for, granted, used, taken back)
#   scripts/e2e-local.sh rigs-all   up, rigs, down (the side run's, scripts/side.sh rigs); rigs failed, kept the same
#   scripts/e2e-local.sh run FILE   an end to end run of one device against what `up` started, its data under
#                                   $E2E_WORK/one (e2e/pair.ts: a station added by a code of six characters, the
#                                   machine's end the Pion station's own `enroll`: E2E_PAIR_STATION_BIN, else
#                                   scripts/native.ts's station-pion); run-all FILE: up, run, down
#   scripts/e2e-local.sh move       a station's things moved to another and back, with faults, against what `up`
#                                   started (e2e/move.ts: alice's device, the test station A, B and a third enrolled
#                                   beside it, each on the test channel so that moving is on there: E2E_STATION_EXTRA, E2E_MORE_EXTRA)
#   scripts/e2e-local.sh move-all   up, move, down (the side run's, scripts/side.sh move); move failed, kept as locks-all's
#   scripts/e2e-local.sh crash NAME   that station's machine as it loses power: every process of its own SIGKILLed at
#                                   once (its launcher, station, runners, agents and jobs: what runs on its data directory
#                                   or in it); NAME station (the test station) or as second-station names them
#   scripts/e2e-local.sh again NAME   and started again on its data, nothing enrolled
#   scripts/e2e-local.sh halt NAME    that station stopped as `down` stops it (its data kept, for `again`)
#   scripts/e2e-local.sh kept locks|rigs   what this run wrote, copied to $E2E_WORK/kept (emptied first, and by up):
#                                   the cloud's and relay's logs, each station's (station, second, third, rig: its
#                                   launcher's, its enrollment's, its data/logs, its kept locks of data/mesh), each
#                                   device's record (devices/NAME.log), what the agents were handed and what the
#                                   station answered their tools (agents/); a file over 5 MB its last 5 MB
#   scripts/e2e-local.sh snapshot NAME [CORE]   a starting point: the cloud's, the station's, the peer's and the app's
#                                   core data (CORE) as they are now ($E2E_WORK/snapshots/NAME)
#   scripts/e2e-local.sh restore NAME          back to it (the station and the cloud stopped, put back, started)
#   scripts/e2e-local.sh peer ARGS  e2e/peer.ts as alice's other device (send TEXT, create, chats, …)
#   scripts/e2e-local.sh peer-bg ARGS   the same left running beside the run (its output in run/peer-bg.out)
#   scripts/e2e-local.sh peer-said WORD   until that output has a line beginning WORD: SAY its first field (a code)
#   scripts/e2e-local.sh peer-wait  until that peer has ended (its output; fails as it failed)
#   scripts/e2e-local.sh android-pin PIN   the emulator's screen lock set to PIN (a phone with a lock, as the vault needs)
#   scripts/e2e-local.sh android-unlock PIN   the system's prompt for the screen lock answered with PIN, once its field is up
#   scripts/e2e-local.sh intruder-refused CMD…  e2e/peer.ts as a device the cloud signed in as alice and the lock never
#                                   took in, asked CMD: INTRUDER REFUSED once the station refused it
#   scripts/e2e-local.sh lock-state [NAME]   the security mode as the test station keeps it (NAME: the station beside it
#                                   of that name, second-station's): LOCK, DEVICE lines, STATIONS, PERSONS, PERSON lines
#   scripts/e2e-local.sh sql SQL    the test station's database, read only
#   scripts/e2e-local.sh android-ime off|on   the emulator's own keyboard off (the run composes) or back
#   scripts/e2e-local.sh android-installer    until the system's installer is the emulator's top activity, then back
#   scripts/e2e-local.sh reads      how far alice has read the test chat, as the station has it
#   scripts/e2e-local.sh pins       whether alice keeps the test chat pinned (PINS 1 or 0)
#   scripts/e2e-local.sh wait-chat WORDS   until the test station has a chat whose first words begin with WORDS
#   scripts/e2e-local.sh wait-profile-submit LOG   until the current profile form enables its submit button
#   scripts/e2e-local.sh freeze|thaw  the test station stopped where it is (SIGSTOP: as if its network went) or started anew
#   scripts/e2e-local.sh cloud-freeze|cloud-thaw  the cloud stopped where it is (it answers nothing: down, or holding
#                                   everything back) or let go on
#   scripts/e2e-local.sh drive-seed TAG   the drive flows' folder in the test station's home (e2e-TAG)
#   scripts/e2e-local.sh drive-media TAG  the player's flows' folder in it (e2e-TAG/影音: two episodes, a subtitle, a song)
#   scripts/e2e-local.sh drive-big TAG    the downloads' folder in it (e2e-TAG/大文件: 48 MB and a small file)
#   scripts/e2e-local.sh drive-gb TAG     a novel in GB18030 in it (e2e-TAG/旧小说-gb.txt)
#   scripts/e2e-local.sh drive-photo TAG [renamed]  the run's photo, as 18's upload or 19's rename left it
#   scripts/e2e-local.sh android-stage FILE…  files to attach put where the app's provider serves them (a share's intent)
#   scripts/e2e-local.sh android-gallery FILE…  files put in the emulator's gallery, the app let read it
#   scripts/e2e-local.sh second-station FILE [third|fourth] [bare]   a second station enrolled with the command the app
#                                   made (its log, FILE); `third`, `fourth`: another beside it; `bare`: with its token
#                                   alone, the lock's hash dropped (as the app's 添加这台 Mac enrolled one before #5545:
#                                   in the workspace, not in its lock)
#   scripts/e2e-local.sh second-down [third]   that station stopped, its directory gone
#   scripts/e2e-local.sh second-stop [third]   that station stopped, its directory kept (its machine switched off)
#   scripts/e2e-local.sh second-again [third]  that station started again on its directory, nothing enrolled
#   scripts/e2e-local.sh connects [WORDS]   the test station's connects as its config has them (CONNECT id enabled=
#                                       mode=), once a line has WORDS
#   scripts/e2e-local.sh profiles [WORDS]   its profiles as its config has them (PROFILE id name), once a line has WORDS
#   scripts/e2e-local.sh config-has WORDS   whether its config has WORDS, once it has (CONFIG HAS / CONFIG LACKS)
#   scripts/e2e-local.sh config-lacks WORDS   the same once it has them no more
#   scripts/e2e-local.sh status
#
# E2E_WORK (default: e2e-local beside this checkout), E2E_STATION (the station's data and HOME, /tmp/stillfail-e2e-<uid>),
# E2E_PORT (18787: the cloud takes it to +5), E2E_RELAY (18740),
# SF_SRC (the still.fail checkout to clone from; default this one).
# Its devices are e2e/'s, each still.fail's Pion core (e2e/pion-core-driver.ts; E2E below); what waits for an event is pion/app/scripts/waitfor.mjs and
# pion/app/scripts/platform/chk logwait (pion/tools/apptools, in Pion).
set -e
D="$(cd "$(dirname "$0")" && pwd)"
cd "$D/.."
ROOT=$PWD
export SF_SRC=${SF_SRC:-$ROOT}
E2E=$ROOT/e2e
CHK=$ROOT/pion/app/scripts/platform/chk
# (E2E_WORK beside this checkout, E2E_STATION the machine's one: the local core and its recorder agree on both)
E2E_WORK="${E2E_WORK:-$(cd "$ROOT/.." && pwd)/e2e-local}"
E2E_STATION="${E2E_STATION:-/tmp/stillfail-e2e-$(id -u)}"
export E2E_WORK E2E_STATION
WORK=$E2E_WORK
# (absolute: some steps run from elsewhere)
mkdir -p "$WORK" && WORK=$(cd "$WORK" && pwd)
PORT=${E2E_PORT:-18787}
RELAY_PORT=${E2E_RELAY:-18740}
ORIGIN=http://127.0.0.1:$PORT
E=$WORK/stillfail
RUN=$WORK/run
# the test station's own directory: short (its runners listen on sockets in it, whose paths may not be longer than
# 104 bytes on macOS)
STATION=$E2E_STATION
mkdir -p $WORK $RUN

say() { echo "e2e: $*"; }
# runs a server in a session of its own (its own process group, which `stop` ends whole): it outlives the task or
# shell that started it, until `down`
# (called with &: the subshell that makes is replaced, so $! is the server's pid and its group's)
detach() { exec python3 -c 'import os, sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])' "$@" </dev/null; }
die() { echo "e2e: $*" >&2; exit 1; }
listening() { lsof -nP -iTCP:$1 -sTCP:LISTEN >/dev/null 2>&1; }
alive() { [ -f $RUN/$1.pid ] && kill -0 $(cat $RUN/$1.pid) 2>/dev/null; }
# the station's directory is the machine's one (a trace's own path, the same for every run that records it): a run
# holds it from its up to its down, its claim $STATION.held (a link to its WORK, made at once); another run's up waits
# for that run's end, its down leaves it alone. A claim whose run's cloud is gone (ended without down) is no one's.
HELD=$STATION.held
held_by_other() {
  local w
  w=$(readlink "$HELD" 2>/dev/null) || return 1
  [ "$w" != "$WORK" ] && [ -f "$w/run/cloud.pid" ] && kill -0 $(cat "$w/run/cloud.pid") 2>/dev/null
}
claim() {
  until ln -s "$WORK" "$HELD" 2>/dev/null; do
    [ "$(readlink "$HELD" 2>/dev/null)" = "$WORK" ] && return 0
    if held_by_other; then
      local w=$(readlink "$HELD")
      say "$STATION is the run's of $w: waiting for its end"
      # (its cloud's end, its down's: kqueue's, chk logwait --pid)
      local rc=0
      "$CHK" logwait --pid $(cat "$w/run/cloud.pid") --deadline 7200 > /dev/null 2>&1 || rc=$?
      [ $rc != 2 ] || die "$STATION still the run's of $w after 2 h"
    else
      rm -f "$HELD"
    fi
  done
}
# waits for an event, not a time (scripts/waitfor.mjs: the file system's events, or a command's output); its first
# argument the most it is given, in s, before it fails
waitfor() { local s=$1; shift; node "$ROOT/pion/app/scripts/waitfor.mjs" --deadline $s "$@" > /dev/null; }

# A file:// clone asks upload-pack for every blob in HEAD. A sparse CI checkout
# has only the selected blobs. Borrow its objects without registering a worktree.
checkout_source() {
  local want=$1 src_common src_sparse cone
  local -a opts=()
  if [ "$(git -C "$SF_SRC" config --bool --get core.sparseCheckout)" = true ]; then
    src_common=$(cd "$SF_SRC" && cd "$(git rev-parse --git-common-dir)" && pwd)
    src_sparse=$(git -C "$SF_SRC" rev-parse --path-format=absolute --git-path info/sparse-checkout)
    cone=$(git -C "$SF_SRC" config --bool --get core.sparseCheckoutCone || echo false)
    [ -d "$E/.git" ] || git init -q "$E"
    printf '%s\n' "$src_common/objects" > "$E/.git/objects/info/alternates"
    # Keep the same history boundary when Actions checks out only one commit.
    if [ -f "$src_common/shallow" ]; then cp "$src_common/shallow" "$E/.git/shallow"; else rm -f "$E/.git/shallow"; fi
    # Git checks the index for missing blobs unless it knows this is a partial clone.
    # Limit that setting to the checkout. No remote supplies the omitted blobs.
    opts=(-c remote.borrowed.promisor=true)
    git -C "$E" config core.sparseCheckout true
    git -C "$E" config core.sparseCheckoutCone "$cone"
    if [ -f "$src_sparse" ]; then cp "$src_sparse" "$E/.git/info/sparse-checkout"; else rm -f "$E/.git/info/sparse-checkout"; fi
    if [ "$(git -C "$E" rev-parse --verify HEAD 2>/dev/null || true)" = "$want" ]; then
      # The selection can change without a new commit.
      GIT_NO_LAZY_FETCH=1 git -C "$E" "${opts[@]}" read-tree -mu HEAD
      return
    fi
  else
    # A full checkout must not keep a previous sparse source's rules or borrowed objects.
    if [ -d "$E/.git" ] && { [ "$(git -C "$E" config --bool --get core.sparseCheckout)" = true ] || [ -f "$E/.git/objects/info/alternates" ]; }; then
      rm -rf "$E" "$WORK/stillfail.ready"
    fi
    # Fetch only HEAD. Other branches and older revisions can lack blobs too.
    if [ ! -d "$E/.git" ]; then
      git clone -q --depth 1 "file://$(cd "$SF_SRC" && pwd)" "$E"
    fi
    if [ "$(git -C "$E" rev-parse HEAD)" = "$want" ]; then return; fi
    git -C "$E" fetch -q --depth 1 "$SF_SRC" HEAD || die "the source revision could not be fetched from $SF_SRC"
  fi
  GIT_NO_LAZY_FETCH=1 git -C "$E" "${opts[@]}" -c advice.detachedHead=false checkout -q --detach "$want" || die "no source revision $want in $E"
  rm -f "$WORK/stillfail.ready"
}

# still.fail, cloned (read only from $SF_SRC: never built or installed in), its packages installed, the files a release
# has beside its station (the agents' scripts and skills, station/assets) laid out as there
sources() {
  local want
  want=$(git -C "$SF_SRC" rev-parse --verify HEAD) || die "no source revision in $SF_SRC"
  checkout_source "$want"
  if [ "$(cat $WORK/stillfail.ready 2>/dev/null)" != "$want" ]; then
    say "installing still.fail $(git -C $E log --oneline -1 | cut -c1-60)"
    (cd $E && pnpm install --frozen-lockfile --ignore-scripts >$WORK/install.log 2>&1) || die "install failed ($WORK/install.log)"
    for p in cloud station; do
      (cd $E/$p && pnpm install --frozen-lockfile >>$WORK/install.log 2>&1) || die "install of $p failed"
    done
    (cd $E/station && pnpm run build >>$WORK/install.log 2>&1) || die "station build failed"
    echo $want > $WORK/stillfail.ready
  fi
}

native() { (cd $E && node scripts/native.ts file $1); }

# the cloud (cloud/test/dev.ts) over what it holds in $RUN/cloud-state; RESUME=1 (a starting point put back): the same
# cloud again, nothing made anew
start_cloud() {
  # The READY line travels directly through a FIFO. On macOS, watching a newly created marker missed its creation
  # even though it had been written, and watching a log's writes has also missed events.
  rm -f "$RUN/cloud.ready"
  mkfifo "$RUN/cloud.ready"
  exec 9<> "$RUN/cloud.ready"
  # (its sign-in limit 20 times the product's: every device of a run signs in from 127.0.0.1, nine with the moved
  # rounds, and runs in a row share the minute and the day; the product's own and the deployed cloud's untouched)
  # (ALLOW_MOVED_FOR_TESTS=1: this cloud takes a chain's `moved`, which a deployed one refuses `handover_disabled`, so
  # the moved rounds still cover workspaces that moved before, cloud/src/directory/locks.ts)
  (cd $E/cloud && PORT=$PORT ADMIN_PORT=$((PORT + 2)) RELAY=http://127.0.0.1:$RELAY_PORT PERSIST=$RUN/cloud-state \
    LOGIN_LIMIT_TIMES=${E2E_LOGIN_LIMIT_TIMES:-20} LOCK_TEST_PLAN="$RUN/lock-test.json" ALLOW_MOVED_FOR_TESTS=1 \
    AUTH_KEY=$(cat $RUN/auth-key) RESUME=${1:+1} LOG_REQUESTS=1 detach node "$ROOT/pion/app/scripts/waitfor.mjs" --tee $RUN/cloud.log \
    --line 'READY still.fail cloud' --mark $RUN/cloud.ready -- pnpm exec tsx test/dev.ts 9>&- & echo $! > $RUN/cloud.pid)
  if ! IFS= read -r -t 120 ready <&9; then
    exec 9>&-
    stop cloud
    stop relay
    rm -f "$RUN/cloud.ready"
    tail -20 "$RUN/cloud.log"
    die "the cloud did not start"
  fi
  exec 9>&-
  rm -f "$RUN/cloud.ready"
}

# the test station (enrolled), its launcher over its own data
# Where a station's Slack is: the move drill's stand-in for it (e2e/slack-stand-in.ts), a port a station, as
# `<its dir>/slack-api` names it (the station's own seam, $STILLFAIL_SLACK_API); none, Slack.
slack_api() { [ ! -f "$1/slack-api" ] || export STILLFAIL_SLACK_API="$(cat "$1/slack-api")"; }
start_station() {
  local launcher=$(native launcher)
  # The launcher's takeover means the station has initialized and is serving. Deliver that event directly: the
  # database can be created empty and filesystem notifications of subsequent writes can be missed on macOS.
  rm -f "$RUN/station.ready"
  mkfifo "$RUN/station.ready"
  exec 9<> "$RUN/station.ready"
  (. $RUN/station-env.sh && slack_api $STATION && detach node "$ROOT/pion/app/scripts/waitfor.mjs" --tee "$RUN/station.log" \
    --line '(Node|Pion) [0-9]+ has taken over' --mark "$RUN/station.ready" -- \
    "$launcher" run --app "$STATION/app" --data "$STATION/data" 9>&- & echo $! > "$RUN/station.pid")
  if ! IFS= read -r -t 60 ready <&9; then
    exec 9>&-
    rm -f "$RUN/station.ready"
    tail -20 "$RUN/station.log"
    die "the station did not start"
  fi
  exec 9>&-
  rm -f "$RUN/station.ready"
}

# the station and the cloud stopped, their files at rest (the relay holds nothing: it stays)
stop_held() {
  stop station
  pkill -f "$STATION/data" 2>/dev/null || true
  stop cloud
  pkill -f "$E/cloud/node_modules" 2>/dev/null || true
  # (its port let go with it: stop waited for its end)
}

# A starting point (e2e/run.sh's E2E_START: every flow begins at the same one, its trace on its own): what the cloud
# holds, the station's data and HOME, alice's other device's, and the app's core data (CORE: a run's, after its first
# start), kept in $WORK/snapshots/NAME; the station and the cloud stopped for it and started again.
snapshot() {
  local name=${1:?a name}; local core=${2:-$WORK/core-mac} at=$WORK/snapshots/${1}
  stop_held
  rm -rf $at && mkdir -p $at
  cp -a $RUN/cloud-state $at/cloud-state
  cp $RUN/auth-key $at/auth-key
  cp -a $STATION $at/station
  cp -a $WORK/peer $at/peer 2>/dev/null || true
  cp -a $WORK/peer-home $at/peer-home 2>/dev/null || true
  [ -d "$core" ] && cp -a "$core" $at/core
  start_cloud resume
  start_station
  say "snapshot $name: $at"
}

# Back to starting point NAME, as it was taken: the station and the cloud stopped, their files put back, started again
# (the cloud as the same cloud). The app's core data is the run's to copy (e2e/run.sh: a copy for each flow).
restore() {
  local name=${1:?a name} at=$WORK/snapshots/${1}
  [ -d $at ] || die "no starting point $name ($at)"
  stop_held
  rm -rf $RUN/cloud-state $STATION $WORK/peer $WORK/peer-home
  cp -a $at/cloud-state $RUN/cloud-state
  cp $at/auth-key $RUN/auth-key
  cp -a $at/station $STATION
  [ -d $at/peer ] && cp -a $at/peer $WORK/peer
  [ -d $at/peer-home ] && cp -a $at/peer-home $WORK/peer-home
  start_cloud resume
  start_station
  say "restored $name"
}

up() {
  for p in $PORT $((PORT + 1)) $((PORT + 2)) $((PORT + 3)) $((PORT + 4)) $((PORT + 5)) $RELAY_PORT; do
    listening $p && die "port $p is taken (E2E_PORT, E2E_RELAY): run down, or pick others"
  done
  # (what a failed run before this one kept is not this one's)
  rm -rf $KEPT
  sources
  # the relay: iroh-relay in dev mode (plain HTTP) on loopback, as still.fail's side tests run it
  cat > $RUN/relay.toml <<EOF
enable_relay = true
http_bind_addr = "127.0.0.1:$RELAY_PORT"
enable_metrics = false
enable_quic_addr_discovery = false
EOF
  # (its log at info, which says when it serves: "[HTTP/WS] relay: serving on 127.0.0.1:PORT", waited for)
  : > $RUN/relay.log
  RUST_LOG=${RUST_LOG:-info} detach "$(native iroh-relay)" --dev --config-path $RUN/relay.toml >$RUN/relay.log 2>&1 &
  echo $! > $RUN/relay.pid
  waitfor 20 --what "the relay serving on :$RELAY_PORT" --log $RUN/relay.log --line "serving on 127\.0\.0\.1:$RELAY_PORT" ||
    die "the relay did not start ($RUN/relay.log)"
  # the cloud: fresh each time (its test identities and workspace made anew), what it holds kept in $RUN/cloud-state
  # and its sign-ins' key in $RUN/auth-key, so that a starting point taken of it can be put back (snapshot, restore)
  rm -rf $RUN/cloud-state && mkdir -p $RUN/cloud-state
  # (starting points taken of an earlier backend are not this one's)
  rm -rf $WORK/snapshots
  python3 -c 'import secrets; print(secrets.token_urlsafe(48))' > $RUN/auth-key
  start_cloud
  local token=$(grep -m1 '^ENROLL ' $RUN/cloud.log | awk '{print $NF}')
  [ -n "$token" ] || die "no enrollment in the cloud's log"
  # the station: its own data and HOME, the fake runtimes first on PATH (e2e/fake's claude, which posts cards and
# tool steps, over still.fail's), no discovery on the LAN
  claim
  rm -rf $STATION $WORK/peer $WORK/peer-home && mkdir -p $STATION/data/homes/cc $STATION/home $STATION/app/node/bin
  ln -s $E/station/dist $STATION/app/station
  ln -s "$(command -v node)" $STATION/app/node/bin/node
  # its one profile with a model enabled, so a new chat can be made there (newChat.create refuses a station with none)
  # (E2E_STATION_EXTRA: more of it, `,"key":value…`: the move drill's test channel, e2e/move.ts)
  echo '{"profiles":[{"id":"cc","runtime":"claude","home":"homes/cc","models":["claude-sonnet-5-5"]}],"autoUpdate":false'"${E2E_STATION_EXTRA:-}"'}' > $STATION/data/config.json
  echo '{}' > $STATION/data/homes/cc/.credentials.json
  # (the station program as a link of this run's own: the move drill points it for one start at one that dies,
  # e2e/move.ts 7c)
  ln -sfn "$(native station-pion)" $RUN/stillfail-station-pion
  # (what this shell has of the machine's own station, a job's notify address and token, is not the test station's)
  cat > $RUN/station-env.sh <<EOF
for v in \$(env | grep -Eo '^(STILLFAIL|CLAUDE|CODEX)[A-Z0-9_]*=' | tr -d =); do unset \$v; done
export HOME=$STATION/home
export PATH=$E2E/fake:$E/station/test/fake:\$PATH
export STILLFAIL_NO_DISCOVERY=1
export STILLFAIL_TEST_HOST=1
# no adb: the fake one on that PATH knows no \`track-devices\`, so the station asked and logged it every 1.5 s
export STILLFAIL_ADB=/nonexistent/adb
export STILLFAIL_DATA=$STATION/data
export STILLFAIL_RUNNER=$(native runner)
# the one station the launcher starts, the one a release ships
export STILLFAIL_STATION_PION=$RUN/stillfail-station-pion
# the station's reader, as a release has it beside the station: its readers and the front that keeps its iroh
# endpoint across handovers (pion/launcher/launcher/src/renew.pion front_generation)
export STILLFAIL_PION_READER=$(native pion-reader)
# a station this run kills (thaw) did not crash: from the third such end within 900 s the launcher takes it for a broken
# release and tries it again only after a minute, then two (pion/launcher/launcher/src/breaker.pion, self_heal.pion)
export STILLFAIL_LAUNCHER_TIMES=heal_retry=1000,heal_retry_max=1000
export FAKE_DUMP=$STATION/fake-claude.jsonl
EOF
  (. $RUN/station-env.sh && "$STILLFAIL_STATION_PION" enroll $ORIGIN $token --data $STATION/data >$RUN/enroll.log 2>&1) \
    || { cat $RUN/enroll.log; die "enrolling the station failed"; }
  start_station
  # alice's other device: the chat the app opens, made on the station, with its first words
  peer setup >$RUN/peer-setup.log 2>&1 || { cat $RUN/peer-setup.log; die "the peer could not make the chat"; }
  account=$(curl -sf "$ORIGIN/__dev/account?user=alice") || die "no mock account"
  cat > $RUN/e2e-env.sh <<EOF
export STILLFAIL_APP_CLOUD=$ORIGIN
export STILLFAIL_CORE_ACCOUNT_B64=$(printf '%s' "$account" | base64 | tr -d '\n')
export E2E_PORT=$PORT E2E_RELAY=$RELAY_PORT E2E_STATION=$STATION
EOF
  say "up: cloud $ORIGIN, relay :$RELAY_PORT, station $(cat $RUN/station.pid), $(tail -1 $RUN/peer-setup.log)"
}

stop() {
  if alive $1; then
    local pid=$(cat $RUN/$1.pid)
    # its process group: it and what it started (pnpm → tsx → node → workerd; the launcher → the station → its runners)
    kill -TERM -- -$pid 2>/dev/null || true
    # (its end as the system tells it, pion/app's chk logwait --pid: kqueue's; 5 s at most, then killed: its
    # deadline passed is no failure, under set -e it ended `down` there and left the relay running, a run's each)
    "$CHK" logwait --pid $pid --deadline 5 > /dev/null 2>&1 || true
    kill -9 -- -$pid 2>/dev/null || true
  fi
  rm -f $RUN/$1.pid
}

down() {
  # (the station's directory another run's: only what this run started, by its own pids)
  if held_by_other; then
    stop second; stop third; stop fourth; stop rig; stop station; stop cloud; stop relay
    say "down ($STATION left to the run of $(readlink "$HELD"))"
    return 0
  fi
  for n in second third fourth rig; do second_down $n >/dev/null 2>&1 || true; done
  stop station
  # whatever of the test station is left (its node, runner): only processes on its own data directory
  pkill -f "$STATION/data" 2>/dev/null || true
  # a web service its agent started (flow 47's, on E2E_PORT + 7: e2e/run.sh's SVC; or on the port its test's words name,
  # 19107, as the env it was recorded on had it) outlives the station: ended when it runs in the station's own
  # directories (never another's)
  local p cwd station_real
  station_real=$(cd "$STATION" 2>/dev/null && pwd -P) || station_real=$STATION
  for p in $( (lsof -tnP -iTCP:$((PORT + 7)) -sTCP:LISTEN; pgrep -f -- "-m http\.server ") 2>/dev/null | sort -u); do
    cwd=$(lsof -a -p "$p" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')
    case "$cwd" in
      "$STATION/"*|"$station_real/"*|"/private$STATION/"*|"/private$station_real/"*) kill "$p" 2>/dev/null ;;
    esac
  done
  rm -f "$HELD"
  stop cloud
  pkill -f "$E/cloud/node_modules" 2>/dev/null || true
  stop relay
  pkill -f "$RUN/relay.toml" 2>/dev/null || true
  for p in $PORT $((PORT + 1)) $RELAY_PORT; do
    if listening $p; then
      say "port $p still taken: $(lsof -nP -iTCP:$p -sTCP:LISTEN | tail -1)"
    fi
  done
  say down
}

peer() {
  pion_core_env
  (. $RUN/station-env.sh 2>/dev/null; export HOME=$WORK/peer-home; mkdir -p $HOME
   E2E_SF_SRC=$E E2E_ORIGIN=$ORIGIN E2E_PEER_DATA=$WORK/peer E2E_FILES=$WORK/files E2E_PION_CORE_BIN=${E2E_PION_CORE_BIN:-} \
     E2E_PION_SHELL_LIB_DIR=${E2E_PION_SHELL_LIB_DIR:-} node $E2E/peer.ts "$@")
}

# The devices' core: the native Pion core's E2E stdio driver, built once a run (incremental via pionc's CAS) unless
# E2E_PION_CORE_BIN gives it.
pion_core_env() {
  if [ -n "${E2E_PION_CORE_BIN:-}" ] && [ -x "$E2E_PION_CORE_BIN" ]; then
    return 0
  fi
  local bin="$WORK/core_runtime_e2e_stdio"
  local out
  say "building Pion core E2E stdio driver ($bin)"
  out=$(sh "$ROOT/pion/client-core/scripts/build-e2e-stdio.sh" "$bin" 2>&1) || {
    echo "$out" >&2
    die "failed to build Pion core E2E stdio driver"
  }
  local libdir
  libdir=$(printf '%s\n' "$out" | sed -n 's/^SHELL_LIB_DIR=//p' | tail -1)
  export E2E_PION_CORE_BIN="$bin"
  export E2E_PION_SHELL_LIB_DIR="$libdir"
}

# e2e/locks.ts beside this run, from this directory (it says scripts/e2e-local.sh's words itself: freeze, thaw,
# cloud-freeze, second-station, second-stop, second-again), its devices' data under $WORK/locks
locks() {
  pion_core_env
  (export E2E_HOME=$HOME; . $RUN/station-env.sh 2>/dev/null; export HOME=$WORK/locks-home; mkdir -p $HOME
   E2E_SF_SRC=$E E2E_ORIGIN=$ORIGIN E2E_PEER_DATA=$WORK/locks E2E_WORK=$WORK E2E_STATION=$STATION E2E_PORT=$PORT \
     E2E_RELAY=$RELAY_PORT E2E_PION_CORE_BIN=${E2E_PION_CORE_BIN:-} \
     E2E_PION_SHELL_LIB_DIR=${E2E_PION_SHELL_LIB_DIR:-} node $E2E/locks.ts </dev/null)
}
# e2e/locks-moved.ts the same way (a workspace's chain handed over to its people's own logs, and what is done in it
# after), a run of its own on a fresh cloud and stations, its devices' data under $WORK/locks-moved
locks_moved() {
  pion_core_env
  (export E2E_HOME=$HOME; . $RUN/station-env.sh 2>/dev/null; export HOME=$WORK/locks-moved-home; mkdir -p $HOME
   E2E_SF_SRC=$E E2E_ORIGIN=$ORIGIN E2E_PEER_DATA=$WORK/locks-moved E2E_WORK=$WORK E2E_STATION=$STATION E2E_PORT=$PORT \
     E2E_RELAY=$RELAY_PORT E2E_PION_CORE_BIN=${E2E_PION_CORE_BIN:-} \
     E2E_PION_SHELL_LIB_DIR=${E2E_PION_SHELL_LIB_DIR:-} node $E2E/locks-moved.ts </dev/null)
}
# FILE (e2e/pair.ts) the same way, its device's and machines' data under $WORK/one
run_one() {
  pion_core_env
  (bin=${E2E_PAIR_STATION_BIN:-$(native station-pion)}
   export E2E_HOME=$HOME; . $RUN/station-env.sh 2>/dev/null; unset STILLFAIL_DATA; export HOME=$WORK/one-home; mkdir -p $HOME
   E2E_PAIR_STATION_BIN=$bin E2E_SF_SRC=$E E2E_ORIGIN=$ORIGIN E2E_PEER_DATA=$WORK/one E2E_WORK=$WORK E2E_STATION=$STATION \
     E2E_PORT=$PORT E2E_RELAY=$RELAY_PORT E2E_PION_CORE_BIN=${E2E_PION_CORE_BIN:-} \
     E2E_PION_SHELL_LIB_DIR=${E2E_PION_SHELL_LIB_DIR:-} node "$ROOT/${1:?a run}" </dev/null)
}
# e2e/rigs.ts the same way (a rig enrolled beside the test station, asked for, granted, used, taken back), its devices'
# data under $WORK/rigs
rigs() {
  pion_core_env
  (export E2E_HOME=$HOME; . $RUN/station-env.sh 2>/dev/null; export HOME=$WORK/rigs-home; mkdir -p $HOME
   E2E_SF_SRC=$E E2E_ORIGIN=$ORIGIN E2E_PEER_DATA=$WORK/rigs E2E_WORK=$WORK E2E_STATION=$STATION E2E_PORT=$PORT \
     E2E_RELAY=$RELAY_PORT E2E_PION_CORE_BIN=${E2E_PION_CORE_BIN:-} \
     E2E_PION_SHELL_LIB_DIR=${E2E_PION_SHELL_LIB_DIR:-} node $E2E/rigs.ts </dev/null)
}

# e2e/move.ts the same way (a station's things moved to another and back, with faults), its devices' data under
# $WORK/move
# (E2E_DRILL_NODE: options for the drill's own node, `--cpu-prof --cpu-prof-dir=…` to see where its time goes.)
# The run has a limit (E2E_MOVE_LIMIT seconds, 4 h unless set): the drill keeps its own a minute less, and each of its
# parts one of its own (e2e/move.ts `limit`), each failing by name with what it waited for; this one bounds it where a
# step holds the drill's thread itself (a synchronous child that never ends: drill 8 sat 2 h 38 min so).
move() {
  pion_core_env
  local most=${E2E_MOVE_LIMIT:-14400} chk
  # (chk's program found before HOME is the drill's: built and kept under the real HOME's cache, apptool.sh)
  chk=$("$CHK" path) || return 1
  (export E2E_HOME=$HOME; . $RUN/station-env.sh 2>/dev/null; export HOME=$WORK/move-home; mkdir -p $HOME
   E2E_SF_SRC=$E E2E_ORIGIN=$ORIGIN E2E_PEER_DATA=$WORK/move E2E_WORK=$WORK E2E_STATION=$STATION E2E_PORT=$PORT \
     E2E_RELAY=$RELAY_PORT E2E_MOVE_LIMIT=$most E2E_PION_CORE_BIN=${E2E_PION_CORE_BIN:-} \
     E2E_PION_SHELL_LIB_DIR=${E2E_PION_SHELL_LIB_DIR:-} node ${E2E_DRILL_NODE:-} $E2E/move.ts </dev/null &
   local pid=$! rc
   # (the drill's end as the system tells it, pion/app's chk logwait --pid; past the run's limit, 2: killed, given
   # 10 s to end on TERM)
   (rc=0; "$chk" logwait --pid $pid --deadline $most > /dev/null 2>&1 || rc=$?
    [ $rc = 2 ] || exit 0
    echo "FAIL the run: over its limit of $most s (scripts/e2e-local.sh move); the drill's process killed, its last line above"
    kill -TERM $pid
    "$chk" logwait --pid $pid --deadline 10 > /dev/null 2>&1 || kill -KILL $pid 2>/dev/null) &
   local dog=$!
   wait $pid; rc=$?
   pkill -P $dog 2>/dev/null; kill $dog 2>/dev/null
   exit $rc)
}
# A station's machine losing power (`crash NAME`): its process group SIGKILLed (the launcher and what it started), and
# whatever else runs on its data directory or in it (its runners and agents, its jobs, which run in groups of their
# own), by their command line or their working directory; only this run's own station's, never another's.
station_dir() { [ "$1" = station ] && echo $STATION || more_dir $1; }
crash() {
  local n=${1:?a station}; local d=$(station_dir $n)
  [ -n "$d" ] && [ -d "$d/data" ] || die "no station $n"
  local real=$(cd "$d" && pwd -P) p cwd
  if alive $n; then kill -KILL -- -$(cat $RUN/$n.pid) 2>/dev/null || true; fi
  pkill -KILL -f "$d/data" 2>/dev/null || true
  # (one listing of every process's working directory: p<pid> then n<path>)
  lsof -nP -a -d cwd -u $(id -u) -Fpn 2>/dev/null | while IFS= read -r l; do
    case "$l" in
      p*) p=${l#p} ;;
      n*) cwd=${l#n}; case "$cwd" in "$d/"*|"$real/"*|"/private$d/"*) kill -KILL $p 2>/dev/null || true ;; esac ;;
    esac
  done
  rm -f $RUN/$n.pid
  say "$n crashed (every process of its own killed)"
}
again() {
  local n=${1:?a station}
  # (its launcher's log is written anew as it starts, waitfor's tee: what it said before is kept beside, and by `kept`)
  [ ! -f $RUN/$n.log ] || { echo "--- started again $(date -u +%FT%TZ)" >> $RUN/$n.before.log; cat $RUN/$n.log >> $RUN/$n.before.log; }
  # (the test station's waitfor is detached with this shell's stdout, which `up` leaves on the terminal: a caller that
  # reads this command's output to its end, e2e/move.ts's execFileSync, would wait as long as the station runs; drill
  # 8 sat 2 h 38 min there. What start_station says goes to a file, shown where it fails)
  if [ $n = station ]; then
    start_station >"$RUN/station-again.out" 2>&1 </dev/null || { cat "$RUN/station-again.out"; die "the station did not start again"; }
  else more_launch $n; fi
  say "$n up again ($(cat $RUN/$n.pid))"
}

# What a failed locks or rigs leaves to be read (the side run uploads it: .github/workflows/side.yml), copied before
# down ends it all: the logs of this run, the cloud's, the relay's and each station's apart (side run 42815367472's
# job's log had a device's handshake refused five times and did not say which process refused it), each device's
# record of what its links did (e2e/device.ts), the locks each station kept as they stood (public keys and signed
# entries of the test accounts), and what the fake agents were handed and were answered (e2e/fake/claude.mjs: side run
# 51950119754's rigs lost an agent's post, and nothing kept said what the station had answered it; never $FAKE_DUMP
# itself, which holds their environment). Nothing else of the data directories: no database, keys, config or sealed values,
# but a move's (the drill's own stations, never uploaded): each station's database (a `.backup` copy, as it stood),
# its hand-overs in and out (replica/handover) and a listing of its transcripts, to read what moved where.
# Only files written since this run's up (its auth-key), so another run's left in $WORK never pass for this one's. A
# copy that fails is let be: what the run ended with is what it says.
KEPT=$WORK/kept
keep() {
  [ -f "$1" ] && [ ! "$1" -ot $RUN/auth-key ] || return 0
  mkdir -p "$(dirname "$KEPT/$2")" || return 0
  if [ "$(wc -c < "$1" | tr -d ' ')" -gt 5242880 ]; then tail -c 5242880 "$1" > "$KEPT/$2"; else cp "$1" "$KEPT/$2"; fi
}
moved_kept() {
  local data=$1 n=$2
  mkdir -p $KEPT/$n || return 0
  if [ -f $data/stillfail.db ]; then
    if command -v sqlite3 >/dev/null; then sqlite3 $data/stillfail.db ".backup '$KEPT/$n/stillfail.db'" 2>/dev/null || true
    else for f in stillfail.db stillfail.db-wal stillfail.db-shm; do [ -f $data/$f ] && cp $data/$f $KEPT/$n/$f; done; fi
  fi
  for f in in out; do [ -d $data/replica/handover/$f ] && mkdir -p $KEPT/$n/handover && cp -R $data/replica/handover/$f $KEPT/$n/handover/$f; done
  [ -d $data/transcripts ] && (cd $data && find transcripts -exec ls -ld {} + > $KEPT/$n/transcripts.txt 2>&1)
  return 0
}
kept() {
  local part=${1:?locks or rigs} n d f
  rm -rf $KEPT && mkdir -p $KEPT || return 0
  keep $RUN/cloud.log cloud.log
  keep $RUN/relay.log relay.log
  for n in station second third fourth rig; do
    if [ $n = station ]; then d=$STATION; f=enroll; else d=$(more_dir $n); f=$n-enroll; fi
    keep $RUN/$n.before.log $n/launcher-before.log
    keep $RUN/$n.log $n/launcher.log
    keep $RUN/$f.log $n/enroll.log
    for f in "$d"/data/logs/*.log; do keep "$f" $n/logs/"$(basename "$f")"; done
    keep "$d"/data/mesh/lock.json $n/mesh/lock.json
    keep "$d"/data/mesh/person-chains.json $n/mesh/person-chains.json
    [ "$part" = move ] && [ -d "$d"/data ] && moved_kept "$d"/data $n
  done
  for f in $WORK/$part/*/record.log; do keep "$f" devices/"$(basename "$(dirname "$f")")".log; done
  for f in turns tools; do keep $STATION/fake-claude.jsonl.$f agents/$f.jsonl; done
  say "kept $KEPT ($(find $KEPT -type f | wc -l | tr -d ' ') files)"
}

# a device the cloud signed in as alice on its own (what a cloud that is not to be trusted can do: mint her a credential)
# and the lock never took in: e2e/peer.ts with a data directory of its own, the test chat's address given it.
# `intruder-refused CMD…`: that peer asked CMD, which the station must refuse: INTRUDER REFUSED, else it fails
intruder() {
  mkdir -p $WORK/intruder && cp $WORK/peer/chat.json $WORK/intruder/chat.json
  (. $RUN/station-env.sh 2>/dev/null; export HOME=$WORK/intruder-home; mkdir -p $HOME
   E2E_SF_SRC=$E E2E_ORIGIN=$ORIGIN E2E_PEER_DATA=$WORK/intruder E2E_FILES=$WORK/files node $E2E/peer.ts "$@")
}
intruder_refused() {
  local out rc
  # (its failure kept, not set -e's end of the script)
  out=$(intruder "$@" 2>&1) && rc=0 || rc=$?
  echo "$out"
  # (refused by the lock, as the station says it: not merely failed)
  if [ $rc = 0 ] || ! echo "$out" | grep -q '"code":"lock_unconfirmed"'; then echo "INTRUDER NOT REFUSED BY THE LOCK"; return 1; fi
  echo "INTRUDER REFUSED"
}

# e2e/peer.ts left running beside the run (a device online to be met face to face: `peer-bg lock-await 120`), its
# output in $RUN/peer-bg.out; `peer-said WORD` waits for a line of it beginning WORD and says its first field
# (`SAY <code>`: e2e/runner-do.sh tells the app, its drive's `typedone` types it); `peer-wait` until it has ended
peer_bg() {
  : > $RUN/peer-bg.out
  (peer "$@" >> $RUN/peer-bg.out 2>&1; echo "PEER EXIT $?" >> $RUN/peer-bg.out) </dev/null &
  echo $! > $RUN/peer-bg.pid
}
# (the line as the peer writes it, or its end: pion/app's chk logwait, the file's write events)
peer_said() {
  local l
  l=$("$CHK" logwait --log $RUN/peer-bg.out --line "^($1 |PEER EXIT)" --deadline 180) || { cat $RUN/peer-bg.out; return 1; }
  case "$l" in "PEER EXIT"*) cat $RUN/peer-bg.out; return 1 ;; esac
  echo "$l"; echo "SAY $(echo "$l" | cut -d' ' -f2 | cut -f1)"
}
peer_wait() {
  "$CHK" logwait --log $RUN/peer-bg.out --line "^PEER EXIT" --deadline 300 >/dev/null || return 1
  cat $RUN/peer-bg.out; grep -q "^PEER EXIT 0" $RUN/peer-bg.out
}

# the security mode as the test station keeps it (its lock.json, read by the station's own rules; NAME: that of the
# station beside it so named, as second-station names them): LOCK on|off,
# DEVICE <id> <person> <kind> own=<own> exp=<seconds, or -> a line each, STATIONS n, HEAD <its head's hash>,
# PERSONS n, PERSON <person> <the
# lock of their own bound> a line each; SAID and the devices whose latest `device` entry says the key they are or would
# be on their person's own lock with (`person_key`, which the fold drops: read of the entries themselves), the first 12
# hex digits of each
lock_state() {
  local at=$STATION
  [ -z "${1:-}" ] || at=$(more_dir $1)
  local f=$(find $at/data -name lock.json 2>/dev/null | head -1)
  [ -n "$f" ] || { echo "LOCK off"; return; }
  (cd $E/station && node --input-type=module -e "
import { readFileSync } from 'node:fs';
const { entryHash, fold, linearState, state4Moved } = await import('../shared/lock.ts');
const j = JSON.parse(readFileSync(process.argv[1], 'utf8'));
const entries = j.entries ?? j;
const chain = fold(entries, null);
let s = chain;
if (!chain.disabled && (chain.moved !== undefined || chain.persons.size > 0)) {
  const data = process.argv[1].replace(/\/mesh\/.*$/, '');
  const read = (f, or) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return or; } };
  const kept = read(data + '/mesh/person-chains.json', {});
  const logs = Object.values(kept.chains ?? kept).filter((c) => Array.isArray(c) && c.length > 0);
  const now = Math.floor(Date.now() / 1000);
  if (chain.moved !== undefined) {
    const ws = entries[0].ws;
    const bodies = (read(data + '/mesh/locks/' + ws + '.bodies.json', {}).bodies ?? []);
    const f = state4Moved(ws, entries, logs, bodies, now);
    s = { ...f.state, disabled: f.on !== 'on', seq: chain.seq, head: chain.head };
    console.log('MOVED ' + chain.moved.slice(0, 12) + ' ' + f.on.replace(' ', '-') + ' logs=' + logs.length + ' bodies=' + bodies.length);
  } else {
    s = linearState(chain, entries, logs, now).state;
    const byRoot = new Map(logs.map((c) => [entryHash(c[0]), c]));
    for (const [sub, root] of chain.persons) {
      const log = byRoot.get(root);
      if (log !== undefined) console.log('PERSON_HEAD ' + sub + ' ' + entryHash(log.at(-1)));
    }
  }
}
console.log(s.disabled ? 'LOCK off' : 'LOCK on ' + s.seq);
for (const [id, d] of s.devices) console.log('DEVICE ' + id.slice(0, 12) + ' ' + d.sub + ' ' + d.kind + ' own=' + d.own + ' exp=' + (d.exp ?? '-') + ' ' + (d.label ?? ''));
console.log('STATIONS ' + s.stations.size);
console.log('GENESIS ' + chain.genesis);
console.log('HEAD ' + s.head);
console.log('PERSONS ' + s.persons.size);
for (const [sub, m] of s.members) console.log('MEMBER ' + sub + ' ' + (m?.role ?? m));
for (const [sub, person] of s.persons) console.log('PERSON ' + sub + ' ' + String(person).slice(0, 12));
const said = new Map();
for (const e of (j.entries ?? j)) if (e?.kind === 'device' && typeof e.body?.id === 'string') said.set(e.body.id, typeof e.body.person_key === 'string');
console.log(['SAID', ...[...said].filter(([, k]) => k).map(([id]) => id.slice(0, 12))].join(' '));
" "$f")
}

lock_reset() {
  local at=$STATION
  [ -z "${1:-}" ] || [ "${1:-}" = "station" ] || at=$(more_dir "$1")
  local ws=${2:-}
  (. $RUN/station-env.sh && export STILLFAIL_DATA=$at/data && \
    "$STILLFAIL_STATION_PION" lock reset ${ws:+--workspace "$ws"} --data "$at/data")
}

# the emulator's screen lock (EMU_PORT): a PIN set, as a person's phone has one (what the vault's box key asks for);
# `android-unlock PIN`: the system's prompt for it (BiometricPrompt, the device's credential) answered with it
# (the prompt's PIN field focused, as the system's own view tree says it: a fact of its state, read until so; the
# prompt's window is secure, no picture of it)
android_unlock() {
  local adb="${ANDROID_HOME:-$HOME/Library/Android/sdk}/platform-tools/adb -s emulator-${EMU_PORT:-5586}" i
  for i in $(seq 1 60); do
    $adb exec-out uiautomator dump /dev/tty 2>/dev/null | grep -q 'resource-id="com.android.systemui:id/lockPassword"[^>]*focused="true"' && {
      $adb shell input text "$1" && $adb shell input keyevent 66; echo "UNLOCK typed"; return 0; }
  done
  echo "UNLOCK no prompt"; return 1
}
android_pin() {
  local adb="${ANDROID_HOME:-$HOME/Library/Android/sdk}/platform-tools/adb -s emulator-${EMU_PORT:-5586}"
  $adb shell locksettings set-pin "$1" >/dev/null 2>&1 || $adb shell locksettings verify --old "$1" >/dev/null
}

sql() { sqlite3 -readonly $STATION/data/stillfail.db "$@"; }

# the test station's own process (not the launcher, which would start another): frozen, it neither answers nor goes, as a
# station whose network went away; thawed, it goes on
station_pid() { pgrep -f "stillfail-station-pion run .*$STATION/data" | head -1; }
# the emulator's own keyboard (Gboard) off or back on (EMU_PORT; nothing where no emulator runs): a composition the
# run makes through the field's InputConnection is one Gboard did not make, and it ends it at once (finishComposingText)
android_ime() {
  local adb="${ANDROID_HOME:-$HOME/Library/Android/sdk}/platform-tools/adb -s emulator-${EMU_PORT:-5586}"
  $adb get-state >/dev/null 2>&1 || return 0
  if [ "$1" = off ]; then
    $adb shell ime list -s < /dev/null | tr -d '\r' > $RUN/ime-list
    for i in $(cat $RUN/ime-list); do $adb shell ime disable $i < /dev/null >/dev/null; done
    say "the emulator's keyboard is off ($(tr '\n' ' ' < $RUN/ime-list))"
  else
    for i in $(cat $RUN/ime-list 2>/dev/null); do $adb shell ime enable $i < /dev/null >/dev/null; $adb shell ime set $i < /dev/null >/dev/null; done
    say "the emulator's keyboard is back"
  fi
}

# until the system's installer is in front on the emulator (an update handed to it asks the person to confirm), as
# the activity manager says (its top resumed activity the package installer's); its page kept ($RUN/installer.png),
# then declined (back: the app in front again, its run going on)
android_installer() {
  local adb="${ANDROID_HOME:-$HOME/Library/Android/sdk}/platform-tools/adb -s emulator-${EMU_PORT:-5586}"
  rm -f $RUN/installer.png
  # in front already, or once ActivityTaskManager says it has shown it (its log from before the first look: nothing
  # said between the two missed)
  local since
  since=$($adb shell date +"'%m-%d %H:%M:%S.000'" < /dev/null | tr -d '\r')
  if ! $adb shell dumpsys activity activities < /dev/null | grep -i "topResumedActivity\|mResumedActivity" | grep -qi packageinstaller; then
    node "$ROOT/pion/app/scripts/waitfor.mjs" --deadline 60 --what "the system's installer shown" \
      --run "$adb logcat -v brief -T '$since' -s ActivityTaskManager:I" --line '[Dd]isplayed .*[Pp]ackage[Ii]nstaller' > /dev/null ||
      { $adb logcat -d -s ActivityTaskManager:I < /dev/null | grep -i installer | tail -5 >&2
        say "the system's installer never came in front"; return 1; }
  fi
  $adb exec-out screencap -p < /dev/null > $RUN/installer.png
  $adb shell input keyevent KEYCODE_BACK < /dev/null
  say "the system's installer was in front (its page kept), declined"
}

# how far alice has read the test chat, as the station keeps it (reads), against its last entry
reads() {
  local t=$(python3 -c "import json; print(json.load(open('$WORK/peer/chat.json'))['thread'])")
  local last=$(sql "select max(n) from entries where thread = $t")
  local r=$(sql "select n from reads where viewer = 'alice@example.test' and thread = $t")
  echo "READS thread=$t last=$last alice=${r:-0} $([ "${r:-0}" -ge "$last" ] && echo read || echo unread)"
}
# the drive flows' folder (e2e/flows/15-…) in the test station's home, e2e-<run's tag>: a run's own (it lends it
# itself, through the app), so no run finds it lent already; every word in it made up
drive_seed() {
  local d=$STATION/home/e2e-${1:?a tag}
  rm -rf $d && mkdir -p $d/子文件夹
  printf '这是端到端测试用的说明文件。\n' > $d/说明.txt
  printf '子文件夹里的一行字。\n' > $d/子文件夹/里面.txt
  python3 - "$d/小说-e2e.txt" <<'PY'
import sys
titles = ["第一章 雨后的车站", "第二章 旧仓库", "第三章 灯塔的钥匙", "第四章 回程"]
lines = ["雨停的时候，站台上只剩下一盏灯还亮着，他把伞收好，靠在柱子旁边数着远处驶来的车厢。",
         "仓库的门比想象中轻，推开时没有声音，只有一股潮湿的木头味道慢慢涌出来。",
         "风从海面吹过来，把灯塔下的旗子拉得笔直，守塔的老人说今晚不会再有船经过了。",
         "回程的路上谁都没有说话，车窗外的田野一片一片地向后退去，像翻过的书页。"]
out = []
for i, t in enumerate(titles):
    out.append(t)
    for k in range(40):
        out.append("\u3000\u3000" + lines[(i + k) % 4] + lines[(i * 3 + k + 1) % 4])
    if i == 2:
        out.append("\u3000\u3000灯塔的钥匙藏在账簿封皮里。")
    out.append("")
open(sys.argv[1], "w").write("\n".join(out) + "\n")
PY
  say "drive folder $d"
}

# files of e2e/run.sh's (FILES) put where the app's own provider serves them (its cache's shared/, Shares.Files), for
# an intent that shares them in as another app would (a flow's #android-intent): EMU_PORT, E2E_PKG
android_stage() {
  local adb="${ANDROID_HOME:-$HOME/Library/Android/sdk}/platform-tools/adb -s emulator-${EMU_PORT:-5586}" f
  $adb get-state >/dev/null 2>&1 || return 0
  $adb shell run-as ${E2E_PKG:?} mkdir -p cache/shared < /dev/null
  for f in "$@"; do $adb exec-in run-as $E2E_PKG sh -c "cat > cache/shared/$f" < $WORK/files/$f; done
  say "staged $* for $E2E_PKG"
}

# files of e2e/run.sh's (FILES) put in the emulator's gallery (Pictures, scanned into MediaStore) and the app let read
# it, as a person who said yes has it (＋'s recent photos: a flow's #before): EMU_PORT, E2E_PKG
android_gallery() {
  local adb="${ANDROID_HOME:-$HOME/Library/Android/sdk}/platform-tools/adb -s emulator-${EMU_PORT:-5586}" f
  $adb get-state >/dev/null 2>&1 || return 0
  for f in "$@"; do
    $adb push $WORK/files/$f /sdcard/Pictures/e2e-$(date +%s)-$f < /dev/null >/dev/null
  done
  $adb shell content call --uri content://media --method scan_volume --arg external_primary < /dev/null >/dev/null 2>&1
  $adb shell pm grant ${E2E_PKG:?} android.permission.READ_MEDIA_IMAGES < /dev/null
  say "gallery: $* for $E2E_PKG"
}

# the downloads' flow's folder (e2e/flows/91-…), 大文件 in the drive flows' e2e-<tag>: a file of 48 MB (read in a dozen
# parts) and a small one beside it
drive_big() {
  local d=$STATION/home/e2e-${1:?a tag}/大文件
  mkdir -p $d
  head -c 50331648 /dev/urandom > $d/大文件.bin
  printf '和大文件一起下载的小文件。\n' > $d/附件.txt
  say "drive big $d"
}

# the photo the uploads' flow (18) puts up, put in the drive flows' e2e-<tag> as that run left it: for the flows after
# it (19-rename, 20-delete) when they are run apart from it
drive_photo() {
  local d=$STATION/home/e2e-${1:?a tag}
  local name=e2e-photo.jpg
  [ "${2:-}" != renamed ] || name="照片-$1.jpg"
  mkdir -p "$d"
  cp "$WORK/files/e2e-photo.jpg" "$d/$name"
  say "drive photo $d/$name"
}

# a novel of made-up chapters in GB18030 (98-reader: not UTF-8, read as the Android app reads it), e2e-<tag>/旧小说-gb.txt
drive_gb() {
  local d=$STATION/home/e2e-${1:?a tag}
  mkdir -p $d
  python3 - "$d/旧小说-gb.txt" <<'PY'
import sys
out = []
for i, t in enumerate(["第一章 雨后的车站", "第二章 旧仓库"]):
    out.append(t)
    for k in range(30):
        out.append("\u3000\u3000这是用国标编码写成的段落，第%d章第%d段，读出来的字应当和写进去的一样。" % (i + 1, k + 1))
open(sys.argv[1], "wb").write(("\n".join(out) + "\n").encode("gb18030"))
PY
  say "drive gb18030 $d/旧小说-gb.txt"
}

# the player's flows' folder (e2e/flows/45-…), 影音 in the drive flows' e2e-<tag>, which flow 15 lends: two episodes
# (H.264 and AAC, their index first; the first 20 s with a subtitle beside it, the second 4 s) and a song of 5 s
drive_media() {
  local d=$STATION/home/e2e-${1:?a tag}/影音
  mkdir -p $d
  ffmpeg -loglevel error -y -f lavfi -i testsrc2=size=640x360:rate=30 -f lavfi -i sine=frequency=440:sample_rate=44100 \
    -t 20 -c:v libx264 -profile:v baseline -pix_fmt yuv420p -c:a aac -movflags +faststart $d/第01集.mp4
  ffmpeg -loglevel error -y -f lavfi -i testsrc2=size=640x360:rate=30 -f lavfi -i sine=frequency=660:sample_rate=44100 \
    -t 4 -c:v libx264 -profile:v baseline -pix_fmt yuv420p -c:a aac -movflags +faststart $d/第02集.mp4
  ffmpeg -loglevel error -y -f lavfi -i sine=frequency=520:sample_rate=44100 -t 5 -c:a aac -movflags +faststart $d/片尾曲.m4a
  printf '1\n00:00:00,200 --> 00:00:04,000\n第一句字幕\n\n2\n00:00:04,000 --> 00:00:07,500\n第二句字幕\n' > $d/第01集.srt
  say "drive media $d"
}

# a second station (flow 80, adding one): enrolled with the token of the command the app made (the last
# `ANSWER workspace.enroll` in the flow's log, FILE), its own data and HOME beside the first's ($STATION-b), started;
# `second-down` stops it and takes its directory away. `bare` (after its name): the lock's hash the command names is
# not given it, as the app's installer enrolled a station before #5545 (e2e/locks.ts round 17: in a locked workspace,
# not in its lock)
second_station() {
  local cmd=$(grep 'ANSWER workspace.enroll ok' "${1:?the log of the flow}" | tail -1 | sed 's/.*"command":"\([^"]*\)".*/\1/')
  # (a locked workspace's: the lock's hash after --lock, which it pins)
  local lock=$(echo "$cmd" | sed -n 's/.*--lock \([0-9a-f]*\).*/\1/p')
  [ "${3:-}" != bare ] || lock=
  # (a rig's, e2e/rigs.ts: its person's own lock's hash after --rig; enrolled so, it starts as a rig)
  local rig=$(echo "$cmd" | sed -n 's/.*--rig \([0-9a-f]*\).*/\1/p')
  local token=$(echo "$cmd" | sed 's/ --lock [0-9a-f]*//; s/ --rig [0-9a-f]*//' | awk '{print $NF}')
  [ -n "$token" ] || die "no command made in $1"
  # (`third`, `fourth`: another beside it, of the same kind: its files under that name, its directory $STATION-<name>)
  local n=${2:-second}
  local B=$(more_dir $n)
  second_down $n >/dev/null 2>&1
  mkdir -p $B/data $B/home $B/app/node/bin
  # (its key chosen by the run, where it put one at $RUN/NAME.seed: so where its id sorts among the others' is the run's)
  [ ! -f $RUN/$n.seed ] || { mkdir -p $B/data/mesh && cp $RUN/$n.seed $B/data/mesh/secret.key && chmod 600 $B/data/mesh/secret.key; }
  ln -s $E/station/dist $B/app/station
  ln -s "$(command -v node)" $B/app/node/bin/node
  # (E2E_MORE_EXTRA: more of it, as E2E_STATION_EXTRA for the test station's)
  echo '{"autoUpdate":false'"${E2E_MORE_EXTRA:-}"'}' > $B/data/config.json
  (. $RUN/station-env.sh && export HOME=$B/home STILLFAIL_DATA=$B/data && \
    "$STILLFAIL_STATION_PION" enroll $ORIGIN $token ${lock:+--lock $lock} ${rig:+--rig $rig} --data $B/data >$RUN/$n-enroll.log 2>&1) \
    || { cat $RUN/$n-enroll.log; die "enrolling the $n station failed"; }
  more_launch $n
  say "$n station up ($(cat $RUN/$n.pid)), enrolled: $(tr '\n' ' ' < $RUN/$n-enroll.log)"
}
# a station beside the test station's (NAME) started on its directory as start_station starts the first: up once its
# launcher says a station has taken over (its log $RUN/NAME.log, a minute at most), its pid in $RUN/NAME.pid
more_launch() {
  local n=$1 B=$(more_dir $1)
  local launcher=$(native launcher)
  rm -f "$RUN/$n.ready"
  mkfifo "$RUN/$n.ready"
  exec 9<> "$RUN/$n.ready"
  (. $RUN/station-env.sh && export HOME=$B/home STILLFAIL_DATA=$B/data && slack_api $B && detach node "$ROOT/pion/app/scripts/waitfor.mjs" --tee "$RUN/$n.log" \
    --line '(Node|Pion) [0-9]+ has taken over' --mark "$RUN/$n.ready" -- \
    "$launcher" run --app $B/app --data $B/data 9>&- >/dev/null 2>&1 & echo $! > $RUN/$n.pid)
  if ! IFS= read -r -t 60 ready <&9; then
    exec 9>&-
    rm -f "$RUN/$n.ready"
    tail -20 "$RUN/$n.log"
    die "the $n station did not start"
  fi
  exec 9>&-
  rm -f "$RUN/$n.ready"
}
# the directory of a station beside the test station's: the second's $STATION-b, another's $STATION-<name>
more_dir() { [ "$1" = second ] && echo $STATION-b || echo $STATION-$1; }
second_down() {
  local n=${1:-second}
  stop $n
  pkill -9 -f "$(more_dir $n)/data" 2>/dev/null || true
  rm -rf "$(more_dir $n)"
  say "$n station down"
}
# that station's machine switched off: its processes ended as `stop` ends them, whatever is left on its data directory
# too, its directory and data kept for `second-again`
second_stop() {
  local n=${1:-second}
  stop $n
  pkill -9 -f "$(more_dir $n)/data" 2>/dev/null || true
  say "$n station stopped ($(more_dir $n) kept)"
}
# and switched on again: started on the same data as second_station starts it once enrolled, nothing enrolled
second_again() {
  local n=${1:-second}
  [ -d "$(more_dir $n)/data" ] || die "no $n station to start again ($(more_dir $n)/data is not there)"
  more_launch $n
  say "$n station up again ($(cat $RUN/$n.pid))"
}

# the test station's connects as its config.json has them: CONNECT <id> enabled=<on> mode=<mode>, a line each
connects() {
  # (with WORDS: once a line has them, a minute at most)
  [ $# -eq 0 ] || wait_for "connects_now | grep -qF -- '$*'" 60 || true
  connects_now
}
connects_now() {
  python3 -c 'import json,sys
for c in json.load(open(sys.argv[1])).get("connects", []):
    print("CONNECT %s enabled=%s mode=%s" % (c.get("id"), "false" if c.get("enabled") is False else "true", c.get("mode") or "multi-session"))' "$STATION/data/config.json"
}

# the test station's profiles as its config.json has them: PROFILE <id> <name>, a line each
profiles() {
  # (with WORDS: once a line has them, a minute at most)
  [ $# -eq 0 ] || wait_for "profiles_now | grep -qF -- '$*'" 60 || true
  profiles_now
}
profiles_now() {
  python3 -c 'import json,sys
for p in json.load(open(sys.argv[1])).get("profiles", []):
    print("PROFILE %s %s" % (p.get("id"), p.get("name")))' "$STATION/data/config.json"
}

# whether the test station's config.json has WORDS, once it has them (a minute at most): CONFIG HAS <words>, or CONFIG
# LACKS <words>; config_lacks once it has them no more
config_has() {
  wait_for "grep -qF -- '$*' '$STATION/data/config.json'" 60 || true
  config_now "$@"
}
config_lacks() {
  wait_for "! grep -qF -- '$*' '$STATION/data/config.json'" 60 || true
  config_now "$@"
}
config_now() {
  if grep -qF -- "$*" "$STATION/data/config.json"; then echo "CONFIG HAS $*"; else echo "CONFIG LACKS $*"; fi
}

# waits (a minute at most) until the test station has a chat whose first words begin with WORDS, said in it
wait_chat() {
  local w="$*"
  # (asked at once and each time the station's data directory changes: its database, its WAL)
  waitfor 60 --what "a chat \"$w\" on the station" --watch $STATION/data \
    --check "[ \"\$(sqlite3 -readonly $STATION/data/stillfail.db \"select count(*) from entries where n = 1 and text like '$w%'\")\" -ge 1 ]" ||
    { say "no chat \"$w\" on the station"; return 1; }
  say "the station has the chat \"$w\""
}

# Watch before reading so an update arriving during the first read cannot be missed.
wait_profile_submit() {
  local log=$1
  [ -f "$log" ] || die "no profile recording log"
  node - "$log" <<'JS'
const fs = require("node:fs");
const log = process.argv[2];
const deadline = AbortSignal.timeout(60 * 1000);
deadline.addEventListener("abort", () => {
  console.error("timed out waiting for the profile form to allow submission");
  process.exit(1);
});
const watch = fs.watch(log, check);
function check() {
  let id, ready = false;
  for (const line of fs.readFileSync(log, "utf8").split("\n")) {
    const at = line.indexOf("CORETRACE ");
    if (at < 0) continue;
    let event;
    try { event = JSON.parse(line.slice(at + 10)); } catch { continue; }
    const out = event?.out;
    const msg = event?.in;
    if (out?.subscribe?.topic === "profileFlow") {
      id = out.id;
      ready = false;
    }
    if (id == null) continue;
    if (out?.id === id && out.unsubscribe) id = undefined;
    if (msg?.id !== id || id == null) continue;
    if (Object.hasOwn(msg, "value")) ready = msg.value?.canSubmit === true;
    for (const op of msg.delta ?? []) {
      if (!Array.isArray(op.path)) continue;
      if (!op.path.length) ready = op.set?.canSubmit === true;
      if (op.path.length === 1 && op.path[0] === "canSubmit") ready = op.set === true;
    }
  }
  if (id == null) {
    console.error("no active profile form subscription");
    process.exit(1);
  }
  if (ready) watch.close();
}
check();
JS
}

# whether alice keeps the test chat pinned, as the station has it
pins() {
  local s=$(python3 -c "import json; print(json.load(open('$WORK/peer/chat.json'))['session'])")
  echo "PINS $(sql "select count(*) from pins where viewer = 'alice@example.test' and session = '$s'")"
}
# the station's process and all it started (its mesh, its runners): frozen together, or a part left running (the mesh)
# would still take a message in
station_tree() { local p=$1 c; echo $p; for c in $(pgrep -P $p); do station_tree $c; done; }
freeze() {
  local p=$(station_pid); [ -n "$p" ] || die "no station to freeze"
  kill -STOP $(station_tree $p)
  say "station frozen ($(station_tree $p | tr '\n' ' '))"
}
# the cloud frozen (it answers nothing, as one down or holding everything back), and let go on again
cloud_freeze() { local p=$(cat $RUN/cloud.pid); kill -STOP $(station_tree $p); say "cloud frozen ($(station_tree $p | tr '\n' ' '))"; }
cloud_thaw() { local p=$(cat $RUN/cloud.pid); kill -CONT $(station_tree $p); say "cloud thawed"; }
# the station up again: the one the launcher starts anew says so in its log once it is (its "station up": its
# mesh and its parts made, the launcher told it is ready), what was written after FROM (a byte offset of the log)
station_up_after() {
  waitfor 90 --what "the station up again" --from $1 --log $RUN/station.log --line 'station up'
}
# thawed, the frozen station and its own are ended and the launcher starts them anew: what the system's sockets kept for
# them while they were stopped (a message sent "offline") goes with them, as it would have with the network gone; let
# go on (CONT), they would still read it and take the message after all. Either way it returns once the station is
# up again (its log says so), so the next flow does not start on one still starting.
thaw() {
  local p=$(station_pid) from=$(wc -c < $RUN/station.log | tr -d ' ')
  if [ -n "$p" ] && case "$(ps -o state= -p $p 2>/dev/null)" in T*) true ;; *) false ;; esac; then
    kill -KILL $(station_tree $p)
    say "station ended ($p), started anew"
    station_up_after $from || die "the station did not start again ($RUN/station.log)"
  fi
  [ -n "$(station_pid)" ] || die "no station ($RUN/station.log)"
  say "station thawed ($(station_pid))"
}

case "${1:-all}" in
  install) sources; for n in iroh-relay runner launcher pion-reader station-pion; do native $n > /dev/null; done ;;
  up) up ;;
  snapshot) shift; snapshot "$@" ;;
  restore) shift; restore "$@" ;;
  down) down ;;
  status)
    for p in relay cloud station; do echo "$p: $(alive $p && echo "up ($(cat $RUN/$p.pid))" || echo down)"; done ;;
  peer) shift; peer "$@" ;;
  peer-bg) shift; peer_bg "$@" ;;
  peer-said) shift; peer_said "$@" ;;
  peer-wait) peer_wait ;;
  intruder-refused) shift; intruder_refused "$@" ;;
  android-unlock) android_unlock "$2" ;;
  lock-state) shift; lock_state "$@" ;;
  lock-reset) shift; lock_reset "$@" ;;
  android-pin) shift; android_pin "$@" ;;
  android-tap) shift; "${ANDROID_HOME:-$HOME/Library/Android/sdk}/platform-tools/adb" -s emulator-${EMU_PORT:-5586} shell input tap "$@" ;;
  sql) shift; sql "$@" ;;
  connects) shift; connects "$@" ;;
  profiles) shift; profiles "$@" ;;
  config-has) shift; config_has "$@" ;;
  config-lacks) shift; config_lacks "$@" ;;
  reads) reads ;;
  pins) pins ;;
  wait-chat) shift; wait_chat "$@" ;;
  wait-profile-submit) shift; wait_profile_submit "$@" ;;
  android-ime) shift; android_ime "$@" ;;
  android-installer) android_installer ;;
  freeze) freeze ;;
  cloud-freeze) cloud_freeze ;;
  cloud-thaw) cloud_thaw ;;
  thaw) thaw ;;
  drive-seed) shift; drive_seed "$@" ;;
  drive-media) shift; drive_media "$@" ;;
  drive-big) shift; drive_big "$@" ;;
  drive-gb) shift; drive_gb "$@" ;;
  drive-photo) shift; drive_photo "$@" ;;
  android-stage) shift; android_stage "$@" ;;
  android-gallery) shift; android_gallery "$@" ;;
  second-station) shift; second_station "$@" ;;
  second-down) shift; second_down "$@" ;;
  second-stop) shift; second_stop "$@" ;;
  second-again) shift; second_again "$@" ;;
  locks) locks ;;
  locks-moved) locks_moved ;;
  kept) shift; kept "$@" ;;
  # (locks failed: what it leaves kept before the trap's down, and its status the run's)
  locks-all)
    trap down EXIT
    up
    locks || { rc=$?; kept locks || true; exit $rc; } ;;
  locks-moved-all)
    trap down EXIT
    up
    locks_moved || { rc=$?; kept locks-moved || true; exit $rc; } ;;
  move) move ;;
  move-all)
    export E2E_STATION_EXTRA=${E2E_STATION_EXTRA-',"updateChannel":"beta","maxNudges":7'} E2E_MORE_EXTRA=${E2E_MORE_EXTRA-',"updateChannel":"beta"'}
    trap down EXIT
    up
    rm -f $RUN/*.before.log
    move || { rc=$?; kept move || true; exit $rc; }
    kept move || true ;;
  crash) shift; crash "$@" ;;
  again) shift; again "$@" ;;
  halt) shift; if [ "${1:?a station}" = station ]; then stop station; pkill -f "$STATION/data" 2>/dev/null || true; say "station halted"; else second_stop $1; fi ;;
  run) shift; run_one "$@" ;;
  run-all)
    trap down EXIT
    up
    run_one "$2" || { rc=$?; kept locks || true; exit $rc; } ;;
  rigs) rigs ;;
  rigs-all)
    trap down EXIT
    up
    rigs || { rc=$?; kept rigs || true; exit $rc; } ;;
  *) die "unknown command $1" ;;
esac
