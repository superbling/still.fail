# host_plugins

A workspace's installed plugins on this station: `<data>/workspaces/<ws>/plugins` and the `plugin.*` requests
between its full stations, on `pion/plugin_registry` (the model, the approval checks and the requests' steps).

- The syncing thread holding a workspace (claimed from the shared `SyncBox`, never two at once) is the one writer of
  its plugins' directory; the serving thread only reads it and hands a winning offer to the box, which keeps one copy
  a workspace and is bounded in workspaces and bytes. Off the mesh (`PlaneInbox::on_mesh`) nothing is asked and
  nothing waited for but the plane's word that the rosters changed or a `Local`: an error said then would be a false
  alarm, and a deadline then would spin. Every other writer (a member's install or quarantine lifted, what a plugin's
  runs leave in `local-state.json`) goes through the box, never beside it; a plugin's KV lives outside the plugins'
  directory.
- A plugin's store for one chat (`chat_kv.pion`) is only ever written sealed; a failed seal fails the write. The host names the chat, never the plugin; it goes on delete or handover with no copy or backup. One that does not open is refused, never overwritten.
- What every surface's runs come to is one state per plugin, updated in completion order by `local-state.json` (`local_traps.pion`): reckonings layer memory over disk (running connects check before every op), the box marks a workspace due, and its syncing thread writes latest state, marked written only after the file lands. State belongs to a module and goes with it.
- A member's install is a whole registry their device made and signed: the station signs nothing, takes it only
  through `commit_from` (`policy_of` deciding) at `expectedEpoch + 1` or as the same body signed again, and answers
  409 for anything else that is not a refusal (an epoch moved on meanwhile, a copy as good here), never a silent 200.
- Schedule plugins are taken for each decision on its own thread from one reckoning (whether each may run asked every
  time), each started in a clean instance whose memory is let go after it. A compiled module is
  kept by the deciding thread alone (`CompiledSchedCache`: not `Send`, never handed to another thread), by its
  module's and manifest's hashes and while `lstat` says its file is unchanged, so a file changed on disk is read and
  checked again. Filter and score failures are fail-open. A bound scheduler follows `onSchedulerFault`. A trap is a module failing as it loads while still the one installed and
  usable (never a plugin doing more than schedule whose module imports what its other surfaces may: its hooks are left
  out alone), or a called plugin's first fault in a placement the station acts on (`keep_faults`: a task sent, a
  connect's chat begun; once for all its decisions, never its shadow's), kept as every surface's runs are and only
  while its module is installed; what a plugin does in a member's question (explain, simulate, place) or a dry run is
  said in the answer alone, or any member could quarantine it.
- A plugin's schedule signals (`EmitSchedSignal`, granted `sched.signal`) live in this process alone (`SignalStore`:
  never on disk, another station or `cloud/`), bounded per run, plugin, target, workspace and in all, each a
  `PreferNoSchedule` taint living `HOST_MAX_SIGNAL_TTL_MS` at most, so no plugin can take a candidate away. The
  syncing thread settles a workspace's gate after every change it makes or hears of that could stop a plugin running
  (`settle_gates`, the rosters and locks too): a plugin the gate leaves out has its signals dropped, any it asks for later
  (a call still under way) refused, and none read, on the sessions actor too. A decision off the actor also reads
  only those of plugins its own reckoning finds usable and granted.
- A member's ask waits in the box without its body or headers, every `Local` counted in its bytes, and reads have a
  bound of their own so they never crowd a write out.
- A copy is committed only once its modules were read back and checked, the safe-mode policy (a pending lock
  approves nothing) and the stations' places asked again right before the write; whatever fails after a
  module was written, the modules the registry on disk does not name are removed (and as the station starts).
- Read files are never trusted: the registry parses strictly, modules serve only while hashing to their name (`BlobCache`, `lstat`-keyed), and load only via `load_entry` (`verify_install` on just-read bytes; `load_plugin` adds a reckoning). Unreadable registries error (never empty/overwritten). Nothing is written larger than readable.
- Safe mode's approving keys come from the lock in force here (`policy_of`), never from a request or the cloud; a
  workspace said to be locked whose lock this station cannot read approves nothing.
- `plugin.*` is answered for the request's workspace's full stations alone: the plane keeps rigs and stations of other
  workspaces out (`is_rig_allowed_rpc_method`, `OUTSIDE_METHODS`), and a request flagged as theirs is refused here.
  Methods answering with bytes stay off the hub (`station_mesh::HUB_STREAM_ONLY_METHODS`). Nothing of it goes to
  `cloud/`.
- A failed exchange is tried again with a backoff and said once until it works; never a timer to look for changes. One
  this station had no slot for is due as slots free (`PlaneInbox::watch_slots`), its backoff not grown, never waited
  for on a syncing thread, which answers members too.
- A plugin's tool is listed and called from one reckoning (`reckon`: the registry read and its head checked once;
  `Reckoning::usable`, not quarantined, `tool:<name>` granted; a listing reads no module, a call its own through
  `load_entry`), and every policy check of a call is given the effective manifest
  (`plugin_proto::effective_manifest`) alone. A call runs off the
  sessions actor in an instance of its own, let go of as it ends whatever happened, holding its own plugin's module
  alone, within a whole-call deadline and the station's stop (its token's wake given to every socket; with no wake,
  no call).
- A plugin's request resolves once and checks every address, TLS verified for the name; nothing is exempt for loopback or tests (they inject `Net`). Connections are kept by checked addresses+name. A read lost with its connection retries once; writes never; consecutive reads coalesce. The host adds its secret; nothing echoing it reaches the plugin.
- Every deadline of a call is read from `CallEnv.clock` alone.
- `echoes_secret` is an exact substring match, blind to a secret split, re-encoded or cased otherwise: hand one to
  nothing that could transform it before a plugin.
- A call's instance runs its start function on the sandbox's `initial_fuel`, then the ABI check, init, the call and each
  continuation on a full tank of `min(fuelPerCall, HOST_FUEL_MOST)` each.
- A plugin's event hook (`hooks.pion`) is fed from the station's own writes (`host_sessions`
  `plugin_hooks_door.pion`), never `ActorHooks` or a bus of its own. The writer only puts the event in the
  `HookQueue`, in memory (one waiting a subject and event, bounded, its burst too, or a hook could
  loop), and the hooks' own pool takes it: nothing is read, waited for or run on the sessions
  actor, and what does not fit, or waits as the station stops, is dropped and counted. The pool takes an event as the
  store kept it (a turn's committed declared state, a chat of no workspace of its own the home's only while the home
  is the one the station started with: after a change of home it is told to no one). Two threads take events: a plugin
  orders them by `atMs`. `chat.created` is fed once a made chat's rows are committed
  (`chat_made`); Comma's silent close of a card by a reply is not, nor what a restart or a failover writes directly.
- A tool, hook, connect, provider or schedule plugin runs only at an API version this station speaks (`api_gate.pion`, asked of
  the effective manifest before a module is read): one of another is refused for that surface alone, never a trap (a
  connect of another is not listed to run, so this station never claims it from one that runs it), and `GET /plugins`
  says why (`apiIssues`, with each point this build does not know); an agent's package none of
  whose surfaces runs here is not asked, before its module is audited. The experimental points (`connect`,
  `chat`, `provider.*`) run only with `STILLFAIL_PLUGIN_ALPHA=1` (`station_alpha_enabled`, off by default), else are refused
  as `api_alpha_disabled` alike. Each op beginning a surface's work tells the plugin `hostApi` and `capabilities`.
- A hook is dispatched as a tool is called (one reckoning, `load_entry`, its own instance, `Run` of class `Hook`),
  within one deadline for the whole dispatch, and is given no secret: no session's lease stands behind an event. It is
  told the least that names what happened, never a message or an error's detail, and a chat's title only under
  `workspaceRead: chats.meta`. Whatever a hook comes to, the write it followed stands.
- `GET /plugins` reports each plugin's diagnostics to workspace members from one reckoning (no module read), never secrets or KV data; runs on the syncing thread, so KV is read only when small within budget (unreadable KV reports per plugin).
- An agent's ask to install (`asks.pion`, `plugin_asks` in the station's database) is no install: only a registry a
  member's device made commits one, the ask naming the module it keeps here in place of `blobs`, and only where its
  entry runs under the policy now (`entry_state` `Ready`). What an ask stages lives in
  `<data>/workspaces/<ws>/plugin-asks/<ask id>`, never under `plugins/` (`prune_blobs` removes every module no
  registry names, and that directory has one writer): staged only once the chat and the quotas were read, before its
  row is written, and removed only after the row left `pending`. A package is checked whole
  (`build_approval_request`) before anything is staged or a card posted, and the card goes only in a still.fail chat
  of the ask's workspace.
- The asks' table is made, and what no pending ask stages swept, by the sessions actor on its own connection once
  the store is ready (`host_sessions` `actor.pion`): nothing here opens or writes `stillfail.db` before that, and no
  read makes schema.
- An ask leaves `pending` once, in one transaction with its card's close (the row changed counted as exactly one),
  its outcome queued for the card (`card_outbox` field `plugin`: an edit entry, never the card's entry rewritten) and,
  for one approved, rejected or expired, a station message delivered to the asking session while it is live in the
  card's thread, so no restart or hand-over loses the word. `closed_cards.viewer` is the person who decided (their email, else their id), or the
  asking session itself for one expired or withdrawn. What was settled is told the sessions actor after the commit
  (`SyncBox::settled`, `host_sessions` `plugin_asks_settled`), never waited on. Past `ASK_TTL_SECS` an ask is read as
  gone; a member's read writes nothing; the next write, or the system cards' clock as its day ends (quiet in the
  start's pass), makes it `expired`. An archived or deleted chat's are withdrawn, its agent not told.
- A member is told an ask's row and its bytes alone (hashed against the row each time they are served or installed),
  never a permission, tier or grant worked out here: a device in safe mode works those out from the bytes it read.
- `GET /plugins/module` serves members a pending ask's module, and an installed one only while a plugin naming it is
  `Reckoning::usable` (judged first), each piece cut from bytes hashed whole for that answer.
- `plugin_install` stays off (`STILLFAIL_PLUGIN_INSTALL_TOOL=1` enables it) until apps show its card outside experimental `plugins`.
- A connect plugin runs on a driver of its own (`connect_driver.pion`): each op in a fresh instance as a tool's call
  runs, the host telling it its sockets (`wsConns`) and keeping its timers, so it holds no state between ops. It dials out only (`ws_link.pion`: the request's checks, a WebSocket's head and frames), never listens; a socket
  is read on a thread of its own that holds nothing but its handle and writes only its pongs. A driver waits on its
  inbox until its earliest deadline, never a timer, and redials only as the host starts it again after a backoff. What a plugin posts is named by the host (`connect_author`, `connect_thread`), never by the plugin.
  A connect has no session behind it, so no lease or person's item backs its secret: it is a `credentials` provider's of
  the workspace, else the vault item its owner opened to the workspace (host_sessions `connect_secret`), and with neither
  the socket is refused and dialed again at the longest backoff. One granted otherwise since is started anew, never
  left running on the grants it had. A timer is at least `MIN_TIMER_MS` and fires once a call; one external user posts at most
  `MAX_EMITS_PER_USER` a minute, all of a connect's users `MAX_EMITS_PER_CONNECT`.
- A plugin bound to a member's own chat (`chat_driver.pion`, `chat_hub.pion`) runs on a connect's driver, one a chat, on
  the station the chat is on: its sockets, timers, sealed store and faults are that chat's alone (three faults stop that
  chat, never the plugin), and one run of a binding ends before another begins. Its tools are listed for and called from
  bound chats alone, on the chat's driver with the calling session's secrets. It wakes the agent by a key of its
  manifest's sentences: never its words. What it shows (`ChatShow`, in memory) and answers a member's ask with go to
  that member alone. A binding ends with its chat (archived, deleted, handed over), its store after its last op. A socket's reader waits where the inbox is full: nothing it read is dropped.
- A provider plugin (`providers.pion`) is asked or run only as granted (`provider`). A `credentials` provider is told who
  asks (`plugin`) beside the key and host, or any plugin declaring the same key would be given the secret; its own
  requests' secrets never come from a provider; what it gives is never logged, kept or told an agent, nor are its
  errors' words. A `signal` provider runs on every full station (signals are a station's own) as a connect with no
  socket; a plugin with a connect signals from that.
- Whether a plugin may take external users for members is reckoned with the signals' gate (`settle_gates`) after every
  change of the registry, `local-state.json`, the rosters or a lock (`watch_member_authority`: a lock changes with no
  roster changing), and kept in memory for station_store `plugin_identity.pion`: never read from a manifest alone, never from disk
  by a judgment itself, and nothing until reckoned.
- A member's speech-to-text session (`stt_driver.pion`, `stt_hub.pion`) runs on host_sessions' fixed STT pool, never the actor, each op in a fresh instance with the workspace's secret. Output goes only to the starting device in memory; another member naming it gets not found. Batch recordings are held to `MAX_STT_BATCH_AUDIO` (cancelled past it), and hub close ends every session.
- A `provider.runtime` session (`runtime_driver.pion`, `stdio`+`ndjson` or `http_sse`+`sse`/`ndjson`) keeps one thread-local module and resident `WasmInstance` (never shared; `monoid_plugin_init` once, live clock linker). `turn.ended` and `begin_turn_cancel` close any active HTTP stream before detaching its wake; `cancel`/`close` run on `hard_stop`+`env.net`, and `stream_eof` runs on `turn_stop_tok()`+`turn_net_now()` while the turn is uncancelled (falling back to `hard_stop`+`env.net` once aborted or cancelled). `cancel` keeps the session open; `close` releases memory; fatal errors (`fail_and_release`) release memory and emit `error`+`turn.ended("error")`; clean `turn.ended`/`close` resets traps; `turn_start`/`steer`/`compact` re-check registry/grants/lock.
