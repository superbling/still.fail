// Black-box E2E test for the pure-Pion WeChat (ClawBot / iLink) live worker on compiled `host_main`
// against local stand-in iLink + CDN HTTP servers.
// Unit/HTTP registration, RBAC, origin pinning, preflight, and state/cursor recovery are covered by
// `blackbox-http-weixin.test.ts`, `weixin_routes_test.pion`, `weixin_live_test.pion`, `weixin_state_test.pion`,
// and `thread_home_readers_test.pion`. This side suite covers only the live cross-actor behaviors:
// 1. Live inbound `getupdates` -> sessions actor -> agent turn -> `chat_post` -> `getuploadurl` ->
//    AES-128-ECB CDN upload -> `sendmessage` carrying `context_token` and verifiable ciphertext.
// 2. Outbound attachment snapshot durability after workspace source deletion, and live on-demand
//    `chat_history(fetch=[file_id])` AES-128-ECB CDN download & decrypt.
// 3. Hot rebind to a new bot without restarting `host_main`: in-flight CDN upload across rebind aborts
//    with "binding was replaced" (0 sends to old or new bot), live worker switches from old token to new
//    token, and new inbound opens an isolated thread under the new `bindingId`.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

type Json = any;

const binPath = resolve(
  process.env.STILLFAIL_MB_STATION_BIN ||
    process.env.STILLFAIL_STATION_PION ||
    process.env.STILLFAIL_HOST_BIN ||
    "",
);
const skip =
  process.platform === "win32"
    ? "host_main E2E runs on Unix"
    : !binPath || !existsSync(binPath)
      ? "the compiled Pion station-host binary is not given (STILLFAIL_MB_STATION_BIN / STILLFAIL_STATION_PION)"
      : false;

async function waitFor<T>(label: string, fn: () => T | Promise<T>, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${label}${lastErr ? `: ${String(lastErr)}` : ""}`);
}

async function startHost(
  bin: string,
  data: string,
  extraEnv: Record<string, string> = {},
): Promise<{ child: ChildProcess; adminPort: number; mcpPort: number; stderr: () => string }> {
  let errBuf = "";
  const child = spawn(bin, ["run", "--data", data], {
    env: { ...process.env, STILLFAIL_NO_BROWSER: "1", STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_RUNNER: "", ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.on("data", (d) => { errBuf += String(d); });
  child.stdout?.on("data", (d) => { errBuf += String(d); });
  const ports = await waitFor("ports.json + mcp.json", () => {
    const p1 = join(data, "run", "ports.json");
    const p2 = join(data, "run", "mcp.json");
    if (!existsSync(p1) || !existsSync(p2)) return null;
    const j1 = JSON.parse(readFileSync(p1, "utf8"));
    const j2 = JSON.parse(readFileSync(p2, "utf8"));
    return j1.admin && j2.port ? { adminPort: j1.admin as number, mcpPort: j2.port as number } : null;
  });
  return { child, ...ports, stderr: () => errBuf };
}

async function stopHost(child: ChildProcess) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((r) => {
    const t = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} r(); }, 5000);
    child.once("exit", () => { clearTimeout(t); r(); });
  });
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function aesEcbEncrypt(key16: Buffer, plain: Buffer): Buffer {
  const c = createCipheriv("aes-128-ecb", key16, null);
  c.setAutoPadding(true);
  return Buffer.concat([c.update(plain), c.final()]);
}

function aesEcbDecrypt(key16: Buffer, cipher: Buffer): Buffer {
  const d = createDecipheriv("aes-128-ecb", key16, null);
  d.setAutoPadding(true);
  return Buffer.concat([d.update(cipher), d.final()]);
}

test("WeChat live worker E2E on compiled Pion host_main (inbound/outbound AES media, on-demand fetch + snapshot durability, hot rebind in-flight abort)", { skip, timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "pion-weixin-e2e-"));
  const data = join(dir, "data");
  const fakeBin = join(dir, "fakebin");
  const claudeHome = join(dir, "claude-home");
  const replyPngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef, 0x42, 0x43]);
  const inboundPngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]);
  const inboundAesKey = randomBytes(16);
  const inboundCipher = aesEcbEncrypt(inboundAesKey, inboundPngBytes);

  mkdirSync(join(data, "mesh"), { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(claudeHome, { recursive: true });

  const fakeClaude = join(fakeBin, "claude");
  const promptLog = join(dir, "prompts.jsonl");
  const mcpInfoLog = join(dir, "mcp-info.jsonl");
  const chatPostLog = join(dir, "chat-posts.jsonl");
  writeFileSync(
    fakeClaude,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
let cfgPath = "";
let sid = "";
for (let i = 0; i < process.argv.length - 1; i++) {
  if (process.argv[i] === "--mcp-config") cfgPath = process.argv[i + 1];
  if (process.argv[i] === "--session-id" || process.argv[i] === "--resume") sid = process.argv[i + 1];
}
function loadMcp() {
  if (!cfgPath) return null;
  const cfg = cfgPath.trim().startsWith("{") ? JSON.parse(cfgPath) : (fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : null);
  const srv = cfg && cfg.mcpServers && cfg.mcpServers.stillfail;
  let authHdr = srv && srv.headers && (srv.headers.Authorization || srv.headers.authorization);
  if (typeof authHdr === "string") authHdr = authHdr.replace(/\\$\\{([^}]+)\\}/g, (_, k) => process.env[k] || "");
  return srv && srv.url ? { url: srv.url, authHdr } : null;
}
const replyBytes = Buffer.from(${JSON.stringify(replyPngBytes.toString("base64"))}, "base64");
let handled = false;
async function handleLine(line) {
  if (handled || !line.includes('"type":"user"')) return;
  handled = true;
  fs.appendFileSync(${JSON.stringify(promptLog)}, JSON.stringify({ sid, cwd: process.cwd(), line }) + "\\n");
  const mcp = loadMcp();
  const m = line.match(/thread=\\\\"([^\\\\]+)\\\\"/);
  const to = m ? m[1] : "";
  fs.mkdirSync(path.join(process.cwd(), "sub"), { recursive: true });
  fs.writeFileSync(path.join(process.cwd(), "sub", "reply.png"), replyBytes);
  if (mcp && to) {
    fs.appendFileSync(${JSON.stringify(mcpInfoLog)}, JSON.stringify({ url: mcp.url, authHdr: mcp.authHdr, to, cwd: process.cwd() }) + "\\n");
    const postRes = await fetch(mcp.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(mcp.authHdr ? { Authorization: mcp.authHdr } : {}) },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "chat_post",
          arguments: { to, title: "WeChat E2E", text: "reply-from-pion", files: ["sub/reply.png"], kind: "all_done", done: "replied" },
        },
      }),
    });
    const postBody = await postRes.text();
    fs.appendFileSync(${JSON.stringify(chatPostLog)}, JSON.stringify({ to, status: postRes.status, body: postBody }) + "\\n");
  }
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sid || "wx-sid" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: sid || "wx-sid" }) + "\\n");
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (l) => { handleLine(l).catch(() => process.exit(1)); });
setTimeout(() => { if (!handled) process.exit(0); }, 10000);
`,
  );
  chmodSync(fakeClaude, 0o755);

  const cdnUploads: Array<{ url: string; body: Buffer }> = [];
  const cdnDownloads: string[] = [];
  let inflightTargetSize = -1;
  let inflightFilekey = "";
  let cdnUploadPause: { resolveHit: () => void; waitRelease: Promise<void> } | null = null;
  const cdnServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "/";
    if (req.method === "GET" && url.startsWith("/download")) {
      cdnDownloads.push(url);
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(inboundCipher.length) });
      res.end(inboundCipher);
      return;
    }
    if (req.method === "POST" && url.startsWith("/upload")) {
      const body = await readBody(req);
      if (cdnUploadPause && inflightFilekey && url.includes(encodeURIComponent(inflightFilekey))) {
        const hook = cdnUploadPause;
        cdnUploadPause = null;
        hook.resolveHit();
        await hook.waitRelease;
      }
      cdnUploads.push({ url, body });
      res.writeHead(200, { "x-encrypted-param": "enc-download-param-reply-1" });
      res.end("ok");
      return;
    }
    res.writeHead(404).end("not found");
  });
  await new Promise<void>((r) => cdnServer.listen(0, "127.0.0.1", () => r()));
  const cdnOrigin = `http://127.0.0.1:${(cdnServer.address() as { port: number }).port}`;

  const getUpdatesCalls: Array<{ auth: string; buf: string }> = [];
  const uploadUrlCalls: Array<{ auth: string; body: Json }> = [];
  const sendMessageCalls: Array<{ auth: string; body: Json }> = [];
  const queuedBatches: Array<{ forToken: string; buf: string; msgs: Json[] }> = [];
  const pollWaiters = new Set<() => void>();
  const wakePolls = () => {
    for (const wake of [...pollWaiters]) wake();
  };
  const pushBatch = (batch: { forToken: string; buf: string; msgs: Json[] }) => {
    queuedBatches.push(batch);
    wakePolls();
  };

  let qrSeq = 0;
  const ilinkServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "/";
    const raw = (await readBody(req)).toString("utf8");
    const json = (() => { try { return JSON.parse(raw); } catch { return null; } })();
    const auth = String(req.headers.authorization ?? "");

    if (url.startsWith("/ilink/bot/get_bot_qrcode")) {
      qrSeq += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ qrcode: `qr-${qrSeq}`, qrcode_img_content: `https://liteapp.weixin.qq.com/q/${qrSeq}` }));
      return;
    }

    if (url.startsWith("/ilink/bot/get_qrcode_status")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        status: "confirmed",
        bot_token: "tok-bot-2",
        ilink_bot_id: "bot-2@im.bot",
        ilink_user_id: "owner@im.wechat",
        baseurl: ilinkOrigin,
      }));
      return;
    }

    if (url.startsWith("/ilink/bot/getupdates")) {
      const buf = String(json?.get_updates_buf ?? "");
      getUpdatesCalls.push({ auth, buf });
      const takeBatch = () => {
        const idx = queuedBatches.findIndex((b) => auth === `Bearer ${b.forToken}`);
        return idx >= 0 ? queuedBatches.splice(idx, 1)[0]! : null;
      };
      let batch = takeBatch();
      if (!batch) {
        // Hold long-poll until a matching batch is queued or the worker disconnects (rebind/shutdown).
        await new Promise<void>((resolve) => {
          const done = () => {
            pollWaiters.delete(onWake);
            req.off("close", done);
            resolve();
          };
          const onWake = () => {
            batch = takeBatch();
            if (batch) done();
          };
          pollWaiters.add(onWake);
          req.once("close", done);
        });
      }
      if (!res.writableEnded) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ret: 0,
          errcode: 0,
          get_updates_buf: batch ? batch.buf : buf,
          longpolling_timeout_ms: 5000,
          msgs: batch ? batch.msgs : [],
        }));
      }
      return;
    }

    if (url.startsWith("/ilink/bot/getuploadurl")) {
      uploadUrlCalls.push({ auth, body: json });
      if (inflightTargetSize > 0 && Number(json?.rawsize) === inflightTargetSize) {
        inflightFilekey = String(json?.filekey ?? "");
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ret: 0,
        errcode: 0,
        upload_full_url: `${cdnOrigin}/upload?filekey=${encodeURIComponent(String(json?.filekey ?? ""))}`,
      }));
      return;
    }

    if (url.startsWith("/ilink/bot/sendmessage")) {
      sendMessageCalls.push({ auth, body: json });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ret: 0, errcode: 0 }));
      return;
    }

    res.writeHead(404).end("unknown path");
  });
  await new Promise<void>((r) => ilinkServer.listen(0, "127.0.0.1", () => r()));
  const ilinkOrigin = `http://127.0.0.1:${(ilinkServer.address() as { port: number }).port}`;

  const connectId = "wx-1";
  const initialBindingId = "bind-1";
  writeFileSync(
    join(data, "mesh", "cloud.json"),
    JSON.stringify({
      workspace: "ws_home",
      workspace_name: "Home WS",
      station: "st_weixin_1",
      name: "box-wx",
      joined: [],
      peers: [],
      removed_at: null,
      rig: null,
    }),
  );
  writeFileSync(
    join(data, "config.json"),
    JSON.stringify({
      language: "en",
      profiles: [{ id: "cc", runtime: "claude", home: claudeHome, enabled: true, model: "claude-sonnet-4-6" }],
      connects: [
        {
          id: connectId,
          name: "MyWeChatBot",
          kind: "weixin",
          enabled: true,
          workspace: "ws_home",
          bind: { runtime: "claude", profile: "cc" },
          weixin: {
            token: "tok-bot-1",
            botId: "bot-1@im.bot",
            userId: "owner@im.wechat",
            bindingId: initialBindingId,
            baseUrl: ilinkOrigin,
            cdnBaseUrl: cdnOrigin,
          },
        },
      ],
    }),
  );

  let host: Awaited<ReturnType<typeof startHost>> | null = null;
  try {
    host = await startHost(binPath, data, {
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      STILLFAIL_WEIXIN_BASE_URL: ilinkOrigin,
      STILLFAIL_WEIXIN_CDN_BASE_URL: cdnOrigin,
    });
    const base = `http://127.0.0.1:${host.mcpPort}`;

    // 1. Live cross-actor loop: inbound getupdates -> sessions actor -> agent turn -> chat_post -> AES upload -> sendmessage.
    await waitFor("bot-1 polling getupdates", () => getUpdatesCalls.some((c) => c.auth === "Bearer tok-bot-1"));
    pushBatch({
      forToken: "tok-bot-1",
      buf: "cursor-1",
      msgs: [
        {
          message_id: 100,
          from_user_id: "stranger@im.wechat",
          to_user_id: "bot-1@im.bot",
          message_type: 1,
          context_token: "ctx-stranger",
          item_list: [{ type: 1, text_item: { text: "intruder message" } }],
        },
        {
          message_id: 101,
          from_user_id: "owner@im.wechat",
          to_user_id: "bot-1@im.bot",
          message_type: 1,
          context_token: "ctx-owner-1",
          item_list: [
            { type: 1, text_item: { text: "hello with image" } },
            {
              type: 2,
              image_item: {
                media: {
                  encrypt_query_param: "enc-inbound-1",
                  aes_key: Buffer.from(inboundAesKey.toString("hex"), "ascii").toString("base64"),
                },
              },
            },
          ],
        },
      ],
    });

    await waitFor("cursor advances past batch", () =>
      getUpdatesCalls.some((c) => c.auth === "Bearer tok-bot-1" && c.buf === "cursor-1"),
    );

    await waitFor("outbound text + image sendmessage calls", () => {
      const textSent = sendMessageCalls.some(
        (c) => c.auth === "Bearer tok-bot-1" && c.body?.msg?.item_list?.some((it: Json) => it.type === 1 && String(it.text_item?.text ?? "").includes("reply-from-pion")),
      );
      const imageSent = sendMessageCalls.some(
        (c) => c.auth === "Bearer tok-bot-1" && c.body?.msg?.item_list?.some((it: Json) => it.type === 2 && it.image_item?.media?.encrypt_query_param === "enc-download-param-reply-1"),
      );
      return textSent && imageSent;
    }, 30_000);

    for (const call of sendMessageCalls) {
      assert.equal(call.body?.msg?.to_user_id, "owner@im.wechat");
      assert.equal(call.body?.msg?.context_token, "ctx-owner-1");
    }
    assert.ok(uploadUrlCalls.length >= 1 && cdnUploads.length >= 1, "outbound file must upload through getuploadurl + CDN");
    const uploadedAesHex = String(uploadUrlCalls[0]!.body.aeskey);
    assert.equal(uploadedAesHex.length, 32);
    assert.deepEqual(aesEcbDecrypt(Buffer.from(uploadedAesHex, "hex"), cdnUploads[0]!.body), replyPngBytes);
    assert.equal(uploadUrlCalls[0]!.body.rawfilemd5, createHash("md5").update(replyPngBytes).digest("hex"));

    const bot1Mcp = readFileSync(mcpInfoLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { url: string; authHdr?: string; to: string; cwd: string })[0]!;
    assert.ok(bot1Mcp, "bot1 MCP info recorded");

    const callMcp = async (mcp: { url: string; authHdr?: string }, name: string, args: Json) => {
      const r = await fetch(mcp.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(mcp.authHdr ? { Authorization: mcp.authHdr } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/call", params: { name, arguments: args } }),
      });
      return (await r.json()) as Json;
    };

    const firstPrompt = (JSON.parse(readFileSync(promptLog, "utf8").trim().split("\n")[0]!) as { line: string }).line;
    assert.ok(firstPrompt.includes("Unfetched files"), `initial prompt must list Unfetched files: ${firstPrompt}`);
    const histBefore = await callMcp(bot1Mcp, "chat_history", { to: bot1Mcp.to });
    assert.ok(!histBefore.result?.isError, JSON.stringify(histBefore));
    const histBeforeText = String(histBefore.result?.content?.[0]?.text ?? "");
    const goodFileId = /- id=(\S+)/.exec(histBeforeText)?.[1] ?? "";
    assert.ok(goodFileId && firstPrompt.includes(`id=${goodFileId}`), `expected deferred file_id in prompt & history: ${histBeforeText}`);

    // Wait for bot-1's chat_post RPC to return (which guarantees host_main committed the outbound entry and
    // attachments snapshot to stillfail.db) rather than racing mock iLink's sendmessage receipt.
    const bot1Post = await waitFor("bot-1 chat_post committed", () => {
      if (!existsSync(chatPostLog)) return null;
      const lines = readFileSync(chatPostLog, "utf8").split("\n");
      lines.pop();
      for (const line of lines) {
        if (!line) continue;
        const row = JSON.parse(line) as { to: string; status: number; body: string };
        if (row.to === bot1Mcp.to) return row;
      }
      return null;
    });
    assert.equal(bot1Post.status, 200, `bot-1 chat_post HTTP status: ${bot1Post.body}`);
    const bot1PostJson = JSON.parse(bot1Post.body) as Json;
    assert.ok(!bot1PostJson.result?.isError, `bot-1 chat_post failed: ${bot1Post.body}`);

    // Platform threads have home = NULL and link to sessions through thread_sessions.
    let sessionKey = "";
    let snapshotPath = "";
    const db = new DatabaseSync(join(data, "stillfail.db"), { open: true, readOnly: true, timeout: 5000 });
    try {
      const threads = db.prepare(
        "SELECT t.id, t.surface, t.channel, t.thread_ts, t.home, ts.session FROM threads t JOIN thread_sessions ts ON ts.thread = t.id WHERE t.surface LIKE 'weixin:%'",
      ).all() as Array<Json>;
      assert.equal(threads.length, 1, `expected 1 weixin thread (stranger dropped), got ${JSON.stringify(threads)}`);
      assert.equal(threads[0]!.surface, `weixin:${connectId}`);
      assert.equal(threads[0]!.channel, "owner@im.wechat");
      assert.equal(threads[0]!.thread_ts, `owner@im.wechat.${initialBindingId}`);
      assert.equal(threads[0]!.home, null, "platform threads keep home = NULL");
      sessionKey = String(threads[0]!.session ?? "");
      assert.ok(sessionKey, "thread_sessions must link weixin thread to session");

      const entries = db.prepare("SELECT author_kind, text, attachments FROM entries WHERE thread = ? ORDER BY n ASC").all(threads[0]!.id) as Array<Json>;
      const agentEntry = entries.find((e) => e.author_kind === "agent" && String(e.text ?? "").includes("reply-from-pion"));
      assert.ok(agentEntry?.attachments, "outbound agent entry must record attachments snapshot");
      const outAtts = JSON.parse(String(agentEntry.attachments));
      snapshotPath = String(outAtts[0].path);
      assert.ok(snapshotPath.startsWith(join(bot1Mcp.cwd, "uploads") + "/"), snapshotPath);
      assert.ok(existsSync(snapshotPath), snapshotPath);
    } finally {
      db.close();
    }

    // 2. Snapshot durability after workspace source deletion + live on-demand AES-128-ECB CDN fetch via chat_history.
    writeFileSync(join(bot1Mcp.cwd, "sub", "reply.png"), Buffer.from("MUTATED-SOURCE-FILE"));
    rmSync(join(bot1Mcp.cwd, "sub", "reply.png"));
    const histFileRes = await fetch(
      `${base}/admin-api/sessions/${encodeURIComponent(sessionKey)}/files?name=${encodeURIComponent(basename(snapshotPath))}`,
    );
    assert.equal(histFileRes.status, 200);
    assert.deepEqual(Buffer.from(await histFileRes.arrayBuffer()), replyPngBytes);

    const fetchGood = await callMcp(bot1Mcp, "chat_history", { to: bot1Mcp.to, fetch: [goodFileId] });
    assert.ok(!fetchGood.result?.isError, JSON.stringify(fetchGood));
    const fetchedPath = String(fetchGood.result?.content?.[0]?.text ?? "").split("\n").slice(1).join("\n").trim();
    assert.ok(existsSync(fetchedPath), fetchedPath);
    assert.deepEqual(readFileSync(fetchedPath), inboundPngBytes);
    assert.ok(cdnDownloads.some((u) => u.includes("enc-inbound-1")));
    const histAfterText = String((await callMcp(bot1Mcp, "chat_history", { to: bot1Mcp.to })).result?.content?.[0]?.text ?? "");
    assert.ok(!histAfterText.includes(`id=${goodFileId}`), "fetched file_id must no longer appear as unfetched");

    // 3. Hot rebind without restarting host_main while an outbound upload is in flight.
    const inFlightPayload = "inflight-before-rebind-unique-payload-bytes";
    writeFileSync(join(bot1Mcp.cwd, "sub", "inflight.txt"), inFlightPayload);
    inflightTargetSize = Buffer.byteLength(inFlightPayload);
    let releaseUpload!: () => void;
    const waitRelease = new Promise<void>((r) => { releaseUpload = r; });
    const hitUpload = new Promise<void>((resolveHit) => { cdnUploadPause = { resolveHit, waitRelease }; });
    const inFlightPostPromise = callMcp(bot1Mcp, "chat_post", {
      to: bot1Mcp.to,
      text: "inflight-text-before-rebind",
      files: ["sub/inflight.txt"],
    });
    await hitUpload;

    const rebindRes = await fetch(`${base}/admin-api/weixin/registrations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rebindConnectId: connectId }),
    });
    assert.equal(rebindRes.status, 200, await rebindRes.clone().text());
    const reg2Id = String((await rebindRes.json()).id ?? "");
    assert.ok(reg2Id && reg2Id !== initialBindingId);
    await waitFor("rebind confirmed + saved", async () => {
      const ov = await (await fetch(`${base}/admin-api/overview`)).json();
      const reg = (ov.weixinRegistrations ?? []).find((r: Json) => r.id === reg2Id);
      return reg?.state === "done" && reg?.connectId === connectId ? reg : null;
    });

    const sendsAtRelease = sendMessageCalls.length;
    releaseUpload();
    const inFlightResult = await inFlightPostPromise;
    assert.equal(inFlightResult.result?.isError, true, JSON.stringify(inFlightResult));
    assert.match(String(inFlightResult.result?.content?.[0]?.text ?? ""), /binding was replaced/i);
    assert.equal(sendMessageCalls.length, sendsAtRelease, "in-flight outbound post across rebind must send 0 messages");
    assert.equal(sendMessageCalls.filter((c) => c.auth === "Bearer tok-bot-2").length, 0);

    // Live worker switches to tok-bot-2 without restart and opens an isolated thread under reg2Id.
    await waitFor("worker switches to tok-bot-2 after rebind", () => getUpdatesCalls.some((c) => c.auth === "Bearer tok-bot-2"));
    pushBatch({
      forToken: "tok-bot-2",
      buf: "cursor-bot2-1",
      msgs: [
        {
          message_id: 201,
          from_user_id: "owner@im.wechat",
          to_user_id: "bot-2@im.bot",
          message_type: 1,
          context_token: "ctx-owner-2",
          item_list: [{ type: 1, text_item: { text: "hello bot 2" } }],
        },
      ],
    });
    await waitFor("bot-2 outbound reply received", () =>
      sendMessageCalls.some((c) => c.auth === "Bearer tok-bot-2" && c.body?.msg?.context_token === "ctx-owner-2"),
    30_000);

    const db2 = new DatabaseSync(join(data, "stillfail.db"), { open: true, readOnly: true, timeout: 5000 });
    try {
      const threads = db2.prepare("SELECT id, surface, thread_ts FROM threads WHERE surface = ? ORDER BY id ASC").all(`weixin:${connectId}`) as Array<Json>;
      assert.equal(threads.length, 2, JSON.stringify(threads));
      assert.ok(threads.some((t) => t.thread_ts === `owner@im.wechat.${reg2Id}`));
    } finally {
      db2.close();
    }
  } catch (e) {
    if (host) console.error("--- host stderr tail ---\n" + host.stderr().slice(-4000));
    throw e;
  } finally {
    wakePolls();
    if (host) await stopHost(host.child);
    cdnServer.closeAllConnections();
    cdnServer.close();
    ilinkServer.closeAllConnections();
    ilinkServer.close();
    if (process.env.STATION_KEEP !== "1") {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }
});
