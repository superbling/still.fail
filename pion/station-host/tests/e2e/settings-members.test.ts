// The station's settings as members change them over the member door (api/routes/workspace-settings.ts, progress.ts,
// network.ts, agent-env.ts, context.ts, diagnostics.ts, search.ts, tools.ts), as a Node station answers: kept where Node
// keeps them (the store's own tables, config.json), refused to whoever may not change them, the overview saying them
// after. Under scripts/native.ts run (mesh runner), as drive-members.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { loadAddon } from "../../../../station/test/support/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("members' settings and chat marks over the member door: kept where Node keeps them, managers alone, the overview saying them", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en", network: { other: 1 },
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id()));
    const member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "user-kai", email: "Kai@Example.com" }));
    const joined = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner"));
    assert.ok(owner.helloReply.ok && member.helloReply.ok && joined.helloReply.ok);
    const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const config = () => JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
    const db = () => new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });

    // Workspace settings: read by any member, changed by its owners and admins, the newer kept, each workspace its own.
    assert.deepEqual((await ask(member, "GET", "/workspace-settings")).json, { workspaceSettings: null });
    assert.equal((await ask(member, "PUT", "/workspace-settings", { workspaceSettings: { agyFileInput: true, rev: 1, at: 1 } })).status, 403);
    const bad = await ask(owner, "PUT", "/workspace-settings", { workspaceSettings: { agyFileInput: "yes", rev: 1, at: 1 } });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, "workspaceSettings: agyFileInput is a boolean");
    const put = await ask(owner, "PUT", "/workspace-settings", { workspaceSettings: { at: 9, rev: 2, agyFileInput: true } });
    assert.equal(put.text, '{"workspaceSettings":{"agyFileInput":true,"rev":2,"at":9}}');
    assert.equal((await ask(owner, "PUT", "/workspace-settings", { workspaceSettings: { agyFileInput: false, rev: 1, at: 99 } })).json.workspaceSettings.rev, 2, "an older one does not win");
    assert.deepEqual((await ask(member, "GET", "/workspace-settings")).json.workspaceSettings, { agyFileInput: true, rev: 2, at: 9 });
    assert.deepEqual((await ask(joined, "GET", "/workspace-settings")).json, { workspaceSettings: null }, "another workspace's is its own");
    {
      const d = db();
      assert.deepEqual(d.prepare("SELECT ws, json FROM workspace_settings").all().map((r: any) => ({ ...r })), [{ ws: "w1", json: '{"agyFileInput":true,"rev":2,"at":9}' }]);
      d.close();
    }

    // A person's progress settings: their own, by sub, their email kept lower case.
    assert.deepEqual((await ask(member, "GET", "/progress")).json, { progress: null });
    assert.equal((await ask(member, "PUT", "/progress", { progress: { minutes: 1, strength: "require", rev: 1, at: 0 } })).json.error, "progress: minutes is 5 to 1440");
    assert.deepEqual((await ask(member, "PUT", "/progress", { progress: { minutes: 30, strength: "remind", rev: 1, at: 5 } })).json, { progress: { minutes: 30, strength: "remind", rev: 1, at: 5 } });
    assert.deepEqual((await ask(owner, "GET", "/progress")).json, { progress: null }, "another person's is not theirs");
    // (a device's rev is milliseconds: views/progress.ts `Math.max(rev + 1, at)`)
    const msRev = { minutes: 20, strength: "require", rev: 1796447500000, at: 1796447500000 };
    assert.deepEqual((await ask(member, "PUT", "/progress", { progress: msRev })).json, { progress: msRev });
    assert.deepEqual((await ask(member, "GET", "/progress")).json, { progress: msRev }, "kept whole");
    {
      const d = db();
      assert.deepEqual(d.prepare("SELECT ws, sub, email FROM progress_prefs").all().map((r: any) => ({ ...r })), [{ ws: "w1", sub: "user-kai", email: "kai@example.com" }]);
      d.close();
    }

    // config.json's: owners and admins alone, merged into what is there.
    assert.equal((await ask(member, "PUT", "/network/settings", { congestion: "cubic" })).status, 403);
    assert.equal((await ask(owner, "PUT", "/network/settings", {})).json.error, "expected congestion or dht");
    assert.equal((await ask(owner, "PUT", "/network/settings", { congestion: "reno" })).json.error, "congestion: expected cubic or bbr");
    assert.equal((await ask(owner, "PUT", "/network/settings", { dht: "yes" })).json.error, "dht: expected a boolean");
    assert.deepEqual((await ask(owner, "PUT", "/network/settings", { congestion: "cubic" })).json, { congestion: "cubic", dht: false, dhtDefault: false, dhtEnvOff: true });
    assert.deepEqual(config().network, { other: 1, congestion: "cubic" });
    assert.deepEqual((await ask(owner, "PUT", "/network/settings", { dht: true })).json, { congestion: "cubic", dht: false, dhtDefault: false, dhtEnvOff: true });
    assert.deepEqual(config().network, { other: 1, congestion: "cubic", dht: true });

    assert.deepEqual((await ask(owner, "PUT", "/context/settings", { afreshWhenCold: true, afreshAbove: 2.5 })).json, { afreshWhenCold: true, afreshAbove: 2.5, agyColdAfterHour: false, resumeAfterCrash: true, afreshAfterCompactions: 0 });
    assert.equal(config().afreshAbove, 2.5);
    assert.equal((await ask(owner, "PUT", "/context/settings", [])).json.error, "expected an object");
    assert.deepEqual((await ask(owner, "PUT", "/context/settings", { afreshAfterCompactions: 5 })).json, { afreshWhenCold: true, afreshAbove: 2.5, agyColdAfterHour: false, resumeAfterCrash: true, afreshAfterCompactions: 5 });
    assert.equal(config().afreshAfterCompactions, 5);
    assert.deepEqual((await ask(owner, "PUT", "/context/settings", { afreshAfterCompactions: 8 })).json, { afreshWhenCold: true, afreshAbove: 2.5, agyColdAfterHour: false, resumeAfterCrash: true, afreshAfterCompactions: 8 });
    assert.equal(config().afreshAfterCompactions, 8, "8 turns it on: kept");
    assert.deepEqual((await ask(owner, "PUT", "/context/settings", { afreshWhenCold: false, afreshAbove: 1, afreshAfterCompactions: 0 })).json, { afreshWhenCold: false, afreshAbove: 1, agyColdAfterHour: false, resumeAfterCrash: true, afreshAfterCompactions: 0 });
    assert.ok(!("afreshWhenCold" in config()) && !("afreshAbove" in config()) && !("afreshAfterCompactions" in config()), "the defaults are not kept");
    assert.equal((await ask(owner, "PUT", "/context/settings", { resumeAfterCrash: false })).json.resumeAfterCrash, false);
    assert.equal(config().resumeAfterCrash, false, "off is kept: on is the default");
    assert.equal((await ask(owner, "PUT", "/context/settings", { resumeAfterCrash: true })).json.resumeAfterCrash, true);
    assert.ok(!("resumeAfterCrash" in config()), "on is not kept");

    assert.deepEqual((await ask(owner, "PUT", "/diagnostics/settings", { logs: false })).json, { logs: false });
    assert.deepEqual(config().telemetry, { logs: false });
    await ask(owner, "PUT", "/diagnostics/settings", { logs: true });
    assert.ok(!("telemetry" in config()));

    assert.equal((await ask(member, "PUT", "/search/settings", { personal: true })).status, 403);
    assert.deepEqual((await ask(owner, "PUT", "/search/settings", { personal: true })).json, { personal: true });
    assert.deepEqual(config().search, { personal: true });

    const tools = await ask(owner, "PUT", "/tools/access", { access: "read" });
    assert.equal(tools.json.access, "read");
    assert.deepEqual(tools.json.read_ops, ["fs.read", "fs.list", "fs.stat", "runtime.probe", "process.list", "process.tail", "session.status"]);
    assert.deepEqual((await ask(member, "GET", "/tools/access")).json, tools.json, "any member reads it");
    assert.equal((await ask(owner, "PUT", "/tools/access", { access: "root" })).json.error, "access is one of off, read, full");

    // The agents' variables: a patch, then all of them as a .env file's lines, a masked secret standing for the kept one.
    assert.equal((await ask(member, "PUT", "/agent-env", { env: { A: "1" } })).status, 403);
    const env = await ask(owner, "PUT", "/agent-env", { env: { HTTPS_PROXY: "http://u:secret@proxy:3128", API_TOKEN: "sk-abcdefghijklmnop" } });
    assert.deepEqual(env.json.env, [
      { key: "API_TOKEN", value: "sk-ab…mnop", secret: true },
      { key: "HTTPS_PROXY", value: "http:…3128", secret: true },
    ]);
    const lines = await ask(owner, "PUT", "/agent-env", { text: "# kept\nexport API_TOKEN=sk-ab…mnop\nNO_PROXY='a,b'\n" });
    assert.equal(lines.status, 200, lines.text);
    assert.deepEqual(config().agentEnv, { API_TOKEN: "sk-abcdefghijklmnop", NO_PROXY: "a,b" });
    assert.equal((await ask(owner, "PUT", "/agent-env", { text: "A=1\n9B=2" })).status, 400);
    const overview = (await ask(owner, "GET", "/overview")).json;
    assert.deepEqual(overview.agentEnv, [{ key: "API_TOKEN", value: "sk-ab…mnop", secret: true }, { key: "NO_PROXY", value: "a,b", secret: false }], "the overview says them");
    assert.deepEqual(overview.network, { congestion: "cubic", dht: false, dhtDefault: false, dhtEnvOff: true, canEdit: true });
    assert.equal(overview.search.personal, true);

    // The cloud origin: any workspace's managers, only from a legacy still.fail origin (this one is the test's own).
    assert.equal((await ask(member, "POST", "/station/cloud-origin", { origin: "https://app.monoid.build" })).status, 403, "a member");
    assert.equal((await ask(joined, "POST", "/station/cloud-origin", { origin: "https://app.monoid.build" })).status, 409, "a joined workspace's owner may, but it is not a legacy origin");
    assert.equal((await ask(owner, "POST", "/station/cloud-origin", { origin: "https://evil.example" })).json.error, "origin: expected https://app.monoid.build");
    assert.equal((await ask(owner, "POST", "/station/cloud-origin", { origin: "https://app.monoid.build" })).status, 409, "not a legacy origin");
    assert.equal(readJson(join(a.data, "mesh", "cloud.json")).origin, p.origin, "cloud.json as it was");

    // Marks on a chat and its session (marks.ts): kept, dismissed, named by hand, a widget's state.
    const made = await ask(owner, "POST", "/sessions", { runtime: "claude", profile: "p", title: "Marked chat" });
    assert.equal(made.status, 200, made.text);
    const key = made.json.key as string;
    const thread = made.json.thread.id as number;
    const looker = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w1", eps[3]!.id(), "viewer", { sub: "user-ivy", email: "ivy@example.com" }));
    assert.deepEqual((await ask(member, "PUT", `/threads/${thread}/keep`)).json, { kept: true });
    assert.deepEqual((await ask(member, "PUT", `/threads/+${thread}/keep`)).json, { kept: true }, "`+` before its id names the same chat");
    assert.equal((await ask(looker, "PUT", `/threads/${thread}/keep`)).status, 403, "a read-only member keeps nothing");
    assert.equal((await ask(member, "PUT", `/threads/999999/keep`)).status, 404);
    {
      const d = db();
      assert.deepEqual(d.prepare("SELECT viewer, thread FROM kept_chats").all().map((r: any) => ({ ...r })), [{ viewer: "Kai@Example.com", thread }]);
      d.close();
    }
    assert.deepEqual((await ask(member, "DELETE", `/threads/${thread}/keep`)).json, { kept: false });
    {
      const d = db();
      assert.equal((d.prepare("SELECT COUNT(*) AS n FROM kept_chats").get() as any).n, 0);
      d.close();
    }
    // (a card of the agent's, written beside the station as another writer would)
    {
      const w = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      const n = ((w.prepare("SELECT COALESCE(MAX(n), 0) AS n FROM entries WHERE thread = ?").get(thread) as any).n as number) + 1;
      w.prepare("INSERT INTO entries (thread, n, ts, kind, author_kind, author, text, at) VALUES (?, ?, ?, 'message', 'agent', 'agent', 'pick one', ?)").run(thread, n, `ts-${n}`, Date.now());
      w.close();
      assert.equal((await ask(looker, "PUT", `/threads/${thread}/dismissed`, { n: 0 })).status, 400, "n is a whole number from 1");
      assert.deepEqual((await ask(looker, "PUT", `/threads/${thread}/dismissed`, { n })).json, { dismissed: { thread, n } }, "a read-only member dismisses for themselves");
      assert.equal((await ask(looker, "PUT", `/threads/${thread}/dismissed`, { n: n + 50 })).status, 404, "nothing waits there");
      const d = db();
      assert.deepEqual(d.prepare("SELECT viewer, thread, n FROM dismissed").all().map((r: any) => ({ ...r })), [{ viewer: "ivy@example.com", thread, n }]);
      d.close();
    }
    const renamed = await ask(member, "PUT", `/threads/${thread}/title`, { title: "  Renamed  " });
    assert.equal(renamed.status, 200, renamed.text);
    assert.equal(renamed.json.id ?? renamed.json.thread?.id ?? thread, thread);
    assert.ok(renamed.text.includes("Renamed"), "answered with the chat as GET /threads/:id has it");
    assert.equal((await ask(member, "POST", `/sessions/${encodeURIComponent(key)}/title`, { title: "Session name" })).text, '{"ok":true}');
    {
      const d = db();
      assert.equal((d.prepare("SELECT title FROM sessions WHERE key = ?").get(key) as any).title, "Session name");
      assert.equal((d.prepare("SELECT title FROM threads WHERE id = ?").get(thread) as any).title, "Session name", "its own chat takes the name");
      d.close();
    }
    assert.equal((await ask(member, "PUT", `/sessions/${encodeURIComponent(key)}/widget-state`, { state: {} })).json.error, "path is required");
    assert.equal((await ask(member, "PUT", `/sessions/${encodeURIComponent(key)}/widget-state`, { path: "w.html", state: { x: 1, modelContent: "seen" } })).text, '{"ok":true}');
    assert.equal((await ask(member, "PUT", `/sessions/${encodeURIComponent(key)}/widget-state`, { path: "w.html", state: { big: "x".repeat(17000) } })).status, 400);
    {
      const d = db();
      assert.deepEqual({ ...(d.prepare("SELECT state, model FROM widget_states WHERE session = ? AND path = 'w.html'").get(key) as any) }, { state: '{"x":1,"modelContent":"seen"}', model: "seen" });
      d.close();
    }
    assert.equal((await ask(joined, "PUT", `/threads/${thread}/keep`)).status, 404, "another workspace's chat is none of theirs");
  } finally {
    for (const e of eps) e.close();
  }
});
