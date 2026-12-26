CREATE TABLE mesh_relay_tokens (
  hash TEXT PRIMARY KEY, scope TEXT NOT NULL, name TEXT NOT NULL,
  made_by TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE INDEX mesh_relay_tokens_scope ON mesh_relay_tokens(scope, expires);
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
CREATE INDEX sessions_live ON sessions (last_active_at) WHERE archived_at IS NULL;
CREATE INDEX sessions_live_profile ON sessions (profile, key) WHERE archived_at IS NULL;
CREATE INDEX sessions_running ON sessions (key) WHERE running = 1;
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
CREATE INDEX thread_sessions_session ON thread_sessions (session);
CREATE TABLE slack_stops (
  session TEXT NOT NULL,
  connect TEXT NOT NULL,
  channel TEXT NOT NULL,
  thread_ts TEXT NOT NULL,
  event_ts TEXT NOT NULL,
  turn_id TEXT,
  PRIMARY KEY (session, connect, channel, thread_ts)
);
CREATE INDEX threads_at ON threads (channel, thread_ts);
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
  from_bot INTEGER, agent_identity TEXT, change TEXT, notice TEXT, letter TEXT,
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
CREATE UNIQUE INDEX entries_ts ON entries (thread, ts) WHERE ts IS NOT NULL;
CREATE INDEX entries_people_by_n ON entries (thread, n) WHERE author_kind = 'person' AND kind = 'message';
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
CREATE INDEX deferred_files_by_id ON deferred_files (thread, file_id, n, ord);
CREATE INDEX deferred_files_unresolved ON deferred_files (thread, n, ord) WHERE resolved_at IS NULL;
CREATE TABLE downloaded_files (
  scope TEXT NOT NULL,
  file_id TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  path TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (scope, file_id)
);
CREATE INDEX downloaded_files_at ON downloaded_files (at);
CREATE TABLE comma_router_once (
  -- A retry may still be finishing while an expired key is reused. Never reuse its identity.
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  thread INTEGER NOT NULL,
  n INTEGER NOT NULL,
  at INTEGER NOT NULL,
  pending INTEGER NOT NULL
);
CREATE INDEX comma_router_once_age ON comma_router_once (at);
CREATE INDEX comma_router_once_thread ON comma_router_once (thread);
CREATE TABLE comma_router_once_targets (
  id INTEGER NOT NULL,
  position INTEGER NOT NULL,
  session TEXT NOT NULL,
  PRIMARY KEY (id, position)
) WITHOUT ROWID;
CREATE INDEX comma_router_once_target_session ON comma_router_once_targets (session, id);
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
CREATE INDEX deliveries_pending ON deliveries (session) WHERE delivered_at IS NULL;
CREATE INDEX deliveries_session ON deliveries (session, thread);
CREATE INDEX deliveries_taken ON deliveries (session, delivered_at) WHERE delivered_at IS NOT NULL;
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
CREATE INDEX turns_by_session ON turns (session_key, started_at);
CREATE INDEX turns_ended ON turns (ended_at);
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
);
CREATE INDEX jobs_by_session ON jobs (session_key);
CREATE INDEX jobs_state ON jobs (state);
CREATE INDEX jobs_up ON jobs (state, port);
CREATE TABLE job_notices (
  job_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX job_notices_by_job ON job_notices (job_id, at);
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
CREATE INDEX kept_sends_at ON kept_sends(at);
CREATE INDEX kept_sends_thread ON kept_sends(thread, at);
CREATE TABLE kept_writes (viewer TEXT NOT NULL, workspace TEXT NOT NULL, path TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL, status INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (viewer, workspace, path, key));
CREATE INDEX kept_writes_at ON kept_writes(at);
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
CREATE INDEX card_choices_untold ON card_choices (session, at) WHERE told_at IS NULL;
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
CREATE INDEX usage_at ON usage (at);
CREATE INDEX usage_session ON usage (session, at);
CREATE TABLE runtime_sessions (
  session_key TEXT NOT NULL,
  id TEXT NOT NULL,
  profile TEXT,
  at INTEGER NOT NULL,
  runtime TEXT,
  PRIMARY KEY (session_key, id)
);
CREATE INDEX runtime_sessions_by_id ON runtime_sessions (id);
CREATE INDEX sessions_by_runtime_id ON sessions (runtime_session_id) WHERE runtime_session_id IS NOT NULL;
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
CREATE INDEX opened_chats_by_key ON opened_chats (parent_station, parent, key, child_station);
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
CREATE INDEX progress_prefs_by_email ON progress_prefs (ws, email);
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
CREATE INDEX session_creators_by_email ON session_creators (email_lower, sub) WHERE email_lower IS NOT NULL;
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
CREATE INDEX project_rename_events_ws_seq ON project_rename_events (workspace, seq);
CREATE INDEX project_rename_events_ws_at ON project_rename_events (workspace, renamed_at);
CREATE UNIQUE INDEX project_rename_events_ws_op ON project_rename_events (workspace, op_key) WHERE op_key IS NOT NULL;
CREATE UNIQUE INDEX project_rename_events_ws_opid ON project_rename_events (workspace, op_id) WHERE op_id IS NOT NULL;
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
CREATE INDEX profile_spent_until ON profile_spent(until_at);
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
CREATE INDEX sessions_by_connect ON sessions (connect, ws);
CREATE INDEX sessions_ws ON sessions (key, ws);
CREATE INDEX sessions_of_ws ON sessions (COALESCE(ws, ''), key);
CREATE INDEX entries_login_cards ON entries (thread, n) WHERE card LIKE '%"login"%';
CREATE TABLE login_card_keys(login TEXT NOT NULL,thread INTEGER NOT NULL,n INTEGER NOT NULL,entry_rowid INTEGER NOT NULL,ts TEXT,
  PRIMARY KEY(login,thread,n)) WITHOUT ROWID;
CREATE INDEX login_card_keys_by_entry ON login_card_keys(thread,n,login);
CREATE INDEX login_card_keys_by_rowid ON login_card_keys(entry_rowid,login);
CREATE INDEX login_card_keys_by_ts ON login_card_keys(thread,ts,login) WHERE ts IS NOT NULL;
CREATE TABLE login_card_meta(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL,scanned INTEGER NOT NULL,
        end_thread INTEGER,end_n INTEGER,cursor_thread INTEGER,cursor_n INTEGER,offset INTEGER) WITHOUT ROWID;
CREATE INDEX entries_options ON entries (thread, n) WHERE options IS NOT NULL;
CREATE INDEX entries_cards ON entries (thread, n) WHERE card IS NOT NULL;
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
CREATE INDEX sessions_conv ON sessions (conv, key);
CREATE INDEX sessions_conv_todo ON sessions (key) WHERE scope = 'thread' AND conv IS NULL;
CREATE INDEX sessions_conv_grouped ON sessions (conv, key) WHERE conv IS NOT NULL AND conv != key;
CREATE INDEX deferred_files_by_upload_name ON deferred_files (upload_name);
CREATE INDEX deferred_files_by_file_id ON deferred_files (file_id);
CREATE INDEX entries_edits ON entries (thread, target, n) WHERE target IS NOT NULL;
CREATE INDEX entries_letters ON entries (thread, n) WHERE letter IS NOT NULL;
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
CREATE INDEX letter_deliveries_pending ON letter_deliveries (session) WHERE delivered_at IS NULL;
CREATE INDEX entries_said ON entries (thread, n, author_kind, author, letter) WHERE kind = 'message' AND letter IS NULL;
CREATE TABLE thread_state (
  thread INTEGER PRIMARY KEY,
  last_n INTEGER NOT NULL,
  said_n INTEGER,
  person_n INTEGER,
  letters INTEGER NOT NULL
);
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
CREATE INDEX threads_project ON threads (project, id) WHERE project IS NOT NULL AND project != '';
CREATE INDEX threads_tags ON threads (id) WHERE tags IS NOT NULL;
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
CREATE INDEX open_proposals_thread_n ON open_proposals (thread, n);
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
CREATE INDEX active_thread_index_project
    ON active_thread_index (ws, project, thread)
    WHERE project IS NOT NULL;
CREATE INDEX active_thread_index_thread
    ON active_thread_index (thread, ws);
CREATE TABLE active_thread_tags (
    ws TEXT NOT NULL,
    tag TEXT NOT NULL,
    thread INTEGER NOT NULL,
    PRIMARY KEY (ws, tag, thread)
  );
CREATE INDEX active_thread_tags_thread
    ON active_thread_tags (ws, thread);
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
CREATE INDEX threads_home ON threads (home) WHERE home IS NOT NULL;
CREATE INDEX threads_own ON threads (surface) WHERE home IS NULL AND hidden_at IS NULL;
CREATE TABLE usage_compactions (
  at INTEGER NOT NULL,
  model TEXT NOT NULL,
  point INTEGER NOT NULL
);
CREATE INDEX usage_compactions_at ON usage_compactions (at);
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
CREATE TABLE card_outcomes (
  thread INTEGER NOT NULL,
  n INTEGER NOT NULL,
  author TEXT NOT NULL,
  labels TEXT NOT NULL,
  answered INTEGER NOT NULL,
  said INTEGER NOT NULL,
  PRIMARY KEY (thread, n)
) WITHOUT ROWID;
INSERT INTO login_card_meta (id, version, scanned, end_thread, end_n, cursor_thread, cursor_n, offset) VALUES (1, 1, 1, NULL, NULL, NULL, NULL, NULL);
INSERT INTO pending_cards_from (id, entry) VALUES (1, 0);
INSERT INTO _project_index_meta (key, val) VALUES ('active_idx_v1', '1');
INSERT INTO _project_index_meta (key, val) VALUES ('open_proposals_v2', '1');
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
CREATE TRIGGER thread_state_add AFTER INSERT ON entries BEGIN
  INSERT INTO thread_state (thread, last_n, said_n, person_n, letters) VALUES (NEW.thread, NEW.n,
      CASE WHEN NEW.kind = 'message' AND NEW.letter IS NULL THEN NEW.n END,
      CASE WHEN NEW.kind = 'message' AND NEW.author_kind = 'person' THEN NEW.n END,
      CASE WHEN NEW.kind = 'message' AND NEW.letter IS NOT NULL THEN 1 ELSE 0 END)
  ON CONFLICT (thread) DO UPDATE SET
    last_n = MAX(last_n, excluded.last_n),
    said_n = CASE WHEN excluded.said_n IS NULL THEN said_n WHEN said_n IS NULL THEN excluded.said_n ELSE MAX(said_n, excluded.said_n) END,
    person_n = CASE WHEN excluded.person_n IS NULL THEN person_n WHEN person_n IS NULL THEN excluded.person_n ELSE MIN(person_n, excluded.person_n) END,
    letters = letters + excluded.letters;
  INSERT INTO thread_people SELECT NEW.thread, NEW.author, NEW.n WHERE NEW.kind = 'message' AND NEW.author_kind = 'person'
  ON CONFLICT (thread, author) DO UPDATE SET first_n = MIN(first_n, excluded.first_n);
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
CREATE TRIGGER sessions_original_runtime AFTER UPDATE OF runtime ON sessions
    WHEN OLD.runtime IS NOT NEW.runtime AND OLD.original_runtime IS NULL AND NEW.original_runtime IS NULL BEGIN
      UPDATE sessions SET original_runtime = OLD.runtime WHERE key = NEW.key AND original_runtime IS NULL;
    END;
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
CREATE TRIGGER usage_compactions_add AFTER INSERT ON usage WHEN NEW.subagent = 0 AND NEW.model IS NOT NULL BEGIN
  INSERT INTO usage_compactions
    SELECT NEW.at, NEW.model, p.context FROM (
      SELECT b.context, b.profile, b.model FROM usage b
      WHERE b.session = NEW.session AND b.subagent = 0 AND b.at < NEW.at ORDER BY b.at DESC LIMIT 1) p
    WHERE p.context >= 50000 AND NEW.context * 2 < p.context AND p.profile IS NEW.profile AND p.model IS NEW.model;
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
PRAGMA user_version = 13;
