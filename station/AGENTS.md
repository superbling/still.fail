# Working on the station (for agents)

The station is the Pion one (`pion/station-host/`, on `pion/station-main/`'s and `pion/station/`'s packages, each with its rules beside it). `station/` holds what it runs with (its agents' scripts and skills in `assets/`, its native parts in `native/`), what it is held by (`test/`, `side/`) and its images (`docker/`, `l4es/`). The rules here are the station's as people, apps and other stations meet it, whichever source keeps them.

Narrower rules:

- `station/docker/AGENTS.md`: Docker
- `station/native/helper/AGENTS.md`, `station/native/rescue/AGENTS.md`: the Mac's Helper, the rescue daemon

## Its shape

- A release holds no TypeScript station (`scripts/station-bundle.sh` refuses a `main.js`): only its agents' scripts and skills (`station/assets`, `pnpm run build`) on Node (`NODE_VERSION`), the reader/builder (`stillfail-pion`, `pion/station`), the Pion station (`stillfail-station-pion`: `pion/station-host` on every platform; the one station the launcher starts, whatever `STILLFAIL_STATION_ENGINE` or `config.json` `"engine"` names; run once its `--version` probe passes, else `pion-last-good`, else none until the launcher heals itself), launcher, runner, Helper.
- Nothing goes back to the Node station's place, and no code names a path there (`scripts/station-support-apart.ts`); its comments may (the root `AGENTS.md`).
- Processes:
  - Launcher (`pion/launcher`) owns the pid, data-dir lock, ports; it starts the next station, then stops the old.
  - Runner (`pion/runner`) hosts each agent so turns survive restarts; unowned runners end.
  - Windows has no OOM killer (whoever asks when commit runs out fails, the station too): each job object (a job's, an agent's, a terminal's) carries the same memory fence. The runner and Pion station share `pion/station/packages/host_shim/native/job_memory_fence.h`.
  - The mesh front (`stillfail-pion --builder mesh`) keeps iroh's endpoint over handovers (`pion/launcher/launcher/src/unix.pion`, `pion/station-host/host_mesh/src/front_link.pion`); one of an older generation, or one that is not `stillfail-pion`, is replaced once (`pion/launcher/launcher/src/renew.pion`).
  - `pion/launcher/launcher/src/lifecycle.pion` restarts a station silent on `--launcher-heartbeat` or a dead front, and retries a given-up front later. A station that says it is alive but whose `<data>/run/health.json` says it is off its own endpoint (`frontAttached: false` or `front: "reconnecting"`) while the machine is in a workspace gets the front restarted or a handover, with a doubling floor (`watch_mesh`); the cloud's word does not count (the presence socket opens only after the endpoint binds), nor a peer's failed probe or `relayConflict`, being another station's. So `frontAttached` must fall when a mesh run ends. The launcher runs the updater when the station cannot (`--launcher-installer`, `run.pion`; Windows: a scheduled task).
  - Native parts are prebuilt (`scripts/native.ts`): any edit, a comment too, rebuilds them everywhere, so change them only for function.
- Helper UI (`station/native/helper`) uses still.fail's design (`web/ui/src/palette.ts`, corners, capsule buttons, `s.` mark), not system controls; its macOS 27.3 guide panel, Comma's UI.
- The mesh's base (its wire and door) stays independent of still.fail admission and routes (`scripts/mesh-base.ts`).

## Its data

- State is one SQLite file, `stillfail.db`, with one writer (`pion/station-host/AGENTS.md`). Two processes open it during a handover: each connection sets a busy timeout, each writing transaction starts `BEGIN IMMEDIATE` (`pion/station/packages/sql_db`).
- Station reads carry no UI words (the core's: `pion/client-core/packages/present/src/history.pion` `hi_worded`, its authors' names, local pages, `station.files.*` refusals, `inScript`); only station notices and Comma messages do.
- Every read uses an index and a limit; a new read gets a journey of the scale gate (`station/test/scale-reads.test.ts`, or a reason in its `NOT_MEASURED`): what it runs and touches at three times the station is held to what it answers, its tables only fall (`scripts/scale-gate.ts`). A new index is made in the background (`pion/station-host/host_sessions/src/read_index_builder.pion`); bound reads another way until then.
- Threads are append-only (edits append, Slack deletes ignored, readers merge; upload fixes bump attachment rev). Migrations go forward only; changes push on `GET /events`.
- A Comma Task index's chats-only build reads only the chats the store's changes name (`CommaBridge::nudge_rows`), so a write that changes what `outflowChats` says of a chat must tell a change naming its chat or session; one that tells none waits for the hourly whole build. Its build for spending reads only the station that spent (here a store `usage` change, another station's `comma.changed` `usage`, said beside keys so a station from before reads nothing), so a write changing what `outflowUsage` says must tell `usage`.
- No per-person or per-chat permission inside a workspace: every member and agent reads every chat (private too); agents share one OS user and database. Only workspaces are isolated. Never propose or build per-chat visibility: it is by design unless the owner changes it.

## Core invariants

- Keep chats with context (including machine imports before the first station turn) queued on their account at its concurrency cap, since switching loses the prompt cache. Resume there when a slot opens unless the person chooses an eligible alternative from the current queue notice.
- Subagents never speak in a chat; agent plain text is never forwarded; turns end with a state; bug-report replies never reach agents by themselves.
- Workspace `MEMORY.md` and team skills sync to all stations by `--builder memory` 3-way merges. Each person's devices carry presets and starred models.
- Relays: kept on stations, added by agents without approval after a probe; disabled ones apply to stations too.
- A system card (login, vault, password, phone, rig, sign-in, plugin install) waits only while its request waits on this station (`pion/station-host/host_sessions/src/system_cards.pion`); the rest are closed: quietly once the station has taken up what the process before left (no chat woken for what was left), their agent told as a chat is handed in or later; a pending request ends at its own deadline timer, armed after that start, not only as it is read (no sweep); internal letters and routine notices (including session origins and creation) leave sidebar preview, order and unread unchanged; a login's end told another station is told again until taken, and that station's cards asked of it as it is heard from. Why: cards whose request was gone kept their chats' dots on for ever.
- Rigs run tasks only under owner-signed grants; a whole station becomes a rig by its adder or a workspace owner/admin, who then owns it, and only that owner makes it whole again (`pion/station-main/packages/station_rig`).
- Pinned locks are released only by `disable` or the local CLI, follow fork choice, enforce moved-workspace build floors (`pion/station-host/host_mesh/AGENTS.md`).
- Heavy work goes to L4ES task sandboxes via `station_task`; no station or agent runs in a task sandbox.

## Screens

- One view drives a screen; any number watch. Taking control (控制 / 接管, `taken`) makes every other driver (the person's other devices too) watch, told who took it; reconnects and resizes never take it.
- Agent input waits while a person drives; both sides are told.

## Terminals

- Member terminals run under `stillfail-runner --pty` (`term-…`, metadata in `<data>/run/terminals/`), adopted across restarts apart from agent runners.
- Members not read-only type (exclusive with 接管); read-only ones watch; each workspace sees its own. A new viewer gets the libghostty-vt screen (`stillfail-runner` `screen`), then live output.
- Terminals are offered on every station, stable and beta (overview `features` includes `terminal`); none on rigs yet.

## Devices (设备)

- Devices: USB, network, serial, AirPlay, or Android TV devices on a station, or a member's phone lent by its app. One list (`device_list`), one request flow (`device_use`), plus `device_control` for AirPlay and Android TV actions (Android TV multiplexes HTTP control and isolated ADB on the same forwarded port). A chat gets a `127.0.0.1` port for its processes alone, tunneled over the mesh.
- A whole station's devices need no grant (all workspace chats share it); ones needing owner approval attach to a rig.

## Tests

- Typecheck `pnpm exec tsgo --noEmit`; one file: `node ../scripts/native.ts run mesh runner archive-rs launcher pion-reader cli -- node --import ./test/setup-env.mjs --test test/<file>.test.ts` (`cli`: each job's `stillfail-job`, `STILLFAIL_CLI`) (all: `pnpm test`). What takes real time (processes, signals, sockets) goes in `station/side/` (`scripts/side.sh`).
- CI runs `station/test/` on Linux, sliced (`scripts/check.sh`, `station-tests`). Tests pass on Linux and macOS or skip naming what is missing, but a missing reader fails in CI (`station/test/prereq.ts`, held by `scripts/reader-skips.ts`).
- The fakes, fixtures and golden files of `station/test/` are other tests' too (`pion/station-host/tests/`, `pion/rules/test/`, `cloud/test/`, `e2e/`, `*_test.pion` files that read them): look for who reads one before it is changed or taken away.
