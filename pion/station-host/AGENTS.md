# Station host

Each subsystem owns its typed mailbox, thread and mutable state. Main starts actors in `owners`
(named: `host_mesh::owner_thread`), closes their inputs and joins them before freeing what is shared; what
loses nothing if ended is in `loose`, left after 1 s (`loose.pion`). Keep files under 800 lines. Pass cancellation
through blocking calls.

Use the standard poller and write queue. Bounded buffering, read deadlines and write half-close are
host_runtime's; HTTP wire parsing and event replay host_http's. Business packages register typed routes and call
station libraries in process. No role numbers, Port/Effect/Whole/Daemon wrappers or sessions subprocess protocol.

Keep every listener local. Check the request authority and Origin before dispatch on TCP. Report readiness only once
the advertised resource exists. An HTTP door is one actor: a handler waiting on another actor (`/mcp`,
`POST /admin-api/updates/check` on an `AdminPool` thread) answers through `Handler::Later`, never by blocking it.

A file's Node source is its head comment's to say.

## Actors and threads

- The sessions actor (host_sessions) is the store's one writer; members' reads run on the read lane's `query_only`
  connections, the actor reading only its gate and own routes. It never blocks or asks a model: what blocks (a model,
  a CLI probe, Slack or Feishu, a file copy, a profile check) runs on its fixed pools, refused once full, never a
  thread a call, and comes back as a typed `Request`, each sent with its own wake. No thread waits on a station
  (`PeerForwards`). A pool's job names what it answers by a token alone; an answer to an ask a newer one or login
  generation replaced is dropped.
- Other long-lived work (updates, share, copies, managed MCP, memory, process watch, mesh directory, xshare, Comma
  indexes, mover, Garden chat sync) is an actor or thread owning its state: what others tell it is kept under a lock
  and wakes it once. Nothing waits on another actor's thread. `host_upkeep`'s `GardenChatSync` worker reads
  `stillfail.db` read-only, except 250-row batched `turn_sync_seq` backfill transactions when Garden bindings are
  active; `turn_sync_seq` advances only on newly recorded or changed declared turns (no delete trigger: cloud-archive
  eviction/restore is a no-op; deletes clean it).
- Every `cloud.json` writer changing `workspace` sets `home_move` (`promote` vs `enroll`); `reconcile_home_workspace`
  fails closed to pinning old NULL sessions to the previous home unless explicit `enroll` carries them, and handover
  `show_chat_in_db` resolves `NULL` only against the DB's persisted `station_home_ws` inside the same transaction.
- Nothing is looked at on a timer when the system can tell it: files and directories by watches (inotify, kqueue, a
  reactor), stations by events and the roster. A timer is for a deadline, a backoff, a heartbeat or a machine
  sample.
- Words said to people come from the config's language and the plane's brand (`Words`), never station_ops'
  process-wide cells other threads cannot read.
- The log is said by the package's `io_eprintln` (`log_line.pion`), never to stderr. The actor's watch and
  the launcher's pings never wait for the disk.
- A stalled actor is logged; one not stopped in time when told to ends the process with 1, the ready station's sessions
  actor on one step for 90 s awake with 75 (`actor_watch.pion`), so the next takes over; runners stay for it.
  75 is that stall alone, no crash (`pion/launcher`).

## Files from the Node station

- A station's last release on Node hands it to this host at any time, never back. Every file both read
  (`config.json`, `<data>/run/handover.json`, `<data>/run/events.json`, the share, xshare, move, copies, drive, rig,
  connects and Feishu files, the kept-sends file, `PROJECTS.jsonl`) is read and written in Node's format, byte for byte
  where Node's is; what this host does not make is handed on as it came, but `live.plans`, `live.tails` and events.json
  `overviews`, `overviewSeqs` as none: they mark where this host took over, so the next would tell again or hold back
  what it told since. A corrupt or oversized one is set aside as Node does; an unreadable one is never written over.
- Every writer of `config.json` here goes through host_upkeep's `update_config`, one at a time. Credentials are
  written 0600 through `upkeep_write_private`; transcripts 0600 in a 0700 directory, never through a link at the file.
- A turn under way is handed over, never ended or given again; a process still opening its session (prompt
  not written) is ended, its chat told nothing: its words begin again in the next process, in its account's place.
  A runner's output is acknowledged only once whole lines were taken in, so the next process reads on from a line's
  start. A runner left by another process is taken up only where it runs as the session would now
  (`runner_identity.pion`).
- Stopping, the host removes from `<data>/run` only its own (`leave_run`), under a launcher never ports.json (a taker
  writes it first) nor mcp.json (the port agents still running know, rebound by the next launcher).

## Members and peers

- Members' devices reach the station only through host_mesh's member door, as the `Viewer` they carry, within its
  workspace. A session, thread or job the member does not see is none for them before anything is read, written or
  answered from a kept key (`unseen`). `member_refused` refuses read-only members' writes.
- A member's write with an `idempotency-key` is answered once (`member_once.pion`), after it was checked theirs.
- A refusal a core words by its code keeps the site's own `error` words and puts its `station.refused.*` code after
  them (`station_ops` `refusal_body`, `with_error_code`), so an older core shows the words.
- Peers are admitted by the authenticated mesh station ID. Full stations trust each other for `share.*`, `move.*`,
  `connect.*`, `sched.*` and `plugin.*`; not task-only stations or rigs. Rig tunnels are
  authorized by peer station ID, partitioned by `(workspace, station)`, cut at once on revoke, detach or leave.
- A workspace's scheduling policy is kept as `pion/sched` normalizes it and settles between stations by epoch, then hash
  (`sched_core::policy_wire_is_newer`), never by a clock or who spoke last; one whose hash is not its normalized JSON's
  is refused whole. Each full station (no task-only one) puts what stands there on the hub under its own id (STATE
  `scheduling_policy`), once a connection and as it changes; a put failed for now again with a backoff, one refused for
  good not again on that connection; a hub record is taken only as its writer's own `sched.policy`. The sessions actor
  says what stands under a lock the plane reads, never by message: it waits on the plane for nothing. Shadow replay
  samples, owners' and admins' alone, pseudonymize people, profiles and keys (`scheduling_observe.pion`).
- A policy in force (`mode` "enforce") only narrows and orders what the station would do without it: a connect's new
  chat among the stations the connect may start on, a session's account among `select_profile`'s candidates, and a new
  chat's (POST /sessions) among those its `chat_placement` tiers here take. It never widens them; what it refuses
  is never done another way (no local fallback, no first account of the runtime). Without one, unpinned
  `chat_create`/`station_task` use the default policy; else nothing changes. Each judgment is `sched_core::decide_json`'s
  over `sched_core::project_world_json`'s world (live: plugins' soft taints); none reads pools, scopes, taints or
  egress here. An unreadable policy store keeps what last stood, else refuses.
- A connect's new chat runs on the account `select_profile` gives on the station it begins on (whichever its message
  came through), among the accounts its connect binds alone (kept in the session's `profiles`), with the model and
  effort it binds (a group connect's too). The station's own cap of sessions is held where a new chat is admitted
  (`connect_account`), never in the pick, which also serves sessions already here. Where it gives none the chat is not
  begun there, and its placer asks the policy again by one loop: another station answered `connect.event refused`, and
  this station for a chat of its own connect, once. Monoid Hub hears no refusal of what it gave a station's mailbox: one
  refused there is told in its thread through the Hub's connector, on a pool. Nothing is taken out of a placement
  beforehand: one full of sessions stays in as full, one not answering as offline with the labels it last said, so a
  rule's spillover on capacity or offline reads it; only one unfit for another reason is left out.
- An account's sessions are one count (`account_loads`): the turns on every profile of it here (whichever workspace
  each serves, one turned off since too) and those other stations run on it, once. The summary says it, the pick holds
  it against the cap while a policy is in force, the station's own world reads it; with none in force the pick counts
  as before.
- A station says its accounts only via `describe.scheduling.accountSummary` (buckets with no account id, asking
  workspace alone, folded through `accountPolicies` first) plus `describe.runtimes` (enabled runtimes per workspace).
  An account is what the pick counts as one (`resolve_account_key`): profiles of one subscription alike in runtime,
  egress group, billing, models, models turned off, `ultrafastModels`, labels, taints and priority are one with the larger cap (none where
  either has none); any difference, including in `ultrafastModels`, means separate buckets, each with its own
  cap and the account's session count. Checked Codex subscription buckets report supported models in
  `ultrafastModels`. Carry the session's `speed` through `/scheduling/place`, `SessionAdmit` and `turn_account_route`. A bucket says the models its
  accounts keep to (none turned off), or for those keeping to none the ones turned off (`disabledModels`), so a chat of
  one is refused for its model, never spilled as full. The sessions actor says it as a turn starts or ends, an account's
  standing changes or shared-account sessions change, never the sampler; same bytes tell nobody. Left out until first
  counted (older stations say none), then `[]` where none is usable.
- A lent copy carries what a policy judges its account by (egress group, labels, taints) and its host's id for it
  (`sourceProfileId`), which `accountPolicies` name it by; a host says no egress group as `egressGroup` "". A copy
  saying none of it (lent by a station from before) is no account for a policy (`is_unsaid_borrowed`): left out of the
  summary, the world and the pick alike. One that may not run here (not to be borrowed, another egress group) is in no
  summary here.
- A `share.selector` lends alone via `sched_core::matches_share_selector_json` over peers' labels/egress this run, on
  every way out (copy, move, host change) and in the world (invalid/unheard: none; handover via `share.takeSelector`
  alone). For pre-`shareSelector` peers taking auto-chats (`describe`/`share.autoChats`) the host adds
  `WHITELIST_LABEL: "true"` only if absent (never over explicit values or for `shareSelector: true` peers).
- The policies' table is made as the sessions actor starts (`sched_policy_ensure`; a Node-made store has none).
- A move or connect claim is kept on disk before it is acted on, settled before asked again, never taken because a
  station went quiet. A connect moving is neither edited nor deleted (409).

## Agents

- Each hosted chat gets its workspace's instructions and memory at launch in its runtime's way (Claude Code a private
  file, ACP runtimes the system prompt or rules their driver takes), a saved preset after the station's instructions.
  A host-isolated Comma (`mcp_only`) session gets only its owner's instructions, and can archive only still.fail chats it leads.
- What the station tells an agent apart from its chat (a job's end, its workspace over its limit, another station's
  chat's state) is a station notice (`InboxNotices`), no entry. A led chat's end stays owed in `opened_chats` until
  its leader read it (`opener_owed.pion`).
- A vault use an agent asks posts its card in the asking chat at once, and a person's decision is told to that
  session before the answer goes: never an answer saying a card was posted when none was.
- A turn ending without a state is closed as completed and nudged (`nudge.pion`), once if it posted; one that told
  nobody is said in its chat. Stopped: `aborted`.

## Native and platforms

- Use station_sys for Windows paths and wide environment reads. Narrow reads can lose non-ASCII characters.
  `scripts/station-windows-posix-guard.ts` checks it.
- What it lacks: `scripts/pion-station-gaps.ts`.
- The host links no system library for SQLite, HTTP, TLS or crypto: SQLite is the one `libstillfail_shell.a` bundles,
  and every outbound request, WebSocket and TLS socket goes through host_native's private shell
  (`host_native/native/net.h`, `host_native/native/sock.c`, `host_native/src/net.pion`), each call answered on the
  calling thread. Web PKI uses Mozilla's roots plus `SSL_CERT_FILE` (else `NODE_EXTRA_CA_CERTS`); randomness is
  the system's (`hn_random`). `scripts/build.sh` refuses a binary needing anything but the C library (glibc 2.28 at
  most), Apple's or Windows' own DLLs.
- Runtimes are installed, updated and removed the way they came (PATH rules, registry), npm's beside the old, then
  swapped (`updates_side_install.pion`); with no npm, the station's Node (`updates_own_node.pion`) unpacks to
  `<data>/node/<dist>` once its `SHASUMS256.txt` verifies.
- Start background threads only after main sets its signals (`host_signal_fd`), so they inherit its mask and a stop
  ends 0.
- On Windows a package's C calls go through its native files (`_WIN32` halves), never a POSIX function Pion declares
  itself (`kill`, `waitpid`, `link`, `renameat`: MinGW has none, so the link fails). They say `int64_t`, never `long`
  (32 bits there). The platform is `os_name() == "win32"`; paths may be drive-letter absolute. Read the environment and PATH with the wide API: under code page 1252
  the C runtime's `getenv` turns Chinese directory names into `?` (`host_upkeep/native/command_win_test.c`).
- A serverless station sleeps as hub-sleep.ts says (not while updating): a managed one asks only with `--launcher-sleep`; after `sleep.ok`
  it shuts down through its launcher, or exits 42 after a standalone shutdown.
- The station's listeners and its launcher's channel are kept from every child process
  (`host_runtime::keep_from_children`).

## Linux checks

Use the Pion revision `pion.lock` pins for `std/net`. From the repository root:

```sh
node scripts/native.ts ensure shell-station:linux-x64 cli:linux-x64
export LIBRARY_PATH="$(node scripts/native.ts path shell-station linux-x64)"
export STILLFAIL_CLI="$(node scripts/native.ts file cli linux-x64)"
python3 pion/station-host/host_sessions/codecs.py check
pionc fmt --check pion/station-host
pionc check --json pion/station-host
pionc test --json pion/station-host
pionc run pion/station-host/tests/runtime
pionc run pion/station-host/tests/streams
pionc build pion/station-host/host_main -o /tmp/stillfail-station-host-linux-x64
bash pion/station-host/scripts/build.sh linux-x64   # release build (all 5 targets)
```

Releases ship this build as `stillfail-station-pion` everywhere (`scripts/native.ts` `station-pion`); its pion.lock
pins `pion/station/TOOLCHAIN`'s compiler. `tests/windows_*.mjs` run it on Windows (`pipeline.yml`'s `ui-windows`
on x64, `station-win-arm64` on ARM64).

The native stream contract (small socket buffers, real OS threads, a child process group) runs with assertions enabled.
Station tests take the built host's absolute path in `STILLFAIL_MB_STATION_BIN`. `tests/e2e/` holds the multi-station
black-box suites restored, assertions unchanged, from the deleted `station/test/mb-*` files. Handovers from Node
start from its last release (`scripts/last-node-release.sh`), the one there is. Never weaken one to
make this host pass: skip it by name until the host does it. Keep TAP inputs and counts in
`tests/ci-tap-suites.json` with the tests on the PR head.
