# host_sessions

- Every decision of pion/sched goes through `sched_decide_with_plugins`, `sched_decide_read` or `sched_decide_actor_soft`
  (scheduling_door.pion; `host_static_guards` refuses others). Off the sessions actor (a wait pool's or
  `connect_pool`'s thread) the workspace's schedule plugins are loaded on it for the decision alone
  (`sched_plugins_load`, once a placement) and let go after (`sched_plugins_done`). On the sessions actor
  (`account_route_sched.pion`, `session_admit_sched.pion`) no plugin runs (its fuel would stall the actor): only the
  plugins' schedule signals are read, from memory.
- A world a member gave (`/scheduling/explain` or `/simulate` with `world`) is decided with no schedule signal, so the
  same input gives the same bytes everywhere; only a live world reads them.
- With no policy kept, or one kept off (`SchedPolicy::by_default`), `GET /scheduling/policy` and a live
  `/scheduling/explain` or `/simulate` say the default compiled now (scheduling_default.pion): shown and explained, never kept,
  synced or enforced.
- An agent changes no policy: `scheduling_policy` keeps a proposal, written only as an owner or admin confirms its card,
  judged at the press, in the transaction closing the card (`scheduling_proposals.pion`). Nothing else closes it.
- A schedule signal only orders (`PreferNoSchedule`): it never refuses a candidate, and with no policy in force the
  account pick reads none.
- Prefer another healthy subscription for the same model when a new chat would take the last free slot on a busy
  account. For a chat with context, including a local import, wait on its account when only concurrency blocks it.
  Only an explicit choice may switch it, since this starts a new model session even though chat history stays available.
- An account's circuit (`circuit_breaker.pion`) is one with its `spent` mark: whatever takes an account out of use for a
  while opens it, and nothing keeps a second count of the same failures. It changes only as it is asked or told, at the
  actor's clock, never by a timer of its own, and fails open: a probe that is not under way, or is for too long, holds
  nobody back, and an account with no other to go to still runs what a person says. An account left out for its circuit
  alone stays in every world and summary with `circuit` "open", so a rule spills over on `circuit_open`; a station that
  refuses a connect's chat for its circuits alone stays in that placement with them open, as a full one stays in as full.
- A native chat is handed to another station by itself (a limit, spent subscriptions, a failover) only where its opener
  left it to automatic assignment or to several stations, and then only to those (`session_stations.pion`, carried
  with it on every hop); one with no row, a store from before's too, stays where it is, and only a person moves it
  (a manual move or a model change in settings under an enforced policy). A model change still obeys a list of
  several stations. Never read the list from a chat's workspace: its agent writes there. Why: chats put on one
  station were moved off it unasked.
- A chat's automatic retry never goes back to a Gemini Team account that refused it, whatever profile or station has
  it: a handoff carries them by hash (`handoff_refused.pion`), each pick for a chat that was handed here passes them
  over (`select_profile_with_config`'s `exclude_key`, or `refused` where it gives none), and a station that does not
  heed them is not asked. A person's move carries none, and no other account is ever carried. Why: Google refuses a Team
  account its quota API says is free, and one sent a chat through five stations in a row; another account's quota read
  is believed, so a list would only keep a chat off one that is well again.
- Only a real request tells whether a refused Gemini Team account is well again (`team_limits.pion`): with chats that
  need it, one turn tries it every host_upkeep `TEAM_TRY_MS` for all stations together, and none tries it with no chat
  that does. Until then a turn no person asked for (a job's end, an agent's letter, a wait that is over, whatever a
  Comma connect's program sends) waits, and a chat leaves the account for any other with something left. A person's
  立即重试 or a new sign-in tries it at once (`team_try.pion`), never one a person turned off, and nothing here ever turns
  one on. Its coming through, or the person's next message, ends the chats' lists of what refused them. Every step
  asks for such a mark first: no other account's limit, recovery or pick goes through it.
- Capacity never refuses a connect's new chat and never starts a handoff. With no policy in force a placement leaves
  out only a station with no account for the chat's runtime and model (`station_account_fit.pion`, read of its
  `accountSummary` alone where it says one); one whose accounts are at their cap or out for a while stays in behind the
  others, and the station handed the chat refuses it only with no usable account for it (`connect_peer_admit.pion`).
  There the chat waits in its account's queue, where a person may let it start (`cap_queue.pion`). The summary counts
  an account's sessions with those about to start and those queued for it, and says the queue as `queuedSessions`.
  Why: a station turned away as full left chats refused while a person could have let them in.
- A plugin sender (`plugin:<id>:<uid>`) names no member. External chats get no personal or workspace context, skills
  or Git identity. Enforce `PLUGIN_EXTERNAL_TOOLS` both at MCP and at each tool, and `no_local_tools` (Claude Code
  or MAR). Only a locked workspace with current owner approval can trust a channel (`connect.workspace`). Its
  `@workspace` thread never shares history with external or claimed threads. Check the grant locally on every
  station and stop revoked chats as for claims. Keep model binds in `pluginBinds[workspace][connect_id]`.
  Connect plugins run from `plugin_connects.pion` once the connect directory was fenced, never config.json's `connects`, held by the
  station whose claim the directory keeps; one let go is drained before another starts, and all before a hand-over's
  turns are settled. One no station claimed yet is claimed only by the leader of the full stations that answered they
  could run it (`plugin_connect_leader`), and started only once a fence begun after the claim was written went through
  with every full station that answers anything and the claim is still this station's (`plugin_connect_first.pion`):
  never two dialing out while they reach each other. A station that answers but not the fence holds the start back,
  across a restart too; a leader that has not claimed it in `PLUGIN_CLAIM_DEFER_MS` is left out of the next choice. One
  whose claim another station's takes from here is drained before that station is answered (`yield_plugin_connects`).
  Each wait is one deadline on the monotonic clock, never a look on a timer, and the mesh is asked with nothing held
  that a pause waits for.
- The one external user who is a member is one a member claimed as themselves through a plugin granted to
  (`identityMode: "claimed"`, station_store `plugin_identity.pion`): judged anew at every message and every thing given a
  session, by the one `external_plugin_session` the vault asks too, and external whenever any of it is missing. Only a
  workspace with a lock claims: without one no list of members here can be trusted, so one who left would keep a shell;
  a read-only member's account claims nothing. Their
  messages are in a thread of their own, never the channel's external one, or an outsider's words would reach an agent
  with a member's tools. A claim is made by that member alone, as the mesh names them, and let go by them or an owner or admin;
  as it goes, the turn, the wait, the process with a member's tools and every job of its chats end.
- A connect plugin's connect goes to another station drained first, its threads told, then its claim written here in the
  other's name, and only then is the other told (`hand_plugin_connect`): never two holders, never a message taken twice.
  Only an options or text card's own words go out with it (`plugin_card_out`, an allow list), never whom it is for nor who
  answered.
- fx's `<id>.instructions` beside its kept transcript, written by both engines (`acp_runtimes.pion` `fx_note`, fx.ts
  `#noteGiven`), is a cache: one missing, unreadable or not a hash says the station's instructions again with the next
  prompt, and it is written only after that prompt went. Never let it fail an opening or a turn.
- A member's read of the routes the door hands on (`route_read`, `changed_read`, the batch's lines) never runs on the
  sessions actor: it goes on the read lane (`member_read_lane.pion`), whose threads each keep a `query_only` connection
  of their own, behind what the actor must do first on its own thread (`member_refused` with its `unseen` gate,
  `once`, `record_owner_active`, the workload's flush, `drain_archived`). Only the gate and the routes the actor
  answers itself read on its connection, and GET /status says what they ran there by the meter (`actorGate`,
  `actorReads`), never a count of its own. Reads take a `ReadConn`, made in that file
  alone (`scripts/check.sh`), so a read on the actor's connection does not compile; one the actor's code makes is kept
  (`read_later`) and handed on by whoever answers its ask, after what it changed was told. The only writes beside the
  actor's and `ReadIndexBuilder`'s are what a read lacks and brings on itself (`bring_on`): small steps, at most
  `BRING_STEPS` and `BRING_MS` a read, the rest the builder's, only a `shown` read's ahead of the builder's background
  work. Add none: give the builder the entry instead. A read's result for the actor goes back as a `Request` with one
  `wake()` for each send: the actor takes one request a wake. Both of a lane thread's connections are stopped on the
  lane's word (`sql_db::Db::stop_on`), said as it closes before its queues: no statement starts after it, the one
  running and any wait for a lock end at SQLite's next look, and what was read then is answered as the station
  stopping, never as read.
- A wait pool job that only reads the store on a connection of its own (a tool's, another station's read, the pace) opens
  it with `stopped_store_open` on the pool's word (`WaitPool::say_stop`, as the actor begins to stop), and looks at the word
  again before it answers, reads once more or keeps anything: many reads here take a refused statement for no rows. Every
  wait of a job (the mesh, a file, a program, another actor) takes its stop. One cut short
  after a write was asked ends the wait alone, and says it may have been done.
- Every connection of the Comma indexes' keeper and builder is opened stopped on their one word (`IndexStop`,
  `comma_index_stop.pion`), said as the actor begins to stop, before its turns are settled: nothing opens one without
  it. A build it cuts short is no failed build (not said, retried or counted), and what either thread read since is
  answered as the station stopping, never as read. Why: one index write is one transaction of up to thousands of
  statements, and a stop waiting for it ran out its 20 s, was killed and lost it all again.
- A pass of the usage counter records calls in one transaction and says them in `session_usage` in the next, a session
  each: nothing but `usage_totals` tells of one recorded and not said, and no later pass names it. So a stop begins no
  other session's, and the first pass of a process, or the one after a failed pass or save, says those left
  (`unsaved_sessions`).
- `sqlite_ffi` looks handles up with no lock: only the thread holding its `sql_db::Db` uses and closes a connection and
  its statements (head of `station_sqlite.c`). Only `attach_brief` hands one to another thread.
- A member's keyed message keeps its answer in `kept_sends` in the message's own transaction, as long as its chat, never
  let go by time (host_mesh `member_once_store.pion`): a device offline for days sends it again. Its key is looked for
  there first; a failed read is a 503, a failed keep rolls it back. Node's `kept-sends.json` is written once as
  it hands over, before handover.json, or it would be taken up again. Writes done elsewhere (`kept_writes`,
  `write_receipts.pion`) are kept as begun first, ten minutes: no answer is unknown, never redone. No credential there.
- A Telegram connect's `users` are written only on the sessions actor (`telegram_redeem`, `telegram_unbind`), never by the worker, which asks a pairing through `telegram-pair` and sends the reply itself: the actor never calls the Bot API. Codes are compared in constant time and live in `telegram-state.json` (Node's bytes), and a plain edit never changes a connect's bot, token or users (`telegram_entry`).
- The station's own words in a chat (a turn that failed or was cut off, an account changed or spent, a stop) are written
  through `station_says_in_tx` alone, which keeps them and says them in the platform thread they are in, marked as the
  station's (`station_says.pion`); `station_says_test.pion` refuses a station entry written any other way but those it
  lists with why. An entry kept for the app alone (a card's, an agent's word) is never posted by default. Why: notices
  written straight to the store never reached people's Slack or Feishu thread.
- A connect message is told taken to its platform's reader (`ack`) only once it is kept: written here, or answered by
  the station its thread went to (any answer, whatever its `delivered` says); one whose route is not settled is left
  untold, so the platform gives it again and the store keeps it once by its ts. A thread's first station is pinned and
  marked (`connect_route_intents`) by the actor before any job hands it the message; the mark goes only as that
  station takes it, refuses it outright, or the tidy finds its pin changed, its station gone or it too old, never
  because a station went quiet.
- A Telegram message the actor fails to take is acked false and comes again, and its thread is told nothing, except a
  refusal for good. It is passed (acked true, its thread told once it was skipped) only when the station is not stopping,
  it failed 5 times of its own, the first 10 minutes ago, no error is the station's own (a store busy, full or unreadable,
  a handover, a full or open-circuit station, a refused route or account, a stop: `tg_failure_transient`), fewer than 5
  of the connect's messages were passed in the hour, and a real write to the store goes through (a table made and dropped
  with no wait: an empty transaction proves nothing). The 64 KiB probe backs `tg_failure_transient` as a second line:
  free-list or WAL pages can let one write succeed under `ENOSPC`. The notice is best effort, and the counts are memory alone
  (`telegram_passed.pion`). A button's press passed is marked for its reader, which leaves its card unanswered.
- A local setup failure, agent disconnect, or stopped station or runner ends the turn on its account
  (`local_failure.pion`). Only explicit `model_unsupported` (`TurnFailKind::ModelUnsupported` or
  `model_unsupported:` prefix) switches accounts and caches negative model support; generic/unknown
  model errors (such as silence stalls or `Empty prompt`) stay on the current account.
- Failover of an adopted or self-started turn whose `run.prompt` is empty (`failover_prompt` in
  `borrowed_failover.pion`) falls back to a valid `UserInput` continuation line so `noted_prompt`
  preserves read-back notes and ACP runtimes never receive an empty `session/prompt`.
- A person's move of one chat is light by default (`files: "without"`, `Go` `light`): the hand-over's own zero-file
  turn; no `files` is full, for older apps. What it cannot carry is refused with the full move
  offered, never made one. One asked back goes as it came (`came_light`), whole if unsure. Auto-move
  caps and other moves never refuse it (`move_queue.pion`); a stop naming one stops no other.
- Name every thread started in the sessions actor's scope (`host_upkeep::sessions_thread`), by what it is, never whom
  it serves. Why: a stop that hung on one said only `scope_join`.
