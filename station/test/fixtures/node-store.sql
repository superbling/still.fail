-- What `Store.open` of the last station on Node (user_version 13) leaves of a store that was not there: every table, index and
-- trigger, and the rows it marks its builds done with. :now is the time it was opened at, :epoch what it draws once
-- (test/support/store/fresh.ts). Frozen: that station's store changes no more; what the station of today adds, it adds
-- as it opens one.
CREATE TABLE mesh_relay_tokens (
  hash TEXT PRIMARY KEY, scope TEXT NOT NULL, name TEXT NOT NULL,
  made_by TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE TABLE mesh_relay_registrations (
  scope TEXT NOT NULL, node TEXT NOT NULL, issuer TEXT NOT NULL,
  generation INTEGER NOT NULL, name TEXT NOT NULL, made_by TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(scope, node)
);
CREATE TABLE mesh_announcements (
 scope TEXT NOT NULL, node TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, signature TEXT NOT NULL,
 PRIMARY KEY(scope, node)
);
CREATE TABLE mesh_relay_records (
 scope TEXT NOT NULL, node TEXT NOT NULL, issuer TEXT NOT NULL, generation INTEGER NOT NULL,
 body TEXT NOT NULL, signature TEXT NOT NULL, PRIMARY KEY(scope,node)
);
CREATE TABLE sessions (
  key TEXT PRIMARY KEY,
  connect TEXT NOT NULL,
  scope TEXT NOT NULL,
  title TEXT,
  created_by TEXT,
  runtime TEXT NOT NULL,
  profile TEXT NOT NULL,
  profile_pinned INTEGER NOT NULL DEFAULT 0,
  profiles TEXT,
  model TEXT,
  effort TEXT,
  fast INTEGER,
  speed TEXT,
  tui INTEGER,
  afresh INTEGER,
  context INTEGER,
  context_before INTEGER,
  compactions INTEGER,
  runtime_session_id TEXT,
  workspace TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  running INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  archived_at INTEGER,
  archived_by TEXT,
  shown_at INTEGER,
  cwd TEXT,
  original_runtime TEXT,
  conv TEXT
, told_notes INTEGER, ws TEXT, came_from TEXT, began_on TEXT, cloud_evicted_at INTEGER);
CREATE TABLE session_compactions (
  session TEXT PRIMARY KEY,
  times TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE session_read_back (session TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE session_stations (session TEXT PRIMARY KEY, auto INTEGER NOT NULL DEFAULT 0, stations TEXT) WITHOUT ROWID;
CREATE TABLE threads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  surface TEXT NOT NULL,
  channel TEXT NOT NULL,
  thread_ts TEXT NOT NULL,
  title TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  archived_at INTEGER,
  home TEXT,
  hidden_at INTEGER,
  hidden_by TEXT,
  shown_at INTEGER,
  auto_title TEXT,
  auto_title_n INTEGER,
  auto_title_changes INTEGER NOT NULL DEFAULT 0,
  links TEXT,
  project TEXT,
  project_locked INTEGER NOT NULL DEFAULT 0,
  auto_project INTEGER NOT NULL DEFAULT 1,
  tags TEXT,
  default_hidden INTEGER NOT NULL DEFAULT 0, cloud_evicted_at INTEGER, project_rev INTEGER NOT NULL DEFAULT 0, agent_numbers TEXT,
  UNIQUE (surface, channel, thread_ts)
);
CREATE TABLE thread_sessions (
  thread INTEGER NOT NULL,
  session TEXT NOT NULL,
  connect TEXT NOT NULL,
  joined_at INTEGER NOT NULL,
  left_at INTEGER,
  PRIMARY KEY (thread, session)
);
CREATE TABLE slack_stops (
  session TEXT NOT NULL,
  connect TEXT NOT NULL,
  channel TEXT NOT NULL,
  thread_ts TEXT NOT NULL,
  event_ts TEXT NOT NULL,
  turn_id TEXT,
  PRIMARY KEY (session, connect, channel, thread_ts)
);
CREATE TABLE entries (
  thread INTEGER NOT NULL,
  n INTEGER NOT NULL,
  kind TEXT NOT NULL,
  target INTEGER,
  ts TEXT,
  author_kind TEXT NOT NULL,
  author TEXT NOT NULL,
  text TEXT,
  attachments TEXT,
  quotes TEXT,
  declared TEXT,
  at INTEGER NOT NULL,
  client TEXT,
  profile TEXT,
  runtime TEXT,
  options TEXT,
  card TEXT,
  proposal TEXT,
  from_bot INTEGER, letter TEXT, agent_identity TEXT, change TEXT, notice TEXT,
  PRIMARY KEY (thread, n)
);
CREATE TABLE proposal_outcomes (
  thread INTEGER NOT NULL,
  n INTEGER NOT NULL,
  status TEXT NOT NULL,
  project TEXT,
  resolved_by TEXT NOT NULL,
  resolved_at INTEGER NOT NULL,
  info_note TEXT,
  info_refs TEXT,
  info_synced INTEGER NOT NULL DEFAULT 0,
  info_op_id TEXT,
  PRIMARY KEY (thread, n)
);
CREATE TABLE deferred_files (
  thread INTEGER NOT NULL,
  n INTEGER NOT NULL,
  file_id TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  url TEXT,
  ord INTEGER NOT NULL,
  resolved_at INTEGER,
  thumb_url TEXT,
  width INTEGER,
  height INTEGER,
  upload_name TEXT,
  PRIMARY KEY (thread, n, file_id)
);
CREATE TABLE downloaded_files (
  scope TEXT NOT NULL,
  file_id TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  path TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (scope, file_id)
);
CREATE TABLE comma_router_once (
  -- A retry may still be finishing while an expired key is reused. Never reuse its identity.
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  thread INTEGER NOT NULL,
  n INTEGER NOT NULL,
  at INTEGER NOT NULL,
  pending INTEGER NOT NULL
);
CREATE TABLE comma_router_once_targets (
  id INTEGER NOT NULL,
  position INTEGER NOT NULL,
  session TEXT NOT NULL,
  PRIMARY KEY (id, position)
) WITHOUT ROWID;
CREATE TABLE comma_router_connects (
  thread INTEGER NOT NULL,
  connect TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (thread, connect)
);
CREATE TABLE comma_task_participants (
  thread INTEGER NOT NULL,
  connect TEXT NOT NULL,
  email TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (thread, connect, email)
);
CREATE TABLE deliveries (
  thread INTEGER NOT NULL,
  n INTEGER NOT NULL,
  session TEXT NOT NULL,
  delivered_at INTEGER,
  PRIMARY KEY (thread, n, session)
);
CREATE TABLE reads (
  viewer TEXT NOT NULL,
  thread INTEGER NOT NULL,
  n INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (viewer, thread)
);
CREATE TABLE hidden_chats (
  viewer TEXT NOT NULL,
  thread INTEGER NOT NULL,
  PRIMARY KEY (viewer, thread)
);
CREATE TABLE shown_chats (
  viewer TEXT NOT NULL,
  thread INTEGER NOT NULL,
  PRIMARY KEY (viewer, thread)
);
CREATE TABLE muted_chats (
  viewer TEXT NOT NULL,
  thread INTEGER NOT NULL,
  PRIMARY KEY (viewer, thread)
);
CREATE TABLE thread_mentions (
  viewer TEXT NOT NULL,
  thread INTEGER NOT NULL,
  n INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (viewer, thread)
);
CREATE TABLE profile_status (
  profile TEXT PRIMARY KEY,
  check_json TEXT, checked_at INTEGER,
  quota_json TEXT, quota_at INTEGER
);
CREATE TABLE bindings (
  connect TEXT PRIMARY KEY,
  session_key TEXT NOT NULL
);
CREATE TABLE turns (
  id TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  outcome TEXT,
  detail TEXT,
  declared TEXT,
  wait_seconds INTEGER,
  wait_for TEXT,
  need TEXT,
  about_thread INTEGER,
  about_n INTEGER,
  about_ts TEXT,
  wait_watch INTEGER
, profile TEXT, person TEXT, thread INTEGER);
CREATE TABLE processes (
  pgid INTEGER PRIMARY KEY,
  started_at INTEGER NOT NULL,
  runtime TEXT NOT NULL,
  label TEXT NOT NULL
);
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  name TEXT NOT NULL,
  command TEXT NOT NULL,
  cwd TEXT NOT NULL,
  port INTEGER,
  token TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL,
  pgid INTEGER,
  exit_code INTEGER,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  restarts INTEGER NOT NULL DEFAULT 0,
  log TEXT NOT NULL,
  watch INTEGER NOT NULL DEFAULT 0,
  queued INTEGER,
  screen INTEGER,
  size TEXT,
  small INTEGER,
  ran_at INTEGER
, kind TEXT, summary TEXT, run_count INTEGER NOT NULL DEFAULT 0, schedule_json TEXT, prompt TEXT, paused INTEGER NOT NULL DEFAULT 0, next_run_at INTEGER, last_slot TEXT, move_lease TEXT);
CREATE TABLE job_notices (
  job_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  text TEXT NOT NULL
);
CREATE TABLE identities (
  viewer TEXT NOT NULL,
  slack_user TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (viewer, slack_user)
);
CREATE TABLE folder_migrations (ws TEXT NOT NULL, sub TEXT NOT NULL, discovered TEXT NOT NULL, PRIMARY KEY (ws, sub));
CREATE TABLE user_folders (
  ws TEXT NOT NULL,
  sub TEXT NOT NULL,
  json TEXT NOT NULL,
  PRIMARY KEY (ws, sub)
);
CREATE TABLE pins (
  viewer TEXT NOT NULL,
  session TEXT NOT NULL,
  at INTEGER NOT NULL,
  folder TEXT,
  PRIMARY KEY (viewer, session)
);
CREATE TABLE widget_states (
  session TEXT NOT NULL,
  path TEXT NOT NULL,
  state TEXT NOT NULL,
  model TEXT,
  updated_at INTEGER NOT NULL,
  told_at INTEGER,
  PRIMARY KEY (session, path)
);
CREATE TABLE dismissed (
  viewer TEXT NOT NULL,
  thread INTEGER NOT NULL,
  n INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (viewer, thread, n)
);
CREATE TABLE kept_chats (
  viewer TEXT NOT NULL,
  thread INTEGER NOT NULL,
  PRIMARY KEY (viewer, thread)
);
CREATE TABLE kept_sends (viewer TEXT NOT NULL, workspace TEXT NOT NULL, thread INTEGER NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL, status INTEGER NOT NULL, headers TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (viewer, workspace, thread, key));
CREATE TABLE kept_writes (viewer TEXT NOT NULL, workspace TEXT NOT NULL, path TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL, status INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (viewer, workspace, path, key));
CREATE TABLE closed_cards (
  thread INTEGER NOT NULL,
  n INTEGER NOT NULL,
  viewer TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (thread, n)
);
CREATE TABLE card_choices (
  thread INTEGER NOT NULL,
  n INTEGER NOT NULL,
  session TEXT NOT NULL,
  ts TEXT,
  viewer TEXT NOT NULL,
  option TEXT NOT NULL,
  at INTEGER NOT NULL,
  told_at INTEGER,
  PRIMARY KEY (thread, n)
);
CREATE TABLE moved_notes (
  session TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  told_at INTEGER
);
CREATE TABLE usage (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  session TEXT NOT NULL,
  turn TEXT,
  thread INTEGER,
  person TEXT,
  profile TEXT,
  runtime TEXT NOT NULL,
  model TEXT,
  subagent INTEGER NOT NULL DEFAULT 0,
  fast INTEGER NOT NULL DEFAULT 0,
  input INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  cache_write_long INTEGER NOT NULL,
  output INTEGER NOT NULL,
  calls INTEGER NOT NULL DEFAULT 1,
  context INTEGER,
  context_window INTEGER
, rollup_counted INTEGER NOT NULL DEFAULT 0, gen_ms INTEGER NOT NULL DEFAULT 0, gen_output INTEGER NOT NULL DEFAULT 0);
CREATE TABLE runtime_sessions (
  session_key TEXT NOT NULL,
  id TEXT NOT NULL,
  profile TEXT,
  at INTEGER NOT NULL,
  runtime TEXT,
  PRIMARY KEY (session_key, id)
);
CREATE TABLE usage_files (
  path TEXT PRIMARY KEY,
  session TEXT,
  offset INTEGER NOT NULL,
  model TEXT
, counter_cutoff INTEGER, counter_anchor TEXT, speed TEXT);
CREATE TABLE opened_chats (
  child_station TEXT NOT NULL,
  child TEXT NOT NULL,
  parent_station TEXT NOT NULL,
  parent TEXT NOT NULL,
  key TEXT NOT NULL,
  title TEXT,
  link TEXT,
  state TEXT,
  created_at INTEGER NOT NULL, opener_title TEXT, led INTEGER,
  PRIMARY KEY (child_station, child)
);
CREATE TABLE chat_shares (
  session TEXT PRIMARY KEY,
  shared TEXT NOT NULL,
  write INTEGER NOT NULL DEFAULT 0,
  by TEXT NOT NULL,
  at INTEGER NOT NULL,
  thread INTEGER
);
CREATE TABLE relayed_to (
  connect TEXT NOT NULL,
  channel TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (connect, channel)
);
CREATE TABLE connect_threads (
  connect TEXT NOT NULL,
  channel TEXT NOT NULL,
  thread_ts TEXT NOT NULL,
  station TEXT NOT NULL,
  PRIMARY KEY (connect, channel, thread_ts)
);
CREATE TABLE remote_runs (
  job TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  session TEXT NOT NULL
);
CREATE TABLE transcript_lengths (
  session TEXT PRIMARY KEY,
  n INTEGER NOT NULL
);
CREATE TABLE session_usage (
  session TEXT PRIMARY KEY,
  usage TEXT NOT NULL
);
CREATE TABLE device_builds (
  id TEXT PRIMARY KEY,
  build INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE TABLE device_builds_since (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  at INTEGER NOT NULL
);
CREATE TABLE sidebar_orders (
  ws TEXT NOT NULL, sub TEXT NOT NULL, orders TEXT NOT NULL, PRIMARY KEY (ws, sub)
);
CREATE TABLE model_stars (
  ws TEXT NOT NULL,
  sub TEXT NOT NULL,
  stars TEXT NOT NULL,
  PRIMARY KEY (ws, sub)
);
CREATE TABLE progress_prefs (
  ws TEXT NOT NULL,
  sub TEXT NOT NULL,
  email TEXT NOT NULL,
  json TEXT NOT NULL,
  PRIMARY KEY (ws, sub)
);
CREATE TABLE reply_suggest_prefs (
  ws TEXT NOT NULL,
  sub TEXT NOT NULL,
  json TEXT NOT NULL,
  PRIMARY KEY (ws, sub)
);
CREATE TABLE inbox_state (
  ws TEXT NOT NULL,
  sub TEXT NOT NULL,
  json TEXT NOT NULL,
  PRIMARY KEY (ws, sub)
);
CREATE TABLE account_emails (
  ws TEXT NOT NULL,
  sub TEXT NOT NULL,
  email TEXT NOT NULL,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  cred_iat INTEGER NOT NULL DEFAULT 0,
  settled INTEGER NOT NULL DEFAULT 0,
  shown TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (ws, sub, email)
) WITHOUT ROWID;
CREATE TABLE workspace_settings (
  ws TEXT PRIMARY KEY,
  json TEXT NOT NULL
);
CREATE TABLE preset_projects (
  workspace TEXT NOT NULL,
  sub TEXT NOT NULL,
  json TEXT NOT NULL,
  meta TEXT,
  PRIMARY KEY (workspace, sub)
);
CREATE TABLE session_creators (
  session_key TEXT PRIMARY KEY,
  email_lower TEXT,
  sub TEXT NOT NULL,
  initial_folder TEXT
);
CREATE TABLE project_rename_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace TEXT NOT NULL,
  action TEXT NOT NULL DEFAULT 'rename',
  from_name TEXT NOT NULL,
  to_name TEXT NOT NULL,
  renamed_at INTEGER NOT NULL,
  wall_at INTEGER NOT NULL DEFAULT 0,
  origin_seq INTEGER NOT NULL DEFAULT 0,
  op_key TEXT,
  op_id TEXT,
  pending_peers TEXT NOT NULL DEFAULT '[]',
  pending_roster INTEGER NOT NULL DEFAULT 0,
  pending_info INTEGER NOT NULL DEFAULT 0,
  local_updated INTEGER NOT NULL DEFAULT 0,
  remote_updated INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE project_rename_op_keys (
  workspace TEXT NOT NULL,
  op_key TEXT NOT NULL,
  event_seq INTEGER NOT NULL,
  PRIMARY KEY (workspace, op_key)
);
CREATE TABLE board_drafts (
  ws TEXT NOT NULL,
  sub TEXT NOT NULL,
  drafts TEXT NOT NULL,
  PRIMARY KEY (ws, sub)
);
CREATE TABLE handed_over (
  session TEXT PRIMARY KEY,
  station TEXT NOT NULL,
  ws TEXT,
  thread INTEGER,
  there INTEGER,
  at INTEGER NOT NULL,
  vault_owners TEXT
);
CREATE TABLE cut_off_let_be (
  session TEXT PRIMARY KEY,
  turn TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE TABLE moved_in_sessions (
  session TEXT PRIMARY KEY
) WITHOUT ROWID;
CREATE TABLE handover_in (
  id TEXT PRIMARY KEY,
  ctx TEXT NOT NULL
);
CREATE TABLE cap_admitted (
  session TEXT PRIMARY KEY,
  profile TEXT NOT NULL,
  at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE profile_spent (
  account TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  spent_at INTEGER NOT NULL,
  until_at INTEGER NOT NULL,
  strikes INTEGER NOT NULL DEFAULT 1,
  is_api INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account, scope)
) WITHOUT ROWID;
CREATE TABLE host_15m (
  quarter INTEGER PRIMARY KEY,
  cpu_last_at INTEGER NOT NULL,
  cpu_up_ms INTEGER NOT NULL,
  cpu_core_ms INTEGER NOT NULL,
  cpu_peak_milli INTEGER NOT NULL,
  mem_last_at INTEGER NOT NULL,
  mem_up_ms INTEGER NOT NULL,
  mem_kib_ms INTEGER NOT NULL,
  mem_peak_kib INTEGER NOT NULL,
  cpus INTEGER NOT NULL,
  mem_total_kib INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE login_card_keys(login TEXT NOT NULL,thread INTEGER NOT NULL,n INTEGER NOT NULL,entry_rowid INTEGER NOT NULL,ts TEXT,
  PRIMARY KEY(login,thread,n)) WITHOUT ROWID;
CREATE TABLE login_card_meta(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL,scanned INTEGER NOT NULL,
        end_thread INTEGER,end_n INTEGER,cursor_thread INTEGER,cursor_n INTEGER,offset INTEGER) WITHOUT ROWID;
CREATE TABLE progress_last_post (author TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE active_watch_jobs (job TEXT PRIMARY KEY, session TEXT NOT NULL, token TEXT NOT NULL UNIQUE) WITHOUT ROWID;
CREATE TABLE active_other_jobs (session TEXT NOT NULL, job TEXT NOT NULL, PRIMARY KEY (session, job)) WITHOUT ROWID;
CREATE TABLE active_other_replaced (session TEXT NOT NULL, job TEXT NOT NULL, PRIMARY KEY (session, job)) WITHOUT ROWID;
CREATE TABLE job_ends_meta(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, complete INTEGER NOT NULL,
    cursor INTEGER, end_id INTEGER) WITHOUT ROWID;
CREATE TABLE job_ends(id TEXT PRIMARY KEY, state TEXT NOT NULL, ended_at INTEGER) WITHOUT ROWID;
CREATE TABLE job_ends_replaced(id TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE usage_files_session_meta(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, complete INTEGER NOT NULL,
    cursor INTEGER, end_id INTEGER) WITHOUT ROWID;
CREATE TABLE usage_files_session_by_path(path TEXT PRIMARY KEY, session TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE usage_files_by_session(session TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (session, path)) WITHOUT ROWID;
CREATE TABLE job_runs (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, trigger_kind TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, outcome TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', trigger_text TEXT NOT NULL DEFAULT '', turn_id TEXT, bound_at INTEGER, history_entry INTEGER, message_seq INTEGER, exit_code INTEGER);
CREATE TABLE move_job_stops (op TEXT PRIMARY KEY, session_key TEXT NOT NULL, job_id TEXT NOT NULL, snapshot TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE job_workload_meta(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, complete INTEGER NOT NULL,
    cursor INTEGER, end_id INTEGER) WITHOUT ROWID;
CREATE TABLE job_workload_by_id(id TEXT PRIMARY KEY, ended_at INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE job_workload_ended(
    ended_at INTEGER NOT NULL,
    id TEXT NOT NULL,
    is_remote INTEGER NOT NULL,
    scope TEXT NOT NULL,
    rr_session TEXT,
    started_at INTEGER NOT NULL,
    ran_at INTEGER,
    restarts INTEGER NOT NULL,
    exited_or_code INTEGER NOT NULL,
    PRIMARY KEY (ended_at, id)
  ) WITHOUT ROWID;
CREATE TABLE job_workload_replaced(id TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE turn_workload_meta(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, complete INTEGER NOT NULL,
    cursor INTEGER, end_id INTEGER) WITHOUT ROWID;
CREATE TABLE turn_workload_by_id(id TEXT PRIMARY KEY, ended_at INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE turn_workload_ended(
    ended_at INTEGER NOT NULL,
    id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    PRIMARY KEY (ended_at, id)
  ) WITHOUT ROWID;
CREATE TABLE entry_proposals (
    thread INTEGER NOT NULL,
    n INTEGER NOT NULL,
    proposal TEXT NOT NULL,
    PRIMARY KEY (thread, n)
  );
CREATE TABLE pending_proposals (
    thread INTEGER NOT NULL,
    author TEXT NOT NULL,
    name TEXT NOT NULL,
    id TEXT NOT NULL,
    payload TEXT NOT NULL,
    posted_ts TEXT,
    base_n INTEGER NOT NULL DEFAULT 0,
    sending INTEGER NOT NULL DEFAULT 0,
    connect TEXT NOT NULL DEFAULT '',
    history_cursor TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (thread, author, name)
  );
CREATE TABLE open_proposals (
    thread INTEGER NOT NULL,
    proposer TEXT NOT NULL,
    name TEXT NOT NULL,
    n INTEGER NOT NULL,
    PRIMARY KEY (thread, proposer, name, n)
  );
CREATE TABLE _project_index_meta (
    key TEXT PRIMARY KEY,
    val TEXT NOT NULL
  );
CREATE TABLE active_thread_index (
    ws TEXT NOT NULL,
    thread INTEGER NOT NULL,
    project TEXT,
    tags TEXT,
    PRIMARY KEY (ws, thread)
  );
CREATE TABLE active_thread_tags (
    ws TEXT NOT NULL,
    tag TEXT NOT NULL,
    thread INTEGER NOT NULL,
    PRIMARY KEY (ws, tag, thread)
  );
CREATE TABLE evicted_attachments (
  thread INTEGER NOT NULL,
  path TEXT NOT NULL,
  PRIMARY KEY (thread, path)
) WITHOUT ROWID;
CREATE TABLE cloud_archives (
  conversation_key TEXT NOT NULL,
  target_id TEXT NOT NULL,
  ws TEXT NOT NULL,
  archive_id TEXT NOT NULL,
  manifest_key TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  max_archived_at INTEGER NOT NULL,
  max_entry_n_json TEXT NOT NULL,
  has_chat INTEGER NOT NULL,
  has_transcripts INTEGER NOT NULL,
  uploaded_at INTEGER NOT NULL,
  evicted_at INTEGER,
  touched_at INTEGER,
  bytes_chat INTEGER NOT NULL DEFAULT 0,
  bytes_transcripts INTEGER NOT NULL DEFAULT 0,
  bytes_uploads INTEGER NOT NULL DEFAULT 0,
  origin TEXT NOT NULL DEFAULT '',
  target_scope TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (conversation_key, target_id)
);
CREATE TABLE cloud_evict_cooldown (id INTEGER PRIMARY KEY CHECK (id = 1), at INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE cloud_evict_drain (
  kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  keep_n INTEGER NOT NULL,
  evicted_at INTEGER NOT NULL,
  PRIMARY KEY (kind, target_id)
) WITHOUT ROWID;
CREATE TABLE cloud_archive_objects (
  target_id TEXT NOT NULL,
  key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  uploaded_at INTEGER NOT NULL, orig_sha256 TEXT, orig_size INTEGER, stored_sha256 TEXT, stored_size INTEGER, codec TEXT,
  PRIMARY KEY (target_id, key)
) WITHOUT ROWID;
CREATE TABLE cloud_delete_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_id TEXT NOT NULL,
  ws TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT '',
  conversation_key TEXT NOT NULL,
  archive_id TEXT NOT NULL,
  manifest_key TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL DEFAULT '',
  chat_key TEXT NOT NULL DEFAULT '',
  candidates_json TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  target_scope TEXT NOT NULL DEFAULT '',
  session_key TEXT NOT NULL DEFAULT '',
  session_created_at INTEGER NOT NULL DEFAULT 0,
  survivor TEXT NOT NULL DEFAULT '',
  removed_threads TEXT NOT NULL DEFAULT '[]',
  upload_transfers TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE cloud_fence_pins (
  scope TEXT PRIMARY KEY, owner TEXT NOT NULL, epoch INTEGER NOT NULL, revision INTEGER NOT NULL,
  hash TEXT NOT NULL, ledger TEXT, target_scope TEXT NOT NULL, ws TEXT NOT NULL, origin TEXT NOT NULL, target_id TEXT NOT NULL
);
CREATE TABLE cloud_catalog_upkeep (
  target_scope TEXT NOT NULL, ws TEXT NOT NULL, origin TEXT NOT NULL, target_id TEXT NOT NULL,
  pending_legacy INTEGER NOT NULL DEFAULT 0, swept_at INTEGER, pending_compaction INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(target_scope,ws,origin)
);
CREATE TABLE cloud_compactions (
  ws TEXT NOT NULL, target_id TEXT NOT NULL, target_scope TEXT NOT NULL,
  through_id INTEGER NOT NULL, retire_at INTEGER NOT NULL,
  PRIMARY KEY (ws,target_scope)
);
CREATE TABLE replica_retire_old_gens (
  ws TEXT NOT NULL,
  target_id TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  PRIMARY KEY (ws, target_id)
);
CREATE TABLE station_home_ws (id INTEGER PRIMARY KEY CHECK (id = 1), home TEXT NOT NULL, last_move TEXT NOT NULL DEFAULT '');
CREATE TABLE copy_deletions (id INTEGER PRIMARY KEY AUTOINCREMENT, ws TEXT NOT NULL, station TEXT NOT NULL DEFAULT '', session_key TEXT NOT NULL, session_created_at INTEGER NOT NULL, again INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '');
CREATE TABLE turn_sync_seq (seq INTEGER PRIMARY KEY AUTOINCREMENT, turn_id TEXT NOT NULL UNIQUE, thread_id INTEGER NOT NULL, session_key TEXT NOT NULL, ended_at INTEGER NOT NULL);
CREATE TABLE turn_sync_seq_meta (id INTEGER PRIMARY KEY CHECK (id = 1), complete INTEGER NOT NULL, last_rowid INTEGER NOT NULL DEFAULT 0, end_rowid INTEGER NOT NULL DEFAULT 0);
CREATE TABLE usage_span (id INTEGER PRIMARY KEY CHECK (id = 1), first_at INTEGER);
CREATE TABLE usage_totals (
  session TEXT NOT NULL,
  runtime TEXT NOT NULL,
  model TEXT NOT NULL,
  fast INTEGER NOT NULL,
  calls INTEGER NOT NULL,
  input INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  cache_write_long INTEGER NOT NULL,
  output INTEGER NOT NULL,
  PRIMARY KEY (session, runtime, model, fast)
) WITHOUT ROWID;
CREATE TABLE usage_compactions (
  at INTEGER NOT NULL,
  model TEXT NOT NULL,
  point INTEGER NOT NULL
);
CREATE TABLE usage_main_calls (
  session TEXT NOT NULL, at INTEGER NOT NULL, id TEXT NOT NULL, profile TEXT, model TEXT, context INTEGER,
  PRIMARY KEY (session, at, id)
) WITHOUT ROWID;
CREATE TABLE usage_compaction_events (id TEXT PRIMARY KEY, at INTEGER NOT NULL, model TEXT NOT NULL, point INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE usage_compaction_backfill (id INTEGER PRIMARY KEY CHECK (id = 1), after_rowid INTEGER, end_rowid INTEGER, done INTEGER NOT NULL);
CREATE TABLE usage_15m (scope TEXT NOT NULL, quarter INTEGER NOT NULL, session TEXT NOT NULL, thread INTEGER NOT NULL,
  person TEXT NOT NULL, profile TEXT NOT NULL, runtime TEXT NOT NULL, model TEXT NOT NULL, fast INTEGER NOT NULL,
  records INTEGER NOT NULL, calls INTEGER NOT NULL, input INTEGER NOT NULL, cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL, cache_write_long INTEGER NOT NULL, output INTEGER NOT NULL, gen_ms INTEGER NOT NULL DEFAULT 0, gen_output INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, quarter, session, thread, person, profile, runtime, model, fast)) WITHOUT ROWID;
CREATE TABLE usage_quarter_totals (scope TEXT NOT NULL, quarter INTEGER NOT NULL, calls INTEGER NOT NULL, tokens INTEGER NOT NULL,
  PRIMARY KEY (scope, quarter)) WITHOUT ROWID;
CREATE TABLE usage_scope_totals (scope TEXT PRIMARY KEY, calls INTEGER NOT NULL, tokens INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE usage_15m_meta (id INTEGER PRIMARY KEY CHECK (id = 1), since INTEGER);
CREATE TABLE usage_15m_replace (id TEXT PRIMARY KEY, at, session, thread, person, profile, runtime, model, fast, calls, input, cache_read, cache_write, cache_write_long, output, gen_ms, gen_output, counted INTEGER NOT NULL,
  scope TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE usage_cache_15m (scope TEXT NOT NULL, quarter INTEGER NOT NULL, session TEXT NOT NULL,
  profile TEXT NOT NULL, runtime TEXT NOT NULL, model TEXT NOT NULL, fast INTEGER NOT NULL,
  records INTEGER NOT NULL, calls INTEGER NOT NULL, total_in INTEGER NOT NULL, cache_read INTEGER NOT NULL, cont INTEGER NOT NULL, drop_count INTEGER NOT NULL, drop_hot INTEGER NOT NULL, drop_ttl INTEGER NOT NULL, drop_switch INTEGER NOT NULL, expected_tok INTEGER NOT NULL, lost_tok INTEGER NOT NULL, lost_1h INTEGER NOT NULL, lost_5m INTEGER NOT NULL, lost_in INTEGER NOT NULL, PRIMARY KEY (scope, quarter, session, profile, runtime, model, fast)) WITHOUT ROWID;
CREATE TABLE usage_cache_dirty (session TEXT PRIMARY KEY, since_at INTEGER, rev INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
CREATE TABLE usage_cache_fill (id INTEGER PRIMARY KEY CHECK (id = 1), after_at INTEGER, after_rowid INTEGER,
  until INTEGER NOT NULL, done INTEGER NOT NULL);
CREATE TABLE profile_quota_hours (
  profile TEXT NOT NULL,
  hour INTEGER NOT NULL,
  windows_json TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (profile, hour)
) WITHOUT ROWID;
CREATE TABLE usage_counter (id INTEGER PRIMARY KEY CHECK (id = 1), since INTEGER NOT NULL, through INTEGER NOT NULL);
CREATE TABLE remote_run_progress (id INTEGER PRIMARY KEY CHECK (id = 1), after_seq INTEGER, end_seq INTEGER, done INTEGER NOT NULL);
CREATE TABLE remote_run_lookup (ws TEXT NOT NULL, at INTEGER NOT NULL, seq INTEGER NOT NULL, job TEXT NOT NULL, session TEXT NOT NULL,
  PRIMARY KEY (ws, at, seq)) WITHOUT ROWID;
CREATE TABLE remote_run_by_time (at INTEGER NOT NULL, seq INTEGER NOT NULL, job TEXT NOT NULL, session TEXT NOT NULL,
  PRIMARY KEY (at, seq)) WITHOUT ROWID;
CREATE TABLE remote_run_by_job (job TEXT PRIMARY KEY, ws TEXT NOT NULL, at INTEGER NOT NULL, seq INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE remote_run_counts (ws TEXT PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE remote_run_total (id INTEGER PRIMARY KEY CHECK (id = 1), n INTEGER NOT NULL);
CREATE TABLE thread_state (
  thread INTEGER PRIMARY KEY,
  last_n INTEGER NOT NULL,
  said_n INTEGER,
  person_n INTEGER,
  letters INTEGER NOT NULL
, said_other_n INTEGER, said_other_known INTEGER NOT NULL DEFAULT 0);
CREATE TABLE thread_people (
  thread INTEGER NOT NULL,
  author TEXT NOT NULL,
  first_n INTEGER NOT NULL,
  PRIMARY KEY (thread, author)
) WITHOUT ROWID;
CREATE TABLE session_first (
  session TEXT PRIMARY KEY,
  thread INTEGER NOT NULL,
  n INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE letters (
  thread INTEGER NOT NULL,
  n INTEGER NOT NULL,
  ts TEXT NOT NULL,
  author_kind TEXT NOT NULL,
  author TEXT NOT NULL,
  text TEXT NOT NULL,
  attachments TEXT,
  at INTEGER NOT NULL,
  letter TEXT NOT NULL,
  PRIMARY KEY (thread, n)
);
CREATE TABLE letter_deliveries (
  thread INTEGER NOT NULL,
  n INTEGER NOT NULL,
  session TEXT NOT NULL,
  delivered_at INTEGER,
  PRIMARY KEY (thread, n, session)
);
CREATE TABLE attachment_changes (
        rev INTEGER PRIMARY KEY AUTOINCREMENT, thread INTEGER NOT NULL, letter INTEGER NOT NULL, n INTEGER NOT NULL,
        UNIQUE(thread, letter, n)
      );
CREATE TABLE agent_writers(thread INTEGER NOT NULL, author TEXT NOT NULL, src INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (thread, author, src, n)) WITHOUT ROWID;
CREATE TABLE agent_writers_said_meta(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, complete INTEGER NOT NULL, cursor INTEGER, end_id INTEGER) WITHOUT ROWID;
CREATE TABLE agent_writers_letters_meta(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, complete INTEGER NOT NULL, cursor INTEGER, end_id INTEGER) WITHOUT ROWID;
CREATE TABLE post_blocks(thread INTEGER NOT NULL, author TEXT NOT NULL, bucket INTEGER NOT NULL,
        PRIMARY KEY(thread,author,bucket)) WITHOUT ROWID;
CREATE TABLE post_blocks_replaced(thread INTEGER NOT NULL, author TEXT NOT NULL, bucket INTEGER NOT NULL,
        PRIMARY KEY(thread,author,bucket)) WITHOUT ROWID;
CREATE TABLE post_blocks_meta(id INTEGER PRIMARY KEY CHECK (id = 1), fresh INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE post_blocks_coverage(thread INTEGER PRIMARY KEY, cursor INTEGER, complete INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE workspace_activity (ws TEXT NOT NULL, session TEXT NOT NULL,
        PRIMARY KEY (ws, session)) WITHOUT ROWID;
CREATE TABLE workspace_activity_replaced (ws TEXT NOT NULL, session TEXT NOT NULL,
        PRIMARY KEY (ws, session)) WITHOUT ROWID;
CREATE TABLE workspace_activity_meta (id INTEGER PRIMARY KEY CHECK (id = 1), cursor TEXT, complete INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE session_recover_waits (session TEXT PRIMARY KEY, awake_deadline INTEGER) WITHOUT ROWID;
CREATE TABLE session_recover_turn_stage (session TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE session_recover_session_stage (session TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE session_recover_wait_meta (id INTEGER PRIMARY KEY CHECK (id = 1), cursor TEXT, complete INTEGER NOT NULL);
CREATE TABLE session_awake_deadlines (deadline INTEGER NOT NULL, session TEXT NOT NULL, PRIMARY KEY (deadline, session)) WITHOUT ROWID;
CREATE TABLE session_awake_wait_meta (id INTEGER PRIMARY KEY CHECK (id = 1), cursor TEXT, complete INTEGER NOT NULL);
CREATE TABLE session_count_meta (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, last_rowid INTEGER,
        end_rowid INTEGER, complete INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE session_count_seen (session TEXT PRIMARY KEY, connect TEXT NOT NULL, ws TEXT) WITHOUT ROWID;
CREATE TABLE session_count_replaced (session TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE session_count_totals (kind INTEGER NOT NULL, ws TEXT NOT NULL, n INTEGER NOT NULL,
        PRIMARY KEY (kind, ws)) WITHOUT ROWID;
CREATE TABLE session_count_groups (kind INTEGER NOT NULL, ws TEXT NOT NULL, connect TEXT NOT NULL, n INTEGER NOT NULL,
        PRIMARY KEY (kind, ws, connect)) WITHOUT ROWID;
CREATE TABLE session_list_meta (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, last_rowid INTEGER,
        end_rowid INTEGER, complete INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE session_list_rows (kind INTEGER NOT NULL, ws TEXT NOT NULL, archived INTEGER NOT NULL,
        connect TEXT NOT NULL, session TEXT NOT NULL, PRIMARY KEY (kind, ws, archived, connect, session)) WITHOUT ROWID;
CREATE TABLE session_list_replaced (session TEXT PRIMARY KEY, kind INTEGER NOT NULL, ws TEXT NOT NULL,
        archived INTEGER NOT NULL, connect TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE session_binding_meta (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, last_rowid INTEGER,
        end_rowid INTEGER, complete INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE session_binding_rows (session TEXT NOT NULL, binding_rowid INTEGER NOT NULL, connect TEXT,
        PRIMARY KEY (session, binding_rowid)) WITHOUT ROWID;
CREATE TABLE session_binding_replaced (binding_rowid INTEGER PRIMARY KEY, session TEXT NOT NULL, connect TEXT);
CREATE TABLE archive_mark_meta (kind TEXT PRIMARY KEY, version INTEGER NOT NULL, last_rowid INTEGER,
        end_rowid INTEGER, complete INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE archive_pin_rows (session TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY (session, position)) WITHOUT ROWID;
CREATE TABLE archive_keep_rows (thread INTEGER NOT NULL, position INTEGER NOT NULL, PRIMARY KEY (thread, position)) WITHOUT ROWID;
CREATE TABLE archive_pin_replaced (position INTEGER PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE archive_keep_replaced (position INTEGER PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE session_up_job_meta (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, fresh INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE session_up_job_scopes (session TEXT PRIMARY KEY, last_rowid INTEGER, end_rowid INTEGER, complete INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE session_up_job_rows (session TEXT NOT NULL, job_rowid INTEGER NOT NULL, PRIMARY KEY (session, job_rowid)) WITHOUT ROWID;
CREATE TABLE session_up_job_replaced (job_rowid INTEGER PRIMARY KEY, session TEXT NOT NULL);
CREATE TABLE workspace_up_meta(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL,phase INTEGER NOT NULL,
        last_port,last_rowid INTEGER,running_end INTEGER,guard_end INTEGER,guard_last INTEGER,port_batches INTEGER NOT NULL,
        ready INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE workspace_up_sessions(session TEXT PRIMARY KEY,scope INTEGER NOT NULL,ws TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE workspace_up_session_replaced(session TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE job_name_first_meta(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE job_name_first(owner TEXT PRIMARY KEY,thread INTEGER NOT NULL UNIQUE,best INTEGER,after_session TEXT,
        through_session TEXT,restart INTEGER NOT NULL DEFAULT 0,ready INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
CREATE TABLE card_outcomes (
  thread INTEGER NOT NULL,
  n INTEGER NOT NULL,
  author TEXT NOT NULL,
  labels TEXT NOT NULL,
  answered INTEGER NOT NULL,
  said INTEGER NOT NULL,
  PRIMARY KEY (thread, n)
) WITHOUT ROWID;
CREATE TABLE usage_chat_stats (thread INTEGER PRIMARY KEY, place TEXT NOT NULL, live INTEGER NOT NULL,
  archived INTEGER NOT NULL, cards INTEGER NOT NULL, picked INTEGER NOT NULL);
CREATE TABLE usage_chat_members (thread INTEGER NOT NULL, session TEXT NOT NULL, ws TEXT, present INTEGER NOT NULL,
  PRIMARY KEY (thread, session)) WITHOUT ROWID;
CREATE TABLE usage_chat_cards (thread INTEGER NOT NULL, n INTEGER NOT NULL, picked INTEGER NOT NULL,
  PRIMARY KEY (thread, n)) WITHOUT ROWID;
CREATE TABLE usage_chat_dirty (session TEXT PRIMARY KEY, thread_after INTEGER) WITHOUT ROWID;
CREATE TABLE usage_chat_dirty_scope (session TEXT NOT NULL, kind INTEGER NOT NULL, ws TEXT NOT NULL,
  PRIMARY KEY (session, kind, ws)) WITHOUT ROWID;
CREATE TABLE usage_chat_scopes (thread INTEGER NOT NULL, kind INTEGER NOT NULL, ws TEXT NOT NULL,
  PRIMARY KEY (thread, kind, ws)) WITHOUT ROWID;
CREATE TABLE usage_chat_totals (kind INTEGER NOT NULL, ws TEXT NOT NULL, place TEXT NOT NULL,
  chats INTEGER NOT NULL, archived INTEGER NOT NULL, cards INTEGER NOT NULL, picked INTEGER NOT NULL,
  PRIMARY KEY (kind, ws, place)) WITHOUT ROWID;
CREATE TABLE usage_chat_progress (id INTEGER PRIMARY KEY CHECK (id = 1), stage INTEGER NOT NULL,
  thread_after INTEGER, thread_end INTEGER, member_after INTEGER, member_end INTEGER,
  card_thread INTEGER, card_n INTEGER, card_end_thread INTEGER, card_end_n INTEGER, done INTEGER NOT NULL);
CREATE TABLE session_turns (
  session TEXT PRIMARY KEY,
  n INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE session_turns_guard (
  session TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  boundary_at INTEGER NOT NULL,
  boundary_rowid INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE session_work (
  session TEXT PRIMARY KEY,
  ms INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE session_work_from (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  at INTEGER NOT NULL
);
CREATE TABLE pending_cards (
  thread INTEGER PRIMARY KEY,
  n INTEGER NOT NULL
);
CREATE TABLE pending_cards_from (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  entry INTEGER NOT NULL
);
CREATE TABLE pending_system_cards (
  thread INTEGER NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (thread, n)
) WITHOUT ROWID;
CREATE TABLE said_state_guard(thread INTEGER PRIMARY KEY, token TEXT NOT NULL,
          author TEXT, other_n INTEGER, ready INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
CREATE TABLE sidebar_said(thread INTEGER PRIMARY KEY, head_n INTEGER NOT NULL, n INTEGER, other_n INTEGER, token TEXT) WITHOUT ROWID;
CREATE TABLE archive_last_meta(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL,
          epoch TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE archive_last_guard(thread INTEGER PRIMARY KEY,epoch TEXT NOT NULL,
          before_n INTEGER,at INTEGER,ready INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE widget_source_meta (id INTEGER PRIMARY KEY CHECK (id=1), version INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE widget_source_scopes (thread INTEGER PRIMARY KEY, last_n INTEGER, end_n INTEGER, complete INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE widget_source_rows (thread INTEGER NOT NULL, n INTEGER NOT NULL, slot INTEGER NOT NULL,
        path TEXT NOT NULL, at INTEGER NOT NULL, name, PRIMARY KEY(thread,n,slot)) WITHOUT ROWID;
CREATE TABLE widget_source_invalid (thread INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(thread,n)) WITHOUT ROWID;
CREATE TABLE widget_source_changed (thread INTEGER NOT NULL, n INTEGER NOT NULL, existed INTEGER NOT NULL,
        attachments TEXT, at INTEGER, dirty INTEGER NOT NULL, PRIMARY KEY(thread,n)) WITHOUT ROWID;
CREATE TABLE cc_index_meta (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE cc_sessions (session TEXT PRIMARY KEY, scan_after INTEGER, scan_end INTEGER,
        complete INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
CREATE TABLE cc_session_rows (session TEXT NOT NULL, thread INTEGER NOT NULL, surface TEXT,
        created_at INTEGER, last_at INTEGER, name_present INTEGER NOT NULL DEFAULT 0, name_has_last INTEGER, name_last_at, name_created_at INTEGER, PRIMARY KEY(session,thread)) WITHOUT ROWID;
CREATE TABLE cc_session_dirty (session TEXT NOT NULL, thread INTEGER NOT NULL,
        PRIMARY KEY(session,thread)) WITHOUT ROWID;
CREATE TABLE cc_order_dispatch (thread INTEGER PRIMARY KEY, after_session TEXT, through_session TEXT NOT NULL);
CREATE TABLE cc_order_turn (id INTEGER PRIMARY KEY CHECK(id=1), after_thread INTEGER, through_thread INTEGER);
CREATE TABLE session_chat_meta (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE session_chat_scopes (
    session TEXT PRIMARY KEY, scan_after INTEGER, scan_end INTEGER, complete INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID;
CREATE TABLE session_chat_rows (
    session TEXT NOT NULL, has_last INTEGER NOT NULL, last_at NOT NULL, created_at INTEGER NOT NULL, thread INTEGER NOT NULL,
    PRIMARY KEY(session,has_last DESC,last_at DESC,created_at DESC,thread DESC)
  ) WITHOUT ROWID;
CREATE TABLE latest_thread_meta(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE latest_thread_scopes(session TEXT PRIMARY KEY,scan_after INTEGER,scan_end INTEGER,
        complete INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
CREATE TABLE latest_thread_rows(session TEXT NOT NULL,has_last INTEGER NOT NULL,last_delivery INTEGER NOT NULL,
        joined_at NOT NULL,member_rowid INTEGER NOT NULL,thread INTEGER NOT NULL,
        PRIMARY KEY(session,has_last DESC,last_delivery DESC,joined_at DESC,member_rowid DESC)) WITHOUT ROWID;
CREATE TABLE latest_thread_members(thread INTEGER NOT NULL,session TEXT NOT NULL,
        PRIMARY KEY(thread,session)) WITHOUT ROWID;
CREATE TABLE latest_thread_changed(session TEXT NOT NULL,thread INTEGER NOT NULL,old_valid INTEGER NOT NULL,
        old_has INTEGER NOT NULL,old_last INTEGER NOT NULL,old_joined,old_member INTEGER,
        PRIMARY KEY(session,thread)) WITHOUT ROWID;
CREATE TABLE latest_thread_updating(session TEXT NOT NULL,thread INTEGER NOT NULL,old_valid INTEGER NOT NULL,
        old_has INTEGER NOT NULL,old_last INTEGER NOT NULL,old_joined,old_member INTEGER,
        PRIMARY KEY(session,thread)) WITHOUT ROWID;
CREATE TABLE latest_thread_change_ids(op INTEGER NOT NULL,id INTEGER NOT NULL,PRIMARY KEY(op,id)) WITHOUT ROWID;
CREATE TABLE card_post_meta (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE card_post_scopes (thread INTEGER PRIMARY KEY, last_n INTEGER, end_n INTEGER, phase INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE card_posts (thread INTEGER NOT NULL,n INTEGER NOT NULL,PRIMARY KEY(thread,n)) WITHOUT ROWID;
CREATE TABLE card_post_changed (thread INTEGER NOT NULL,n INTEGER NOT NULL,PRIMARY KEY(thread,n)) WITHOUT ROWID;
INSERT INTO login_card_meta (id, version, scanned, end_thread, end_n, cursor_thread, cursor_n, offset) VALUES (1, 1, 1, NULL, NULL, NULL, NULL, NULL);
INSERT INTO job_ends_meta (id, version, complete, cursor, end_id) VALUES (1, 1, 1, NULL, NULL);
INSERT INTO usage_files_session_meta (id, version, complete, cursor, end_id) VALUES (1, 1, 1, NULL, NULL);
INSERT INTO job_workload_meta (id, version, complete, cursor, end_id) VALUES (1, 1, 1, NULL, NULL);
INSERT INTO turn_workload_meta (id, version, complete, cursor, end_id) VALUES (1, 1, 1, NULL, NULL);
INSERT INTO _project_index_meta (key, val) VALUES ('active_idx_v1', '1');
INSERT INTO _project_index_meta (key, val) VALUES ('open_proposals_v2', '1');
INSERT INTO turn_sync_seq_meta (id, complete, last_rowid, end_rowid) VALUES (1, 1, 0, 0);
INSERT INTO usage_span (id, first_at) VALUES (1, NULL);
INSERT INTO usage_compaction_backfill (id, after_rowid, end_rowid, done) VALUES (1, NULL, NULL, 1);
INSERT INTO usage_15m_meta (id, since) VALUES (1, NULL);
INSERT INTO usage_cache_fill (id, after_at, after_rowid, until, done) VALUES (1, NULL, NULL, :now, 1);
INSERT INTO usage_counter (id, since, through) VALUES (1, :now, :now);
INSERT INTO remote_run_progress (id, after_seq, end_seq, done) VALUES (1, NULL, NULL, 1);
INSERT INTO remote_run_total (id, n) VALUES (1, 0);
INSERT INTO agent_writers_said_meta (id, version, complete, cursor, end_id) VALUES (1, 1, 1, NULL, NULL);
INSERT INTO agent_writers_letters_meta (id, version, complete, cursor, end_id) VALUES (1, 1, 1, NULL, NULL);
INSERT INTO post_blocks_meta (id, fresh) VALUES (1, 1);
INSERT INTO workspace_activity_meta (id, cursor, complete) VALUES (1, NULL, 1);
INSERT INTO session_recover_wait_meta (id, cursor, complete) VALUES (1, NULL, 1);
INSERT INTO session_awake_wait_meta (id, cursor, complete) VALUES (1, NULL, 1);
INSERT INTO session_count_meta (id, version, last_rowid, end_rowid, complete) VALUES (1, 1, NULL, NULL, 1);
INSERT INTO session_list_meta (id, version, last_rowid, end_rowid, complete) VALUES (1, 1, NULL, NULL, 1);
INSERT INTO session_binding_meta (id, version, last_rowid, end_rowid, complete) VALUES (1, 1, NULL, NULL, 1);
INSERT INTO archive_mark_meta (kind, version, last_rowid, end_rowid, complete) VALUES ('kept', 1, NULL, NULL, 1);
INSERT INTO archive_mark_meta (kind, version, last_rowid, end_rowid, complete) VALUES ('pins', 1, NULL, NULL, 1);
INSERT INTO session_up_job_meta (id, version, fresh) VALUES (1, 1, 1);
INSERT INTO workspace_up_meta (id, version, phase, last_port, last_rowid, running_end, guard_end, guard_last, port_batches, ready) VALUES (1, 1, 0, NULL, NULL, NULL, NULL, NULL, 0, 1);
INSERT INTO job_name_first_meta (id, version) VALUES (1, 1);
INSERT INTO usage_chat_progress (id, stage, thread_after, thread_end, member_after, member_end, card_thread, card_n, card_end_thread, card_end_n, done) VALUES (1, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1);
INSERT INTO session_work_from (id, at) VALUES (1, :now);
INSERT INTO pending_cards_from (id, entry) VALUES (1, 0);
INSERT INTO archive_last_meta (id, version, epoch) VALUES (1, 1, :epoch);
INSERT INTO widget_source_meta (id, version) VALUES (1, 1);
INSERT INTO cc_index_meta (id, version) VALUES (1, 1);
INSERT INTO cc_order_turn (id, after_thread, through_thread) VALUES (1, NULL, NULL);
INSERT INTO session_chat_meta (id, version) VALUES (1, 1);
INSERT INTO latest_thread_meta (id, version) VALUES (1, 1);
INSERT INTO card_post_meta (id, version) VALUES (1, 1);
CREATE VIEW merged AS
  SELECT m.thread, m.n, m.ts, m.author_kind, m.author,
    CASE WHEN e.n IS NULL THEN m.text ELSE e.text END AS text,
    CASE WHEN e.n IS NULL THEN m.attachments ELSE e.attachments END AS attachments,
    CASE WHEN e.n IS NULL THEN m.quotes ELSE e.quotes END AS quotes,
    m.declared, m.client, m.agent_identity, m.at AS created_at, e.at AS edited_at, m.letter, m.from_bot
  FROM entries m
  LEFT JOIN entries e ON e.thread = m.thread
    AND e.n = (SELECT MAX(x.n) FROM entries x WHERE x.thread = m.thread AND x.target = m.n)
  WHERE m.kind = 'message';
CREATE INDEX mesh_relay_tokens_scope ON mesh_relay_tokens(scope, expires);
CREATE INDEX sessions_live ON sessions (last_active_at) WHERE archived_at IS NULL;
CREATE INDEX sessions_live_profile ON sessions (profile, key) WHERE archived_at IS NULL;
CREATE INDEX sessions_running ON sessions (key) WHERE running = 1;
CREATE INDEX thread_sessions_session ON thread_sessions (session);
CREATE INDEX threads_at ON threads (channel, thread_ts);
CREATE UNIQUE INDEX entries_ts ON entries (thread, ts) WHERE ts IS NOT NULL;
CREATE INDEX entries_people_by_n ON entries (thread, n) WHERE author_kind = 'person' AND kind = 'message';
CREATE INDEX deferred_files_by_id ON deferred_files (thread, file_id, n, ord);
CREATE INDEX deferred_files_unresolved ON deferred_files (thread, n, ord) WHERE resolved_at IS NULL;
CREATE INDEX downloaded_files_at ON downloaded_files (at);
CREATE INDEX comma_router_once_age ON comma_router_once (at);
CREATE INDEX comma_router_once_thread ON comma_router_once (thread);
CREATE INDEX comma_router_once_target_session ON comma_router_once_targets (session, id);
CREATE INDEX deliveries_pending ON deliveries (session) WHERE delivered_at IS NULL;
CREATE INDEX deliveries_session ON deliveries (session, thread);
CREATE INDEX deliveries_taken ON deliveries (session, delivered_at) WHERE delivered_at IS NOT NULL;
CREATE INDEX turns_by_session ON turns (session_key, started_at);
CREATE INDEX turns_ended ON turns (ended_at);
CREATE INDEX jobs_by_session ON jobs (session_key);
CREATE INDEX jobs_state ON jobs (state);
CREATE INDEX jobs_up ON jobs (state, port);
CREATE INDEX job_notices_by_job ON job_notices (job_id, at);
CREATE INDEX kept_sends_at ON kept_sends(at);
CREATE INDEX kept_sends_thread ON kept_sends(thread, at);
CREATE INDEX kept_writes_at ON kept_writes(at);
CREATE INDEX card_choices_untold ON card_choices (session, at) WHERE told_at IS NULL;
CREATE INDEX usage_at ON usage (at);
CREATE INDEX usage_session ON usage (session, at);
CREATE INDEX runtime_sessions_by_id ON runtime_sessions (id);
CREATE INDEX sessions_by_runtime_id ON sessions (runtime_session_id) WHERE runtime_session_id IS NOT NULL;
CREATE INDEX opened_chats_by_key ON opened_chats (parent_station, parent, key, child_station);
CREATE INDEX progress_prefs_by_email ON progress_prefs (ws, email);
CREATE INDEX session_creators_by_email ON session_creators (email_lower, sub) WHERE email_lower IS NOT NULL;
CREATE INDEX project_rename_events_ws_seq ON project_rename_events (workspace, seq);
CREATE INDEX project_rename_events_ws_at ON project_rename_events (workspace, renamed_at);
CREATE UNIQUE INDEX project_rename_events_ws_op ON project_rename_events (workspace, op_key) WHERE op_key IS NOT NULL;
CREATE UNIQUE INDEX project_rename_events_ws_opid ON project_rename_events (workspace, op_id) WHERE op_id IS NOT NULL;
CREATE INDEX profile_spent_until ON profile_spent(until_at);
CREATE INDEX entries_people_since ON entries (thread, at) WHERE author_kind = 'person' AND kind = 'message';
CREATE INDEX closed_cards_thread_at ON closed_cards (thread, at);
CREATE INDEX entries_edits ON entries (thread, target, n) WHERE target IS NOT NULL;
CREATE INDEX threads_home ON threads (home) WHERE home IS NOT NULL;
CREATE INDEX threads_own ON threads (surface) WHERE home IS NULL AND hidden_at IS NULL;
CREATE INDEX entries_letters ON entries (thread, n) WHERE letter IS NOT NULL;
CREATE INDEX entries_login_cards ON entries (thread, n) WHERE card LIKE '%"login"%';
CREATE INDEX login_card_keys_by_entry ON login_card_keys(thread,n,login);
CREATE INDEX login_card_keys_by_rowid ON login_card_keys(entry_rowid,login);
CREATE INDEX login_card_keys_by_ts ON login_card_keys(thread,ts,login) WHERE ts IS NOT NULL;
CREATE INDEX entries_options ON entries (thread, n) WHERE options IS NOT NULL;
CREATE INDEX entries_cards ON entries (thread, n) WHERE card IS NOT NULL;
CREATE INDEX active_watch_jobs_session ON active_watch_jobs (session);
CREATE INDEX active_other_remote_jobs ON active_other_jobs (job)
      WHERE job >= 'remote_' AND job < 'remote`';
CREATE INDEX job_runs_by_job ON job_runs (job_id, started_at DESC);
CREATE INDEX job_runs_by_turn ON job_runs (turn_id) WHERE turn_id IS NOT NULL AND outcome = 'running';
CREATE INDEX jobs_schedule_due ON jobs (next_run_at) WHERE kind = 'schedule' AND state = 'running' AND paused = 0 AND next_run_at IS NOT NULL;
CREATE INDEX jobs_schedule_paused ON jobs (session_key) WHERE kind = 'schedule' AND state = 'paused';
CREATE INDEX job_runs_unbound ON job_runs (outcome) WHERE outcome = 'running' AND turn_id IS NULL;
CREATE INDEX jobs_schedule_by_session ON jobs (session_key, started_at DESC) WHERE kind = 'schedule';
CREATE INDEX sessions_by_connect ON sessions (connect, ws);
CREATE INDEX sessions_ws ON sessions (key, ws);
CREATE INDEX sessions_of_ws ON sessions (COALESCE(ws, ''), key);
CREATE INDEX sessions_conv ON sessions (conv, key);
CREATE INDEX sessions_conv_todo ON sessions (key) WHERE scope = 'thread' AND conv IS NULL;
CREATE INDEX sessions_conv_grouped ON sessions (conv, key) WHERE conv IS NOT NULL AND conv != key;
CREATE INDEX threads_project ON threads (project, id) WHERE project IS NOT NULL AND project != '';
CREATE INDEX threads_tags ON threads (id) WHERE tags IS NOT NULL;
CREATE INDEX open_proposals_thread_n ON open_proposals (thread, n);
CREATE INDEX active_thread_index_project
    ON active_thread_index (ws, project, thread)
    WHERE project IS NOT NULL;
CREATE INDEX active_thread_index_thread
    ON active_thread_index (thread, ws);
CREATE INDEX active_thread_tags_thread
    ON active_thread_tags (ws, thread);
CREATE INDEX deferred_files_by_upload_name ON deferred_files (upload_name);
CREATE INDEX deferred_files_by_file_id ON deferred_files (file_id);
CREATE INDEX cloud_archives_ws_evicted ON cloud_archives (ws, evicted_at);
CREATE INDEX cloud_archives_evicted ON cloud_archives (target_id, conversation_key) WHERE evicted_at IS NOT NULL;
CREATE INDEX threads_cloud_evicted ON threads (id) WHERE cloud_evicted_at IS NOT NULL;
CREATE INDEX sessions_cloud_evicted ON sessions (key) WHERE cloud_evicted_at IS NOT NULL;
CREATE INDEX cloud_delete_queue_target ON cloud_delete_queue (target_id, id);
CREATE INDEX cloud_delete_priority ON cloud_delete_queue(attempts,id) WHERE attempts=0 OR (length(origin)=64 AND origin NOT GLOB '*[^0-9a-f]*');
CREATE INDEX cloud_pin_targets ON cloud_fence_pins(target_scope,ws,origin);
CREATE INDEX cloud_pin_ws ON cloud_fence_pins(ws,origin);
CREATE INDEX cloud_delete_domain ON cloud_delete_queue(ws,target_scope,id);
CREATE INDEX turn_sync_seq_thread ON turn_sync_seq (thread_id, seq);
CREATE INDEX turn_sync_seq_hist ON turn_sync_seq (thread_id, ended_at, turn_id);
CREATE INDEX turn_sync_seq_session ON turn_sync_seq (session_key, thread_id);
CREATE INDEX usage_compactions_at ON usage_compactions (at);
CREATE INDEX usage_compaction_events_at ON usage_compaction_events (at);
CREATE INDEX usage_15m_session ON usage_15m (session, scope, quarter);
CREATE INDEX usage_15m_quarter ON usage_15m (quarter, scope);
CREATE INDEX usage_cache_15m_quarter ON usage_cache_15m (quarter);
CREATE INDEX usage_cache_15m_session ON usage_cache_15m (session);
CREATE INDEX profile_quota_hours_hour ON profile_quota_hours (hour);
CREATE INDEX entries_said ON entries (thread, n, author_kind, author, letter) WHERE kind = 'message' AND letter IS NULL;
CREATE INDEX letter_deliveries_pending ON letter_deliveries (session) WHERE delivered_at IS NULL;
CREATE INDEX attachment_changes_page ON attachment_changes(thread, letter, rev);
CREATE INDEX session_list_connect ON session_list_rows (archived, connect, kind, ws, session);
CREATE INDEX workspace_up_sessions_scope ON workspace_up_sessions(scope,ws,session);
CREATE INDEX job_name_first_best ON job_name_first(best);
CREATE INDEX usage_chat_members_session ON usage_chat_members (session, thread);
CREATE INDEX usage_chat_members_session_present ON usage_chat_members (session, present, thread);
CREATE INDEX usage_chat_members_workspace ON usage_chat_members (thread, present, ws);
CREATE INDEX usage_chat_dirty_scope_workspace ON usage_chat_dirty_scope (kind, ws, session);
CREATE INDEX entries_agent_at ON entries (thread, at) WHERE kind = 'message' AND author_kind = 'agent';
CREATE INDEX turns_by_end ON turns (session_key, ended_at);
CREATE INDEX turns_by_session_thread ON turns (session_key, started_at) WHERE thread IS NOT NULL;
CREATE INDEX session_usage_unpriced ON session_usage (session) WHERE json_valid(usage) AND json_extract(usage, '$.unpricedCalls') > 0;
CREATE INDEX turns_waiting ON turns (ended_at) WHERE declared IN ('block', 'need_help', 'need_human', 'need_decision');
CREATE INDEX sessions_put_away ON sessions (archived_at, key) WHERE archived_at IS NOT NULL;
CREATE INDEX threads_put_away ON threads (hidden_at, id) WHERE hidden_at IS NOT NULL;
CREATE INDEX sessions_models ON sessions (created_by, created_at, runtime, model);
CREATE INDEX thread_sessions_thread_joined ON thread_sessions (thread, joined_at) WHERE connect != 'chat';
CREATE INDEX sessions_archived_key ON sessions ((archived_at IS NOT NULL), key, archived_at) WHERE archived_at IS NOT NULL;
CREATE INDEX sessions_efforts ON sessions (created_by, runtime, model, created_at, effort);
CREATE INDEX widget_source_by_path ON widget_source_rows (thread,path,at DESC,n,slot);
CREATE INDEX cc_session_order ON cc_session_rows(session,last_at DESC,created_at DESC,thread DESC)
        WHERE surface != 'chat';
CREATE INDEX cc_rows_thread ON cc_session_rows(thread,session);
CREATE TRIGGER sessions_original_runtime AFTER UPDATE OF runtime ON sessions
    WHEN OLD.runtime IS NOT NEW.runtime AND OLD.original_runtime IS NULL AND NEW.original_runtime IS NULL BEGIN
      UPDATE sessions SET original_runtime = OLD.runtime WHERE key = NEW.key AND original_runtime IS NULL;
    END;
CREATE TRIGGER login_card_keys_insert AFTER INSERT ON entries WHEN (NEW.kind='message' AND NEW.author_kind='agent' AND NEW.card LIKE '%"login"%') OR EXISTS(SELECT 1 FROM login_card_keys WHERE (login_card_keys.thread=NEW.thread AND login_card_keys.n=NEW.n)
  OR login_card_keys.entry_rowid=NEW.rowid OR (NEW.ts IS NOT NULL AND login_card_keys.thread=NEW.thread AND login_card_keys.ts=NEW.ts)) BEGIN
  DELETE FROM login_card_keys WHERE ((login_card_keys.thread=NEW.thread AND login_card_keys.n=NEW.n)
  OR login_card_keys.entry_rowid=NEW.rowid OR (NEW.ts IS NOT NULL AND login_card_keys.thread=NEW.thread AND login_card_keys.ts=NEW.ts)) AND NOT EXISTS (
  SELECT 1 FROM entries e WHERE e.rowid=login_card_keys.entry_rowid AND e.thread=login_card_keys.thread
    AND e.n=login_card_keys.n AND e.ts IS login_card_keys.ts AND e.kind='message' AND e.author_kind='agent'
    AND e.card LIKE '%"login":"' || login_card_keys.login || '"%');
  INSERT INTO login_card_keys(login,thread,n,entry_rowid,ts)
  SELECT k.login,k.thread,k.n,k.entry_rowid,k.ts FROM (
    WITH RECURSIVE targets AS (
      SELECT e.thread,e.n,e.rowid AS entry_rowid,e.ts,lower(e.card) AS rest
      FROM (SELECT rowid AS id FROM entries WHERE thread=NEW.thread AND n=NEW.n
  UNION SELECT rowid FROM entries WHERE rowid=NEW.rowid
  UNION SELECT rowid FROM entries WHERE NEW.ts IS NOT NULL AND thread=NEW.thread AND ts=NEW.ts) p CROSS JOIN entries e ON e.rowid=p.id
      WHERE e.kind='message' AND e.author_kind='agent' AND e.card LIKE '%"login"%'
    ), fragments(thread,n,entry_rowid,ts,rest) AS (
      SELECT thread,n,entry_rowid,ts,rest FROM targets
      UNION ALL
      SELECT thread,n,entry_rowid,ts,substr(rest,instr(rest,'"login":"')+9)
      FROM fragments WHERE instr(rest,'"login":"')>0
    ), tails AS (
      SELECT thread,n,entry_rowid,ts,substr(rest,instr(rest,'"login":"')+9) AS tail
      FROM fragments WHERE instr(rest,'"login":"')>0
    ), tokens AS (
      SELECT thread,n,entry_rowid,ts,substr(tail,1,instr(tail,'"')-1) AS login
      FROM tails WHERE instr(tail,'"')>0
    )
    SELECT DISTINCT login,thread,n,entry_rowid,ts FROM tokens
    WHERE length(login) BETWEEN 1 AND 40 AND login NOT GLOB '*[^0-9a-z]*'
  ) k WHERE NOT EXISTS (SELECT 1 FROM login_card_keys x WHERE x.login=k.login AND x.thread=k.thread AND x.n=k.n);
END;
CREATE TRIGGER login_card_keys_update_same AFTER UPDATE ON entries WHEN OLD.thread IS NEW.thread AND OLD.n IS NEW.n
  AND OLD.rowid IS NEW.rowid AND OLD.ts IS NEW.ts AND (OLD.kind IS NOT NEW.kind
  OR OLD.author_kind IS NOT NEW.author_kind OR OLD.card IS NOT NEW.card) AND ((NEW.kind='message' AND NEW.author_kind='agent' AND NEW.card LIKE '%"login"%') OR EXISTS(SELECT 1 FROM login_card_keys WHERE (login_card_keys.thread=NEW.thread AND login_card_keys.n=NEW.n)
  OR login_card_keys.entry_rowid=NEW.rowid OR (NEW.ts IS NOT NULL AND login_card_keys.thread=NEW.thread AND login_card_keys.ts=NEW.ts))) BEGIN
  DELETE FROM login_card_keys WHERE ((login_card_keys.thread=NEW.thread AND login_card_keys.n=NEW.n)) AND NOT EXISTS (
  SELECT 1 FROM entries e WHERE e.rowid=login_card_keys.entry_rowid AND e.thread=login_card_keys.thread
    AND e.n=login_card_keys.n AND e.ts IS login_card_keys.ts AND e.kind='message' AND e.author_kind='agent'
    AND e.card LIKE '%"login":"' || login_card_keys.login || '"%');
  INSERT INTO login_card_keys(login,thread,n,entry_rowid,ts)
  SELECT k.login,k.thread,k.n,k.entry_rowid,k.ts FROM (
    WITH RECURSIVE targets AS (
      SELECT e.thread,e.n,e.rowid AS entry_rowid,e.ts,lower(e.card) AS rest
      FROM (SELECT rowid AS id FROM entries WHERE thread=NEW.thread AND n=NEW.n) p CROSS JOIN entries e ON e.rowid=p.id
      WHERE e.kind='message' AND e.author_kind='agent' AND e.card LIKE '%"login"%'
    ), fragments(thread,n,entry_rowid,ts,rest) AS (
      SELECT thread,n,entry_rowid,ts,rest FROM targets
      UNION ALL
      SELECT thread,n,entry_rowid,ts,substr(rest,instr(rest,'"login":"')+9)
      FROM fragments WHERE instr(rest,'"login":"')>0
    ), tails AS (
      SELECT thread,n,entry_rowid,ts,substr(rest,instr(rest,'"login":"')+9) AS tail
      FROM fragments WHERE instr(rest,'"login":"')>0
    ), tokens AS (
      SELECT thread,n,entry_rowid,ts,substr(tail,1,instr(tail,'"')-1) AS login
      FROM tails WHERE instr(tail,'"')>0
    )
    SELECT DISTINCT login,thread,n,entry_rowid,ts FROM tokens
    WHERE length(login) BETWEEN 1 AND 40 AND login NOT GLOB '*[^0-9a-z]*'
  ) k WHERE NOT EXISTS (SELECT 1 FROM login_card_keys x WHERE x.login=k.login AND x.thread=k.thread AND x.n=k.n);
END;
CREATE TRIGGER login_card_keys_update_moved AFTER UPDATE ON entries WHEN (OLD.thread IS NOT NEW.thread OR OLD.n IS NOT NEW.n
  OR OLD.rowid IS NOT NEW.rowid OR OLD.ts IS NOT NEW.ts) AND ((NEW.kind='message' AND NEW.author_kind='agent' AND NEW.card LIKE '%"login"%') OR EXISTS(SELECT 1 FROM login_card_keys WHERE (login_card_keys.thread=OLD.thread AND login_card_keys.n=OLD.n)
  OR login_card_keys.entry_rowid=OLD.rowid OR (OLD.ts IS NOT NULL AND login_card_keys.thread=OLD.thread AND login_card_keys.ts=OLD.ts)) OR EXISTS(SELECT 1 FROM login_card_keys WHERE (login_card_keys.thread=NEW.thread AND login_card_keys.n=NEW.n)
  OR login_card_keys.entry_rowid=NEW.rowid OR (NEW.ts IS NOT NULL AND login_card_keys.thread=NEW.thread AND login_card_keys.ts=NEW.ts))) BEGIN
  DELETE FROM login_card_keys WHERE ((login_card_keys.thread=OLD.thread AND login_card_keys.n=OLD.n)
  OR login_card_keys.entry_rowid=OLD.rowid OR (OLD.ts IS NOT NULL AND login_card_keys.thread=OLD.thread AND login_card_keys.ts=OLD.ts) OR (login_card_keys.thread=NEW.thread AND login_card_keys.n=NEW.n)
  OR login_card_keys.entry_rowid=NEW.rowid OR (NEW.ts IS NOT NULL AND login_card_keys.thread=NEW.thread AND login_card_keys.ts=NEW.ts)) AND NOT EXISTS (
  SELECT 1 FROM entries e WHERE e.rowid=login_card_keys.entry_rowid AND e.thread=login_card_keys.thread
    AND e.n=login_card_keys.n AND e.ts IS login_card_keys.ts AND e.kind='message' AND e.author_kind='agent'
    AND e.card LIKE '%"login":"' || login_card_keys.login || '"%');
  INSERT INTO login_card_keys(login,thread,n,entry_rowid,ts)
  SELECT k.login,k.thread,k.n,k.entry_rowid,k.ts FROM (
    WITH RECURSIVE targets AS (
      SELECT e.thread,e.n,e.rowid AS entry_rowid,e.ts,lower(e.card) AS rest
      FROM (SELECT rowid AS id FROM entries WHERE thread=OLD.thread AND n=OLD.n
  UNION SELECT rowid FROM entries WHERE rowid=OLD.rowid
  UNION SELECT rowid FROM entries WHERE OLD.ts IS NOT NULL AND thread=OLD.thread AND ts=OLD.ts UNION SELECT rowid AS id FROM entries WHERE thread=NEW.thread AND n=NEW.n
  UNION SELECT rowid FROM entries WHERE rowid=NEW.rowid
  UNION SELECT rowid FROM entries WHERE NEW.ts IS NOT NULL AND thread=NEW.thread AND ts=NEW.ts) p CROSS JOIN entries e ON e.rowid=p.id
      WHERE e.kind='message' AND e.author_kind='agent' AND e.card LIKE '%"login"%'
    ), fragments(thread,n,entry_rowid,ts,rest) AS (
      SELECT thread,n,entry_rowid,ts,rest FROM targets
      UNION ALL
      SELECT thread,n,entry_rowid,ts,substr(rest,instr(rest,'"login":"')+9)
      FROM fragments WHERE instr(rest,'"login":"')>0
    ), tails AS (
      SELECT thread,n,entry_rowid,ts,substr(rest,instr(rest,'"login":"')+9) AS tail
      FROM fragments WHERE instr(rest,'"login":"')>0
    ), tokens AS (
      SELECT thread,n,entry_rowid,ts,substr(tail,1,instr(tail,'"')-1) AS login
      FROM tails WHERE instr(tail,'"')>0
    )
    SELECT DISTINCT login,thread,n,entry_rowid,ts FROM tokens
    WHERE length(login) BETWEEN 1 AND 40 AND login NOT GLOB '*[^0-9a-z]*'
  ) k WHERE NOT EXISTS (SELECT 1 FROM login_card_keys x WHERE x.login=k.login AND x.thread=k.thread AND x.n=k.n);
END;
CREATE TRIGGER login_card_keys_delete AFTER DELETE ON entries WHEN EXISTS(SELECT 1 FROM login_card_keys WHERE (login_card_keys.thread=OLD.thread AND login_card_keys.n=OLD.n)
  OR login_card_keys.entry_rowid=OLD.rowid OR (OLD.ts IS NOT NULL AND login_card_keys.thread=OLD.thread AND login_card_keys.ts=OLD.ts)) BEGIN
  DELETE FROM login_card_keys WHERE ((login_card_keys.thread=OLD.thread AND login_card_keys.n=OLD.n)
  OR login_card_keys.entry_rowid=OLD.rowid OR (OLD.ts IS NOT NULL AND login_card_keys.thread=OLD.thread AND login_card_keys.ts=OLD.ts)) AND NOT EXISTS (
  SELECT 1 FROM entries e WHERE e.rowid=login_card_keys.entry_rowid AND e.thread=login_card_keys.thread
    AND e.n=login_card_keys.n AND e.ts IS login_card_keys.ts AND e.kind='message' AND e.author_kind='agent'
    AND e.card LIKE '%"login":"' || login_card_keys.login || '"%');
  INSERT INTO login_card_keys(login,thread,n,entry_rowid,ts)
  SELECT k.login,k.thread,k.n,k.entry_rowid,k.ts FROM (
    WITH RECURSIVE targets AS (
      SELECT e.thread,e.n,e.rowid AS entry_rowid,e.ts,lower(e.card) AS rest
      FROM (SELECT rowid AS id FROM entries WHERE thread=OLD.thread AND n=OLD.n
  UNION SELECT rowid FROM entries WHERE rowid=OLD.rowid
  UNION SELECT rowid FROM entries WHERE OLD.ts IS NOT NULL AND thread=OLD.thread AND ts=OLD.ts) p CROSS JOIN entries e ON e.rowid=p.id
      WHERE e.kind='message' AND e.author_kind='agent' AND e.card LIKE '%"login"%'
    ), fragments(thread,n,entry_rowid,ts,rest) AS (
      SELECT thread,n,entry_rowid,ts,rest FROM targets
      UNION ALL
      SELECT thread,n,entry_rowid,ts,substr(rest,instr(rest,'"login":"')+9)
      FROM fragments WHERE instr(rest,'"login":"')>0
    ), tails AS (
      SELECT thread,n,entry_rowid,ts,substr(rest,instr(rest,'"login":"')+9) AS tail
      FROM fragments WHERE instr(rest,'"login":"')>0
    ), tokens AS (
      SELECT thread,n,entry_rowid,ts,substr(tail,1,instr(tail,'"')-1) AS login
      FROM tails WHERE instr(tail,'"')>0
    )
    SELECT DISTINCT login,thread,n,entry_rowid,ts FROM tokens
    WHERE length(login) BETWEEN 1 AND 40 AND login NOT GLOB '*[^0-9a-z]*'
  ) k WHERE NOT EXISTS (SELECT 1 FROM login_card_keys x WHERE x.login=k.login AND x.thread=k.thread AND x.n=k.n);
END;
CREATE TRIGGER default_hidden_asked AFTER INSERT ON entries
WHEN NEW.kind = 'message' AND (NEW.card IS NOT NULL OR NEW.options IS NOT NULL) BEGIN
  UPDATE threads SET default_hidden = 0 WHERE id = NEW.thread AND default_hidden = 1;
END;
CREATE TRIGGER progress_last_post_add AFTER INSERT ON entries
WHEN NEW.author_kind='agent' AND NEW.kind='message' BEGIN
  INSERT INTO progress_last_post(author,at) VALUES(NEW.author,NEW.at)
  ON CONFLICT(author) DO UPDATE SET at=excluded.at WHERE excluded.at>progress_last_post.at;
END;
CREATE TRIGGER active_watch_job_add AFTER INSERT ON jobs
        WHEN (NEW.state = 'running' AND NEW.watch <> 0)
          OR EXISTS (SELECT 1 FROM active_watch_jobs WHERE job = NEW.id OR token = NEW.token) BEGIN
        DELETE FROM active_watch_jobs WHERE job = NEW.id OR token = NEW.token;
        INSERT INTO active_watch_jobs SELECT NEW.id, NEW.session_key, NEW.token WHERE NEW.state = 'running' AND NEW.watch <> 0;
      END;
CREATE TRIGGER active_watch_job_change AFTER UPDATE OF id, session_key, state, watch, token ON jobs
        WHEN (OLD.id IS NOT NEW.id OR OLD.session_key IS NOT NEW.session_key OR OLD.state IS NOT NEW.state
          OR OLD.watch IS NOT NEW.watch OR OLD.token IS NOT NEW.token)
          AND ((OLD.state = 'running' AND OLD.watch <> 0) OR (NEW.state = 'running' AND NEW.watch <> 0)
            OR EXISTS (SELECT 1 FROM active_watch_jobs WHERE job = NEW.id OR token = NEW.token)) BEGIN
        DELETE FROM active_watch_jobs WHERE job IN (OLD.id, NEW.id) OR token = NEW.token;
        INSERT INTO active_watch_jobs SELECT NEW.id, NEW.session_key, NEW.token WHERE NEW.state = 'running' AND NEW.watch <> 0;
      END;
CREATE TRIGGER active_watch_job_drop AFTER DELETE ON jobs WHEN OLD.state = 'running' AND OLD.watch <> 0 BEGIN
        DELETE FROM active_watch_jobs WHERE job = OLD.id;
      END;
CREATE TRIGGER active_other_job_before_add BEFORE INSERT ON jobs
        WHEN EXISTS (SELECT 1 FROM active_other_replaced)
          OR EXISTS (SELECT 1 FROM jobs WHERE id = NEW.id OR token = NEW.token) BEGIN
        DELETE FROM active_other_replaced WHERE session IS NOT NULL;
        INSERT INTO active_other_replaced
          SELECT session_key, id FROM jobs WHERE (id = NEW.id OR token = NEW.token) AND state = 'running' AND watch = 0;
      END;
CREATE TRIGGER active_other_job_add AFTER INSERT ON jobs
        WHEN (NEW.state = 'running' AND NEW.watch = 0) OR EXISTS (SELECT 1 FROM active_other_replaced) BEGIN
        DELETE FROM active_other_jobs WHERE (session, job) IN (SELECT session, job FROM active_other_replaced);
        DELETE FROM active_other_replaced WHERE session IS NOT NULL;
        INSERT INTO active_other_jobs SELECT NEW.session_key, NEW.id WHERE NEW.state = 'running' AND NEW.watch = 0;
      END;
CREATE TRIGGER active_other_job_before_change BEFORE UPDATE OF id, session_key, state, watch, token ON jobs
        WHEN OLD.id IS NOT NEW.id OR OLD.token IS NOT NEW.token OR EXISTS (SELECT 1 FROM active_other_replaced) BEGIN
        DELETE FROM active_other_replaced WHERE session IS NOT NULL;
        INSERT INTO active_other_replaced SELECT session_key, id FROM jobs
          WHERE (OLD.id IS NOT NEW.id OR OLD.token IS NOT NEW.token) AND id <> OLD.id
            AND (id = NEW.id OR token = NEW.token) AND state = 'running' AND watch = 0;
      END;
CREATE TRIGGER active_other_job_change AFTER UPDATE OF id, session_key, state, watch, token ON jobs
        WHEN ((OLD.id IS NOT NEW.id OR OLD.session_key IS NOT NEW.session_key OR OLD.state IS NOT NEW.state
          OR OLD.watch IS NOT NEW.watch) AND ((OLD.state = 'running' AND OLD.watch = 0) OR (NEW.state = 'running' AND NEW.watch = 0)))
          OR EXISTS (SELECT 1 FROM active_other_replaced) BEGIN
        DELETE FROM active_other_jobs WHERE (session = OLD.session_key AND job = OLD.id)
          OR (session, job) IN (SELECT session, job FROM active_other_replaced);
        DELETE FROM active_other_replaced WHERE session IS NOT NULL;
        INSERT INTO active_other_jobs SELECT NEW.session_key, NEW.id WHERE NEW.state = 'running' AND NEW.watch = 0;
      END;
CREATE TRIGGER active_other_job_drop AFTER DELETE ON jobs WHEN OLD.state = 'running' AND OLD.watch = 0 BEGIN
        DELETE FROM active_other_jobs WHERE session = OLD.session_key AND job = OLD.id;
      END;
CREATE TRIGGER job_ends_before_add BEFORE INSERT ON jobs
    WHEN EXISTS (SELECT 1 FROM job_ends_replaced) OR EXISTS (SELECT 1 FROM jobs WHERE id = NEW.id OR token = NEW.token) BEGIN
    DELETE FROM job_ends_replaced WHERE id IS NOT NULL;
    INSERT OR IGNORE INTO job_ends_replaced SELECT id FROM jobs WHERE (id = NEW.id OR token = NEW.token) AND id IS NOT NULL;
  END;
CREATE TRIGGER job_ends_add AFTER INSERT ON jobs BEGIN DELETE FROM job_ends WHERE id IN (NEW.id) OR id IN (SELECT id FROM job_ends_replaced);
  INSERT OR REPLACE INTO job_ends(id, state, ended_at)
    SELECT id, state, ended_at FROM jobs WHERE (id IN (NEW.id) OR id IN (SELECT id FROM job_ends_replaced)) AND id IS NOT NULL;
  DELETE FROM job_ends_replaced WHERE id IS NOT NULL; END;
CREATE TRIGGER job_ends_before_change BEFORE UPDATE OF id, token ON jobs
    WHEN OLD.id IS NOT NEW.id OR OLD.token IS NOT NEW.token OR EXISTS (SELECT 1 FROM job_ends_replaced) BEGIN
    DELETE FROM job_ends_replaced WHERE id IS NOT NULL;
    INSERT OR IGNORE INTO job_ends_replaced SELECT id FROM jobs
      WHERE (id = NEW.id OR token = NEW.token) AND id IS NOT OLD.id AND id IS NOT NULL;
  END;
CREATE TRIGGER job_ends_change AFTER UPDATE OF id, state, ended_at, token ON jobs
    WHEN OLD.id IS NOT NEW.id OR OLD.state IS NOT NEW.state OR OLD.ended_at IS NOT NEW.ended_at
      OR EXISTS (SELECT 1 FROM job_ends_replaced) BEGIN DELETE FROM job_ends WHERE id IN (OLD.id, NEW.id) OR id IN (SELECT id FROM job_ends_replaced);
  INSERT OR REPLACE INTO job_ends(id, state, ended_at)
    SELECT id, state, ended_at FROM jobs WHERE (id IN (OLD.id, NEW.id) OR id IN (SELECT id FROM job_ends_replaced)) AND id IS NOT NULL;
  DELETE FROM job_ends_replaced WHERE id IS NOT NULL; END;
CREATE TRIGGER job_ends_drop AFTER DELETE ON jobs WHEN OLD.id IS NOT NULL BEGIN
    DELETE FROM job_ends WHERE id = OLD.id;
  END;
CREATE TRIGGER usage_files_session_path_add AFTER INSERT ON usage_files_session_by_path BEGIN
    INSERT OR IGNORE INTO usage_files_by_session(session, path) VALUES (NEW.session, NEW.path);
  END;
CREATE TRIGGER usage_files_session_path_drop AFTER DELETE ON usage_files_session_by_path BEGIN
    DELETE FROM usage_files_by_session WHERE session = OLD.session AND path = OLD.path;
  END;
CREATE TRIGGER usage_files_session_path_change AFTER UPDATE ON usage_files_session_by_path
    WHEN OLD.session IS NOT NEW.session OR OLD.path IS NOT NEW.path BEGIN
    DELETE FROM usage_files_by_session WHERE session = OLD.session AND path = OLD.path;
    INSERT OR IGNORE INTO usage_files_by_session(session, path) VALUES (NEW.session, NEW.path);
  END;
CREATE TRIGGER usage_files_session_add AFTER INSERT ON usage_files BEGIN DELETE FROM usage_files_session_by_path WHERE path IN (NEW.path);
  INSERT OR REPLACE INTO usage_files_session_by_path(path, session)
    SELECT path, session FROM usage_files WHERE path IN (NEW.path) AND path IS NOT NULL AND session IS NOT NULL; END;
CREATE TRIGGER usage_files_session_change AFTER UPDATE OF path, session ON usage_files
    WHEN OLD.path IS NOT NEW.path OR OLD.session IS NOT NEW.session BEGIN DELETE FROM usage_files_session_by_path WHERE path IN (OLD.path, NEW.path);
  INSERT OR REPLACE INTO usage_files_session_by_path(path, session)
    SELECT path, session FROM usage_files WHERE path IN (OLD.path, NEW.path) AND path IS NOT NULL AND session IS NOT NULL; END;
CREATE TRIGGER usage_files_session_drop AFTER DELETE ON usage_files WHEN OLD.path IS NOT NULL BEGIN
    DELETE FROM usage_files_session_by_path WHERE path = OLD.path;
  END;
CREATE TRIGGER job_workload_id_add AFTER INSERT ON job_workload_by_id BEGIN
    INSERT OR REPLACE INTO job_workload_ended(
    ended_at, id, is_remote, scope, rr_session, started_at, ran_at, restarts, exited_or_code)
    SELECT ended_at, id,
      CASE WHEN substr(session_key, 1, 7) = 'remote:' THEN 1 ELSE 0 END,
      CASE WHEN substr(session_key, 1, 7) = 'remote:' THEN
    CASE WHEN instr(substr(session_key, 8), ':') > 1 AND instr(substr(substr(session_key, 8), 1, instr(substr(session_key, 8), ':') - 1), '/') = 0 AND instr(substr(session_key, 8 + instr(substr(session_key, 8), ':')), ':') > 1 AND instr(substr(session_key, 8 + instr(substr(session_key, 8), ':')), ':') < length(substr(session_key, 8 + instr(substr(session_key, 8), ':'))) AND instr(substr(substr(session_key, 8 + instr(substr(session_key, 8), ':')), 1, instr(substr(session_key, 8 + instr(substr(session_key, 8), ':')), ':') - 1), '/') = 0
      THEN substr(substr(session_key, 8), 1, instr(substr(session_key, 8), ':') - 1) ELSE '' END
  ELSE session_key END,
      CASE WHEN substr(session_key, 1, 7) = 'remote:' AND ran_at IS NULL AND COALESCE(restarts, 0) = 0 THEN session_key ELSE NULL END,
      started_at, ran_at, COALESCE(restarts, 0),
      CASE WHEN state = 'exited' OR exit_code IS NOT NULL THEN 1 ELSE 0 END
    FROM jobs WHERE id = NEW.id AND ended_at = NEW.ended_at AND COALESCE(watch, 0) = 0 AND port IS NULL;
  END;
CREATE TRIGGER job_workload_id_drop AFTER DELETE ON job_workload_by_id BEGIN
    DELETE FROM job_workload_ended WHERE ended_at = OLD.ended_at AND id = OLD.id;
  END;
CREATE TRIGGER job_workload_id_change AFTER UPDATE ON job_workload_by_id BEGIN
    DELETE FROM job_workload_ended WHERE ended_at = OLD.ended_at AND id = OLD.id;
    INSERT OR REPLACE INTO job_workload_ended(
    ended_at, id, is_remote, scope, rr_session, started_at, ran_at, restarts, exited_or_code)
    SELECT ended_at, id,
      CASE WHEN substr(session_key, 1, 7) = 'remote:' THEN 1 ELSE 0 END,
      CASE WHEN substr(session_key, 1, 7) = 'remote:' THEN
    CASE WHEN instr(substr(session_key, 8), ':') > 1 AND instr(substr(substr(session_key, 8), 1, instr(substr(session_key, 8), ':') - 1), '/') = 0 AND instr(substr(session_key, 8 + instr(substr(session_key, 8), ':')), ':') > 1 AND instr(substr(session_key, 8 + instr(substr(session_key, 8), ':')), ':') < length(substr(session_key, 8 + instr(substr(session_key, 8), ':'))) AND instr(substr(substr(session_key, 8 + instr(substr(session_key, 8), ':')), 1, instr(substr(session_key, 8 + instr(substr(session_key, 8), ':')), ':') - 1), '/') = 0
      THEN substr(substr(session_key, 8), 1, instr(substr(session_key, 8), ':') - 1) ELSE '' END
  ELSE session_key END,
      CASE WHEN substr(session_key, 1, 7) = 'remote:' AND ran_at IS NULL AND COALESCE(restarts, 0) = 0 THEN session_key ELSE NULL END,
      started_at, ran_at, COALESCE(restarts, 0),
      CASE WHEN state = 'exited' OR exit_code IS NOT NULL THEN 1 ELSE 0 END
    FROM jobs WHERE id = NEW.id AND ended_at = NEW.ended_at AND COALESCE(watch, 0) = 0 AND port IS NULL;
  END;
CREATE TRIGGER job_workload_before_add BEFORE INSERT ON jobs
    WHEN EXISTS (SELECT 1 FROM job_workload_replaced) OR EXISTS (SELECT 1 FROM jobs WHERE id = NEW.id OR token = NEW.token) BEGIN
    DELETE FROM job_workload_replaced WHERE id IS NOT NULL;
    INSERT OR IGNORE INTO job_workload_replaced SELECT id FROM jobs WHERE (id = NEW.id OR token = NEW.token) AND id IS NOT NULL;
  END;
CREATE TRIGGER job_workload_add AFTER INSERT ON jobs
    WHEN (NEW.ended_at IS NOT NULL AND COALESCE(NEW.watch, 0) = 0 AND NEW.port IS NULL)
      OR EXISTS (SELECT 1 FROM job_workload_replaced) BEGIN DELETE FROM job_workload_by_id WHERE id IN (NEW.id) OR id IN (SELECT id FROM job_workload_replaced);
  INSERT OR REPLACE INTO job_workload_by_id(id, ended_at)
    SELECT id, ended_at FROM jobs WHERE (id IN (NEW.id) OR id IN (SELECT id FROM job_workload_replaced)) AND id IS NOT NULL AND ended_at IS NOT NULL AND COALESCE(watch, 0) = 0 AND port IS NULL;
  DELETE FROM job_workload_replaced WHERE id IS NOT NULL; END;
CREATE TRIGGER job_workload_before_change BEFORE UPDATE OF id, token ON jobs
    WHEN OLD.id IS NOT NEW.id OR OLD.token IS NOT NEW.token OR EXISTS (SELECT 1 FROM job_workload_replaced) BEGIN
    DELETE FROM job_workload_replaced WHERE id IS NOT NULL;
    INSERT OR IGNORE INTO job_workload_replaced SELECT id FROM jobs
      WHERE (id = NEW.id OR token = NEW.token) AND id IS NOT OLD.id AND id IS NOT NULL;
  END;
CREATE TRIGGER job_workload_change AFTER UPDATE OF id, token, session_key, port, state, exit_code, started_at, ended_at, restarts, watch, ran_at ON jobs
    WHEN (OLD.id IS NOT NEW.id OR OLD.session_key IS NOT NEW.session_key OR OLD.port IS NOT NEW.port
      OR OLD.state IS NOT NEW.state OR OLD.exit_code IS NOT NEW.exit_code OR OLD.started_at IS NOT NEW.started_at
      OR OLD.ended_at IS NOT NEW.ended_at OR OLD.restarts IS NOT NEW.restarts OR OLD.watch IS NOT NEW.watch
      OR OLD.ran_at IS NOT NEW.ran_at OR EXISTS (SELECT 1 FROM job_workload_replaced))
      AND (OLD.ended_at IS NOT NULL OR NEW.ended_at IS NOT NULL OR EXISTS (SELECT 1 FROM job_workload_replaced)) BEGIN DELETE FROM job_workload_by_id WHERE id IN (OLD.id, NEW.id) OR id IN (SELECT id FROM job_workload_replaced);
  INSERT OR REPLACE INTO job_workload_by_id(id, ended_at)
    SELECT id, ended_at FROM jobs WHERE (id IN (OLD.id, NEW.id) OR id IN (SELECT id FROM job_workload_replaced)) AND id IS NOT NULL AND ended_at IS NOT NULL AND COALESCE(watch, 0) = 0 AND port IS NULL;
  DELETE FROM job_workload_replaced WHERE id IS NOT NULL; END;
CREATE TRIGGER job_workload_drop AFTER DELETE ON jobs WHEN OLD.id IS NOT NULL AND OLD.ended_at IS NOT NULL BEGIN
    DELETE FROM job_workload_by_id WHERE id = OLD.id;
  END;
CREATE TRIGGER turn_workload_id_add AFTER INSERT ON turn_workload_by_id BEGIN
    INSERT OR REPLACE INTO turn_workload_ended(
    ended_at, id, session_key, started_at)
    SELECT ended_at, id, session_key, started_at
    FROM turns
    WHERE id = NEW.id AND ended_at = NEW.ended_at AND started_at IS NOT NULL AND COALESCE(kind, '') != 'title' AND ended_at > started_at;
  END;
CREATE TRIGGER turn_workload_id_drop AFTER DELETE ON turn_workload_by_id BEGIN
    DELETE FROM turn_workload_ended WHERE ended_at = OLD.ended_at AND id = OLD.id;
  END;
CREATE TRIGGER turn_workload_id_change AFTER UPDATE ON turn_workload_by_id BEGIN
    DELETE FROM turn_workload_ended WHERE ended_at = OLD.ended_at AND id = OLD.id;
    INSERT OR REPLACE INTO turn_workload_ended(
    ended_at, id, session_key, started_at)
    SELECT ended_at, id, session_key, started_at
    FROM turns
    WHERE id = NEW.id AND ended_at = NEW.ended_at AND started_at IS NOT NULL AND COALESCE(kind, '') != 'title' AND ended_at > started_at;
  END;
CREATE TRIGGER turn_workload_add AFTER INSERT ON turns WHEN NEW.id IS NOT NULL BEGIN
    DELETE FROM turn_workload_by_id WHERE id = NEW.id;
    INSERT INTO turn_workload_by_id(id, ended_at)
      SELECT id, ended_at FROM turns WHERE id = NEW.id AND id IS NOT NULL AND ended_at IS NOT NULL AND started_at IS NOT NULL AND COALESCE(kind, '') != 'title' AND ended_at > started_at;
  END;
CREATE TRIGGER turn_workload_change AFTER UPDATE OF id, session_key, kind, started_at, ended_at ON turns
    WHEN (OLD.id IS NOT NEW.id OR OLD.session_key IS NOT NEW.session_key OR OLD.kind IS NOT NEW.kind
      OR OLD.started_at IS NOT NEW.started_at OR OLD.ended_at IS NOT NEW.ended_at)
      AND (OLD.ended_at IS NOT NULL OR NEW.ended_at IS NOT NULL OR OLD.id IS NOT NEW.id) BEGIN
    DELETE FROM turn_workload_by_id WHERE id IN (OLD.id, NEW.id);
    INSERT INTO turn_workload_by_id(id, ended_at)
      SELECT id, ended_at FROM turns WHERE id IN (OLD.id, NEW.id) AND id IS NOT NULL AND ended_at IS NOT NULL AND started_at IS NOT NULL AND COALESCE(kind, '') != 'title' AND ended_at > started_at;
  END;
CREATE TRIGGER turn_workload_drop AFTER DELETE ON turns WHEN OLD.id IS NOT NULL AND OLD.ended_at IS NOT NULL BEGIN
    DELETE FROM turn_workload_by_id WHERE id = OLD.id;
  END;
CREATE TRIGGER active_thread_index_ad AFTER DELETE ON active_thread_index BEGIN
            DELETE FROM active_thread_tags WHERE ws = OLD.ws AND thread = OLD.thread;
          END;
CREATE TRIGGER active_thread_index_ai AFTER INSERT ON active_thread_index
          WHEN NEW.tags IS NOT NULL AND json_valid(NEW.tags) AND json_type(NEW.tags) = 'array' BEGIN
            INSERT OR IGNORE INTO active_thread_tags (ws, tag, thread)
            SELECT NEW.ws, j.value, NEW.thread
            FROM json_each(NEW.tags) j
            WHERE j.type = 'text' AND j.value != '';
          END;
CREATE TRIGGER active_thread_threads_ai AFTER INSERT ON threads
          WHEN NEW.hidden_at IS NULL AND (NULLIF(NEW.project, '') IS NOT NULL OR NEW.tags IS NOT NULL) BEGIN
            DELETE FROM active_thread_index WHERE thread = NEW.id;
        INSERT OR IGNORE INTO active_thread_index (ws, thread, project, tags)
        SELECT DISTINCT COALESCE(s.ws, ''), t.id, NULLIF(t.project, ''), t.tags
        FROM threads t
        JOIN thread_sessions m ON m.thread = t.id AND m.left_at IS NULL
        JOIN sessions s ON s.key = m.session AND s.archived_at IS NULL
        WHERE t.id = NEW.id AND t.hidden_at IS NULL
          AND (NULLIF(t.project, '') IS NOT NULL OR t.tags IS NOT NULL);
          END;
CREATE TRIGGER active_thread_threads_au AFTER UPDATE OF project, tags, hidden_at ON threads
          WHEN (OLD.project IS NOT NEW.project OR OLD.tags IS NOT NEW.tags OR OLD.hidden_at IS NOT NEW.hidden_at)
            AND (NULLIF(OLD.project, '') IS NOT NULL OR OLD.tags IS NOT NULL OR NULLIF(NEW.project, '') IS NOT NULL OR NEW.tags IS NOT NULL) BEGIN
            DELETE FROM active_thread_index WHERE thread = NEW.id;
        INSERT OR IGNORE INTO active_thread_index (ws, thread, project, tags)
        SELECT DISTINCT COALESCE(s.ws, ''), t.id, NULLIF(t.project, ''), t.tags
        FROM threads t
        JOIN thread_sessions m ON m.thread = t.id AND m.left_at IS NULL
        JOIN sessions s ON s.key = m.session AND s.archived_at IS NULL
        WHERE t.id = NEW.id AND t.hidden_at IS NULL
          AND (NULLIF(t.project, '') IS NOT NULL OR t.tags IS NOT NULL);
          END;
CREATE TRIGGER active_thread_threads_ad AFTER DELETE ON threads
          WHEN NULLIF(OLD.project, '') IS NOT NULL OR OLD.tags IS NOT NULL BEGIN
            DELETE FROM active_thread_index WHERE thread = OLD.id;
          END;
CREATE TRIGGER active_thread_ts_ai AFTER INSERT ON thread_sessions BEGIN
            DELETE FROM active_thread_index WHERE thread = NEW.thread;
        INSERT OR IGNORE INTO active_thread_index (ws, thread, project, tags)
        SELECT DISTINCT COALESCE(s.ws, ''), t.id, NULLIF(t.project, ''), t.tags
        FROM threads t
        JOIN thread_sessions m ON m.thread = t.id AND m.left_at IS NULL
        JOIN sessions s ON s.key = m.session AND s.archived_at IS NULL
        WHERE t.id = NEW.thread AND t.hidden_at IS NULL
          AND (NULLIF(t.project, '') IS NOT NULL OR t.tags IS NOT NULL);
          END;
CREATE TRIGGER active_thread_ts_au AFTER UPDATE OF left_at ON thread_sessions BEGIN
            DELETE FROM active_thread_index WHERE thread = NEW.thread;
        INSERT OR IGNORE INTO active_thread_index (ws, thread, project, tags)
        SELECT DISTINCT COALESCE(s.ws, ''), t.id, NULLIF(t.project, ''), t.tags
        FROM threads t
        JOIN thread_sessions m ON m.thread = t.id AND m.left_at IS NULL
        JOIN sessions s ON s.key = m.session AND s.archived_at IS NULL
        WHERE t.id = NEW.thread AND t.hidden_at IS NULL
          AND (NULLIF(t.project, '') IS NOT NULL OR t.tags IS NOT NULL);
          END;
CREATE TRIGGER active_thread_ts_ad AFTER DELETE ON thread_sessions BEGIN
            DELETE FROM active_thread_index WHERE thread = OLD.thread;
        INSERT OR IGNORE INTO active_thread_index (ws, thread, project, tags)
        SELECT DISTINCT COALESCE(s.ws, ''), t.id, NULLIF(t.project, ''), t.tags
        FROM threads t
        JOIN thread_sessions m ON m.thread = t.id AND m.left_at IS NULL
        JOIN sessions s ON s.key = m.session AND s.archived_at IS NULL
        WHERE t.id = OLD.thread AND t.hidden_at IS NULL
          AND (NULLIF(t.project, '') IS NOT NULL OR t.tags IS NOT NULL);
          END;
CREATE TRIGGER active_thread_sessions_ai AFTER INSERT ON sessions BEGIN
            DELETE FROM active_thread_index WHERE thread IN (SELECT thread FROM thread_sessions WHERE session = NEW.key);
        INSERT OR IGNORE INTO active_thread_index (ws, thread, project, tags)
        SELECT DISTINCT COALESCE(s.ws, ''), t.id, NULLIF(t.project, ''), t.tags
        FROM threads t
        JOIN thread_sessions m ON m.thread = t.id AND m.left_at IS NULL
        JOIN sessions s ON s.key = m.session AND s.archived_at IS NULL
        WHERE t.id IN (SELECT thread FROM thread_sessions WHERE session = NEW.key)
          AND t.hidden_at IS NULL
          AND (NULLIF(t.project, '') IS NOT NULL OR t.tags IS NOT NULL);
          END;
CREATE TRIGGER active_thread_sessions_au AFTER UPDATE OF archived_at, ws ON sessions
          WHEN OLD.archived_at IS NOT NEW.archived_at OR OLD.ws IS NOT NEW.ws BEGIN
            DELETE FROM active_thread_index WHERE thread IN (SELECT thread FROM thread_sessions WHERE session = NEW.key);
        INSERT OR IGNORE INTO active_thread_index (ws, thread, project, tags)
        SELECT DISTINCT COALESCE(s.ws, ''), t.id, NULLIF(t.project, ''), t.tags
        FROM threads t
        JOIN thread_sessions m ON m.thread = t.id AND m.left_at IS NULL
        JOIN sessions s ON s.key = m.session AND s.archived_at IS NULL
        WHERE t.id IN (SELECT thread FROM thread_sessions WHERE session = NEW.key)
          AND t.hidden_at IS NULL
          AND (NULLIF(t.project, '') IS NOT NULL OR t.tags IS NOT NULL);
          END;
CREATE TRIGGER active_thread_sessions_ad AFTER DELETE ON sessions BEGIN
            DELETE FROM active_thread_index WHERE thread IN (SELECT thread FROM thread_sessions WHERE session = OLD.key);
        INSERT OR IGNORE INTO active_thread_index (ws, thread, project, tags)
        SELECT DISTINCT COALESCE(s.ws, ''), t.id, NULLIF(t.project, ''), t.tags
        FROM threads t
        JOIN thread_sessions m ON m.thread = t.id AND m.left_at IS NULL
        JOIN sessions s ON s.key = m.session AND s.archived_at IS NULL
        WHERE t.id IN (SELECT thread FROM thread_sessions WHERE session = OLD.key)
          AND t.hidden_at IS NULL
          AND (NULLIF(t.project, '') IS NOT NULL OR t.tags IS NOT NULL);
          END;
CREATE TRIGGER open_proposals_entries_ai AFTER INSERT ON entries
        WHEN NEW.proposal IS NOT NULL AND json_valid(NEW.proposal) AND json_extract(NEW.proposal, '$.status') = 'pending' BEGIN
          INSERT OR IGNORE INTO open_proposals (thread, proposer, name, n)
          VALUES (
            NEW.thread,
            COALESCE(NULLIF(json_extract(NEW.proposal, '$.proposer'), ''), NEW.author),
            COALESCE(json_extract(NEW.proposal, '$.name'), ''),
            NEW.n
          );
        END;
CREATE TRIGGER open_proposals_sidecar_ai AFTER INSERT ON entry_proposals
        WHEN json_valid(NEW.proposal) AND json_extract(NEW.proposal, '$.status') = 'pending' BEGIN
          INSERT OR IGNORE INTO open_proposals (thread, proposer, name, n)
          SELECT
            NEW.thread,
            COALESCE(NULLIF(json_extract(NEW.proposal, '$.proposer'), ''), COALESCE((SELECT author FROM entries WHERE thread = NEW.thread AND n = NEW.n), '')),
            COALESCE(json_extract(NEW.proposal, '$.name'), ''),
            NEW.n
          WHERE NOT EXISTS (SELECT 1 FROM proposal_outcomes WHERE thread = NEW.thread AND n = NEW.n);
        END;
CREATE TRIGGER open_proposals_sidecar_ad AFTER DELETE ON entry_proposals BEGIN
          DELETE FROM open_proposals WHERE thread = OLD.thread AND n = OLD.n;
          INSERT OR IGNORE INTO open_proposals (thread, proposer, name, n)
          SELECT
            e.thread,
            COALESCE(NULLIF(json_extract(e.proposal, '$.proposer'), ''), e.author),
            COALESCE(json_extract(e.proposal, '$.name'), ''),
            e.n
          FROM entries e
          WHERE e.thread = OLD.thread AND e.n = OLD.n
            AND e.proposal IS NOT NULL AND json_valid(e.proposal)
            AND json_extract(e.proposal, '$.status') = 'pending'
            AND NOT EXISTS (SELECT 1 FROM proposal_outcomes WHERE thread = OLD.thread AND n = OLD.n);
        END;
CREATE TRIGGER open_proposals_outcomes_ai AFTER INSERT ON proposal_outcomes BEGIN
          DELETE FROM open_proposals WHERE thread = NEW.thread AND n = NEW.n;
        END;
CREATE TRIGGER open_proposals_outcomes_ad AFTER DELETE ON proposal_outcomes BEGIN
          INSERT OR IGNORE INTO open_proposals (thread, proposer, name, n)
          SELECT
            e.thread,
            COALESCE(NULLIF(json_extract(COALESCE(e.proposal, ep.proposal), '$.proposer'), ''), e.author),
            COALESCE(json_extract(COALESCE(e.proposal, ep.proposal), '$.name'), ''),
            e.n
          FROM entries e
          LEFT JOIN entry_proposals ep ON ep.thread = e.thread AND ep.n = e.n
          WHERE e.thread = OLD.thread AND e.n = OLD.n
            AND COALESCE(e.proposal, ep.proposal) IS NOT NULL
            AND json_valid(COALESCE(e.proposal, ep.proposal))
            AND json_extract(COALESCE(e.proposal, ep.proposal), '$.status') = 'pending'
            AND NOT EXISTS (SELECT 1 FROM proposal_outcomes WHERE thread = OLD.thread AND n = OLD.n);
        END;
CREATE TRIGGER open_proposals_entries_ad AFTER DELETE ON entries
        WHEN EXISTS (SELECT 1 FROM open_proposals WHERE thread = OLD.thread AND n = OLD.n) BEGIN
          DELETE FROM open_proposals WHERE thread = OLD.thread AND n = OLD.n;
        END;
CREATE TRIGGER evicted_attachments_delete AFTER DELETE ON threads BEGIN
  DELETE FROM evicted_attachments WHERE thread = OLD.id;
END;
CREATE TRIGGER evicted_attachments_insert AFTER INSERT ON threads BEGIN
  DELETE FROM evicted_attachments WHERE thread = NEW.id;
END;
CREATE TRIGGER evicted_attachments_restore AFTER UPDATE OF cloud_evicted_at ON threads
WHEN NEW.cloud_evicted_at IS NULL BEGIN
  DELETE FROM evicted_attachments WHERE thread = OLD.id;
END;
CREATE TRIGGER turn_sync_seq_ins AFTER INSERT ON turns WHEN NEW.declared IS NOT NULL AND NEW.ended_at IS NOT NULL BEGIN INSERT INTO turn_sync_seq (turn_id, thread_id, session_key, ended_at) SELECT NEW.id, COALESCE((SELECT t.id FROM threads t WHERE t.id = NEW.thread AND (t.home = NEW.session_key OR EXISTS (SELECT 1 FROM thread_sessions ts WHERE ts.thread = t.id AND ts.session = NEW.session_key))), (SELECT t.id FROM threads t WHERE t.id = NEW.about_thread AND (t.home = NEW.session_key OR EXISTS (SELECT 1 FROM thread_sessions ts WHERE ts.thread = t.id AND ts.session = NEW.session_key))), (SELECT id FROM threads WHERE home = NEW.session_key LIMIT 1), (SELECT thread FROM thread_sessions WHERE session = NEW.session_key ORDER BY joined_at ASC LIMIT 1), 0), NEW.session_key, NEW.ended_at WHERE NOT EXISTS (SELECT 1 FROM turn_sync_seq WHERE turn_id = NEW.id); END;
CREATE TRIGGER turn_sync_seq_upd AFTER UPDATE OF id, declared, ended_at, need, wait_for, detail, thread, about_thread, session_key ON turns WHEN (OLD.id IS NOT NEW.id OR OLD.declared IS NOT NEW.declared OR OLD.ended_at IS NOT NEW.ended_at OR OLD.need IS NOT NEW.need OR OLD.wait_for IS NOT NEW.wait_for OR OLD.detail IS NOT NEW.detail OR OLD.thread IS NOT NEW.thread OR OLD.about_thread IS NOT NEW.about_thread OR OLD.session_key IS NOT NEW.session_key) BEGIN DELETE FROM turn_sync_seq WHERE turn_id = OLD.id OR turn_id = NEW.id; INSERT INTO turn_sync_seq (turn_id, thread_id, session_key, ended_at) SELECT NEW.id, COALESCE((SELECT t.id FROM threads t WHERE t.id = NEW.thread AND (t.home = NEW.session_key OR EXISTS (SELECT 1 FROM thread_sessions ts WHERE ts.thread = t.id AND ts.session = NEW.session_key))), (SELECT t.id FROM threads t WHERE t.id = NEW.about_thread AND (t.home = NEW.session_key OR EXISTS (SELECT 1 FROM thread_sessions ts WHERE ts.thread = t.id AND ts.session = NEW.session_key))), (SELECT id FROM threads WHERE home = NEW.session_key LIMIT 1), (SELECT thread FROM thread_sessions WHERE session = NEW.session_key ORDER BY joined_at ASC LIMIT 1), 0), NEW.session_key, NEW.ended_at WHERE NEW.declared IS NOT NULL AND NEW.ended_at IS NOT NULL; END;
CREATE TRIGGER turn_sync_seq_join AFTER INSERT ON thread_sessions BEGIN UPDATE turn_sync_seq SET thread_id = NEW.thread WHERE session_key = NEW.session AND thread_id = 0; END;
CREATE TRIGGER turn_sync_seq_home AFTER INSERT ON threads WHEN NEW.home IS NOT NULL BEGIN UPDATE turn_sync_seq SET thread_id = NEW.id WHERE session_key = NEW.home AND thread_id = 0; END;
CREATE TRIGGER turn_sync_seq_home_upd AFTER UPDATE OF home ON threads WHEN NEW.home IS NOT NULL AND (OLD.home IS NULL OR OLD.home != NEW.home) BEGIN UPDATE turn_sync_seq SET thread_id = NEW.id WHERE session_key = NEW.home AND thread_id = 0; END;
CREATE TRIGGER usage_span_add AFTER INSERT ON usage WHEN
  (SELECT first_at FROM usage_span WHERE id = 1) IS NULL
  OR NEW.at < (SELECT first_at FROM usage_span WHERE id = 1)
  OR NOT EXISTS (SELECT 1 FROM usage INDEXED BY usage_at WHERE at = (SELECT first_at FROM usage_span WHERE id = 1)) BEGIN
  -- REPLACE can remove the earliest conflicting row without firing its delete trigger. Check that it still exists.
  UPDATE usage_span SET first_at = (SELECT MIN(at) FROM usage INDEXED BY usage_at) WHERE id = 1;
END;
CREATE TRIGGER usage_span_drop AFTER DELETE ON usage WHEN OLD.at = (SELECT first_at FROM usage_span WHERE id = 1) BEGIN
  UPDATE usage_span SET first_at = (SELECT MIN(at) FROM usage INDEXED BY usage_at) WHERE id = 1;
END;
CREATE TRIGGER usage_span_move AFTER UPDATE OF at ON usage WHEN OLD.at <> NEW.at AND
  (OLD.at = (SELECT first_at FROM usage_span WHERE id = 1) OR NEW.at < (SELECT first_at FROM usage_span WHERE id = 1)) BEGIN
  UPDATE usage_span SET first_at = (SELECT MIN(at) FROM usage INDEXED BY usage_at) WHERE id = 1;
END;
CREATE TRIGGER usage_totals_add AFTER INSERT ON usage BEGIN
  INSERT INTO usage_totals (session, runtime, model, fast, calls, input, cache_read, cache_write, cache_write_long, output)
  VALUES (NEW.session, NEW.runtime, COALESCE(NEW.model, ''), NEW.fast, NEW.calls, NEW.input, NEW.cache_read, NEW.cache_write, NEW.cache_write_long, NEW.output)
  ON CONFLICT (session, runtime, model, fast) DO UPDATE SET calls = calls + excluded.calls, input = input + excluded.input, cache_read = cache_read + excluded.cache_read,
    cache_write = cache_write + excluded.cache_write, cache_write_long = cache_write_long + excluded.cache_write_long, output = output + excluded.output;
END;
CREATE TRIGGER usage_totals_drop AFTER DELETE ON usage BEGIN
  UPDATE usage_totals SET calls = calls - OLD.calls, input = input - OLD.input, cache_read = cache_read - OLD.cache_read, cache_write = cache_write - OLD.cache_write,
    cache_write_long = cache_write_long - OLD.cache_write_long, output = output - OLD.output
  WHERE session = OLD.session AND runtime = OLD.runtime AND model = COALESCE(OLD.model, '') AND fast = OLD.fast;
END;
CREATE TRIGGER usage_totals_grow AFTER UPDATE OF output ON usage WHEN NEW.output <> OLD.output BEGIN
  UPDATE usage_totals SET output = output + NEW.output - OLD.output
  WHERE session = NEW.session AND runtime = NEW.runtime AND model = COALESCE(NEW.model, '') AND fast = NEW.fast;
END;
CREATE TRIGGER usage_main_calls_add AFTER INSERT ON usage_main_calls BEGIN
  INSERT INTO usage_compaction_events
    SELECT NEW.id, NEW.at, NEW.model, p.context FROM (
      SELECT context, profile, model FROM usage_main_calls
      WHERE session = NEW.session AND (at, id) < (NEW.at, NEW.id) ORDER BY at DESC, id DESC LIMIT 1) p
    WHERE NEW.model IS NOT NULL AND p.context >= 50000 AND NEW.context * 2 < p.context
      AND p.profile IS NEW.profile AND p.model IS NEW.model;
  DELETE FROM usage_compaction_events WHERE id = (
    SELECT id FROM usage_main_calls WHERE session = NEW.session AND (at, id) > (NEW.at, NEW.id) ORDER BY at, id LIMIT 1);
  INSERT INTO usage_compaction_events
    SELECT n.id, n.at, n.model, NEW.context FROM (
      SELECT id, at, model, profile, context FROM usage_main_calls
      WHERE session = NEW.session AND (at, id) > (NEW.at, NEW.id) ORDER BY at, id LIMIT 1) n
    WHERE n.model IS NOT NULL AND NEW.context >= 50000 AND n.context * 2 < NEW.context
      AND NEW.profile IS n.profile AND NEW.model IS n.model;
END;
CREATE TRIGGER usage_main_calls_drop AFTER DELETE ON usage_main_calls BEGIN
  DELETE FROM usage_compaction_events WHERE id = OLD.id;
  DELETE FROM usage_compaction_events WHERE id = (
    SELECT id FROM usage_main_calls WHERE session = OLD.session AND (at, id) > (OLD.at, OLD.id) ORDER BY at, id LIMIT 1);
  INSERT INTO usage_compaction_events
    SELECT n.id, n.at, n.model, p.context FROM (
      SELECT id, at, model, profile, context FROM usage_main_calls
      WHERE session = OLD.session AND (at, id) > (OLD.at, OLD.id) ORDER BY at, id LIMIT 1) n,
    (SELECT context, profile, model FROM usage_main_calls
      WHERE session = OLD.session AND (at, id) < (OLD.at, OLD.id) ORDER BY at DESC, id DESC LIMIT 1) p
    WHERE n.model IS NOT NULL AND p.context >= 50000 AND n.context * 2 < p.context
      AND p.profile IS n.profile AND p.model IS n.model;
END;
CREATE TRIGGER usage_main_calls_usage_drop AFTER DELETE ON usage WHEN OLD.subagent = 0 BEGIN
  DELETE FROM usage_main_calls WHERE session = OLD.session AND at = OLD.at AND id = OLD.id;
END;
CREATE TRIGGER usage_main_calls_usage_change AFTER UPDATE OF id, session, at, profile, model, context, subagent ON usage BEGIN
  DELETE FROM usage_main_calls WHERE OLD.subagent = 0 AND session = OLD.session AND at = OLD.at AND id = OLD.id;
  INSERT OR IGNORE INTO usage_main_calls
    SELECT NEW.session, NEW.at, NEW.id, NEW.profile, NEW.model, NEW.context WHERE NEW.subagent = 0;
END;
CREATE TRIGGER usage_compactions_add AFTER INSERT ON usage WHEN NEW.subagent = 0 BEGIN
  INSERT OR IGNORE INTO usage_main_calls VALUES (NEW.session, NEW.at, NEW.id, NEW.profile, NEW.model, NEW.context);
  INSERT INTO usage_compactions SELECT at, model, point FROM usage_compaction_events WHERE id = NEW.id;
END;
CREATE TRIGGER usage_15m_totals_add AFTER INSERT ON usage_15m BEGIN 
  INSERT INTO usage_quarter_totals (scope, quarter, calls, tokens) VALUES (NEW.scope, NEW.quarter, NEW.calls, (NEW.input + NEW.cache_read + NEW.cache_write + NEW.cache_write_long + NEW.output))
    ON CONFLICT (scope, quarter) DO UPDATE SET calls = calls + excluded.calls, tokens = tokens + excluded.tokens;
  INSERT INTO usage_scope_totals (scope, calls, tokens) VALUES (NEW.scope, NEW.calls, (NEW.input + NEW.cache_read + NEW.cache_write + NEW.cache_write_long + NEW.output))
    ON CONFLICT (scope) DO UPDATE SET calls = calls + excluded.calls, tokens = tokens + excluded.tokens; END;
CREATE TRIGGER usage_15m_totals_grow AFTER UPDATE ON usage_15m WHEN OLD.scope = NEW.scope AND OLD.quarter = NEW.quarter BEGIN
  UPDATE usage_quarter_totals SET calls = calls + NEW.calls - OLD.calls, tokens = tokens + (NEW.input + NEW.cache_read + NEW.cache_write + NEW.cache_write_long + NEW.output) - (OLD.input + OLD.cache_read + OLD.cache_write + OLD.cache_write_long + OLD.output)
    WHERE scope = NEW.scope AND quarter = NEW.quarter;
  UPDATE usage_scope_totals SET calls = calls + NEW.calls - OLD.calls, tokens = tokens + (NEW.input + NEW.cache_read + NEW.cache_write + NEW.cache_write_long + NEW.output) - (OLD.input + OLD.cache_read + OLD.cache_write + OLD.cache_write_long + OLD.output)
    WHERE scope = NEW.scope;
END;
CREATE TRIGGER usage_15m_totals_move AFTER UPDATE ON usage_15m WHEN OLD.scope <> NEW.scope OR OLD.quarter <> NEW.quarter BEGIN
  
  INSERT INTO usage_quarter_totals (scope, quarter, calls, tokens) VALUES (OLD.scope, OLD.quarter, -OLD.calls, -(OLD.input + OLD.cache_read + OLD.cache_write + OLD.cache_write_long + OLD.output))
    ON CONFLICT (scope, quarter) DO UPDATE SET calls = calls + excluded.calls, tokens = tokens + excluded.tokens;
  INSERT INTO usage_scope_totals (scope, calls, tokens) VALUES (OLD.scope, -OLD.calls, -(OLD.input + OLD.cache_read + OLD.cache_write + OLD.cache_write_long + OLD.output))
    ON CONFLICT (scope) DO UPDATE SET calls = calls + excluded.calls, tokens = tokens + excluded.tokens;
  
  INSERT INTO usage_quarter_totals (scope, quarter, calls, tokens) VALUES (NEW.scope, NEW.quarter, NEW.calls, (NEW.input + NEW.cache_read + NEW.cache_write + NEW.cache_write_long + NEW.output))
    ON CONFLICT (scope, quarter) DO UPDATE SET calls = calls + excluded.calls, tokens = tokens + excluded.tokens;
  INSERT INTO usage_scope_totals (scope, calls, tokens) VALUES (NEW.scope, NEW.calls, (NEW.input + NEW.cache_read + NEW.cache_write + NEW.cache_write_long + NEW.output))
    ON CONFLICT (scope) DO UPDATE SET calls = calls + excluded.calls, tokens = tokens + excluded.tokens;
  
  DELETE FROM usage_quarter_totals WHERE scope = OLD.scope AND quarter = OLD.quarter
    AND NOT EXISTS (SELECT 1 FROM usage_15m WHERE scope = OLD.scope AND quarter = OLD.quarter);
  DELETE FROM usage_scope_totals WHERE scope = OLD.scope AND NOT EXISTS (SELECT 1 FROM usage_15m WHERE scope = OLD.scope);
END;
CREATE TRIGGER usage_15m_totals_drop AFTER DELETE ON usage_15m BEGIN
  
  INSERT INTO usage_quarter_totals (scope, quarter, calls, tokens) VALUES (OLD.scope, OLD.quarter, -OLD.calls, -(OLD.input + OLD.cache_read + OLD.cache_write + OLD.cache_write_long + OLD.output))
    ON CONFLICT (scope, quarter) DO UPDATE SET calls = calls + excluded.calls, tokens = tokens + excluded.tokens;
  INSERT INTO usage_scope_totals (scope, calls, tokens) VALUES (OLD.scope, -OLD.calls, -(OLD.input + OLD.cache_read + OLD.cache_write + OLD.cache_write_long + OLD.output))
    ON CONFLICT (scope) DO UPDATE SET calls = calls + excluded.calls, tokens = tokens + excluded.tokens;
  
  DELETE FROM usage_quarter_totals WHERE scope = OLD.scope AND quarter = OLD.quarter
    AND NOT EXISTS (SELECT 1 FROM usage_15m WHERE scope = OLD.scope AND quarter = OLD.quarter);
  DELETE FROM usage_scope_totals WHERE scope = OLD.scope AND NOT EXISTS (SELECT 1 FROM usage_15m WHERE scope = OLD.scope);
END;
CREATE TRIGGER usage_15m_before_add BEFORE INSERT ON usage
  WHEN EXISTS (SELECT 1 FROM usage_15m_replace) OR EXISTS (SELECT 1 FROM usage WHERE id = NEW.id) BEGIN
  DELETE FROM usage_15m_replace;
  INSERT INTO usage_15m_replace SELECT id, at, session, thread, person, profile, runtime, model, fast, calls, input, cache_read, cache_write, cache_write_long, output, gen_ms, gen_output, rollup_counted, COALESCE((SELECT COALESCE(ws, '') FROM sessions WHERE key = usage.session),
  (SELECT scope FROM usage_15m INDEXED BY usage_15m_session WHERE session = usage.session LIMIT 1),
  (SELECT scope FROM usage_15m_replace WHERE session = usage.session LIMIT 1), '') FROM usage WHERE id = NEW.id;
END;
CREATE TRIGGER usage_15m_add AFTER INSERT ON usage BEGIN
  INSERT INTO usage_15m (scope, quarter, session, thread, person, profile, runtime, model, fast, records, calls, input, cache_read, cache_write, cache_write_long, output, gen_ms, gen_output)
  SELECT COALESCE((SELECT COALESCE(ws, '') FROM sessions WHERE key = NEW.session),
  (SELECT scope FROM usage_15m INDEXED BY usage_15m_session WHERE session = NEW.session LIMIT 1),
  (SELECT scope FROM usage_15m_replace WHERE session = NEW.session LIMIT 1), ''), (CASE WHEN NEW.at >= 0 THEN NEW.at / 900000 ELSE (NEW.at - 899999) / 900000 END), NEW.session, COALESCE(NEW.thread, 0), COALESCE(NEW.person, ''), COALESCE(NEW.profile, ''), NEW.runtime, COALESCE(NEW.model, ''), (CASE WHEN NEW.fast != 0 THEN 1 ELSE 0 END), 1, NEW.calls, NEW.input, NEW.cache_read, NEW.cache_write, NEW.cache_write_long, NEW.output, NEW.gen_ms, NEW.gen_output WHERE NEW.rollup_counted = 1
  ON CONFLICT (scope, quarter, session, thread, person, profile, runtime, model, fast) DO UPDATE SET records = records + 1, calls = calls + excluded.calls, input = input + excluded.input, cache_read = cache_read + excluded.cache_read, cache_write = cache_write + excluded.cache_write, cache_write_long = cache_write_long + excluded.cache_write_long, output = output + excluded.output, gen_ms = gen_ms + excluded.gen_ms, gen_output = gen_output + excluded.gen_output;
  UPDATE usage_15m SET records = usage_15m.records - 1,
    calls = usage_15m.calls - x.calls, input = usage_15m.input - x.input, cache_read = usage_15m.cache_read - x.cache_read, cache_write = usage_15m.cache_write - x.cache_write, cache_write_long = usage_15m.cache_write_long - x.cache_write_long, output = usage_15m.output - x.output, gen_ms = usage_15m.gen_ms - x.gen_ms, gen_output = usage_15m.gen_output - x.gen_output
  FROM (SELECT * FROM usage_15m_replace WHERE id = NEW.id AND counted = 1) x WHERE usage_15m.scope = COALESCE((SELECT COALESCE(ws, '') FROM sessions WHERE key = x.session),
  (SELECT scope FROM usage_15m INDEXED BY usage_15m_session WHERE session = x.session LIMIT 1),
  (SELECT scope FROM usage_15m_replace WHERE session = x.session LIMIT 1), '') AND usage_15m.quarter = (CASE WHEN x.at >= 0 THEN x.at / 900000 ELSE (x.at - 899999) / 900000 END) AND usage_15m.session = x.session AND usage_15m.thread = COALESCE(x.thread, 0) AND usage_15m.person = COALESCE(x.person, '') AND usage_15m.profile = COALESCE(x.profile, '') AND usage_15m.runtime = x.runtime AND usage_15m.model = COALESCE(x.model, '') AND usage_15m.fast = (CASE WHEN x.fast != 0 THEN 1 ELSE 0 END);
  DELETE FROM usage_15m WHERE records = 0 AND (scope, quarter, session, thread, person, profile, runtime, model, fast) IN (SELECT COALESCE((SELECT COALESCE(ws, '') FROM sessions WHERE key = x.session),
  (SELECT scope FROM usage_15m INDEXED BY usage_15m_session WHERE session = x.session LIMIT 1),
  (SELECT scope FROM usage_15m_replace WHERE session = x.session LIMIT 1), ''), (CASE WHEN x.at >= 0 THEN x.at / 900000 ELSE (x.at - 899999) / 900000 END), x.session, COALESCE(x.thread, 0), COALESCE(x.person, ''), COALESCE(x.profile, ''), x.runtime, COALESCE(x.model, ''), (CASE WHEN x.fast != 0 THEN 1 ELSE 0 END) FROM (SELECT * FROM usage_15m_replace WHERE id = NEW.id AND counted = 1) x);
  DELETE FROM usage_15m_replace;
  UPDATE usage SET rollup_counted = 1 WHERE id = NEW.id AND NEW.rollup_counted = 0;
END;
CREATE TRIGGER usage_15m_change AFTER UPDATE ON usage
  WHEN (OLD.rollup_counted = 1 OR NEW.rollup_counted = 1) AND (OLD.rollup_counted IS NOT NEW.rollup_counted OR OLD.at IS NOT NEW.at OR OLD.session IS NOT NEW.session OR OLD.thread IS NOT NEW.thread OR OLD.person IS NOT NEW.person OR OLD.profile IS NOT NEW.profile OR OLD.runtime IS NOT NEW.runtime OR OLD.model IS NOT NEW.model OR OLD.fast IS NOT NEW.fast) BEGIN
  INSERT INTO usage_15m (scope, quarter, session, thread, person, profile, runtime, model, fast, records, calls, input, cache_read, cache_write, cache_write_long, output, gen_ms, gen_output)
  SELECT COALESCE((SELECT COALESCE(ws, '') FROM sessions WHERE key = NEW.session),
  (SELECT scope FROM usage_15m INDEXED BY usage_15m_session WHERE session = NEW.session LIMIT 1),
  (SELECT scope FROM usage_15m_replace WHERE session = NEW.session LIMIT 1), ''), (CASE WHEN NEW.at >= 0 THEN NEW.at / 900000 ELSE (NEW.at - 899999) / 900000 END), NEW.session, COALESCE(NEW.thread, 0), COALESCE(NEW.person, ''), COALESCE(NEW.profile, ''), NEW.runtime, COALESCE(NEW.model, ''), (CASE WHEN NEW.fast != 0 THEN 1 ELSE 0 END), 1, NEW.calls, NEW.input, NEW.cache_read, NEW.cache_write, NEW.cache_write_long, NEW.output, NEW.gen_ms, NEW.gen_output WHERE NEW.rollup_counted = 1
  ON CONFLICT (scope, quarter, session, thread, person, profile, runtime, model, fast) DO UPDATE SET records = records + 1, calls = calls + excluded.calls, input = input + excluded.input, cache_read = cache_read + excluded.cache_read, cache_write = cache_write + excluded.cache_write, cache_write_long = cache_write_long + excluded.cache_write_long, output = output + excluded.output, gen_ms = gen_ms + excluded.gen_ms, gen_output = gen_output + excluded.gen_output;
  UPDATE usage_15m SET records = records - 1, calls = calls - OLD.calls, input = input - OLD.input, cache_read = cache_read - OLD.cache_read, cache_write = cache_write - OLD.cache_write, cache_write_long = cache_write_long - OLD.cache_write_long, output = output - OLD.output, gen_ms = gen_ms - OLD.gen_ms, gen_output = gen_output - OLD.gen_output
  WHERE (OLD.rollup_counted = 1) AND scope = COALESCE((SELECT COALESCE(ws, '') FROM sessions WHERE key = OLD.session),
  (SELECT scope FROM usage_15m INDEXED BY usage_15m_session WHERE session = OLD.session LIMIT 1),
  (SELECT scope FROM usage_15m_replace WHERE session = OLD.session LIMIT 1), '') AND quarter = (CASE WHEN OLD.at >= 0 THEN OLD.at / 900000 ELSE (OLD.at - 899999) / 900000 END) AND session = OLD.session AND thread = COALESCE(OLD.thread, 0) AND person = COALESCE(OLD.person, '') AND profile = COALESCE(OLD.profile, '') AND runtime = OLD.runtime AND model = COALESCE(OLD.model, '') AND fast = (CASE WHEN OLD.fast != 0 THEN 1 ELSE 0 END);
  DELETE FROM usage_15m WHERE (OLD.rollup_counted = 1) AND scope = COALESCE((SELECT COALESCE(ws, '') FROM sessions WHERE key = OLD.session),
  (SELECT scope FROM usage_15m INDEXED BY usage_15m_session WHERE session = OLD.session LIMIT 1),
  (SELECT scope FROM usage_15m_replace WHERE session = OLD.session LIMIT 1), '') AND quarter = (CASE WHEN OLD.at >= 0 THEN OLD.at / 900000 ELSE (OLD.at - 899999) / 900000 END) AND session = OLD.session AND thread = COALESCE(OLD.thread, 0) AND person = COALESCE(OLD.person, '') AND profile = COALESCE(OLD.profile, '') AND runtime = OLD.runtime AND model = COALESCE(OLD.model, '') AND fast = (CASE WHEN OLD.fast != 0 THEN 1 ELSE 0 END) AND records = 0;
END;
CREATE TRIGGER usage_15m_grow AFTER UPDATE ON usage
  WHEN OLD.rollup_counted = 1 AND NEW.rollup_counted = 1 AND NOT (OLD.at IS NOT NEW.at OR OLD.session IS NOT NEW.session OR OLD.thread IS NOT NEW.thread OR OLD.person IS NOT NEW.person OR OLD.profile IS NOT NEW.profile OR OLD.runtime IS NOT NEW.runtime OR OLD.model IS NOT NEW.model OR OLD.fast IS NOT NEW.fast) AND (OLD.calls IS NOT NEW.calls OR OLD.input IS NOT NEW.input OR OLD.cache_read IS NOT NEW.cache_read OR OLD.cache_write IS NOT NEW.cache_write OR OLD.cache_write_long IS NOT NEW.cache_write_long OR OLD.output IS NOT NEW.output OR OLD.gen_ms IS NOT NEW.gen_ms OR OLD.gen_output IS NOT NEW.gen_output) BEGIN
  UPDATE usage_15m SET calls = calls + NEW.calls - OLD.calls, input = input + NEW.input - OLD.input, cache_read = cache_read + NEW.cache_read - OLD.cache_read, cache_write = cache_write + NEW.cache_write - OLD.cache_write, cache_write_long = cache_write_long + NEW.cache_write_long - OLD.cache_write_long, output = output + NEW.output - OLD.output, gen_ms = gen_ms + NEW.gen_ms - OLD.gen_ms, gen_output = gen_output + NEW.gen_output - OLD.gen_output WHERE scope = COALESCE((SELECT COALESCE(ws, '') FROM sessions WHERE key = NEW.session),
  (SELECT scope FROM usage_15m INDEXED BY usage_15m_session WHERE session = NEW.session LIMIT 1),
  (SELECT scope FROM usage_15m_replace WHERE session = NEW.session LIMIT 1), '') AND quarter = (CASE WHEN NEW.at >= 0 THEN NEW.at / 900000 ELSE (NEW.at - 899999) / 900000 END) AND session = NEW.session AND thread = COALESCE(NEW.thread, 0) AND person = COALESCE(NEW.person, '') AND profile = COALESCE(NEW.profile, '') AND runtime = NEW.runtime AND model = COALESCE(NEW.model, '') AND fast = (CASE WHEN NEW.fast != 0 THEN 1 ELSE 0 END);
END;
CREATE TRIGGER usage_15m_updated AFTER UPDATE ON usage WHEN EXISTS (SELECT 1 FROM usage_15m_replace) BEGIN
  DELETE FROM usage_15m_replace;
END;
CREATE TRIGGER usage_15m_drop AFTER DELETE ON usage BEGIN
  UPDATE usage_15m SET records = records - 1, calls = calls - OLD.calls, input = input - OLD.input, cache_read = cache_read - OLD.cache_read, cache_write = cache_write - OLD.cache_write, cache_write_long = cache_write_long - OLD.cache_write_long, output = output - OLD.output, gen_ms = gen_ms - OLD.gen_ms, gen_output = gen_output - OLD.gen_output
  WHERE (OLD.rollup_counted = 1) AND scope = COALESCE((SELECT COALESCE(ws, '') FROM sessions WHERE key = OLD.session),
  (SELECT scope FROM usage_15m INDEXED BY usage_15m_session WHERE session = OLD.session LIMIT 1),
  (SELECT scope FROM usage_15m_replace WHERE session = OLD.session LIMIT 1), '') AND quarter = (CASE WHEN OLD.at >= 0 THEN OLD.at / 900000 ELSE (OLD.at - 899999) / 900000 END) AND session = OLD.session AND thread = COALESCE(OLD.thread, 0) AND person = COALESCE(OLD.person, '') AND profile = COALESCE(OLD.profile, '') AND runtime = OLD.runtime AND model = COALESCE(OLD.model, '') AND fast = (CASE WHEN OLD.fast != 0 THEN 1 ELSE 0 END);
  DELETE FROM usage_15m WHERE (OLD.rollup_counted = 1) AND scope = COALESCE((SELECT COALESCE(ws, '') FROM sessions WHERE key = OLD.session),
  (SELECT scope FROM usage_15m INDEXED BY usage_15m_session WHERE session = OLD.session LIMIT 1),
  (SELECT scope FROM usage_15m_replace WHERE session = OLD.session LIMIT 1), '') AND quarter = (CASE WHEN OLD.at >= 0 THEN OLD.at / 900000 ELSE (OLD.at - 899999) / 900000 END) AND session = OLD.session AND thread = COALESCE(OLD.thread, 0) AND person = COALESCE(OLD.person, '') AND profile = COALESCE(OLD.profile, '') AND runtime = OLD.runtime AND model = COALESCE(OLD.model, '') AND fast = (CASE WHEN OLD.fast != 0 THEN 1 ELSE 0 END) AND records = 0;
  -- (an INSERT OR REPLACE's removal, where recursive_triggers is on: taken out here, its workspace kept for the insert)
  UPDATE usage_15m_replace SET counted = 0 WHERE id = OLD.id;
END;
CREATE TRIGGER usage_15m_session_add AFTER INSERT ON sessions BEGIN UPDATE usage_15m SET scope = COALESCE(NEW.ws, '')
  WHERE session = NEW.key AND scope <> COALESCE(NEW.ws, ''); END;
CREATE TRIGGER usage_15m_session_move AFTER UPDATE OF key, ws ON sessions
  WHEN OLD.key IS NOT NEW.key OR OLD.ws IS NOT NEW.ws BEGIN UPDATE usage_15m SET scope = COALESCE(NEW.ws, '')
  WHERE session = NEW.key AND scope <> COALESCE(NEW.ws, ''); END;
CREATE TRIGGER usage_cache_dirty_replace BEFORE INSERT ON usage BEGIN
  INSERT INTO usage_cache_dirty (session, since_at, rev) SELECT o.session, NULL, 1 FROM usage o
    WHERE o.id = NEW.id AND o.subagent = 0
    ON CONFLICT (session) DO UPDATE SET since_at = NULL, rev = usage_cache_dirty.rev + 1;
END;
CREATE TRIGGER usage_cache_dirty_add AFTER INSERT ON usage WHEN NEW.subagent = 0 BEGIN
  INSERT INTO usage_cache_dirty (session, since_at, rev) VALUES (NEW.session, NEW.at, 1)
    ON CONFLICT (session) DO UPDATE SET since_at = excluded.since_at, rev = usage_cache_dirty.rev + 1
      WHERE usage_cache_dirty.since_at IS NOT NULL AND excluded.since_at < usage_cache_dirty.since_at;
END;
CREATE TRIGGER usage_cache_dirty_chg AFTER UPDATE OF id, at, session, profile, runtime, model, subagent, fast, context, calls, input, cache_read, cache_write, cache_write_long ON usage
  WHEN OLD.subagent = 0 OR NEW.subagent = 0 BEGIN
  INSERT INTO usage_cache_dirty (session, since_at, rev) VALUES (OLD.session, NULL, 1)
    ON CONFLICT (session) DO UPDATE SET since_at = NULL, rev = usage_cache_dirty.rev + 1;
  INSERT INTO usage_cache_dirty (session, since_at, rev) VALUES (NEW.session, NULL, 1)
    ON CONFLICT (session) DO UPDATE SET since_at = NULL, rev = usage_cache_dirty.rev + 1;
END;
CREATE TRIGGER usage_cache_dirty_del AFTER DELETE ON usage WHEN OLD.subagent = 0 BEGIN INSERT INTO usage_cache_dirty (session, since_at, rev) VALUES (OLD.session, NULL, 1)
    ON CONFLICT (session) DO UPDATE SET since_at = NULL, rev = usage_cache_dirty.rev + 1; END;
CREATE TRIGGER usage_cache_session_add AFTER INSERT ON sessions BEGIN UPDATE usage_cache_15m SET scope = COALESCE(NEW.ws, '')
  WHERE session = NEW.key AND scope <> COALESCE(NEW.ws, ''); END;
CREATE TRIGGER usage_cache_session_move AFTER UPDATE OF key, ws ON sessions
  WHEN OLD.key IS NOT NEW.key OR OLD.ws IS NOT NEW.ws BEGIN UPDATE usage_cache_15m SET scope = COALESCE(NEW.ws, '')
  WHERE session = NEW.key AND scope <> COALESCE(NEW.ws, ''); END;
CREATE TRIGGER remote_run_lookup_add AFTER INSERT ON remote_run_lookup BEGIN
  INSERT INTO remote_run_by_time VALUES (NEW.at, NEW.seq, NEW.job, NEW.session);
  INSERT INTO remote_run_by_job VALUES (NEW.job, NEW.ws, NEW.at, NEW.seq);
  INSERT INTO remote_run_counts SELECT NEW.ws, 1 WHERE NEW.at >= 0
    ON CONFLICT (ws) DO UPDATE SET n = n + 1;
  UPDATE remote_run_total SET n = n + 1 WHERE id = 1 AND NEW.at >= 0;
END;
CREATE TRIGGER remote_run_lookup_drop AFTER DELETE ON remote_run_lookup BEGIN
  DELETE FROM remote_run_by_time WHERE at = OLD.at AND seq = OLD.seq;
  DELETE FROM remote_run_by_job WHERE job = OLD.job AND ws = OLD.ws AND at = OLD.at AND seq = OLD.seq;
  UPDATE remote_run_counts SET n = n - 1 WHERE ws = OLD.ws AND OLD.at >= 0;
  DELETE FROM remote_run_counts WHERE ws = OLD.ws AND n = 0;
  UPDATE remote_run_total SET n = n - 1 WHERE id = 1 AND OLD.at >= 0;
END;
CREATE TRIGGER remote_run_add AFTER INSERT ON remote_runs BEGIN
  -- SQLite's INSERT OR REPLACE can delete a conflicting old row without firing its delete trigger. Remove its indexed
  -- copy by job before inserting the replacement; INSERT OR IGNORE never reaches this trigger on a conflict.
  DELETE FROM remote_run_lookup WHERE (ws, at, seq) = (SELECT ws, at, seq FROM remote_run_by_job WHERE job = NEW.job);
  INSERT OR IGNORE INTO remote_run_lookup VALUES ((CASE WHEN instr(NEW.session, ':') = 0 THEN '' ELSE
  CASE WHEN instr(substr(NEW.session, instr(NEW.session, ':') + 1), ':') = 0
    THEN substr(NEW.session, instr(NEW.session, ':') + 1)
    ELSE substr(substr(NEW.session, instr(NEW.session, ':') + 1), 1,
      instr(substr(NEW.session, instr(NEW.session, ':') + 1), ':') - 1) END END), NEW.at, NEW.rowid, NEW.job, NEW.session);
END;
CREATE TRIGGER remote_run_drop AFTER DELETE ON remote_runs BEGIN
  DELETE FROM remote_run_lookup WHERE ws = (CASE WHEN instr(OLD.session, ':') = 0 THEN '' ELSE
  CASE WHEN instr(substr(OLD.session, instr(OLD.session, ':') + 1), ':') = 0
    THEN substr(OLD.session, instr(OLD.session, ':') + 1)
    ELSE substr(substr(OLD.session, instr(OLD.session, ':') + 1), 1,
      instr(substr(OLD.session, instr(OLD.session, ':') + 1), ':') - 1) END END) AND at = OLD.at AND seq = OLD.rowid;
END;
CREATE TRIGGER remote_run_change AFTER UPDATE ON remote_runs BEGIN
  DELETE FROM remote_run_lookup WHERE ws = (CASE WHEN instr(OLD.session, ':') = 0 THEN '' ELSE
  CASE WHEN instr(substr(OLD.session, instr(OLD.session, ':') + 1), ':') = 0
    THEN substr(OLD.session, instr(OLD.session, ':') + 1)
    ELSE substr(substr(OLD.session, instr(OLD.session, ':') + 1), 1,
      instr(substr(OLD.session, instr(OLD.session, ':') + 1), ':') - 1) END END) AND at = OLD.at AND seq = OLD.rowid;
  DELETE FROM remote_run_lookup WHERE (ws, at, seq) = (SELECT ws, at, seq FROM remote_run_by_job WHERE job = NEW.job);
  INSERT OR IGNORE INTO remote_run_lookup VALUES ((CASE WHEN instr(NEW.session, ':') = 0 THEN '' ELSE
  CASE WHEN instr(substr(NEW.session, instr(NEW.session, ':') + 1), ':') = 0
    THEN substr(NEW.session, instr(NEW.session, ':') + 1)
    ELSE substr(substr(NEW.session, instr(NEW.session, ':') + 1), 1,
      instr(substr(NEW.session, instr(NEW.session, ':') + 1), ':') - 1) END END), NEW.at, NEW.rowid, NEW.job, NEW.session);
END;
CREATE TRIGGER thread_state_drop AFTER DELETE ON entries BEGIN
  DELETE FROM thread_state WHERE thread = OLD.thread;
  DELETE FROM thread_people WHERE thread = OLD.thread;
END;
CREATE TRIGGER session_first_add AFTER INSERT ON deliveries BEGIN
  -- REPLACE may remove the first delivery without firing DELETE triggers; its replacement has a new rowid.
  UPDATE session_first SET (thread, n) = (SELECT thread, n FROM deliveries WHERE rowid = (WITH RECURSIVE first_threads(thread) AS (
  VALUES ((SELECT thread FROM deliveries INDEXED BY deliveries_session WHERE session = NEW.session ORDER BY thread LIMIT 1))
  UNION ALL
  SELECT (SELECT thread FROM deliveries INDEXED BY deliveries_session WHERE session = NEW.session AND thread > first_threads.thread ORDER BY thread LIMIT 1)
    FROM first_threads WHERE thread IS NOT NULL
)
SELECT MIN((SELECT rowid FROM deliveries INDEXED BY deliveries_session WHERE session = NEW.session AND thread = first_threads.thread ORDER BY rowid LIMIT 1))
FROM first_threads WHERE thread IS NOT NULL))
    WHERE session = NEW.session AND thread = NEW.thread AND n = NEW.n AND EXISTS
      (SELECT 1 FROM (SELECT thread, n FROM deliveries WHERE rowid = (WITH RECURSIVE first_threads(thread) AS (
  VALUES ((SELECT thread FROM deliveries INDEXED BY deliveries_session WHERE session = NEW.session ORDER BY thread LIMIT 1))
  UNION ALL
  SELECT (SELECT thread FROM deliveries INDEXED BY deliveries_session WHERE session = NEW.session AND thread > first_threads.thread ORDER BY thread LIMIT 1)
    FROM first_threads WHERE thread IS NOT NULL
)
SELECT MIN((SELECT rowid FROM deliveries INDEXED BY deliveries_session WHERE session = NEW.session AND thread = first_threads.thread ORDER BY rowid LIMIT 1))
FROM first_threads WHERE thread IS NOT NULL)) first WHERE first.thread IS NOT NEW.thread OR first.n IS NOT NEW.n);
  INSERT INTO session_first SELECT NEW.session, NEW.thread, NEW.n
    WHERE NOT EXISTS (SELECT 1 FROM session_first WHERE session = NEW.session);
END;
CREATE TRIGGER session_first_drop AFTER DELETE ON deliveries
  WHEN EXISTS (SELECT 1 FROM session_first WHERE session = OLD.session AND thread = OLD.thread AND n = OLD.n) BEGIN
  DELETE FROM session_first WHERE session = OLD.session;
  INSERT INTO session_first (session, thread, n)
    SELECT OLD.session, next.thread, next.n FROM (SELECT thread, n FROM deliveries WHERE rowid = (WITH RECURSIVE first_threads(thread) AS (
  VALUES ((SELECT thread FROM deliveries INDEXED BY deliveries_session WHERE session = OLD.session ORDER BY thread LIMIT 1))
  UNION ALL
  SELECT (SELECT thread FROM deliveries INDEXED BY deliveries_session WHERE session = OLD.session AND thread > first_threads.thread ORDER BY thread LIMIT 1)
    FROM first_threads WHERE thread IS NOT NULL
)
SELECT MIN((SELECT rowid FROM deliveries INDEXED BY deliveries_session WHERE session = OLD.session AND thread = first_threads.thread ORDER BY rowid LIMIT 1))
FROM first_threads WHERE thread IS NOT NULL)) next
    WHERE NOT EXISTS (SELECT 1 FROM session_first WHERE session = OLD.session);
END;
CREATE TRIGGER attachment_changes_thread AFTER DELETE ON threads BEGIN
        DELETE FROM attachment_changes WHERE thread = OLD.id;
      END;
CREATE TRIGGER attachment_changes_entries AFTER UPDATE OF attachments ON entries
        WHEN OLD.attachments IS NOT NEW.attachments BEGIN
          INSERT INTO attachment_changes(thread, letter, n) VALUES(NEW.thread, 0, NEW.n)
          ON CONFLICT(thread, letter, n) DO UPDATE SET rev = excluded.rev;
        END;
CREATE TRIGGER attachment_changes_letters AFTER UPDATE OF attachments ON letters
        WHEN OLD.attachments IS NOT NEW.attachments BEGIN
          INSERT INTO attachment_changes(thread, letter, n) VALUES(NEW.thread, 1, NEW.n)
          ON CONFLICT(thread, letter, n) DO UPDATE SET rev = excluded.rev;
        END;
CREATE TRIGGER agent_writers_said_add AFTER INSERT ON entries WHEN NEW.kind = 'message' AND NEW.author_kind = 'agent' BEGIN INSERT OR IGNORE INTO agent_writers(thread, author, src, n) SELECT NEW.thread, NEW.author, 0, NEW.n WHERE NEW.kind = 'message' AND NEW.author_kind = 'agent'; END;
CREATE TRIGGER agent_writers_said_drop AFTER DELETE ON entries WHEN OLD.kind = 'message' AND OLD.author_kind = 'agent' BEGIN DELETE FROM agent_writers WHERE thread = OLD.thread AND author = OLD.author AND src = 0 AND n = OLD.n; END;
CREATE TRIGGER agent_writers_said_change AFTER UPDATE ON entries WHEN OLD.thread IS NOT NEW.thread OR OLD.n IS NOT NEW.n OR OLD.author IS NOT NEW.author OR OLD.author_kind IS NOT NEW.author_kind OR OLD.kind IS NOT NEW.kind BEGIN DELETE FROM agent_writers WHERE thread = OLD.thread AND author = OLD.author AND src = 0 AND n = OLD.n; INSERT OR IGNORE INTO agent_writers(thread, author, src, n) SELECT NEW.thread, NEW.author, 0, NEW.n WHERE NEW.kind = 'message' AND NEW.author_kind = 'agent'; END;
CREATE TRIGGER agent_writers_letters_add AFTER INSERT ON letters WHEN NEW.author_kind = 'agent' BEGIN INSERT OR IGNORE INTO agent_writers(thread, author, src, n) SELECT NEW.thread, NEW.author, 1, NEW.n WHERE NEW.author_kind = 'agent'; END;
CREATE TRIGGER agent_writers_letters_drop AFTER DELETE ON letters WHEN OLD.author_kind = 'agent' BEGIN DELETE FROM agent_writers WHERE thread = OLD.thread AND author = OLD.author AND src = 1 AND n = OLD.n; END;
CREATE TRIGGER agent_writers_letters_change AFTER UPDATE ON letters WHEN OLD.thread IS NOT NEW.thread OR OLD.n IS NOT NEW.n OR OLD.author IS NOT NEW.author OR OLD.author_kind IS NOT NEW.author_kind BEGIN DELETE FROM agent_writers WHERE thread = OLD.thread AND author = OLD.author AND src = 1 AND n = OLD.n; INSERT OR IGNORE INTO agent_writers(thread, author, src, n) SELECT NEW.thread, NEW.author, 1, NEW.n WHERE NEW.author_kind = 'agent'; END;
CREATE TRIGGER post_blocks_before_insert BEFORE INSERT ON entries BEGIN 
  DELETE FROM post_blocks_replaced WHERE thread IS NOT NULL;
  INSERT INTO post_blocks_replaced (thread, author, bucket)
    SELECT e.thread, e.author, (e.n / 64 - CASE WHEN e.n < 0 AND e.n % 64 != 0 THEN 1 ELSE 0 END) FROM entries e
      WHERE e.thread = NEW.thread AND e.n = NEW.n AND e.kind = 'message' AND e.author_kind = 'agent'
    UNION
    SELECT e.thread, e.author, (e.n / 64 - CASE WHEN e.n < 0 AND e.n % 64 != 0 THEN 1 ELSE 0 END) FROM entries e
      WHERE NEW.ts IS NOT NULL AND e.thread = NEW.thread AND e.ts = NEW.ts AND e.kind = 'message' AND e.author_kind = 'agent'; END;
CREATE TRIGGER post_blocks_after_insert AFTER INSERT ON entries BEGIN 
  DELETE FROM post_blocks WHERE (thread, author, bucket) IN (SELECT thread, author, bucket FROM post_blocks_replaced)
    AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.thread = post_blocks.thread
  AND e.n >= post_blocks.bucket * 64 AND e.n <= post_blocks.bucket * 64 + 63
  AND e.kind = 'message' AND e.author_kind = 'agent' AND e.author = post_blocks.author);
  DELETE FROM post_blocks_replaced WHERE thread IS NOT NULL; 
  INSERT INTO post_blocks (thread, author, bucket)
    SELECT NEW.thread, NEW.author, (NEW.n / 64 - CASE WHEN NEW.n < 0 AND NEW.n % 64 != 0 THEN 1 ELSE 0 END)
    WHERE NEW.kind = 'message' AND NEW.author_kind = 'agent'
      AND NOT EXISTS (SELECT 1 FROM post_blocks b WHERE b.thread = NEW.thread AND b.author = NEW.author AND b.bucket = (NEW.n / 64 - CASE WHEN NEW.n < 0 AND NEW.n % 64 != 0 THEN 1 ELSE 0 END)); END;
CREATE TRIGGER post_blocks_before_update BEFORE UPDATE OF thread,n,kind,author_kind,author,ts ON entries
        WHEN OLD.thread IS NOT NEW.thread OR OLD.n IS NOT NEW.n OR OLD.kind IS NOT NEW.kind OR OLD.author_kind IS NOT NEW.author_kind OR OLD.author IS NOT NEW.author OR OLD.ts IS NOT NEW.ts BEGIN 
  DELETE FROM post_blocks_replaced WHERE thread IS NOT NULL;
  INSERT INTO post_blocks_replaced (thread, author, bucket)
    SELECT e.thread, e.author, (e.n / 64 - CASE WHEN e.n < 0 AND e.n % 64 != 0 THEN 1 ELSE 0 END) FROM entries e
      WHERE e.thread = NEW.thread AND e.n = NEW.n AND e.kind = 'message' AND e.author_kind = 'agent'
    UNION
    SELECT e.thread, e.author, (e.n / 64 - CASE WHEN e.n < 0 AND e.n % 64 != 0 THEN 1 ELSE 0 END) FROM entries e
      WHERE NEW.ts IS NOT NULL AND e.thread = NEW.thread AND e.ts = NEW.ts AND e.kind = 'message' AND e.author_kind = 'agent'; END;
CREATE TRIGGER post_blocks_after_update AFTER UPDATE OF thread,n,kind,author_kind,author,ts ON entries
        WHEN OLD.thread IS NOT NEW.thread OR OLD.n IS NOT NEW.n OR OLD.kind IS NOT NEW.kind OR OLD.author_kind IS NOT NEW.author_kind OR OLD.author IS NOT NEW.author OR OLD.ts IS NOT NEW.ts BEGIN 
  DELETE FROM post_blocks WHERE thread = OLD.thread AND author = OLD.author AND bucket = (OLD.n / 64 - CASE WHEN OLD.n < 0 AND OLD.n % 64 != 0 THEN 1 ELSE 0 END)
    AND OLD.kind = 'message' AND OLD.author_kind = 'agent' AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.thread = post_blocks.thread
  AND e.n >= post_blocks.bucket * 64 AND e.n <= post_blocks.bucket * 64 + 63
  AND e.kind = 'message' AND e.author_kind = 'agent' AND e.author = post_blocks.author); 
  DELETE FROM post_blocks WHERE (thread, author, bucket) IN (SELECT thread, author, bucket FROM post_blocks_replaced)
    AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.thread = post_blocks.thread
  AND e.n >= post_blocks.bucket * 64 AND e.n <= post_blocks.bucket * 64 + 63
  AND e.kind = 'message' AND e.author_kind = 'agent' AND e.author = post_blocks.author);
  DELETE FROM post_blocks_replaced WHERE thread IS NOT NULL; 
  INSERT INTO post_blocks (thread, author, bucket)
    SELECT NEW.thread, NEW.author, (NEW.n / 64 - CASE WHEN NEW.n < 0 AND NEW.n % 64 != 0 THEN 1 ELSE 0 END)
    WHERE NEW.kind = 'message' AND NEW.author_kind = 'agent'
      AND NOT EXISTS (SELECT 1 FROM post_blocks b WHERE b.thread = NEW.thread AND b.author = NEW.author AND b.bucket = (NEW.n / 64 - CASE WHEN NEW.n < 0 AND NEW.n % 64 != 0 THEN 1 ELSE 0 END)); END;
CREATE TRIGGER post_blocks_after_delete AFTER DELETE ON entries BEGIN 
  DELETE FROM post_blocks WHERE thread = OLD.thread AND author = OLD.author AND bucket = (OLD.n / 64 - CASE WHEN OLD.n < 0 AND OLD.n % 64 != 0 THEN 1 ELSE 0 END)
    AND OLD.kind = 'message' AND OLD.author_kind = 'agent' AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.thread = post_blocks.thread
  AND e.n >= post_blocks.bucket * 64 AND e.n <= post_blocks.bucket * 64 + 63
  AND e.kind = 'message' AND e.author_kind = 'agent' AND e.author = post_blocks.author); END;
CREATE TRIGGER workspace_activity_before_session_add BEFORE INSERT ON sessions BEGIN DELETE FROM workspace_activity_replaced WHERE session IS NOT NULL;
  INSERT INTO workspace_activity_replaced
    SELECT a.ws, a.session FROM workspace_activity a
    WHERE (a.ws, a.session) IN (
      SELECT s.ws, s.key FROM sessions s WHERE s.ws IS NOT NULL AND (s.key = NEW.key OR s.token = NEW.token)
    ); END;
CREATE TRIGGER workspace_activity_session_add AFTER INSERT ON sessions BEGIN
        DELETE FROM workspace_activity
  WHERE (ws, session) IN (SELECT ws, session FROM workspace_activity_replaced)
    AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.key = workspace_activity.session
      AND s.ws = workspace_activity.ws AND EXISTS (SELECT 1 FROM sessions z WHERE z.key = s.key AND (z.running = 1
  OR EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)
  OR EXISTS (SELECT 1 FROM letter_deliveries d INDEXED BY letter_deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL))));
  DELETE FROM workspace_activity_replaced WHERE session IS NOT NULL;
        INSERT INTO workspace_activity (ws, session)
  SELECT s.ws, s.key FROM sessions s WHERE s.key = NEW.key AND s.ws IS NOT NULL AND EXISTS (SELECT 1 FROM sessions z WHERE z.key = s.key AND (z.running = 1
  OR EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)
  OR EXISTS (SELECT 1 FROM letter_deliveries d INDEXED BY letter_deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)))
    AND NOT EXISTS (SELECT 1 FROM workspace_activity a WHERE a.ws = s.ws AND a.session = s.key);
      END;
CREATE TRIGGER workspace_activity_before_session_change BEFORE UPDATE OF key, token ON sessions
        WHEN OLD.key IS NOT NEW.key OR OLD.token IS NOT NEW.token BEGIN DELETE FROM workspace_activity_replaced WHERE session IS NOT NULL;
  INSERT INTO workspace_activity_replaced
    SELECT a.ws, a.session FROM workspace_activity a
    WHERE (a.ws, a.session) IN (
      SELECT s.ws, s.key FROM sessions s WHERE s.ws IS NOT NULL AND (s.key = NEW.key OR s.token = NEW.token)
    ); END;
CREATE TRIGGER workspace_activity_session_change AFTER UPDATE OF key, token, ws, running ON sessions
        WHEN OLD.key IS NOT NEW.key OR OLD.token IS NOT NEW.token OR OLD.ws IS NOT NEW.ws OR OLD.running IS NOT NEW.running BEGIN
        DELETE FROM workspace_activity
  WHERE (ws, session) IN (SELECT ws, session FROM workspace_activity_replaced)
    AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.key = workspace_activity.session
      AND s.ws = workspace_activity.ws AND EXISTS (SELECT 1 FROM sessions z WHERE z.key = s.key AND (z.running = 1
  OR EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)
  OR EXISTS (SELECT 1 FROM letter_deliveries d INDEXED BY letter_deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL))));
  DELETE FROM workspace_activity_replaced WHERE session IS NOT NULL;
        DELETE FROM workspace_activity WHERE ws = OLD.ws AND session = OLD.key
          AND (OLD.key IS NOT NEW.key OR OLD.ws IS NOT NEW.ws OR NOT EXISTS (SELECT 1 FROM sessions z WHERE z.key = NEW.key AND (z.running = 1
  OR EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)
  OR EXISTS (SELECT 1 FROM letter_deliveries d INDEXED BY letter_deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL))));
        INSERT INTO workspace_activity (ws, session)
  SELECT s.ws, s.key FROM sessions s WHERE s.key = NEW.key AND s.ws IS NOT NULL AND EXISTS (SELECT 1 FROM sessions z WHERE z.key = s.key AND (z.running = 1
  OR EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)
  OR EXISTS (SELECT 1 FROM letter_deliveries d INDEXED BY letter_deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)))
    AND NOT EXISTS (SELECT 1 FROM workspace_activity a WHERE a.ws = s.ws AND a.session = s.key);
      END;
CREATE TRIGGER workspace_activity_session_drop AFTER DELETE ON sessions BEGIN
        DELETE FROM workspace_activity WHERE ws = OLD.ws AND session = OLD.key;
      END;
CREATE TRIGGER workspace_activity_0_add AFTER INSERT ON deliveries BEGIN
          DELETE FROM workspace_activity WHERE (ws, session) IN (SELECT s.ws, s.key FROM sessions s WHERE s.key = NEW.session AND s.ws IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM sessions z WHERE z.key = NEW.session AND (z.running = 1
  OR EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)
  OR EXISTS (SELECT 1 FROM letter_deliveries d INDEXED BY letter_deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)));
          INSERT INTO workspace_activity (ws, session)
  SELECT s.ws, s.key FROM sessions s WHERE s.key = NEW.session AND s.ws IS NOT NULL AND EXISTS (SELECT 1 FROM sessions z WHERE z.key = s.key AND (z.running = 1
  OR EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)
  OR EXISTS (SELECT 1 FROM letter_deliveries d INDEXED BY letter_deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)))
    AND NOT EXISTS (SELECT 1 FROM workspace_activity a WHERE a.ws = s.ws AND a.session = s.key);
        END;
CREATE TRIGGER workspace_activity_0_change AFTER UPDATE OF thread, n, session, delivered_at ON deliveries
          WHEN OLD.thread IS NOT NEW.thread OR OLD.n IS NOT NEW.n OR OLD.session IS NOT NEW.session OR OLD.delivered_at IS NOT NEW.delivered_at BEGIN
          DELETE FROM workspace_activity WHERE (ws, session) IN (SELECT s.ws, s.key FROM sessions s WHERE s.key = OLD.session AND s.ws IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM sessions z WHERE z.key = OLD.session AND (z.running = 1
  OR EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)
  OR EXISTS (SELECT 1 FROM letter_deliveries d INDEXED BY letter_deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)));
          DELETE FROM workspace_activity WHERE (ws, session) IN (SELECT s.ws, s.key FROM sessions s WHERE s.key = NEW.session AND s.ws IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM sessions z WHERE z.key = NEW.session AND (z.running = 1
  OR EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)
  OR EXISTS (SELECT 1 FROM letter_deliveries d INDEXED BY letter_deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)));
          INSERT INTO workspace_activity (ws, session)
  SELECT s.ws, s.key FROM sessions s WHERE s.key = OLD.session AND s.ws IS NOT NULL AND EXISTS (SELECT 1 FROM sessions z WHERE z.key = s.key AND (z.running = 1
  OR EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)
  OR EXISTS (SELECT 1 FROM letter_deliveries d INDEXED BY letter_deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)))
    AND NOT EXISTS (SELECT 1 FROM workspace_activity a WHERE a.ws = s.ws AND a.session = s.key);
          INSERT INTO workspace_activity (ws, session)
  SELECT s.ws, s.key FROM sessions s WHERE s.key = NEW.session AND s.ws IS NOT NULL AND EXISTS (SELECT 1 FROM sessions z WHERE z.key = s.key AND (z.running = 1
  OR EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)
  OR EXISTS (SELECT 1 FROM letter_deliveries d INDEXED BY letter_deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)))
    AND NOT EXISTS (SELECT 1 FROM workspace_activity a WHERE a.ws = s.ws AND a.session = s.key);
        END;
CREATE TRIGGER workspace_activity_0_drop AFTER DELETE ON deliveries BEGIN
          DELETE FROM workspace_activity WHERE (ws, session) IN (SELECT s.ws, s.key FROM sessions s WHERE s.key = OLD.session AND s.ws IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM sessions z WHERE z.key = OLD.session AND (z.running = 1
  OR EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)
  OR EXISTS (SELECT 1 FROM letter_deliveries d INDEXED BY letter_deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)));
        END;
CREATE TRIGGER workspace_activity_1_add AFTER INSERT ON letter_deliveries BEGIN
          DELETE FROM workspace_activity WHERE (ws, session) IN (SELECT s.ws, s.key FROM sessions s WHERE s.key = NEW.session AND s.ws IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM sessions z WHERE z.key = NEW.session AND (z.running = 1
  OR EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)
  OR EXISTS (SELECT 1 FROM letter_deliveries d INDEXED BY letter_deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)));
          INSERT INTO workspace_activity (ws, session)
  SELECT s.ws, s.key FROM sessions s WHERE s.key = NEW.session AND s.ws IS NOT NULL AND EXISTS (SELECT 1 FROM sessions z WHERE z.key = s.key AND (z.running = 1
  OR EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)
  OR EXISTS (SELECT 1 FROM letter_deliveries d INDEXED BY letter_deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)))
    AND NOT EXISTS (SELECT 1 FROM workspace_activity a WHERE a.ws = s.ws AND a.session = s.key);
        END;
CREATE TRIGGER workspace_activity_1_change AFTER UPDATE OF thread, n, session, delivered_at ON letter_deliveries
          WHEN OLD.thread IS NOT NEW.thread OR OLD.n IS NOT NEW.n OR OLD.session IS NOT NEW.session OR OLD.delivered_at IS NOT NEW.delivered_at BEGIN
          DELETE FROM workspace_activity WHERE (ws, session) IN (SELECT s.ws, s.key FROM sessions s WHERE s.key = OLD.session AND s.ws IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM sessions z WHERE z.key = OLD.session AND (z.running = 1
  OR EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)
  OR EXISTS (SELECT 1 FROM letter_deliveries d INDEXED BY letter_deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)));
          DELETE FROM workspace_activity WHERE (ws, session) IN (SELECT s.ws, s.key FROM sessions s WHERE s.key = NEW.session AND s.ws IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM sessions z WHERE z.key = NEW.session AND (z.running = 1
  OR EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)
  OR EXISTS (SELECT 1 FROM letter_deliveries d INDEXED BY letter_deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)));
          INSERT INTO workspace_activity (ws, session)
  SELECT s.ws, s.key FROM sessions s WHERE s.key = OLD.session AND s.ws IS NOT NULL AND EXISTS (SELECT 1 FROM sessions z WHERE z.key = s.key AND (z.running = 1
  OR EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)
  OR EXISTS (SELECT 1 FROM letter_deliveries d INDEXED BY letter_deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)))
    AND NOT EXISTS (SELECT 1 FROM workspace_activity a WHERE a.ws = s.ws AND a.session = s.key);
          INSERT INTO workspace_activity (ws, session)
  SELECT s.ws, s.key FROM sessions s WHERE s.key = NEW.session AND s.ws IS NOT NULL AND EXISTS (SELECT 1 FROM sessions z WHERE z.key = s.key AND (z.running = 1
  OR EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)
  OR EXISTS (SELECT 1 FROM letter_deliveries d INDEXED BY letter_deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)))
    AND NOT EXISTS (SELECT 1 FROM workspace_activity a WHERE a.ws = s.ws AND a.session = s.key);
        END;
CREATE TRIGGER workspace_activity_1_drop AFTER DELETE ON letter_deliveries BEGIN
          DELETE FROM workspace_activity WHERE (ws, session) IN (SELECT s.ws, s.key FROM sessions s WHERE s.key = OLD.session AND s.ws IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM sessions z WHERE z.key = OLD.session AND (z.running = 1
  OR EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)
  OR EXISTS (SELECT 1 FROM letter_deliveries d INDEXED BY letter_deliveries_pending WHERE d.session = z.key AND d.delivered_at IS NULL)));
        END;
CREATE TRIGGER session_awake_insert AFTER INSERT ON session_recover_waits BEGIN
    UPDATE session_recover_waits SET awake_deadline = (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = NEW.session AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting')
  WHERE session = NEW.session AND (1) AND awake_deadline IS NOT (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = NEW.session AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting');
    INSERT INTO session_awake_deadlines (deadline, session)
      SELECT awake_deadline, session FROM session_recover_waits WHERE session = NEW.session AND awake_deadline IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM session_awake_deadlines WHERE deadline = awake_deadline AND session = NEW.session);
  END;
CREATE TRIGGER session_awake_update AFTER UPDATE OF session, awake_deadline ON session_recover_waits
    WHEN OLD.session IS NOT NEW.session OR OLD.awake_deadline IS NOT NEW.awake_deadline BEGIN
    DELETE FROM session_awake_deadlines WHERE deadline = OLD.awake_deadline AND session = OLD.session;
    INSERT INTO session_awake_deadlines (deadline, session)
      SELECT NEW.awake_deadline, NEW.session WHERE NEW.awake_deadline IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM session_awake_deadlines WHERE deadline = NEW.awake_deadline AND session = NEW.session);
  END;
CREATE TRIGGER session_awake_delete AFTER DELETE ON session_recover_waits WHEN OLD.awake_deadline IS NOT NULL BEGIN
    DELETE FROM session_awake_deadlines WHERE deadline = OLD.awake_deadline AND session = OLD.session;
  END;
CREATE TRIGGER session_recover_before_turn_add BEFORE INSERT ON turns BEGIN
        DELETE FROM session_recover_turn_stage WHERE session IS NOT NULL;
        INSERT INTO session_recover_turn_stage SELECT session_key FROM turns WHERE id = NEW.id;
      END;
CREATE TRIGGER session_recover_turn_add AFTER INSERT ON turns BEGIN
        DELETE FROM session_recover_waits WHERE session = NEW.session_key AND (1) AND NOT (EXISTS (SELECT 1 FROM sessions s WHERE s.key = NEW.session_key AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = NEW.session_key ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:')))); INSERT INTO session_recover_waits (session, awake_deadline) SELECT NEW.session_key, (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = NEW.session_key AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting') WHERE (1) AND EXISTS (SELECT 1 FROM sessions s WHERE s.key = NEW.session_key AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = NEW.session_key ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:')))
  AND NOT EXISTS (SELECT 1 FROM session_recover_waits WHERE session = NEW.session_key); UPDATE session_recover_waits SET awake_deadline = (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = NEW.session_key AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting')
  WHERE session = NEW.session_key AND (1) AND awake_deadline IS NOT (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = NEW.session_key AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting');
        DELETE FROM session_recover_waits WHERE session IN (SELECT session FROM session_recover_turn_stage)
    AND NOT (EXISTS (SELECT 1 FROM sessions s WHERE s.key = session_recover_waits.session AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = session_recover_waits.session ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:'))));
  INSERT INTO session_recover_waits (session, awake_deadline) SELECT r.session, (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = r.session AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting') FROM session_recover_turn_stage r WHERE EXISTS (SELECT 1 FROM sessions s WHERE s.key = r.session AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = r.session ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:')))
    AND NOT EXISTS (SELECT 1 FROM session_recover_waits w WHERE w.session = r.session);
  UPDATE session_recover_waits
  SET awake_deadline = (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = session_recover_waits.session AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting')
  WHERE session IN (SELECT session FROM session_recover_turn_stage) AND awake_deadline IS NOT (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = session_recover_waits.session AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting');
  DELETE FROM session_recover_turn_stage WHERE session IS NOT NULL;
      END;
CREATE TRIGGER session_recover_before_turn_move BEFORE UPDATE OF id ON turns WHEN OLD.id IS NOT NEW.id BEGIN
        DELETE FROM session_recover_turn_stage WHERE session IS NOT NULL;
        INSERT INTO session_recover_turn_stage SELECT session_key FROM turns WHERE id = NEW.id AND rowid != OLD.rowid;
      END;
CREATE TRIGGER session_recover_turn_change AFTER UPDATE OF id, session_key, started_at, ended_at, outcome, detail, declared, wait_seconds ON turns
        WHEN OLD.id IS NOT NEW.id OR OLD.session_key IS NOT NEW.session_key OR OLD.started_at IS NOT NEW.started_at
          OR OLD.ended_at IS NOT NEW.ended_at OR OLD.outcome IS NOT NEW.outcome OR OLD.detail IS NOT NEW.detail
          OR OLD.declared IS NOT NEW.declared OR OLD.wait_seconds IS NOT NEW.wait_seconds BEGIN
        DELETE FROM session_recover_waits WHERE session = OLD.session_key AND (1) AND NOT (EXISTS (SELECT 1 FROM sessions s WHERE s.key = OLD.session_key AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = OLD.session_key ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:')))); INSERT INTO session_recover_waits (session, awake_deadline) SELECT OLD.session_key, (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = OLD.session_key AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting') WHERE (1) AND EXISTS (SELECT 1 FROM sessions s WHERE s.key = OLD.session_key AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = OLD.session_key ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:')))
  AND NOT EXISTS (SELECT 1 FROM session_recover_waits WHERE session = OLD.session_key); UPDATE session_recover_waits SET awake_deadline = (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = OLD.session_key AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting')
  WHERE session = OLD.session_key AND (1) AND awake_deadline IS NOT (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = OLD.session_key AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting');
        DELETE FROM session_recover_waits WHERE session = NEW.session_key AND (OLD.session_key IS NOT NEW.session_key) AND NOT (EXISTS (SELECT 1 FROM sessions s WHERE s.key = NEW.session_key AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = NEW.session_key ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:')))); INSERT INTO session_recover_waits (session, awake_deadline) SELECT NEW.session_key, (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = NEW.session_key AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting') WHERE (OLD.session_key IS NOT NEW.session_key) AND EXISTS (SELECT 1 FROM sessions s WHERE s.key = NEW.session_key AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = NEW.session_key ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:')))
  AND NOT EXISTS (SELECT 1 FROM session_recover_waits WHERE session = NEW.session_key); UPDATE session_recover_waits SET awake_deadline = (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = NEW.session_key AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting')
  WHERE session = NEW.session_key AND (OLD.session_key IS NOT NEW.session_key) AND awake_deadline IS NOT (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = NEW.session_key AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting');
        DELETE FROM session_recover_waits WHERE session IN (SELECT session FROM session_recover_turn_stage)
    AND NOT (EXISTS (SELECT 1 FROM sessions s WHERE s.key = session_recover_waits.session AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = session_recover_waits.session ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:'))));
  INSERT INTO session_recover_waits (session, awake_deadline) SELECT r.session, (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = r.session AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting') FROM session_recover_turn_stage r WHERE EXISTS (SELECT 1 FROM sessions s WHERE s.key = r.session AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = r.session ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:')))
    AND NOT EXISTS (SELECT 1 FROM session_recover_waits w WHERE w.session = r.session);
  UPDATE session_recover_waits
  SET awake_deadline = (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = session_recover_waits.session AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting')
  WHERE session IN (SELECT session FROM session_recover_turn_stage) AND awake_deadline IS NOT (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = session_recover_waits.session AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting');
  DELETE FROM session_recover_turn_stage WHERE session IS NOT NULL;
      END;
CREATE TRIGGER session_recover_turn_drop AFTER DELETE ON turns BEGIN DELETE FROM session_recover_waits WHERE session = OLD.session_key AND (1) AND NOT (EXISTS (SELECT 1 FROM sessions s WHERE s.key = OLD.session_key AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = OLD.session_key ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:')))); INSERT INTO session_recover_waits (session, awake_deadline) SELECT OLD.session_key, (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = OLD.session_key AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting') WHERE (1) AND EXISTS (SELECT 1 FROM sessions s WHERE s.key = OLD.session_key AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = OLD.session_key ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:')))
  AND NOT EXISTS (SELECT 1 FROM session_recover_waits WHERE session = OLD.session_key); UPDATE session_recover_waits SET awake_deadline = (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = OLD.session_key AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting')
  WHERE session = OLD.session_key AND (1) AND awake_deadline IS NOT (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = OLD.session_key AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting'); END;
CREATE TRIGGER session_recover_before_session_add BEFORE INSERT ON sessions BEGIN
        DELETE FROM session_recover_session_stage WHERE session IS NOT NULL;
        INSERT INTO session_recover_session_stage SELECT key FROM sessions WHERE key = NEW.key OR token = NEW.token;
      END;
CREATE TRIGGER session_recover_session_add AFTER INSERT ON sessions BEGIN
        DELETE FROM session_recover_waits WHERE session = NEW.key AND (1) AND NOT (EXISTS (SELECT 1 FROM sessions s WHERE s.key = NEW.key AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = NEW.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:')))); INSERT INTO session_recover_waits (session, awake_deadline) SELECT NEW.key, (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = NEW.key AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting') WHERE (1) AND EXISTS (SELECT 1 FROM sessions s WHERE s.key = NEW.key AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = NEW.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:')))
  AND NOT EXISTS (SELECT 1 FROM session_recover_waits WHERE session = NEW.key); UPDATE session_recover_waits SET awake_deadline = (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = NEW.key AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting')
  WHERE session = NEW.key AND (1) AND awake_deadline IS NOT (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = NEW.key AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting');
        DELETE FROM session_recover_waits WHERE session IN (SELECT session FROM session_recover_session_stage)
    AND NOT (EXISTS (SELECT 1 FROM sessions s WHERE s.key = session_recover_waits.session AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = session_recover_waits.session ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:'))));
  INSERT INTO session_recover_waits (session, awake_deadline) SELECT r.session, (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = r.session AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting') FROM session_recover_session_stage r WHERE EXISTS (SELECT 1 FROM sessions s WHERE s.key = r.session AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = r.session ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:')))
    AND NOT EXISTS (SELECT 1 FROM session_recover_waits w WHERE w.session = r.session);
  UPDATE session_recover_waits
  SET awake_deadline = (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = session_recover_waits.session AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting')
  WHERE session IN (SELECT session FROM session_recover_session_stage) AND awake_deadline IS NOT (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = session_recover_waits.session AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting');
  DELETE FROM session_recover_session_stage WHERE session IS NOT NULL;
      END;
CREATE TRIGGER session_recover_before_session_move BEFORE UPDATE OF key, token ON sessions
        WHEN OLD.key IS NOT NEW.key OR OLD.token IS NOT NEW.token BEGIN
        DELETE FROM session_recover_session_stage WHERE session IS NOT NULL;
        INSERT INTO session_recover_session_stage SELECT key FROM sessions
          WHERE (key = NEW.key OR token = NEW.token) AND key != OLD.key;
      END;
CREATE TRIGGER session_recover_session_change AFTER UPDATE OF key, token, archived_at, running ON sessions
        WHEN OLD.key IS NOT NEW.key OR OLD.token IS NOT NEW.token OR OLD.archived_at IS NOT NEW.archived_at OR OLD.running IS NOT NEW.running BEGIN
        DELETE FROM session_recover_waits WHERE session = OLD.key AND (1) AND NOT (EXISTS (SELECT 1 FROM sessions s WHERE s.key = OLD.key AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = OLD.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:')))); INSERT INTO session_recover_waits (session, awake_deadline) SELECT OLD.key, (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = OLD.key AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting') WHERE (1) AND EXISTS (SELECT 1 FROM sessions s WHERE s.key = OLD.key AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = OLD.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:')))
  AND NOT EXISTS (SELECT 1 FROM session_recover_waits WHERE session = OLD.key); UPDATE session_recover_waits SET awake_deadline = (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = OLD.key AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting')
  WHERE session = OLD.key AND (1) AND awake_deadline IS NOT (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = OLD.key AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting');
        DELETE FROM session_recover_waits WHERE session = NEW.key AND (OLD.key IS NOT NEW.key) AND NOT (EXISTS (SELECT 1 FROM sessions s WHERE s.key = NEW.key AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = NEW.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:')))); INSERT INTO session_recover_waits (session, awake_deadline) SELECT NEW.key, (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = NEW.key AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting') WHERE (OLD.key IS NOT NEW.key) AND EXISTS (SELECT 1 FROM sessions s WHERE s.key = NEW.key AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = NEW.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:')))
  AND NOT EXISTS (SELECT 1 FROM session_recover_waits WHERE session = NEW.key); UPDATE session_recover_waits SET awake_deadline = (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = NEW.key AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting')
  WHERE session = NEW.key AND (OLD.key IS NOT NEW.key) AND awake_deadline IS NOT (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = NEW.key AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting');
        DELETE FROM session_recover_waits WHERE session IN (SELECT session FROM session_recover_session_stage)
    AND NOT (EXISTS (SELECT 1 FROM sessions s WHERE s.key = session_recover_waits.session AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = session_recover_waits.session ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:'))));
  INSERT INTO session_recover_waits (session, awake_deadline) SELECT r.session, (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = r.session AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting') FROM session_recover_session_stage r WHERE EXISTS (SELECT 1 FROM sessions s WHERE s.key = r.session AND s.archived_at IS NULL AND s.running != 1)
  AND EXISTS (SELECT 1 FROM turns t WHERE t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = r.session ORDER BY started_at DESC, rowid DESC LIMIT 1)
    AND t.ended_at IS NOT NULL AND (t.declared = 'waiting' OR (t.outcome = 'failed' AND substr(t.detail, 1, 11) = 'rate_limit:')))
    AND NOT EXISTS (SELECT 1 FROM session_recover_waits w WHERE w.session = r.session);
  UPDATE session_recover_waits
  SET awake_deadline = (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = session_recover_waits.session AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting')
  WHERE session IN (SELECT session FROM session_recover_session_stage) AND awake_deadline IS NOT (SELECT CASE WHEN typeof(t.ended_at) = 'integer' AND t.ended_at BETWEEN -2251799813685247 AND 2251799813685247
  AND (t.wait_seconds IS NULL OR (typeof(t.wait_seconds) = 'integer' AND t.wait_seconds BETWEEN -2251799813685 AND 2251799813685))
  THEN t.ended_at + COALESCE(t.wait_seconds, 0) * 1000 ELSE -9007199254740991 END FROM sessions s
  CROSS JOIN turns t ON t.rowid = (SELECT rowid FROM turns INDEXED BY turns_by_session
    WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1)
  WHERE s.key = session_recover_waits.session AND s.archived_at IS NULL AND s.running != 1 AND t.ended_at IS NOT NULL AND t.declared = 'waiting');
  DELETE FROM session_recover_session_stage WHERE session IS NOT NULL;
      END;
CREATE TRIGGER session_recover_session_drop AFTER DELETE ON sessions BEGIN
        DELETE FROM session_recover_waits WHERE session = OLD.key;
      END;
CREATE TRIGGER session_count_seen_add AFTER INSERT ON session_count_seen BEGIN UPDATE session_count_groups SET n = n + 1 WHERE kind = CASE WHEN NEW.ws IS NULL THEN 0 ELSE 1 END AND ws = COALESCE(NEW.ws, '') AND connect = NEW.connect;
  INSERT INTO session_count_groups (kind, ws, connect, n)
    SELECT CASE WHEN NEW.ws IS NULL THEN 0 ELSE 1 END, COALESCE(NEW.ws, ''), NEW.connect, 1
    WHERE NOT EXISTS (SELECT 1 FROM session_count_groups WHERE kind = CASE WHEN NEW.ws IS NULL THEN 0 ELSE 1 END AND ws = COALESCE(NEW.ws, '') AND connect = NEW.connect);
  UPDATE session_count_totals SET n = n + 1 WHERE kind = CASE WHEN NEW.ws IS NULL THEN 0 ELSE 1 END AND ws = COALESCE(NEW.ws, '');
  INSERT INTO session_count_totals (kind, ws, n)
    SELECT CASE WHEN NEW.ws IS NULL THEN 0 ELSE 1 END, COALESCE(NEW.ws, ''), 1
    WHERE NOT EXISTS (SELECT 1 FROM session_count_totals WHERE kind = CASE WHEN NEW.ws IS NULL THEN 0 ELSE 1 END AND ws = COALESCE(NEW.ws, '')); END;
CREATE TRIGGER session_count_seen_drop AFTER DELETE ON session_count_seen BEGIN UPDATE session_count_groups SET n = n - 1 WHERE kind = CASE WHEN OLD.ws IS NULL THEN 0 ELSE 1 END AND ws = COALESCE(OLD.ws, '') AND connect = OLD.connect;
  DELETE FROM session_count_groups WHERE kind = CASE WHEN OLD.ws IS NULL THEN 0 ELSE 1 END AND ws = COALESCE(OLD.ws, '') AND connect = OLD.connect AND n = 0;
  UPDATE session_count_totals SET n = n - 1 WHERE kind = CASE WHEN OLD.ws IS NULL THEN 0 ELSE 1 END AND ws = COALESCE(OLD.ws, '');
  DELETE FROM session_count_totals WHERE kind = CASE WHEN OLD.ws IS NULL THEN 0 ELSE 1 END AND ws = COALESCE(OLD.ws, '') AND n = 0; END;
CREATE TRIGGER session_count_before_add BEFORE INSERT ON sessions BEGIN DELETE FROM session_count_replaced;
  INSERT INTO session_count_replaced (session)
    SELECT key FROM sessions WHERE key = NEW.key
  UNION SELECT key FROM sessions WHERE token = NEW.token
  UNION SELECT key FROM sessions WHERE rowid = NEW.rowid
    ; END;
CREATE TRIGGER session_count_add AFTER INSERT ON sessions BEGIN DELETE FROM session_count_seen
  WHERE session IN (SELECT session FROM session_count_replaced)
    AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.key = session_count_seen.session
      AND s.connect IS session_count_seen.connect AND s.ws IS session_count_seen.ws);
  INSERT INTO session_count_seen (session, connect, ws)
    SELECT s.key, s.connect, s.ws FROM session_count_replaced r CROSS JOIN sessions s ON s.key = r.session
    WHERE NOT EXISTS (SELECT 1 FROM session_count_seen c WHERE c.session = s.key);
  DELETE FROM session_count_replaced; INSERT INTO session_count_seen (session, connect, ws)
  SELECT s.key, s.connect, s.ws FROM sessions s WHERE s.key = NEW.key
    AND NOT EXISTS (SELECT 1 FROM session_count_seen c WHERE c.session = s.key); END;
CREATE TRIGGER session_count_before_change BEFORE UPDATE ON sessions
        WHEN OLD.key IS NOT NEW.key OR OLD.token IS NOT NEW.token OR OLD.rowid IS NOT NEW.rowid
          OR OLD.connect IS NOT NEW.connect OR OLD.ws IS NOT NEW.ws BEGIN DELETE FROM session_count_replaced;
  INSERT INTO session_count_replaced (session)
    SELECT key FROM sessions WHERE key = NEW.key
  UNION SELECT key FROM sessions WHERE token = NEW.token
  UNION SELECT key FROM sessions WHERE rowid = NEW.rowid
    UNION SELECT OLD.key; END;
CREATE TRIGGER session_count_change AFTER UPDATE ON sessions
        WHEN OLD.key IS NOT NEW.key OR OLD.token IS NOT NEW.token OR OLD.rowid IS NOT NEW.rowid
          OR OLD.connect IS NOT NEW.connect OR OLD.ws IS NOT NEW.ws BEGIN DELETE FROM session_count_seen
  WHERE session IN (SELECT session FROM session_count_replaced)
    AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.key = session_count_seen.session
      AND s.connect IS session_count_seen.connect AND s.ws IS session_count_seen.ws);
  INSERT INTO session_count_seen (session, connect, ws)
    SELECT s.key, s.connect, s.ws FROM session_count_replaced r CROSS JOIN sessions s ON s.key = r.session
    WHERE NOT EXISTS (SELECT 1 FROM session_count_seen c WHERE c.session = s.key);
  DELETE FROM session_count_replaced; INSERT INTO session_count_seen (session, connect, ws)
  SELECT s.key, s.connect, s.ws FROM sessions s WHERE s.key = NEW.key
    AND NOT EXISTS (SELECT 1 FROM session_count_seen c WHERE c.session = s.key); END;
CREATE TRIGGER session_count_drop AFTER DELETE ON sessions BEGIN
        DELETE FROM session_count_seen WHERE session = OLD.key;
      END;
CREATE TRIGGER session_list_before_add BEFORE INSERT ON sessions BEGIN DELETE FROM session_list_replaced;
  INSERT INTO session_list_replaced (session, kind, ws, archived, connect) SELECT s.key, CASE WHEN s.ws IS NULL THEN 0 ELSE 1 END, COALESCE(s.ws, ''), (s.archived_at IS NOT NULL), s.connect FROM sessions s WHERE s.key = NEW.key
  UNION SELECT s.key, CASE WHEN s.ws IS NULL THEN 0 ELSE 1 END, COALESCE(s.ws, ''), (s.archived_at IS NOT NULL), s.connect FROM sessions s WHERE s.token = NEW.token
  UNION SELECT s.key, CASE WHEN s.ws IS NULL THEN 0 ELSE 1 END, COALESCE(s.ws, ''), (s.archived_at IS NOT NULL), s.connect FROM sessions s WHERE s.rowid = NEW.rowid
    ; END;
CREATE TRIGGER session_list_add AFTER INSERT ON sessions BEGIN DELETE FROM session_list_rows WHERE (kind, ws, archived, connect, session) IN
    (SELECT kind, ws, archived, connect, session FROM session_list_replaced)
  AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.key = session_list_rows.session AND session_list_rows.kind = CASE WHEN s.ws IS NULL THEN 0 ELSE 1 END AND session_list_rows.ws = COALESCE(s.ws, '')
  AND session_list_rows.archived = (s.archived_at IS NOT NULL) AND session_list_rows.connect = s.connect AND session_list_rows.session = s.key);
  INSERT INTO session_list_rows (session, kind, ws, archived, connect)
    SELECT s.key, CASE WHEN s.ws IS NULL THEN 0 ELSE 1 END, COALESCE(s.ws, ''), (s.archived_at IS NOT NULL), s.connect FROM session_list_replaced r
    CROSS JOIN sessions s ON s.key = r.session
    WHERE NOT EXISTS (SELECT 1 FROM session_list_rows i WHERE i.kind = CASE WHEN s.ws IS NULL THEN 0 ELSE 1 END AND i.ws = COALESCE(s.ws, '')
  AND i.archived = (s.archived_at IS NOT NULL) AND i.connect = s.connect AND i.session = s.key);
  DELETE FROM session_list_replaced; INSERT INTO session_list_rows (session, kind, ws, archived, connect)
  SELECT s.key, CASE WHEN s.ws IS NULL THEN 0 ELSE 1 END, COALESCE(s.ws, ''), (s.archived_at IS NOT NULL), s.connect FROM sessions s WHERE s.key = NEW.key
    AND NOT EXISTS (SELECT 1 FROM session_list_rows i WHERE i.kind = CASE WHEN s.ws IS NULL THEN 0 ELSE 1 END AND i.ws = COALESCE(s.ws, '')
  AND i.archived = (s.archived_at IS NOT NULL) AND i.connect = s.connect AND i.session = s.key); END;
CREATE TRIGGER session_list_before_change BEFORE UPDATE ON sessions
        WHEN OLD.key IS NOT NEW.key OR OLD.token IS NOT NEW.token OR OLD.rowid IS NOT NEW.rowid
          OR OLD.connect IS NOT NEW.connect OR OLD.ws IS NOT NEW.ws
          OR (OLD.archived_at IS NULL) IS NOT (NEW.archived_at IS NULL) BEGIN DELETE FROM session_list_replaced;
  INSERT INTO session_list_replaced (session, kind, ws, archived, connect) SELECT s.key, CASE WHEN s.ws IS NULL THEN 0 ELSE 1 END, COALESCE(s.ws, ''), (s.archived_at IS NOT NULL), s.connect FROM sessions s WHERE s.key = NEW.key
  UNION SELECT s.key, CASE WHEN s.ws IS NULL THEN 0 ELSE 1 END, COALESCE(s.ws, ''), (s.archived_at IS NOT NULL), s.connect FROM sessions s WHERE s.token = NEW.token
  UNION SELECT s.key, CASE WHEN s.ws IS NULL THEN 0 ELSE 1 END, COALESCE(s.ws, ''), (s.archived_at IS NOT NULL), s.connect FROM sessions s WHERE s.rowid = NEW.rowid
    UNION SELECT OLD.key, CASE WHEN OLD.ws IS NULL THEN 0 ELSE 1 END, COALESCE(OLD.ws, ''), (OLD.archived_at IS NOT NULL), OLD.connect; END;
CREATE TRIGGER session_list_change AFTER UPDATE ON sessions
        WHEN OLD.key IS NOT NEW.key OR OLD.token IS NOT NEW.token OR OLD.rowid IS NOT NEW.rowid
          OR OLD.connect IS NOT NEW.connect OR OLD.ws IS NOT NEW.ws
          OR (OLD.archived_at IS NULL) IS NOT (NEW.archived_at IS NULL) BEGIN DELETE FROM session_list_rows WHERE (kind, ws, archived, connect, session) IN
    (SELECT kind, ws, archived, connect, session FROM session_list_replaced)
  AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.key = session_list_rows.session AND session_list_rows.kind = CASE WHEN s.ws IS NULL THEN 0 ELSE 1 END AND session_list_rows.ws = COALESCE(s.ws, '')
  AND session_list_rows.archived = (s.archived_at IS NOT NULL) AND session_list_rows.connect = s.connect AND session_list_rows.session = s.key);
  INSERT INTO session_list_rows (session, kind, ws, archived, connect)
    SELECT s.key, CASE WHEN s.ws IS NULL THEN 0 ELSE 1 END, COALESCE(s.ws, ''), (s.archived_at IS NOT NULL), s.connect FROM session_list_replaced r
    CROSS JOIN sessions s ON s.key = r.session
    WHERE NOT EXISTS (SELECT 1 FROM session_list_rows i WHERE i.kind = CASE WHEN s.ws IS NULL THEN 0 ELSE 1 END AND i.ws = COALESCE(s.ws, '')
  AND i.archived = (s.archived_at IS NOT NULL) AND i.connect = s.connect AND i.session = s.key);
  DELETE FROM session_list_replaced; INSERT INTO session_list_rows (session, kind, ws, archived, connect)
  SELECT s.key, CASE WHEN s.ws IS NULL THEN 0 ELSE 1 END, COALESCE(s.ws, ''), (s.archived_at IS NOT NULL), s.connect FROM sessions s WHERE s.key = NEW.key
    AND NOT EXISTS (SELECT 1 FROM session_list_rows i WHERE i.kind = CASE WHEN s.ws IS NULL THEN 0 ELSE 1 END AND i.ws = COALESCE(s.ws, '')
  AND i.archived = (s.archived_at IS NOT NULL) AND i.connect = s.connect AND i.session = s.key); END;
CREATE TRIGGER session_list_drop AFTER DELETE ON sessions BEGIN
        DELETE FROM session_list_rows WHERE session_list_rows.kind = CASE WHEN OLD.ws IS NULL THEN 0 ELSE 1 END AND session_list_rows.ws = COALESCE(OLD.ws, '')
  AND session_list_rows.archived = (OLD.archived_at IS NOT NULL) AND session_list_rows.connect = OLD.connect AND session_list_rows.session = OLD.key;
      END;
CREATE TRIGGER session_binding_before_add BEFORE INSERT ON bindings BEGIN DELETE FROM session_binding_replaced;
  INSERT INTO session_binding_replaced (binding_rowid, session, connect) SELECT b.rowid, b.session_key, b.connect FROM bindings b
  WHERE NEW.connect IS NOT NULL AND b.connect = NEW.connect
  UNION SELECT b.rowid, b.session_key, b.connect FROM bindings b WHERE b.rowid = NEW.rowid
    ; END;
CREATE TRIGGER session_binding_add AFTER INSERT ON bindings BEGIN DELETE FROM session_binding_rows WHERE (session, binding_rowid) IN
    (SELECT session, binding_rowid FROM session_binding_replaced)
  AND NOT EXISTS (SELECT 1 FROM bindings b WHERE b.rowid = session_binding_rows.binding_rowid
    AND b.session_key = session_binding_rows.session AND b.connect IS session_binding_rows.connect);
  INSERT INTO session_binding_rows (session, binding_rowid, connect)
    SELECT b.session_key, b.rowid, b.connect FROM session_binding_replaced r CROSS JOIN bindings b ON b.rowid = r.binding_rowid
    WHERE NOT EXISTS (SELECT 1 FROM session_binding_rows i WHERE i.session = b.session_key AND i.binding_rowid = b.rowid);
  DELETE FROM session_binding_replaced; INSERT INTO session_binding_rows (session, binding_rowid, connect)
  SELECT b.session_key, b.rowid, b.connect FROM bindings b WHERE b.rowid = NEW.rowid
    AND NOT EXISTS (SELECT 1 FROM session_binding_rows i WHERE i.session = b.session_key AND i.binding_rowid = b.rowid); END;
CREATE TRIGGER session_binding_before_change BEFORE UPDATE ON bindings
        WHEN OLD.rowid IS NOT NEW.rowid OR OLD.connect IS NOT NEW.connect OR OLD.session_key IS NOT NEW.session_key
        BEGIN DELETE FROM session_binding_replaced;
  INSERT INTO session_binding_replaced (binding_rowid, session, connect) SELECT b.rowid, b.session_key, b.connect FROM bindings b
  WHERE NEW.connect IS NOT NULL AND b.connect = NEW.connect
  UNION SELECT b.rowid, b.session_key, b.connect FROM bindings b WHERE b.rowid = NEW.rowid
    UNION SELECT OLD.rowid, OLD.session_key, OLD.connect; END;
CREATE TRIGGER session_binding_change AFTER UPDATE ON bindings
        WHEN OLD.rowid IS NOT NEW.rowid OR OLD.connect IS NOT NEW.connect OR OLD.session_key IS NOT NEW.session_key
        BEGIN DELETE FROM session_binding_rows WHERE (session, binding_rowid) IN
    (SELECT session, binding_rowid FROM session_binding_replaced)
  AND NOT EXISTS (SELECT 1 FROM bindings b WHERE b.rowid = session_binding_rows.binding_rowid
    AND b.session_key = session_binding_rows.session AND b.connect IS session_binding_rows.connect);
  INSERT INTO session_binding_rows (session, binding_rowid, connect)
    SELECT b.session_key, b.rowid, b.connect FROM session_binding_replaced r CROSS JOIN bindings b ON b.rowid = r.binding_rowid
    WHERE NOT EXISTS (SELECT 1 FROM session_binding_rows i WHERE i.session = b.session_key AND i.binding_rowid = b.rowid);
  DELETE FROM session_binding_replaced; INSERT INTO session_binding_rows (session, binding_rowid, connect)
  SELECT b.session_key, b.rowid, b.connect FROM bindings b WHERE b.rowid = NEW.rowid
    AND NOT EXISTS (SELECT 1 FROM session_binding_rows i WHERE i.session = b.session_key AND i.binding_rowid = b.rowid); END;
CREATE TRIGGER session_binding_drop AFTER DELETE ON bindings BEGIN
        DELETE FROM session_binding_rows WHERE session = OLD.session_key AND binding_rowid = OLD.rowid;
      END;
CREATE TRIGGER archive_pin_before_add BEFORE INSERT ON pins BEGIN DELETE FROM archive_pin_replaced; INSERT INTO archive_pin_replaced (position, value) SELECT rowid, session FROM pins WHERE viewer = NEW.viewer AND session = NEW.session
    UNION SELECT rowid, session FROM pins WHERE rowid = NEW.rowid
    ; END;
CREATE TRIGGER archive_pin_add AFTER INSERT ON pins BEGIN DELETE FROM archive_pin_rows WHERE (session, position) IN (SELECT value, position FROM archive_pin_replaced)
      AND NOT EXISTS (SELECT 1 FROM pins s WHERE s.rowid = archive_pin_rows.position AND s.session IS archive_pin_rows.session);
    INSERT INTO archive_pin_rows (session, position) SELECT s.session, s.rowid FROM archive_pin_replaced r CROSS JOIN pins s ON s.rowid = r.position
      WHERE NOT EXISTS (SELECT 1 FROM archive_pin_rows i WHERE i.session IS s.session AND i.position = s.rowid);
    DELETE FROM archive_pin_replaced; INSERT INTO archive_pin_rows (session, position) SELECT s.session, s.rowid FROM pins s WHERE s.rowid = NEW.rowid
    AND NOT EXISTS (SELECT 1 FROM archive_pin_rows i WHERE i.session IS s.session AND i.position = s.rowid); END;
CREATE TRIGGER archive_pin_before_change BEFORE UPDATE ON pins WHEN OLD.rowid IS NOT NEW.rowid OR OLD.viewer IS NOT NEW.viewer OR OLD.session IS NOT NEW.session BEGIN DELETE FROM archive_pin_replaced; INSERT INTO archive_pin_replaced (position, value) SELECT rowid, session FROM pins WHERE viewer = NEW.viewer AND session = NEW.session
    UNION SELECT rowid, session FROM pins WHERE rowid = NEW.rowid
    UNION SELECT OLD.rowid, OLD.session; END;
CREATE TRIGGER archive_pin_change AFTER UPDATE ON pins WHEN OLD.rowid IS NOT NEW.rowid OR OLD.viewer IS NOT NEW.viewer OR OLD.session IS NOT NEW.session BEGIN DELETE FROM archive_pin_rows WHERE (session, position) IN (SELECT value, position FROM archive_pin_replaced)
      AND NOT EXISTS (SELECT 1 FROM pins s WHERE s.rowid = archive_pin_rows.position AND s.session IS archive_pin_rows.session);
    INSERT INTO archive_pin_rows (session, position) SELECT s.session, s.rowid FROM archive_pin_replaced r CROSS JOIN pins s ON s.rowid = r.position
      WHERE NOT EXISTS (SELECT 1 FROM archive_pin_rows i WHERE i.session IS s.session AND i.position = s.rowid);
    DELETE FROM archive_pin_replaced; INSERT INTO archive_pin_rows (session, position) SELECT s.session, s.rowid FROM pins s WHERE s.rowid = NEW.rowid
    AND NOT EXISTS (SELECT 1 FROM archive_pin_rows i WHERE i.session IS s.session AND i.position = s.rowid); END;
CREATE TRIGGER archive_pin_drop AFTER DELETE ON pins BEGIN
      DELETE FROM archive_pin_rows WHERE session IS OLD.session AND position = OLD.rowid;
    END;
CREATE TRIGGER archive_keep_before_add BEFORE INSERT ON kept_chats BEGIN DELETE FROM archive_keep_replaced; INSERT INTO archive_keep_replaced (position, value) SELECT rowid, thread FROM kept_chats WHERE viewer = NEW.viewer AND thread = NEW.thread
    UNION SELECT rowid, thread FROM kept_chats WHERE rowid = NEW.rowid
    ; END;
CREATE TRIGGER archive_keep_add AFTER INSERT ON kept_chats BEGIN DELETE FROM archive_keep_rows WHERE (thread, position) IN (SELECT value, position FROM archive_keep_replaced)
      AND NOT EXISTS (SELECT 1 FROM kept_chats s WHERE s.rowid = archive_keep_rows.position AND s.thread IS archive_keep_rows.thread);
    INSERT INTO archive_keep_rows (thread, position) SELECT s.thread, s.rowid FROM archive_keep_replaced r CROSS JOIN kept_chats s ON s.rowid = r.position
      WHERE NOT EXISTS (SELECT 1 FROM archive_keep_rows i WHERE i.thread IS s.thread AND i.position = s.rowid);
    DELETE FROM archive_keep_replaced; INSERT INTO archive_keep_rows (thread, position) SELECT s.thread, s.rowid FROM kept_chats s WHERE s.rowid = NEW.rowid
    AND NOT EXISTS (SELECT 1 FROM archive_keep_rows i WHERE i.thread IS s.thread AND i.position = s.rowid); END;
CREATE TRIGGER archive_keep_before_change BEFORE UPDATE ON kept_chats WHEN OLD.rowid IS NOT NEW.rowid OR OLD.viewer IS NOT NEW.viewer OR OLD.thread IS NOT NEW.thread BEGIN DELETE FROM archive_keep_replaced; INSERT INTO archive_keep_replaced (position, value) SELECT rowid, thread FROM kept_chats WHERE viewer = NEW.viewer AND thread = NEW.thread
    UNION SELECT rowid, thread FROM kept_chats WHERE rowid = NEW.rowid
    UNION SELECT OLD.rowid, OLD.thread; END;
CREATE TRIGGER archive_keep_change AFTER UPDATE ON kept_chats WHEN OLD.rowid IS NOT NEW.rowid OR OLD.viewer IS NOT NEW.viewer OR OLD.thread IS NOT NEW.thread BEGIN DELETE FROM archive_keep_rows WHERE (thread, position) IN (SELECT value, position FROM archive_keep_replaced)
      AND NOT EXISTS (SELECT 1 FROM kept_chats s WHERE s.rowid = archive_keep_rows.position AND s.thread IS archive_keep_rows.thread);
    INSERT INTO archive_keep_rows (thread, position) SELECT s.thread, s.rowid FROM archive_keep_replaced r CROSS JOIN kept_chats s ON s.rowid = r.position
      WHERE NOT EXISTS (SELECT 1 FROM archive_keep_rows i WHERE i.thread IS s.thread AND i.position = s.rowid);
    DELETE FROM archive_keep_replaced; INSERT INTO archive_keep_rows (thread, position) SELECT s.thread, s.rowid FROM kept_chats s WHERE s.rowid = NEW.rowid
    AND NOT EXISTS (SELECT 1 FROM archive_keep_rows i WHERE i.thread IS s.thread AND i.position = s.rowid); END;
CREATE TRIGGER archive_keep_drop AFTER DELETE ON kept_chats BEGIN
      DELETE FROM archive_keep_rows WHERE thread IS OLD.thread AND position = OLD.rowid;
    END;
CREATE TRIGGER session_up_job_before_add BEFORE INSERT ON jobs
        WHEN EXISTS (SELECT 1 FROM session_up_job_replaced)
          OR EXISTS (SELECT 1 FROM jobs WHERE id = NEW.id OR token = NEW.token OR rowid = NEW.rowid)
        BEGIN DELETE FROM session_up_job_replaced;
  INSERT INTO session_up_job_replaced (job_rowid, session) SELECT j.rowid, j.session_key FROM jobs j WHERE j.id = NEW.id
  UNION SELECT j.rowid, j.session_key FROM jobs j WHERE j.token = NEW.token
  UNION SELECT j.rowid, j.session_key FROM jobs j WHERE j.rowid = NEW.rowid
    ; END;
CREATE TRIGGER session_up_job_add AFTER INSERT ON jobs
        WHEN (NEW.state = 'running' OR (NEW.state = 'exited' AND NEW.port IS NOT NULL)) OR EXISTS (SELECT 1 FROM session_up_job_replaced)
        BEGIN DELETE FROM session_up_job_rows WHERE (session, job_rowid) IN
    (SELECT session, job_rowid FROM session_up_job_replaced)
    AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.rowid = session_up_job_rows.job_rowid
      AND j.session_key = session_up_job_rows.session AND (j.state = 'running' OR (j.state = 'exited' AND j.port IS NOT NULL)));
  INSERT INTO session_up_job_rows (session, job_rowid)
    SELECT j.session_key, j.rowid FROM session_up_job_replaced r CROSS JOIN jobs j ON j.rowid = r.job_rowid
    WHERE (j.state = 'running' OR (j.state = 'exited' AND j.port IS NOT NULL)) AND NOT EXISTS (SELECT 1 FROM session_up_job_rows i
      WHERE i.session = j.session_key AND i.job_rowid = j.rowid);
  DELETE FROM session_up_job_replaced; INSERT INTO session_up_job_rows (session, job_rowid)
  SELECT j.session_key, j.rowid FROM jobs j WHERE j.rowid = NEW.rowid AND (j.state = 'running' OR (j.state = 'exited' AND j.port IS NOT NULL))
    AND NOT EXISTS (SELECT 1 FROM session_up_job_rows i WHERE i.session = j.session_key AND i.job_rowid = j.rowid); END;
CREATE TRIGGER session_up_job_before_change BEFORE UPDATE ON jobs
        WHEN OLD.rowid IS NOT NEW.rowid OR OLD.id IS NOT NEW.id OR OLD.token IS NOT NEW.token
  OR OLD.session_key IS NOT NEW.session_key OR (OLD.state = 'running' OR (OLD.state = 'exited' AND OLD.port IS NOT NULL)) IS NOT (NEW.state = 'running' OR (NEW.state = 'exited' AND NEW.port IS NOT NULL))
  OR EXISTS (SELECT 1 FROM session_up_job_replaced)
        BEGIN DELETE FROM session_up_job_replaced;
  INSERT INTO session_up_job_replaced (job_rowid, session) SELECT j.rowid, j.session_key FROM jobs j WHERE j.id = NEW.id
  UNION SELECT j.rowid, j.session_key FROM jobs j WHERE j.token = NEW.token
  UNION SELECT j.rowid, j.session_key FROM jobs j WHERE j.rowid = NEW.rowid
    UNION SELECT OLD.rowid, OLD.session_key; END;
CREATE TRIGGER session_up_job_change AFTER UPDATE ON jobs
        WHEN OLD.rowid IS NOT NEW.rowid OR OLD.id IS NOT NEW.id OR OLD.token IS NOT NEW.token
  OR OLD.session_key IS NOT NEW.session_key OR (OLD.state = 'running' OR (OLD.state = 'exited' AND OLD.port IS NOT NULL)) IS NOT (NEW.state = 'running' OR (NEW.state = 'exited' AND NEW.port IS NOT NULL))
  OR EXISTS (SELECT 1 FROM session_up_job_replaced)
        BEGIN DELETE FROM session_up_job_rows WHERE (session, job_rowid) IN
    (SELECT session, job_rowid FROM session_up_job_replaced)
    AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.rowid = session_up_job_rows.job_rowid
      AND j.session_key = session_up_job_rows.session AND (j.state = 'running' OR (j.state = 'exited' AND j.port IS NOT NULL)));
  INSERT INTO session_up_job_rows (session, job_rowid)
    SELECT j.session_key, j.rowid FROM session_up_job_replaced r CROSS JOIN jobs j ON j.rowid = r.job_rowid
    WHERE (j.state = 'running' OR (j.state = 'exited' AND j.port IS NOT NULL)) AND NOT EXISTS (SELECT 1 FROM session_up_job_rows i
      WHERE i.session = j.session_key AND i.job_rowid = j.rowid);
  DELETE FROM session_up_job_replaced; INSERT INTO session_up_job_rows (session, job_rowid)
  SELECT j.session_key, j.rowid FROM jobs j WHERE j.rowid = NEW.rowid AND (j.state = 'running' OR (j.state = 'exited' AND j.port IS NOT NULL))
    AND NOT EXISTS (SELECT 1 FROM session_up_job_rows i WHERE i.session = j.session_key AND i.job_rowid = j.rowid); END;
CREATE TRIGGER session_up_job_drop AFTER DELETE ON jobs WHEN (OLD.state = 'running' OR (OLD.state = 'exited' AND OLD.port IS NOT NULL)) BEGIN
        DELETE FROM session_up_job_rows WHERE session = OLD.session_key AND job_rowid = OLD.rowid;
      END;
CREATE TRIGGER workspace_up_row_add AFTER INSERT ON session_up_job_rows
      WHEN NOT EXISTS (SELECT 1 FROM workspace_up_sessions WHERE session=NEW.session)
      BEGIN INSERT INTO workspace_up_sessions(session,scope,ws)
  SELECT x.session, CASE WHEN (typeof(x.session) <> 'text'
  OR instr(CAST(x.session AS BLOB), x'00') > 0 OR x.session GLOB '*[^ -~]*'
  OR (s.ws IS NOT NULL AND (typeof(s.ws) <> 'text' OR instr(CAST(s.ws AS BLOB), x'00') > 0
    OR s.ws GLOB '*[^ -~]*'))) THEN 2 WHEN s.ws IS NULL THEN 1 ELSE 0 END,
  CASE WHEN (typeof(x.session) <> 'text'
  OR instr(CAST(x.session AS BLOB), x'00') > 0 OR x.session GLOB '*[^ -~]*'
  OR (s.ws IS NOT NULL AND (typeof(s.ws) <> 'text' OR instr(CAST(s.ws AS BLOB), x'00') > 0
    OR s.ws GLOB '*[^ -~]*'))) OR s.ws IS NULL THEN '' ELSE s.ws END FROM (SELECT NEW.session AS session) x
  LEFT JOIN sessions s ON s.key=x.session
  WHERE EXISTS (SELECT 1 FROM session_up_job_rows u WHERE u.session=x.session) ON CONFLICT(session) DO UPDATE SET scope=excluded.scope, ws=excluded.ws
  WHERE scope IS NOT excluded.scope OR ws IS NOT excluded.ws; END;
CREATE TRIGGER workspace_up_row_drop AFTER DELETE ON session_up_job_rows
      WHEN NOT EXISTS (SELECT 1 FROM session_up_job_rows WHERE session=OLD.session)
      BEGIN DELETE FROM workspace_up_sessions WHERE session=OLD.session; END;
CREATE TRIGGER workspace_up_before_session_add BEFORE INSERT ON sessions
      WHEN EXISTS (SELECT 1 FROM workspace_up_session_replaced) OR EXISTS (SELECT s.key FROM sessions s WHERE (s.key=NEW.key OR s.token=NEW.token OR s.rowid=NEW.rowid)
  AND EXISTS (SELECT 1 FROM workspace_up_sessions p WHERE p.session=s.key))
      BEGIN DELETE FROM workspace_up_session_replaced WHERE session IS NOT NULL; INSERT OR IGNORE INTO workspace_up_session_replaced SELECT s.key FROM sessions s WHERE (s.key=NEW.key OR s.token=NEW.token OR s.rowid=NEW.rowid)
  AND EXISTS (SELECT 1 FROM workspace_up_sessions p WHERE p.session=s.key); END;
CREATE TRIGGER workspace_up_after_session_add AFTER INSERT ON sessions
      BEGIN DELETE FROM workspace_up_sessions WHERE session IN (SELECT session FROM workspace_up_session_replaced)
    AND NOT EXISTS (SELECT 1 FROM session_up_job_rows u WHERE u.session=workspace_up_sessions.session);
  INSERT INTO workspace_up_sessions(session,scope,ws)
    SELECT r.session, CASE WHEN (typeof(r.session) <> 'text'
  OR instr(CAST(r.session AS BLOB), x'00') > 0 OR r.session GLOB '*[^ -~]*'
  OR (s.ws IS NOT NULL AND (typeof(s.ws) <> 'text' OR instr(CAST(s.ws AS BLOB), x'00') > 0
    OR s.ws GLOB '*[^ -~]*'))) THEN 2 WHEN s.ws IS NULL THEN 1 ELSE 0 END,
  CASE WHEN (typeof(r.session) <> 'text'
  OR instr(CAST(r.session AS BLOB), x'00') > 0 OR r.session GLOB '*[^ -~]*'
  OR (s.ws IS NOT NULL AND (typeof(s.ws) <> 'text' OR instr(CAST(s.ws AS BLOB), x'00') > 0
    OR s.ws GLOB '*[^ -~]*'))) OR s.ws IS NULL THEN '' ELSE s.ws END FROM workspace_up_session_replaced r
    LEFT JOIN sessions s ON s.key=r.session
    WHERE EXISTS (SELECT 1 FROM session_up_job_rows u WHERE u.session=r.session) ON CONFLICT(session) DO UPDATE SET scope=excluded.scope, ws=excluded.ws
  WHERE scope IS NOT excluded.scope OR ws IS NOT excluded.ws; INSERT INTO workspace_up_sessions(session,scope,ws)
  SELECT x.session, CASE WHEN (typeof(x.session) <> 'text'
  OR instr(CAST(x.session AS BLOB), x'00') > 0 OR x.session GLOB '*[^ -~]*'
  OR (s.ws IS NOT NULL AND (typeof(s.ws) <> 'text' OR instr(CAST(s.ws AS BLOB), x'00') > 0
    OR s.ws GLOB '*[^ -~]*'))) THEN 2 WHEN s.ws IS NULL THEN 1 ELSE 0 END,
  CASE WHEN (typeof(x.session) <> 'text'
  OR instr(CAST(x.session AS BLOB), x'00') > 0 OR x.session GLOB '*[^ -~]*'
  OR (s.ws IS NOT NULL AND (typeof(s.ws) <> 'text' OR instr(CAST(s.ws AS BLOB), x'00') > 0
    OR s.ws GLOB '*[^ -~]*'))) OR s.ws IS NULL THEN '' ELSE s.ws END FROM (SELECT NEW.key AS session) x
  LEFT JOIN sessions s ON s.key=x.session
  WHERE EXISTS (SELECT 1 FROM session_up_job_rows u WHERE u.session=x.session) ON CONFLICT(session) DO UPDATE SET scope=excluded.scope, ws=excluded.ws
  WHERE scope IS NOT excluded.scope OR ws IS NOT excluded.ws; DELETE FROM workspace_up_session_replaced WHERE session IS NOT NULL; END;
CREATE TRIGGER workspace_up_before_session_change BEFORE UPDATE ON sessions
      WHEN OLD.rowid IS NOT NEW.rowid OR OLD.key IS NOT NEW.key OR OLD.token IS NOT NEW.token
      BEGIN DELETE FROM workspace_up_session_replaced WHERE session IS NOT NULL;
        INSERT OR IGNORE INTO workspace_up_session_replaced SELECT OLD.key
          WHERE EXISTS (SELECT 1 FROM workspace_up_sessions WHERE session=OLD.key);
        INSERT OR IGNORE INTO workspace_up_session_replaced SELECT s.key FROM sessions s WHERE (s.key=NEW.key OR s.token=NEW.token OR s.rowid=NEW.rowid)
  AND EXISTS (SELECT 1 FROM workspace_up_sessions p WHERE p.session=s.key);
      END;
CREATE TRIGGER workspace_up_after_session_change AFTER UPDATE ON sessions
      WHEN OLD.rowid IS NOT NEW.rowid OR OLD.key IS NOT NEW.key OR OLD.token IS NOT NEW.token OR OLD.ws IS NOT NEW.ws
      BEGIN DELETE FROM workspace_up_sessions WHERE session IN (SELECT session FROM workspace_up_session_replaced)
    AND NOT EXISTS (SELECT 1 FROM session_up_job_rows u WHERE u.session=workspace_up_sessions.session);
  INSERT INTO workspace_up_sessions(session,scope,ws)
    SELECT r.session, CASE WHEN (typeof(r.session) <> 'text'
  OR instr(CAST(r.session AS BLOB), x'00') > 0 OR r.session GLOB '*[^ -~]*'
  OR (s.ws IS NOT NULL AND (typeof(s.ws) <> 'text' OR instr(CAST(s.ws AS BLOB), x'00') > 0
    OR s.ws GLOB '*[^ -~]*'))) THEN 2 WHEN s.ws IS NULL THEN 1 ELSE 0 END,
  CASE WHEN (typeof(r.session) <> 'text'
  OR instr(CAST(r.session AS BLOB), x'00') > 0 OR r.session GLOB '*[^ -~]*'
  OR (s.ws IS NOT NULL AND (typeof(s.ws) <> 'text' OR instr(CAST(s.ws AS BLOB), x'00') > 0
    OR s.ws GLOB '*[^ -~]*'))) OR s.ws IS NULL THEN '' ELSE s.ws END FROM workspace_up_session_replaced r
    LEFT JOIN sessions s ON s.key=r.session
    WHERE EXISTS (SELECT 1 FROM session_up_job_rows u WHERE u.session=r.session) ON CONFLICT(session) DO UPDATE SET scope=excluded.scope, ws=excluded.ws
  WHERE scope IS NOT excluded.scope OR ws IS NOT excluded.ws; INSERT INTO workspace_up_sessions(session,scope,ws)
  SELECT x.session, CASE WHEN (typeof(x.session) <> 'text'
  OR instr(CAST(x.session AS BLOB), x'00') > 0 OR x.session GLOB '*[^ -~]*'
  OR (s.ws IS NOT NULL AND (typeof(s.ws) <> 'text' OR instr(CAST(s.ws AS BLOB), x'00') > 0
    OR s.ws GLOB '*[^ -~]*'))) THEN 2 WHEN s.ws IS NULL THEN 1 ELSE 0 END,
  CASE WHEN (typeof(x.session) <> 'text'
  OR instr(CAST(x.session AS BLOB), x'00') > 0 OR x.session GLOB '*[^ -~]*'
  OR (s.ws IS NOT NULL AND (typeof(s.ws) <> 'text' OR instr(CAST(s.ws AS BLOB), x'00') > 0
    OR s.ws GLOB '*[^ -~]*'))) OR s.ws IS NULL THEN '' ELSE s.ws END FROM (SELECT NEW.key AS session) x
  LEFT JOIN sessions s ON s.key=x.session
  WHERE EXISTS (SELECT 1 FROM session_up_job_rows u WHERE u.session=x.session) ON CONFLICT(session) DO UPDATE SET scope=excluded.scope, ws=excluded.ws
  WHERE scope IS NOT excluded.scope OR ws IS NOT excluded.ws; DELETE FROM workspace_up_session_replaced WHERE session IS NOT NULL; END;
CREATE TRIGGER workspace_up_after_session_drop AFTER DELETE ON sessions
      WHEN EXISTS (SELECT 1 FROM workspace_up_sessions WHERE session=OLD.key)
      BEGIN INSERT INTO workspace_up_sessions(session,scope,ws)
  SELECT x.session, CASE WHEN (typeof(x.session) <> 'text'
  OR instr(CAST(x.session AS BLOB), x'00') > 0 OR x.session GLOB '*[^ -~]*'
  OR (s.ws IS NOT NULL AND (typeof(s.ws) <> 'text' OR instr(CAST(s.ws AS BLOB), x'00') > 0
    OR s.ws GLOB '*[^ -~]*'))) THEN 2 WHEN s.ws IS NULL THEN 1 ELSE 0 END,
  CASE WHEN (typeof(x.session) <> 'text'
  OR instr(CAST(x.session AS BLOB), x'00') > 0 OR x.session GLOB '*[^ -~]*'
  OR (s.ws IS NOT NULL AND (typeof(s.ws) <> 'text' OR instr(CAST(s.ws AS BLOB), x'00') > 0
    OR s.ws GLOB '*[^ -~]*'))) OR s.ws IS NULL THEN '' ELSE s.ws END FROM (SELECT OLD.key AS session) x
  LEFT JOIN sessions s ON s.key=x.session
  WHERE EXISTS (SELECT 1 FROM session_up_job_rows u WHERE u.session=x.session) ON CONFLICT(session) DO UPDATE SET scope=excluded.scope, ws=excluded.ws
  WHERE scope IS NOT excluded.scope OR ws IS NOT excluded.ws; END;
CREATE TRIGGER job_name_first_before_add BEFORE INSERT ON thread_sessions BEGIN
        UPDATE job_name_first SET ready=0,restart=1 WHERE restart=0 AND best IN (
          SELECT rowid FROM thread_sessions WHERE rowid=NEW.rowid
          UNION SELECT rowid FROM thread_sessions WHERE thread=NEW.thread AND session=NEW.session);
      END;
CREATE TRIGGER job_name_first_after_add AFTER INSERT ON thread_sessions BEGIN
        UPDATE job_name_first SET best=NEW.rowid WHERE thread=NEW.thread AND restart=0 AND best IS NOT NEW.rowid
          AND (best IS NULL OR (SELECT rowid FROM thread_sessions WHERE rowid IN (best,NEW.rowid)
            ORDER BY joined_at,rowid LIMIT 1)=NEW.rowid);
      END;
CREATE TRIGGER job_name_first_before_change BEFORE UPDATE ON thread_sessions
      WHEN OLD.thread IS NOT NEW.thread OR OLD.session IS NOT NEW.session OR OLD.joined_at IS NOT NEW.joined_at OR OLD.rowid IS NOT NEW.rowid
      BEGIN
        UPDATE job_name_first SET ready=0,restart=1 WHERE restart=0 AND (best=OLD.rowid OR best IN (
          SELECT rowid FROM thread_sessions WHERE rowid=NEW.rowid
          UNION SELECT rowid FROM thread_sessions WHERE thread=NEW.thread AND session=NEW.session));
      END;
CREATE TRIGGER job_name_first_after_change AFTER UPDATE ON thread_sessions
      WHEN OLD.thread IS NOT NEW.thread OR OLD.session IS NOT NEW.session OR OLD.joined_at IS NOT NEW.joined_at OR OLD.rowid IS NOT NEW.rowid
      BEGIN
        UPDATE job_name_first SET best=NEW.rowid WHERE thread=NEW.thread AND restart=0 AND best IS NOT NEW.rowid
          AND (best IS NULL OR (SELECT rowid FROM thread_sessions WHERE rowid IN (best,NEW.rowid)
            ORDER BY joined_at,rowid LIMIT 1)=NEW.rowid);
      END;
CREATE TRIGGER job_name_first_drop BEFORE DELETE ON thread_sessions BEGIN
        UPDATE job_name_first SET ready=0,restart=1 WHERE best=OLD.rowid AND restart=0;
      END;
CREATE TRIGGER job_name_first_job_drop AFTER DELETE ON session_up_job_rows
      WHEN NOT EXISTS (SELECT 1 FROM session_up_job_rows WHERE session=OLD.session LIMIT 1)
      BEGIN DELETE FROM job_name_first WHERE owner=OLD.session; END;
CREATE TRIGGER card_outcomes_asked AFTER INSERT ON entries
  WHEN NEW.kind = 'message' AND NEW.author_kind = 'agent' AND (NEW.card IS NOT NULL OR NEW.options IS NOT NULL) BEGIN
  INSERT OR REPLACE INTO card_outcomes
    SELECT NEW.thread, NEW.n, NEW.author, (SELECT json_group_array(label) FROM (
  SELECT trim(CASE WHEN o.type = 'object' THEN CASE WHEN json_type(o.value, '$.label') = 'text' THEN json_extract(o.value, '$.label') END END, char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)) AS label
  FROM json_each(o.options) o) WHERE label IS NOT NULL AND label != ''), 0, 0 FROM (SELECT CASE
  WHEN json_valid(NEW.card) THEN CASE WHEN json_extract(NEW.card, '$.type') = 'options' AND json_type(NEW.card, '$.options') = 'array' THEN json_extract(NEW.card, '$.options') END
  WHEN json_valid(NEW.options) AND json_type(NEW.options) = 'array' THEN NEW.options END AS options) o
    WHERE o.options IS NOT NULL;
END;
CREATE TRIGGER card_outcomes_answered AFTER INSERT ON entries WHEN NEW.kind = 'message' AND NEW.author_kind = 'person' BEGIN
  UPDATE card_outcomes SET answered = 1, said = (NEW.text IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(card_outcomes.labels) l WHERE l.value = trim(NEW.text, char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))))
  WHERE thread = NEW.thread AND n < NEW.n AND n > COALESCE((
    SELECT p.n FROM entries p INDEXED BY entries_people_by_n
    WHERE p.thread = NEW.thread AND p.kind = 'message' AND p.author_kind = 'person' AND p.n < NEW.n
    ORDER BY p.n DESC LIMIT 1), -1) AND answered = 0;
END;
CREATE TRIGGER card_outcomes_dropped AFTER DELETE ON entries WHEN OLD.kind = 'message' AND OLD.author_kind = 'agent' BEGIN
  DELETE FROM card_outcomes WHERE thread = OLD.thread AND n = OLD.n;
END;
CREATE TRIGGER usage_chat_scope_add AFTER INSERT ON usage_chat_scopes BEGIN
  INSERT INTO usage_chat_totals SELECT NEW.kind, NEW.ws, s.place, s.live, s.live * s.archived, s.cards, s.picked
    FROM usage_chat_stats s WHERE s.thread = NEW.thread
  ON CONFLICT (kind, ws, place) DO UPDATE SET chats = chats + excluded.chats, archived = archived + excluded.archived,
    cards = cards + excluded.cards, picked = picked + excluded.picked;
END;
CREATE TRIGGER usage_chat_scope_drop AFTER DELETE ON usage_chat_scopes BEGIN
  UPDATE usage_chat_totals SET
    chats = chats - (SELECT live FROM usage_chat_stats WHERE thread = OLD.thread),
    archived = archived - (SELECT live * archived FROM usage_chat_stats WHERE thread = OLD.thread),
    cards = cards - (SELECT cards FROM usage_chat_stats WHERE thread = OLD.thread),
    picked = picked - (SELECT picked FROM usage_chat_stats WHERE thread = OLD.thread)
    WHERE kind = OLD.kind AND ws = OLD.ws AND place = (SELECT place FROM usage_chat_stats WHERE thread = OLD.thread);
  DELETE FROM usage_chat_totals WHERE kind = OLD.kind AND ws = OLD.ws
    AND place = (SELECT place FROM usage_chat_stats WHERE thread = OLD.thread)
    AND chats = 0 AND archived = 0 AND cards = 0 AND picked = 0;
END;
CREATE TRIGGER usage_chat_stats_add AFTER INSERT ON usage_chat_stats BEGIN 
  DELETE FROM usage_chat_scopes WHERE thread = NEW.thread AND (1);
  INSERT OR IGNORE INTO usage_chat_scopes SELECT thread, 0, '' FROM usage_chat_stats WHERE thread = NEW.thread AND (1);
  INSERT OR IGNORE INTO usage_chat_scopes SELECT thread, 1, '' FROM usage_chat_stats s WHERE s.thread = NEW.thread AND s.live = 1 AND (1)
    AND (NOT EXISTS (SELECT 1 FROM usage_chat_members m WHERE m.thread = s.thread)
      OR EXISTS (SELECT 1 FROM usage_chat_members m WHERE m.thread = s.thread AND m.present = 1 AND m.ws IS NULL));
  INSERT OR IGNORE INTO usage_chat_scopes SELECT m.thread, 2, m.ws FROM usage_chat_members m
    WHERE m.thread = NEW.thread AND m.present = 1 AND m.ws IS NOT NULL AND (1)
      AND EXISTS (SELECT 1 FROM usage_chat_stats s WHERE s.thread = m.thread AND s.live = 1) GROUP BY m.thread, m.ws;
  INSERT OR IGNORE INTO usage_chat_scopes SELECT m.thread, 3, m.ws FROM usage_chat_members m
    WHERE m.thread = NEW.thread AND m.present = 1 AND m.ws IS NOT NULL AND (1)
      AND EXISTS (SELECT 1 FROM usage_chat_scopes s WHERE s.thread = m.thread AND s.kind = 1 AND s.ws = '') GROUP BY m.thread, m.ws; END;
CREATE TRIGGER usage_chat_stats_before BEFORE UPDATE ON usage_chat_stats
  WHEN OLD.place IS NOT NEW.place OR OLD.live IS NOT NEW.live OR OLD.archived IS NOT NEW.archived
    OR OLD.cards IS NOT NEW.cards OR OLD.picked IS NOT NEW.picked BEGIN
  UPDATE usage_chat_totals SET chats = chats - OLD.live, archived = archived - OLD.live * OLD.archived,
    cards = cards - OLD.cards, picked = picked - OLD.picked WHERE place = OLD.place AND (kind, ws) IN
      (SELECT kind, ws FROM usage_chat_scopes WHERE thread = OLD.thread);
  DELETE FROM usage_chat_totals WHERE place = OLD.place AND (kind, ws) IN
    (SELECT kind, ws FROM usage_chat_scopes WHERE thread = OLD.thread)
    AND chats = 0 AND archived = 0 AND cards = 0 AND picked = 0;
END;
CREATE TRIGGER usage_chat_stats_after AFTER UPDATE ON usage_chat_stats
  WHEN OLD.place IS NOT NEW.place OR OLD.live IS NOT NEW.live OR OLD.archived IS NOT NEW.archived
    OR OLD.cards IS NOT NEW.cards OR OLD.picked IS NOT NEW.picked BEGIN
  INSERT INTO usage_chat_totals SELECT s.kind, s.ws, NEW.place, NEW.live, NEW.live * NEW.archived, NEW.cards, NEW.picked
    FROM usage_chat_scopes s WHERE s.thread = NEW.thread
  ON CONFLICT (kind, ws, place) DO UPDATE SET chats = chats + excluded.chats, archived = archived + excluded.archived,
    cards = cards + excluded.cards, picked = picked + excluded.picked;
  
  DELETE FROM usage_chat_scopes WHERE thread = NEW.thread AND (OLD.live IS NOT NEW.live);
  INSERT OR IGNORE INTO usage_chat_scopes SELECT thread, 0, '' FROM usage_chat_stats WHERE thread = NEW.thread AND (OLD.live IS NOT NEW.live);
  INSERT OR IGNORE INTO usage_chat_scopes SELECT thread, 1, '' FROM usage_chat_stats s WHERE s.thread = NEW.thread AND s.live = 1 AND (OLD.live IS NOT NEW.live)
    AND (NOT EXISTS (SELECT 1 FROM usage_chat_members m WHERE m.thread = s.thread)
      OR EXISTS (SELECT 1 FROM usage_chat_members m WHERE m.thread = s.thread AND m.present = 1 AND m.ws IS NULL));
  INSERT OR IGNORE INTO usage_chat_scopes SELECT m.thread, 2, m.ws FROM usage_chat_members m
    WHERE m.thread = NEW.thread AND m.present = 1 AND m.ws IS NOT NULL AND (OLD.live IS NOT NEW.live)
      AND EXISTS (SELECT 1 FROM usage_chat_stats s WHERE s.thread = m.thread AND s.live = 1) GROUP BY m.thread, m.ws;
  INSERT OR IGNORE INTO usage_chat_scopes SELECT m.thread, 3, m.ws FROM usage_chat_members m
    WHERE m.thread = NEW.thread AND m.present = 1 AND m.ws IS NOT NULL AND (OLD.live IS NOT NEW.live)
      AND EXISTS (SELECT 1 FROM usage_chat_scopes s WHERE s.thread = m.thread AND s.kind = 1 AND s.ws = '') GROUP BY m.thread, m.ws;
END;
CREATE TRIGGER usage_chat_stats_drop BEFORE DELETE ON usage_chat_stats BEGIN
  DELETE FROM usage_chat_scopes WHERE thread = OLD.thread;
END;
CREATE TRIGGER usage_chat_thread_add AFTER INSERT ON threads BEGIN
  INSERT INTO usage_chat_stats VALUES (NEW.id, CASE WHEN instr(NEW.surface, ':') = 0 THEN NEW.surface
  ELSE substr(NEW.surface, 1, instr(NEW.surface, ':') - 1) END, 1, NEW.hidden_at IS NOT NULL, 0, 0)
  ON CONFLICT (thread) DO UPDATE SET place = excluded.place, live = 1, archived = excluded.archived;
END;
CREATE TRIGGER usage_chat_thread_change AFTER UPDATE OF surface, hidden_at ON threads BEGIN
  INSERT INTO usage_chat_stats VALUES (NEW.id, CASE WHEN instr(NEW.surface, ':') = 0 THEN NEW.surface
  ELSE substr(NEW.surface, 1, instr(NEW.surface, ':') - 1) END, 1, NEW.hidden_at IS NOT NULL, 0, 0)
  ON CONFLICT (thread) DO UPDATE SET place = excluded.place, live = 1, archived = excluded.archived;
END;
CREATE TRIGGER usage_chat_thread_drop AFTER DELETE ON threads BEGIN
  UPDATE usage_chat_stats SET place = '', live = 0, archived = 0 WHERE thread = OLD.id;
  DELETE FROM usage_chat_stats WHERE thread = OLD.id AND cards = 0
    AND NOT EXISTS (SELECT 1 FROM usage_chat_members WHERE thread = OLD.id);
END;
CREATE TRIGGER usage_chat_member_add AFTER INSERT ON usage_chat_members BEGIN
  
  INSERT INTO usage_chat_scopes SELECT s.thread, 2, NEW.ws FROM usage_chat_stats s
    WHERE s.thread = NEW.thread AND s.live = 1 AND NEW.present = 1 AND NEW.ws IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM usage_chat_scopes x WHERE x.thread = s.thread AND x.kind = 2 AND x.ws = NEW.ws);
  INSERT INTO usage_chat_scopes SELECT s.thread, 3, NEW.ws FROM usage_chat_stats s
    WHERE s.thread = NEW.thread AND s.live = 1 AND NEW.present = 1 AND NEW.ws IS NOT NULL
      AND EXISTS (SELECT 1 FROM usage_chat_scopes WHERE thread = NEW.thread AND kind = 1 AND ws = '')
      AND NOT EXISTS (SELECT 1 FROM usage_chat_scopes x WHERE x.thread = s.thread AND x.kind = 3 AND x.ws = NEW.ws);
END;
CREATE TRIGGER usage_chat_member_change AFTER UPDATE ON usage_chat_members
  WHEN OLD.ws IS NOT NEW.ws OR OLD.present IS NOT NEW.present BEGIN
  
  DELETE FROM usage_chat_scopes WHERE thread = OLD.thread AND kind IN (2, 3) AND ws = OLD.ws
    AND OLD.present = 1 AND OLD.ws IS NOT NULL AND NOT EXISTS
      (SELECT 1 FROM usage_chat_members m WHERE m.thread = OLD.thread AND m.present = 1 AND m.ws = OLD.ws);
  
  INSERT INTO usage_chat_scopes SELECT s.thread, 2, NEW.ws FROM usage_chat_stats s
    WHERE s.thread = NEW.thread AND s.live = 1 AND NEW.present = 1 AND NEW.ws IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM usage_chat_scopes x WHERE x.thread = s.thread AND x.kind = 2 AND x.ws = NEW.ws);
  INSERT INTO usage_chat_scopes SELECT s.thread, 3, NEW.ws FROM usage_chat_stats s
    WHERE s.thread = NEW.thread AND s.live = 1 AND NEW.present = 1 AND NEW.ws IS NOT NULL
      AND EXISTS (SELECT 1 FROM usage_chat_scopes WHERE thread = NEW.thread AND kind = 1 AND ws = '')
      AND NOT EXISTS (SELECT 1 FROM usage_chat_scopes x WHERE x.thread = s.thread AND x.kind = 3 AND x.ws = NEW.ws);
END;
CREATE TRIGGER usage_chat_member_drop AFTER DELETE ON usage_chat_members BEGIN
  
  DELETE FROM usage_chat_scopes WHERE thread = OLD.thread AND kind IN (2, 3) AND ws = OLD.ws
    AND OLD.present = 1 AND OLD.ws IS NOT NULL AND NOT EXISTS
      (SELECT 1 FROM usage_chat_members m WHERE m.thread = OLD.thread AND m.present = 1 AND m.ws = OLD.ws);
  DELETE FROM usage_chat_stats WHERE thread = OLD.thread AND live = 0 AND cards = 0
    AND NOT EXISTS (SELECT 1 FROM usage_chat_members WHERE thread = OLD.thread);
END;
CREATE TRIGGER usage_chat_member_home_add AFTER INSERT ON usage_chat_members
  WHEN (EXISTS (SELECT 1 FROM usage_chat_stats s WHERE s.thread = NEW.thread AND s.live = 1)
  AND (NOT EXISTS (SELECT 1 FROM usage_chat_members m WHERE m.thread = NEW.thread) OR EXISTS
    (SELECT 1 FROM usage_chat_members m WHERE m.thread = NEW.thread AND m.present = 1 AND m.ws IS NULL))) != (EXISTS (SELECT 1 FROM usage_chat_scopes WHERE thread = NEW.thread AND kind = 1 AND ws = '')) BEGIN 
  DELETE FROM usage_chat_scopes WHERE thread = NEW.thread AND kind = 3
    AND EXISTS (SELECT 1 FROM usage_chat_scopes WHERE thread = NEW.thread AND kind = 1 AND ws = '') AND NOT (EXISTS (SELECT 1 FROM usage_chat_stats s WHERE s.thread = NEW.thread AND s.live = 1)
  AND (NOT EXISTS (SELECT 1 FROM usage_chat_members m WHERE m.thread = NEW.thread) OR EXISTS
    (SELECT 1 FROM usage_chat_members m WHERE m.thread = NEW.thread AND m.present = 1 AND m.ws IS NULL)));
  DELETE FROM usage_chat_scopes WHERE thread = NEW.thread AND kind = 1 AND ws = '' AND NOT (EXISTS (SELECT 1 FROM usage_chat_stats s WHERE s.thread = NEW.thread AND s.live = 1)
  AND (NOT EXISTS (SELECT 1 FROM usage_chat_members m WHERE m.thread = NEW.thread) OR EXISTS
    (SELECT 1 FROM usage_chat_members m WHERE m.thread = NEW.thread AND m.present = 1 AND m.ws IS NULL)));
  INSERT OR IGNORE INTO usage_chat_scopes SELECT thread, 3, ws FROM usage_chat_scopes
    WHERE thread = NEW.thread AND kind = 2 AND (EXISTS (SELECT 1 FROM usage_chat_stats s WHERE s.thread = NEW.thread AND s.live = 1)
  AND (NOT EXISTS (SELECT 1 FROM usage_chat_members m WHERE m.thread = NEW.thread) OR EXISTS
    (SELECT 1 FROM usage_chat_members m WHERE m.thread = NEW.thread AND m.present = 1 AND m.ws IS NULL))) AND NOT (EXISTS (SELECT 1 FROM usage_chat_scopes WHERE thread = NEW.thread AND kind = 1 AND ws = ''));
  INSERT OR IGNORE INTO usage_chat_scopes SELECT thread, 1, '' FROM usage_chat_stats
    WHERE thread = NEW.thread AND (EXISTS (SELECT 1 FROM usage_chat_stats s WHERE s.thread = NEW.thread AND s.live = 1)
  AND (NOT EXISTS (SELECT 1 FROM usage_chat_members m WHERE m.thread = NEW.thread) OR EXISTS
    (SELECT 1 FROM usage_chat_members m WHERE m.thread = NEW.thread AND m.present = 1 AND m.ws IS NULL))); END;
CREATE TRIGGER usage_chat_member_home_change AFTER UPDATE ON usage_chat_members
  WHEN (OLD.ws IS NOT NEW.ws OR OLD.present IS NOT NEW.present)
    AND (EXISTS (SELECT 1 FROM usage_chat_stats s WHERE s.thread = NEW.thread AND s.live = 1)
  AND (NOT EXISTS (SELECT 1 FROM usage_chat_members m WHERE m.thread = NEW.thread) OR EXISTS
    (SELECT 1 FROM usage_chat_members m WHERE m.thread = NEW.thread AND m.present = 1 AND m.ws IS NULL))) != (EXISTS (SELECT 1 FROM usage_chat_scopes WHERE thread = NEW.thread AND kind = 1 AND ws = '')) BEGIN 
  DELETE FROM usage_chat_scopes WHERE thread = NEW.thread AND kind = 3
    AND EXISTS (SELECT 1 FROM usage_chat_scopes WHERE thread = NEW.thread AND kind = 1 AND ws = '') AND NOT (EXISTS (SELECT 1 FROM usage_chat_stats s WHERE s.thread = NEW.thread AND s.live = 1)
  AND (NOT EXISTS (SELECT 1 FROM usage_chat_members m WHERE m.thread = NEW.thread) OR EXISTS
    (SELECT 1 FROM usage_chat_members m WHERE m.thread = NEW.thread AND m.present = 1 AND m.ws IS NULL)));
  DELETE FROM usage_chat_scopes WHERE thread = NEW.thread AND kind = 1 AND ws = '' AND NOT (EXISTS (SELECT 1 FROM usage_chat_stats s WHERE s.thread = NEW.thread AND s.live = 1)
  AND (NOT EXISTS (SELECT 1 FROM usage_chat_members m WHERE m.thread = NEW.thread) OR EXISTS
    (SELECT 1 FROM usage_chat_members m WHERE m.thread = NEW.thread AND m.present = 1 AND m.ws IS NULL)));
  INSERT OR IGNORE INTO usage_chat_scopes SELECT thread, 3, ws FROM usage_chat_scopes
    WHERE thread = NEW.thread AND kind = 2 AND (EXISTS (SELECT 1 FROM usage_chat_stats s WHERE s.thread = NEW.thread AND s.live = 1)
  AND (NOT EXISTS (SELECT 1 FROM usage_chat_members m WHERE m.thread = NEW.thread) OR EXISTS
    (SELECT 1 FROM usage_chat_members m WHERE m.thread = NEW.thread AND m.present = 1 AND m.ws IS NULL))) AND NOT (EXISTS (SELECT 1 FROM usage_chat_scopes WHERE thread = NEW.thread AND kind = 1 AND ws = ''));
  INSERT OR IGNORE INTO usage_chat_scopes SELECT thread, 1, '' FROM usage_chat_stats
    WHERE thread = NEW.thread AND (EXISTS (SELECT 1 FROM usage_chat_stats s WHERE s.thread = NEW.thread AND s.live = 1)
  AND (NOT EXISTS (SELECT 1 FROM usage_chat_members m WHERE m.thread = NEW.thread) OR EXISTS
    (SELECT 1 FROM usage_chat_members m WHERE m.thread = NEW.thread AND m.present = 1 AND m.ws IS NULL))); END;
CREATE TRIGGER usage_chat_member_home_drop AFTER DELETE ON usage_chat_members
  WHEN (EXISTS (SELECT 1 FROM usage_chat_stats s WHERE s.thread = OLD.thread AND s.live = 1)
  AND (NOT EXISTS (SELECT 1 FROM usage_chat_members m WHERE m.thread = OLD.thread) OR EXISTS
    (SELECT 1 FROM usage_chat_members m WHERE m.thread = OLD.thread AND m.present = 1 AND m.ws IS NULL))) != (EXISTS (SELECT 1 FROM usage_chat_scopes WHERE thread = OLD.thread AND kind = 1 AND ws = '')) BEGIN 
  DELETE FROM usage_chat_scopes WHERE thread = OLD.thread AND kind = 3
    AND EXISTS (SELECT 1 FROM usage_chat_scopes WHERE thread = OLD.thread AND kind = 1 AND ws = '') AND NOT (EXISTS (SELECT 1 FROM usage_chat_stats s WHERE s.thread = OLD.thread AND s.live = 1)
  AND (NOT EXISTS (SELECT 1 FROM usage_chat_members m WHERE m.thread = OLD.thread) OR EXISTS
    (SELECT 1 FROM usage_chat_members m WHERE m.thread = OLD.thread AND m.present = 1 AND m.ws IS NULL)));
  DELETE FROM usage_chat_scopes WHERE thread = OLD.thread AND kind = 1 AND ws = '' AND NOT (EXISTS (SELECT 1 FROM usage_chat_stats s WHERE s.thread = OLD.thread AND s.live = 1)
  AND (NOT EXISTS (SELECT 1 FROM usage_chat_members m WHERE m.thread = OLD.thread) OR EXISTS
    (SELECT 1 FROM usage_chat_members m WHERE m.thread = OLD.thread AND m.present = 1 AND m.ws IS NULL)));
  INSERT OR IGNORE INTO usage_chat_scopes SELECT thread, 3, ws FROM usage_chat_scopes
    WHERE thread = OLD.thread AND kind = 2 AND (EXISTS (SELECT 1 FROM usage_chat_stats s WHERE s.thread = OLD.thread AND s.live = 1)
  AND (NOT EXISTS (SELECT 1 FROM usage_chat_members m WHERE m.thread = OLD.thread) OR EXISTS
    (SELECT 1 FROM usage_chat_members m WHERE m.thread = OLD.thread AND m.present = 1 AND m.ws IS NULL))) AND NOT (EXISTS (SELECT 1 FROM usage_chat_scopes WHERE thread = OLD.thread AND kind = 1 AND ws = ''));
  INSERT OR IGNORE INTO usage_chat_scopes SELECT thread, 1, '' FROM usage_chat_stats
    WHERE thread = OLD.thread AND (EXISTS (SELECT 1 FROM usage_chat_stats s WHERE s.thread = OLD.thread AND s.live = 1)
  AND (NOT EXISTS (SELECT 1 FROM usage_chat_members m WHERE m.thread = OLD.thread) OR EXISTS
    (SELECT 1 FROM usage_chat_members m WHERE m.thread = OLD.thread AND m.present = 1 AND m.ws IS NULL))); END;
CREATE TRIGGER usage_chat_membership_add AFTER INSERT ON thread_sessions BEGIN 
  INSERT INTO usage_chat_stats
  SELECT NEW.thread, CASE WHEN t.id IS NULL THEN '' ELSE CASE WHEN instr(t.surface, ':') = 0 THEN t.surface
  ELSE substr(t.surface, 1, instr(t.surface, ':') - 1) END END, t.id IS NOT NULL,
    t.id IS NOT NULL AND t.hidden_at IS NOT NULL, 0, 0
  FROM (SELECT 1) LEFT JOIN threads t ON t.id = NEW.thread
  WHERE NOT EXISTS (SELECT 1 FROM usage_chat_stats WHERE thread = NEW.thread);
  INSERT INTO usage_chat_members VALUES (NEW.thread, NEW.session,
    (SELECT ws FROM sessions WHERE key = NEW.session), EXISTS (SELECT 1 FROM sessions WHERE key = NEW.session))
  ON CONFLICT (thread, session) DO UPDATE SET ws = excluded.ws, present = excluded.present; END;
CREATE TRIGGER usage_chat_membership_change AFTER UPDATE ON thread_sessions BEGIN
  DELETE FROM usage_chat_members WHERE thread = OLD.thread AND session = OLD.session
    AND (OLD.thread IS NOT NEW.thread OR OLD.session IS NOT NEW.session);
  
  INSERT INTO usage_chat_stats
  SELECT NEW.thread, CASE WHEN t.id IS NULL THEN '' ELSE CASE WHEN instr(t.surface, ':') = 0 THEN t.surface
  ELSE substr(t.surface, 1, instr(t.surface, ':') - 1) END END, t.id IS NOT NULL,
    t.id IS NOT NULL AND t.hidden_at IS NOT NULL, 0, 0
  FROM (SELECT 1) LEFT JOIN threads t ON t.id = NEW.thread
  WHERE NOT EXISTS (SELECT 1 FROM usage_chat_stats WHERE thread = NEW.thread);
  INSERT INTO usage_chat_members VALUES (NEW.thread, NEW.session,
    (SELECT ws FROM sessions WHERE key = NEW.session), EXISTS (SELECT 1 FROM sessions WHERE key = NEW.session))
  ON CONFLICT (thread, session) DO UPDATE SET ws = excluded.ws, present = excluded.present;
END;
CREATE TRIGGER usage_chat_membership_drop AFTER DELETE ON thread_sessions BEGIN
  DELETE FROM usage_chat_members WHERE thread = OLD.thread AND session = OLD.session;
END;
CREATE TRIGGER usage_chat_session_token_add BEFORE INSERT ON sessions
  WHEN EXISTS (SELECT 1 FROM sessions WHERE token = NEW.token AND key <> NEW.key) BEGIN
  
  INSERT INTO usage_chat_dirty SELECT (SELECT key FROM sessions WHERE token = NEW.token), NULL
    WHERE (1) AND EXISTS (SELECT 1 FROM usage_chat_members WHERE session = (SELECT key FROM sessions WHERE token = NEW.token))
  ON CONFLICT (session) DO UPDATE SET thread_after = NULL;
  INSERT OR IGNORE INTO usage_chat_dirty_scope
    SELECT (SELECT key FROM sessions WHERE token = NEW.token), CASE WHEN (SELECT ws FROM sessions WHERE token = NEW.token) IS NULL THEN 1 ELSE 2 END, COALESCE((SELECT ws FROM sessions WHERE token = NEW.token), '')
    WHERE (1) AND EXISTS (SELECT 1 FROM usage_chat_dirty WHERE session = (SELECT key FROM sessions WHERE token = NEW.token));
END;
CREATE TRIGGER usage_chat_session_token_change BEFORE UPDATE OF token ON sessions
  WHEN OLD.token IS NOT NEW.token AND EXISTS (SELECT 1 FROM sessions WHERE token = NEW.token AND key <> NEW.key) BEGIN
  
  INSERT INTO usage_chat_dirty SELECT (SELECT key FROM sessions WHERE token = NEW.token), NULL
    WHERE (1) AND EXISTS (SELECT 1 FROM usage_chat_members WHERE session = (SELECT key FROM sessions WHERE token = NEW.token))
  ON CONFLICT (session) DO UPDATE SET thread_after = NULL;
  INSERT OR IGNORE INTO usage_chat_dirty_scope
    SELECT (SELECT key FROM sessions WHERE token = NEW.token), CASE WHEN (SELECT ws FROM sessions WHERE token = NEW.token) IS NULL THEN 1 ELSE 2 END, COALESCE((SELECT ws FROM sessions WHERE token = NEW.token), '')
    WHERE (1) AND EXISTS (SELECT 1 FROM usage_chat_dirty WHERE session = (SELECT key FROM sessions WHERE token = NEW.token));
END;
CREATE TRIGGER usage_chat_session_add AFTER INSERT ON sessions BEGIN
  INSERT OR IGNORE INTO usage_chat_dirty_scope
  SELECT NEW.key, CASE WHEN ws IS NULL THEN 1 ELSE 2 END, COALESCE(ws, '')
  FROM usage_chat_members INDEXED BY usage_chat_members_session_present
  WHERE session = NEW.key AND present = 1 ORDER BY thread LIMIT 1;
  
  INSERT INTO usage_chat_dirty SELECT NEW.key, NULL
    WHERE (1) AND EXISTS (SELECT 1 FROM usage_chat_members WHERE session = NEW.key)
  ON CONFLICT (session) DO UPDATE SET thread_after = NULL;
  INSERT OR IGNORE INTO usage_chat_dirty_scope
    SELECT NEW.key, CASE WHEN NEW.ws IS NULL THEN 1 ELSE 2 END, COALESCE(NEW.ws, '')
    WHERE (1) AND EXISTS (SELECT 1 FROM usage_chat_dirty WHERE session = NEW.key);
END;
CREATE TRIGGER usage_chat_session_change AFTER UPDATE OF key, ws ON sessions
  WHEN OLD.key IS NOT NEW.key OR OLD.ws IS NOT NEW.ws BEGIN
  
  INSERT INTO usage_chat_dirty SELECT OLD.key, NULL
    WHERE (1) AND EXISTS (SELECT 1 FROM usage_chat_members WHERE session = OLD.key)
  ON CONFLICT (session) DO UPDATE SET thread_after = NULL;
  INSERT OR IGNORE INTO usage_chat_dirty_scope
    SELECT OLD.key, CASE WHEN OLD.ws IS NULL THEN 1 ELSE 2 END, COALESCE(OLD.ws, '')
    WHERE (1) AND EXISTS (SELECT 1 FROM usage_chat_dirty WHERE session = OLD.key);
  
  INSERT INTO usage_chat_dirty SELECT NEW.key, NULL
    WHERE (1) AND EXISTS (SELECT 1 FROM usage_chat_members WHERE session = NEW.key)
  ON CONFLICT (session) DO UPDATE SET thread_after = NULL;
  INSERT OR IGNORE INTO usage_chat_dirty_scope
    SELECT NEW.key, CASE WHEN NEW.ws IS NULL THEN 1 ELSE 2 END, COALESCE(NEW.ws, '')
    WHERE (1) AND EXISTS (SELECT 1 FROM usage_chat_dirty WHERE session = NEW.key);
END;
CREATE TRIGGER usage_chat_session_drop AFTER DELETE ON sessions BEGIN
  
  INSERT INTO usage_chat_dirty SELECT OLD.key, NULL
    WHERE (1) AND EXISTS (SELECT 1 FROM usage_chat_members WHERE session = OLD.key)
  ON CONFLICT (session) DO UPDATE SET thread_after = NULL;
  INSERT OR IGNORE INTO usage_chat_dirty_scope
    SELECT OLD.key, CASE WHEN OLD.ws IS NULL THEN 1 ELSE 2 END, COALESCE(OLD.ws, '')
    WHERE (1) AND EXISTS (SELECT 1 FROM usage_chat_dirty WHERE session = OLD.key);
END;
CREATE TRIGGER usage_chat_card_add AFTER INSERT ON usage_chat_cards BEGIN
  UPDATE usage_chat_stats SET cards = cards + 1, picked = picked + NEW.picked WHERE thread = NEW.thread;
END;
CREATE TRIGGER usage_chat_card_change AFTER UPDATE OF picked ON usage_chat_cards WHEN OLD.picked IS NOT NEW.picked BEGIN
  UPDATE usage_chat_stats SET picked = picked + NEW.picked - OLD.picked WHERE thread = NEW.thread;
END;
CREATE TRIGGER usage_chat_card_drop AFTER DELETE ON usage_chat_cards BEGIN
  UPDATE usage_chat_stats SET cards = cards - 1, picked = picked - OLD.picked WHERE thread = OLD.thread;
  DELETE FROM usage_chat_stats WHERE thread = OLD.thread AND live = 0 AND cards = 0
    AND NOT EXISTS (SELECT 1 FROM usage_chat_members WHERE thread = OLD.thread);
END;
CREATE TRIGGER usage_chat_outcome_add AFTER INSERT ON card_outcomes BEGIN 
  INSERT INTO usage_chat_stats
  SELECT NEW.thread, CASE WHEN t.id IS NULL THEN '' ELSE CASE WHEN instr(t.surface, ':') = 0 THEN t.surface
  ELSE substr(t.surface, 1, instr(t.surface, ':') - 1) END END, t.id IS NOT NULL,
    t.id IS NOT NULL AND t.hidden_at IS NOT NULL, 0, 0
  FROM (SELECT 1) LEFT JOIN threads t ON t.id = NEW.thread
  WHERE NOT EXISTS (SELECT 1 FROM usage_chat_stats WHERE thread = NEW.thread);
  INSERT INTO usage_chat_cards VALUES (NEW.thread, NEW.n, (NEW.said != 0 OR EXISTS (SELECT 1 FROM closed_cards x
  WHERE x.thread = NEW.thread AND x.n = NEW.n AND x.viewer != NEW.author)))
  ON CONFLICT (thread, n) DO UPDATE SET picked = excluded.picked; END;
CREATE TRIGGER usage_chat_outcome_change AFTER UPDATE ON card_outcomes BEGIN
  DELETE FROM usage_chat_cards WHERE thread = OLD.thread AND n = OLD.n AND (OLD.thread IS NOT NEW.thread OR OLD.n IS NOT NEW.n);
  
  INSERT INTO usage_chat_stats
  SELECT NEW.thread, CASE WHEN t.id IS NULL THEN '' ELSE CASE WHEN instr(t.surface, ':') = 0 THEN t.surface
  ELSE substr(t.surface, 1, instr(t.surface, ':') - 1) END END, t.id IS NOT NULL,
    t.id IS NOT NULL AND t.hidden_at IS NOT NULL, 0, 0
  FROM (SELECT 1) LEFT JOIN threads t ON t.id = NEW.thread
  WHERE NOT EXISTS (SELECT 1 FROM usage_chat_stats WHERE thread = NEW.thread);
  INSERT INTO usage_chat_cards VALUES (NEW.thread, NEW.n, (NEW.said != 0 OR EXISTS (SELECT 1 FROM closed_cards x
  WHERE x.thread = NEW.thread AND x.n = NEW.n AND x.viewer != NEW.author)))
  ON CONFLICT (thread, n) DO UPDATE SET picked = excluded.picked;
END;
CREATE TRIGGER usage_chat_outcome_drop AFTER DELETE ON card_outcomes BEGIN
  DELETE FROM usage_chat_cards WHERE thread = OLD.thread AND n = OLD.n;
END;
CREATE TRIGGER usage_chat_closed_add AFTER INSERT ON closed_cards BEGIN UPDATE usage_chat_cards SET picked = COALESCE((
  SELECT (c.said != 0 OR EXISTS (SELECT 1 FROM closed_cards x
  WHERE x.thread = c.thread AND x.n = c.n AND x.viewer != c.author)) FROM card_outcomes c WHERE c.thread = NEW.thread AND c.n = NEW.n), 0)
  WHERE thread = NEW.thread AND n = NEW.n; END;
CREATE TRIGGER usage_chat_closed_change AFTER UPDATE ON closed_cards BEGIN UPDATE usage_chat_cards SET picked = COALESCE((
  SELECT (c.said != 0 OR EXISTS (SELECT 1 FROM closed_cards x
  WHERE x.thread = c.thread AND x.n = c.n AND x.viewer != c.author)) FROM card_outcomes c WHERE c.thread = OLD.thread AND c.n = OLD.n), 0)
  WHERE thread = OLD.thread AND n = OLD.n; UPDATE usage_chat_cards SET picked = COALESCE((
  SELECT (c.said != 0 OR EXISTS (SELECT 1 FROM closed_cards x
  WHERE x.thread = c.thread AND x.n = c.n AND x.viewer != c.author)) FROM card_outcomes c WHERE c.thread = NEW.thread AND c.n = NEW.n), 0)
  WHERE thread = NEW.thread AND n = NEW.n; END;
CREATE TRIGGER usage_chat_closed_drop AFTER DELETE ON closed_cards BEGIN UPDATE usage_chat_cards SET picked = COALESCE((
  SELECT (c.said != 0 OR EXISTS (SELECT 1 FROM closed_cards x
  WHERE x.thread = c.thread AND x.n = c.n AND x.viewer != c.author)) FROM card_outcomes c WHERE c.thread = OLD.thread AND c.n = OLD.n), 0)
  WHERE thread = OLD.thread AND n = OLD.n; END;
CREATE TRIGGER session_turns_before_insert BEFORE INSERT ON turns BEGIN
  DELETE FROM session_turns_guard WHERE session IN (SELECT session_key FROM turns WHERE id = NEW.id);
  -- A replacement may delete its old row without firing DELETE triggers. Even an ignored conflict may safely leave
  -- that session unknown; a later read will count it, rather than accepting a stale summary.
  DELETE FROM session_turns WHERE session IN (SELECT session_key FROM turns WHERE id = NEW.id);
END;
CREATE TRIGGER session_turns_add AFTER INSERT ON turns BEGIN
  -- Appends after a scan's current end are read later; they need not write the guard or restart the old scan.
  DELETE FROM session_turns_guard WHERE session = NEW.session_key
    AND (NEW.started_at, NEW.rowid) <= (boundary_at, boundary_rowid);
  UPDATE session_turns SET n = n + 1 WHERE session = NEW.session_key;
  INSERT INTO session_turns (session, n) SELECT NEW.session_key, 1
    WHERE NOT EXISTS (SELECT 1 FROM session_turns WHERE session = NEW.session_key)
      AND NOT EXISTS (SELECT 1 FROM turns INDEXED BY turns_by_session
        WHERE session_key = NEW.session_key AND rowid != NEW.rowid LIMIT 1);
END;
CREATE TRIGGER session_turns_drop AFTER DELETE ON turns BEGIN
  DELETE FROM session_turns_guard WHERE session = OLD.session_key;
  UPDATE session_turns SET n = n - 1 WHERE session = OLD.session_key;
  DELETE FROM session_turns WHERE session = OLD.session_key AND n <= 0;
END;
CREATE TRIGGER session_turns_move BEFORE UPDATE OF session_key, started_at, id ON turns
  WHEN OLD.session_key IS NOT NEW.session_key OR OLD.started_at IS NOT NEW.started_at OR OLD.id IS NOT NEW.id BEGIN
  DELETE FROM session_turns_guard WHERE session IN (OLD.session_key, NEW.session_key)
    OR session IN (SELECT session_key FROM turns WHERE id = NEW.id AND rowid != OLD.rowid);
  DELETE FROM session_turns WHERE session IN (OLD.session_key, NEW.session_key) AND OLD.session_key IS NOT NEW.session_key;
  DELETE FROM session_turns WHERE session IN (SELECT session_key FROM turns WHERE id = NEW.id AND rowid != OLD.rowid);
END;
CREATE TRIGGER session_work_add AFTER INSERT ON turns WHEN NEW.ended_at > NEW.started_at BEGIN
  INSERT INTO session_work VALUES (NEW.session_key, NEW.ended_at - NEW.started_at) ON CONFLICT (session) DO UPDATE SET ms = ms + excluded.ms;
END;
CREATE TRIGGER session_work_end AFTER UPDATE OF started_at, ended_at ON turns
WHEN NEW.ended_at IS NOT OLD.ended_at OR NEW.started_at IS NOT OLD.started_at BEGIN
  INSERT INTO session_work VALUES (NEW.session_key,
      (CASE WHEN NEW.ended_at > NEW.started_at THEN NEW.ended_at - NEW.started_at ELSE 0 END)
      - (CASE WHEN OLD.ended_at > OLD.started_at THEN OLD.ended_at - OLD.started_at ELSE 0 END))
    ON CONFLICT (session) DO UPDATE SET ms = ms + excluded.ms;
END;
CREATE TRIGGER session_work_drop AFTER DELETE ON turns WHEN OLD.ended_at > OLD.started_at BEGIN
  UPDATE session_work SET ms = ms - (OLD.ended_at - OLD.started_at) WHERE session = OLD.session_key;
  DELETE FROM session_work WHERE session = OLD.session_key AND ms <= 0;
END;
CREATE TRIGGER pending_cards_closed AFTER INSERT ON closed_cards BEGIN
  DELETE FROM pending_cards WHERE thread = NEW.thread AND n = NEW.n;
END;
CREATE TRIGGER pending_cards_gone AFTER DELETE ON threads BEGIN
  DELETE FROM pending_cards WHERE thread = OLD.id;
END;
CREATE TRIGGER pending_system_cards_post AFTER INSERT ON entries
WHEN NEW.kind = 'message' AND (CASE WHEN NEW.card IS NULL OR NOT json_valid(NEW.card) THEN 0 ELSE COALESCE(json_extract(NEW.card, '$.type') = 'login' OR json_type(NEW.card, '$.vault') = 'object' OR json_type(NEW.card, '$.adb') = 'object' OR json_type(NEW.card, '$.rig') = 'object' OR json_type(NEW.card, '$.signin') = 'object' OR json_type(NEW.card, '$.password') = 'object' OR json_type(NEW.card, '$.plugin') = 'object' OR json_type(NEW.card, '$.enroll') = 'object' OR json_type(NEW.card, '$.folderOrganize') = 'object', 0) END) BEGIN
  INSERT OR IGNORE INTO pending_system_cards VALUES (NEW.thread, NEW.n);
END;
CREATE TRIGGER pending_cards_post AFTER INSERT ON entries
WHEN NEW.kind = 'message' AND (NEW.card IS NOT NULL OR NEW.options IS NOT NULL) AND NOT (CASE WHEN NEW.card IS NULL OR NOT json_valid(NEW.card) THEN 0 ELSE COALESCE(json_extract(NEW.card, '$.type') = 'login' OR json_type(NEW.card, '$.vault') = 'object' OR json_type(NEW.card, '$.adb') = 'object' OR json_type(NEW.card, '$.rig') = 'object' OR json_type(NEW.card, '$.signin') = 'object' OR json_type(NEW.card, '$.password') = 'object' OR json_type(NEW.card, '$.plugin') = 'object' OR json_type(NEW.card, '$.enroll') = 'object' OR json_type(NEW.card, '$.folderOrganize') = 'object', 0) END) BEGIN
  INSERT INTO pending_cards VALUES (NEW.thread, NEW.n) ON CONFLICT (thread) DO UPDATE SET n = excluded.n WHERE excluded.n > pending_cards.n;
END;
CREATE TRIGGER pending_system_cards_closed AFTER INSERT ON closed_cards BEGIN
  DELETE FROM pending_system_cards WHERE thread = NEW.thread AND n = NEW.n;
END;
CREATE TRIGGER pending_system_cards_gone AFTER DELETE ON threads BEGIN
  DELETE FROM pending_system_cards WHERE thread = OLD.id;
END;
CREATE TRIGGER pending_cards_answered AFTER INSERT ON entries
WHEN NEW.kind = 'message' AND NEW.author_kind = 'person' AND (SELECT surface FROM threads WHERE id = NEW.thread) = 'chat' BEGIN
  DELETE FROM pending_cards WHERE thread = NEW.thread AND n < NEW.n;
END;
CREATE TRIGGER pending_cards_delivered AFTER INSERT ON deliveries
WHEN EXISTS (SELECT 1 FROM entries e WHERE e.thread = NEW.thread AND e.n = NEW.n AND e.kind = 'message' AND e.author_kind = 'person') BEGIN
  DELETE FROM pending_cards WHERE thread = NEW.thread AND n < NEW.n;
END;
CREATE TRIGGER thread_state_add AFTER INSERT ON entries BEGIN
  -- said_after_insert_v2
  INSERT INTO thread_state (thread, last_n, said_n, person_n, letters, said_other_known)
    VALUES (NEW.thread, NEW.n,
      CASE WHEN NEW.kind = 'message' AND NEW.letter IS NULL THEN NEW.n END,
      CASE WHEN NEW.kind = 'message' AND NEW.author_kind = 'person' THEN NEW.n END,
      CASE WHEN NEW.kind = 'message' AND NEW.letter IS NOT NULL THEN 1 ELSE 0 END,
      CASE WHEN NEW.kind = 'message' AND NEW.letter IS NULL AND NOT EXISTS (SELECT 1 FROM entries INDEXED BY entries_said WHERE thread = NEW.thread AND kind = 'message' AND letter IS NULL AND n != NEW.n LIMIT 1) THEN 1 ELSE 0 END)
  ON CONFLICT (thread) DO UPDATE SET
    last_n = MAX(last_n, excluded.last_n),
    said_n = CASE WHEN excluded.said_n IS NULL THEN said_n WHEN said_n IS NULL THEN excluded.said_n ELSE MAX(said_n, excluded.said_n) END,
    person_n = CASE WHEN excluded.person_n IS NULL THEN person_n WHEN person_n IS NULL THEN excluded.person_n ELSE MIN(person_n, excluded.person_n) END,
    letters = letters + excluded.letters,
    (said_other_known,said_other_n) = (
    WITH previous AS MATERIALIZED (SELECT
    (SELECT n FROM entries INDEXED BY entries_said WHERE thread=NEW.thread AND n != NEW.n
      AND kind='message' AND letter IS NULL ORDER BY n DESC LIMIT 1) AS n,1 AS known),
    previous_context AS MATERIALIZED (
      SELECT previous.n,previous.known,
        EXISTS (SELECT 1 FROM entries p WHERE p.thread=NEW.thread AND p.n=previous.n
          AND p.author_kind='person' AND p.author=NEW.author) AS same
      FROM previous
    )
    SELECT said_other_known,said_other_n WHERE NOT (NEW.kind = 'message' AND NEW.letter IS NULL)
    UNION ALL
    SELECT CASE
      WHEN p.known=0 THEN 0
      WHEN p.n IS NOT NULL AND NEW.n <= p.n THEN 0
      WHEN NEW.author_kind != 'person' OR p.n IS NULL OR NOT p.same THEN 1
      WHEN said_n = p.n THEN said_other_known ELSE 0 END,
    CASE
      WHEN p.known=0 THEN said_other_n
      WHEN p.n IS NOT NULL AND NEW.n <= p.n THEN said_other_n
      WHEN NEW.author_kind != 'person' OR p.n IS NULL THEN NULL
      WHEN NOT p.same THEN p.n
      WHEN said_n = p.n THEN said_other_n ELSE NULL END
    FROM previous_context p WHERE NEW.kind = 'message' AND NEW.letter IS NULL
  );
  INSERT INTO thread_people SELECT NEW.thread, NEW.author, NEW.n WHERE NEW.kind = 'message' AND NEW.author_kind = 'person'
  ON CONFLICT (thread, author) DO UPDATE SET first_n = MIN(first_n, excluded.first_n);
END;
CREATE TRIGGER said_state_before_insert BEFORE INSERT ON entries
  WHEN NEW.kind = 'message' AND NEW.letter IS NULL OR (EXISTS (SELECT 1 FROM entries e WHERE e.thread = NEW.thread AND e.n = NEW.n)
  OR (NEW.ts IS NOT NULL AND EXISTS (SELECT 1 FROM entries e WHERE e.thread = NEW.thread AND e.ts = NEW.ts))) OR EXISTS (SELECT thread FROM entries WHERE rowid=NEW.rowid AND kind='message' AND letter IS NULL) BEGIN
  -- said_after_insert_v2
  -- A replacement can remove an entry without firing DELETE triggers. An old-history scan stays valid across an
  -- append by the same person, but any other eligible insertion can change the boundary it is looking for.
  DELETE FROM said_state_guard WHERE thread = NEW.thread
    AND ((EXISTS (SELECT 1 FROM entries e WHERE e.thread = NEW.thread AND e.n = NEW.n)
  OR (NEW.ts IS NOT NULL AND EXISTS (SELECT 1 FROM entries e WHERE e.thread = NEW.thread AND e.ts = NEW.ts))) OR (NEW.kind = 'message' AND NEW.letter IS NULL AND NOT COALESCE((NEW.kind = 'message' AND NEW.letter IS NULL AND NEW.author_kind = 'person' AND NEW.n > (SELECT n FROM entries INDEXED BY entries_said WHERE thread = NEW.thread AND kind = 'message' AND letter IS NULL ORDER BY n DESC LIMIT 1) AND EXISTS (SELECT 1 FROM entries p WHERE p.thread = NEW.thread AND p.n = (SELECT n FROM entries INDEXED BY entries_said WHERE thread = NEW.thread AND kind = 'message' AND letter IS NULL ORDER BY n DESC LIMIT 1)
    AND p.author_kind = 'person' AND p.author = NEW.author)), 0)));
  UPDATE thread_state SET said_other_known=0 WHERE thread=NEW.thread AND (EXISTS (SELECT 1 FROM entries e WHERE e.thread = NEW.thread AND e.n = NEW.n)
  OR (NEW.ts IS NOT NULL AND EXISTS (SELECT 1 FROM entries e WHERE e.thread = NEW.thread AND e.ts = NEW.ts)));
  DELETE FROM said_state_guard WHERE thread = (SELECT thread FROM entries WHERE rowid=NEW.rowid AND kind='message' AND letter IS NULL);
  UPDATE thread_state SET said_other_known=0 WHERE thread = (SELECT thread FROM entries WHERE rowid=NEW.rowid AND kind='message' AND letter IS NULL);
END;
CREATE TRIGGER said_state_before_delete BEFORE DELETE ON entries BEGIN
  DELETE FROM said_state_guard WHERE thread = OLD.thread;
  UPDATE thread_state SET said_other_known = 0 WHERE thread = OLD.thread;
END;
CREATE TRIGGER said_state_before_update BEFORE UPDATE OF thread,n,rowid,_rowid_,oid,kind,author_kind,author,letter,ts ON entries
  WHEN OLD.thread IS NOT NEW.thread OR OLD.n IS NOT NEW.n OR OLD.rowid IS NOT NEW.rowid OR OLD.kind IS NOT NEW.kind OR OLD.author_kind IS NOT NEW.author_kind OR OLD.author IS NOT NEW.author OR OLD.letter IS NOT NEW.letter OR OLD.ts IS NOT NEW.ts BEGIN
  -- said_rowid_v2
  DELETE FROM said_state_guard WHERE thread IN (OLD.thread, NEW.thread);
  UPDATE thread_state SET said_other_known = 0 WHERE thread IN (OLD.thread, NEW.thread);
  DELETE FROM said_state_guard WHERE thread = (SELECT thread FROM entries WHERE rowid=NEW.rowid AND kind='message' AND letter IS NULL AND OLD.rowid IS NOT NEW.rowid);
  UPDATE thread_state SET said_other_known=0 WHERE thread = (SELECT thread FROM entries WHERE rowid=NEW.rowid AND kind='message' AND letter IS NULL AND OLD.rowid IS NOT NEW.rowid);
END;
CREATE TRIGGER sidebar_said_insert BEFORE INSERT ON entries BEGIN
  DELETE FROM sidebar_said WHERE thread = NEW.thread AND (
    EXISTS (SELECT 1 FROM entries e WHERE e.thread=NEW.thread AND e.n=NEW.n)
    OR (NEW.ts IS NOT NULL AND EXISTS (SELECT 1 FROM entries e WHERE e.thread=NEW.thread AND e.ts=NEW.ts)));
  DELETE FROM sidebar_said WHERE thread=(SELECT thread FROM entries WHERE rowid=NEW.rowid);
END;
CREATE TRIGGER sidebar_said_append AFTER INSERT ON entries WHEN NEW.kind='message' AND NEW.letter IS NULL BEGIN
  DELETE FROM sidebar_said WHERE thread=NEW.thread AND (head_n>=NEW.n OR token IS NOT NULL);
  UPDATE sidebar_said SET head_n=NEW.n, (n,other_n)=(
    SELECT CASE WHEN routine THEN sidebar_said.n ELSE NEW.n END,
      CASE WHEN routine THEN sidebar_said.other_n
        WHEN NEW.author_kind!='person' THEN NEW.n
        WHEN EXISTS (SELECT 1 FROM entries p WHERE p.thread=NEW.thread AND p.n=sidebar_said.n
          AND p.author_kind='person' AND p.author=NEW.author) THEN sidebar_said.other_n
        ELSE sidebar_said.n END
    FROM (SELECT CASE WHEN author_kind IN ('station','ember','stillfail') AND COALESCE(text, '') NOT LIKE '⚠️%' THEN (notice IS NULL AND change IS NOT NULL) OR CASE WHEN json_valid(notice) THEN COALESCE(json_extract(notice, '$.failed'), 0) = 0 AND COALESCE(json_extract(notice, '$.key') IN ('station.notice.runAccountChanged', 'station.notice.runChanged', 'station.notice.compacted', 'station.notice.cleared', 'station.notice.afresh', 'station.notice.afreshCold', 'station.notice.afreshCompactions', 'station.notice.afreshContinuing', 'station.notice.afreshRefused', 'station.notice.afreshWaiting', 'station.notice.codexUpdating', 'station.notice.overageBudget', 'station.notice.overageCredits', 'station.notice.overageCreditsUnlimited', 'station.notice.vaultReused', 'station.notice.stopped', 'station.notice.retryCanceled', 'station.session.imported', 'station.session.continued', 'station.session.opened', 'station.session.openedForPerson', 'station.session.adoptedByAgent'), 0) ELSE 0 END ELSE 0 END AS routine FROM entries WHERE thread=NEW.thread AND n=NEW.n)
  ) WHERE thread=NEW.thread;
END;
CREATE TRIGGER sidebar_said_delete BEFORE DELETE ON entries BEGIN
  DELETE FROM sidebar_said WHERE thread=OLD.thread;
END;
CREATE TRIGGER sidebar_said_update BEFORE UPDATE OF thread,n,rowid,_rowid_,oid,kind,author_kind,author,letter,ts,text,change,notice ON entries
  WHEN OLD.thread IS NOT NEW.thread OR OLD.n IS NOT NEW.n OR OLD.rowid IS NOT NEW.rowid OR OLD.kind IS NOT NEW.kind
    OR OLD.author_kind IS NOT NEW.author_kind OR OLD.author IS NOT NEW.author OR OLD.letter IS NOT NEW.letter OR OLD.ts IS NOT NEW.ts
    OR (OLD.author_kind IN ('station','ember','stillfail') AND
      (OLD.text IS NOT NEW.text OR OLD.change IS NOT NEW.change OR OLD.notice IS NOT NEW.notice)) BEGIN
  DELETE FROM sidebar_said WHERE thread IN (OLD.thread,NEW.thread);
  DELETE FROM sidebar_said WHERE thread=(SELECT thread FROM entries WHERE rowid=NEW.rowid AND OLD.rowid IS NOT NEW.rowid);
END;
CREATE TRIGGER archive_last_insert BEFORE INSERT ON entries
  WHEN EXISTS (SELECT 1 FROM archive_last_guard LIMIT 1) BEGIN
  -- archive_last_v1
  DELETE FROM archive_last_guard WHERE thread=NEW.thread AND (NEW.kind='message' OR (EXISTS (SELECT 1 FROM entries e WHERE e.thread=NEW.thread AND e.n=NEW.n AND e.kind='message')
  OR (NEW.ts IS NOT NULL AND EXISTS (SELECT 1 FROM entries e
    WHERE e.thread=NEW.thread AND e.ts=NEW.ts AND e.kind='message'))));
  DELETE FROM archive_last_guard WHERE thread=(SELECT e.thread FROM entries e WHERE e.rowid=NEW.rowid AND e.kind='message');
END;
CREATE TRIGGER archive_last_update BEFORE UPDATE OF thread,n,rowid,_rowid_,oid,kind,at,ts ON entries
  WHEN EXISTS (SELECT 1 FROM archive_last_guard LIMIT 1) AND
    (OLD.thread IS NOT NEW.thread OR OLD.n IS NOT NEW.n OR OLD.rowid IS NOT NEW.rowid OR OLD.kind IS NOT NEW.kind
      OR OLD.at IS NOT NEW.at OR OLD.ts IS NOT NEW.ts) BEGIN
  -- archive_last_v1
  DELETE FROM archive_last_guard WHERE thread=OLD.thread AND OLD.kind='message';
  DELETE FROM archive_last_guard WHERE thread=NEW.thread AND (NEW.kind='message' OR (EXISTS (SELECT 1 FROM entries e WHERE e.thread=NEW.thread AND e.n=NEW.n AND e.kind='message')
  OR (NEW.ts IS NOT NULL AND EXISTS (SELECT 1 FROM entries e
    WHERE e.thread=NEW.thread AND e.ts=NEW.ts AND e.kind='message'))));
  DELETE FROM archive_last_guard WHERE thread=(SELECT e.thread FROM entries e WHERE e.rowid=NEW.rowid AND e.kind='message' AND OLD.rowid IS NOT NEW.rowid);
END;
CREATE TRIGGER archive_last_delete BEFORE DELETE ON entries
  WHEN OLD.kind='message' BEGIN
  -- archive_last_v1
  DELETE FROM archive_last_guard WHERE thread=OLD.thread;
END;
CREATE TRIGGER archive_last_thread_delete AFTER DELETE ON threads BEGIN
  -- archive_last_v1
  DELETE FROM archive_last_guard WHERE thread=OLD.id;
END;
CREATE TRIGGER widget_source_before_add BEFORE INSERT ON entries
  WHEN EXISTS (SELECT 1 FROM widget_source_scopes s WHERE s.thread=NEW.thread)
  OR EXISTS (SELECT 1 FROM entries e JOIN widget_source_scopes s ON s.thread=e.thread WHERE e.rowid=NEW.rowid)
  OR EXISTS (SELECT 1 FROM widget_source_changed) BEGIN DELETE FROM widget_source_changed WHERE thread IS NOT NULL;
  INSERT INTO widget_source_changed (thread, n, existed, attachments, at, dirty)
    SELECT k.thread, k.n, m.n IS NOT NULL, m.attachments, m.created_at, 0
    FROM (SELECT NEW.thread AS thread, NEW.n AS n WHERE NEW.kind = 'message'
  UNION SELECT NEW.thread, NEW.target WHERE NEW.target IS NOT NULL UNION SELECT e.thread, e.n FROM entries e WHERE e.thread = NEW.thread AND e.n = NEW.n AND e.kind = 'message'
  UNION SELECT e.thread, e.target FROM entries e WHERE e.thread = NEW.thread AND e.n = NEW.n AND e.target IS NOT NULL
  UNION SELECT e.thread, e.n FROM entries e WHERE NEW.ts IS NOT NULL AND e.thread = NEW.thread AND e.ts = NEW.ts AND e.kind = 'message'
  UNION SELECT e.thread, e.target FROM entries e WHERE NEW.ts IS NOT NULL AND e.thread = NEW.thread AND e.ts = NEW.ts AND e.target IS NOT NULL
  UNION SELECT e.thread, e.n FROM entries e WHERE e.rowid = NEW.rowid AND e.kind = 'message'
  UNION SELECT e.thread, e.target FROM entries e WHERE e.rowid = NEW.rowid AND e.target IS NOT NULL) k
    LEFT JOIN merged m ON m.thread = k.thread AND m.n = k.n
    WHERE EXISTS (SELECT 1 FROM widget_source_scopes s WHERE s.thread=k.thread) AND ((NEW.kind = 'message' AND NEW.target IS NOT NULL)
  OR (NEW.target IS NOT NULL AND EXISTS (SELECT 1 FROM merged m
    WHERE m.thread=NEW.thread AND m.n=NEW.target AND m.attachments IS NOT NEW.attachments
      AND NOT EXISTS (SELECT 1 FROM entries x WHERE x.thread=NEW.thread AND x.target=NEW.target AND x.n>NEW.n)))
  OR EXISTS (SELECT 1 FROM entries e WHERE e.thread=NEW.thread AND e.n=NEW.n)
  OR (NEW.ts IS NOT NULL AND EXISTS (SELECT 1 FROM entries e WHERE e.thread=NEW.thread AND e.ts=NEW.ts))
  OR EXISTS (SELECT 1 FROM entries e WHERE e.rowid=NEW.rowid)); END;
CREATE TRIGGER widget_source_add AFTER INSERT ON entries WHEN EXISTS (SELECT 1 FROM widget_source_changed) BEGIN UPDATE widget_source_changed SET dirty=1 WHERE (thread,n) IN (SELECT c.thread, c.n FROM widget_source_changed c
  LEFT JOIN merged m ON m.thread = c.thread AND m.n = c.n WHERE (c.dirty = 1 OR c.existed IS NOT (m.n IS NOT NULL)
  OR c.attachments IS NOT m.attachments OR c.at IS NOT m.created_at));
  DELETE FROM widget_source_rows WHERE (thread,n) IN (SELECT thread,n FROM widget_source_changed WHERE dirty=1);
  DELETE FROM widget_source_invalid WHERE (thread,n) IN (SELECT thread,n FROM widget_source_changed WHERE dirty=1);
  INSERT INTO widget_source_rows (thread,n,slot,path,at,name)
  SELECT m.thread, m.n, a.id, CASE WHEN json_valid(a.value) THEN json_extract(a.value, '$.path') END, m.created_at, CASE WHEN json_valid(a.value) THEN json_extract(a.value, '$.name') END
  FROM (SELECT thread,n FROM widget_source_changed WHERE dirty=1) k CROSS JOIN merged m ON m.thread = k.thread AND m.n = k.n
  CROSS JOIN json_each(CASE WHEN json_valid(m.attachments) THEN m.attachments ELSE '[]' END) a
  WHERE typeof(CASE WHEN json_valid(a.value) THEN json_extract(a.value, '$.path') END) = 'text' AND NOT EXISTS (SELECT 1 FROM widget_source_rows i
    WHERE i.thread = m.thread AND i.n = m.n AND i.slot = a.id); INSERT INTO widget_source_invalid (thread,n)
  SELECT m.thread, m.n FROM (SELECT thread,n FROM widget_source_changed WHERE dirty=1) k CROSS JOIN merged m ON m.thread = k.thread AND m.n = k.n
  WHERE (m.attachments IS NOT NULL AND (NOT json_valid(m.attachments) OR EXISTS
  (SELECT 1 FROM json_each(CASE WHEN json_valid(m.attachments) THEN m.attachments ELSE '[]' END) a WHERE a.value IS NOT NULL AND NOT json_valid(a.value)))) AND NOT EXISTS (SELECT 1 FROM widget_source_invalid i WHERE i.thread = m.thread AND i.n = m.n); DELETE FROM widget_source_changed WHERE thread IS NOT NULL; END;
CREATE TRIGGER widget_source_fast_add AFTER INSERT ON entries WHEN NEW.kind='message' AND NEW.target IS NULL
        AND EXISTS (SELECT 1 FROM widget_source_scopes WHERE thread=NEW.thread)
        AND NOT EXISTS (SELECT 1 FROM widget_source_changed)
        AND ((NEW.attachments IS NOT NULL AND NEW.attachments <> '[]')
          OR EXISTS (SELECT 1 FROM entries e WHERE e.thread=NEW.thread AND e.target=NEW.n))
        BEGIN INSERT INTO widget_source_rows (thread,n,slot,path,at,name)
  SELECT m.thread, m.n, a.id, CASE WHEN json_valid(a.value) THEN json_extract(a.value, '$.path') END, m.created_at, CASE WHEN json_valid(a.value) THEN json_extract(a.value, '$.name') END
  FROM (SELECT NEW.thread AS thread, NEW.n AS n) k CROSS JOIN merged m ON m.thread = k.thread AND m.n = k.n
  CROSS JOIN json_each(CASE WHEN json_valid(m.attachments) THEN m.attachments ELSE '[]' END) a
  WHERE typeof(CASE WHEN json_valid(a.value) THEN json_extract(a.value, '$.path') END) = 'text' AND NOT EXISTS (SELECT 1 FROM widget_source_rows i
    WHERE i.thread = m.thread AND i.n = m.n AND i.slot = a.id); INSERT INTO widget_source_invalid (thread,n)
  SELECT m.thread, m.n FROM (SELECT NEW.thread AS thread, NEW.n AS n) k CROSS JOIN merged m ON m.thread = k.thread AND m.n = k.n
  WHERE (m.attachments IS NOT NULL AND (NOT json_valid(m.attachments) OR EXISTS
  (SELECT 1 FROM json_each(CASE WHEN json_valid(m.attachments) THEN m.attachments ELSE '[]' END) a WHERE a.value IS NOT NULL AND NOT json_valid(a.value)))) AND NOT EXISTS (SELECT 1 FROM widget_source_invalid i WHERE i.thread = m.thread AND i.n = m.n); END;
CREATE TRIGGER widget_source_before_change BEFORE UPDATE OF rowid,_rowid_,oid,thread,n,kind,target,ts,attachments,at ON entries
        WHEN (OLD.rowid IS NOT NEW.rowid OR OLD.thread IS NOT NEW.thread OR OLD.n IS NOT NEW.n OR OLD.kind IS NOT NEW.kind
  OR OLD.target IS NOT NEW.target OR OLD.ts IS NOT NEW.ts OR OLD.attachments IS NOT NEW.attachments OR OLD.at IS NOT NEW.at) AND ((EXISTS (SELECT 1 FROM widget_source_scopes s WHERE s.thread=NEW.thread)
  OR EXISTS (SELECT 1 FROM entries e JOIN widget_source_scopes s ON s.thread=e.thread WHERE e.rowid=NEW.rowid)
  OR EXISTS (SELECT 1 FROM widget_source_changed)) OR EXISTS (SELECT 1 FROM widget_source_scopes s WHERE s.thread=OLD.thread)) BEGIN DELETE FROM widget_source_changed WHERE thread IS NOT NULL;
  INSERT INTO widget_source_changed (thread, n, existed, attachments, at, dirty)
    SELECT k.thread, k.n, m.n IS NOT NULL, m.attachments, m.created_at, 0
    FROM (SELECT NEW.thread AS thread, NEW.n AS n WHERE NEW.kind = 'message'
  UNION SELECT NEW.thread, NEW.target WHERE NEW.target IS NOT NULL UNION SELECT e.thread, e.n FROM entries e WHERE e.thread = NEW.thread AND e.n = NEW.n AND e.kind = 'message'
  UNION SELECT e.thread, e.target FROM entries e WHERE e.thread = NEW.thread AND e.n = NEW.n AND e.target IS NOT NULL
  UNION SELECT e.thread, e.n FROM entries e WHERE NEW.ts IS NOT NULL AND e.thread = NEW.thread AND e.ts = NEW.ts AND e.kind = 'message'
  UNION SELECT e.thread, e.target FROM entries e WHERE NEW.ts IS NOT NULL AND e.thread = NEW.thread AND e.ts = NEW.ts AND e.target IS NOT NULL
  UNION SELECT e.thread, e.n FROM entries e WHERE e.rowid = NEW.rowid AND e.kind = 'message'
  UNION SELECT e.thread, e.target FROM entries e WHERE e.rowid = NEW.rowid AND e.target IS NOT NULL UNION SELECT OLD.thread AS thread, OLD.n AS n WHERE OLD.kind = 'message'
  UNION SELECT OLD.thread, OLD.target WHERE OLD.target IS NOT NULL) k
    LEFT JOIN merged m ON m.thread = k.thread AND m.n = k.n
    WHERE EXISTS (SELECT 1 FROM widget_source_scopes s WHERE s.thread=k.thread); END;
CREATE TRIGGER widget_source_change AFTER UPDATE OF rowid,_rowid_,oid,thread,n,kind,target,ts,attachments,at ON entries
        WHEN (OLD.rowid IS NOT NEW.rowid OR OLD.thread IS NOT NEW.thread OR OLD.n IS NOT NEW.n OR OLD.kind IS NOT NEW.kind
  OR OLD.target IS NOT NEW.target OR OLD.ts IS NOT NEW.ts OR OLD.attachments IS NOT NEW.attachments OR OLD.at IS NOT NEW.at) AND EXISTS (SELECT 1 FROM widget_source_changed) BEGIN UPDATE widget_source_changed SET dirty=1 WHERE (thread,n) IN (SELECT c.thread, c.n FROM widget_source_changed c
  LEFT JOIN merged m ON m.thread = c.thread AND m.n = c.n WHERE (c.dirty = 1 OR c.existed IS NOT (m.n IS NOT NULL)
  OR c.attachments IS NOT m.attachments OR c.at IS NOT m.created_at));
  DELETE FROM widget_source_rows WHERE (thread,n) IN (SELECT thread,n FROM widget_source_changed WHERE dirty=1);
  DELETE FROM widget_source_invalid WHERE (thread,n) IN (SELECT thread,n FROM widget_source_changed WHERE dirty=1);
  INSERT INTO widget_source_rows (thread,n,slot,path,at,name)
  SELECT m.thread, m.n, a.id, CASE WHEN json_valid(a.value) THEN json_extract(a.value, '$.path') END, m.created_at, CASE WHEN json_valid(a.value) THEN json_extract(a.value, '$.name') END
  FROM (SELECT thread,n FROM widget_source_changed WHERE dirty=1) k CROSS JOIN merged m ON m.thread = k.thread AND m.n = k.n
  CROSS JOIN json_each(CASE WHEN json_valid(m.attachments) THEN m.attachments ELSE '[]' END) a
  WHERE typeof(CASE WHEN json_valid(a.value) THEN json_extract(a.value, '$.path') END) = 'text' AND NOT EXISTS (SELECT 1 FROM widget_source_rows i
    WHERE i.thread = m.thread AND i.n = m.n AND i.slot = a.id); INSERT INTO widget_source_invalid (thread,n)
  SELECT m.thread, m.n FROM (SELECT thread,n FROM widget_source_changed WHERE dirty=1) k CROSS JOIN merged m ON m.thread = k.thread AND m.n = k.n
  WHERE (m.attachments IS NOT NULL AND (NOT json_valid(m.attachments) OR EXISTS
  (SELECT 1 FROM json_each(CASE WHEN json_valid(m.attachments) THEN m.attachments ELSE '[]' END) a WHERE a.value IS NOT NULL AND NOT json_valid(a.value)))) AND NOT EXISTS (SELECT 1 FROM widget_source_invalid i WHERE i.thread = m.thread AND i.n = m.n); DELETE FROM widget_source_changed WHERE thread IS NOT NULL; END;
CREATE TRIGGER widget_source_drop AFTER DELETE ON entries
        WHEN EXISTS (SELECT 1 FROM widget_source_scopes WHERE thread=OLD.thread) BEGIN DELETE FROM widget_source_rows WHERE (thread,n) IN (SELECT OLD.thread AS thread, OLD.n AS n WHERE OLD.kind = 'message'
  UNION SELECT OLD.thread, OLD.target WHERE OLD.target IS NOT NULL);
  DELETE FROM widget_source_invalid WHERE (thread,n) IN (SELECT OLD.thread AS thread, OLD.n AS n WHERE OLD.kind = 'message'
  UNION SELECT OLD.thread, OLD.target WHERE OLD.target IS NOT NULL);
  INSERT INTO widget_source_rows (thread,n,slot,path,at,name)
  SELECT m.thread, m.n, a.id, CASE WHEN json_valid(a.value) THEN json_extract(a.value, '$.path') END, m.created_at, CASE WHEN json_valid(a.value) THEN json_extract(a.value, '$.name') END
  FROM (SELECT OLD.thread AS thread, OLD.n AS n WHERE OLD.kind = 'message'
  UNION SELECT OLD.thread, OLD.target WHERE OLD.target IS NOT NULL) k CROSS JOIN merged m ON m.thread = k.thread AND m.n = k.n
  CROSS JOIN json_each(CASE WHEN json_valid(m.attachments) THEN m.attachments ELSE '[]' END) a
  WHERE typeof(CASE WHEN json_valid(a.value) THEN json_extract(a.value, '$.path') END) = 'text' AND NOT EXISTS (SELECT 1 FROM widget_source_rows i
    WHERE i.thread = m.thread AND i.n = m.n AND i.slot = a.id); INSERT INTO widget_source_invalid (thread,n)
  SELECT m.thread, m.n FROM (SELECT OLD.thread AS thread, OLD.n AS n WHERE OLD.kind = 'message'
  UNION SELECT OLD.thread, OLD.target WHERE OLD.target IS NOT NULL) k CROSS JOIN merged m ON m.thread = k.thread AND m.n = k.n
  WHERE (m.attachments IS NOT NULL AND (NOT json_valid(m.attachments) OR EXISTS
  (SELECT 1 FROM json_each(CASE WHEN json_valid(m.attachments) THEN m.attachments ELSE '[]' END) a WHERE a.value IS NOT NULL AND NOT json_valid(a.value)))) AND NOT EXISTS (SELECT 1 FROM widget_source_invalid i WHERE i.thread = m.thread AND i.n = m.n);
  UPDATE widget_source_changed SET dirty = 1 WHERE (thread,n) IN (SELECT OLD.thread AS thread, OLD.n AS n WHERE OLD.kind = 'message'
  UNION SELECT OLD.thread, OLD.target WHERE OLD.target IS NOT NULL); END;
CREATE TRIGGER widget_source_drop_thread AFTER DELETE ON threads
        WHEN NOT EXISTS (SELECT 1 FROM entries WHERE thread=OLD.id)
        BEGIN DELETE FROM widget_source_scopes WHERE thread=OLD.id; END;
CREATE TRIGGER cc_member_before_add BEFORE INSERT ON thread_sessions BEGIN
        
  INSERT INTO cc_session_dirty(session, thread)
    SELECT NEW.session, NEW.thread WHERE NEW.session IS NOT NULL AND NEW.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_sessions WHERE session=NEW.session)
      AND NOT EXISTS (SELECT 1 FROM cc_session_dirty WHERE session=NEW.session AND thread=NEW.thread);
        
  INSERT INTO cc_session_dirty(session, thread)
    SELECT (SELECT session FROM thread_sessions WHERE rowid=NEW.rowid), (SELECT thread FROM thread_sessions WHERE rowid=NEW.rowid) WHERE (SELECT session FROM thread_sessions WHERE rowid=NEW.rowid) IS NOT NULL AND (SELECT thread FROM thread_sessions WHERE rowid=NEW.rowid) IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_sessions WHERE session=(SELECT session FROM thread_sessions WHERE rowid=NEW.rowid))
      AND NOT EXISTS (SELECT 1 FROM cc_session_dirty WHERE session=(SELECT session FROM thread_sessions WHERE rowid=NEW.rowid) AND thread=(SELECT thread FROM thread_sessions WHERE rowid=NEW.rowid));
      END;
CREATE TRIGGER cc_member_add AFTER INSERT ON thread_sessions BEGIN 
  INSERT INTO cc_session_dirty(session, thread)
    SELECT NEW.session, NEW.thread WHERE NEW.session IS NOT NULL AND NEW.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_sessions WHERE session=NEW.session)
      AND NOT EXISTS (SELECT 1 FROM cc_session_dirty WHERE session=NEW.session AND thread=NEW.thread); END;
CREATE TRIGGER cc_member_before_change BEFORE UPDATE ON thread_sessions
        WHEN OLD.thread IS NOT NEW.thread OR OLD.session IS NOT NEW.session OR OLD.rowid IS NOT NEW.rowid BEGIN
          
  INSERT INTO cc_session_dirty(session, thread)
    SELECT OLD.session, OLD.thread WHERE OLD.session IS NOT NULL AND OLD.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_sessions WHERE session=OLD.session)
      AND NOT EXISTS (SELECT 1 FROM cc_session_dirty WHERE session=OLD.session AND thread=OLD.thread);
          
  INSERT INTO cc_session_dirty(session, thread)
    SELECT NEW.session, NEW.thread WHERE NEW.session IS NOT NULL AND NEW.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_sessions WHERE session=NEW.session)
      AND NOT EXISTS (SELECT 1 FROM cc_session_dirty WHERE session=NEW.session AND thread=NEW.thread);
          
  INSERT INTO cc_session_dirty(session, thread)
    SELECT (SELECT session FROM thread_sessions WHERE rowid=NEW.rowid), (SELECT thread FROM thread_sessions WHERE rowid=NEW.rowid) WHERE (SELECT session FROM thread_sessions WHERE rowid=NEW.rowid) IS NOT NULL AND (SELECT thread FROM thread_sessions WHERE rowid=NEW.rowid) IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_sessions WHERE session=(SELECT session FROM thread_sessions WHERE rowid=NEW.rowid))
      AND NOT EXISTS (SELECT 1 FROM cc_session_dirty WHERE session=(SELECT session FROM thread_sessions WHERE rowid=NEW.rowid) AND thread=(SELECT thread FROM thread_sessions WHERE rowid=NEW.rowid));
      END;
CREATE TRIGGER cc_member_change AFTER UPDATE ON thread_sessions
        WHEN OLD.thread IS NOT NEW.thread OR OLD.session IS NOT NEW.session OR OLD.rowid IS NOT NEW.rowid BEGIN
          
  INSERT INTO cc_session_dirty(session, thread)
    SELECT NEW.session, NEW.thread WHERE NEW.session IS NOT NULL AND NEW.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_sessions WHERE session=NEW.session)
      AND NOT EXISTS (SELECT 1 FROM cc_session_dirty WHERE session=NEW.session AND thread=NEW.thread);
      END;
CREATE TRIGGER cc_member_drop AFTER DELETE ON thread_sessions BEGIN
        DELETE FROM cc_session_rows WHERE session=OLD.session AND thread=OLD.thread;
        DELETE FROM cc_session_dirty WHERE session=OLD.session AND thread=OLD.thread;
      END;
CREATE TRIGGER cc_row_add AFTER INSERT ON cc_session_rows
        WHEN EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=NEW.thread) BEGIN
          
  INSERT INTO cc_session_dirty(session, thread)
    SELECT NEW.session, NEW.thread WHERE NEW.session IS NOT NULL AND NEW.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_sessions WHERE session=NEW.session)
      AND NOT EXISTS (SELECT 1 FROM cc_session_dirty WHERE session=NEW.session AND thread=NEW.thread);
      END;
CREATE TRIGGER cc_thread_before_add BEFORE INSERT ON threads BEGIN
        
  INSERT INTO cc_order_dispatch(thread, after_session, through_session)
    SELECT NEW.id, NULL, (SELECT session FROM cc_session_rows INDEXED BY cc_rows_thread
      WHERE thread=NEW.id ORDER BY session DESC LIMIT 1) WHERE NEW.id IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_session_rows INDEXED BY cc_rows_thread WHERE thread=NEW.id LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=NEW.id); 
  INSERT INTO cc_order_dispatch(thread, after_session, through_session)
    SELECT (SELECT id FROM threads WHERE surface=NEW.surface AND channel=NEW.channel
  AND thread_ts=NEW.thread_ts), NULL, (SELECT session FROM cc_session_rows INDEXED BY cc_rows_thread
      WHERE thread=(SELECT id FROM threads WHERE surface=NEW.surface AND channel=NEW.channel
  AND thread_ts=NEW.thread_ts) ORDER BY session DESC LIMIT 1) WHERE (SELECT id FROM threads WHERE surface=NEW.surface AND channel=NEW.channel
  AND thread_ts=NEW.thread_ts) IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_session_rows INDEXED BY cc_rows_thread WHERE thread=(SELECT id FROM threads WHERE surface=NEW.surface AND channel=NEW.channel
  AND thread_ts=NEW.thread_ts) LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=(SELECT id FROM threads WHERE surface=NEW.surface AND channel=NEW.channel
  AND thread_ts=NEW.thread_ts));
      END;
CREATE TRIGGER cc_thread_add AFTER INSERT ON threads BEGIN 
  INSERT INTO cc_order_dispatch(thread, after_session, through_session)
    SELECT NEW.id, NULL, (SELECT session FROM cc_session_rows INDEXED BY cc_rows_thread
      WHERE thread=NEW.id ORDER BY session DESC LIMIT 1) WHERE NEW.id IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_session_rows INDEXED BY cc_rows_thread WHERE thread=NEW.id LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=NEW.id); END;
CREATE TRIGGER cc_thread_before_change BEFORE UPDATE ON threads
        WHEN OLD.id IS NOT NEW.id OR OLD.surface IS NOT NEW.surface OR OLD.created_at IS NOT NEW.created_at
          OR OLD.channel IS NOT NEW.channel OR OLD.thread_ts IS NOT NEW.thread_ts BEGIN
        
  INSERT INTO cc_order_dispatch(thread, after_session, through_session)
    SELECT OLD.id, NULL, (SELECT session FROM cc_session_rows INDEXED BY cc_rows_thread
      WHERE thread=OLD.id ORDER BY session DESC LIMIT 1) WHERE OLD.id IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_session_rows INDEXED BY cc_rows_thread WHERE thread=OLD.id LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=OLD.id); 
  INSERT INTO cc_order_dispatch(thread, after_session, through_session)
    SELECT NEW.id, NULL, (SELECT session FROM cc_session_rows INDEXED BY cc_rows_thread
      WHERE thread=NEW.id ORDER BY session DESC LIMIT 1) WHERE NEW.id IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_session_rows INDEXED BY cc_rows_thread WHERE thread=NEW.id LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=NEW.id); 
  INSERT INTO cc_order_dispatch(thread, after_session, through_session)
    SELECT (SELECT id FROM threads WHERE surface=NEW.surface AND channel=NEW.channel
  AND thread_ts=NEW.thread_ts), NULL, (SELECT session FROM cc_session_rows INDEXED BY cc_rows_thread
      WHERE thread=(SELECT id FROM threads WHERE surface=NEW.surface AND channel=NEW.channel
  AND thread_ts=NEW.thread_ts) ORDER BY session DESC LIMIT 1) WHERE (SELECT id FROM threads WHERE surface=NEW.surface AND channel=NEW.channel
  AND thread_ts=NEW.thread_ts) IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_session_rows INDEXED BY cc_rows_thread WHERE thread=(SELECT id FROM threads WHERE surface=NEW.surface AND channel=NEW.channel
  AND thread_ts=NEW.thread_ts) LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=(SELECT id FROM threads WHERE surface=NEW.surface AND channel=NEW.channel
  AND thread_ts=NEW.thread_ts));
      END;
CREATE TRIGGER cc_thread_change AFTER UPDATE ON threads
        WHEN OLD.id IS NOT NEW.id OR OLD.surface IS NOT NEW.surface OR OLD.created_at IS NOT NEW.created_at
          OR OLD.channel IS NOT NEW.channel OR OLD.thread_ts IS NOT NEW.thread_ts BEGIN
        
  INSERT INTO cc_order_dispatch(thread, after_session, through_session)
    SELECT OLD.id, NULL, (SELECT session FROM cc_session_rows INDEXED BY cc_rows_thread
      WHERE thread=OLD.id ORDER BY session DESC LIMIT 1) WHERE OLD.id IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_session_rows INDEXED BY cc_rows_thread WHERE thread=OLD.id LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=OLD.id); 
  INSERT INTO cc_order_dispatch(thread, after_session, through_session)
    SELECT NEW.id, NULL, (SELECT session FROM cc_session_rows INDEXED BY cc_rows_thread
      WHERE thread=NEW.id ORDER BY session DESC LIMIT 1) WHERE NEW.id IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_session_rows INDEXED BY cc_rows_thread WHERE thread=NEW.id LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=NEW.id);
      END;
CREATE TRIGGER cc_thread_drop AFTER DELETE ON threads BEGIN 
  INSERT INTO cc_order_dispatch(thread, after_session, through_session)
    SELECT OLD.id, NULL, (SELECT session FROM cc_session_rows INDEXED BY cc_rows_thread
      WHERE thread=OLD.id ORDER BY session DESC LIMIT 1) WHERE OLD.id IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_session_rows INDEXED BY cc_rows_thread WHERE thread=OLD.id LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=OLD.id); END;
CREATE TRIGGER cc_state_add AFTER INSERT ON thread_state BEGIN 
  INSERT INTO cc_order_dispatch(thread, after_session, through_session)
    SELECT NEW.thread, NULL, (SELECT session FROM cc_session_rows INDEXED BY cc_rows_thread
      WHERE thread=NEW.thread ORDER BY session DESC LIMIT 1) WHERE NEW.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_session_rows INDEXED BY cc_rows_thread WHERE thread=NEW.thread LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=NEW.thread); END;
CREATE TRIGGER cc_state_change AFTER UPDATE OF thread,last_n ON thread_state
        WHEN OLD.thread IS NOT NEW.thread OR OLD.last_n IS NOT NEW.last_n BEGIN
          
  INSERT INTO cc_order_dispatch(thread, after_session, through_session)
    SELECT OLD.thread, NULL, (SELECT session FROM cc_session_rows INDEXED BY cc_rows_thread
      WHERE thread=OLD.thread ORDER BY session DESC LIMIT 1) WHERE OLD.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_session_rows INDEXED BY cc_rows_thread WHERE thread=OLD.thread LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=OLD.thread); 
  INSERT INTO cc_order_dispatch(thread, after_session, through_session)
    SELECT NEW.thread, NULL, (SELECT session FROM cc_session_rows INDEXED BY cc_rows_thread
      WHERE thread=NEW.thread ORDER BY session DESC LIMIT 1) WHERE NEW.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_session_rows INDEXED BY cc_rows_thread WHERE thread=NEW.thread LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=NEW.thread);
      END;
CREATE TRIGGER cc_state_drop AFTER DELETE ON thread_state BEGIN 
  INSERT INTO cc_order_dispatch(thread, after_session, through_session)
    SELECT OLD.thread, NULL, (SELECT session FROM cc_session_rows INDEXED BY cc_rows_thread
      WHERE thread=OLD.thread ORDER BY session DESC LIMIT 1) WHERE OLD.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_session_rows INDEXED BY cc_rows_thread WHERE thread=OLD.thread LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=OLD.thread); END;
CREATE TRIGGER cc_entry_before_add BEFORE INSERT ON entries BEGIN 
  INSERT INTO cc_order_dispatch(thread, after_session, through_session)
    SELECT (SELECT thread FROM entries WHERE rowid=NEW.rowid), NULL, (SELECT session FROM cc_session_rows INDEXED BY cc_rows_thread
      WHERE thread=(SELECT thread FROM entries WHERE rowid=NEW.rowid) ORDER BY session DESC LIMIT 1) WHERE (SELECT thread FROM entries WHERE rowid=NEW.rowid) IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_session_rows INDEXED BY cc_rows_thread WHERE thread=(SELECT thread FROM entries WHERE rowid=NEW.rowid) LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=(SELECT thread FROM entries WHERE rowid=NEW.rowid)); END;
CREATE TRIGGER cc_entry_add AFTER INSERT ON entries BEGIN 
  INSERT INTO cc_order_dispatch(thread, after_session, through_session)
    SELECT NEW.thread, NULL, (SELECT session FROM cc_session_rows INDEXED BY cc_rows_thread
      WHERE thread=NEW.thread ORDER BY session DESC LIMIT 1) WHERE NEW.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_session_rows INDEXED BY cc_rows_thread WHERE thread=NEW.thread LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=NEW.thread); END;
CREATE TRIGGER cc_entry_before_change BEFORE UPDATE OF rowid,_rowid_,oid,thread,n,ts,at ON entries BEGIN
        
  INSERT INTO cc_order_dispatch(thread, after_session, through_session)
    SELECT OLD.thread, NULL, (SELECT session FROM cc_session_rows INDEXED BY cc_rows_thread
      WHERE thread=OLD.thread ORDER BY session DESC LIMIT 1) WHERE OLD.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_session_rows INDEXED BY cc_rows_thread WHERE thread=OLD.thread LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=OLD.thread); 
  INSERT INTO cc_order_dispatch(thread, after_session, through_session)
    SELECT NEW.thread, NULL, (SELECT session FROM cc_session_rows INDEXED BY cc_rows_thread
      WHERE thread=NEW.thread ORDER BY session DESC LIMIT 1) WHERE NEW.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_session_rows INDEXED BY cc_rows_thread WHERE thread=NEW.thread LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=NEW.thread); 
  INSERT INTO cc_order_dispatch(thread, after_session, through_session)
    SELECT (SELECT thread FROM entries WHERE rowid=NEW.rowid), NULL, (SELECT session FROM cc_session_rows INDEXED BY cc_rows_thread
      WHERE thread=(SELECT thread FROM entries WHERE rowid=NEW.rowid) ORDER BY session DESC LIMIT 1) WHERE (SELECT thread FROM entries WHERE rowid=NEW.rowid) IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_session_rows INDEXED BY cc_rows_thread WHERE thread=(SELECT thread FROM entries WHERE rowid=NEW.rowid) LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=(SELECT thread FROM entries WHERE rowid=NEW.rowid));
      END;
CREATE TRIGGER cc_entry_change AFTER UPDATE OF rowid,_rowid_,oid,thread,n,ts,at ON entries BEGIN
        
  INSERT INTO cc_order_dispatch(thread, after_session, through_session)
    SELECT OLD.thread, NULL, (SELECT session FROM cc_session_rows INDEXED BY cc_rows_thread
      WHERE thread=OLD.thread ORDER BY session DESC LIMIT 1) WHERE OLD.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_session_rows INDEXED BY cc_rows_thread WHERE thread=OLD.thread LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=OLD.thread); 
  INSERT INTO cc_order_dispatch(thread, after_session, through_session)
    SELECT NEW.thread, NULL, (SELECT session FROM cc_session_rows INDEXED BY cc_rows_thread
      WHERE thread=NEW.thread ORDER BY session DESC LIMIT 1) WHERE NEW.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_session_rows INDEXED BY cc_rows_thread WHERE thread=NEW.thread LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=NEW.thread);
      END;
CREATE TRIGGER cc_entry_drop AFTER DELETE ON entries BEGIN 
  INSERT INTO cc_order_dispatch(thread, after_session, through_session)
    SELECT OLD.thread, NULL, (SELECT session FROM cc_session_rows INDEXED BY cc_rows_thread
      WHERE thread=OLD.thread ORDER BY session DESC LIMIT 1) WHERE OLD.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM cc_session_rows INDEXED BY cc_rows_thread WHERE thread=OLD.thread LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM cc_order_dispatch WHERE thread=OLD.thread); END;
CREATE TRIGGER session_chat_session_drop AFTER DELETE ON sessions BEGIN
    DELETE FROM session_chat_scopes WHERE session=OLD.key;
  END;
CREATE TRIGGER session_chat_scope_drop AFTER DELETE ON session_chat_scopes BEGIN
    DELETE FROM session_chat_rows WHERE session=OLD.session;
  END;
CREATE TRIGGER session_chat_cc_drop AFTER DELETE ON cc_session_rows BEGIN
    DELETE FROM session_chat_rows WHERE session=OLD.session AND has_last=OLD.name_has_last AND last_at=OLD.name_last_at
      AND created_at=OLD.name_created_at AND thread=OLD.thread AND OLD.name_present=1;
  END;
CREATE TRIGGER session_chat_cc_name AFTER UPDATE OF name_present,name_has_last,name_last_at,name_created_at ON cc_session_rows
    WHEN OLD.name_present IS NOT NEW.name_present OR OLD.name_has_last IS NOT NEW.name_has_last
      OR OLD.name_last_at IS NOT NEW.name_last_at OR OLD.name_created_at IS NOT NEW.name_created_at BEGIN
    DELETE FROM session_chat_rows WHERE session=OLD.session AND has_last=OLD.name_has_last AND last_at=OLD.name_last_at
      AND created_at=OLD.name_created_at AND thread=OLD.thread AND OLD.name_present=1;
    INSERT OR IGNORE INTO session_chat_rows(session,has_last,last_at,created_at,thread)
      SELECT NEW.session,NEW.name_has_last,NEW.name_last_at,NEW.name_created_at,NEW.thread
      WHERE NEW.name_present=1 AND EXISTS (SELECT 1 FROM session_chat_scopes WHERE session=NEW.session);
  END;
CREATE TRIGGER session_chat_cc_settled AFTER DELETE ON cc_session_dirty
    WHEN EXISTS (SELECT 1 FROM session_chat_scopes WHERE session=OLD.session) BEGIN
      UPDATE cc_session_rows SET
    name_present=(EXISTS
  (SELECT 1 FROM thread_sessions m JOIN threads t ON t.id=m.thread WHERE m.session=OLD.session AND m.thread=OLD.thread)),
    name_has_last=CASE WHEN (EXISTS
  (SELECT 1 FROM thread_sessions m JOIN threads t ON t.id=m.thread WHERE m.session=OLD.session AND m.thread=OLD.thread)) THEN ((SELECT at FROM entries WHERE thread=OLD.thread ORDER BY n DESC LIMIT 1) IS NOT NULL) END,
    name_last_at=CASE WHEN (EXISTS
  (SELECT 1 FROM thread_sessions m JOIN threads t ON t.id=m.thread WHERE m.session=OLD.session AND m.thread=OLD.thread)) THEN COALESCE((SELECT at FROM entries WHERE thread=OLD.thread ORDER BY n DESC LIMIT 1),0) END,
    name_created_at=(SELECT created_at FROM threads WHERE id=OLD.thread)
  WHERE session=OLD.session AND thread=OLD.thread
    AND EXISTS (SELECT 1 FROM session_chat_scopes WHERE session=OLD.session)
    AND (name_present IS NOT (EXISTS
  (SELECT 1 FROM thread_sessions m JOIN threads t ON t.id=m.thread WHERE m.session=OLD.session AND m.thread=OLD.thread)) OR ((EXISTS
  (SELECT 1 FROM thread_sessions m JOIN threads t ON t.id=m.thread WHERE m.session=OLD.session AND m.thread=OLD.thread)) AND
      (name_has_last IS NOT ((SELECT at FROM entries WHERE thread=OLD.thread ORDER BY n DESC LIMIT 1) IS NOT NULL) OR name_last_at IS NOT COALESCE((SELECT at FROM entries WHERE thread=OLD.thread ORDER BY n DESC LIMIT 1),0)
        OR name_created_at IS NOT (SELECT created_at FROM threads WHERE id=OLD.thread))));
      INSERT OR IGNORE INTO session_chat_rows(session,has_last,last_at,created_at,thread)
  SELECT session,name_has_last,name_last_at,name_created_at,thread FROM cc_session_rows
  WHERE session=OLD.session AND thread=OLD.thread AND name_present=1
    AND EXISTS (SELECT 1 FROM session_chat_scopes WHERE session=OLD.session);
  END;
CREATE TRIGGER latest_delivery_before_add BEFORE INSERT ON deliveries
        WHEN EXISTS (SELECT 1 FROM latest_thread_changed LIMIT 1) OR EXISTS (SELECT 1 FROM deliveries WHERE rowid=NEW.rowid)
  OR EXISTS (SELECT 1 FROM deliveries WHERE thread=NEW.thread AND n=NEW.n AND session=NEW.session) BEGIN DELETE FROM latest_thread_changed;
  INSERT INTO latest_thread_changed(session,thread,old_valid,old_has,old_last,old_joined,old_member)
    SELECT k.session,k.thread,m.rowid IS NOT NULL AND t.id IS NOT NULL,
      (SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=k.session AND d.thread=k.thread  ORDER BY d.rowid DESC LIMIT 1) IS NOT NULL,COALESCE((SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=k.session AND d.thread=k.thread  ORDER BY d.rowid DESC LIMIT 1),0),m.joined_at,m.rowid
    FROM (SELECT NEW.session AS session,NEW.thread AS thread
  UNION SELECT d.session,d.thread FROM deliveries d WHERE d.rowid=NEW.rowid
  UNION SELECT d.session,d.thread FROM deliveries d WHERE d.thread=NEW.thread AND d.n=NEW.n AND d.session=NEW.session
  ) k LEFT JOIN thread_sessions m ON m.session=k.session AND m.thread=k.thread
      LEFT JOIN threads t ON t.id=k.thread
    WHERE k.session IS NOT NULL AND k.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM latest_thread_scopes s WHERE s.session=k.session); END;
CREATE TRIGGER latest_delivery_add AFTER INSERT ON deliveries WHEN EXISTS (SELECT 1 FROM latest_thread_changed LIMIT 1) BEGIN DELETE FROM latest_thread_rows WHERE (session,has_last,last_delivery,joined_at,member_rowid) IN
    (SELECT session,old_has,old_last,old_joined,old_member FROM latest_thread_changed WHERE old_valid=1);
  DELETE FROM latest_thread_members WHERE (thread,session) IN
    (SELECT x.thread,x.session FROM latest_thread_changed x WHERE NOT EXISTS
      (SELECT 1 FROM thread_sessions m WHERE m.thread=x.thread AND m.session=x.session));
  INSERT INTO latest_thread_members(thread,session)
    SELECT m.thread,m.session FROM latest_thread_changed x
      CROSS JOIN thread_sessions m ON m.thread=x.thread AND m.session=x.session
    WHERE NOT EXISTS (SELECT 1 FROM latest_thread_members r WHERE r.thread=m.thread AND r.session=m.session);
  INSERT INTO latest_thread_rows(session,has_last,last_delivery,joined_at,member_rowid,thread)
    SELECT m.session,d.rowid IS NOT NULL,COALESCE(d.rowid,0),m.joined_at,m.rowid,m.thread
    FROM latest_thread_changed x CROSS JOIN thread_sessions m ON m.session=x.session AND m.thread=x.thread
      CROSS JOIN threads t ON t.id=m.thread
      LEFT JOIN deliveries d ON d.rowid=(SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=m.session AND d.thread=m.thread  ORDER BY d.rowid DESC LIMIT 1)
    WHERE NOT EXISTS (SELECT 1 FROM latest_thread_rows r WHERE r.session=m.session AND r.has_last=(d.rowid IS NOT NULL)
      AND r.last_delivery=COALESCE(d.rowid,0) AND r.joined_at IS m.joined_at AND r.member_rowid=m.rowid);
  UPDATE latest_thread_updating
    SET (old_valid,old_has,old_last,old_joined,old_member) =
      (SELECT m.rowid IS NOT NULL AND t.id IS NOT NULL,
        (SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=x.session AND d.thread=x.thread  ORDER BY d.rowid DESC LIMIT 1) IS NOT NULL,COALESCE((SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=x.session AND d.thread=x.thread  ORDER BY d.rowid DESC LIMIT 1),0),m.joined_at,m.rowid
        FROM latest_thread_changed x LEFT JOIN thread_sessions m ON m.session=x.session AND m.thread=x.thread
          LEFT JOIN threads t ON t.id=x.thread
        WHERE x.session=latest_thread_updating.session AND x.thread=latest_thread_updating.thread)
    WHERE (session,thread) IN (SELECT session,thread FROM latest_thread_changed);
  DELETE FROM latest_thread_changed; END;
CREATE TRIGGER latest_delivery_fast_add AFTER INSERT ON deliveries
        WHEN EXISTS (SELECT 1 FROM latest_thread_scopes WHERE session=NEW.session)
          AND EXISTS (SELECT 1 FROM thread_sessions m JOIN threads t ON t.id=m.thread
            WHERE m.session=NEW.session AND m.thread=NEW.thread)
          AND ((SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=NEW.session AND d.thread=NEW.thread AND d.rowid<>NEW.rowid ORDER BY d.rowid DESC LIMIT 1) IS NULL OR NEW.rowid>(SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=NEW.session AND d.thread=NEW.thread AND d.rowid<>NEW.rowid ORDER BY d.rowid DESC LIMIT 1)) BEGIN INSERT INTO latest_thread_members(thread,session)
    SELECT m.thread,m.session FROM thread_sessions m WHERE m.session=NEW.session AND m.thread=NEW.thread
      AND NOT EXISTS (SELECT 1 FROM latest_thread_members r WHERE r.thread=m.thread AND r.session=m.session);
  DELETE FROM latest_thread_rows WHERE session=NEW.session AND thread=NEW.thread
    AND has_last=((SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=NEW.session AND d.thread=NEW.thread AND d.rowid<>NEW.rowid ORDER BY d.rowid DESC LIMIT 1) IS NOT NULL) AND last_delivery=COALESCE((SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=NEW.session AND d.thread=NEW.thread AND d.rowid<>NEW.rowid ORDER BY d.rowid DESC LIMIT 1),0)
    AND joined_at IS (SELECT joined_at FROM thread_sessions WHERE session=NEW.session AND thread=NEW.thread)
    AND member_rowid=(SELECT rowid FROM thread_sessions WHERE session=NEW.session AND thread=NEW.thread);
  INSERT INTO latest_thread_rows(session,has_last,last_delivery,joined_at,member_rowid,thread)
    SELECT m.session,1,NEW.rowid,m.joined_at,m.rowid,m.thread FROM thread_sessions m
    WHERE m.session=NEW.session AND m.thread=NEW.thread AND NOT EXISTS
      (SELECT 1 FROM latest_thread_rows r WHERE r.session=m.session AND r.has_last=1 AND r.last_delivery=NEW.rowid
        AND r.joined_at IS m.joined_at AND r.member_rowid=m.rowid); END;
CREATE TRIGGER latest_delivery_before_change BEFORE UPDATE OF rowid,_rowid_,oid,thread,n,session ON deliveries
        WHEN OLD.rowid IS NOT NEW.rowid OR OLD.thread IS NOT NEW.thread OR OLD.n IS NOT NEW.n OR OLD.session IS NOT NEW.session
        BEGIN DELETE FROM latest_thread_updating;
  INSERT INTO latest_thread_updating(session,thread,old_valid,old_has,old_last,old_joined,old_member)
    SELECT k.session,k.thread,m.rowid IS NOT NULL AND t.id IS NOT NULL,
      (SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=k.session AND d.thread=k.thread  ORDER BY d.rowid DESC LIMIT 1) IS NOT NULL,COALESCE((SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=k.session AND d.thread=k.thread  ORDER BY d.rowid DESC LIMIT 1),0),m.joined_at,m.rowid
    FROM (SELECT NEW.session AS session,NEW.thread AS thread
  UNION SELECT d.session,d.thread FROM deliveries d WHERE d.rowid=NEW.rowid
  UNION SELECT d.session,d.thread FROM deliveries d WHERE d.thread=NEW.thread AND d.n=NEW.n AND d.session=NEW.session
  UNION SELECT OLD.session,OLD.thread) k LEFT JOIN thread_sessions m ON m.session=k.session AND m.thread=k.thread
      LEFT JOIN threads t ON t.id=k.thread
    WHERE k.session IS NOT NULL AND k.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM latest_thread_scopes s WHERE s.session=k.session); END;
CREATE TRIGGER latest_delivery_change AFTER UPDATE OF rowid,_rowid_,oid,thread,n,session ON deliveries
        WHEN (OLD.rowid IS NOT NEW.rowid OR OLD.thread IS NOT NEW.thread OR OLD.n IS NOT NEW.n OR OLD.session IS NOT NEW.session) AND EXISTS (SELECT 1 FROM latest_thread_updating LIMIT 1) BEGIN DELETE FROM latest_thread_rows WHERE (session,has_last,last_delivery,joined_at,member_rowid) IN
    (SELECT session,old_has,old_last,old_joined,old_member FROM latest_thread_updating WHERE old_valid=1);
  DELETE FROM latest_thread_members WHERE (thread,session) IN
    (SELECT x.thread,x.session FROM latest_thread_updating x WHERE NOT EXISTS
      (SELECT 1 FROM thread_sessions m WHERE m.thread=x.thread AND m.session=x.session));
  INSERT INTO latest_thread_members(thread,session)
    SELECT m.thread,m.session FROM latest_thread_updating x
      CROSS JOIN thread_sessions m ON m.thread=x.thread AND m.session=x.session
    WHERE NOT EXISTS (SELECT 1 FROM latest_thread_members r WHERE r.thread=m.thread AND r.session=m.session);
  INSERT INTO latest_thread_rows(session,has_last,last_delivery,joined_at,member_rowid,thread)
    SELECT m.session,d.rowid IS NOT NULL,COALESCE(d.rowid,0),m.joined_at,m.rowid,m.thread
    FROM latest_thread_updating x CROSS JOIN thread_sessions m ON m.session=x.session AND m.thread=x.thread
      CROSS JOIN threads t ON t.id=m.thread
      LEFT JOIN deliveries d ON d.rowid=(SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=m.session AND d.thread=m.thread  ORDER BY d.rowid DESC LIMIT 1)
    WHERE NOT EXISTS (SELECT 1 FROM latest_thread_rows r WHERE r.session=m.session AND r.has_last=(d.rowid IS NOT NULL)
      AND r.last_delivery=COALESCE(d.rowid,0) AND r.joined_at IS m.joined_at AND r.member_rowid=m.rowid);
  
  DELETE FROM latest_thread_updating; END;
CREATE TRIGGER latest_delivery_before_drop BEFORE DELETE ON deliveries
        WHEN EXISTS (SELECT 1 FROM latest_thread_changed LIMIT 1) OR EXISTS (SELECT 1 FROM thread_sessions m JOIN latest_thread_scopes s ON s.session=m.session
          WHERE m.thread=OLD.thread AND m.session=OLD.session)
        BEGIN DELETE FROM latest_thread_changed;
  INSERT INTO latest_thread_changed(session,thread,old_valid,old_has,old_last,old_joined,old_member)
    SELECT k.session,k.thread,m.rowid IS NOT NULL AND t.id IS NOT NULL,
      (SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=k.session AND d.thread=k.thread  ORDER BY d.rowid DESC LIMIT 1) IS NOT NULL,COALESCE((SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=k.session AND d.thread=k.thread  ORDER BY d.rowid DESC LIMIT 1),0),m.joined_at,m.rowid
    FROM (SELECT OLD.session AS session,OLD.thread AS thread) k LEFT JOIN thread_sessions m ON m.session=k.session AND m.thread=k.thread
      LEFT JOIN threads t ON t.id=k.thread
    WHERE k.session IS NOT NULL AND k.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM latest_thread_scopes s WHERE s.session=k.session); END;
CREATE TRIGGER latest_delivery_drop AFTER DELETE ON deliveries WHEN EXISTS (SELECT 1 FROM latest_thread_changed LIMIT 1) BEGIN DELETE FROM latest_thread_rows WHERE (session,has_last,last_delivery,joined_at,member_rowid) IN
    (SELECT session,old_has,old_last,old_joined,old_member FROM latest_thread_changed WHERE old_valid=1);
  DELETE FROM latest_thread_members WHERE (thread,session) IN
    (SELECT x.thread,x.session FROM latest_thread_changed x WHERE NOT EXISTS
      (SELECT 1 FROM thread_sessions m WHERE m.thread=x.thread AND m.session=x.session));
  INSERT INTO latest_thread_members(thread,session)
    SELECT m.thread,m.session FROM latest_thread_changed x
      CROSS JOIN thread_sessions m ON m.thread=x.thread AND m.session=x.session
    WHERE NOT EXISTS (SELECT 1 FROM latest_thread_members r WHERE r.thread=m.thread AND r.session=m.session);
  INSERT INTO latest_thread_rows(session,has_last,last_delivery,joined_at,member_rowid,thread)
    SELECT m.session,d.rowid IS NOT NULL,COALESCE(d.rowid,0),m.joined_at,m.rowid,m.thread
    FROM latest_thread_changed x CROSS JOIN thread_sessions m ON m.session=x.session AND m.thread=x.thread
      CROSS JOIN threads t ON t.id=m.thread
      LEFT JOIN deliveries d ON d.rowid=(SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=m.session AND d.thread=m.thread  ORDER BY d.rowid DESC LIMIT 1)
    WHERE NOT EXISTS (SELECT 1 FROM latest_thread_rows r WHERE r.session=m.session AND r.has_last=(d.rowid IS NOT NULL)
      AND r.last_delivery=COALESCE(d.rowid,0) AND r.joined_at IS m.joined_at AND r.member_rowid=m.rowid);
  UPDATE latest_thread_updating
    SET (old_valid,old_has,old_last,old_joined,old_member) =
      (SELECT m.rowid IS NOT NULL AND t.id IS NOT NULL,
        (SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=x.session AND d.thread=x.thread  ORDER BY d.rowid DESC LIMIT 1) IS NOT NULL,COALESCE((SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=x.session AND d.thread=x.thread  ORDER BY d.rowid DESC LIMIT 1),0),m.joined_at,m.rowid
        FROM latest_thread_changed x LEFT JOIN thread_sessions m ON m.session=x.session AND m.thread=x.thread
          LEFT JOIN threads t ON t.id=x.thread
        WHERE x.session=latest_thread_updating.session AND x.thread=latest_thread_updating.thread)
    WHERE (session,thread) IN (SELECT session,thread FROM latest_thread_changed);
  DELETE FROM latest_thread_changed; END;
CREATE TRIGGER latest_member_before_add BEFORE INSERT ON thread_sessions
        WHEN EXISTS (SELECT 1 FROM latest_thread_changed LIMIT 1) OR EXISTS (SELECT 1 FROM thread_sessions WHERE rowid=NEW.rowid)
  OR EXISTS (SELECT 1 FROM thread_sessions WHERE thread=NEW.thread AND session=NEW.session) BEGIN DELETE FROM latest_thread_changed;
  INSERT INTO latest_thread_changed(session,thread,old_valid,old_has,old_last,old_joined,old_member)
    SELECT k.session,k.thread,m.rowid IS NOT NULL AND t.id IS NOT NULL,
      (SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=k.session AND d.thread=k.thread  ORDER BY d.rowid DESC LIMIT 1) IS NOT NULL,COALESCE((SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=k.session AND d.thread=k.thread  ORDER BY d.rowid DESC LIMIT 1),0),m.joined_at,m.rowid
    FROM (SELECT NEW.session AS session,NEW.thread AS thread
  UNION SELECT m.session,m.thread FROM thread_sessions m WHERE m.rowid=NEW.rowid
  UNION SELECT m.session,m.thread FROM thread_sessions m WHERE m.thread=NEW.thread AND m.session=NEW.session
  ) k LEFT JOIN thread_sessions m ON m.session=k.session AND m.thread=k.thread
      LEFT JOIN threads t ON t.id=k.thread
    WHERE k.session IS NOT NULL AND k.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM latest_thread_scopes s WHERE s.session=k.session); END;
CREATE TRIGGER latest_member_add AFTER INSERT ON thread_sessions WHEN EXISTS (SELECT 1 FROM latest_thread_changed LIMIT 1) BEGIN DELETE FROM latest_thread_rows WHERE (session,has_last,last_delivery,joined_at,member_rowid) IN
    (SELECT session,old_has,old_last,old_joined,old_member FROM latest_thread_changed WHERE old_valid=1);
  DELETE FROM latest_thread_members WHERE (thread,session) IN
    (SELECT x.thread,x.session FROM latest_thread_changed x WHERE NOT EXISTS
      (SELECT 1 FROM thread_sessions m WHERE m.thread=x.thread AND m.session=x.session));
  INSERT INTO latest_thread_members(thread,session)
    SELECT m.thread,m.session FROM latest_thread_changed x
      CROSS JOIN thread_sessions m ON m.thread=x.thread AND m.session=x.session
    WHERE NOT EXISTS (SELECT 1 FROM latest_thread_members r WHERE r.thread=m.thread AND r.session=m.session);
  INSERT INTO latest_thread_rows(session,has_last,last_delivery,joined_at,member_rowid,thread)
    SELECT m.session,d.rowid IS NOT NULL,COALESCE(d.rowid,0),m.joined_at,m.rowid,m.thread
    FROM latest_thread_changed x CROSS JOIN thread_sessions m ON m.session=x.session AND m.thread=x.thread
      CROSS JOIN threads t ON t.id=m.thread
      LEFT JOIN deliveries d ON d.rowid=(SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=m.session AND d.thread=m.thread  ORDER BY d.rowid DESC LIMIT 1)
    WHERE NOT EXISTS (SELECT 1 FROM latest_thread_rows r WHERE r.session=m.session AND r.has_last=(d.rowid IS NOT NULL)
      AND r.last_delivery=COALESCE(d.rowid,0) AND r.joined_at IS m.joined_at AND r.member_rowid=m.rowid);
  UPDATE latest_thread_updating
    SET (old_valid,old_has,old_last,old_joined,old_member) =
      (SELECT m.rowid IS NOT NULL AND t.id IS NOT NULL,
        (SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=x.session AND d.thread=x.thread  ORDER BY d.rowid DESC LIMIT 1) IS NOT NULL,COALESCE((SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=x.session AND d.thread=x.thread  ORDER BY d.rowid DESC LIMIT 1),0),m.joined_at,m.rowid
        FROM latest_thread_changed x LEFT JOIN thread_sessions m ON m.session=x.session AND m.thread=x.thread
          LEFT JOIN threads t ON t.id=x.thread
        WHERE x.session=latest_thread_updating.session AND x.thread=latest_thread_updating.thread)
    WHERE (session,thread) IN (SELECT session,thread FROM latest_thread_changed);
  DELETE FROM latest_thread_changed; END;
CREATE TRIGGER latest_member_fast_add AFTER INSERT ON thread_sessions BEGIN INSERT INTO latest_thread_members(thread,session)
    SELECT m.thread,m.session FROM thread_sessions m WHERE m.session=NEW.session AND m.thread=NEW.thread
      AND EXISTS (SELECT 1 FROM latest_thread_scopes s WHERE s.session=m.session)
      AND NOT EXISTS (SELECT 1 FROM latest_thread_members r WHERE r.thread=m.thread AND r.session=m.session);
  INSERT INTO latest_thread_rows(session,has_last,last_delivery,joined_at,member_rowid,thread)
    SELECT m.session,d.rowid IS NOT NULL,COALESCE(d.rowid,0),m.joined_at,m.rowid,m.thread
    FROM thread_sessions m CROSS JOIN threads t ON t.id=m.thread
      LEFT JOIN deliveries d ON d.rowid=(SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=m.session AND d.thread=m.thread  ORDER BY d.rowid DESC LIMIT 1)
    WHERE m.session=NEW.session AND m.thread=NEW.thread AND EXISTS
      (SELECT 1 FROM latest_thread_scopes s WHERE s.session=m.session) AND NOT EXISTS
      (SELECT 1 FROM latest_thread_rows r WHERE r.session=m.session AND r.has_last=(d.rowid IS NOT NULL)
        AND r.last_delivery=COALESCE(d.rowid,0) AND r.joined_at IS m.joined_at AND r.member_rowid=m.rowid); END;
CREATE TRIGGER latest_member_before_change BEFORE UPDATE OF rowid,_rowid_,oid,thread,session,joined_at ON thread_sessions
        WHEN OLD.rowid IS NOT NEW.rowid OR OLD.thread IS NOT NEW.thread OR OLD.session IS NOT NEW.session OR OLD.joined_at IS NOT NEW.joined_at
        BEGIN DELETE FROM latest_thread_updating;
  INSERT INTO latest_thread_updating(session,thread,old_valid,old_has,old_last,old_joined,old_member)
    SELECT k.session,k.thread,m.rowid IS NOT NULL AND t.id IS NOT NULL,
      (SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=k.session AND d.thread=k.thread  ORDER BY d.rowid DESC LIMIT 1) IS NOT NULL,COALESCE((SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=k.session AND d.thread=k.thread  ORDER BY d.rowid DESC LIMIT 1),0),m.joined_at,m.rowid
    FROM (SELECT NEW.session AS session,NEW.thread AS thread
  UNION SELECT m.session,m.thread FROM thread_sessions m WHERE m.rowid=NEW.rowid
  UNION SELECT m.session,m.thread FROM thread_sessions m WHERE m.thread=NEW.thread AND m.session=NEW.session
  UNION SELECT OLD.session,OLD.thread) k LEFT JOIN thread_sessions m ON m.session=k.session AND m.thread=k.thread
      LEFT JOIN threads t ON t.id=k.thread
    WHERE k.session IS NOT NULL AND k.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM latest_thread_scopes s WHERE s.session=k.session); END;
CREATE TRIGGER latest_member_change AFTER UPDATE OF rowid,_rowid_,oid,thread,session,joined_at ON thread_sessions
        WHEN (OLD.rowid IS NOT NEW.rowid OR OLD.thread IS NOT NEW.thread OR OLD.session IS NOT NEW.session OR OLD.joined_at IS NOT NEW.joined_at) AND EXISTS (SELECT 1 FROM latest_thread_updating LIMIT 1) BEGIN DELETE FROM latest_thread_rows WHERE (session,has_last,last_delivery,joined_at,member_rowid) IN
    (SELECT session,old_has,old_last,old_joined,old_member FROM latest_thread_updating WHERE old_valid=1);
  DELETE FROM latest_thread_members WHERE (thread,session) IN
    (SELECT x.thread,x.session FROM latest_thread_updating x WHERE NOT EXISTS
      (SELECT 1 FROM thread_sessions m WHERE m.thread=x.thread AND m.session=x.session));
  INSERT INTO latest_thread_members(thread,session)
    SELECT m.thread,m.session FROM latest_thread_updating x
      CROSS JOIN thread_sessions m ON m.thread=x.thread AND m.session=x.session
    WHERE NOT EXISTS (SELECT 1 FROM latest_thread_members r WHERE r.thread=m.thread AND r.session=m.session);
  INSERT INTO latest_thread_rows(session,has_last,last_delivery,joined_at,member_rowid,thread)
    SELECT m.session,d.rowid IS NOT NULL,COALESCE(d.rowid,0),m.joined_at,m.rowid,m.thread
    FROM latest_thread_updating x CROSS JOIN thread_sessions m ON m.session=x.session AND m.thread=x.thread
      CROSS JOIN threads t ON t.id=m.thread
      LEFT JOIN deliveries d ON d.rowid=(SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=m.session AND d.thread=m.thread  ORDER BY d.rowid DESC LIMIT 1)
    WHERE NOT EXISTS (SELECT 1 FROM latest_thread_rows r WHERE r.session=m.session AND r.has_last=(d.rowid IS NOT NULL)
      AND r.last_delivery=COALESCE(d.rowid,0) AND r.joined_at IS m.joined_at AND r.member_rowid=m.rowid);
  
  DELETE FROM latest_thread_updating; END;
CREATE TRIGGER latest_member_before_drop BEFORE DELETE ON thread_sessions
        BEGIN DELETE FROM latest_thread_changed;
  INSERT INTO latest_thread_changed(session,thread,old_valid,old_has,old_last,old_joined,old_member)
    SELECT k.session,k.thread,m.rowid IS NOT NULL AND t.id IS NOT NULL,
      (SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=k.session AND d.thread=k.thread  ORDER BY d.rowid DESC LIMIT 1) IS NOT NULL,COALESCE((SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=k.session AND d.thread=k.thread  ORDER BY d.rowid DESC LIMIT 1),0),m.joined_at,m.rowid
    FROM (SELECT OLD.session AS session,OLD.thread AS thread) k LEFT JOIN thread_sessions m ON m.session=k.session AND m.thread=k.thread
      LEFT JOIN threads t ON t.id=k.thread
    WHERE k.session IS NOT NULL AND k.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM latest_thread_scopes s WHERE s.session=k.session); END;
CREATE TRIGGER latest_member_drop AFTER DELETE ON thread_sessions WHEN EXISTS (SELECT 1 FROM latest_thread_changed LIMIT 1) BEGIN DELETE FROM latest_thread_rows WHERE (session,has_last,last_delivery,joined_at,member_rowid) IN
    (SELECT session,old_has,old_last,old_joined,old_member FROM latest_thread_changed WHERE old_valid=1);
  DELETE FROM latest_thread_members WHERE (thread,session) IN
    (SELECT x.thread,x.session FROM latest_thread_changed x WHERE NOT EXISTS
      (SELECT 1 FROM thread_sessions m WHERE m.thread=x.thread AND m.session=x.session));
  INSERT INTO latest_thread_members(thread,session)
    SELECT m.thread,m.session FROM latest_thread_changed x
      CROSS JOIN thread_sessions m ON m.thread=x.thread AND m.session=x.session
    WHERE NOT EXISTS (SELECT 1 FROM latest_thread_members r WHERE r.thread=m.thread AND r.session=m.session);
  INSERT INTO latest_thread_rows(session,has_last,last_delivery,joined_at,member_rowid,thread)
    SELECT m.session,d.rowid IS NOT NULL,COALESCE(d.rowid,0),m.joined_at,m.rowid,m.thread
    FROM latest_thread_changed x CROSS JOIN thread_sessions m ON m.session=x.session AND m.thread=x.thread
      CROSS JOIN threads t ON t.id=m.thread
      LEFT JOIN deliveries d ON d.rowid=(SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=m.session AND d.thread=m.thread  ORDER BY d.rowid DESC LIMIT 1)
    WHERE NOT EXISTS (SELECT 1 FROM latest_thread_rows r WHERE r.session=m.session AND r.has_last=(d.rowid IS NOT NULL)
      AND r.last_delivery=COALESCE(d.rowid,0) AND r.joined_at IS m.joined_at AND r.member_rowid=m.rowid);
  UPDATE latest_thread_updating
    SET (old_valid,old_has,old_last,old_joined,old_member) =
      (SELECT m.rowid IS NOT NULL AND t.id IS NOT NULL,
        (SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=x.session AND d.thread=x.thread  ORDER BY d.rowid DESC LIMIT 1) IS NOT NULL,COALESCE((SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=x.session AND d.thread=x.thread  ORDER BY d.rowid DESC LIMIT 1),0),m.joined_at,m.rowid
        FROM latest_thread_changed x LEFT JOIN thread_sessions m ON m.session=x.session AND m.thread=x.thread
          LEFT JOIN threads t ON t.id=x.thread
        WHERE x.session=latest_thread_updating.session AND x.thread=latest_thread_updating.thread)
    WHERE (session,thread) IN (SELECT session,thread FROM latest_thread_changed);
  DELETE FROM latest_thread_changed; END;
CREATE TRIGGER latest_thread_before_add BEFORE INSERT ON threads
        BEGIN
          DELETE FROM latest_thread_change_ids WHERE op=0;
          INSERT OR IGNORE INTO latest_thread_change_ids SELECT 0,(SELECT id FROM threads WHERE surface=NEW.surface AND channel=NEW.channel AND thread_ts=NEW.thread_ts) WHERE (SELECT id FROM threads WHERE surface=NEW.surface AND channel=NEW.channel AND thread_ts=NEW.thread_ts) IS NOT NULL;
        END;
CREATE TRIGGER latest_thread_add AFTER INSERT ON threads BEGIN
        DELETE FROM latest_thread_changed;
  INSERT INTO latest_thread_changed(session,thread,old_valid,old_has,old_last,old_joined,old_member)
    SELECT k.session,k.thread,m.rowid IS NOT NULL ,
      (SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=k.session AND d.thread=k.thread  ORDER BY d.rowid DESC LIMIT 1) IS NOT NULL,COALESCE((SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=k.session AND d.thread=k.thread  ORDER BY d.rowid DESC LIMIT 1),0),m.joined_at,m.rowid
    FROM (SELECT m.session,m.thread FROM latest_thread_members m WHERE m.thread IN (SELECT id FROM latest_thread_change_ids WHERE op=0 UNION SELECT NEW.id)) k LEFT JOIN thread_sessions m ON m.session=k.session AND m.thread=k.thread
      LEFT JOIN threads t ON t.id=k.thread
    WHERE k.session IS NOT NULL AND k.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM latest_thread_scopes s WHERE s.session=k.session);
        DELETE FROM latest_thread_change_ids WHERE op=0;
        DELETE FROM latest_thread_rows WHERE (session,has_last,last_delivery,joined_at,member_rowid) IN
    (SELECT session,old_has,old_last,old_joined,old_member FROM latest_thread_changed WHERE old_valid=1);
  DELETE FROM latest_thread_members WHERE (thread,session) IN
    (SELECT x.thread,x.session FROM latest_thread_changed x WHERE NOT EXISTS
      (SELECT 1 FROM thread_sessions m WHERE m.thread=x.thread AND m.session=x.session));
  INSERT INTO latest_thread_members(thread,session)
    SELECT m.thread,m.session FROM latest_thread_changed x
      CROSS JOIN thread_sessions m ON m.thread=x.thread AND m.session=x.session
    WHERE NOT EXISTS (SELECT 1 FROM latest_thread_members r WHERE r.thread=m.thread AND r.session=m.session);
  INSERT INTO latest_thread_rows(session,has_last,last_delivery,joined_at,member_rowid,thread)
    SELECT m.session,d.rowid IS NOT NULL,COALESCE(d.rowid,0),m.joined_at,m.rowid,m.thread
    FROM latest_thread_changed x CROSS JOIN thread_sessions m ON m.session=x.session AND m.thread=x.thread
      CROSS JOIN threads t ON t.id=m.thread
      LEFT JOIN deliveries d ON d.rowid=(SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=m.session AND d.thread=m.thread  ORDER BY d.rowid DESC LIMIT 1)
    WHERE NOT EXISTS (SELECT 1 FROM latest_thread_rows r WHERE r.session=m.session AND r.has_last=(d.rowid IS NOT NULL)
      AND r.last_delivery=COALESCE(d.rowid,0) AND r.joined_at IS m.joined_at AND r.member_rowid=m.rowid);
  UPDATE latest_thread_updating
    SET (old_valid,old_has,old_last,old_joined,old_member) =
      (SELECT m.rowid IS NOT NULL AND t.id IS NOT NULL,
        (SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=x.session AND d.thread=x.thread  ORDER BY d.rowid DESC LIMIT 1) IS NOT NULL,COALESCE((SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=x.session AND d.thread=x.thread  ORDER BY d.rowid DESC LIMIT 1),0),m.joined_at,m.rowid
        FROM latest_thread_changed x LEFT JOIN thread_sessions m ON m.session=x.session AND m.thread=x.thread
          LEFT JOIN threads t ON t.id=x.thread
        WHERE x.session=latest_thread_updating.session AND x.thread=latest_thread_updating.thread)
    WHERE (session,thread) IN (SELECT session,thread FROM latest_thread_changed);
  DELETE FROM latest_thread_changed;
      END;
CREATE TRIGGER latest_thread_before_change BEFORE UPDATE OF id,surface,channel,thread_ts ON threads
        WHEN OLD.id IS NOT NEW.id OR OLD.surface IS NOT NEW.surface OR OLD.channel IS NOT NEW.channel OR OLD.thread_ts IS NOT NEW.thread_ts
        BEGIN
          DELETE FROM latest_thread_change_ids WHERE op=1;
          INSERT OR IGNORE INTO latest_thread_change_ids SELECT 1,OLD.id UNION SELECT 1,NEW.id
            UNION SELECT 1,(SELECT id FROM threads WHERE surface=NEW.surface AND channel=NEW.channel AND thread_ts=NEW.thread_ts) WHERE (SELECT id FROM threads WHERE surface=NEW.surface AND channel=NEW.channel AND thread_ts=NEW.thread_ts) IS NOT NULL;
        END;
CREATE TRIGGER latest_thread_change AFTER UPDATE OF id,surface,channel,thread_ts ON threads
        WHEN OLD.id IS NOT NEW.id OR OLD.surface IS NOT NEW.surface OR OLD.channel IS NOT NEW.channel OR OLD.thread_ts IS NOT NEW.thread_ts BEGIN
          DELETE FROM latest_thread_changed;
  INSERT INTO latest_thread_changed(session,thread,old_valid,old_has,old_last,old_joined,old_member)
    SELECT k.session,k.thread,m.rowid IS NOT NULL ,
      (SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=k.session AND d.thread=k.thread  ORDER BY d.rowid DESC LIMIT 1) IS NOT NULL,COALESCE((SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=k.session AND d.thread=k.thread  ORDER BY d.rowid DESC LIMIT 1),0),m.joined_at,m.rowid
    FROM (SELECT m.session,m.thread FROM latest_thread_members m WHERE m.thread IN (SELECT id FROM latest_thread_change_ids WHERE op=1)) k LEFT JOIN thread_sessions m ON m.session=k.session AND m.thread=k.thread
      LEFT JOIN threads t ON t.id=k.thread
    WHERE k.session IS NOT NULL AND k.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM latest_thread_scopes s WHERE s.session=k.session);
          DELETE FROM latest_thread_change_ids WHERE op=1;
          DELETE FROM latest_thread_rows WHERE (session,has_last,last_delivery,joined_at,member_rowid) IN
    (SELECT session,old_has,old_last,old_joined,old_member FROM latest_thread_changed WHERE old_valid=1);
  DELETE FROM latest_thread_members WHERE (thread,session) IN
    (SELECT x.thread,x.session FROM latest_thread_changed x WHERE NOT EXISTS
      (SELECT 1 FROM thread_sessions m WHERE m.thread=x.thread AND m.session=x.session));
  INSERT INTO latest_thread_members(thread,session)
    SELECT m.thread,m.session FROM latest_thread_changed x
      CROSS JOIN thread_sessions m ON m.thread=x.thread AND m.session=x.session
    WHERE NOT EXISTS (SELECT 1 FROM latest_thread_members r WHERE r.thread=m.thread AND r.session=m.session);
  INSERT INTO latest_thread_rows(session,has_last,last_delivery,joined_at,member_rowid,thread)
    SELECT m.session,d.rowid IS NOT NULL,COALESCE(d.rowid,0),m.joined_at,m.rowid,m.thread
    FROM latest_thread_changed x CROSS JOIN thread_sessions m ON m.session=x.session AND m.thread=x.thread
      CROSS JOIN threads t ON t.id=m.thread
      LEFT JOIN deliveries d ON d.rowid=(SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=m.session AND d.thread=m.thread  ORDER BY d.rowid DESC LIMIT 1)
    WHERE NOT EXISTS (SELECT 1 FROM latest_thread_rows r WHERE r.session=m.session AND r.has_last=(d.rowid IS NOT NULL)
      AND r.last_delivery=COALESCE(d.rowid,0) AND r.joined_at IS m.joined_at AND r.member_rowid=m.rowid);
  UPDATE latest_thread_updating
    SET (old_valid,old_has,old_last,old_joined,old_member) =
      (SELECT m.rowid IS NOT NULL AND t.id IS NOT NULL,
        (SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=x.session AND d.thread=x.thread  ORDER BY d.rowid DESC LIMIT 1) IS NOT NULL,COALESCE((SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=x.session AND d.thread=x.thread  ORDER BY d.rowid DESC LIMIT 1),0),m.joined_at,m.rowid
        FROM latest_thread_changed x LEFT JOIN thread_sessions m ON m.session=x.session AND m.thread=x.thread
          LEFT JOIN threads t ON t.id=x.thread
        WHERE x.session=latest_thread_updating.session AND x.thread=latest_thread_updating.thread)
    WHERE (session,thread) IN (SELECT session,thread FROM latest_thread_changed);
  DELETE FROM latest_thread_changed;
        END;
CREATE TRIGGER latest_thread_before_drop BEFORE DELETE ON threads
        BEGIN DELETE FROM latest_thread_changed;
  INSERT INTO latest_thread_changed(session,thread,old_valid,old_has,old_last,old_joined,old_member)
    SELECT k.session,k.thread,m.rowid IS NOT NULL AND t.id IS NOT NULL,
      (SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=k.session AND d.thread=k.thread  ORDER BY d.rowid DESC LIMIT 1) IS NOT NULL,COALESCE((SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=k.session AND d.thread=k.thread  ORDER BY d.rowid DESC LIMIT 1),0),m.joined_at,m.rowid
    FROM (SELECT m.session,m.thread FROM latest_thread_members m WHERE m.thread IN (OLD.id)) k LEFT JOIN thread_sessions m ON m.session=k.session AND m.thread=k.thread
      LEFT JOIN threads t ON t.id=k.thread
    WHERE k.session IS NOT NULL AND k.thread IS NOT NULL
      AND EXISTS (SELECT 1 FROM latest_thread_scopes s WHERE s.session=k.session); END;
CREATE TRIGGER latest_thread_drop AFTER DELETE ON threads WHEN EXISTS (SELECT 1 FROM latest_thread_changed LIMIT 1) BEGIN DELETE FROM latest_thread_rows WHERE (session,has_last,last_delivery,joined_at,member_rowid) IN
    (SELECT session,old_has,old_last,old_joined,old_member FROM latest_thread_changed WHERE old_valid=1);
  DELETE FROM latest_thread_members WHERE (thread,session) IN
    (SELECT x.thread,x.session FROM latest_thread_changed x WHERE NOT EXISTS
      (SELECT 1 FROM thread_sessions m WHERE m.thread=x.thread AND m.session=x.session));
  INSERT INTO latest_thread_members(thread,session)
    SELECT m.thread,m.session FROM latest_thread_changed x
      CROSS JOIN thread_sessions m ON m.thread=x.thread AND m.session=x.session
    WHERE NOT EXISTS (SELECT 1 FROM latest_thread_members r WHERE r.thread=m.thread AND r.session=m.session);
  INSERT INTO latest_thread_rows(session,has_last,last_delivery,joined_at,member_rowid,thread)
    SELECT m.session,d.rowid IS NOT NULL,COALESCE(d.rowid,0),m.joined_at,m.rowid,m.thread
    FROM latest_thread_changed x CROSS JOIN thread_sessions m ON m.session=x.session AND m.thread=x.thread
      CROSS JOIN threads t ON t.id=m.thread
      LEFT JOIN deliveries d ON d.rowid=(SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=m.session AND d.thread=m.thread  ORDER BY d.rowid DESC LIMIT 1)
    WHERE NOT EXISTS (SELECT 1 FROM latest_thread_rows r WHERE r.session=m.session AND r.has_last=(d.rowid IS NOT NULL)
      AND r.last_delivery=COALESCE(d.rowid,0) AND r.joined_at IS m.joined_at AND r.member_rowid=m.rowid);
  UPDATE latest_thread_updating
    SET (old_valid,old_has,old_last,old_joined,old_member) =
      (SELECT m.rowid IS NOT NULL AND t.id IS NOT NULL,
        (SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=x.session AND d.thread=x.thread  ORDER BY d.rowid DESC LIMIT 1) IS NOT NULL,COALESCE((SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
  WHERE d.session=x.session AND d.thread=x.thread  ORDER BY d.rowid DESC LIMIT 1),0),m.joined_at,m.rowid
        FROM latest_thread_changed x LEFT JOIN thread_sessions m ON m.session=x.session AND m.thread=x.thread
          LEFT JOIN threads t ON t.id=x.thread
        WHERE x.session=latest_thread_updating.session AND x.thread=latest_thread_updating.thread)
    WHERE (session,thread) IN (SELECT session,thread FROM latest_thread_changed);
  DELETE FROM latest_thread_changed; END;
CREATE TRIGGER latest_thread_session_drop AFTER DELETE ON sessions BEGIN
        DELETE FROM latest_thread_members WHERE (thread,session) IN
          (SELECT thread,session FROM thread_sessions INDEXED BY thread_sessions_session WHERE session=OLD.key);
        DELETE FROM latest_thread_rows WHERE session=OLD.key;
        DELETE FROM latest_thread_changed WHERE session=OLD.key;
        DELETE FROM latest_thread_updating WHERE session=OLD.key;
        DELETE FROM latest_thread_scopes WHERE session=OLD.key;
      END;
CREATE TRIGGER card_post_new_thread AFTER INSERT ON threads
      WHEN NOT EXISTS (SELECT 1 FROM entries WHERE thread=NEW.id LIMIT 1) BEGIN
        INSERT INTO card_post_scopes(thread,last_n,end_n,phase) VALUES(NEW.id,NULL,NULL,2)
        ON CONFLICT(thread) DO NOTHING;
      END;
CREATE TRIGGER card_post_before_insert BEFORE INSERT ON entries WHEN (EXISTS (SELECT 1 FROM card_posts p WHERE p.thread=NEW.thread AND p.n=NEW.n)
  OR EXISTS (SELECT 1 FROM entries e JOIN card_posts p ON p.thread=e.thread AND p.n=e.n WHERE e.rowid=NEW.rowid)
  OR (NEW.ts IS NOT NULL AND EXISTS (SELECT 1 FROM entries e JOIN card_posts p ON p.thread=e.thread AND p.n=e.n
    WHERE e.thread=NEW.thread AND e.ts=NEW.ts))) OR EXISTS (SELECT 1 FROM card_post_changed) BEGIN DELETE FROM card_post_changed;
  INSERT INTO card_post_changed(thread,n)
  SELECT k.thread,k.n FROM (SELECT NEW.thread AS thread,NEW.n AS n UNION SELECT e.thread,e.n FROM entries e WHERE e.thread=NEW.thread AND e.n=NEW.n
  UNION SELECT e.thread,e.n FROM entries e WHERE NEW.ts IS NOT NULL AND e.thread=NEW.thread AND e.ts=NEW.ts
  UNION SELECT e.thread,e.n FROM entries e WHERE e.rowid=NEW.rowid
    ) k
  WHERE EXISTS (SELECT 1 FROM card_post_scopes s WHERE s.thread=k.thread); END;
CREATE TRIGGER card_post_insert AFTER INSERT ON entries WHEN EXISTS (SELECT 1 FROM card_post_changed) BEGIN DELETE FROM card_posts WHERE (thread,n) IN (SELECT thread,n FROM card_post_changed);
  INSERT INTO card_posts(thread,n)
  SELECT e.thread,e.n FROM card_post_changed c CROSS JOIN entries e ON e.thread=c.thread AND e.n=c.n
  WHERE e.kind='message' AND (e.card IS NOT NULL OR e.options IS NOT NULL); DELETE FROM card_post_changed; END;
CREATE TRIGGER card_post_fast_insert AFTER INSERT ON entries WHEN NEW.kind='message' AND (NEW.card IS NOT NULL OR NEW.options IS NOT NULL)
        AND EXISTS (SELECT 1 FROM card_post_scopes WHERE thread=NEW.thread)
        AND NOT EXISTS (SELECT 1 FROM card_post_changed) BEGIN
        INSERT INTO card_posts(thread,n) SELECT NEW.thread,NEW.n
          WHERE NOT EXISTS (SELECT 1 FROM card_posts WHERE thread=NEW.thread AND n=NEW.n);
      END;
CREATE TRIGGER card_post_before_update BEFORE UPDATE OF rowid,_rowid_,oid,thread,n,kind,ts,card,options ON entries
      WHEN ((EXISTS (SELECT 1 FROM card_posts p WHERE p.thread=NEW.thread AND p.n=NEW.n)
  OR EXISTS (SELECT 1 FROM entries e JOIN card_posts p ON p.thread=e.thread AND p.n=e.n WHERE e.rowid=NEW.rowid)
  OR (NEW.ts IS NOT NULL AND EXISTS (SELECT 1 FROM entries e JOIN card_posts p ON p.thread=e.thread AND p.n=e.n
    WHERE e.thread=NEW.thread AND e.ts=NEW.ts))) OR EXISTS (SELECT 1 FROM card_post_changed)) OR (NEW.kind='message' AND (NEW.card IS NOT NULL OR NEW.options IS NOT NULL) AND EXISTS (SELECT 1 FROM card_post_scopes WHERE thread=NEW.thread))
  OR EXISTS (SELECT 1 FROM card_posts WHERE thread=OLD.thread AND n=OLD.n) BEGIN DELETE FROM card_post_changed;
  INSERT INTO card_post_changed(thread,n)
  SELECT k.thread,k.n FROM (SELECT NEW.thread AS thread,NEW.n AS n UNION SELECT e.thread,e.n FROM entries e WHERE e.thread=NEW.thread AND e.n=NEW.n
  UNION SELECT e.thread,e.n FROM entries e WHERE NEW.ts IS NOT NULL AND e.thread=NEW.thread AND e.ts=NEW.ts
  UNION SELECT e.thread,e.n FROM entries e WHERE e.rowid=NEW.rowid
    UNION SELECT OLD.thread,OLD.n) k
  WHERE EXISTS (SELECT 1 FROM card_post_scopes s WHERE s.thread=k.thread); END;
CREATE TRIGGER card_post_update AFTER UPDATE OF rowid,_rowid_,oid,thread,n,kind,ts,card,options ON entries
      WHEN EXISTS (SELECT 1 FROM card_post_changed) BEGIN DELETE FROM card_posts WHERE (thread,n) IN (SELECT thread,n FROM card_post_changed);
  INSERT INTO card_posts(thread,n)
  SELECT e.thread,e.n FROM card_post_changed c CROSS JOIN entries e ON e.thread=c.thread AND e.n=c.n
  WHERE e.kind='message' AND (e.card IS NOT NULL OR e.options IS NOT NULL); DELETE FROM card_post_changed; END;
CREATE TRIGGER card_post_delete AFTER DELETE ON entries
      WHEN OLD.kind='message' AND (OLD.card IS NOT NULL OR OLD.options IS NOT NULL) BEGIN
        DELETE FROM card_posts WHERE thread=OLD.thread AND n=OLD.n;
      END;
CREATE TRIGGER card_post_drop_thread AFTER DELETE ON threads
      WHEN NOT EXISTS (SELECT 1 FROM entries WHERE thread=OLD.id) BEGIN
        DELETE FROM card_post_scopes WHERE thread=OLD.id;
      END;
PRAGMA user_version = 13;
