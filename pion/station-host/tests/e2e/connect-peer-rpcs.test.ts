// Dual live Pion stations E2E regression tests for routed Slack events:
// - `connect.route` forwards A's Slack Socket Mode inbound events (including `app_mention` + `file_share` attachments) to B via `connect.event`
// - B's persisted `remote-connects.json` descriptor says all that Node's `describe` said of a Slack connect
// - A broadcasts Slack `auth.test` bot (`UBOT`) to B via `connect.bots` -> B suppresses `NOTICE_MARK` (`0/1`)
// - Cross-station options card clicks await B's ACK before `chat.update` (offline B sends ephemeral, keeps pending_cards=1)
// - Local & cross-station `sf_login` login code submits directly to `logins.answer` (NEVER written to `entries`), a login
//   the agent runs on another station included: its card opens its page, asked of that station, and its words say its link.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { FakeFeishu } from "../../../../station/test/feishu-fake.ts";
import { closers, given, pair, rows, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws");

setupRetireHarness();

const NOTICE_MARK = "\u2063";
/// The calls Node's `describe` said a Slack surface has.
const NODE_SLACK_CALLS = [
  "cardEnded", "download", "userName", "working", "standsAt", "api", "userEmail", "userOf", "channelName", "places", "peopleIn", "begin", "edit",
  "history", "findNoticeInHistory", "findNoticeInHistoryV2",
];

test("two live Pion stations forward routed Slack events, keep the connect as Node described it, and broadcast Slack bots (0/1)", { skip, timeout: 90_000 }, async () => {
  let reads = 0;
  let client: any = null;
  let postSeq = 0;
  const calls: { url: string; form: URLSearchParams; ts?: string }[] = [];
  const server = createServer((req, res) => {
    if (req.url === "/api/diagram.png") {
      reads++;
      return res.writeHead(200, { "content-type": "application/octet-stream" }).end("X");
    }
    const chunks: Buffer[] = [];
    req.on("data", (d) => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
    req.on("end", () => {
      const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      const addr = server.address() as { port: number };
      const response = req.url?.endsWith("/apps.connections.open")
        ? { ok: true, url: `ws://127.0.0.1:${addr.port}/sock` }
        : req.url?.endsWith("/auth.test")
          ? { ok: true, team: "Example", team_id: "T1", user_id: "UBOT" }
          : req.url?.endsWith("/users.info")
            ? { ok: true, user: { id: "U1", profile: { display_name: "Lin" } } }
            : req.url?.endsWith("/files.getUploadURLExternal")
              ? { ok: true, upload_url: `http://127.0.0.1:${addr.port}/api/upload-target`, file_id: "F_UP_1" }
              : req.url?.endsWith("/conversations.info")
                ? { ok: true, channel: { id: form.get("channel"), name: "room", is_channel: true } }
              : req.url?.endsWith("/files.completeUploadExternal")
                ? { ok: true, files: [{ id: "F_UP_1" }] }
                : req.url?.endsWith("/chat.postMessage")
                  ? { ok: true, ts: `1750000000.00011${++postSeq}` }
                  : { ok: true, ts: "1750000000.000111" };
      calls.push({ url: req.url ?? "", form, ts: "ts" in response ? response.ts : undefined });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(response));
    });
  });
  const ws = new WebSocketServer({ server });
  ws.on("connection", (c: any) => {
    client = c;
    c.send(JSON.stringify({ type: "hello" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  closers.push(() => {
    for (const c of ws.clients) c.terminate();
    ws.close();
    server.closeAllConnections();
    server.close();
  });
  const port = (server.address() as { port: number }).port;
  const profiles = [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-test" }, models: ["claude-opus-5-5"] }];
  const cfg = { language: "en", maxNudges: 0, profiles };
  const fakeBin = mkdtempSync(join(tmpdir(), "stillfail-fake-claude-"));
  const finishFlag = join(fakeBin, "finish");
  writeFileSync(
    join(fakeBin, "claude"),
    `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
const finishFlag = ${JSON.stringify(finishFlag)};
const rl = readline.createInterface({ input: process.stdin });
let inTurn = false;
let sid;
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
function finish() {
  if (!inTurn || !fs.existsSync(finishFlag)) return;
  inTurn = false;
  emit({ type: "result", subtype: "success", is_error: false, duration_ms: 1, num_turns: 1, result: "", session_id: sid });
}
rl.on("line", (line) => {
  if (JSON.parse(line).type === "control_request") return;
  inTurn = true;
  emit({ type: "system", subtype: "status", status: "requesting" });
  const init = line.includes("FSHARE") ? "11111111-1111-4111-8111-111111111111"
    : line.includes("Accept") ? "22222222-2222-4222-8222-222222222222" : undefined;
  if (init) {
    sid = init;
    emit({ type: "system", subtype: "init", session_id: sid });
  }
  finish();
});
const timer = setInterval(finish, 50);
rl.on("close", () => clearInterval(timer));
`,
  );
  chmodSync(join(fakeBin, "claude"), 0o755);
  closers.push(() => rmSync(fakeBin, { recursive: true, force: true }));
  const fakeFeishu = await FakeFeishu.start();
  closers.push(() => fakeFeishu.close());
  const connect = { id: "sl-home", kind: "slack", workspace: "w1", enabled: true, slack: { botToken: "xoxb-test", appToken: "xapp-test" }, bind: { runtime: "claude", profile: "cc", model: "claude-opus-5-5", effort: "high" } };
  const fsConnect = { id: "fs-review", kind: "feishu", workspace: "w1", enabled: true, requireMention: false, feishu: { appId: "cli_test", appSecret: "fixture", directThreads: false }, bind: { runtime: "claude", profile: "cc" } };
  const { a, b, store, stations } = await pair(["alpha", "beta"], [{ ...cfg, connects: [connect, fsConnect] }, cfg], [{ STILLFAIL_SLACK_API: `http://127.0.0.1:${port}/api`, STILLFAIL_FEISHU_API: fakeFeishu.base, PATH: `${fakeBin}:${process.env.PATH ?? ""}` }, { PATH: `${fakeBin}:${process.env.PATH ?? ""}` }]);
  await given("Slack & Feishu sockets connected", () => client && fakeFeishu.sockets.length > 0, () => "sockets not ready");
  const send = (ch: string, root: string, id: string, user = "U1", text = "<@UBOT> review fixture") =>
    client.send(JSON.stringify({ type: "events_api", envelope_id: id, payload: { team_id: "T1", event: { type: "app_mention", user, channel: ch, ts: root, thread_ts: root, text } } }));
  const count = (data: string, ch: string) => rows<{ n: number }>(data, "SELECT count(*) AS n FROM thread_sessions m JOIN threads t ON t.id=m.thread WHERE t.channel=?", ch)[0]!.n;

  // Local control stays on A ([1, 0]) and broadcasts A's Slack bot `UBOT` to B.
  send("CLOCAL", "1750000000.000001", "local");
  await given("local positive control", () => count(a.data, "CLOCAL") === 1, () => "local event pending");
  assert.deepEqual([count(a.data, "CLOCAL"), count(b.data, "CLOCAL")], [1, 0]);

  // Routed thread forwards from A -> B via connect.event ([0, 1]).
  const db = store(a.data);
  const root = "1750000000.000003";
  db.setConnectThreadStation("sl-home", "CROUTE", root, b.id);
  send("CROUTE", root, "routed");
  await given("routed event delivered to B", () => count(a.data, "CROUTE") + count(b.data, "CROUTE") > 0, () => "neither station consumed");
  assert.deepEqual([count(a.data, "CROUTE"), count(b.data, "CROUTE")], [0, 1]);

  // R8 P1-1: Cross-station Slack attachments (`app_mention` + `file_share`) arrive on B with deferred_files.
  for (const [kind, ts, fid] of [["app_mention", "1750000000.000127", "FMENTION"], ["file_share", "1750000000.000128", "FSHARE"]] as const) {
    const ev = kind === "file_share"
      ? { type: "message", subtype: "file_share", channel: "CROUTE", user: "U1", ts, thread_ts: root, text: `Review ${fid}`, files: [{ id: fid, name: "diagram.png", size: 1, url_private_download: `http://127.0.0.1:${port}/api/diagram.png` }] }
      : { type: "app_mention", channel: "CROUTE", user: "U1", ts, thread_ts: root, text: `Review ${fid}`, files: [{ id: fid, name: "diagram.png", size: 1, url_private_download: `http://127.0.0.1:${port}/api/diagram.png` }] };
    client.send(JSON.stringify({ type: "events_api", envelope_id: `att-${fid}`, payload: { team_id: "T1", event: ev } }));
    const row = await given(`routed ${kind} in B`, () => rows<{ thread: number; n: number; text: string }>(b.data, "SELECT thread,n,text FROM entries WHERE ts=? AND author='U1'", ts)[0], () => `${kind} missing`);
    const deferred = rows<{ file_id: string }>(b.data, "SELECT file_id FROM deferred_files WHERE thread=? AND n=?", row.thread, row.n);
    assert.equal(rows<{ n: number }>(a.data, "SELECT count(*) AS n FROM entries WHERE ts=?", ts)[0]!.n, 0);
    assert.equal(row.text, `Review ${fid}`);
    assert.deepEqual(deferred.map((d) => d.file_id), [fid]);
  }

  // B's persisted remote-connects.json descriptor offers what Node's describe() of a SlackSurface did (loginCards, every call).
  const kept = JSON.parse(readFileSync(join(b.data, "remote-connects.json"), "utf8"))[`sl-home@${a.id}`];
  assert.equal(kept?.station, a.id);
  const { described } = kept;
  assert.equal(described.workspace, "w1");
  assert.equal(described.kind, "slack");
  assert.equal(described.botUserId, "UBOT");
  assert.equal(described.loginCards, true);
  assert.deepEqual(NODE_SLACK_CALLS.filter((call) => !described.has.includes(call)), []);
  assert.equal(described.bind.model, "claude-opus-5-5");
  assert.equal(described.bind.effort, "high");

  // Options card click on A -> forwarded to B, pending_cards 1->0, chat.update sent.
  const bound = rows<{ key: string; token: string }>(b.data, "SELECT s.key, s.token FROM threads t JOIN thread_sessions m ON m.thread=t.id JOIN sessions s ON s.key=m.session WHERE t.channel='CROUTE'")[0]!;
  await given("B read steered FSHARE before chat_post", () => rows<{ runtime_session_id: string | null }>(b.data, "SELECT runtime_session_id FROM sessions WHERE key=?", bound.key)[0]?.runtime_session_id === "11111111-1111-4111-8111-111111111111", () => JSON.stringify(rows(b.data, "SELECT runtime_session_id FROM sessions WHERE key=?", bound.key)));
  await (await fetch(`http://127.0.0.1:${stations[1]!.door}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bound.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "chat_post", arguments: { to: `CROUTE/${root}`, text: "Review choice?", card: { type: "options", options: [{ label: "Accept" }, { label: "Wait" }] }, kind: "need_human", need: "choose" } } }),
  })).json();
  const cardPost = calls.find((c) => c.url.endsWith("chat.postMessage") && c.form.get("text") === "Review choice?");
  assert.ok(cardPost?.ts);
  const cardBlocks = JSON.parse(cardPost.form.get("blocks")!);
  const [pick, button] = cardBlocks.at(-1).elements;
  const cardTs = cardPost.ts;
  const pendingCards = (data: string) => rows<{ n: number }>(data, "SELECT count(*) AS n FROM pending_cards p JOIN entries e ON e.thread=p.thread AND e.n=p.n WHERE e.ts=?", cardTs)[0]!.n;
  assert.equal(pendingCards(b.data), 1);
  client.send(JSON.stringify({
    type: "interactive",
    envelope_id: "reply-card",
    payload: {
      type: "block_actions", team: { id: "T1" }, user: { id: "U1" }, channel: { id: "CROUTE" },
      message: { ts: cardTs, thread_ts: root, text: "Review choice?", blocks: cardBlocks },
      container: { channel_id: "CROUTE", message_ts: cardTs, thread_ts: root },
      state: { values: { b1: { sf_pick: { selected_option: pick.options[0] } } } },
      actions: [{ action_id: "sf_answer", value: button.value, action_ts: "1750000002.000099" }],
    },
  }));
  const cardAction = await given("platform handled card click", () => calls.find((c) => c.url.endsWith("chat.postEphemeral") || c.url.endsWith("chat.update")), () => calls.map((c) => c.url).join(","));
  assert.ok(cardAction.url.endsWith("chat.update"));
  const answeredOnB = () => rows<{ n: number }>(b.data, "SELECT count(*) AS n FROM entries WHERE author='U1' AND text='Accept'")[0]!.n;
  await given("B received forwarded card answer", () => answeredOnB() === 1 && pendingCards(b.data) === 0, () => `answered=${answeredOnB()} pending=${pendingCards(b.data)}`);
  await given("B read steered card answer", () => rows<{ runtime_session_id: string | null }>(b.data, "SELECT runtime_session_id FROM sessions WHERE key=?", bound.key)[0]?.runtime_session_id === "22222222-2222-4222-8222-222222222222", () => JSON.stringify(rows(b.data, "SELECT runtime_session_id FROM sessions WHERE key=?", bound.key)));

  // B received A's Slack bot broadcast (`UBOT`), so UBOT+NOTICE_MARK is suppressed (0) while ordinary text creates a session (1).
  db.setConnectThreadStation("sl-home", "CBOT", "1750000000.000010", b.id);
  db.setConnectThreadStation("sl-home", "CORD", "1750000000.000011", b.id);
  send("CBOT", "1750000000.000010", "bot-notice", "UBOT", `station notice${NOTICE_MARK}`);
  send("CORD", "1750000000.000011", "ordinary", "U1", "hello ordinary");
  await given("ordinary routed message reached B", () => count(b.data, "CORD") === 1, () => "ordinary pending");
  assert.deepEqual([count(b.data, "CBOT"), count(b.data, "CORD")], [0, 1]);

  // R8 P0: Local AND cross-station `sf_login` login codes go straight to `logins.answer`, NEVER into `entries`!
  const boundLocal = rows<{ key: string; token: string }>(a.data, "SELECT s.key, s.token FROM threads t JOIN thread_sessions m ON m.thread=t.id JOIN sessions s ON s.key=m.session WHERE t.channel='CLOCAL'")[0]!;
  const mcpCall = async (door: number, token: string, name: string, args: unknown) =>
    (await fetch(`http://127.0.0.1:${door}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } }),
    })).json() as any;

  const { origin } = JSON.parse(readFileSync(join(a.data, "mesh", "cloud.json"), "utf8")) as { origin: string };
  for (const [label, door, tok, ch, tts, secret, runsOn, there] of [
    ["local", stations[0]!.door, boundLocal.token, "CLOCAL", "1750000000.000001", "SECRET-LOCAL-CODE-91", a.id, {}],
    ["remote", stations[1]!.door, bound.token, "CROUTE", root, "SECRET-REMOTE-CODE-92", b.id, {}],
    ["elsewhere", stations[1]!.door, bound.token, "CROUTE", root, "SECRET-ELSEWHERE-CODE-93", a.id, { station: "alpha" }],
  ] as const) {
    const outFile = join(fakeBin, `login-${label}.txt`);
    const started = await mcpCall(door, tok, "login", { command: [process.execPath, "-e", "console.log('Open https://example.com/auth'); process.stdin.on('data', (d) => { const s = d.toString().trim(); if (s) { require('node:fs').writeFileSync(process.argv[1], s); process.exit(0); } });", outFile], ...there });
    const startText = String(started.result?.content?.[0]?.text ?? "");
    const idMatch = startText.match(/"id":\s*"([a-z0-9]+)"/i);
    assert.ok(idMatch, `${label} login start output missing id: ${startText}`);
    const loginId = idMatch[1]!;
    await given(`${label} login ready for pasted code`, async () => {
      const p = await mcpCall(door, tok, "login", { id: loginId, paste: true, ...there });
      const t = String(p.result?.content?.[0]?.text ?? "");
      return t.includes('"waiting":true') || t.includes('"waiting": true') || t.includes('"paste":true') || t.includes('"paste": true');
    }, () => `${label} login paste never became ready`);
    const beforePost = calls.length;
    const postRes = await mcpCall(door, tok, "chat_post", { to: `${ch}/${tts}`, text: `Sign in ${label}`, card: { type: "login", login: loginId, ...("station" in there ? { station: runsOn } : {}) } });
    const said = `Sign in ${label}\n\n${origin}/w/w1/s/${runsOn}/login/${loginId}`;
    const lp = await given(`${label} login card posted`, () => calls.slice(beforePost).find((c) => c.url.endsWith("chat.postMessage") && c.form.get("text") === said), () => `${label} postRes=${JSON.stringify(postRes)} calls=${JSON.stringify(calls.slice(beforePost).map((c) => [c.url, c.form.get("text")]))}`);
    assert.ok(lp.ts, `${label} login card ts missing`);
    const lbs = JSON.parse(lp.form.get("blocks")!);
    assert.equal(lbs.flatMap((blk: any) => blk.elements ?? []).find((e: any) => e.url)?.url, "https://example.com/auth", `${label} card opens its page`);
    const inp = lbs.find((blk: any) => blk.type === "input");
    const btnId = lbs.at(-1).elements[0].action_id;
    const lts = lp.ts;
    // Empty submit -> ephemeral feedback
    const beforeEmpty = calls.length;
    client.send(JSON.stringify({
      type: "interactive", envelope_id: `empty-${label}`,
      payload: { type: "block_actions", team: { id: "T1" }, user: { id: "U1" }, channel: { id: ch }, message: { ts: lts, thread_ts: tts, text: `Sign in ${label}`, blocks: lbs }, container: { channel_id: ch, message_ts: lts, thread_ts: tts }, state: { values: { [inp.block_id]: { [inp.element.action_id]: { value: "" } } } }, actions: [{ action_id: btnId, action_ts: "1750000002.000190" }] },
    }));
    await given(`${label} empty sf_login ephemeral`, () => calls.slice(beforeEmpty).some((c) => c.url.endsWith("chat.postEphemeral")), () => "no ephemeral");
    // (its button, its field and its link stay till a code is entered: a login card waits for its login alone)
    assert.deepEqual(calls.slice(beforePost).filter((c) => c.url.endsWith("chat.update") && c.form.get("ts") === lts).map((c) => c.form.get("text")), [], `${label} login card changed while it waits`);
    // Non-empty submit -> delivered to real login command stdin, NEVER persisted to entries on A or B!
    client.send(JSON.stringify({
      type: "interactive", envelope_id: `code-${label}`,
      payload: { type: "block_actions", team: { id: "T1" }, user: { id: "U1" }, channel: { id: ch }, message: { ts: lts, thread_ts: tts, text: `Sign in ${label}`, blocks: lbs }, container: { channel_id: ch, message_ts: lts, thread_ts: tts }, state: { values: { [inp.block_id]: { [inp.element.action_id]: { value: secret } } } }, actions: [{ action_id: btnId, action_ts: "1750000002.000195" }] },
    }));
    await given(`${label} login process received secret code`, () => existsSync(outFile) && readFileSync(outFile, "utf8") === secret, () => `file=${existsSync(outFile) ? readFileSync(outFile, "utf8") : "missing"} eph=${JSON.stringify(calls.slice(beforeEmpty).filter((c) => c.url.endsWith("chat.postEphemeral")).map((c) => c.form.get("text")))} lts=${lts} entriesA=${JSON.stringify(rows(a.data, "SELECT ts, card FROM entries WHERE card IS NOT NULL"))}`);
    assert.equal(rows<{ n: number }>(a.data, "SELECT count(*) AS n FROM entries WHERE text LIKE ?", `%${secret}%`)[0]!.n, 0, `${label} login code must NEVER enter A entries`);
    assert.equal(rows<{ n: number }>(b.data, "SELECT count(*) AS n FROM entries WHERE text LIKE ?", `%${secret}%`)[0]!.n, 0, `${label} login code must NEVER enter B entries`);
  }

  // R9 P1-4 + P1-5: Cross-station `chat_history(fetch)` downloads deferred attachment via connect.call, and `chat_post(files)` uploads & posts.
  const boundMeta = rows<{ workspace: string; id: number }>(b.data, "SELECT s.workspace, t.id FROM threads t JOIN thread_sessions m ON m.thread=t.id JOIN sessions s ON s.key=m.session WHERE t.channel='CROUTE'")[0]!;
  const fetched = await mcpCall(stations[1]!.door, bound.token, "chat_history", { to: `CROUTE/${root}`, fetch: ["FSHARE"] });
  assert.ok(!fetched.result?.isError, JSON.stringify(fetched));
  assert.ok(reads > 0, "A's Slack HTTP stub served diagram.png");
  const resolvedRow = rows<{ resolved_at: number | null }>(b.data, "SELECT resolved_at FROM deferred_files WHERE thread=? AND file_id='FSHARE'", boundMeta.id)[0]!;
  assert.ok(resolvedRow.resolved_at !== null, "FSHARE marked resolved on B");
  // R10 P1-3: Repeated `chat_history(fetch)` reuses local cached file with zero extra HTTP reads.
  const readsBeforeRepeat = reads;
  const fetchedAgain = await mcpCall(stations[1]!.door, bound.token, "chat_history", { to: `CROUTE/${root}`, fetch: ["FSHARE"] });
  assert.ok(!fetchedAgain.result?.isError, JSON.stringify(fetchedAgain));
  assert.equal(reads, readsBeforeRepeat, "repeat fetch must reuse local cache without hitting platform");
  const outAtt = join(boundMeta.workspace, "diagram-out.txt");
  writeFileSync(outAtt, "fixture text");
  const sentFile = await mcpCall(stations[1]!.door, bound.token, "chat_post", { to: `CROUTE/${root}`, text: "See attachment", files: [outAtt] });
  assert.ok(!sentFile.result?.isError, JSON.stringify(sentFile));

  // R9/R10 + R17 P1: Dual-station real inbound Slack & Feishu turns dispatch `working` -> `done` to A's platform endpoints.
  await given("A received Slack processing status for B's real turn", () => calls.some((c) => c.url.endsWith("/agents.sessions.setStatus") && c.form.get("channel_id") === "CROUTE" && c.form.get("status") === "processing"), () => calls.map((c) => c.url).join(","));
  const fCh = "oc_primary", fRoot = "om_root";
  db.setConnectThreadStation(fsConnect.id, fCh, fRoot, b.id);
  fakeFeishu.message({ id: fRoot, chat: fCh, p2p: true, at: true, text: "Start" });
  const fBound = await given("B gets Feishu start", () => rows<{ key: string; token: string; id: number }>(b.data, "SELECT s.key, s.token, t.id FROM threads t JOIN thread_sessions m ON m.thread=t.id JOIN sessions s ON s.key=m.session WHERE t.channel=?", fCh)[0], () => "Feishu start missing");
  await given("A created Feishu working CardKit entity in main chat for flat DM", () => fakeFeishu.seen.some((s) => s.method === "POST" && s.path === "/open-apis/cardkit/v1/cards") && fakeFeishu.seen.some((s) => s.method === "POST" && s.path === "/open-apis/im/v1/messages" && s.body?.msg_type === "interactive" && JSON.parse(s.body.content)?.type === "card"), () => JSON.stringify(fakeFeishu.seen.map((s) => [s.method, s.path])));
  await mcpCall(stations[1]!.door, fBound.token, "chat_post", { to: `${fCh}/${fRoot}`, text: "Review?", card: { type: "options", options: [{ label: "Accept" }] }, kind: "need_human", need: "choose" });
  const fOut = fakeFeishu.seen.find((s) => s.method === "POST" && s.body?.msg_type === "interactive" && Array.isArray(JSON.parse(s.body.content)?.body?.elements));
  assert.ok(fOut, "Feishu options card posted");
  // Finish B's real Slack and Feishu turns -> A receives Slack `active` and Feishu `PUT /open-apis/cardkit/v1/cards/...` (since B spoke).
  writeFileSync(finishFlag, "1");
  await given("A received Slack active + Feishu PUT done card with history link", () => {
    const put = fakeFeishu.seen.find((s) => s.method === "PUT" && s.path.startsWith("/open-apis/cardkit/v1/cards/"));
    const body = put?.body?.card?.data ? String(JSON.parse(put.body.card.data)?.body?.elements?.[0]?.content ?? "") : "";
    return calls.some((c) => c.url.endsWith("/agents.sessions.setStatus") && c.form.get("channel_id") === "CROUTE" && c.form.get("status") === "active") &&
      body.includes(`[Execution history](`) && body.includes(`/o/w1/${b.id}/`);
  }, () => JSON.stringify({ slack: calls.filter((c) => c.url.includes("setStatus")).map((c) => [c.form.get("channel_id"), c.form.get("status")]), feishu: fakeFeishu.seen.map((s) => [s.method, s.path, s.body?.card?.data ?? null]) }));
  const completedTurns = (key: string) => rows<{ n: number }>(b.data,
    "SELECT count(*) AS n FROM turns WHERE session_key=? AND outcome='completed'", key)[0]!.n;
  const beforeAccept = completedTurns(fBound.key);
  const fBtn = JSON.parse(fOut.body.content).body.elements.find((e: any) => e.tag === "button");
  const fCard = rows<{ ts: string }>(b.data, "SELECT e.ts FROM pending_cards p JOIN entries e ON e.thread=p.thread AND e.n=p.n WHERE e.thread=?", fBound.id)[0]!;
  const fEvId = fakeFeishu.event("card.action.trigger", { operator: { open_id: "ou_ada" }, context: { open_message_id: fCard.ts, open_chat_id: fCh }, action: { tag: "button", value: fBtn.behaviors[0].value } }, "press-review");
  const fAck1 = await given("Feishu callback ACKed", () => fakeFeishu.ack(fEvId), () => "no Feishu ACK");
  const fAck1Data = JSON.parse(Buffer.from(String(fAck1.data ?? ""), "base64").toString("utf8"));
  assert.equal(fAck1Data.toast?.type, "success");
  assert.ok(fAck1Data.card?.data, "first click returns replacement card");
  const fEvId2 = fakeFeishu.event("card.action.trigger", { operator: { open_id: "ou_ada" }, context: { open_message_id: fCard.ts, open_chat_id: fCh }, action: { tag: "button", value: fBtn.behaviors[0].value } }, "press-again");
  const fAck2 = await given("Feishu duplicate click ACKed", () => fakeFeishu.ack(fEvId2), () => "no Feishu ACK2");
  const fAck2Data = JSON.parse(Buffer.from(String(fAck2.data ?? ""), "base64").toString("utf8"));
  assert.equal(fAck2Data.toast?.type, "info");
  await given("Feishu card answer recorded once & pending closed on B", () =>
    rows<{ n: number }>(b.data, "SELECT count(*) AS n FROM entries WHERE thread=? AND author='ou_ada' AND text='Accept'", fBound.id)[0]!.n === 1 &&
    rows<{ n: number }>(b.data, "SELECT count(*) AS n FROM pending_cards WHERE thread=?", fBound.id)[0]!.n === 0,
  () => "Feishu card not closed");
  await given("B finished the Accept turn", () => completedTurns(fBound.key) > beforeAccept, () => "Accept turn did not complete");
  fakeFeishu.message({ id: "om_picture", chat: fCh, p2p: true, at: true, type: "post", content: { title: "", content: [[{ tag: "text", text: "picture here" }, { tag: "img", image_key: "ik_fixture" }, { tag: "media", file_key: "fk_review", image_key: "cover_review" }]] } });
  const fPic = await given("Feishu inbound post reaches B", () => rows<{ thread: number; n: number }>(b.data, "SELECT thread, n FROM entries WHERE ts='om_picture'")[0], () => "om_picture missing");
  assert.deepEqual(rows<{ file_id: string }>(b.data, "SELECT file_id FROM deferred_files WHERE thread=? AND n=? ORDER BY file_id", fPic.thread, fPic.n).map((d) => d.file_id), ["fk_review", "ik_fixture"]);
  assert.equal(rows<{ n: number }>(b.data, "SELECT count(*) AS n FROM entries WHERE thread=? AND author='ou_ada' AND text='Accept'", fBound.id)[0]!.n, 1, "duplicate Feishu card click must not add second answer");

  // Offline owner B — post a second card, stop B, click on A -> must NOT send chat.update (sends chat.postEphemeral, keeps pending_cards=1).
  rmSync(finishFlag, { force: true });
  const root2 = "1750000000.000020";
  db.setConnectThreadStation("sl-home", "COFFLINE", root2, b.id);
  send("COFFLINE", root2, "routed-offline");
  await given("routed offline thread delivered on B", () =>
    rows<{ n: number }>(b.data, "SELECT count(*) AS n FROM deliveries d JOIN threads t ON t.id=d.thread WHERE t.channel='COFFLINE' AND d.delivered_at IS NOT NULL")[0]!.n >= 1,
  () => "COFFLINE pending");
  const bound2 = rows<{ key: string; token: string }>(b.data, "SELECT s.key, s.token FROM threads t JOIN thread_sessions m ON m.thread=t.id JOIN sessions s ON s.key=m.session WHERE t.channel='COFFLINE'")[0]!;
  const post2Res = await mcpCall(stations[1]!.door, bound2.token, "chat_post", { to: `COFFLINE/${root2}`, text: "Offline choice?", card: { type: "options", options: [{ label: "Accept" }, { label: "Wait" }] }, kind: "need_human", need: "choose" });
  const cardPost2 = calls.find((c) => c.url.endsWith("chat.postMessage") && c.form.get("text") === "Offline choice?");
  assert.ok(cardPost2?.ts, `post2Res=${JSON.stringify(post2Res)}`);
  const cardBlocks2 = JSON.parse(cardPost2.form.get("blocks")!);
  const [pick2, button2] = cardBlocks2.at(-1).elements;
  const cardTs2 = cardPost2.ts;
  const pending2 = () => rows<{ n: number }>(b.data, "SELECT count(*) AS n FROM pending_cards p JOIN entries e ON e.thread=p.thread AND e.n=p.n WHERE e.ts=?", cardTs2)[0]!.n;
  assert.equal(pending2(), 1);
  writeFileSync(finishFlag, "1");
  await given("B finished the offline card turn", () => completedTurns(bound2.key) > 0, () => "offline card turn did not complete");
  await stations[1]!.stop();
  const beforeOfflineClick = calls.length;
  client.send(JSON.stringify({
    type: "interactive", envelope_id: "reply-card-offline",
    payload: { type: "block_actions", team: { id: "T1" }, user: { id: "U1" }, channel: { id: "COFFLINE" }, message: { ts: cardTs2, thread_ts: root2, text: "Offline choice?", blocks: cardBlocks2 }, container: { channel_id: "COFFLINE", message_ts: cardTs2, thread_ts: root2 }, state: { values: { b1: { sf_pick: { selected_option: pick2.options[0] } } } }, actions: [{ action_id: "sf_answer", value: button2.value, action_ts: "1750000003.000099" }] },
  }));
  const offlineAction = await given("platform handled offline click", () => calls.slice(beforeOfflineClick).find((c) => c.url.endsWith("chat.postEphemeral") || c.url.endsWith("chat.update")), () => calls.slice(beforeOfflineClick).map((c) => c.url).join(","));
  assert.equal(offlineAction.url.endsWith("chat.update"), false);
  assert.equal(pending2(), 1);
  for (const data of [a.data, b.data]) {
    assert.deepEqual(rows(data, "SELECT text FROM entries WHERE text LIKE '%agent disconnected before the turn ended%'"), []);
  }
  for (const station of [stations[0]!, stations[1]!]) {
    assert.doesNotMatch(station.said(), /failover_recheck:193/);
  }
});
