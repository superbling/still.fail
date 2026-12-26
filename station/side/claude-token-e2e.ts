// A Claude subscription signed in by a token `claude setup-token` made, end to end, on a dev cloud (cloud/test/dev.ts), two
// real stations, the owner's real core, a fake Anthropic API (what STILLFAIL_ANTHROPIC_API points the stations at) and the
// fake claude (station/test/fake/claude.mjs): a bad token is refused and makes nothing; a good one makes a subscription
// profile whose login is the token alone; its check is ok and, before any chat, its allowance is what a probe of a turn
// of its own tells (accounts/claude-probe.ts, the fake's FAKE_PROBE: not signed out, not unsupported, the token in its
// environment alone); a turn on it runs on CLAUDE_CODE_OAUTH_TOKEN, renewed in place, and what that turn tells of the
// allowance (`rate_limit_event`) is its quota, seen in a chat; shared to B, the borrowed copy runs on the lent token, is
// not signed out and shows its host's quota, told at once where a window runs out; a second token pasted over the login
// is handed to a turn Claude Code found expired, and with none newer that turn fails; the allowance told of the first
// token is not the second's, which is probed at once.
//
//   node scripts/native.ts run station-pion -- node station/side/claude-token-e2e.ts
//                                            (from a worktree with `pnpm run build` done in station/, an iroh relay
//                                             (`node scripts/native.ts run iroh-relay -- iroh-relay --dev`, on :3340);
//                                             PORT, default 8917, and PORT+1..+5 free; PORT+5 is the fake Anthropic's)
//   STILLFAIL_MB_STATION_BIN=<host> node station/side/claude-token-e2e.ts
//                                            (the same checks on the Pion station host, pion/station-host: each release
//                                             holds it as `station/stillfail-station-pion`, its config `"engine": "pion"`)
//
// It prints a line per check and a table at the end, and exits 1 if any check failed. Real processes and a real relay:
// a side test, not one of the deterministic ones.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stationProgram } from "../test/node-engine.ts";
// The core, as the desktop app runs it (still.fail's Pion core in a process of its own, e2e/pion-core-driver.ts):
// imported by its path at run time (see lock-e2e.ts).
const CORE = "../../e2e/pion-core-driver.ts";
type CoreAuth = { needsAuth(name: string): boolean; whenReady(): Promise<void>; takeMessage(m: unknown): boolean; callAuth(name: string, params: unknown): unknown };
const { start, ClientAuthTracker } = (await import(CORE)) as {
  start: (dir: string, origin: string, listener: (client: number, json: string) => void) => { connect(): number; receive(client: number, json: string): void; close(): Promise<void> };
  ClientAuthTracker: new () => CoreAuth;
};
const { applyKeyed: apply } = (await import("../../client/delta-apply.ts")) as { applyKeyed: (value: unknown, ops: unknown) => unknown };

const ROOT = join(import.meta.dirname, "..", "..");
const PORT = Number(process.env.PORT ?? 8917);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const ANTHROPIC_PORT = PORT + 5;
const RELAY = process.env.RELAY ?? "http://127.0.0.1:3340";
const WORK = process.env.WORK ?? "/tmp/claude-token-e2e";
/// The Pion station host to run in Node's stead (pion/station-host), as the launcher runs one: none, Node.
const HOST = process.env.STILLFAIL_MB_STATION_BIN ?? "";
const AUTH_KEY = "claude-token-e2e-auth-key-0123456789abcdef0123456789";

const results: { check: string; seen: string; ok: boolean }[] = [];
const say = (s: string) => console.log(`\n== ${s}`);
function check(name: string, seen: string, ok: boolean) {
  results.push({ check: name, seen, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}\n     ${seen}`);
}
// Both stations run the same build. Resolve each native once, including its Git inputs.
const nativeFiles = new Map<string, string>();
function native(what: string): string {
  const cached = nativeFiles.get(what);
  if (cached !== undefined) return cached;
  const file = execFileSync(process.execPath, [join(ROOT, "scripts/native.ts"), "file", what], { encoding: "utf8" }).trim();
  nativeFiles.set(what, file);
  return file;
}
process.env.STILLFAIL_MESH_NATIVE ??= native("mesh");
const until = async <T>(what: () => Promise<T | null | undefined | false>, label: string, tries = 300): Promise<T> => {
  const maxTries = tries * 4;
  for (let i = 0; i < maxTries; i++) {
    const v = await what().catch(() => null);
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`gave up waiting: ${label}`);
};

// ── the cloud ──

let cloud: ChildProcess | null = null;
let cloudStderr = "";
let cloudExit: string | null = null;
let cloudClosed: Promise<void> = Promise.resolve();
const appendCloudStderr = (chunk: unknown) => {
  cloudStderr += String(chunk);
  if (cloudStderr.length > 8192) cloudStderr = cloudStderr.slice(-8192);
};
async function startCloud() {
  for (let attempt = 0; attempt < 20; attempt++) {
    cloudStderr = "";
    cloudExit = null;
    const tsxBin = join(ROOT, "cloud/node_modules/.bin/tsx");
    const p = existsSync(tsxBin)
      ? spawn(tsxBin, ["test/dev.ts"], { cwd: join(ROOT, "cloud"), env: { ...process.env, PORT: String(PORT), RELAY, PERSIST: join(WORK, "cloud"), AUTH_KEY }, stdio: ["ignore", "pipe", "pipe"] })
      : spawn("pnpm", ["exec", "tsx", "test/dev.ts"], { cwd: join(ROOT, "cloud"), env: { ...process.env, PORT: String(PORT), RELAY, PERSIST: join(WORK, "cloud"), AUTH_KEY }, stdio: ["ignore", "pipe", "pipe"] });
    p.stderr!.on("data", appendCloudStderr);
    p.once("exit", (code, signal) => {
      cloudExit = `code=${code ?? "null"} signal=${signal ?? "null"}`;
    });
    cloudClosed = new Promise<void>((resolve) => p.once("close", () => resolve()));
    const up = await new Promise<boolean>((resolve) => {
      let out = "";
      let done = false;
      const onOut = (d: unknown) => {
        if (done) return;
        out += String(d);
        if (out.includes("READY still.fail cloud")) {
          done = true;
          p.stdout!.off("data", onOut);
          p.stdout!.resume();
          resolve(true);
        }
      };
      p.stdout!.on("data", onOut);
      p.once("close", () => {
        if (!done) {
          done = true;
          resolve(false);
        }
      });
    });
    if (up) return (cloud = p);
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`the dev cloud did not start${cloudStderr ? `:\n${cloudStderr.trim()}` : ""}`);
}
async function stopCloud() {
  if (!cloud) return;
  const p = cloud;
  cloud = null;
  if (p.exitCode !== null || p.signalCode !== null) return;
  await new Promise((r) => (p.once("exit", r), p.kill()));
}

type Account = { sub: string; email: string; access: string; refresh: string; accessExpires: number };
const account = async (user: string): Promise<Account> => (await fetch(`${ORIGIN}/__dev/account?user=${user}`)).json() as Promise<Account>;
async function api(who: Account, method: string, path: string, body?: unknown): Promise<any> {
  const r = await fetch(`${ORIGIN}${path}`, { method, headers: { authorization: `Bearer ${who.access}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

// ── the fake Anthropic: the tokens it takes, what it was asked ──

const goodTokens = new Set<string>();
const asked: string[] = [];
let anthropic = null as Server | null;
async function startAnthropic() {
  anthropic = createServer((req, res) => {
    const token = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""))?.[1] ?? "";
    const path = req.url ?? "";
    asked.push(`${req.method} ${path.split("?")[0]} ${goodTokens.has(token) ? "good" : "bad"}`);
    const send = (status: number, body: unknown) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(body)));
    if (path.startsWith("/v1/models")) return goodTokens.has(token) ? send(200, { data: [{ id: "claude-opus-4-1", type: "model" }], has_more: false }) : send(401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } });
    // A setup-token has `user:inference` alone: the account's usage is not for it.
    if (path.startsWith("/api/oauth/usage")) return send(403, { error: { error_code: "oauth_scope_insufficient", message: "scope" } });
    send(404, { error: { type: "not_found_error" } });
  });
  await new Promise<void>((r) => anthropic!.listen(ANTHROPIC_PORT, "127.0.0.1", r));
}

// ── the stations ──

const bin = join(WORK, "bin");
type Station = { name: string; data: string; id: string; dump: string };
const env = (dump: string) => ({
  ...process.env,
  PATH: `${bin}:${join(ROOT, "station/test/fake")}:${process.env.PATH}`,
  STILLFAIL_NO_DISCOVERY: "1",
  STILLFAIL_MESH_NATIVE: native("mesh"),
  STILLFAIL_RUNNER: native("runner"),
  // (the host's reader is STILLFAIL_MB_READER: the launcher takes STILLFAIL_PION_READER for a mesh front's program)
  ...(HOST !== ""
    ? { STILLFAIL_PION_READER: "", STILLFAIL_MB_READER: process.env.STILLFAIL_MB_READER?.trim() || native("pion-reader") }
    : { STILLFAIL_STATION_PION: stationProgram(), STILLFAIL_PION_READER: process.env.STILLFAIL_PION_READER?.trim() || native("pion-reader") }),
  STILLFAIL_ANTHROPIC_API: `http://127.0.0.1:${ANTHROPIC_PORT}`,
  FAKE_DUMP: dump,
  // (what the fake tells a probe of a token login's allowance: 5 hours 3%, the week 12%)
  FAKE_PROBE: "3:12",
});
function makeStation(name: string, enroll: string[]): Station {
  const dir = join(WORK, name);
  const dump = join(dir, "claude.dump");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "app/node/bin"), { recursive: true });
  mkdirSync(join(dir, "data/homes"), { recursive: true });
  if (HOST === "") symlinkSync(join(ROOT, "station/dist"), join(dir, "app/station"));
  else {
    // (a release as station-bundle.sh lays one, with the host beside the runner; hardlink from the first staged copy in WORK to avoid duplicating the 80 MB binary in tmpfs)
    mkdirSync(join(dir, "app/station"), { recursive: true });
    const stageCopy = (src: string, dest: string, key: string) => {
      const staged = join(WORK, `.staged-${key}`);
      if (!existsSync(staged)) {
        try { linkSync(src, staged); } catch { copyFileSync(src, staged); chmodSync(staged, 0o755); }
      }
      try { linkSync(staged, dest); } catch { copyFileSync(src, dest); chmodSync(dest, 0o755); }
    };
    stageCopy(HOST, join(dir, "app/station/stillfail-station-pion"), "pion");
    stageCopy(native("runner"), join(dir, "app/station/stillfail-runner"), "runner");
  }
  symlinkSync(process.execPath, join(dir, "app/node/bin/node"));
  // (the host enrolls itself, as the launcher has Node's main.js do it)
  if (HOST === "") execFileSync(native("launcher"), ["enroll", ...enroll, "--app", join(dir, "app"), "--data", join(dir, "data")], { env: env(dump), encoding: "utf8" });
  else execFileSync(HOST, ["enroll", ...enroll, "--data", join(dir, "data")], { env: env(dump), encoding: "utf8" });
  // No profile of its own to use: a chat on A and B runs on the profiles this test makes and lends.
  writeFileSync(join(dir, "data/config.json"), JSON.stringify({ ...(HOST !== "" ? { engine: "pion" } : {}), autoUpdate: false, maxNudges: 0, autoArchiveDays: 0, profiles: [] }));
  const id = JSON.parse(readFileSync(join(dir, "data/mesh/cloud.json"), "utf8")).station as string;
  return { name, data: join(dir, "data"), id, dump };
}
function run(s: Station) {
  const log = openSync(join(s.data, "../station.log"), "a");
  spawn(native("launcher"), ["run", "--app", join(s.data, "../app"), "--data", s.data], { env: env(s.dump), stdio: ["ignore", log, log] });
}
/// The fake Claude may still be appending the last record. Read it once its newline arrives.
function dumpRecords(s: Station): { argv: string[]; env: Record<string, string>; pid: number }[] {
  if (!existsSync(s.dump)) return [];
  const lines = readFileSync(s.dump, "utf8").split("\n");
  lines.pop();
  return lines.filter(Boolean).map((line) => JSON.parse(line));
}
/// What the fake claude was started with on a station: one record per process, in order.
/// (the turns', not a probe's such as `claude --version`.)
const starts = (s: Station) => dumpRecords(s).filter((r) => r.argv?.includes("--input-format"));
/// The probes of token logins' allowances the station ran (accounts/claude-probe.ts: `-p ok`, no session kept).
const probes = (s: Station) => dumpRecords(s).filter((r) => r.argv?.includes("--no-session-persistence"));
function queryDb<T>(s: Station, read: (db: DatabaseSync) => T, fallback: T): T {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(join(s.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    return read(db);
  } catch {
    return fallback;
  } finally {
    db?.close();
  }
}
/// Whether what a station keeps of its chats (its database) holds `text`.
const said = (s: Station, text: string): boolean =>
  queryDb(
    s,
    (db) =>
      Boolean(
        db
          .prepare(
            "SELECT 1 FROM entries WHERE instr(coalesce(text,''), ?) > 0 OR instr(coalesce(card,''), ?) > 0 OR instr(coalesce(options,''), ?) > 0 OR instr(coalesce(proposal,''), ?) > 0 LIMIT 1",
          )
          .get(text, text, text, text) ??
          db.prepare("SELECT 1 FROM turns WHERE instr(coalesce(detail,''), ?) > 0 OR instr(coalesce(need,''), ?) > 0 LIMIT 1").get(text, text),
      ),
    false,
  );
/// What the station itself said last in its chats.
const stationSaid = (s: Station): string[] =>
  queryDb(s, (db) => db.prepare("SELECT text FROM entries WHERE author_kind = 'station' ORDER BY at DESC LIMIT 3").all().map((r) => String(r.text).slice(0, 200)), []);
const told = (s: Station): string => (existsSync(`${s.dump}.stdin`) ? readFileSync(`${s.dump}.stdin`, "utf8") : "");

// ── the owner's core ──

function core(name: string) {
  const dir = join(WORK, `core-${name}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const waiting = new Map<number, (m: any) => void>();
  const values = new Map<number, unknown>();
  const auth = new ClientAuthTracker();
  const c = start(dir, ORIGIN, (_client, json) => {
    const m = JSON.parse(json);
    if (auth.takeMessage(m)) return;
    if (typeof m.id === "number" && ("ok" in m || "error" in m)) waiting.get(m.id)?.(m), waiting.delete(m.id);
    else if (typeof m.id === "number" && "value" in m) values.set(m.id, m.value);
    else if (typeof m.id === "number" && "delta" in m) values.set(m.id, apply(values.get(m.id), m.delta));
  });
  const ui = c.connect();
  let next = 1;
  const call = async (name: string, params: unknown) => {
    if (auth.needsAuth(name)) await auth.whenReady();
    const callAuth = auth.callAuth(name, params);
    return await new Promise<any>((resolve, reject) => {
      const id = next++;
      waiting.set(id, (m) => ("ok" in m ? resolve(m.ok) : reject(Object.assign(new Error(m.error?.message ?? JSON.stringify(m.error)), { code: m.error?.code, error: m.error }))));
      c.receive(ui, JSON.stringify({ kind: "call", id, call: name, params, ...(callAuth ? { auth: callAuth } : {}) }));
    });
  };
  /// A topic kept up to date: read as `() => value`.
  const watch = (topic: Record<string, unknown>) => {
    const id = next++;
    c.receive(ui, JSON.stringify({ kind: "subscribe", id, subscribe: topic }));
    return () => values.get(id) as any;
  };
  c.receive(ui, JSON.stringify({ kind: "call", id: 0, call: "client.device", params: { app: "desktop", build: "e2e", userAgent: "Mac OS X", locale: "zh-CN" } }));
  return { call, watch, close: () => c.close() };
}

function stopStations() {
  try {
    execFileSync("pkill", ["-f", `${WORK}/`], { stdio: "ignore" });
  } catch {
    // None left.
  }
}

const token = (tail: string) => `sk-ant-oat01-${tail.padEnd(24, "x")}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  stopStations();
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(bin, { recursive: true });
  // A stand-in in front of the fake claude: `claude auth status` is not the fake's (it is a stream-json peer), so it says what
  // the real one says for CLAUDE_CODE_OAUTH_TOKEN or a login file (signed in); and a chat's message reaches the fake wrapped
  // in the station's <message> envelope, where the fake's prompts ("expired") are the whole text: a message of just such a word (expired)
  // is given to it as that word; and asked for the state its turn ended without, it answers with nothing, so its last words stay the turn's. Everything else is the fake's own.
  writeFileSync(
    join(bin, "claude-wrap.mjs"),
    `import { spawn } from "node:child_process";
import { openSync } from "node:fs";
import readline from "node:readline";
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "status") {
  console.log(JSON.stringify({ loggedIn: true, authMethod: "oauth_token" }));
  process.exit(0);
}
const child = spawn(${JSON.stringify(join(ROOT, "station/test/fake/claude"))}, args, { stdio: ["pipe", "inherit", openSync(${JSON.stringify(join(WORK, "claude.err"))}, "a")] });
child.on("exit", (code) => process.exit(code ?? 0));
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => child.kill(sig));
child.stdin.on("error", () => {});
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  try {
    const m = JSON.parse(line);
    const text = m?.type === "user" ? m.message.content.map((c) => c.text).join("") : "";
    const word = /<message [^>]*>\\n(expired)\\n<\\/message>/.exec(text)?.[1];
    if (word) m.message.content = [{ type: "text", text: word }], (line = JSON.stringify(m));
    if (text.includes("Your turn ended without a state")) m.message.content = [{ type: "text", text: "say:" }], (line = JSON.stringify(m));
  } catch {}
  child.stdin.write(line + "\\n");
});
rl.on("close", () => child.stdin.end());
`,
  );
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, "claude-wrap.mjs")}" "$@"\n`);
  chmodSync(join(bin, "claude"), 0o755);
  await startAnthropic();
  const GOOD = token("good-one");
  const NEXT = token("good-two");
  const BAD = token("bad-one");
  goodTokens.add(GOOD);

  say("dev cloud, two stations, the owner's core");
  await startCloud();
  const alice = await account("alice");
  const ws = (await api(alice, "GET", "/v1/me")).workspaces.find((w: any) => w.name === "Dev").id as string;
  const enrollArgs = (command: string) => command.split(" ").slice(3);
  const enrollA = enrollArgs((await api(alice, "POST", `/v1/workspaces/${ws}/enrollments`, { name: "token-a" })).command);
  const enrollB = enrollArgs((await api(alice, "POST", `/v1/workspaces/${ws}/enrollments`, { name: "token-b" })).command);
  const A = makeStation("token-a", enrollA);
  const B = makeStation("token-b", enrollB);
  run(A);
  run(B);
  for (const s of [A, B]) await until(async () => JSON.parse(readFileSync(join(s.data, "run/presence.json"), "utf8")).online === true, `${s.name} online`);
  const owner = core("owner");
  await owner.call("migrate", { accounts: [alice] });
  const addr = (s: Station) => `${ws}/${s.id}`;
  const overviewA = owner.watch({ topic: "overview", station: addr(A) });
  const overviewB = owner.watch({ topic: "overview", station: addr(B) });
  await until(async () => overviewA()?.profiles !== undefined, "A's overview", 150);
  await until(async () => overviewB()?.profiles !== undefined, "B's overview", 150);
  const profileOn = (o: () => any, id: string) => (o()?.profiles ?? []).find((p: any) => p.id === id);

  say("1. the sign-in is offered; a bad token is refused and makes nothing; a good one makes a profile with the token alone");
  check("A's overview says claudeTokenSignIn", `claudeTokenSignIn: ${overviewA().claudeTokenSignIn}`, overviewA().claudeTokenSignIn === true);
  const before = (overviewA().profiles as any[]).map((p) => p.id);
  const refused = await owner.call("profile.newClaudeToken", { station: addr(A), token: BAD }).then(() => null, (e) => e);
  await sleep(500);
  const after = (overviewA().profiles as any[]).map((p) => p.id);
  const homes = execFileSync("ls", [join(A.data, "homes")], { encoding: "utf8" }).trim().split("\n").filter((h) => h && h !== "fake");
  check("a bad token is refused (400) and creates no profile and no home", `error: ${JSON.stringify(refused?.error ?? refused?.message ?? null).slice(0, 200)}; profiles ${before.length} -> ${after.length}; homes: [${homes}]; asked: ${asked.at(-1)}`,
    refused !== null && /400|refused|claudeToken/.test(JSON.stringify(refused.error ?? refused.message)) && before.length === after.length && homes.length === 0 && asked.includes("GET /v1/models bad"));
  const notToken = await owner.call("profile.newClaudeToken", { station: addr(A), token: "not a token" }).then(() => null, (e) => e);
  check("something that is no token at all is refused before Anthropic is asked", `error: ${JSON.stringify(notToken?.error ?? notToken?.message ?? null).slice(0, 160)}`, notToken !== null);

  const made = await owner.call("profile.newClaudeToken", { station: addr(A), token: `  ${GOOD.slice(0, 20)}\n${GOOD.slice(20)} ` });
  const id: string = made.id;
  await until(async () => profileOn(overviewA, id), "the profile in A's overview", 100);
  const pa = profileOn(overviewA, id);
  check("a good token (whitespace wrapped) makes a Claude subscription profile", `id ${id}; ${JSON.stringify({ runtime: pa.runtime, access: pa.access })}`, pa.runtime === "claude" && pa.access?.kind === "subscription" && /^claude-subscription/.test(id));
  const credFile = join(A.data, "homes", id, ".credentials.json");
  const creds = JSON.parse(readFileSync(credFile, "utf8")).claudeAiOauth;
  const day = 365 * 86400000;
  check("its .credentials.json has the token, no refreshToken, expiresAt about now+365d, mode 0600",
    `accessToken ok: ${creds.accessToken === GOOD}; refreshToken: ${JSON.stringify(creds.refreshToken)}; expiresAt-now: ${((creds.expiresAt - Date.now()) / 86400000).toFixed(2)}d; scopes ${JSON.stringify(creds.scopes)}; mode ${(statSync(credFile).mode & 0o777).toString(8)}`,
    creds.accessToken === GOOD && !creds.refreshToken && Math.abs(creds.expiresAt - (Date.now() + day)) < 5 * 60000 && (statSync(credFile).mode & 0o777) === 0o600);
  check("the profile's config has its own home", `home ${pa.home ?? "(not in the overview)"}; on disk: ${existsSync(join(A.data, "homes", id))}`, existsSync(join(A.data, "homes", id)));

  say("2. its check is ok and, before any chat, a probe tells its allowance");
  const used = (q: any) => (q?.windows ?? []).map((w: any) => `${w.label}=${w.usedPercent}`).join(",");
  await owner.call("profile.check", { station: addr(A), id });
  await owner.call("profile.quota", { station: addr(A), id });
  const settled = await until(async () => {
    const p = profileOn(overviewA, id);
    return p?.check && p?.quota?.state === "ok" ? p : null;
  }, "A's check and probed quota of it", 100).catch(() => profileOn(overviewA, id));
  check("A's check of it is ok", `check: ${JSON.stringify(settled?.check)}`, settled?.check?.state === "ok" || settled?.check?.ok === true);
  check("before any chat its quota is what the probe told: ok, 5 hours 3%, weekly 12%, read now (not seen in a chat)", `quota: ${JSON.stringify(settled?.quota).slice(0, 240)}`,
    settled?.quota?.state === "ok" && used(settled.quota) === "5 小时=3,每周=12" && settled.quota.seenAt === undefined && typeof settled.quota.checkedAt === "number");
  const probed = probes(A);
  const probeArgs = probed[0]?.argv ?? [];
  check("one probe ran: Claude Code's -p, Haiku, one turn, no tools, the token in its environment and never in its arguments", `probes ${probed.length}; argv ${JSON.stringify(probeArgs).slice(0, 200)}; token in env: ${probed[0]?.env?.CLAUDE_CODE_OAUTH_TOKEN === GOOD}`,
    probed.length === 1 && probeArgs.includes("claude-haiku-4-5-20251001") && probeArgs.includes("--max-turns") && probed[0]!.env.CLAUDE_CODE_OAUTH_TOKEN === GOOD && !JSON.stringify(probeArgs).includes(GOOD));

  say("3. a turn on A runs on it with the fake claude");
  const chat = await until(async () => owner.call("chat.create", { station: addr(A), runtime: "claude", model: "claude-opus-4-1", profile: id }).catch(() => null), "chat.create on A", 50);
  await owner.call("chat.send", { station: addr(A), session: String(chat.key), text: "limits:8:17 post:reply-one" });
  await until(async () => starts(A).length > 0, "the fake claude started on A", 150);
  const envA = starts(A).at(-1)!.env;
  check("the process got CLAUDE_CODE_OAUTH_TOKEN = the token and CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH=1", `token ok: ${envA.CLAUDE_CODE_OAUTH_TOKEN === GOOD}; refresh flag: ${envA.CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH}; entrypoint ${envA.CLAUDE_CODE_ENTRYPOINT}`, envA.CLAUDE_CODE_OAUTH_TOKEN === GOOD && envA.CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH === "1");
  // The fake's post ends its turn all_done, through the station's tools (its card says "answered the question that was asked").
  await until(async () => said(A, "answered the question that was asked"), "the turn ended all_done on A", 100).catch(() => null);
  check("the turn ran to its end, all_done through the station's tools", `its card in A's store: ${said(A, "answered the question that was asked")}`, said(A, "answered the question that was asked"));
  const toldA = await until(async () => (used(profileOn(overviewA, id)?.quota) === "5 小时=8,每周=17" ? profileOn(overviewA, id).quota : null), "A's quota told by the turn", 100).catch(() => null);
  // (extra usage is not in the overview the core sends: read where A keeps it)
  const keptRaw = queryDb(
    A,
    (db) => (db.prepare("SELECT quota_json FROM profile_status WHERE profile = ?").get(id) as { quota_json?: string | null } | undefined)?.quota_json ?? null,
    null,
  );
  const keptA = JSON.parse(keptRaw?.trim() || "null");
  check("what the turn told (rate_limit_event) is its quota on A: ok, 5 hours 8%, weekly 17%, resets in ms, extra usage off", `overview: ${JSON.stringify(toldA).slice(0, 240)}; kept: ${JSON.stringify(keptA).slice(0, 240)}`,
    toldA?.state === "ok" && used(toldA) === "5 小时=8,每周=17" && toldA.windows[0].resetsAt === 1795960200000 && toldA.windows[1].resetsAt === 1796313600000 && keptA?.extraUsage === false);
  check("it says when it was last seen, apart from a reading of the provider (seenAt, in words for the app)", `seenAt ${toldA?.seenAt}; kept ${keptA?.seenAt}; in words ${JSON.stringify(toldA?.time?.seenAt ?? null).slice(0, 120)}`,
    typeof keptA?.seenAt === "number" && toldA?.seenAt === keptA.seenAt && typeof toldA?.time?.seenAt?.ago === "string");
  await owner.call("profile.quota", { station: addr(A), id });
  await sleep(800);
  check("asked again by a person within a minute of its probe, it stands, not probed again", `quota: ${JSON.stringify(profileOn(overviewA, id)?.quota).slice(0, 200)}; probes ${probes(A).length}`, used(profileOn(overviewA, id)?.quota) === "5 小时=8,每周=17" && probes(A).length === 1);

  say("4. shared from A to B: the borrowed copy runs on the lent token and is not signed out");
  await owner.call("profile.share", { station: addr(A), id, on: true });
  const borrowed = await until(async () => {
    const p = (overviewB().profiles as any[]).find((x) => x.share?.role === "user");
    return p ?? null;
  }, "the borrowed copy on B", 200).catch(() => null);
  check("B lists a borrowed copy of it", `B profiles: ${JSON.stringify((overviewB().profiles as any[]).map((p) => ({ id: p.id, share: p.share, runtime: p.runtime })))}`, borrowed !== null);
  if (borrowed) {
    const chatB = await until(async () => owner.call("chat.create", { station: addr(B), runtime: "claude", model: "claude-opus-4-1", profile: borrowed.id }).catch(() => null), "chat.create on B", 50);
    await owner.call("chat.send", { station: addr(B), session: String(chatB.key), text: "say:hi-from-b" });
    await until(async () => starts(B).length > 0, "the fake claude started on B", 150).catch(() => null);
    const envB = starts(B).at(-1)?.env ?? {};
    check("on B the borrowed copy's turn got the lent token in its env", `token ok: ${envB.CLAUDE_CODE_OAUTH_TOKEN === GOOD}; refresh flag: ${envB.CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH}`, envB.CLAUDE_CODE_OAUTH_TOKEN === GOOD);
    const checkB = await owner.call("profile.check", { station: addr(B), id: borrowed.id }).catch(() => null);
    const quotaB = await owner.call("profile.quota", { station: addr(B), id: borrowed.id }).catch(() => null);
    const pb = await until(async () => {
      const p = profileOn(overviewB, borrowed.id);
      return p?.check && p?.quota ? p : null;
    }, "B's rechecked status", 100).catch(() => profileOn(overviewB, borrowed.id));
    const signedOut = JSON.stringify([checkB, quotaB, pb?.check, pb?.quota, pb?.signedOut, pb?.state]).toLowerCase().includes("signed");
    check("B's view of it, rechecked, is not signed out (quota ok or unsupported)", `check ${JSON.stringify(pb?.check)}; quota ${JSON.stringify(pb?.quota).slice(0, 200)}`, !signedOut && (pb?.check?.state === "ok" || pb?.check?.ok === true) && ["ok", "unsupported"].includes(pb?.quota?.state));
    check("B's copy shows its host's quota as its turns told it", `quota ${JSON.stringify(pb?.quota).slice(0, 200)}`, pb?.quota?.state === "ok" && used(pb?.quota) === "5 小时=8,每周=17");
    // A turn on A finds the 5 hours used up: the copy on B is told without being asked.
    const full = await owner.call("chat.create", { station: addr(A), runtime: "claude", model: "claude-opus-4-1", profile: id });
    await owner.call("chat.send", { station: addr(A), session: String(full.key), text: "limits:100:17:rejected post:full" });
    await until(async () => used(profileOn(overviewA, id)?.quota) === "5 小时=100,每周=17", "A's 5 hours used up", 150).catch(() => null);
    const fullB = await until(async () => (used(profileOn(overviewB, borrowed.id)?.quota) === "5 小时=100,每周=17" ? profileOn(overviewB, borrowed.id).quota : null), "B told of it", 150).catch(() => null);
    check("refused for its 5 hours on A: used up on A, and B's copy told so without asking", `A: ${used(profileOn(overviewA, id)?.quota)}; B: ${used(profileOn(overviewB, borrowed.id)?.quota)}`, used(profileOn(overviewA, id)?.quota) === "5 小时=100,每周=17" && fullB !== null);
  }

  say("5. a second token pasted over the login: a turn found expired is handed it; with no newer one it fails");
  goodTokens.add(NEXT);
  // Nothing newer yet: "expired" is refused its renewal, and the turn ends on authentication.
  const expired = await owner.call("chat.create", { station: addr(A), runtime: "claude", model: "claude-opus-4-1", profile: id });
  const stdinBefore = told(A).length;
  await owner.call("chat.send", { station: addr(A), session: String(expired.key), text: "expired" });
  await until(async () => /refresh_failed/.test(told(A).slice(stdinBefore)), "the station refused the renewal", 150).catch(() => null);
  await until(async () => said(A, "Failed to authenticate"), "the turn's failure", 100).catch(() => null);
  const answerA = told(A).slice(stdinBefore).split("\n").filter((l) => l.includes("control_response")).join("\n");
  check("with no newer token, 'expired' is refused its renewal and the turn fails on authentication", `renewal answer: ${answerA.slice(0, 200)}; the failure is in A's store: ${said(A, "Failed to authenticate")}`,
    /"accessToken":null,"reason":"refresh_failed"/.test(answerA) && said(A, "Failed to authenticate") && !said(A, "> token:"));

  // A process on the first token, its turn ended in a state (the fake posts to the station's tools, so the station keeps the
  // process), then a second token pasted, then "expired": Claude Code finds its token refused, and is handed the new one in place.
  const warm = await owner.call("chat.create", { station: addr(A), runtime: "claude", model: "claude-opus-4-1", profile: id });
  const processes = starts(A).length;
  await owner.call("chat.send", { station: addr(A), session: String(warm.key), text: "say:warm post:warm" });
  await until(async () => starts(A).length > processes, "a process on the first token", 150);
  const oldProcess = starts(A).at(-1)!;
  check("the process that will see the token refused runs on the first token", `token ok: ${oldProcess.env.CLAUDE_CODE_OAUTH_TOKEN === GOOD}`, oldProcess.env.CLAUDE_CODE_OAUTH_TOKEN === GOOD);
  await until(async () =>
    queryDb(
      A,
      (db) =>
        Boolean(
          db
            .prepare(
              "SELECT 1 FROM entries e JOIN threads th ON th.id = e.thread JOIN sessions s ON s.key = th.home WHERE e.kind = 'message' AND e.author_kind = 'agent' AND e.text = 'warm' AND s.running = 0 AND EXISTS (SELECT 1 FROM turns t WHERE t.session_key = s.key AND t.ended_at IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.session_key = s.key AND t.ended_at IS NULL) LIMIT 1",
            )
            .get(),
        ),
      false,
    ),
    "the warm turn ended on A",
    150,
  );
  await owner.call("profile.loginToken", { station: addr(A), id, token: NEXT });
  const creds2 = JSON.parse(readFileSync(credFile, "utf8")).claudeAiOauth;
  check("profile.loginToken replaces the login", `accessToken is the second: ${creds2.accessToken === NEXT}; refreshToken ${JSON.stringify(creds2.refreshToken)}; expiresAt-now ${((creds2.expiresAt - Date.now()) / 86400000).toFixed(2)}d`, creds2.accessToken === NEXT && !creds2.refreshToken);
  const anew = await until(async () => {
    const q = profileOn(overviewA, id)?.quota;
    return probes(A).length > 1 && q?.state === "ok" && q.seenAt === undefined ? q : null;
  }, "A's quota after the new token", 100).catch(() => null);
  const newProbe = probes(A).at(-1);
  check("signed in anew, nothing the first token told stands: probed at once on the new token, 5 hours 3%, weekly 12%, not seen in a chat", `quota: ${JSON.stringify(profileOn(overviewA, id)?.quota).slice(0, 200)}; check: ${JSON.stringify(profileOn(overviewA, id)?.check)?.slice(0, 200)}; probes ${probes(A).length}; on the new token: ${newProbe?.env?.CLAUDE_CODE_OAUTH_TOKEN === NEXT}`,
    anew !== null && used(anew) === "5 小时=3,每周=12" && newProbe?.env?.CLAUDE_CODE_OAUTH_TOKEN === NEXT);
  const mark = told(A).length;
  await owner.call("chat.send", { station: addr(A), session: String(warm.key), text: "expired" });
  await until(async () => told(A).slice(mark).includes(NEXT), "the station handed the new token", 150).catch(() => null);
  // (what it says is told with the token it runs on taken out)
  await until(async () => said(A, "> token:[redacted]"), "the turn's last words on the new token (quoted once it told nobody)", 200).catch(() => null);
  const handed = told(A).slice(mark).split("\n").filter((l) => l.includes("control_response")).join("\n");
  check("a turn on A prompted 'expired' is handed the new token by oauth_token_refresh, and its words are told without it", `renewal answer: ${handed.slice(0, 260)}; told: ${JSON.stringify(stationSaid(A))}; the token in A's store: ${said(A, NEXT)}`, handed.includes(`"accessToken":"${NEXT}"`) && said(A, "> token:[redacted]") && !said(A, NEXT));

  say("summary");
  console.table(results.map((r) => ({ check: r.check, ok: r.ok ? "PASS" : "FAIL" })));
  console.log("anthropic asked:", asked.join(" | "));
  await owner.close();
  return results.every((r) => r.ok);
}

let ok = false;
try {
  ok = await main();
} catch (e) {
  console.error("e2e stopped:", e);
  // If dev.ts just crashed and closed its socket, the outer `pnpm exec` wrapper can take
  // a few milliseconds longer to flush stderr and emit `close`; wait briefly before cleanup
  // kills it, while leaving `cloudExit` null if the server is still alive.
  if (cloud) await Promise.race([cloudClosed, sleep(500)]);
  if (cloudExit) console.error("dev cloud exited:", cloudExit);
  if (cloudStderr.trim()) console.error("dev cloud stderr:\n" + cloudStderr.trim());
} finally {
  anthropic?.close();
  await stopCloud();
  stopStations();
}
process.exit(ok ? 0 : 1);
