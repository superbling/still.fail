// What a member asks of a session's run over the member door (api/routes/hub.ts, sessions/hub.ts): its turn under way
// stopped as `-stop` stops it (ended as stopped, never failed, its chat told so, what it had yet to take let go), its
// idle process ended, the session archived and answered with its summary. Under scripts/native.ts run (mesh runner), as
// drive-members.test.ts.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { loadAddon } from "../../../../station/test/support/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

/// A PATH whose Claude Code starts a turn and works on it until it is asked to interrupt it (claude.ts
/// `interruptRequest`), the turn then ending with an error result, as Claude Code ends one.
function slowClaude(): string {
  const dir = binOf("slow");
  writeFileSync(join(dir, "claude"), `#!/bin/sh
sid=""
while [ $# -gt 0 ]; do case "$1" in --session-id|--resume) sid="$2"; shift ;; esac; shift; done
while IFS= read -r line; do
  case "$line" in
    *'"subtype":"interrupt"'*)
      printf 'interrupted\\n' >> "$FAKE_OUT/interrupted"
      printf '%s\\n' '{"type":"result","subtype":"error_during_execution","is_error":true,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'"}' ;;
    *'"type":"user"'*)
      printf '%s\\n' '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
      printf 'working\\n' >> "$FAKE_OUT/working" ;;
  esac
done
`);
  chmodSync(join(dir, "claude"), 0o755);
  return dir;
}

// Each case owns its station, data, grant keys, fake bin directory and loopback ports.
describe("hub actions", { concurrency: 2 }, () => {
test("a member stops a session's turn under way, ends its idle process and archives it", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en", maxNudges: 0,
    profiles: [
      { id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
      { id: "q", name: "q", runtime: "claude", home: "homes/q", access: { kind: "anthropic-api", key: "sk-ant-fixture-key-2" }, models: ["claude-opus-5-5"] },
    ],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const out = fresh("out");
  const station = await launch(a.data, a.app, { PATH: slowClaude(), FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_DEV: "1" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const member = (await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "member"))).conn;
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(member, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const db = () => new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const one = <T>(sql: string, ...args: (string | number)[]): T | undefined => {
      const d = db();
      try { return d.prepare(sql).get(...args) as T | undefined; } finally { d.close(); }
    };

    assert.equal((await ask("POST", "/sessions/nope/stop")).status, 404);
    const made = await ask("POST", "/sessions", { runtime: "claude", profile: "p", title: "Stopped chat" });
    assert.equal(made.status, 200, made.text);
    const key = made.json.key as string;
    const thread = made.json.thread.id as number;
    const sent = await ask("POST", `/threads/${thread}/messages`, { text: "work on it" });
    assert.equal(sent.status, 200, sent.text);
    await given("the turn under way", () => one<{ running: number }>("SELECT running FROM sessions WHERE key = ?", key)?.running === 1 && one<{ n: number }>("SELECT COUNT(*) AS n FROM turns WHERE session_key = ? AND ended_at IS NULL", key)?.n === 1 && one<{ n: number }>("SELECT COUNT(*) AS n FROM deliveries WHERE session = ? AND delivered_at IS NOT NULL", key)?.n === 1 && existsSync(join(out, "working")), station.err);
    // (another message meanwhile waits for the turn: a stop lets it go too)
    assert.equal((await ask("POST", `/threads/${thread}/messages`, { text: "and this" })).status, 200);

    assert.deepEqual((await ask("POST", `/sessions/${encodeURIComponent(key)}/stop`)).json, { ok: true });
    await given("ended as stopped", () => one<{ outcome: string }>("SELECT outcome FROM turns WHERE session_key = ? ORDER BY started_at DESC, rowid DESC LIMIT 1", key)?.outcome === "aborted", station.err);
    assert.ok(existsSync(join(out, "interrupted")), "Claude Code was asked to interrupt its turn");
    await given("idle", () => one<{ running: number }>("SELECT running FROM sessions WHERE key = ?", key)?.running === 0, station.err);
    const notices = (() => { const d = db(); try { return d.prepare("SELECT text, notice FROM entries WHERE thread = ? AND author_kind = 'station' ORDER BY n").all(thread) as { text: string; notice: string | null }[]; } finally { d.close(); } })();
    assert.equal(notices.filter((n) => n.notice !== null && JSON.parse(n.notice).key === "station.notice.stopped").length, 1, JSON.stringify(notices));
    assert.ok(!notices.some((n) => n.text.startsWith("⚠️")), "no failure said: " + JSON.stringify(notices));
    assert.equal(one<{ n: number }>("SELECT COUNT(*) AS n FROM deliveries WHERE session = ? AND delivered_at IS NULL", key)?.n, 0, "what it had yet to take let go");
    assert.equal(one<{ n: number }>("SELECT COUNT(*) AS n FROM turns WHERE session_key = ? AND ended_at IS NULL", key)?.n, 0, "no turn started after the stop");

    // Stopped again while idle with nothing waiting: nothing more said.
    assert.equal((await ask("POST", `/sessions/${encodeURIComponent(key)}/stop`)).status, 200);
    assert.equal(one<{ n: number }>("SELECT COUNT(*) AS n FROM entries WHERE thread = ? AND author_kind = 'station' AND notice LIKE '%station.notice.stopped%'", thread)?.n, 1);

    // A retry waiting after an overloaded turn (its notice: thread and entry) let go by its notice's press; a stale
    // notice changes nothing.
    const write = (sql: string, ...args: (string | number | null)[]) => {
      const w = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      try { w.prepare(sql).run(...args); } finally { w.close(); }
    };
    const noticeN = (one<{ n: number }>("SELECT MAX(n) AS n FROM entries WHERE thread = ?", thread)?.n ?? 0) + 100;
    write("INSERT INTO entries (thread, n, ts, kind, author_kind, author, text, at) VALUES (?, ?, ?, 'message', 'station', 'station', '⚠️ overloaded', ?)", thread, noticeN, `ts-${noticeN}`, Date.now());
    const retryAt = Date.now();
    write("INSERT INTO turns (id, session_key, kind, started_at, ended_at, outcome, detail, declared, wait_seconds, thread, about_thread, about_n) VALUES ('t-retry', ?, 'message', ?, ?, 'failed', 'overloaded: busy', 'waiting', 600, ?, ?, ?)", key, retryAt, retryAt, thread, thread, noticeN);
    assert.equal((await ask("POST", `/sessions/${encodeURIComponent(key)}/cancel-retry`, { thread, seq: 0 })).status, 400);
    assert.deepEqual((await ask("POST", `/sessions/${encodeURIComponent(key)}/cancel-retry`, { thread, seq: noticeN + 9 })).json, { ok: true });
    assert.equal(one<{ outcome: string }>("SELECT outcome FROM turns WHERE id = 't-retry'")?.outcome, "failed", "a stale notice changes nothing");
    assert.deepEqual((await ask("POST", `/sessions/${encodeURIComponent(key)}/cancel-retry`, { thread, seq: noticeN })).json, { ok: true });
    assert.equal(one<{ outcome: string }>("SELECT outcome FROM turns WHERE id = 't-retry'")?.outcome, "aborted", "its retry let go");
    assert.equal(one<{ n: number }>("SELECT COUNT(*) AS n FROM entries WHERE thread = ? AND notice LIKE '%station.notice.retryCanceled%'", thread)?.n, 1, "said in its chat");

    // A failure whose allowance showed a limit moved to another account by its notice's press, going on there.
    const limitN = noticeN + 100;
    write("INSERT INTO entries (thread, n, ts, kind, author_kind, author, text, at) VALUES (?, ?, ?, 'message', 'station', 'station', '⚠️ limit', ?)", thread, limitN, `ts-${limitN}`, Date.now());
    const limitAt = Date.now();
    write("INSERT INTO turns (id, session_key, kind, started_at, ended_at, outcome, detail, thread, about_thread, about_n) VALUES ('t-limit', ?, 'message', ?, ?, 'failed', 'limit:: usage limit reached', ?, ?, ?)", key, limitAt, limitAt, thread, thread, limitN);
    assert.equal(one<{ profile: string }>("SELECT profile FROM sessions WHERE key = ?", key)?.profile, "p");
    assert.deepEqual((await ask("POST", `/sessions/${encodeURIComponent(key)}/reassign`, { thread, seq: limitN })).json, { ok: true });
    assert.equal(one<{ profile: string }>("SELECT profile FROM sessions WHERE key = ?", key)?.profile, "p", "kept to the account it was opened on");
    assert.equal(one<{ n: number }>("SELECT COUNT(*) AS n FROM entries WHERE thread = ? AND notice LIKE '%station.notice.reassignPinned%'", thread)?.n, 1, "told it is kept to its account");
    // (left to the station: moved)
    write("UPDATE sessions SET profile_pinned = 0, profiles = NULL WHERE key = ?", key);
    const again = limitN + 100;
    write("INSERT INTO entries (thread, n, ts, kind, author_kind, author, text, at) VALUES (?, ?, ?, 'message', 'station', 'station', '⚠️ limit', ?)", thread, again, `ts-${again}`, Date.now());
    const limit2At = Date.now();
    write("INSERT INTO turns (id, session_key, kind, started_at, ended_at, outcome, detail, thread, about_thread, about_n) VALUES ('t-limit2', ?, 'message', ?, ?, 'failed', 'limit:: usage limit reached', ?, ?, ?)", key, limit2At, limit2At, thread, thread, again);
    assert.deepEqual((await ask("POST", `/sessions/${encodeURIComponent(key)}/reassign`, { thread, seq: again })).json, { ok: true });
    assert.equal(one<{ profile: string }>("SELECT profile FROM sessions WHERE key = ?", key)?.profile, "q", "moved to the other account");
    await given("going on there", () => one<{ kind: string }>("SELECT kind FROM turns WHERE session_key = ? ORDER BY started_at DESC, rowid DESC LIMIT 1", key)?.kind === "resume", station.err);
    assert.deepEqual((await ask("POST", `/sessions/${encodeURIComponent(key)}/stop`)).json, { ok: true });
    await given("stopped again", () => one<{ running: number }>("SELECT running FROM sessions WHERE key = ?", key)?.running === 0, station.err);

    // Its jobs that are over taken off its record (清掉已结束的), one still running kept.
    write("INSERT INTO jobs (id, session_key, name, command, cwd, token, state, started_at, log) VALUES ('j-done', ?, 'build', 'true', '/tmp', 'tok-done', 'exited', ?, '/tmp/none.log'), ('j-up', ?, 'serve', 'true', '/tmp', 'tok-up', 'running', ?, '/tmp/none2.log')", key, Date.now(), key, Date.now());
    assert.deepEqual((await ask("DELETE", `/sessions/${encodeURIComponent(key)}/jobs`)).json, { removed: ["j-done"] });
    assert.deepEqual((() => { const d = db(); try { return d.prepare("SELECT id FROM jobs WHERE session_key = ?").all(key).map((r: any) => r.id); } finally { d.close(); } })(), ["j-up"]);
    assert.equal((await ask("DELETE", "/sessions/nope/jobs")).status, 404);

    // Chats on the pages: a session's own chat made once (its conversation's), another session brought into a chat,
    // any other action of a chat none, and a development station's inject its managers' alone.
    const other = await ask("POST", "/sessions", { runtime: "claude", profile: "p", title: "Other chat" });
    const own = await ask("POST", "/threads", { session: key, title: "ignored: it has its own" });
    assert.equal(own.status, 200, own.text);
    assert.equal(own.json.id ?? own.json.thread?.id, thread, "the conversation's own chat, not another");
    assert.equal((await ask("POST", "/threads", { session: "nope" })).status, 404);
    assert.equal((await ask("POST", `/threads/${thread}/sessions`, { session: "nope" })).status, 404);
    const joined = await ask("POST", `/threads/${thread}/sessions`, { session: other.json.key });
    assert.equal(joined.status, 200, joined.text);
    assert.deepEqual((() => { const d = db(); try { return d.prepare("SELECT session FROM thread_sessions WHERE thread = ? AND left_at IS NULL ORDER BY rowid").all(thread).map((r: any) => r.session); } finally { d.close(); } })(), [key, other.json.key]);
    assert.equal((await ask("POST", `/threads/${thread}/sessions`, { session: other.json.key })).status, 200, "in it already: as it was");
    const none = await ask("GET", `/threads/${thread}/bogus`);
    assert.equal(none.status, 404);
    assert.equal(none.json.error, `no route GET /threads/${thread}/bogus`);
    const inject = await ask("POST", "/dev/inject", { connect: "x", channel: "c", ts: "1.0", text: "hi" });
    assert.equal(inject.status, 404, "a member who does not manage the station finds no such route");
    assert.equal(inject.json.error, "no route POST /dev/inject");

    assert.deepEqual((await ask("POST", `/sessions/${encodeURIComponent(key)}/evict`)).json, { ok: true });
    const archived = await ask("POST", `/sessions/${encodeURIComponent(key)}/archive`);
    assert.equal(archived.status, 200, archived.text);
    assert.equal(archived.json.key, key, "answered with its summary");
    assert.ok(one<{ archived_at: number | null }>("SELECT archived_at FROM sessions WHERE key = ?", key)?.archived_at != null);
    assert.equal((await ask("POST", "/sessions/nope/archive")).status, 404);
  } finally {
    ep.close();
  }
});

test("sessions a restart cut off are offered to be taken up again or let be, of the viewer's workspace", { skip, timeout: 90000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en", maxNudges: 0, resumeAfterCrash: false,
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }] };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const env = { PATH: slowClaude(), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  let station = await launch(a.data, a.app, env);
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const eps = [await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" }), await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" })];
  try {
    const open = async () => {
      const port = await given("mesh listening", () => station.meshPort(), station.err);
      await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
      return {
        home: (await openAdminConn(eps[0]!, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", eps[0]!.id(), "member"))).conn,
        joined: (await openAdminConn(eps[1]!, a.id, `127.0.0.1:${port}`, signMemberJwt("w2", eps[1]!.id(), "member"))).conn,
      };
    };
    const askOn = (conn: any) => async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(conn, method, path, { "content-type": "application/json", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      return { status: r.status, json: JSON.parse(r.body.toString("utf8") || "null") };
    };
    const one = <T>(sql: string, ...args: (string | number)[]): T | undefined => {
      const d = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
      try { return d.prepare(sql).get(...args) as T | undefined; } finally { d.close(); }
    };
    let conns = await open();
    let ask = askOn(conns.home);
    const keys: string[] = [];
    for (const title of ["first", "second"]) {
      const made = await ask("POST", "/sessions", { runtime: "claude", profile: "p", title });
      assert.equal(made.status, 200);
      keys.push(made.json.key);
      assert.equal((await ask("POST", `/threads/${made.json.thread.id}/messages`, { text: "go" })).status, 200);
    }
    for (const key of keys) await given("under way", () => one<{ running: number }>("SELECT running FROM sessions WHERE key = ?", key)?.running === 1, station.err);
    // (each message taken by its turn: none left to start another as the station comes back)
    await given("taken", () => one<{ n: number }>("SELECT COUNT(*) AS n FROM deliveries WHERE delivered_at IS NULL")?.n === 0, station.err);
    // (the station and its agents' runners gone at once: nothing to take the turns up from)
    await station.kill();
    for (const f of readdirSync(join(a.data, "run", "runners")).filter((f) => f.endsWith(".json"))) {
      const pid = readJson(join(a.data, "run", "runners", f))?.pid;
      if (typeof pid === "number") try { process.kill(pid, "SIGKILL"); } catch {}
    }
    // (and what they left: a station finds no runner to follow the turns on)
    rmSync(join(a.data, "run", "runners"), { recursive: true, force: true });
    station = await launch(a.data, a.app, env);
    conns = await open();
    ask = askOn(conns.home);
    await given("cut off", () => keys.every((k) => one<{ outcome: string }>("SELECT outcome FROM turns WHERE session_key = ? ORDER BY started_at DESC LIMIT 1", k)?.outcome === "aborted"), station.err);
    const overview = (await ask("GET", "/overview")).json;
    assert.equal(overview.interrupted?.count, 2, JSON.stringify(overview.interrupted));
    assert.deepEqual(new Set(overview.interrupted.items.map((i: any) => i.key)), new Set(keys));
    assert.equal((await askOn(conns.joined)("GET", "/overview")).json.interrupted, undefined, "another workspace's are none of theirs");
    // (all of them, as their card reads them open: the overview's order, another workspace's none)
    const all = (await ask("GET", "/interrupted")).json;
    assert.equal(all.count, 2);
    assert.deepEqual(all.items.map((i: any) => i.key), overview.interrupted.items.map((i: any) => i.key));
    assert.deepEqual((await askOn(conns.joined)("GET", "/interrupted")).json, { count: 0, items: [] });
    assert.deepEqual((await askOn(conns.joined)("POST", "/sessions/dismiss-interrupted", {})).json, { ok: true, dismissed: 0 });
    // (one that can no longer be taken up is still its workspace's: another's members neither let it go nor count it)
    assert.equal((await ask("POST", `/sessions/${keys[0]}/archive`)).status, 200);
    assert.deepEqual((await askOn(conns.joined)("POST", "/sessions/dismiss-interrupted", { keys: [keys[0]] })).json, { ok: true, dismissed: 0 });
    assert.deepEqual((await ask("POST", "/sessions/dismiss-interrupted", { keys: [keys[0]] })).json, { ok: true, dismissed: 1 });
    assert.deepEqual((await ask("POST", "/sessions/resume-interrupted", {})).json, { ok: true, resumed: 1 });
    await given("taken up again", () => one<{ kind: string; ended_at: number | null }>("SELECT kind, ended_at FROM turns WHERE session_key = ? ORDER BY started_at DESC LIMIT 1", keys[1]!)?.kind === "resume", station.err);
    assert.equal(one<{ kind: string }>("SELECT kind FROM turns WHERE session_key = ? ORDER BY started_at DESC LIMIT 1", keys[0]!)?.kind, "message", "the one let be stays as it was");
    assert.equal((await ask("GET", "/overview")).json.interrupted, undefined, "none left to offer");
  } finally {
    for (const e of eps) e.close();
  }
});

/// A PATH whose Claude Code says when it starts (`new` or `resume` and the id), keeps each prompt it is given, and
/// ends each turn at once.
function keepingClaude(): string {
  const dir = binOf("keep");
  writeFileSync(join(dir, "claude"), `#!/bin/sh
mode=new; case " $* " in *" --resume "*) mode=resume ;; esac
sid=""; cfg=""; listed=0
while [ $# -gt 0 ]; do case "$1" in --session-id|--resume) sid="$2"; shift ;; --mcp-config) cfg="$2"; shift ;; esac; shift; done
url=$(printf '%s' "$cfg" | /usr/bin/sed -n 's/.*"stillfail":{[^}]*"url":"\\([^"]*\\)".*/\\1/p')
[ -z "$url" ] && [ -f "$cfg" ] && url=$(/usr/bin/sed -n 's/.*"stillfail":{[^}]*"url":"\\([^"]*\\)".*/\\1/p' "$cfg")
printf '%s %s\\n' "$mode" "$sid" >> "$FAKE_OUT/started"
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  if [ "$listed" = "0" ] && [ -n "$url" ] && [ -n "$STILLFAIL_MCP_TOKEN" ]; then
    listed=1
    /usr/bin/curl -s -X POST "$url" -H 'content-type: application/json' -H "authorization: Bearer $STILLFAIL_MCP_TOKEN" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' >/dev/null 2>&1 || true
  fi
  printf '%s\\n' "$line" >> "$FAKE_OUT/prompts"
  printf '%s\\n' '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
  printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":""}'
done
`);
  chmodSync(join(dir, "claude"), 0o755);
  return dir;
}

test("a session's process started ahead of a message, and its context cleared to a new conversation told so", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en", maxNudges: 0,
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const out = fresh("out");
  const station = await launch(a.data, a.app, { PATH: keepingClaude(), FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const member = (await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "member"))).conn;
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(member, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      return { status: r.status, json: JSON.parse(r.body.toString("utf8") || "null") };
    };
    const one = <T>(sql: string, ...args: (string | number)[]): T | undefined => {
      const d = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
      try { return d.prepare(sql).get(...args) as T | undefined; } finally { d.close(); }
    };
    const lines = (f: string) => (existsSync(join(out, f)) ? readFileSync(join(out, f), "utf8").split("\n").filter((l) => l !== "") : []);
    // (a run with a session, not the CLI's checks of its sign-in)
    const starts = () => lines("started").filter((l) => l.split(" ")[1] !== "");
    const made = await ask("POST", "/sessions", { runtime: "claude", profile: "p", title: "Warm chat" });
    const key = made.json.key as string;
    const thread = made.json.thread.id as number;
    const turns = () => one<{ n: number }>("SELECT COUNT(*) AS n FROM turns WHERE session_key = ? AND ended_at IS NOT NULL", key)?.n ?? 0;

    // Warmed: its process started with no turn; the first message goes to it, not to another.
    assert.equal((await ask("POST", "/sessions/nope/warm")).status, 404);
    const warmed = await ask("POST", `/sessions/${encodeURIComponent(key)}/warm`);
    assert.equal(warmed.status, 202);
    await given("started ahead", () => starts().length === 1, station.err);
    assert.equal(one<{ n: number }>("SELECT COUNT(*) AS n FROM turns WHERE session_key = ?", key)?.n, 0, "no turn for it");
    assert.equal((await ask("POST", `/sessions/${encodeURIComponent(key)}/warm`)).status, 202, "warm already: as it is");
    assert.equal((await ask("POST", `/threads/${thread}/messages`, { text: "first" })).status, 200);
    await given("the first turn done", () => turns() === 1, station.err);
    assert.equal(starts().length, 1, "the process started ahead took it");
    await given("its conversation kept", () => (one<{ id: string | null }>("SELECT runtime_session_id AS id FROM sessions WHERE key = ?", key)?.id ?? "") !== "", station.err);
    const left = one<{ id: string }>("SELECT runtime_session_id AS id FROM sessions WHERE key = ?", key)!.id;

    // Cleared: a new conversation, told to read the chat back; refused when there is none to clear.
    assert.deepEqual((await ask("POST", `/sessions/${encodeURIComponent(key)}/clear`, {})).json, { ok: true });
    assert.equal(one<{ id: string | null }>("SELECT runtime_session_id AS id FROM sessions WHERE key = ?", key)?.id ?? null, null);
    assert.equal(one<{ n: number }>("SELECT COUNT(*) AS n FROM runtime_sessions WHERE session_key = ? AND id = ?", key, left)?.n, 1, "kept as one it ran in");
    assert.equal(one<{ n: number }>("SELECT COUNT(*) AS n FROM entries WHERE thread = ? AND notice LIKE '%station.notice.cleared%'", thread)?.n, 1, "said in its chat");
    const empty = await ask("POST", `/sessions/${encodeURIComponent(key)}/clear`, {});
    assert.equal(empty.status, 409, "nothing left to clear");
    assert.equal((await ask("POST", `/threads/${thread}/messages`, { text: "second" })).status, 200);
    await given("the next turn done", () => turns() === 2, station.err);
    const prompts = lines("prompts");
    assert.ok(prompts[prompts.length - 1]!.includes("People cleared your context"), prompts[prompts.length - 1]);
    assert.ok(!prompts[0]!.includes("People cleared your context"), "the first was told nothing of it");
    assert.equal(starts().at(-1)!.split(" ")[0], "new", "a new conversation, not the one it left");

    // A chat an app makes for its first message (`clientKey`) starts its process at once, once however often it is
    // asked; one made otherwise starts none.
    const before = starts().length;
    assert.equal((await ask("POST", "/sessions", { runtime: "claude", profile: "p", title: "Waits" })).status, 200);
    const forFirst = { runtime: "claude", profile: "p", title: "First message", clientKey: "new:first-message" };
    const first = await ask("POST", "/sessions", forFirst);
    assert.equal(first.status, 200);
    await given("started for its first message", () => starts().length > before, station.err);
    assert.equal((await ask("POST", "/sessions", forFirst)).json.key, first.json.key);
    assert.equal((await ask("POST", `/threads/${first.json.thread.id}/messages`, { text: "third" })).status, 200);
    await given("the first message's turn done", () => (one<{ n: number }>("SELECT COUNT(*) AS n FROM turns WHERE session_key = ? AND ended_at IS NOT NULL", first.json.key)?.n ?? 0) === 1, station.err);
    assert.equal(starts().length, before + 1, "its process took it, and the chat made otherwise has none");
  } finally {
    ep.close();
  }
});

test("a Claude TUI session (POST /sessions tui:true) runs a full turn end-to-end through the native claude-tui PTY bridge", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en", maxNudges: 0,
    profiles: [
      { id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
    ],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const out = fresh("tui-out");
  const dumpPath = join(out, "tui-dump");
  const fakeClaude = resolve(fileURLToPath(new URL("../../../../station/test/fake/claude.mjs", import.meta.url)));
  const binDir = binOf("tui-claude");
  writeFileSync(join(binDir, "claude"), `#!/bin/sh\nexport FAKE_DUMP=${JSON.stringify(dumpPath)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeClaude)} "$@"\n`);
  chmodSync(join(binDir, "claude"), 0o755);
  const station = await launch(a.data, a.app, { PATH: binDir, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_DEV: "1" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const member = (await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "member"))).conn;
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(member, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const db = () => new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const one = <T>(sql: string, ...args: (string | number)[]): T | undefined => {
      const d = db();
      try { return d.prepare(sql).get(...args) as T | undefined; } finally { d.close(); }
    };

    const made = await ask("POST", "/sessions", { runtime: "claude", profile: "p", title: "TUI chat", tui: true });
    assert.equal(made.status, 200, made.text);
    const key = made.json.key as string;
    const thread = made.json.thread.id as number;
    assert.equal(one<{ tui: number }>("SELECT tui FROM sessions WHERE key = ?", key)?.tui, 1, "sessions.tui persisted as 1");

    const sent = await ask("POST", `/threads/${thread}/messages`, { text: "hello from pion tui" });
    assert.equal(sent.status, 200, sent.text);
    await given("TUI turn completed", () => one<{ outcome: string }>("SELECT outcome FROM turns WHERE session_key = ? ORDER BY started_at DESC, rowid DESC LIMIT 1", key)?.outcome === "completed", station.err);
    await given("TUI session idle", () => one<{ running: number }>("SELECT running FROM sessions WHERE key = ?", key)?.running === 0, station.err);
    assert.ok(existsSync(dumpPath), "fake claude launched under TUI bridge");
    const launched = JSON.parse(readFileSync(dumpPath, "utf8").trim().split("\n")[0]!);
    assert.ok(!launched.argv.includes("-p"), "TUI launch omits -p flag: " + JSON.stringify(launched.argv));
    assert.ok(existsSync(dumpPath + ".prompt"), "fake claude-tui received prompt over PTY");
    assert.ok(readFileSync(dumpPath + ".prompt", "utf8").includes("hello from pion tui"), "PTY prompt carried user message");
  } finally {
    ep.close();
  }
});
});
