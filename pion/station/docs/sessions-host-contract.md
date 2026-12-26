# `host ↔ --sessions` Wire Contract & Architectural Invariants (W2-B0)

> Status: **Frozen** (Wave 1 · Track W2-B0)  
> Machine-readable whitelist: `station/test/sessions-host-ops.json`  
> Automated bidirectional coverage gate: `station/test/mb-reader-asked-coverage.test.ts` holds the `--sessions` worker's sources to the whitelist, both ways. It reads no host: what the Pion hosts handle is held by their own tests. The Node host named here (`station/src/`) and the checks of its handlers went with the Node station (`git show 25e05e6735:<path>`, tag `station-node-src-final`).

This document freezes the complete wire protocol, reflection-channel whitelists, mixed binary framing, and 7 architectural invariants between a station host (Pion `pion/station-main/packages/station_sessions_host`; before it, Node `station/src/`) and the `--sessions` worker (`stillfail-pion --sessions 1 --data <dir> --sep <sep>`, assembled in `pion/station/packages/reader_sessions/`).

Subsequent tracks (`W2-B1`, `W2-B2`, `W3-A1`, `W3-A2`) implement against this contract directly without re-negotiating message names or runtime invariants.

---

## 1. Exact Message Inventory Summary

Every literal op below is extracted from production Pion sources under `pion/station/packages/{reader_sessions,sessions_core,sessions_actors,sessions_agents,sessions_jobs_live,sessions_remote}/src/*.pion` and verified 1:1 against the Node host (`station/src/sessions/mb-actor.ts`, `station/src/agents/{mb-program,mb-agents}.ts`, `station/src/jobs/{jobs,remote}.ts`, `station/src/sessions/live.ts`).

| Direction | Category | Exact Count | Notes |
|---|---|---:|---|
| Worker → Host | Actor-side envelope frames | **9** | `ready` (no `active`/`seen`), `quiet`, `changes`, `after`, `cancel`, `mirror`, `returned`, `rpc`, `tell` |
| Worker → Host | Agents stdout frames | **9** | `lines` (supports `{"bytes":N}` binary body), `exit`, `closed`, `left`, `ended`, `frozen`, `replayed`, `ownReplayed`, `attached` (sent once a runner socket the host asked to attach with `confirm` has connected, so hot and cold recovery wait on both the socket and the actor before `Ready`) |
| Worker → Host | Actor `store.*` RPCs | **26** | 25 handled locally on SQLite (`actor_store.pion`) when `db != null`; `failureNoticeCandidate` always RPC; all 26 may cross RPC when `db == null` |
| Worker → Host | Actor `deps.*` RPCs | **21** | Reflection channel over `SessionDeps` |
| Worker → Host | Actor `agent.*` RPCs | **13** | 6 explicit host cases + 7 `AgentSession` methods |
| Worker → Host | Actor `node.*` + `"t"` RPCs | **24** | 23 `node.*` (incl. `node.open` via `rpc_open_k`) + bare `"t"` (`node.words` has **31** frozen sub-keys) |
| Worker → Host | Actor `tell` ops | **7** | Includes `trace` (`tell_trace`) and `store.deliverySettled` |
| Worker → Host | `#jobs` `node.*` RPCs (`jnode_k`) | **17** | Prefix `"node."` |
| Worker → Host | `#jobs` `store.*` RPCs (`jstore_k`) | **10** | Prefix `"store."` |
| Worker → Host | `#jobs` `tell` ops | **2** | `log`, `node.endGroup` |
| Worker → Host | `#live` RPCs (`lnode_k`) | **4** | Bare names (no `"node."` prefix) |
| Worker → Host | `#live` `tell` ops | **11** | `arm`/`disarm`, `told`, `held`, `watching`, etc. |
| Worker → Host | `#remote` `node.*` RPCs (`rnode_k`) | **28** | Prefix `"node."` |
| Worker → Host | `#remote` `store.*` RPCs (`rstore_k`) | **6** | Prefix `"store."` |
| Worker → Host | `#remote` `tell` ops | **6** | `log`, `trace`, `used`, `usedReady`, `writing`, `wrote` |
| **Subtotal** | **Worker → Host RPC + tell ops** | **175** | **149 RPCs + 26 tells** (plus 9 actor envelopes + 9 agent frames = **193** total outbound message kinds). `node.words` has 31 keys. |
| Host → Worker | Actors-routed top-level `post` | **9** | Matched by `sessions_core::actors_line(line)` |
| Host → Worker | Agents-routed top-level `post` | **24** | 6 global/control + 18 per-session ops in `Agents::told` |
| Host → Worker | Session Actor `call` methods | **39** | Dispatched in `actor_run_lifecycle.pion` |
| Host → Worker | `#jobs` `call` methods | **12** | Dispatched in `sessions_jobs_live/src/jobs.pion` |
| Host → Worker | `#live` `call` methods | **13** | Dispatched in `sessions_jobs_live/src/live.pion` |
| Host → Worker | `#remote` `call` methods | **18** | Dispatched in `sessions_remote/src/remote.pion` |
| **Subtotal** | **Host → Worker message kinds** | **115** | **33 top-level `post` + 82 `call` methods** |

---

## 2. Transport & Mixed Binary Framing (`{"bytes":N}\n<body>`)

Reference implementation: `station/src/read/mb-reader.ts:897-958` (`class Said`), `pion/station/packages/sessions_core/src/host.pion:140-143`, `pion/station/packages/sessions_agents/src/agents.pion:1927-1981`, `agents_codex.pion:327-391`.

### 2.1 Line Delimiter & Escaping
- Both stdin (Host → Worker) and stdout (Worker → Host) are **LF-only (`0x0A`, `\n`)** delimited UTF-8 JSON lines.
- **MUST NOT** split on Unicode line separators `U+2028` / `U+2029` (unlike Node `readline`). The worker escapes `U+2028` and `U+2029` via `builders_core::escape_line_separators` before writing stdout; the host must split strictly on byte `0x0A`.
- Empty lines (`""`) between `\n` are ignored.
- Non-JSON stdout lines are logged as warnings and skipped (never crash the frame parser).

### 2.2 Mixed Binary Frame State Machine (`Said`)
When a parsed stdout JSON object contains an integer field `bytes` with `Number.isInteger(bytes) && bytes >= 0`:
1. Strip `"bytes"` from the header object (`rest`).
2. If `bytes === 0`, immediately dispatch `{ ...rest, body: <empty bytes> }` and stay in line mode.
3. If `bytes > 0`, switch the parser to **binary-body mode** for **exactly `bytes` raw bytes** (ignoring any `0x0A` bytes inside the body).
4. Once `bytes` bytes are accumulated (possibly spanning multiple OS pipe reads), dispatch `{ ...rest, body: <raw bytes> }` and immediately return to line mode at the next byte (there is **no** trailing `\n` after the binary body).

**Used by**: `sessions_agents` (`lines` frames with `"at": [[from, to, byteLen], ...]`). The host slices `body[cursor .. cursor + byteLen]` as UTF-8 to reconstruct `lines: { text, from, to }[]` without JSON-escaping raw agent stdout lines.

### 2.3 Demultiplexing Actors vs Agents
- **Host → Worker (`stdin`)**: `reader_sessions.pion:356` routes via `sessions_core::actors_line(line)` prefix check:
  - Starts with one of `{"call":`, `{"answer":`, `{"due":`, `{"db":`, `{"drainCapQueue":`, `{"runtime":`, `{"event":`, `{"routed":`, `{"codexUpdated":` → `SessionsApp::heard(line)` + `actors.quiet()`.
  - **Every other JSON line** → `Agents::told(line)`.
  - **Wire rule**: Host serializers MUST place the routing key **first** in the JSON object for all 9 actors-routed messages (and append `"now": <ms>` after it, matching `mb-actor.ts:235`).
- **Worker → Host (`stdout`)**: `mb-program.ts:232-248`:
  - `said.ready === true` → startup readiness signal (NEVER carries `active`/`seen`).
  - `"active" in said` → Actors/Jobs/Live/Remote channel (`ActorsProgram`).
  - Otherwise → Agents channel (`AgentsHost`).

### 2.4 Generation Counters & Quiet Protocol
- Every Actors-channel stdout line (except `ready`) carries `"active": <int>` and `"seen": <int>`.
- Host tracks `#sent` (incremented per `post`), `#seen`, `#active`, and `#answering` (in-flight host RPC handlers, excluding `uncounted: true` shells like `#live`).
- Worker decrements `active` before emitting `rpc`, increments `active` upon receiving `answer` or `due`, and emits `{"quiet":true,"active":0,"seen":S}` when work completes with `active == 0`.
- On `{"db": place}`, worker seals the old `HubGen` synchronously (`counters.sealed = true`), resets `new_gen.counters.seen = 1, active = 0`, drops old-epoch `hub_asked`/`hub_timers`/`Hub(old_epoch)` shell waiters, rebuilds `#jobs`/`#live`/`#remote`, and keeps process-scoped `Agents` alive.

---

## 3. Frozen Outbound Whitelists (Worker → Host)

### 3.1 Frozen Reflection Channels (Actors)

#### Channel 1: `store.*` (29 ops)
- **Local SQLite fast-path (28 ops, `actor_store.pion`)**: When `db` is attached (`{"db": "<path>"}`), these execute directly on SQLite via `sql_db::Db::tx_err` (`BEGIN IMMEDIATE`) and emit `{"changes":[...]}` to notify the host. When `db == null` (in-memory test store), they fall back to `rpc("store.<op>")`:
  - `bindJobRuns`, `declareTurn`, `endCutOff`, `endTurn`, `forgetWait`, `getSession`, `hasPending`, `hasSessionActiveWatch`, `lastTurn`, `latestTurn`, `leftThread`, `markDelivered`, `markUndelivered`, `markWidgetModelsTold`, `noteCompacted`, `notify`, `rememberSlackStop`, `setAbout`, `setNeed`, `setRunning`, `setRuntimeSessionId`, `setSessionContextBefore`, `setWaitFor`, `slackStop`, `startTurnFor`, `stopJobRuns`, `stopWait`, `unbindJobRuns`
- **Always-RPC (1 op)**:
  - `failureNoticeCandidate(session, turn)` returns the entry to compare in the destination thread, before posting a failure.
- **Provisional delivery tracking**: 3-arg `store.markDelivered(key, ids, batchId)` registers `(batchId → owner)` on the host; 3-arg `store.markUndelivered(key, ids, batchId)` MUST route strictly to that recorded owner (never a replacement actor or `#latestRetired`), and host strips the 3rd arg before calling `store.markDelivered(args[0], args[1])` / `store.markUndelivered(args[0], args[1])`. `tell("store.deliverySettled", [batchId])` clears the registration.

#### Channel 2: `deps.*` (21 ops)
- `backgroundOnMessage`, `canAuthRetry`, `cleanArchive`, `coldAfresh`, `endJobs`, `held`, `idle`, `longChat`, `maxNudges`, `nextTs`, `ranIn`, `reassignCap`, `recheck`, `refillsAt`, `runtimeMissing`, `settled`, `spend`, `stopJobs`, `stoppedNotice`, `toolsUnreachable`, `untitled`
- `deps.reassignCap [key, thread, seq, ahead]` asks the host to switch accounts only when the user confirms the current
  queue notice for `key`, identified by `thread` and `seq`. `ahead` counts earlier waiters that can claim a slot on the
  source account, including those waiting for the whole pool on the same runtime. It is `-1` until the worker has
  restored the account and queue position.
  The host must reserve a slot on the new account before switching. Only `true` lets the worker retire the previous
  agent and resume the pending input on the new account. Neither `false` nor `null` authorizes a switch.
- When an optional dependency is absent, both hosts return `true` for `canAuthRetry` and `null` for all others.

#### Channel 3: `agent.*` (13 ops)
All `agent.*` RPCs pass `[handle, ...rest]`. Host resolves `handle` in the actor's handle map (or program-wide `handleOwners` for `agent.dispose` / `agent.steer` even after `forget`).
- **Host-handled cases (6)**: `busy`, `holding`, `background`, `mcpUrl`, `canCompact`, `dispose` (unregisters handle, unroutes, awaits `session.dispose()`).
- **Runtime `AgentSession` methods (7)**: `abort`, `backgroundTools`, `compact`, `lentExpired`, `prompt`, `signInExpired`, `steer`.

#### Channel 4: `node.*` + `"t"` (24 ops) & `node.words` (31 sub-keys)
- **Actor `node.*` + `"t"` (24)**:
  `node.canUpdateCodex`, `node.cardAsks`, `node.codexBefore`, `node.keepAsk`, `node.limitAfter`, `node.notice`, `node.open`, `node.outlived`, `node.pendingAndFormat`, `node.profileId`, `node.prompt`, `node.read`, `node.retune`, `node.saidLast`, `node.stateWrite`, `node.timed`, `node.told`, `node.toolsHeard`, `node.toolsUnheard`, `node.updateCodex`, `node.uuid`, `node.withChoices`, `node.words`, `t`
- **Frozen `node.words` keys (31)**:
  `BACKGROUND_STOPPED_WAITING`, `GO_ON_AFTER_AFRESH`, `GO_ON_AFTER_AUTH`, `GO_ON_AFTER_CODEX_UPDATE`, `GO_ON_AFTER_CONTINUE`, `GO_ON_AFTER_FAILED`, `GO_ON_AFTER_FAILOVER`, `GO_ON_AFTER_NETWORK`, `GO_ON_AFTER_OVERLOADED`, `GO_ON_AFTER_REFILL`, `GO_ON_AFTER_SPENT`, `GO_ON_AFTER_SWITCH`, `GO_ON_AFTER_UNANSWERED`, `NUDGE`, `RESUME_AFTER_RESTART`, `TOOLS_LOST`, `cannotStartWords`, `codexStillOld`, `codexTooOld`, `coded`, `compactFailed`, `compactFailedNotice`, `failureNotice`, `limitShownNotice`, `modelLimitOf`, `nameUntitled`, `quoted`, `runtimeLabel`, `shownLimitOf`, `silentProgress`, `waitOver`
- **Notice codes**: `node.notice` takes a 7th arg, the notice's `NoticeCode` (`client/i18n/notice-code.ts`) or null;
  the host keeps it only when valid whole (`station_ops::valid_code`). `node.words ["coded", <name>, ...args]` answers
  `{text, code}` for `cannotStartWords`, `codexStillOld`, `compactFailed`, `compactFailedNotice`, `failureNotice` and
  `limitShownNotice`. An error the host tells the program carries `code` beside `said: true`, and the program gives it
  back whole; its own open timeout carries `{"key": "station.notice.openTimedOut"}`. `{"codexUpdated"}` may carry
  `whyCode`. `deps.stoppedNotice [key, true]` answers `{text, code}` only when its second arg is `true`, and the words
  alone otherwise (the Pion station: null). The program marks a code `failed` exactly when the notice's text begins
  with `⚠️ `. Both sides of a version step keep working:
  - A new program on an old host (Node or Pion from before codes): `coded` fails with "no words named coded", and only
    then does the program ask `<name>` alone and post the words with no code (any other failure is the failure);
    `stoppedNotice` ignores the `true` and answers the words, which the program takes as before.
  - An old program on a new host: it asks `stoppedNotice [key]` without the flag and gets the words alone; it never asks
    `coded`; its `node.notice` has six args and keeps no code; an error it hands back `said: true` with no code (or
    none valid) keeps its words in the headline as before codes (`cannotStartWhy` with them quoted as its `why`). An old
    host ignores a new program's 7th `node.notice` arg.
- **Actor `tell` (7)**:
  `chat.standsAt`, `log`, `node.cancelOpen`, `node.tasks`, `node.working`, `store.deliverySettled`, `trace`
- **Post-forget cleanup allowlist (`CLEANUP_AFTER_FORGET_RPCS`)**:
  `store.markUndelivered`, `node.stateWrite`, `agent.dispose`, `agent.steer`.

### 3.2 Pseudo-Actor Outbound Whitelists

- **`#jobs` (`jobs_key`)**:
  - `node.*` (17): `append`, `endLeftBehind`, `follow`, `grace`, `inputIdle`, `isDir`, `keepClaims`, `lost`, `newJob`, `notify`, `pidAlive`, `pressure`, `readExit`, `recordedGroups`, `signal`, `spawn`, `tail`
  - `store.*` (10): `addJobNotice`, `forgetProcess`, `getJob`, `jobAtPort`, `jobByToken`, `jobEnded`, `jobsHeldFull`, `jobsUp`, `now`, `remoteQueueJobs` (Note: `jobEnded` also removes `args[0]` from host's `running` map immediately)
  - `tell` (2): `log`, `node.endGroup`
- **`#live` (`live_key`, `uncounted: true`)**:
  - bare RPC (4, **no** `node.` prefix): `locate`, `page`, `state`, `tailRead`
  - `tell` (11): `arm`, `begun`, `count`, `disarm`, `held`, `length`, `log`, `pending`, `told`, `unfollow`, `watching`
- **`#remote` (`remote_key`)**:
  - `node.*` (28): `ask`, `bringBack`, `closeRoom`, `cloudState`, `directory`, `diskLow`, `ensureIdentity`, `fileGet`, `filePut`, `jobJson`, `listStations`, `load`, `notify`, `remoteSandboxes`, `removeMirror`, `removeTask`, `resolve`, `roomInfo`, `sandboxes`, `seen`, `seenAt`, `stationFile`, `syncPacking`, `syncPut`, `tail`, `treeBytes`, `workspaceSize`, `written`
  - `store.*` (6): `getJob`, `getSession`, `jobNotices`, `jobsEnds`, `jobsUp`, `now`
  - `tell` (6): `log`, `trace`, `used`, `usedReady`, `writing`, `wrote`

---

## 4. Frozen Inbound Whitelists (Host → Worker)

### 4.1 Top-Level `post` Messages (33 total)
- **Actors-routed (9, `actors_line`)**: `answer`, `call`, `codexUpdated`, `db`, `drainCapQueue`, `due`, `event`, `routed`, `runtime`
- **Agents-routed (24, `Agents::told`)**:
  - Global/control (6): `attach`, `codexReplay`, `codexReplayed`, `freeze`, `ownReplay`, `wall`
  - Per-session (18): `aborting`, `ack`, `acpInject`, `acpOpened`, `acpPrompt`, `acpSession`, `begin`, `codexDrop`, `codexThread`, `detach`, `done`, `keep`, `orphans`, `renewed`, `route`, `signal`, `thaw`, `write`

### 4.2 `call` Methods (82 total)
- **Session Actor (39)**: `about`, `adopt`, `allowanceReset`, `cancelRetry`, `changed`, `cleanArchive`, `clear`, `close`, `compact`, `compactToCap`, `cutOffByRestart`, `declare`, `dispose`, `evict`, `flushed`, `goOn`, `goesOn`, `kick`, `need`, `notify`, `postedForTurn`, `postedNow`, `putAway`, `quotaRead`, `reassign`, `recover`, `release`, `retryFailed`, `runChanged`, `snapshot`, `stateForTurn`, `stop`, `stopFromSlack`, `suspend`, `takeRefill`, `takeWait`, `toolsAt`, `waitFor`, `warm`
- **`#jobs` (12)**: `claims`, `exited`, `memorySeen`, `noticeChanged`, `notified`, `queueOf`, `relaunch`, `screenAsked`, `screenHolder`, `shutdown`, `startId`, `stop`
  - `relaunch` with `[{ "processesAdopted": true }]` resumes the admission queue after the in-process host adopts recorded processes. Calls with no arguments still recover the processes and resume the queue.
- **`#live` (13)**: `carried`, `event`, `forget`, `moved`, `now`, `running`, `soon`, `subscribe`, `takePlans`, `takeTails`, `turnEnded`, `unsubscribe`, `usage`
- **`#remote` (18)**: `attached`, `budget`, `cancelRelief`, `changed`, `close`, `closeSession`, `expire`, `handle`, `listLocal`, `movePrepared`, `pushOut`, `recordUse`, `relieve`, `revoke`, `start`, `sweep`, `tool`, `writeSession`

---

## 5. Seven Frozen Architectural Invariants

### Invariant 1 — 5-in-1 Hosting Scope & Thin 11-Runtime Wire Drivers
- **Decision**: `--sessions` is the **single source of truth** for all 5 subsystems: **Actors**, **Agents** (6 live parsers: `parse_{claude,codex,cursor,pi,acp,dsh}`), **`#live`**, **`#jobs`**, and **`#remote`** (including `dirsync`).
- **Host boundary**: `pion/station-main` keeps only **thin 11-runtime wire drivers** (`station_drivers` + `whole_agents.pion`): spawning/killing `stillfail-runner`, formatting runtime CLI args/env/MCP config/stdin frames, account/profile selection, and driving the 5 JS SDK bridges (`{cursor,copilot,dsh,pi,sandbox}-bridge.mjs`).
- **Why**: In-process `routed` batch delivery (`agents.take(n, k)` → `Actors` + `#live`) avoids double JSON round-trips for streaming tokens, and `#jobs`/`#remote` share `admit` queues and `SessionDispatch` directly. Duplicate turn actors, parsers, and dirsync in `pion/station-main` are retired in `W3-A2`.

### Invariant 2 — Unified `<data>/run/handover.json` & Runner ACK Offsets (Deprecating `adopted-runners.db`)
- **Decision**: There is **one** canonical handover file: `<data>/run/handover.json` (`{ "sessions": Snapshot[] }`, the format of the Node host's `station/src/sessions/hub.ts`). The Pion host still reads and writes that format: a station's last release on Node hands over to it at any time, never back.
- Runner socket attachment, NDJSON parsing, and offset ACK (`ack` / `keepFrom`) belong **exclusively** to `--sessions` (`sessions_agents`). Host-side direct runner socket connections (`whole_daemon_runner.pion`) and `<data>/run/adopted-runners.db` are **deprecated** and removed in `W3-A2`.
- **One-time migration path for existing Pion-engine stations (zero silent output loss)**:
  - **Constraint**: Legacy Pion hosts commit runner output to `<data>/run/adopted-runners.db` *before* ACKing the runner, so already-ACKed output is no longer in the runner's ring buffer; furthermore, legacy `<data>/run/whole-handover.json` does **not** carry `Snapshot.agent` frozen parser state (`turn`/`live`). Directly attaching those live runners as if freshly frozen and deleting `adopted-runners.db` would lose `adoptedOutput` and desynchronize parser state.
  - **Frozen migration rule**:
    1. **Active turns during engine upgrade**: Either drain active turns cleanly before switching to `station_sessions_host`, **or** treat any live turn migrated from `whole-handover.json` as cut off via `cutOffByRestart` (`RESUME_AFTER_RESTART`), ending its legacy runner cleanly rather than attempting a lossy mid-turn parser handoff without `Snapshot.agent`.
    2. **`adopted-runners.db` retirement (W3-A2 final contract)**: In `W3-A2`, host-side `adopted-runners.db` creation and reads (`adoptedOutput`) are **retired**. During one-time upgrade from legacy `whole-handover.json`, active turns are cut off via `cutOffByRestart` and once all legacy runners have exited (`alive_legacy_runners == 0`), `<data>/run/adopted-runners.db`, `-wal`, and `-shm` are best-effort unlinked (and `whole-handover.json` is unlinked once `takeUp` commits). Steady-state Pion stations never create or read `adopted-runners.db`.
    3. **Steady-state handover (`Pion → Pion`, and `Node → Pion` from the last release on Node)**: Once on `<data>/run/handover.json`, every host executes the same `freeze → snapshot → detach → adopt` lifecycle through the `--sessions` worker (Node ran it as a child process, Pion runs it in-process) and uses one `handover.json` schema (including per-runtime driver snapshots such as Codex's shared-host `CodexSnapshot` `{ runtime: "codex", threadId, profile, busy, turnId, live, host: { runner, signature, nextId, ready, key } }` and single-process `{ runtime, id, runner, turn, live }` snapshots).

### Invariant 3 — In-Process Hosting in `stillfail-station-pion` & the CLI Mode Node Had
- **Pion station (`stillfail-station-pion`)**: embeds `reader_sessions::SessionsApp` directly in-process via `InProcessSessionsTransport` (`HostTransport.on_direct_frame` + `SessionsApp::heard_json` / `told_agent_json`), removing the child process, OS pipes, `WireSink`, and `SaidParser` line framing while retaining the JSON-RPC message envelopes of the `--sessions` CLI, which `stillfail-pion` still serves.
- **Node station (`station/src/`, deleted)**: spawned the sibling `stillfail-pion --sessions 1 --data <dir> --sep <sep>` CLI entrypoint over stdio (`HostTransport::live()` with `on_direct_frame: None`) during cutover, resolved via `STILLFAIL_PION_READER` > sibling > `_build` with `--version` `modes:sessions` probe.
- **Handshake**: both modes emit `{"ready":true}` as the initial frame (without `active`/`seen`).
- **Direct in-process contract differences**:
  1. Agents `lines` frames emitted via `say_agent_frame` keep `"bytes"` on `head` alongside the separate `body: Option[Bytes]` (unlike `SaidParser`, which stripped `"bytes"` on the stdio path); `AgentsHost::on_frame` reads `at` and `body` directly and ignores `"bytes"`.
  2. `SessionsApp::heard_json` receives pre-constructed `base_codec::Json` directly in-process without passing through the CLI stdin `parse_json_strict` / lone-surrogate rejection step.

### Invariant 4 — Worker Crash Recovery Semantics
- **Decision**: **Fail-stop with exit code `70` (`EX_SOFTWARE`)** on unexpected `--sessions` exit (whenever `!host.closing`), matching Node `ActorsProgram.#lost` (`station/src/sessions/mb-actor.ts:133-141`).
- **Why fail-stop over in-place worker restart**:
  - Actor serial queues, turn epochs, provisional delivery batches, `#jobs` admission queues, `#live` subscriptions, and `#remote` sync lanes live inside `--sessions`. Respawning `--sessions` inside a live host leaves stale `handleOwners`/`stateWriteOwners`, orphaned `/mcp` requests, and split-brain SQLite `turns.running` state.
  - Exiting `70` triggers immediate clean restart by the launcher (`pion/launcher/launcher/src/lifecycle.pion`), which runs `takeUp`/`recover` to re-adopt live `stillfail-runner` processes via `replayOwn`/`codexReplay` and reconcile SQLite cleanly.
- **Prerequisite dependency (`G6` Launcher circuit-breaker)**:
  - **Note**: Handled by the circuit breaker in `pion/launcher/launcher/src/breaker.pion` (`K=3 / 5min` hysteresis).
- **Pion host pre-exit teardown requirements** (stricter than Node's `ActorsProgram.#lost`, which immediately invoked `process.exit(70)`):
  1. Reject all in-flight host `call` waiters with `"sessions worker exited"`.
  2. Fail pending `/mcp` `stateForTurn` HTTP requests with `503` (never return `200`).
  3. Close the host's SQLite handle cleanly if not inside an active transaction.
  4. **Do not** kill live `stillfail-runner` processes so the restarted station adopts them.

### Invariant 5 — Dual SQLite Writers, Write-Barrier Alignment & `--shell-dir`
- **Dual SQLite writers (`busy_timeout` parity)**:
  - Both Host (`station_store`) and `--sessions` (`actor_store.pion`) open `<data>/stillfail.db` in WAL mode and execute every write transaction via `BEGIN IMMEDIATE` (`sql_db::Db::tx_err`).
  - Actual `PRAGMA busy_timeout` values:
    - **Host**: **`5000` ms** (`station/src/store/store.ts:866`, `pion/station-main/packages/station_store/src/schema.pion:1438`).
    - **`--sessions` CLI (`hub_gen.pion`)**: **`30000` ms** (`pion/station/packages/sessions_core/src/hub_gen.pion`), the full 30 s write-lock tolerance it gave the Node host.
    - **Pion in-process (`InProcessSessionsTransport::new_live`)**: clamped to **`200` ms** inside `HostTransport.attach_db` (`pion/station-main/packages/station_sessions_host/src/transport.pion`), paired with bounded exponential-backoff retry on `SQLITE_BUSY`/`SQLITE_LOCKED` in `sessions_actors` (`actor_base.pion`) so an in-process SQLite contention event never stalls the single-threaded daemon loop for 30 s.
  - Local writes in `actor_store.pion` emit `{"changes":[...]}` so the host pushes `/events` SSE updates without polling.
- **Write-barrier alignment**:
  - Host MUST complete `open_primary_after_predecessor_gone` (and any `before_store` replica restore) **before** sending `{"db": "<data>/stillfail.db"}` to `--sessions`.
  - Prior to handover completion, Host MUST NOT send a file DB path to `--sessions` (either defer spawning `--sessions` until primary DB is open, or keep `db: null` until primary DB opens).
  - On `{"db": place}` rotation, `sessions_core::rotate_hub_gen` synchronously seals the previous `HubGen`, closes its SQLite handle, and attaches the new DB path.
- **`--shell-dir` current state & W2-B1 evaluation**:
  - **Current code**: `reader_sessions.pion:407` hardcodes `let shell_dir = data_dir + "/shell"` (`stillfail-pion --sessions 1 --data <dir> --sep <sep>` does **not** currently accept `--shell-dir`), whereas Pion host `daemon_core.pion:1957` uses `<data>/run/shell` (already disjoint from `<data>/shell`).
  - **Potential contention**: `whole_daemon_replica.pion:1346` also passes `<data>/shell` to `--internal-replica-chat`. During `W2-B1`, evaluate whether adding an optional `--shell-dir <dir>` flag to `--sessions` (defaulting to `<data>/shell`, as now) is warranted to isolate `--sessions` from `--internal-replica-chat`, or whether moving `--internal-replica-chat` to its own subdir is simpler.

### Invariant 6 — `/mcp` Callbacks (`node.stateWrite`) Deadline, Idempotency & Dual-Host Alignment
- **Call chain**: `/mcp` (`chat_state` / `chat_post`) → `actor.stateForTurn(turnId, state, token)` → `--sessions` actor queue → `rpc_direct_k("node.stateWrite", [turnId, state, token])` → Host `BEGIN IMMEDIATE` with `PRAGMA busy_timeout = 0` → `answer` → `--sessions` records `declared` → `returned`.
- **Dual-host scope**:
  - The Node host (`station/src/sessions/conversations.ts`, deleted) retried `StateWriteBusy` (`SQLITE_BUSY`/`SQLITE_LOCKED` = 5/6) with unbounded exponential backoff (`10 ms → 250 ms`) without a hard deadline.
  - The **30 s end-to-end deadline** below is a **Pion host hardening requirement** for `station_sessions_host`. The Node host had none.
- **Mandatory Commit-Boundary Idempotency Rule**:
  - **The 30 s deadline applies ONLY before the host's SQLite transaction commits.**
  - **Once the host's SQLite `COMMIT` succeeds inside `node.stateWrite`, the host MUST answer `node.stateWrite` with success and return HTTP `200 OK` to `/mcp` — NEVER `503`.** Returning `503` after a committed write would cause the agent to retry against an already-`declared` turn and fail with a duplicate/stale-turn error.
- **Pre-commit timeout / disconnect degradation**:
  1. If the 30 s deadline expires or the HTTP client disconnects **before** `node.stateWrite` begins its SQLite `COMMIT`, Host marks `token` expired and removes it from `stateWriteOwners` / `#records`.
  2. Any late `node.stateWrite` RPC arriving for an expired token is answered with `{ error: { message: "stateWrite timed out", timedOut: true } }` so `--sessions` does not record an uncommitted turn state.
  3. Host responds to `/mcp` with HTTP `503 Service Unavailable` (retryable MCP error), never a silent `200 OK`.
  4. In-flight `node.stateWrite` for a concurrently closed actor still routes strictly by `token` (`CLEANUP_AFTER_FORGET_RPCS`) so committed DB state and actor state remain atomic.

### Invariant 7 — In-Process Transport & Windows / macOS Platform Checklist
- **In-process transport (`pion/station-main`)**:
  - `InProcessSessionsTransport` drives `reader_sessions::SessionsApp` directly in-process via `HostTransport.on_direct_frame` and `SessionsApp::heard_json` / `told_agent_json`, bypassing OS pipes, `WireSink`, `SaidParser`, and `STDIN_BEHIND`/`STDIN_MOST` pipe backpressure while keeping the JSON-RPC envelopes of the `--sessions` CLI intact.
  - Any unhandled effect runtime defect sets `host.flags.failed`; `InProcessSessionsTransport::drain` closes the app and fires `on_exit(70)` (Invariant 4 fail-stop).
  - The Node host (`station/src/read/mb-reader.ts`, deleted) held its stdio `--sessions` child process to `STDIN_BEHIND = 8 MiB` / `STDIN_MOST = 64 MiB` backpressure. The CLI itself still queues at most `STH_STDIN_MOST = 16 MiB` of stdin (`station_host.h`).
- **Windows checklist**:
  - Runner IPC uses named pipes (`\\.\pipe\...`), opened by `sessions_agents` through `libstillfail_shell.a`.
  - Set `leave: true` on `{"detach": n, "leave": true}` (`runnerSaysLeave = true` on Windows because named pipes lack half-close EOF).
  - Pass `sep = "\\"` to `InProcessSessionsTransport` (and `--sep "\\"` to the `--sessions` CLI).
- **macOS checklist**:
  - Route `#remote` `node.directory` and protected-folder checks (`~/Desktop`, `~/Documents`, `~/Downloads`) through `station_ops` Places / still.fail Helper (never raw blocking `stat` on TCC-protected directories).
  - `#live` `arm`/`disarm` uses `station_sys` `fs.watch` (CoreServices `FSEvents` on macOS), re-arming on `rename` and falling back to `<path>.zst` when packed.

---

## 6. Transport Architecture (`InProcessSessionsTransport` & `MemHostTransport`)

`pion/station/packages/reader_sessions/src/reader_sessions.pion` exposes:
- `SessionsApp::new_with(host, sep, store_db_provider, fmt_num)` + `heard_json(said)` / `told_agent_json(said)` (direct in-process entrypoints)
- `run_sessions_with_host(host : sessions_core::SessionHost, sep : String) -> Int` (stdio wrapper of the `--sessions` CLI)
- `sessions_core::MemHostTransport` (`sessions_core/src/host.pion`)

`station_sessions_host` in `pion/station-main` defines `WorkerTransport` (`post_actor`, `post_agent`, `set_on_frame`, `set_on_exit`, `is_closed`, `close`, `kill`) driven by `InProcessSessionsTransport`:
1. **`InProcessSessionsTransport::new_live`** (production): drives `reader_sessions::SessionsApp` directly in-process over `EdgeMuxHub` `shell_call`, `host_shim` clocks/sync, and `sql_db::Db::attach` (clamped `<= 200 ms`), triggering `on_exit(70)` on `host.flags.failed`.
2. **`InProcessSessionsTransport::new_with` + `MemHostTransport`** (unit tests): drives `reader_sessions::SessionsApp` directly in-process with virtual clock (`now`/`wall`) and zero OS pipes.

### Host Subsystems Scope
1. `WorkerTransport` + `InProcessSessionsTransport` (direct `SaidFrame` delivery via `on_direct_frame`, typed `InMsg::Actor` / `InMsg::Agent` ingress, re-entrancy-safe `drain` with 512-round cap and `host.flags.failed` -> `exit(70)` fail-stop).
2. `ActorsHost` (`ActorsProgram` + `ActorShell` equivalent):
   - 9 Actors-routed `post`s, 39 Actor `call`s, `Mirror` sync, `handleOwners`, `stateWriteOwners`, `provisionalDeliveries`, `CLEANUP_AFTER_FORGET_RPCS`, 30 s `/mcp` pre-commit deadline & `StateWriteBusy` retry.
   - Dispatch tables for all 26 `store.*`, 21 `deps.*`, 13 `agent.*`, 24 `node.*`+`"t"`, 31 `node.words`, and 7 Actor `tell`s.
   - `{"changes":[...]}` SSE bridge + `{"after":id,"ms":ms[,"on":key]}` / `{"cancel":id}` timer bridge.
3. `AgentsHost` + `HostedProcess`:
   - 24 Agents-routed `post`s and 9 outbound frames (including binary `lines` body slicing via `at`), `routed` batch handoff to `ActorsHost`.
4. `LiveHost` (`#live` `ProgramShell`, `uncounted: true`):
   - 13 `call`s, 4 bare RPCs (`locate`, `page`, `state`, `tailRead`), 11 `tell`s, `station_sys` `fs.watch` `arm`/`disarm` with `.zst` fallback.
5. Unified `<data>/run/handover.json` write/read + legacy `whole-handover.json` / `adopted-runners.db` safe migration helper (retaining `adopted-runners.db` until all legacy-adopted runners exit).

### Track `W2-B2` Scope (`#jobs` + `#remote`)
1. `JobsHost` (`#jobs` `ProgramShell`):
   - 12 `call`s, 17 `node.*` RPCs, 10 `store.*` RPCs (with immediate `running.delete` on `jobEnded`), 2 `tell`s (`log`, `node.endGroup`), process-group `spawn`/`signal`/`grace`/`recordedGroups`/`keepClaims`.
2. `RemoteHost` (`#remote` `ProgramShell`):
   - 18 `call`s, 28 `node.*` RPCs, 6 `store.*` RPCs, 6 `tell`s (`log`, `trace`, `used`, `usedReady`, `writing`, `wrote`).
   - `sync.put` landing file (`<landing>/<id>.zst`, `O_NOFOLLOW`, `0600`, capped at `PACKED`) and `node.syncPacking`/`node.syncPut` bulk queue integration (replacing the removed `W2-D` dirsync track).
   - `writing`/`wrote` manifest write barriers and `bringBack` artifact download path.
