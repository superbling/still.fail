// Shared live multi-station E2E harness for chat-handover-{usage,opener,told}.test.ts
// over real iroh mesh + fake Claude runner. Each test file creates its own isolated harness
// instance and registers `after(() => h.cleanup())`.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as httpServer, request } from "node:http";
import { type AddressInfo, createServer as netServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import type { WebSocket } from "ws";
const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");
import { mbStationBinary } from "../../../../station/test/mb-harness.ts";
import { given as retireGiven } from "./fault-replica-retire-harness.ts";

export const binary = mbStationBinary();
export const runner = process.env.STILLFAIL_RUNNER ?? "";
export const skip =
  binary === null
    ? "the station host binary is not built here"
    : process.platform === "win32"
      ? "launcher descriptors and fake runtime are Unix-only"
      : runner === "" || !existsSync(runner)
        ? "no stillfail-runner"
        : !existsSync("/usr/bin/curl")
          ? "no /usr/bin/curl for fake runtime"
          : false;

const isSafePid = (pid: unknown): pid is number =>
  typeof pid === "number" && Number.isInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid;

export function given<T>(
  what: string,
  look: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  detail: () => string | Promise<string> = () => "",
  ms = 25_000,
): Promise<T> {
  return retireGiven(what, look, detail, ms);
}

export const readJson = (p: string) => {
  try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; }
};
export const linesOf = (p: string): string[] => (existsSync(p) ? readFileSync(p, "utf8").split("\n").filter((l) => l !== "") : []);

const TOOLS = ["sh", "ps", "mv", "cat", "curl", "sleep", "echo", "printf", "env", "git", "ls", "find", "sort", "rm", "mkdir", "cp", "dirname", "basename", "sed", "tr", "head", "wc", "uname", "lsof", "pwd", "touch", "date"];

const fakeClaude = `#!/bin/sh
next() { n=$(( $(/bin/cat "$FAKE_OUT/$1" 2>/dev/null || echo 0) + 1 )); printf '%s' "$n" > "$FAKE_OUT/$1"; }
post() {
  /usr/bin/curl -s -X POST "$url" -H 'content-type: application/json' -H "authorization: Bearer $tok" \\
    -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"chat_post","arguments":{"to":"'"$to"'","title":"Handover chat","text":"'"$1"'","kind":"all_done","done":"replied '"$1"'"}}}' >> "$FAKE_OUT/posts.log"
  printf '\\n' >> "$FAKE_OUT/posts.log"
}
sid=""; cfg=""
while [ $# -gt 0 ]; do
  case "$1" in
    --session-id|--resume) sid="$2"; shift ;;
    --mcp-config) cfg="$2"; shift ;;
  esac
  shift
done
project=$(pwd -P | /usr/bin/sed 's/[^A-Za-z0-9]/-/g')
transcript="$CLAUDE_CONFIG_DIR/projects/$project/$sid.jsonl"
/bin/mkdir -p "$CLAUDE_CONFIG_DIR/projects/$project"
url=$(printf '%s' "$cfg" | /usr/bin/sed -n 's/.*"stillfail":{[^}]*"url":"\\([^"]*\\)".*/\\1/p')
tok="$STILLFAIL_MCP_TOKEN"
say() { printf '%s\\n' "$1"; }
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  next "n-$sid"
  printf '%s %s %s\\n' "$FAKE_STATION" "$tok" "$line" >> "$FAKE_OUT/prompts.log"
  case "$line" in *hold-this-turn*) while [ -e "$FAKE_OUT/hold" ]; do /bin/sleep 0.05; done ;; esac
  say '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
  to=$(printf '%s' "$line" | /usr/bin/sed -n 's/.*thread=\\\\"\\([^\\\\]*\\)\\\\".*/\\1/p')
  if [ -n "$to" ]; then printf '%s' "$to" > "$FAKE_OUT/to-$sid"; else to=$(/bin/cat "$FAKE_OUT/to-$sid" 2>/dev/null); fi
  at=$(/bin/date -u +%Y-%m-%dT%H:%M:%S.000Z)
  printf '{"type":"assistant","timestamp":"%s","isSidechain":false,"sessionId":"%s","message":{"id":"%s-%s-%s","role":"assistant","content":[{"type":"text","text":"%s-trace-%s"}],"model":"claude-sonnet-4-5"}}\\n' "$at" "$sid" "$FAKE_STATION" "$sid" "$n" "$FAKE_STATION" "$n" >> "$transcript"
  post "$FAKE_STATION-reply-$n"
  say '{"type":"assistant","message":{"id":"m'$n'","role":"assistant","content":[{"type":"text","text":"posted"}]},"session_id":"'"$sid"'"}'
  say '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"posted"}'
done
`;

const CC = { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-handover-live" }, models: ["claude-opus-5-5"] };

export type Answer = { status: number; text: string; json: any };

export function http(port: number, path: string, o: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (o.body !== undefined) headers["content-type"] = "application/json";
    if (o.token !== undefined) headers.authorization = `Bearer ${o.token}`;
    const req = request({ host: "127.0.0.1", port, path, method: o.method ?? (o.body === undefined ? "GET" : "POST"), headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d) => chunks.push(d as Buffer));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: any = null;
        try { json = text === "" ? null : JSON.parse(text); } catch {}
        resolve({ status: res.statusCode!, text, json });
      });
    });
    req.on("error", reject);
    req.end(o.body === undefined ? undefined : JSON.stringify(o.body));
  });
}

export async function tool(port: number, token: string, name: string, args: Record<string, unknown>): Promise<{ text: string; error: boolean }> {
  const r = await http(port, "/mcp", { token, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.error, undefined, r.text);
  return { text: r.json.result.content.map((c: any) => c.text ?? "").join("\n"), error: r.json.result.isError === true };
}

export function readDb<T>(data: string, f: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  try { db.exec("PRAGMA busy_timeout = 5000;"); return f(db); } finally { db.close(); }
}

export function writeDb<T>(data: string, f: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(data, "stillfail.db"));
  try { db.exec("PRAGMA busy_timeout = 5000;"); return f(db); } finally { db.close(); }
}

export const idle = (data: string, key: string) =>
  given(`${key} idle`, () => readDb(data, (db) => (db.prepare("SELECT COUNT(*) AS n FROM turns WHERE session_key = ? AND ended_at IS NULL").get(key) as { n: number }).n === 0));

export const tokenOf = (data: string, key: string) =>
  readDb(data, (db) => (db.prepare("SELECT token FROM sessions WHERE key = ?").get(key) as { token: string }).token);

export const homeThreadOf = (data: string, key: string) =>
  readDb(data, (db) => (db.prepare("SELECT id FROM threads WHERE home = ?").get(key) as { id: number } | undefined)?.id ?? null);

export type Launched = { child: ChildProcess; door: number; stop: () => Promise<void>; err: () => string; meshPort: () => number | null };

export function createHandoverLiveHarness() {
  const dirs: string[] = [];
  const base = process.platform === "darwin" ? realpathSync("/tmp") : realpathSync(tmpdir());
  const fresh = (what: string) => {
    const dir = mkdtempSync(join(base, `sfhl-${what}-`));
    dirs.push(dir);
    return dir;
  };
  const children: ChildProcess[] = [];
  const closers: (() => void)[] = [];

  const killRunners = (d: string) => {
    const runners = join(d, "run", "runners");
    if (!existsSync(runners)) return;
    for (const f of readdirSync(runners).filter((n) => n.endsWith(".json"))) {
      try {
        const info = JSON.parse(readFileSync(join(runners, f), "utf8"));
        if (isSafePid(info.pgid)) try { process.kill(-info.pgid, "SIGKILL"); } catch {}
        if (isSafePid(info.runner)) try { process.kill(info.runner, "SIGKILL"); } catch {}
      } catch {}
    }
  };

  const cleanup = async () => {
    for (const c of closers.splice(0).reverse()) {
      try { c(); } catch {}
    }
    const left = children.filter((c) => c.exitCode === null && c.signalCode === null);
    for (const c of left) {
      if (isSafePid(c.pid)) c.kill("SIGKILL");
    }
    await Promise.all(left.map((c) => (c.exitCode === null && c.signalCode === null ? new Promise<void>((r) => c.once("exit", () => r())) : undefined)));
    for (const d of dirs) {
      killRunners(d);
    }
    if (process.env.STATION_KEEP !== "1") {
      for (const d of dirs) {
        try { chmodSync(d, 0o755); } catch {}
        rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      }
    }
  };

  function toolsPath(scripts: Record<string, string>): string {
    const dir = fresh("path");
    const search = [...(process.env.PATH ?? "").split(":").filter((d) => d !== ""), "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
    for (const t of TOOLS) {
      const found = search.map((d) => join(d, t)).find((p) => existsSync(p));
      if (found !== undefined && !found.includes("node")) symlinkSync(found, join(dir, t));
    }
    for (const [name, script] of Object.entries(scripts)) {
      writeFileSync(join(dir, name), script);
      chmodSync(join(dir, name), 0o755);
    }
    return dir;
  }

  function stationDir(config: object): { data: string; app: string; id: string } {
    const data = fresh("data");
    const app = fresh("app");
    writeFileSync(join(app, "BUILD"), "9400\n");
    const made = spawnSync(binary!, ["id", "--data", data], { env: { PATH: fresh("empty"), HOME: data, TMPDIR: tmpdir() }, encoding: "utf8" });
    assert.equal(made.status, 0, made.stderr);
    const id = made.stdout.trim();
    writeFileSync(join(data, "config.json"), JSON.stringify(config));
    return { data, app, id };
  }

  const cloudJson = (data: string, o: { origin: string; id: string; name: string; peers: unknown[] }) => {
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({
      origin: o.origin, station: o.id, workspace: "w1", workspace_name: "Team", name: o.name, relay_url: "", relay_urls: [], grant_keys: null, peers: o.peers, revocations: [],
    }));
  };

  async function plane(stateOf: (station: string) => object) {
    const sockets: WebSocket[] = [];
    const byStation = new Map<string, WebSocket>();
    const server = httpServer((req, res) => {
      req.resume();
      req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end("{}"));
    });
    const wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (req, socket, head) => {
      if (!req.url?.startsWith("/v1/stations/connect")) return void socket.destroy();
      wss.handleUpgrade(req, socket, head, (ws) => {
        const id = String(req.headers["x-stillfail-station"] ?? "");
        sockets.push(ws);
        byStation.set(id, ws);
        ws.on("close", () => { if (byStation.get(id) === ws) byStation.delete(id); });
        ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
        ws.send(JSON.stringify({ type: "state", relay_urls: [], revocations: [], ...stateOf(id) }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    closers.push(() => {
      for (const s of sockets) s.terminate();
      wss.close();
      server.closeAllConnections();
      server.close();
    });
    const connected = (id: string) => byStation.get(id)?.readyState === 1;
    const pushAll = () => {
      for (const [id, ws] of byStation) {
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: "state", relay_urls: [], revocations: [], ...stateOf(id) }));
      }
    };
    return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, connected, pushAll };
  }

  async function launch(data: string, app: string, env: Record<string, string>): Promise<Launched> {
    const listener = () => new Promise<Server>((resolve) => {
      const s = netServer();
      s.listen(0, "127.0.0.1", () => resolve(s));
    });
    const [mcp, loop] = [await listener(), await listener()];
    const fd = (s: Server) => (s as any)._handle.fd as number;
    const child = spawn(binary!, ["run", "--app", app, "--data", data, "--launcher-fds", "3,4,5", "--launcher-carries", "--launcher-heartbeat"], {
      stdio: ["ignore", "pipe", "pipe", fd(mcp), fd(loop), "pipe"],
      env: {
        HOME: fresh("home"), TMPDIR: tmpdir(),
        STILLFAIL_RUNNER: runner, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_NO_DHT: "1", STILLFAIL_AGENT_NICE: "0", STILLFAIL_HELD_EVERY_MS: "200",
        STILLFAIL_DEVIN_MANIFEST_URL: "http://127.0.0.1:1/devin-manifest.json", STILLFAIL_AGY_MANIFESTS_URL: "http://127.0.0.1:1/agy-manifests",
        npm_config_registry: "http://127.0.0.1:1",
        ...env,
      },
    });
    children.push(child);
    mcp.close();
    loop.close();
    const said: any[] = [];
    const channel = (child.stdio as readonly unknown[])[5] as Socket;
    createInterface({ input: channel }).on("line", (line) => { try { said.push(JSON.parse(line)); } catch {} });
    let err = "";
    child.stdout!.on("data", (d) => (err += d));
    child.stderr!.on("data", (d) => (err += d));
    const ended = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    const tail = () => err.slice(-4000);
    const meshPort = (): number | null => {
      let port: number | null = null;
      for (const m of err.matchAll(/mesh listening[^\n]*?sockets=[^\n]*?127\.0\.0\.1:(\d+)/g)) port = Number(m[1]);
      return port;
    };
    await given("station ready", () => said.some((m) => m.ready === true), () => `said=${JSON.stringify(said)}; ${tail()}`);
    const door = (await given("agents door", () => said.find((m) => m.serving === "mcp"), tail)).port as number;
    const stop = async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      channel.write(`${JSON.stringify({ op: "stop" })}\n`);
      assert.equal(await ended, 0, tail());
    };
    return { child, door, stop, err: tail, meshPort };
  }

  async function startCluster(names: string[]) {
    const dirsList = names.map(() => stationDir({ language: "en", updateChannel: "beta", profiles: [CC], maxNudges: 0 }));
    let peers: { id: string; name: string; ips: string[] }[] = [];
    const nameById = new Map(dirsList.map((d, i) => [d.id, names[i]!]));
    const p = await plane((id) => ({ workspace: "w1", workspace_name: "Team", name: nameById.get(id) ?? id, peers }));
    for (let i = 0; i < names.length; i++) cloudJson(dirsList[i]!.data, { origin: p.origin, id: dirsList[i]!.id, name: names[i]!, peers });
    const out = fresh("out");
    const path = toolsPath({ claude: fakeClaude });
    const launched: Launched[] = [];
    for (let i = 0; i < names.length; i++) {
      launched.push(await launch(dirsList[i]!.data, dirsList[i]!.app, { PATH: path, FAKE_OUT: out, FAKE_STATION: names[i]!, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" }));
    }
    const logs = () => launched.map((l, i) => `${names[i]}: ${l.err()}`).join("\n");
    const ports = await Promise.all(launched.map((l, i) => given(`${names[i]} mesh port`, () => l.meshPort(), logs)));
    peers = dirsList.map((d, i) => ({ id: d.id, name: names[i]!, ips: [`127.0.0.1:${ports[i]}`] }));
    for (const d of dirsList) await given("online", () => readJson(join(d.data, "run", "presence.json"))?.online === true && p.connected(d.id), logs);
    p.pushAll();
    const expected = new Map(peers.map((x) => [x.id, x.ips[0]!]));
    for (const d of dirsList) {
      await given("peers updated", () => {
        const ps = readJson(join(d.data, "mesh", "cloud.json"))?.peers;
        return Array.isArray(ps) && ps.length === names.length && ps.every((x: any) => Array.isArray(x.ips) && x.ips[0] === expected.get(x.id));
      }, logs);
    }
    const moveChat = async (fromIdx: number, toIdx: number, key: string) => {
      const from = launched[fromIdx]!;
      const toId = dirsList[toIdx]!.id;
      const page = async () => (await http(from.door, `/admin-api/move?to=${toId}`)).json;
      const item = (pg: any) => pg?.modules?.find((m: any) => m.id === "chats")?.items?.find((x: any) => x.id === key);
      await given(`movable ${key}`, async () => item(await page())?.state === "here", logs, 30_000);
      const was = (await page())?.last?.at ?? null;
      const r = await http(from.door, "/admin-api/move", { body: { to: toId, module: "chats", item: key, withNeeds: true } });
      assert.equal(r.status, 202, r.text);
      const last = await given(`moved ${key}`, async () => {
        const pg = await page();
        return pg?.moving === null && pg?.last != null && pg.last.at !== was ? pg.last : null;
      }, logs, 60_000);
      assert.equal(last.failed, null, JSON.stringify(last));
      return last;
    };
    const chatOn = async (idx: number, prompt = "hello") => {
      const st = launched[idx]!;
      const data = dirsList[idx]!.data;
      const made = await http(st.door, "/admin-api/sessions", { body: { runtime: "claude", profile: "cc" } });
      assert.equal(made.status, 200, made.text);
      const key = made.json.key as string;
      const thread = (made.json.thread?.id ?? made.json.thread?.thread?.id) as number;
      const sent = await http(st.door, `/admin-api/threads/${thread}/messages`, { body: { text: prompt } });
      assert.ok(sent.status < 300, sent.text);
      await given(`reply on ${names[idx]}`, async () => {
        const r = await http(st.door, `/admin-api/threads/${thread}/entries`);
        return (r.json?.entries ?? []).some((e: any) => e.kind === "message" && String(e.text ?? "").includes(`${names[idx]}-reply-`));
      }, logs);
      await idle(data, key);
      return { key, thread, token: tokenOf(data, key) };
    };
    return { dirs: dirsList, launched, out, path, plane: p, peers, logs, moveChat, chatOn };
  }

  // The machine of station `l` loses power: the station, its runners and what they run, at once and told nothing.
  const cutPower = async (data: string, l: Launched) => {
    const gone = new Promise<void>((r) => l.child.once("exit", () => r()));
    if (isSafePid(l.child.pid)) l.child.kill("SIGKILL");
    await gone;
    killRunners(data);
  };

  return { launch, startCluster, cleanup, cutPower };
}
