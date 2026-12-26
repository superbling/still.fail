// Multi-station real-binary QUIC, /peer HTTP/WS proxy, peer_forward 16 MiB backpressure,
// concurrent local attachment copy, and ReadIndexBuilder background-thread E2E tests.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import { connect as tcpConnect, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { freePort } from "../../../station/test/free-port.ts";

const { WebSocket, WebSocketServer } = createRequire(new URL("../../../station/package.json", import.meta.url))("ws");
const binary = process.env.STILLFAIL_MB_STATION_BIN || process.argv[2];

const sha = (buf) => createHash("sha256").update(buf).digest("hex");

function later() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

// A station here finds no agent of the machine's: one found would be run, and outlive the station that ran it.
const stationEnv = (home) => ({
  ...process.env, HOME: home, PATH: "/usr/bin:/bin",
  STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
});

async function until(check, ms = 12000) {
  const deadline = Date.now() + ms;
  let reason;
  do {
    try { return await check(); } catch (e) { reason = e; }
    await delay(30);
  } while (Date.now() < deadline);
  throw reason;
}

async function listen(server, host = "127.0.0.1") {
  server.listen(0, host);
  await once(server, "listening");
  return server.address().port;
}

async function hasV6() {
  const s = createTcpServer();
  try {
    await new Promise((resolve, reject) => { s.once("error", reject); s.listen(0, "::1", resolve); });
    await new Promise((r) => s.close(r));
    return true;
  } catch {
    return false;
  }
}

function dialTcp(port) {
  return new Promise((resolve, reject) => {
    const socket = tcpConnect({ host: "127.0.0.1", port });
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

async function sendTcp(socket, data) {
  for (let off = 0; off < data.length; off += 64 * 1024) {
    const slice = data.subarray(off, off + 64 * 1024);
    if (!socket.write(slice)) await once(socket, "drain");
  }
  socket.end();
}

function readAllTcp(socket, slow = false) {
  return new Promise((resolve, reject) => {
    const parts = [];
    socket.on("data", (chunk) => {
      parts.push(chunk);
      if (slow) {
        socket.pause();
        setImmediate(() => socket.resume());
      }
    });
    socket.on("end", () => resolve(Buffer.concat(parts)));
    socket.on("error", reject);
  });
}

async function bootPair(tag) {
  const shortTag = tag.replace(/[^a-z0-9]/gi, "").slice(0, 6) || "e2e";
  const root = await mkdtemp(join("/tmp", `w7-${shortTag}-`));
  const server = createHttpServer((_req, res) => { res.statusCode = 404; res.end(); });
  const sockets = new WebSocketServer({ server });
  const live = new Set();
  const close = async () => {
    const children = [...live];
    for (const p of children) {
      try { p.child.kill("SIGTERM"); } catch {}
    }
    const deadline = setTimeout(() => {
      for (const p of live) {
        try { p.child.kill("SIGKILL"); } catch {}
      }
    }, 5000);
    await Promise.allSettled(children.map((p) => p.ended));
    clearTimeout(deadline);
    for (const client of sockets.clients) {
      try { client.terminate(); } catch {}
    }
    try { sockets.close(); } catch {}
    try { server.close(); } catch {}
    await rm(root, { recursive: true, force: true });
  };
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const peers = [];
  for (const [name, build] of [["alpha", "41"], ["beta", "42"]]) {
    const dir = join(root, name);
    const id = execFileSync(binary, ["id", "--data", dir], { encoding: "utf8" }).trim();
    await writeFile(join(dir, "BUILD"), build);
    await mkdir(join(dir, "homes/local"), { recursive: true });
    await writeFile(join(dir, "homes/local/.credentials.json"), "{}");
    await writeFile(join(dir, "config.json"), JSON.stringify({
      profiles: [{ id: "local", runtime: "claude", home: "homes/local" }],
      language: "en",
      maxNudges: 0,
    }));
    peers.push({ id, name, ips: [], dir });
  }
  const hiddenFrom = new Map();
  const rowsFor = (viewer) => peers
    .filter((p) => p.ips.length > 0 && !(hiddenFrom.get(viewer.id)?.has(p.id)))
    .map(({ id, name, ips }) => ({ id, name, ips }));
  const place = (peer) => ({
    workspace: "team", workspace_name: "Team", name: peer.name,
    peers: rowsFor(peer), relay_urls: [], relay_url: "", revocations: [], grant_keys: null,
  });
  const presence = new Map();
  const pushPeers = () => {
    for (const peer of peers) {
      const ws = presence.get(peer.id);
      if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "state", ...place(peer) }));
    }
  };
  sockets.on("connection", (ws, req) => {
    const peer = peers.find((p) => p.id === req.headers["x-stillfail-station"]);
    if (!peer) return ws.close();
    presence.set(peer.id, ws);
    ws.on("close", () => { if (presence.get(peer.id) === ws) presence.delete(peer.id); });
    ws.send(JSON.stringify({ type: "state", ...place(peer) }));
    ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
  });
  const boot = async (p) => {
    p.ips = [];
    presence.delete(p.id);
    let stderrText = "";
    p.child = spawn(binary, ["run", "--data", p.dir, "--app", p.dir], {
      env: stationEnv(root),
      stdio: ["ignore", "ignore", "pipe"],
    });
    p.child.stderr.on("data", (chunk) => { stderrText += String(chunk); });
    live.add(p);
    p.ended = once(p.child, "exit");
    p.ended.then(() => live.delete(p));
    p.port = await until(async () => JSON.parse(await readFile(join(p.dir, "run/mcp.json"), "utf8")).port);
    await until(async () => {
      const m = [...stderrText.matchAll(/mesh listening[^\n]*?sockets=[^\n]*?127\.0\.0\.1:(\d+)/g)].at(-1);
      assert.ok(m, `mesh listening not seen for ${p.name}`);
      p.ips = [`127.0.0.1:${m[1]}`];
    });
    await until(async () => {
      assert.equal(JSON.parse(await readFile(join(p.dir, "run/presence.json"), "utf8")).online, true);
      assert.equal(presence.get(p.id)?.readyState, 1);
    });
    pushPeers();
    const boundAddr = p.ips[0];
    for (const peer of live) {
      if (hiddenFrom.get(peer.id)?.has(p.id)) continue;
      await until(async () => {
        const ps = JSON.parse(await readFile(join(peer.dir, "mesh/cloud.json"), "utf8")).peers;
        const entry = Array.isArray(ps) ? ps.find((x) => x.id === p.id) : null;
        assert.equal(entry?.ips?.[0], boundAddr);
      });
    }
  };
  for (const p of peers) {
    await writeFile(join(p.dir, "mesh/cloud.json"), JSON.stringify({ origin, station: p.id, ...place(p) }));
    await boot(p);
  }
  const [alpha, beta] = peers;
  async function request(path, body, token, host = alpha) {
    const reply = await fetch(`http://127.0.0.1:${host.port}${path}`, {
      method: "POST", signal: AbortSignal.timeout(15000),
      headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
      body: JSON.stringify(body),
    });
    assert.equal(reply.status, 200, `POST ${path} returned ${reply.status}`);
    return reply.json();
  }
  await request("/admin-api/sessions", { title: "Peer caller", runtime: "claude", profile: "local" });
  const db = new DatabaseSync(join(alpha.dir, "stillfail.db"), { readOnly: true, timeout: 5000 });
  let token;
  try { ({ token } = db.prepare("SELECT token FROM sessions LIMIT 1").get()); } finally { db.close(); }
    const mcp = async (name, args, caller = token, host = alpha) => {
      const response = await request("/mcp", { jsonrpc: "2.0", method: "tools/call", id: 1, params: { name, arguments: args } }, caller, host);
      assert.ok(response.result, JSON.stringify(response));
      return response.result;
    };
    return { root, alpha, beta, token, request, mcp, boot, pushPeers, hiddenFrom, close };
  } catch (err) {
    await close();
    throw err;
  }
}

test("peer-http E2E: two-station loopback /peer/<station>/<port> HTTP bodies, SSE streaming, redirects, WebSocket, roster cut, and offline refusal", async () => {
  const s = await bootPair("peer-http");
  const next = [later(), later(), later()];
  const hold = later();
  const web = createHttpServer((req, res) => {
    const url = req.url ?? "/";
    if (url === "/hello?x=1") {
      res.writeHead(200, { "content-type": "text/plain", "x-seen": `${req.headers.host} ${req.headers.authorization}` }).end("hello");
      return;
    }
    if (url === "/echo") {
      const h = createHash("sha256");
      let size = 0;
      req.on("data", (c) => { h.update(c); size += c.length; });
      req.on("end", () => res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ size, sha: h.digest("hex"), length: req.headers["content-length"] ?? null })));
      return;
    }
    if (url === "/big") {
      res.writeHead(200, { "content-length": String(8 * 1024 * 1024) });
      const chunk = Buffer.alloc(64 * 1024, 7);
      let left = 128;
      const pump = () => {
        while (left > 0) {
          left--;
          if (!res.write(chunk)) { res.once("drain", pump); return; }
        }
        res.end();
      };
      pump();
      return;
    }
    if (url === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: 0\n\n");
      void (async () => {
        for (const [i, n] of next.entries()) {
          await n.promise;
          res.write(`data: ${i + 1}\n\n`);
        }
        res.end();
      })();
      return;
    }
    if (url === "/old") {
      res.writeHead(302, { location: `http://localhost:${web.address().port}/hello?x=1` }).end();
      return;
    }
    if (url === "/hold") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("start");
      void hold.promise.then(() => res.end());
      return;
    }
    res.writeHead(404).end();
  });
  const webPort = await listen(web);
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1", handleProtocols: (p) => (p.has("chat") ? "chat" : false) });
  await once(wss, "listening");
  const wsPort = wss.address().port;
  const wsClosed = later();
  wss.on("connection", (ws, req) => {
    ws.send(`hi ${req.headers.authorization}`);
    ws.on("message", (data, binaryFrame) => ws.send(binaryFrame ? data : `echo ${data}`, { binary: binaryFrame }));
    ws.on("close", (code, reason) => wsClosed.resolve([code, reason.toString()]));
  });
  const base = `http://127.0.0.1:${s.alpha.port}/peer`;
  try {
    // 1. Basic GET with Host rewrite, Authorization forwarding, case-insensitive name & station ID.
    const hello = await fetch(`${base}/beta/${webPort}/hello?x=1`, { headers: { authorization: "Bearer svc" } });
    assert.equal(hello.status, 200);
    assert.equal(await hello.text(), "hello");
    assert.equal(hello.headers.get("x-seen"), `localhost:${webPort} Bearer svc`);
    assert.equal(await (await fetch(`${base}/${s.beta.id}/${webPort}/hello?x=1`)).text(), "hello");
    assert.equal(await (await fetch(`${base}/BETA/${webPort}/hello?x=1`)).text(), "hello");

    // 2. 3 MiB+ POST upload + chunked streaming upload.
    const upload = randomBytes(3 * 1024 * 1024 + 17);
    const sent = await fetch(`${base}/beta/${webPort}/echo`, { method: "POST", body: upload });
    assert.equal(sent.status, 201);
    assert.deepEqual(await sent.json(), { size: upload.length, sha: sha(upload), length: String(upload.length) });
    const chunked = await fetch(`${base}/beta/${webPort}/echo`, {
      method: "POST",
      body: new ReadableStream({ start: (c) => { c.enqueue(new Uint8Array([1, 2, 3])); c.close(); } }),
      duplex: "half",
    });
    assert.deepEqual(await chunked.json(), { size: 3, sha: sha(Buffer.from([1, 2, 3])), length: null });

    // 3. 8 MiB download.
    const big = Buffer.from(await (await fetch(`${base}/beta/${webPort}/big`)).arrayBuffer());
    assert.equal(big.length, 8 * 1024 * 1024);
    assert.ok(big.every((b) => b === 7));

    // 4. Incremental SSE streaming (each event released only after previous arrives).
    const events = await fetch(`${base}/beta/${webPort}/events`);
    assert.equal(events.headers.get("content-type"), "text/event-stream");
    const reader = events.body.getReader();
    let got = "";
    for (let i = 0; i <= next.length; i++) {
      while (!got.includes(`data: ${i}\n\n`)) {
        const part = await reader.read();
        assert.equal(part.done, false);
        got += Buffer.from(part.value).toString();
      }
      next[i]?.resolve();
    }
    assert.equal((await reader.read()).done, true);

    // 5. Redirect rewriting stays under /peer/<station>/<port>.
    const moved = await fetch(`${base}/beta/${webPort}/old`, { redirect: "manual" });
    assert.equal(moved.status, 302);
    assert.equal(moved.headers.get("location"), `/peer/beta/${webPort}/hello?x=1`);
    assert.equal(await (await fetch(`${base}/beta/${webPort}/old`)).text(), "hello");

    // 6. WebSocket subprotocol, text + binary echo, close propagation both ways, and 502 when closed.
    const ws = new WebSocket(`ws://127.0.0.1:${s.alpha.port}/peer/beta/${wsPort}/socket`, ["chat"], { headers: { authorization: "Bearer svc" } });
    const more = () => new Promise((r) => ws.once("message", r));
    const first = more();
    await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
    assert.equal(ws.protocol, "chat");
    const heard = [String(await first)];
    ws.send("one");
    heard.push(String(await more()));
    ws.send(Buffer.from([0, 1, 2]));
    assert.deepEqual([...(await more())], [0, 1, 2]);
    assert.deepEqual(heard, ["hi Bearer svc", "echo one"]);
    const done = new Promise((r) => ws.once("close", (code, reason) => r([code, reason.toString()])));
    ws.close(4000, "bye");
    assert.deepEqual(await wsClosed.promise, [4000, "bye"]);
    assert.deepEqual(await done, [4000, "bye"]);

    wss.removeAllListeners("connection");
    wss.on("connection", (w) => w.close(4001, "enough"));
    const second = new WebSocket(`ws://127.0.0.1:${s.alpha.port}/peer/beta/${wsPort}/`);
    assert.deepEqual(await new Promise((r) => second.once("close", (code, reason) => r([code, reason.toString()]))), [4001, "enough"]);

    wss.close();
    const none = new WebSocket(`ws://127.0.0.1:${s.alpha.port}/peer/beta/${wsPort}/`);
    const badStatus = await new Promise((r) => none.once("unexpected-response", (_q, res) => r(res.statusCode ?? 0)));
    assert.equal(badStatus, 502);

    // 7. Roster removal cuts active peer HTTP stream on beta.
    const heldRes = await fetch(`${base}/beta/${webPort}/hold`);
    const heldReader = heldRes.body.getReader();
    assert.equal(Buffer.from((await heldReader.read()).value).toString(), "start");
    s.hiddenFrom.set(s.beta.id, new Set([s.alpha.id]));
    s.pushPeers();
    await assert.rejects(heldReader.read());

    // 8. Unresponsive peer (SIGSTOP) returns strict 504 + offline wording; stopped peer (SIGTERM) returns 502.
    s.hiddenFrom.delete(s.beta.id);
    s.pushPeers();
    if (process.platform !== "win32") {
      s.beta.child.kill("SIGSTOP");
      try {
        const timedOut = await fetch(`${base}/beta/${webPort}/hello?x=1`, { signal: AbortSignal.timeout(30000) });
        const detail = await timedOut.text();
        assert.equal(timedOut.status, 504, `expected 504 for timed-out peer, got ${timedOut.status}: ${detail}`);
        assert.match(detail, /station beta did not answer .*offline/);
      } finally {
        s.beta.child.kill("SIGCONT");
      }
    }
    s.beta.child.kill("SIGTERM");
    assert.deepEqual(await s.beta.ended, [0, null]);
    const offline = await fetch(`${base}/beta/${webPort}/hello?x=1`, { signal: AbortSignal.timeout(25000) });
    assert.ok(offline.status === 502 || offline.status === 504, `expected 502/504 for stopped peer, got ${offline.status}`);
  } finally {
    hold.resolve();
    wss.close();
    web.closeAllConnections();
    web.close();
    await s.close();
  }
});

test("peer-forward E2E: 16 MiB bidirectional backpressure, HTTP/WS passthrough, IPv4/IPv6 loopback dial, tool validation, and offline state", async () => {
  const s = await bootPair("peer-fwd");
  const DOWN = randomBytes(16 * 1024 * 1024 + 11);
  const echoTcp = createTcpServer({ allowHalfOpen: true }, (socket) => {
    const h = createHash("sha256");
    let size = 0;
    socket.on("data", (c) => {
      h.update(c);
      size += c.length;
      socket.pause();
      setImmediate(() => socket.resume());
    });
    socket.on("end", () => void sendTcp(socket, Buffer.concat([Buffer.from(`${size} ${h.digest("hex")}\n`), DOWN])));
    socket.on("error", () => {});
  });
  const tcpPort = await listen(echoTcp);

  const web = createHttpServer((req, res) => {
    if (req.url === "/") { res.writeHead(200, { "content-type": "text/html", "set-cookie": "sid=1; Path=/" }).end("<script src=\"/assets/app.js\"></script>"); return; }
    if (req.url === "/assets/app.js") { res.writeHead(200, { "content-type": "text/javascript", "x-host": req.headers.host ?? "", "x-cookie": req.headers.cookie ?? "" }).end("console.log(1)"); return; }
    if (req.url === "/app") { res.writeHead(302, { location: "/login" }).end(); return; }
    if (req.url === "/login") { res.end("login"); return; }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ server: web });
  wss.on("connection", (ws, req) => {
    ws.send(`hi ${req.url}`);
    ws.on("message", (data, binaryFrame) => ws.send(data, { binary: binaryFrame }));
  });
  const webPort = await listen(web);

  const fwd = async (args) => {
    const r = await s.mcp("peer_forward", args);
    return { text: r.content[0].text, isError: Boolean(r.isError) };
  };
  try {
    // 1. 16 MiB bidirectional streaming with slow reader & half-close over real QUIC.
    const openedRes = await fwd({ station: "beta", port: tcpPort });
    assert.equal(openedRes.isError, false, openedRes.text);
    const opened = JSON.parse(openedRes.text);
    const localPort = Number(opened.local.split(":")[1]);
    assert.notEqual(localPort, tcpPort, "taken port falls back to ephemeral local port");
    const up = randomBytes(16 * 1024 * 1024 + 7);
    const client = await dialTcp(localPort);
    const answerP = readAllTcp(client, true);
    await sendTcp(client, up);
    const got = await answerP;
    const nl = got.indexOf(10);
    assert.equal(got.subarray(0, nl).toString(), `${up.length} ${sha(up)}`);
    assert.equal(sha(got.subarray(nl + 1)), sha(DOWN));
    await until(async () => {
      const listed = JSON.parse((await fwd({})).text);
      assert.equal(listed[0].station, "beta");
      assert.equal(listed[0].served, 1);
    });
    const closed = await fwd({ close: localPort });
    assert.equal(closed.isError, false);
    assert.match(closed.text, new RegExp(`Closed 127\\.0\\.0\\.1:${localPort}`));

    // 2. HTTP + WebSocket passthrough with Origin allowed and duplicate open idempotent.
    const webOpen = JSON.parse((await fwd({ station: "beta", port: webPort })).text);
    const webLocal = Number(webOpen.local.split(":")[1]);
    const page = await fetch(webOpen.url);
    assert.equal(await page.text(), "<script src=\"/assets/app.js\"></script>");
    assert.equal(page.headers.get("set-cookie"), "sid=1; Path=/");
    const asset = await fetch(`${webOpen.url}assets/app.js`, { headers: { cookie: "sid=1" } });
    assert.equal(await asset.text(), "console.log(1)");
    assert.equal(asset.headers.get("x-host"), `127.0.0.1:${webLocal}`);
    assert.equal(asset.headers.get("x-cookie"), "sid=1");
    const moved = await fetch(`${webOpen.url}app`, { redirect: "manual" });
    assert.equal(moved.headers.get("location"), "/login");
    const ws = new WebSocket(`ws://127.0.0.1:${webLocal}/hmr`, { origin: `http://127.0.0.1:${webLocal}` });
    const first = new Promise((r) => ws.once("message", (d) => r(String(d))));
    await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
    assert.equal(await first, "hi /hmr");
    const echoed = new Promise((r) => ws.once("message", (d) => r(d)));
    ws.send(Buffer.from([1, 2, 3]));
    assert.deepEqual([...(await echoed)], [1, 2, 3]);
    ws.close();
    const dup = JSON.parse((await fwd({ station: "beta", port: webPort })).text);
    assert.equal(dup.note, "already forwarded");
    await fwd({ close: webLocal });

    // 3. IPv4-only and IPv6-only loopback dial on beta (explicit local_port avoids same-machine 127.0.0.1:p self-loop).
    const v6 = await hasV6();
    for (const host of v6 ? ["127.0.0.1", "::1"] : ["127.0.0.1"]) {
      const srv = createTcpServer((sock) => { sock.on("error", () => {}); sock.end(`hello from ${host}`); });
      const p = await listen(srv, host);
      const wantLocal = await freePort();
      try {
        const f = JSON.parse((await fwd({ station: "beta", port: p, local_port: wantLocal })).text);
        assert.equal(f.local, `127.0.0.1:${wantLocal}`);
        const c = await dialTcp(wantLocal);
        c.end();
        assert.equal((await readAllTcp(c)).toString(), `hello from ${host}`);
        // Explicit local_port collision is refused.
        const taken = await fwd({ station: "beta", port: webPort, local_port: wantLocal });
        assert.equal(taken.isError, true);
        assert.match(taken.text, new RegExp(`127\\.0\\.0\\.1:${wantLocal} is taken here`));
        await fwd({ close: wantLocal });
      } finally {
        await new Promise((r) => srv.close(r));
      }
    }

    // 4. Unused remote port + offline station detection (explicit local_port avoids same-machine 127.0.0.1:unused self-loop).
    const unused = await freePort();
    const uWant = await freePort();
    const uf = JSON.parse((await fwd({ station: "beta", port: unused, local_port: uWant })).text);
    const uLocal = Number(uf.local.split(":")[1]);
    const uc = await dialTcp(uLocal);
    uc.on("error", () => {});
    const uBytes = await new Promise((r) => {
      const ps = [];
      uc.on("data", (d) => ps.push(d));
      uc.on("close", () => r(Buffer.concat(ps).toString()));
    });
    assert.equal(uBytes, "");
    await fwd({ close: uLocal });

    // Validation errors.
    assert.equal((await fwd({ station: "beta" })).isError, true);
    assert.equal((await fwd({ close: 1, port: 2 })).isError, true);
  } finally {
    wss.close();
    web.closeAllConnections();
    web.close();
    echoTcp.close();
    await s.close();
  }
});

test("peer, peer-gone & peer-streams E2E: concurrent QUIC multiplexing, slow-request non-blocking, and abrupt SIGKILL vanish with reconnect", async () => {
  const s = await bootPair("peer-quic");
  try {
    // 1. Warm up once after boot, then run 3 waves of 3 concurrent peer RPCs over real QUIC
    //    proving concurrent multiplexing and full slot release between waves.
    await until(async () => {
      const warm = await s.mcp("station_list", { station: "beta" });
      assert.equal(Boolean(warm.isError), false, warm.content[0].text);
      assert.equal(JSON.parse(warm.content[0].text).version, "0.1.42");
    });
    for (let wave = 0; wave < 3; wave++) {
      const batch = await Promise.all(Array.from({ length: 3 }, () => s.mcp("station_list", { station: "beta" })));
      for (const res of batch) {
        assert.equal(Boolean(res.isError), false, res.content[0].text);
        assert.equal(JSON.parse(res.content[0].text).version, "0.1.42");
      }
    }

    // 2. Abrupt SIGKILL vanish of beta -> alpha detects dead peer promptly (not hanging), then reconnects cleanly when beta restarts.
    s.beta.child.kill("SIGKILL");
    await s.beta.ended;
    const gone = await s.mcp("station_list", { station: "beta" });
    assert.equal(Boolean(gone.isError), true, "expected error after beta SIGKILL");

    await s.boot(s.beta);
    await until(async () => {
      const back = await s.mcp("station_list", { station: "beta" });
      assert.equal(Boolean(back.isError), false, back.content[0].text);
      assert.equal(JSON.parse(back.content[0].text).version, "0.1.42");
    });
  } finally {
    await s.close();
  }
});

test("peer-file-names E2E: simultaneous local session_send posts with identical filenames never overwrite each other", async () => {
  const s = await bootPair("pfn");
  try {
    await s.request("/admin-api/sessions", { title: "Receiver chat", runtime: "claude", profile: "local" });
    const db = new DatabaseSync(join(s.alpha.dir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    let sender, receiver;
    try {
      sender = db.prepare("SELECT key, token, workspace FROM sessions WHERE title=?").get("Peer caller");
      receiver = db.prepare("SELECT key, workspace FROM sessions WHERE title=?").get("Receiver chat");
    } finally { db.close(); }
    await mkdir(join(sender.workspace, "before"), { recursive: true });
    await mkdir(join(sender.workspace, "after"), { recursive: true });
    await writeFile(join(sender.workspace, "before/report.txt"), "first contents");
    await writeFile(join(sender.workspace, "after/report.txt"), "second contents");

    // Fire two simultaneous session_send calls with identical basenames ("report.txt") onto WaitPool threads.
    const [r1, r2] = await Promise.all([
      s.mcp("session_send", { to: receiver.key, text: "first", files: ["before/report.txt"] }, sender.token),
      s.mcp("session_send", { to: receiver.key, text: "second", files: ["after/report.txt"] }, sender.token),
    ]);
    assert.equal(Boolean(r1.isError), false, r1.content[0].text);
    assert.equal(Boolean(r2.isError), false, r2.content[0].text);

    const uploadsDir = join(receiver.workspace, "uploads");
    const files = (await readdir(uploadsDir)).filter((f) => f.endsWith("report.txt"));
    assert.equal(files.length, 2, `expected 2 distinct report.txt copies, got ${JSON.stringify(files)}`);
    const contents = (await Promise.all(files.map((f) => readFile(join(uploadsDir, f), "utf8")))).sort();
    assert.deepEqual(contents, ["first contents", "second contents"]);
  } finally {
    await s.close();
  }
});

test("workspace-activity & workspace-up-jobs-reader E2E: real ReadIndexBuilder background thread retries past SQLITE_BUSY write lock and exits cleanly on SIGTERM", async () => {
  const root = await mkdtemp(join(tmpdir(), "w7-idx-"));
  const dir = join(root, "alpha");
  const id = execFileSync(binary, ["id", "--data", dir], { encoding: "utf8" }).trim();
  await writeFile(join(dir, "BUILD"), "41");
  await mkdir(join(dir, "homes/local"), { recursive: true });
  await writeFile(join(dir, "homes/local/.credentials.json"), "{}");
  await writeFile(join(dir, "config.json"), JSON.stringify({
    profiles: [{ id: "local", runtime: "claude", home: "homes/local" }],
    language: "en",
  }));
  const spawnHost = () => {
    const child = spawn(binary, ["run", "--data", dir, "--app", dir], {
      env: stationEnv(root),
      stdio: ["ignore", "ignore", "pipe"],
    });
    return { child, ended: once(child, "exit") };
  };
  let proc = null;
  let locker = null;
  try {
    // 1. Boot once to initialize schema cleanly, then stop.
    proc = spawnHost();
    await until(async () => JSON.parse(await readFile(join(dir, "run/mcp.json"), "utf8")).port);
    proc.child.kill("SIGTERM");
    assert.deepEqual(await proc.ended, [0, null]);
    proc = null;

    // 2. Seed active session, waiting turn, and running jobs; reset meta tables to incomplete.
    const seed = new DatabaseSync(join(dir, "stillfail.db"), { timeout: 5000 });
    const nowMs = Date.now();
    try {
      // (active a moment ago: one quiet for days is archived as the station starts)
      seed.prepare("INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,ws,running,created_at,last_active_at) VALUES('act-1','chat','thread','claude','local','/w','tok-act','team',0,1,?)").run(nowMs);
      seed.prepare("INSERT INTO threads(id,surface,channel,thread_ts,title,created_at,home) VALUES(101,'chat','CHAT','101.0','act',1,'act-1')").run();
      seed.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(101,'act-1','chat',1)").run();
      seed.prepare("INSERT INTO entries(thread,n,ts,kind,author_kind,author,text,at) VALUES(101,1,'101.1','message','person','u','pending',1)").run();
      seed.prepare("INSERT INTO deliveries(thread,n,session) VALUES(101,1,'act-1')").run();
      seed.prepare("INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,ws,running,created_at,last_active_at) VALUES('wait-1','chat','thread','claude','local','/w','tok-wait','team',0,1,?)").run(nowMs);
      seed.prepare("INSERT INTO turns(id,session_key,kind,started_at,ended_at,outcome,declared,wait_seconds) VALUES('t-wait','wait-1','user',?,?,'completed','waiting',600)").run(nowMs - 1000, nowMs);
      seed.prepare("INSERT INTO jobs(id,session_key,name,command,cwd,port,token,state,pgid,exit_code,started_at,ended_at,restarts,log,watch) VALUES('job-mine','act-1','job','true','/',NULL,'jt-1','running',NULL,NULL,1,NULL,0,'/dev/null',0)").run();
      seed.exec("DELETE FROM workspace_activity; UPDATE workspace_activity_meta SET cursor=NULL, complete=0 WHERE id=1");
      seed.exec("DELETE FROM session_recover_waits; UPDATE session_recover_wait_meta SET cursor=NULL, complete=0 WHERE id=1");
      seed.exec("UPDATE session_awake_wait_meta SET cursor=NULL, complete=0 WHERE id=1");
      const trs = seed.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'workspace_up_%'").all();
      for (const { name } of trs) seed.exec(`DROP TRIGGER ${name}`);
      seed.exec("DROP TABLE IF EXISTS workspace_up_session_replaced; DROP TABLE IF EXISTS workspace_up_sessions; DROP TABLE IF EXISTS workspace_up_meta");
      seed.exec("DELETE FROM session_up_job_rows; UPDATE session_up_job_meta SET fresh=0");
    } finally { seed.close(); }

    // 3. Hold an exclusive SQLite write lock across station startup -> ReadIndexBuilder hits SQLITE_BUSY and retries.
    locker = new DatabaseSync(join(dir, "stillfail.db"), { timeout: 5000 });
    locker.exec("BEGIN IMMEDIATE");
    proc = spawnHost();
    await delay(300);
    // Release the write lock -> real ReadIndexBuilder OS thread finishes backfill automatically!
    locker.exec("COMMIT");
    locker.close();
    locker = null;

    await until(async () => {
      const chk = new DatabaseSync(join(dir, "stillfail.db"), { readOnly: true, timeout: 5000 });
      try {
        assert.equal(chk.prepare("SELECT complete FROM workspace_activity_meta WHERE id=1").get().complete, 1);
        assert.equal(chk.prepare("SELECT complete FROM session_recover_wait_meta WHERE id=1").get().complete, 1);
        assert.equal(chk.prepare("SELECT complete FROM session_awake_wait_meta WHERE id=1").get().complete, 1);
        assert.ok(chk.prepare("SELECT 1 FROM workspace_activity WHERE session='act-1'").get(), "act-1 backfilled");
        const rw = chk.prepare("SELECT awake_deadline FROM session_recover_waits WHERE session='wait-1'").get();
        assert.ok(rw && rw.awake_deadline !== null, "wait-1 recovery wait + awake_deadline backfilled");
      } finally { chk.close(); }
    });

    // Stop cleanly.
    proc.child.kill("SIGTERM");
    assert.deepEqual(await proc.ended, [0, null]);
    proc = null;

    // 4. Closing an unfinished ReadIndexBuilder under an active write lock settles and exits cleanly with 0,
    //    even when startup has both a dead running job and non-empty seen-devices.json attempting SQLite writes: with
    //    nothing left of the last stop (stop_lookback.pion), as mostly, then with an agent gone before it.
    const write = (sql) => {
      const store = new DatabaseSync(join(dir, "stillfail.db"), { timeout: 5000 });
      try { store.exec(sql); } finally { store.close(); }
    };
    write("DELETE FROM workspace_activity; UPDATE workspace_activity_meta SET cursor=NULL, complete=0 WHERE id=1");
    await mkdir(join(dir, "mesh"), { recursive: true });
    await writeFile(join(dir, "mesh/seen-devices.json"), JSON.stringify([
      { workspace: "team", sub: "acct-lin", email: "lin@example.com", device: "d1", last_seen: Math.floor(Date.now() / 1000) },
    ]));
    // (told so as soon as it takes signals, and as it serves: its sessions actor is ready by then, and still starting)
    const starts = () => until(() => access(join(dir, "run/status.sock")));
    const serves = () => until(async () => JSON.parse(await readFile(join(dir, "run/mcp.json"), "utf8")).port);
    const stopsWhileHeld = async (left) => {
      locker = new DatabaseSync(join(dir, "stillfail.db"), { timeout: 5000 });
      locker.exec("BEGIN IMMEDIATE");
      for (const [when, begun] of [["as it starts", starts], ["as it serves", serves]]) {
        proc = spawnHost();
        await begun();
        proc.child.kill("SIGTERM");
        const hung = delay(8000, null, { ref: false }).then(() => { throw new Error(`station hung on SIGTERM under write lock, ${when}, ${left}`); });
        assert.deepEqual(await Promise.race([proc.ended, hung]), [0, null], `${when}, ${left}`);
        proc = null;
      }
      locker.exec("ROLLBACK");
      locker.close();
      locker = null;
    };
    await stopsWhileHeld("with nothing left of the last stop");
    write("INSERT INTO agents_gone(session,turn,run,exit,mono,said,lettered) VALUES('act-1','t-gone',NULL,'',0,0,0)");
    await stopsWhileHeld("with an agent gone before the last stop");
  } finally {
    if (locker) { try { locker.exec("ROLLBACK"); } catch {} locker.close(); }
    if (proc && proc.child.exitCode === null && proc.child.signalCode === null) {
      proc.child.kill("SIGKILL");
      await proc.ended;
    }
    await rm(root, { recursive: true, force: true });
  }
});
