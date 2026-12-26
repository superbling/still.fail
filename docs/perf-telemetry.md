# Connection, Loading & Power Anti-Regression Benchmarks and Telemetry

This document defines the anti-regression guardrails for still.fail's client core across three pillars — **Connection**, **Loading**, and **Power / Battery** — and draws an explicit boundary between what deterministic benchmarks verify before merge versus what production Cloud Trace telemetry monitors after release.

## Benchmarks

The scenario budgets below were held by the TypeScript core's bench and its `perf-budget.test.ts`, deleted with that core
(`git show fc6fef1bae:client/core-ts/test/perf-budget.test.ts`). The Pion core's are held by its own gates
(`pion/client-core/packages/core_gate`'s `perf`, `core_gate pc-scale`, `pion-scale-gate.test.mjs`,
`core_gate budgets`), and `node pion/client-core/scripts/core-perf-bench.mjs` measures it as a process of its
own for before/after profiling.

## Pillar 1: Connection (Connect, Long-Wake Recovery, Relay Failover)

| Scenario ID | What it guards | Deterministic CI Budget |
|---|---|---|
| `conn.cold_dead_primary` | Happy Eyeballs 3s hedge when main/primary relay is blackholed | `connect_ms <= 3600 ms`, `dial_attempts <= 4` |
| `conn.long_wake_half_open_main` | Same-network 60s wake clears `#deadRelays` poisoned during background Doze and recovers via pinned hedge | `recover_ms <= 2500 ms`, `dead_relays_cleared >= 1`, `race_pinned_fallback === 1` |
| `conn.wedged_main_rebind` | 10-min wake with wedged main endpoint triggers `reconnectRelays=true`, marks `#stuck` after dead races drop, and rebinds | `rebind_ms <= 16000 ms`, `main_binds === 2`, `reconnect_relays_true >= 1` |
| `conn.multi_station_wake_storm` | 5 simultaneous stations waking coalesce main `networkChange` to 1 call | `main_network_changes === 1`, `stations_open === 5`, `links_raced === 5` |

### What benchmarks cannot simulate -> Production Cloud Trace

Real Android Doze / OEM background socket freezing, carrier CGNAT half-open TCP expiration windows, real Wi-Fi/5G handovers, and ISP UDP blackholing are observed post-release via:

- **`mesh.wake`** (`always` sampled on every suspect wake):
  - `stillfail.away_ms`, `stillfail.network`, `stillfail.retry`, `stillfail.reconnect_relays`
  - `stillfail.links_open`, `stillfail.links_main`, `stillfail.links_raced`, `stillfail.links_restarted`, `stillfail.pinned_endpoints`
  - `stillfail.dead_relays_cleared`, `stillfail.stuck_preserved`, `stillfail.hot_relays`
- **`mesh.race`** (enriched):
  - `stillfail.race` (`old|new|neither`), `stillfail.wake`, `stillfail.main_timed_out`, `stillfail.pinned`, `stillfail.reconnect_relays`, `stillfail.reconnect_ms` (from the race's start to the relays' reconnect)
- **`mesh.replaced`** (`replaced_heed.pion`): the link a wake's race replaced, heard for up to 5 s more, a child of the race. It only records: it never chooses a link.
  - `stillfail.replaced`: `answered` (`stillfail.answered_ms` from the race's start), `silent`, `closed`, or `left` (let go of early: the background, another race, the station let go of). Each says `stillfail.relayed`: whether the link went by a relay as the race began.
  - `answered` alone does not say the link was alive: one whose relay connection was dead answers too once the relay is dialled anew, by the race (`stillfail.reconnect_ms`) or by iroh itself (nothing says so). Read it with `stillfail.relayed` and `stillfail.lost` (its path lost packets since), and count `relayed` ones only, as a direct path loses packets anyway:
    - `lost` false: alive all along, only slower than the dial. A lower bound of those alive.
    - `lost` true: its relay connection was dead, or it was alive and cut as its relay was dialled anew. Which of the two is not known: an upper bound of those dead.
    - `lost` absent: it changed path meanwhile, or its packets were not known. Count it as neither.
- **`station.back`**, **`station.connect`**, **`station.reconnect`**: `stillfail.back.reason` / `stillfail.reason` say why the stream was opened (`replaced|idle|auth_gen_changed|failed|ended|open_failed|sql_failed|handover|wants|started`), `stillfail.back.reopen_ms` when the first reopening after the return began. `handover` is a stream that stayed open until its successor opened.
- **`mesh.connect` / `mesh.route` / `mesh.path`** (existing + enriched): per-dial timing (`onto_ms`, `dialled_ms`, `credential_ms`), relay failover reasons, and path loss. On `mesh.connect`, the Pion core also records:
  - `stillfail.relay`: start-of-dial main-endpoint relay status snapshot (`"<host> up|down, ..."` or `"none"`), taken when the dial begins (never overwritten at dial end). Official relays from `/v1/me` keep their normalized host; user-configured custom relays are sanitized to `"custom"`. Note: quarantined official relays are absent from `/v1/me`'s list and therefore also appear as `"custom"` — keep this in mind during analysis.
  - `stillfail.via`: final relay used on a successful relayed dial — normalized official host or `"custom"` (omitted on direct connections; quarantined official relays likewise appear as `"custom"`).
  - `stillfail.stage`: bounded failure step (`"prepare" | "onto" | "credential" | "dial" | "open_bi" | "send" | "hello"`).
  - `stillfail.station_cloud`: enriched server-side by `cloud` (`tracing.ts` `withStationCloud`) from the station's presence object (`"online" | "offline"`), with zero extra client requests and a 1 s per-batch lookup budget. Reflects cloud presence when the trace batch arrives and is attached only when the span's `endTimeUnixNano` is within 60 s of cloud receive time (omitted for delayed offline uploads or future-skewed clocks; forged values are stripped on all senders).
- **`mesh.open`** (`open_watch.pion`): one request whose stream took at least 1 s to open on its link, a child of the request's span. A slow request without one waited for its answer.
  - `stillfail.ms`, `stillfail.streams` (streams of the app's own open on the link meanwhile; near 100 the app itself filled it) and `stillfail.outcome`: `opened`, `replaced` (the link was taken for gone after 5 s), `lost` (the link ended otherwise) or `left` (the request was cancelled).
  - `stillfail.kept`, where it waited 5 s and more and its link was not taken for gone then, says why: `full` (the app's own streams filled it), `slept` (the app was not running meanwhile) or `recent` (another link to the station was taken for gone in the last 60 s).
- **A station's request asked more than once** (`hub_second_way.pion`, `mesh_station_hedge.pion`), said on the request's own span (`GET`, `POST` and so on), whatever became of it; absent where it was asked once.
  - `stillfail.asks` (how often in all), `stillfail.again_ms` (from the request's start until it was first asked again) and `stillfail.again_why`, the first time's: `hub_slow` (a person's message the Hub did not answer in 3 s, asked on the P2P link as well, the Hub's own still waited for; `again_ms` near 0 where it was asked on both at once, the Hub having kept another waiting so in the minute before), `link` (on the P2P link: its way slow, replaced or lost) or the Hub's code as it let go of the request (`hub_timeout`, `hub_down`, `station_offline` and so on), counted where the Hub was never reached too.
  - `stillfail.path` stays the way that answered: with `hub_slow`, `hub` says the second was not needed, any other that it was the faster.
- **A person's message on the P2P link** (`message_ways.pion`), to a station that keeps its answer, said on the request's own span, asked again or not.
  - `stillfail.standby`: the other way it had as it was first asked: `ready`, `missed` (one whose last ping was missed) or `none`. `stillfail.explored` is true where it had none for 3 s and another way was looked for.
  - `stillfail.relay.first`, `stillfail.relay.again` and `stillfail.relay.answered`: the relay it was first asked on, asked on next and answered through; 0 for a way through none. A number is given to each relay as this run of the app first meets it, so it only tells relays apart within one run, and never which relay it is.
  - Slow with `standby` `none` and no `relay.again`: there was no other way to go. Slow with a `relay.again` unlike `relay.first` and no quicker answer: the device's own network, not one relay.

## Pillar 2: Loading (Cold Start, Wake HTTP Fanout, Chat Open)

| Scenario ID | What it guards | Deterministic CI Budget |
|---|---|---|
| `load.cold_start_multi_account` | 3-account real-SQLite cold start with 50 cached chats on active workspace opens only the active account DB with zero write transactions before first `chats` answer | `opened_account_dbs <= 1`, `account_sql_writes === 0`, `other_sql_writes <= 4` (`drive-kept` DDL baseline), `cached_chats_ready === 1`, `sql_reads <= 60` |
| `load.wake_http_fanout` | Zero eager fetches of unshown pages (`/rigs`, `/devices`, `/screens`, `/terminals`, `/drive/transfers`, `/machine-logins`) + `station.back` emits stream open & event recovery | `cold_unshown_requests === 0`, `post_wake_station_requests <= 2`, `post_wake_cloud_requests <= 6`, `post_wake_unshown_requests === 0`, `back_requests === 0`, `back_bytes === 0`, `back_span_event === 1`, `back_span_opened === 1` |

### What benchmarks cannot simulate -> Production Cloud Trace

Real mobile flash I/O stalls on fragmented large SQLite files, Hermes GC pauses, and heterogeneous multi-station fanout bursts are monitored via:

- **`station.back`** (enriched):
  - Existing: `stillfail.back.away_ms`, `network`, `stream_open`, `opened_ms`, `resumed`, `heard_ms`, `event_ms`, `end` (`event|quiet|again`)
  - Added: `stillfail.back.requests`, `stillfail.back.bytes` (HTTP fanout during wake window), `stillfail.back.path`, `stillfail.back.via`, `stillfail.back.end_state`
- **`station.reconnect`** says how the station went: `stillfail.previous.updating` (its overview said that it was updating itself) and `stillfail.down_ms` (how long it is down, on the wall's clock). Both are absent where this run did not see the station down.
- **`station.update.stuck` / `station.update.back`** (`cc_station_update_down.pion`): a station that its own update keeps out of reach. Find both by `stillfail.station`. A device sends each one at most once for one update.
  - `stuck` is sent after 60 s in one go in which the device was awake and on the network and did not reach the station. `stillfail.update.network` says how the device knew that it was on the network: `other_station_up` (another station's stream was open) or `cloud_only` (only the cloud's socket was not known to be down: the station can be stuck, or this network cannot reach it). `stillfail.update.cloud_offline` is the cloud's own word of the station, absent while the cloud is not heard. Where the device reached neither the cloud nor another station, nothing is sent.
  - `back` is sent as the station is reached, only after a `stuck`. `stillfail.update.down_ms` is the whole time. It can be too long by up to `stillfail.update.unsure_ms`, the time since the station was last known to be down (the retry's wait, or the time that the app was closed).
  - `stillfail.update.witnessed = false`: the station was already down as the app found it, so `down_ms` counts from then and can be too short.
- **`app.fresh` / `station.fresh`** (1:1 TS `station/fresh.ts` + Pion `cc_station_fresh.pion`, verified by `shared/fixtures/fresh-cases.json`):
  - End-to-end monotonic-clock freshness spans from visible/wake/drop/retry until active workspace stations are `online` and `catching == null` (or `held` / `left` / `timeout` at 120 s), with `online_ms`, `tallied_ms`, `fresh_ms`, `stale_ms`, `tries`, `backoff_ms`, `seldom`, `presumed_off`, and dual-check `frozen` (wall-vs-monotonic drift > 5 s or unhidden sleep wake).
- **`station.first_round`** (1:1 TS `station/first-round.ts` + Pion `station_first_round.pion`): what a station's first round of sync cost, from its stream opening after the device was away (`stillfail.resumed`) until `catching == null` (`stillfail.cut` where a new round or a lost link ended it first). It gives `stillfail.round.{requests,bytes,sent_bytes,unchanged,events_bytes}` and, for each kind answered (`overview`, `marks`, `shared` with `/changed/shared`, `jobs`, `sessions` and `threads` with their `/changed/*`, `changed`, `batch`, `other`), `stillfail.round.<kind>.{requests,bytes,sent_bytes,unchanged}` (`unchanged`: 304). `bytes` are those `http.response.body.size` counts, `sent_bytes` those of `http.request.body.size`. The cloud sums whole rounds' totals as `round_*` client metrics, and cut rounds apart (`round_cut`, `round_cut_bytes`).
- **`core.flush`** of chat lists (`stillfail.slowest = chats`, Pion core): `stillfail.ms.chats.{pick,read,build,group}` are the parts of the lists made, one after the other, and `stillfail.ms.chats.sql` is the SQL within them and around them. `stillfail.chats.why` says what caused it (`changed`, `header`, `overlay`, `event`, `device`, `window`, `paging`, `shown`, `whole`): `changed` means that the refresh was asked for named chats, whatever told of them (it can still widen to the whole list); for the others that station or device events cause, `overlay` means that every event was a person's action here shown at once or taken back, and `event` anything else. `stillfail.chats.path` says how the filed chats of the personal list were made: `narrow` (only the rows shown and those that need their record are read whole), or why every one was: `none` (no chat in a live folder), `filter` (the list is filtered), `index` (the folders' index is not made yet, or the rows an older app wrote are still to be checked against their records), `stub` (a row not read whole came to be shown, so the list was made again, and every list after it is made whole at once until the account is closed), `other` (not a personal list). A list taken whole from memory is not made in parts: all its time is in `group`. `stillfail.n.chats.sql` (statements) and `.makes` (projections) are numbers. The others are bands (`0`, `1-20`, `21-50`, `51-100`, `101-200`, `201-500`, `500+`): `made`, `reused`, `kept` (rows made, taken as they were from memory, and taken as they were from disk: a row is in one of the three each time a list is projected, a filed row listed by its columns alone in none), `records` (records read from the source records, not parses: a record held as text in memory and parsed again is not counted, and its time is in `build`), `window` (rows asked for) and `filed` (chats in live folders). Before these fields came, `stillfail.ms.chats.rows` counted the same time twice where a list was projected twice, so older values can be too high.
- **`app.first_page`**, **`app.first_page_ready`**, **`core.start`**, **`core.flush`**, **`chat.send.e2e`**, **`ui.chat_open`** (`fresh_at_open`).
  - Opened by a press of its row: `press_ms` (finger down to the open), `ahead_ms` (how long before the open the chat's read began; absent where none began) and `ahead_state` (`ready`: its value was there as the chat opened; `partial`: begun, not answered yet; `none`: not read ahead).
  - **`chat.open`** (the core's) says `ahead: true` where the chat was read ahead of its page. One with no `ui.chat_open` of the same `open_id` was read ahead and never opened.
- **`station.message`** (the station's, `send_spans.pion`): one message posted from the app, a child of its `POST` in the sender's trace, from the whole request reaching the station to what its agent first did. At most one a message; none where the app sends no usage reports, nor for messages from Slack, Feishu or other connects.
  - The answer: `queue_ms` (waiting for the sessions actor), `prepare_ms` (its files), `store_ms`, `answer_ms` (all of it), `stillfail.path` (`direct` | `relay` | `hub` | `local`). A 5xx has `error.type` and `stillfail.step`; `starting`, `busy` and `stopping` are the mesh thread's refusals, told by the actor as it next takes a request, so lost where it never does.
  - The agent: `wait_ms` (answered until given to a turn), its longest `stillfail.hold` with `hold_ms`, then `launch_ms`, `open_ms`, `ready_ms` (the prompt written) and `first_ms` (the first live step the agent itself says; the driver's word that it gave the prompt, `phase` `requesting`, is none, for `turn.run`'s `ttft_ms` too).
  - Within those: `login_ms` is all it waited for a login, longest hold or not, and `renew_ms` the part its host waited for the login's renewal, absent where the host says none (a station from before, or the login is this station's own): the rest is the way there and back. For an ACP runtime whose process opened its session for this message, `ready_ms` is `init_ms` (`initialize` and what is asked before the session) + `session_ms` (`stillfail.opening`: `load` or `new`, the last tried) + `setup_ms` (its model and options, until the prompt went); none of the three where the session was open. `stillfail.outcome` says how it ended: `handover` where the station stopped before the agent began, whose rest the next process does not know.
  - Kept: every failure, every answer of at least 1 s, every agent that took at least 5 s to begin, and one in 16 of the rest, marked `stillfail.sampled = true`. Count a marked one as 16 for a share of all messages.
- **`chat.send.late`** (the core's, `cc_send_late.pion`): one send that failed and that the outbox tries again by itself, from its first failure to where it settled; a child of its `chat.send.e2e` where that was still open, which ends at the first failure or after 30 s. At most one a send; a send that went at once says none, and one still waiting as the app ends is lost.
  - `stillfail.outcome`: `delivered`, `settled` (its entry came some other way than its answer), `refused` or `discarded`. `stillfail.first_failure`: a word of `chat.send.e2e`'s `error.type`.
  - `failed_after_ms` (asked until it failed), `resend_ms` (failed until its next `POST` went; absent where none did), `tries`, `by_person` (pressed to send again). `stillfail.station_up = true` with a long `resend_ms`: its station counted as reached all along, and nothing sent it again.
- **`ui.hang_summary`** is sent where a window crossed a bad-window threshold, and also for an even fifth of the windows a finger moved in (the first and every fifth after, `moved_frames + moved_laid_frames > 0`), quiet or bad alike, marked `stillfail.sampled = true`. Only the sampled ones are an unbiased sample of dragging: read the share of drag frames over 8 ms (120 Hz's frame, `(moved_over_8 + moved_laid_over_8) / (moved_frames + moved_laid_frames)`) from `stillfail.sampled = true` spans alone, never from every `ui.hang_summary`; the cloud's admin aggregates (`hang_windows` and its counts) take a sampled one only where it crossed a threshold.

## Pillar 3: Power & Battery (Idle Wakeups, Pinned Relay Drain, Hot Relays)

| Scenario ID | What it guards | Deterministic CI Budget |
|---|---|---|
| `power.steady_idle_wakeup_budget` | 3 stations over 15 min steady idle (`idle=true`, `hotRelays=2`, 5 relays) stay on `IDLE_TICK_MS` (30s, not 5s), keep 0 pinned endpoints, narrow main relays to `<= 2`, and issue 0 spurious dials | `sim_pings_per_station_min <= 2.3` (network-level baseline 2.19 pings/min, +5% margin), `health_pings_recorded === 1`, `bg_idle_health_uploads === 0`, `telemetry_hot_relays <= 2`, `idle_ticks >= 1`, `pinned_endpoints === 0`, `active_main_relays <= 2`, `spurious_dials === 0` |
| `power.zero_link_zero_timers` | 0-link idle mesh over 30 min adds zero wakeup timers and emits zero spurious `mesh.health` spans | `timer_sleeps <= 30` (1/min `TALLY_EVERY_MS` baseline, +0% margin), `sub_minute_timers === 0`, `spurious_health_spans === 0` |

### What benchmarks cannot simulate -> Production Cloud Trace

Real cellular RRC tail energy, OS wakelocks, SoC thermal throttling (mW/mA), and long-tail "stuck on pinned relay" incidents are monitored with **zero extra wakeup timers** via:

- **`mesh.health`** (`always` sampled, piggybacked on existing `#steer` ticks, `#watch` wakes, and `close()`, at most once per `HEALTH_REPORT_MS = 15 min` when activity is non-zero):
  - `stillfail.window_ms`, `stillfail.stations`, `stillfail.main_links`, `stillfail.pinned_links`, `stillfail.pinned_endpoints`
  - `stillfail.hot_relays`, `stillfail.configured_relays`
  - `stillfail.steer_pings`, `stillfail.idle_ticks`, `stillfail.active_ticks` (detects accidental regression from 30s `IDLE_TICK_MS` to 5s `TICK_MS`)
  - `stillfail.dials`, `stillfail.rebinds`, `stillfail.network_changes`, `stillfail.relay_reconnects`, `stillfail.dead_relays`

## Post-Release Cloud Trace Queries

1. **Android long-background wake failures (`end="quiet"` or `race="neither"`)**:
   - Filter `span.name = "mesh.wake"` + `stillfail.away_ms >= 60000` grouped by `service.version`, `stillfail.reconnect_relays`, `stillfail.dead_relays_cleared`, `stillfail.stuck_preserved`.
   - Correlate with `span.name = "mesh.race"` where `stillfail.wake = true` and `stillfail.race = "neither"` or `stillfail.main_timed_out = true`.
2. **Battery / idle wakeup regressions across releases**:
   - Filter `span.name = "mesh.health"` grouped by `service.version` & `os.type`: watch `steer_pings / (window_ms / 60000) / max(stations, 1)`, `pinned_endpoints > 0` rate, `pinned_links > 0` rate, `active_ticks / (idle_ticks + active_ticks)`, and `dials` / `rebinds` rate.
3. **Wake recovery HTTP fanout bloat**:
   - Filter `span.name = "station.back"` grouped by `service.version`: track p50/p95 of `stillfail.back.requests`, `stillfail.back.bytes`, `stillfail.back.opened_ms`, and `stillfail.back.event_ms`.
4. **Dragging smoothness, unbiased**:
   - Filter `span.name = "ui.hang_summary"` + `stillfail.sampled = true`, grouped by `service.version`, `stillfail.display_hz` and `stillfail.core_kind`: the share of drag frames over 8 ms, `sum(moved_over_8 + moved_laid_over_8) / sum(moved_frames + moved_laid_frames)`, and the share of sampled windows whose own such share is `>= 1%` (`0.01`).

## Push delivery and background prefetch telemetry

Push delivery spans cover the full path from station notice generation to cloud fanout, OS push arrival, and background prefetch (`notice.bring`), using only non-PII counts, booleans, enums, and latencies:

- `cloud.push.notify` (emitted by `stillfail-cloud` on `POST /v1/stations/notify` when `notices > 0` or `dismiss > 0`; status ERROR only when `failed > 0 && sent == 0`; sampled 100% on `failed`, `presence_timeout`, or `slow` >= 1000 ms, and 10% on healthy fast requests, tagged with `stillfail.sampled_reason`):
  - `stillfail.sample_rate` is 1 for failures, presence timeouts and slow calls, and 0.1 for healthy samples. Weight each span by `1 / stillfail.sample_rate` in counts, both sides of failure rates, and latency percentiles. Unweighted queries overrepresent failures and slow calls.
  - Stage timings: `stillfail.push.station_lag_ms` (`max(0, now - min(n.at))`), `stillfail.push.targets_ms`, `stillfail.push.presence_ms`, `stillfail.push.presence_timed_out`, `stillfail.push.deliver_ms`.
  - Counts: `stillfail.push.notices`, `stillfail.push.dismiss`, `stillfail.push.skipped_superseded` (still.fail's app of someone who has monoid's on the same platform), `stillfail.push.skipped_muted`, `stillfail.push.skipped_resting`, `stillfail.push.skipped_quieted`, `stillfail.push.sent`, `stillfail.push.failed`, `stillfail.push.gone`, plus per-provider `apns_sent` / `apns_failed`, `fcm_sent` / `fcm_failed`, `web_sent` / `web_failed`.
- `push.received` (emitted by `ClientCore` in `notice.pushed` when `provider` is passed; iOS `apns` reports it from `stillfail_host_pushed_apple.m` with `observed=true`, immediately recording `core_acquire_ms` and recording `at`/`delivery_ms` when invoked via `mb_core_pushed_info`):
  - `stillfail.push.provider` (`"fcm"` / `"apns"`), `stillfail.push.kind`, `stillfail.push.show`, `stillfail.push.reason` (`"shown" | "os_delivered" | "notify_off" | "resting" | "visible" | "kind_off" | "workspace_muted"`), `stillfail.push.delivery_ms` (`0..86400000` ms) or `stillfail.push.clock_skew_ms` (`< 0`), and `stillfail.push.core_acquire_ms`.
- `push.bring` (emitted by `ClientCore` in `notice.bring` on completion, timeout, cancellation, auth boundary, or skip):
  - `stillfail.push.provider`, `stillfail.push.outcome` (`"ok" | "timeout" | "cancelled" | "stale" | "skipped"`), `stillfail.push.bring_ms`, and `stillfail.push.core_acquire_ms`.

Post-release Cloud Trace queries:
- Cloud fanout latency & failure breakdown: filter `span.name = "cloud.push.notify"`, chart p50/p95 of `stillfail.push.station_lag_ms`, `stillfail.push.presence_ms`, `stillfail.push.deliver_ms`, and sum `stillfail.push.apns_failed` / `stillfail.push.fcm_failed` / `stillfail.push.presence_timed_out`.
- End-to-end OS push delivery latency & suppression mix: filter `span.name = "push.received"`, group by `stillfail.push.provider` and `stillfail.push.reason`, chart p50/p95 of `stillfail.push.delivery_ms` and `stillfail.push.core_acquire_ms`.
- Background prefetch reliability: filter `span.name = "push.bring"`, group by `stillfail.push.provider` and `stillfail.push.outcome`, track timeout/cancel rates and p50/p95 of `stillfail.push.bring_ms`.

## Classic mode adoption telemetry

Hourly at `:17 UTC` (when `GCP_TELEMETRY` is configured and the cloud is not forwarding), `stillfail-cloud`'s `reportClassicAdoption` scheduled task aggregates Classic mode enablement across `Directory` `users` and emits non-PII counts only (no account IDs, emails, or chat content; nothing exposed in the Admin Console):

- Cloud Logging (`service.name = "stillfail-cloud"`, `log.target = "classic"`, body `"classic adoption"`, severity `INFO`):
  - `log.origin` (`PUBLIC_ORIGIN` host; separates `app.still.fail` and `app.monoid.build` while both run independently — once `CLOUD_MOVED == 'on'` sets `FORWARD_TO` on `app.still.fail`, its cron exits early and `app.monoid.build` reports combined totals under `app.monoid.build`)
  - `log.users_total`, `log.users_enabled`, `log.users_active_7d`, `log.users_enabled_active_7d`
  - `log.switch_autoScroll`, `log.switch_composerOpen`, `log.switch_escStop`, `log.switch_instantReply`, `log.switch_stopOnEmpty`, `log.switch_workingStop`
- Cloud Trace root span (`root:cloud.classic.adoption`):
  - `stillfail.origin`
  - `stillfail.classic.users_total`, `stillfail.classic.users_enabled`, `stillfail.classic.users_active_7d`, `stillfail.classic.users_enabled_active_7d`
  - `stillfail.classic.switch.{autoScroll,composerOpen,escStop,instantReply,stopOnEmpty,workingStop}`
