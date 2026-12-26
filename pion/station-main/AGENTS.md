# Working in `pion/station-main` (for agents)

Standalone sibling Pion workspace (`pion.toml`) holding the 23 shared station domain packages linked by `pion/station-host` (which releases ship on every platform as `stillfail-station-pion`, `scripts/native.ts` `station-pion`) and `pion/station-test-harness`. The legacy `station_main`, `station_pool`, `station_whole`, `station_api`, `station_browser`, `station_screens`, and `station_passwords` packages were deleted after all 5 platforms moved to `pion/station-host`. It is kept apart from `pion/station/` (`stillfail-pion` reader/worker) so changes here never invalidate the `pion-reader` native cache key.

## Boundaries

- Reuse `pion/station/TOOLCHAIN` and `pion/station/scripts/ensure-pionc.sh`. Never add a second toolchain pin.
- Depend only on shared packages from `pion/station/packages/`, `pion/rules/packages/`, and `pion/base/packages/base_codec`. Never depend on `pion/client-core/`, `pion/app/`, or UI packages.
- `stillfail-station-pion --version` advertises a role or CLI command (`roles:` / `commands:`) only after its implementation and verification gates have landed.
- `--version` prints one line of exactly 4 whitespace-separated tokens: `stillfail-station-pion <version> roles:a,b commands:c,d`. No spaces after the colons. Empty lists are `roles:` and `commands:`.

### Static invariants (`scripts/check.sh`, `scripts/mesh-base.ts`)

- No polling timer without a `timer:` reason on the line or the line before it.
- Business code spawns child processes through the `station_sys` process-spawning primitive and never invokes `"proc.run"` directly. Mark any required blocking `shell_sync*` / `shell_call_wait` call with `sync:` and a reason.
- No raw SQLite transaction SQL (`BEGIN`/`COMMIT`/`ROLLBACK`/`SAVEPOINT`/`RELEASE`) outside `pion/station/packages/sql_db/`.
- Every listener stays local (`"127.0.0.1"`, `"::1"`, `"localhost"`, `unix_listen`, `tcp_listen_fd`, or `{ "fd": ... }`), and no tunnel names appear in station code.
- The mesh base packages (`mesh_wire`, `mesh_door`, `mesh_accept`) import no station-domain packages and do not mention `still.fail` in code.
- A Chinese, Japanese or Korean literal in a production source stands in `scripts/pion-station-words.allow` (which only falls) or carries `// non-ui: <reason>` (`node scripts/i18n-words.ts --target pion-station`).

### Production file names and test hooks

`scripts/pion-station-hygiene.mjs` checks production files in `pion/station-main/` and `pion/station/` against `hygiene-exceptions.json`:

- No wave/patch/part file names (`w7_…`, `wave_…`, `…_patch`, `…_part2`, `…_extra.pion`). Listed ones may only be deleted.
- No `selftest`, `smoke_`, `in_memory` or `mem_*port` fns in production code (use `*_test.pion`). Listed counts only fall.
- `--update-ratchet` drops obsolete entries; new exceptions (outside git-proven renames/extractions sharing source budget) and raises fail.

Review and PR rules:

- Small byte, string and JSON helpers (`ascii_lower`, `trim_ascii`, `str_contains`, `json_str_field`, …) come from `packages/station_common`. Never write a private copy; delete the copies you touch.
- Reuse Pion standard library primitives for platform IO. Do not add C code for filesystem operations.
- Review treats bloat, duplicated helpers, and old code left beside its replacement as P0 blockers. After 4 review rounds that still find new P0/P1s, stop and change the design rather than patch again.

## Packages

### `packages/station_sys`

Set the shared `World` once before filesystem access in each entry point and test. `station_sys::set_world(w)` forwards to `host_shim::set_world(w)`.

- Non-recursive, single-file `fs.watch` (`FsChangeKind::Rename`, `Change`, `Overflow`, `Error`). macOS watches by path (CoreServices `FSEvents`), Linux by inode (`inotify`), Windows with `ReadDirectoryChangesW`.
- Async child process manager:
  - `PROC_EXPLICIT_ENV`; `ChildProcess::kill` signals through the handle, with no PID-reuse window.
  - Windows `STS_PROC_NEW_PGID` creates processes `CREATE_SUSPENDED`, assigns a Job Object without `KILL_ON_JOB_CLOSE` before `ResumeThread` (fail-closed), and ends the whole process tree non-blockingly with `TerminateJobObject`.
- Signals, `process_usage`, `sts_exec_replace`, `sts_resolve_host_for_tunnel`, machine/OS/PSI (C11 in `station_sys.c`).
- Keep the stream table lock separate from each file lock. Close removes the handle from use immediately. The last borrower closes the file outside the table lock.
  - POSIX: `O_NONBLOCK` + `S_ISREG` guard against FIFOs, `O_NOFOLLOW` on `.part` writes.
  - Windows: `FILE_TYPE_DISK` + `FILE_FLAG_OPEN_REPARSE_POINT` + `FileAttributeTagInfo` reject name-surrogate reparse points (`ReparseTag & 0x20000000`) on every write/sync path, while OneDrive/Dedup files stay allowed.
  - Directory reads return `-4` (`EISDIR`) on POSIX and Windows.
  - Error codes: `-1` IO, `-2` ENOENT, `-3` EACCES, `-4` EISDIR, `-5` non-regular/symlink/name-surrogate reparse point, `-6` overflow/EINVAL, `-7` EEXIST, `-8` unsupported/cross-volume.
- Keep the directory handle open for every operation below a root. Check regular files and public read permissions on the open file. Keep clone timestamps at nanosecond precision and create copy destinations exclusively.
- Bounded-queue close contract:
  - `sts_proc_close` detaches teardown and returns at once, even when `sth_push_sys_bounded` is full.
  - Each reader thread parked in `sth_push_sys_bounded` may still surface at most one in-flight data frame for the closed `event_id`, plus frames queued before the close. Callers must discard frames for closed `event_id`s.
  - Shutdown is complete once `sth_wait` is drained until `sts_active_workers() == 0` and `sth_wait(0) == NULL`.
  - Terminate children meant to exit with the station through `sts_proc_kill_handle` before `close`. A background child left alive after `close` keeps only a silent reaper (`closing == 1`, no events), not counted in `sts_active_workers()`.

### Transport, store and platform

- `packages/station_http`: the async `HttpClient` over `builders_core::ShellMux`, and the readers of the shell's WebSocket answers. It serves nothing: station-host's doors are its `host_http`'s.
- `packages/station_ops`: `config.json` as it is read; files and paths; build-time generated `i18n` catalog (`scripts/gen-i18n.mjs`) and notice codes (`notice_code`: what a station notice stores in `entries.notice` and sends as `noticeCode`); version; `health`/`disk`/`pressure`/`previous`; platform helpers; loopback `/healthz` + `/admin` redirect.
- `packages/station_store`: forward-only SQLite primary writer and idempotent schema migration core over `sql_db` / `station_conv`: `schema`, `store`, `conversations`, `archive`, `card_outbox` (CHECK widened per kind, AFTER DELETE done trigger), `jobs_store`, `handover`, `plugin_identity` (members' claims of plugins' external users), `chat_shares` (store.ts' chats shared with other workspaces), `timed`, `read_indexes` (the read indexes store.ts installs as the store opens, shared by station-host's store open) (SQLite integration harnesses live in `pion/station-test-harness/`).
- `packages/station_rules_bridge`: native `libcrux` adapters for `lock::Crypto` and `vault::Crypto` (Ed25519, WebAuthn DER P-256), and a lossless `form::Json`↔`base_codec::Json` bridge over `pion/rules/packages/*`.
- `packages/station_cloud`: cloud control-plane client: `key`, `state`, `provider`, bounded `presence` WS, `log_keep`, `lock_bodies`, `signed`, `vault_lock`, `joinWorkspace`.
- `packages/mesh_wire`, `packages/mesh_door`, `packages/mesh_accept`: isolated mesh base (no station-domain imports, enforced by `scripts/mesh-base.ts`): length-framed stream wire codecs, Unix `front.sock` / direct iroh door protocol, stream acceptance.
- `packages/station_mesh`: what station-host's `host_mesh` runs the mesh by: `alpns`, `hub` (Monoid Hub control frames, settings, cursor and mailbox), `hub_stream_frame` and `hub_link` (shared binary protocol and link machine), `lan` addresses, `peer` (the envelope of an ask between stations), `peer_http`, `relays` (Ed25519 interop), `serve` (a lock's refusals), `sync`, `ways`.
- `packages/station_jobs`: background `jobs` (lifecycle, persistence, notices); the bounds of remote station tasks (`remote`, `remote_pool`); directory walk (`walk`); machine load and pressure (`load`); the bounds and choices of disk, cache and repo upkeep (`upkeep*`; station-host's `host_upkeep` does it).

### Station domains

- `packages/station_vault`: the vault's store and routes, a grant's rules (`incoming`), an injecting proxy's reading and rewriting of a request (`proxy`), an SSH agent's keys, frames and signatures (`ssh_agent`) and `scrub` (output redactor). The proxy's and the agent's sockets are station-host's `host_vault`'s.
- `packages/station_rig`: rig grant and revocation policy (`grants`, `role` checks, workspace-scoped authorization over `pion/rules/packages/{form,lock,role}`), the adds and requests a rig keeps, and its command log.
- `packages/station_hooks_tui`: native replacements for the 3 station `.mjs` helpers: `mcp` stdio JSON-RPC bridge, `repo_rules_hook` AGENTS.md/CLAUDE.md injector, `subagent_hook` guard, `tui_session` interactive driver.
- `packages/station_cli`: the 9 station CLI subcommands: `id`, `status`, `lock`, `channel`, `enroll`, `update` (Ed25519 `update_signed`, `SFDELTA1`), `heap`, `admin`, `worktree` (CoW `--detach`/`-b`/`-B`/checkout). Production wiring must supply:
  - a CSPRNG, verbatim-symlink `copy_dir`, and `run_git` (through `station_sys::proc_spawn`, stripping repo-pinning `GIT_*` env vars);
  - `same_cloneable_volume` / `clone_file` / `clone_tree`;
  - for `admin`: bundled Mozilla WebPKI roots (`client/shell/src/tls.rs` `webpki-roots`) plus explicit `ca_pem` TLS.
- `packages/station_tools`: MCP tool catalog, `station_tool` lazy-schema dispatch, `SPEAKS` / tool budget, and control-plane-managed MCP server config (`managed: true`, `auth: "station_ed25519"`, `authScope`, protected from local `PUT /mcp-servers`).
- `packages/station_connects`: what station-host's `host_connects` reads and writes a platform's messages by:
  - Slack, WeChat and Telegram messages, media and cards.
  - Feishu: `FeishuThreadsState` (what was taken of each chat, and what a catch-up holds back), message parsing and posts.
  - Cloud-Channel (`packages/station_connects/src/cloud_channel.pion`): the text, sender and thread key of a `channel_inbound`, and the `cmft_turn_usage` / `cmft_draft` payloads. station-host keeps the rest: a thread key is the session `channel:<thread_key>` (`channel:c:<connect_id>:<thread_key>` on `/v1/connect`), `cloud_channel_inbound` drops a message given twice, and a usage report its socket refused is kept, bounded, and sent again under the same `id`. The `/v1/station` managed cloud-channel path is Pion-station-only (gated by `ProviderSpec.control_plane && unlocked` plus explicit local opt-in `STILLFAIL_MANAGED_PROFILES=1` or `"managedProfiles": true`).
- `packages/station_replica`: chat replica backup/restore (`SFB1` binary framing, rendezvous placement, S3), what a station-to-station move keeps and when it goes, and the records of a workspace's share (memory/skills/presets 3-way merge via `pion/station/packages/memory`).
- `packages/station_devices`: interactive CLI `logins` VT100 flow, and the rules, credentials and tools of USB, network, AirPlay and Android TV `devices`.
- `packages/station_sessions`: which ended turns go on by themselves (`actor`), model-tier/fallback selection (`config_models`), skill discovery and invocation parsing (`skills`, `skill_invocations`).
- `packages/station_drivers`: the 12 coding-agent runtime drivers, `instructions`, `migrations`, `providers`, `accounts` with workspace profile isolation, `runner` adoption. A `served` source (Portato, `providers.pion`) is listed with its endpoints, runtimes, share refusal and check rule. Production wiring must inject an OS CSPRNG `next_uuid` through `OpenOptions::new`.

### `packages/station_sessions_host`

In-process sessions host driving `reader_sessions::SessionsApp` directly inside `stillfail-station-pion` (no `stillfail-pion --sessions` child process). It is the default and only runtime path for sessions (fail-fast on `STILLFAIL_PION_SESSIONS_HOST=0`).

- Transport: `InProcessSessionsTransport` (in-process `reader_sessions::SessionsApp` over `EdgeMuxHub` `shell_call`, `host_shim` clocks/sync, and `sql_db::Db::attach`) passes frames with no stdout/stdin line framing (`on_direct_frame` / `heard_json` / `told_agent_json`, a re-entrancy-safe `drain`), while keeping the JSON-RPC message envelopes of the `--sessions` CLI, which `stillfail-pion` still serves.
- Hosts, all async and callback-replied:
  - `ActorsHost`/`ProgramShell` (`actors_types.pion`, `actors_host.pion`): the timers, and which program an ask goes to.
  - `#live`: `LiveHost`/`LiveFsWatchHub`.
  - `#jobs`: `JobsHost` with generation-guarded `running` tracking, `running` removed at once on `store.jobEnded`, and `grace`/`endLeftBehind` running snapshots.
  - `#remote`: `RemoteHost` (`remote_landing.pion`, `remote_host.pion`, the landing root's `landing_dir.pion`; a `sync.put` its host spooled lands at that file) with `handle_peer_request` (`landed` stripping, async sandbox gate, host-counter `<landing>/<pid>/<counter>.zst` landing that is `O_NOFOLLOW`, `0600`, `PACKED`-capped, async, cleaned up in `finally`; `inBytes`/`outBytes`).
- Barriers and queues: `writing`/`wrote` `when_written` barriers; `syncPut`-only `RemoteBulkQueue` with opt-in tick timeout and active-cancel head advancement; non-blocking coalesced `workspaceSize`.
- Paths: `PlacesPort` maps `Gone`/`NotADirectory`; `portable_component` plus OS-aware, per-file `bringBack` validation.
- A peer is admitted before anything of its request lands (`land_sync_put_async`).
- Handover state lives in `<data>/run/handover.json`. Which snapshot a starting station claims (it or a dead process's claim, the newest) is `handover_discovery.pion`, shared with station-host.

## Scripts

- `scripts/gen-i18n.mjs`: runs the repository's `scripts/gen-pion-i18n.mjs --station`, which generates `packages/station_ops/src/i18n_catalog.pion` (one packed row per key) from `client/i18n/catalog/{zh,zh-TW,en,ja,ko}/station.json` and `client/i18n/brand.ts`. `--check` verifies zero drift in CI.

## Borrowed Copilot subscriptions

The host authorizes each credential exchange against the current workspace and share. Keep the GitHub sign-in on the host. Route borrowed SDK requests through the session-bound local agents endpoint. Keep expiring Copilot credentials in memory.

## Verification

- `sh pion/station/scripts/ensure-pionc.sh`
- `node pion/station-main/scripts/gen-i18n.mjs --check`
- `pionc fmt --check pion/station-main`
- `pionc check --json pion/station-main`
- `pionc test --json pion/station-main`
