// A turn under way on Windows as its station goes and the next one comes, in real processes: handed over, stopped, killed,
// its runner killed, its runner's pid a service's since, and an agent that a release from before left with no runner, whose
// pid another process may have, as the station's own. One agent runs at a time, throughout: each says as it starts whether
// another of its chat does (a mutex it holds for as long as it lives), so no moment is between two looks.
// Usage: node pion/station-host/tests/windows_turns.mjs <stillfail-station-pion.exe> <stillfail-runner.exe> [case]
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { end, launcher, program, within } from "./windows_station.mjs";

const [binary, runner, only] = process.argv.slice(2);
assert.ok(binary && runner, "usage: windows_turns.mjs <stillfail-station-pion.exe> <stillfail-runner.exe> [case]");

// Claude Code as the station talks to it. It tells this test over a pipe what it does, starts a child that lives until it
// is ended, and answers a prompt once it is told `go`.
const AGENT = String.raw`
using System; using System.Diagnostics; using System.IO; using System.IO.Pipes; using System.Text; using System.Text.RegularExpressions; using System.Threading;
class Agent {
  static int Main(string[] a) {
    if (Array.IndexOf(a, "--version") >= 0) { Console.WriteLine("2.1.0 (Claude Code)"); return 0; }
    // (asked about its sign-in and the like: no agent, and it knows of none)
    if (Array.IndexOf(a, "-p") < 0 && Array.IndexOf(a, "--child") < 0 && Array.IndexOf(a, "--left") < 0) return 0;
    string name = Environment.GetEnvironmentVariable("FIXTURE_PIPE"), pid = Process.GetCurrentProcess().Id.ToString();
    UTF8Encoding utf8 = new UTF8Encoding(false);
    NamedPipeClientStream pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
    pipe.Connect();
    StreamReader told = new StreamReader(pipe, utf8);
    Action<string> tell = delegate(string s) { byte[] b = utf8.GetBytes(s + "\n"); pipe.Write(b, 0, b.Length); pipe.Flush(); };
    if (Array.IndexOf(a, "--child") >= 0) { tell("child " + pid); told.ReadLine(); return 0; }
    Mutex mine = new Mutex(false, name); bool alone;
    try { alone = mine.WaitOne(0); } catch (AbandonedMutexException) { alone = true; }
    tell("agent " + pid + (alone ? " alone" : " second"));
    ProcessStartInfo child = new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName, "--child");
    // (pipes of its own: one that shares its parent's stdin waits, as it starts, for the parent's read of it to end)
    child.UseShellExecute = false; child.RedirectStandardInput = child.RedirectStandardOutput = child.RedirectStandardError = true;
    Process started = Process.Start(child);
    if (Array.IndexOf(a, "--left") >= 0) { told.ReadLine(); return 0; }
    int i = Array.IndexOf(a, "--session-id"); if (i < 0) i = Array.IndexOf(a, "--resume");
    string sid = i >= 0 ? a[i + 1] : "none", line; int n = 0;
    Stream stdout = Console.OpenStandardOutput();
    Action<string> say = delegate(string s) { byte[] b = utf8.GetBytes(s + "\n"); stdout.Write(b, 0, b.Length); stdout.Flush(); };
    StreamReader stdin = new StreamReader(Console.OpenStandardInput(), utf8);
    while ((line = stdin.ReadLine()) != null) {
      if (line.IndexOf("\"type\":\"user\"") < 0) continue;
      n++;
      say("{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"" + sid + "\",\"model\":\"default\",\"tools\":[],\"mcp_servers\":[]}");
      say("{\"type\":\"assistant\",\"message\":{\"id\":\"m" + pid + "-" + n + "\",\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"working\"}]},\"session_id\":\"" + sid + "\"}");
      // (every message in it, as often as it is there: one prompt may hold what two sent)
      string held = "";
      for (Match m = Regex.Match(line, "fixture-(first|second)"); m.Success; m = m.NextMatch()) held += (held == "" ? "" : ",") + m.Groups[1].Value;
      tell("prompt " + pid + " " + (held == "" ? "station" : held));
      if (told.ReadLine() == null) return 1;
      say("{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"duration_ms\":1,\"num_turns\":1,\"session_id\":\"" + sid + "\",\"result\":\"done\"}");
    }
    GC.KeepAlive(mine); GC.KeepAlive(started);
    return 0;
  }
}`;

// Leaves nobody a right to open the second process it is given, as Windows does its own: no entry in its access list, and
// the right to debug any, which an administrator's processes may hold (CI's do), taken off the first. (No PowerShell: on
// ARM64 it takes half a minute to start and compile this.)
const SHUT = String.raw`
using System; using System.Diagnostics; using System.Runtime.InteropServices; using System.Security.AccessControl;
class Shut {
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetKernelObjectSecurity(IntPtr h, int what, byte[] sd);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr h, int access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool LookupPrivilegeValueW(string system, string name, out long luid);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool AdjustTokenPrivileges(IntPtr token, bool all, int[] to, int size, IntPtr was, IntPtr n);
  static void Sure(bool ok, string what) { if (!ok) throw new Exception(what + ": " + Marshal.GetLastWin32Error()); }
  static int Main(string[] a) {
    try {
      using (Process holder = Process.GetProcessById(int.Parse(a[0])), service = Process.GetProcessById(int.Parse(a[1]))) {
        IntPtr token; long luid;
        Sure(OpenProcessToken(holder.Handle, 0x20, out token), "OpenProcessToken");
        Sure(LookupPrivilegeValueW(null, "SeDebugPrivilege", out luid), "LookupPrivilegeValue");
        byte[] l = BitConverter.GetBytes(luid);
        int[] removed = { 1, BitConverter.ToInt32(l, 0), BitConverter.ToInt32(l, 4), 4 };
        Sure(AdjustTokenPrivileges(token, false, removed, 0, IntPtr.Zero, IntPtr.Zero), "AdjustTokenPrivileges");
        RawSecurityDescriptor sd = new RawSecurityDescriptor("D:"); byte[] b = new byte[sd.BinaryLength]; sd.GetBinaryForm(b, 0);
        Sure(SetKernelObjectSecurity(service.Handle, 4, b), "SetKernelObjectSecurity");
      }
      return 0;
    } catch (Exception e) { Console.Error.WriteLine(e); return 1; }
  }
}`;

const root = await mkdtemp(join(tmpdir(), "host-turns-"));
const bin = join(root, "bin");
await mkdir(bin);
program(bin, "claude", AGENT);
const shutter = program(root, "shut", SHUT);

/** The agents' end of their pipe: who runs, what each was asked, and whether two ever did at once. */
async function agents(name) {
  const running = new Map();
  const prompts = [];
  const second = [];
  let go = false;
  let waiting = [];
  const told = () => { waiting = waiting.filter((w) => { const got = w.look(); if (got) w.found(got); return !got; }); };
  const server = createServer((socket) => {
    let mine;
    socket.on("error", () => {});
    socket.on("close", () => { if (mine) { running.delete(mine.pid); mine.over(); told(); } });
    createInterface({ input: socket }).on("error", () => {}).on("line", (line) => {
      const [kind, pid, what] = line.split(" ");
      if (kind === "prompt") {
        prompts.push({ pid: Number(pid), what: what.split(",") });
        if (go) socket.write("go\n");
        told();
        return;
      }
      let over;
      const ended = new Promise((resolve) => { over = resolve; });
      mine = { kind, pid: Number(pid), ended, over, go: () => socket.write("go\n") };
      running.set(mine.pid, mine);
      if (kind === "agent" && what !== "alone") second.push(mine.pid);
      told();
    });
  });
  server.listen(`\\\\.\\pipe\\${name}`);
  await once(server, "listening");
  const of = (kind) => [...running.values()].filter((p) => p.kind === kind);
  return {
    prompts, second,
    agents: () => of("agent"),
    all: () => [...running.values()],
    /** What `look` gives, once an agent has said or ended what makes it give something. */
    when: (look) => new Promise((found) => { waiting.push({ look, found }); told(); }),
    /** Lets the turn under way end, and every one after it. */
    go() { go = true; for (const p of of("agent")) p.go(); },
    async close() {
      for (const p of running.values()) spawnSync("taskkill", ["/PID", String(p.pid), "/F"]);
      server.close();
    },
  };
}

const kill = (pid, late) => end(runner, [pid], late);
/** Nobody may open `pid` from now on, nor debug any process from this one and so from the stations it starts. */
const shut = (pid) => execFileSync(shutter, [String(process.pid), String(pid)], { stdio: "inherit" });

let port = 47723;
/** A station's directory, and what works on it. */
async function place(name) {
  const data = join(root, name);
  await mkdir(join(data, "homes", "cc"), { recursive: true });
  await writeFile(join(data, "BUILD"), "");
  await writeFile(join(data, "config.json"), JSON.stringify({ language: "en", profiles: [{
    id: "cc", name: "cc", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"],
  }] }));
  const pipe = `stillfail-turns-${process.pid}-${name}`;
  const fixture = await agents(pipe);
  const stations = launcher(binary);
  const ports = [port++, port++];
  // (under the name it has: given two that differ in case, Node keeps one)
  const path = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH");
  const env = { [path]: `${bin};${process.env.PATH}`, FIXTURE_PIPE: pipe, STILLFAIL_RUNNER: runner, STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_NO_DHT: "1" };
  const rows = (sql, ...args) => { const db = new DatabaseSync(join(data, "stillfail.db"), { timeout: 5000 }); try { return db.prepare(sql).all(...args); } finally { db.close(); } };
  let thread;
  const at = {
    name, data, fixture,
    /** Another station, up to its channel. */
    start: async () => at.up = await stations.start(data, ports, env),
    /** The last one stopped, once what it was starting is up and in its file, or over: killed, it may leave that half made. */
    async stop() {
      at.up.send({ op: "stop" });
      assert.deepEqual(await at.up.ended, [0, null]);
    },
    /** Its agents' door, once it serves. */
    async door(station) {
      for (;;) { const said = await station.next("serving"); if (said.serving === "mcp") return `http://127.0.0.1:${said.port}/admin-api`; }
    },
    async ask(door, path, body) {
      const answer = await fetch(door + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
      const text = await answer.text();
      assert.ok(answer.ok, `POST ${path}: ${answer.status} ${text}`);
      return text ? JSON.parse(text) : null;
    },
    /** What `look` gives, once the station says something that makes it give something. */
    async told(door, look) {
      const stream = await fetch(`${door}/events`);
      assert.ok(stream.ok, `GET /events: ${stream.status}`);
      return async () => {
        let got = look();
        const said = stream.body[Symbol.asyncIterator]();
        while (!got && !(await said.next()).done) got = look();
        await said.return();
        return got;
      };
    },
    say: (door, text) => at.ask(door, `/threads/${thread}/messages`, { text }),
    /** Whether the first message is noted as read by its agent, so that it is not given again. */
    noted: () => rows("SELECT d.delivered_at FROM deliveries d JOIN entries e ON e.thread = d.thread AND e.n = d.n WHERE e.text = 'fixture-first'")[0].delivered_at !== null,
    turns: () => existsSync(join(data, "stillfail.db")) ? rows("SELECT id, kind, started_at, ended_at, outcome, detail FROM turns ORDER BY started_at") : [],
    async runner() {
      const dir = join(data, "run", "runners");
      const file = (await readdir(dir)).find((f) => f.startsWith("claude-") && f.endsWith(".json"));
      return { file: join(dir, file), ...JSON.parse(await readFile(join(dir, file), "utf8")) };
    },
    /** Up to its first turn under way. */
    async begin() {
      at.first = await at.start();
      const door = await at.door(at.first);
      const made = await at.ask(door, "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5" });
      thread = made.thread.thread?.id ?? made.thread.id;
      // (a chat of this machine's own person: the station is in no workspace, whose chats it would not run)
      rows("UPDATE sessions SET ws = ?", "0".repeat(26));
      await at.say(door, "fixture-first");
      await fixture.when(() => fixture.prompts.length > 0 && fixture.all().length === 2);
      at.one = fixture.agents()[0];
      at.agent = at.one.pid;
    },
    /** Ends what is left: the station, then its runner, which waits for the next one and works in the directory. */
    async close() {
      await stations.close();
      const left = await at.runner().catch(() => null);
      if (left) await within((late) => kill(left.runner, late));
      await fixture.close();
    },
  };
  return at;
}

/** The turn went on in the agent it began in, its message given once, and ended as it would have. */
async function wentOn(at, door) {
  assert.deepEqual(at.fixture.agents().map((p) => p.pid), [at.agent], "the agent before runs on, alone");
  const ended = await at.told(door, () => at.turns().find((t) => t.ended_at));
  at.fixture.go();
  const turn = await ended();
  assert.equal(turn.outcome, "completed", JSON.stringify(turn));
  assert.deepEqual(at.fixture.prompts.flatMap((p) => p.what.filter((w) => w === "first").map(() => p.pid)), [at.agent], "its message given once");
}

/** A message after the turn was cut off is answered by one agent, a new one. */
async function begunAgain(at, door) {
  at.fixture.go();
  await at.say(door, "fixture-second");
  const { pid } = await at.fixture.when(() => at.fixture.prompts.find((p) => p.what.includes("second")));
  // (it is over, not only another by its pid: Windows may give the new one the same)
  await at.one.ended;
  assert.deepEqual(at.fixture.agents().map((p) => p.pid), [pid]);
}

/** The station killed, its runner too, and an agent left as a release from before did: its parent, whose pid the runner's
 *  file gives, is gone, or stays and is given to `stays`. The agent and what it started. */
async function leftBy(at, late, stays) {
  const { file, runner: pid, ...said } = await at.runner();
  at.first.child.kill("SIGKILL");
  await at.first.ended;
  const kept = await readFile(file, "utf8");
  await kill(pid, late);
  // (its own agent goes with it: one still seen here would be taken for the one left)
  await at.fixture.when(() => at.fixture.all().length === 0);
  let startedAt = Date.now();
  const parent = spawn(process.execPath, ["-e", `require("node:child_process").spawn(process.argv[1], ["--left"], { detached: true, stdio: "ignore" }).unref(); ${stays ? "process.stdin.resume()" : ""}`, join(bin, "claude.exe")], {
    stdio: ["pipe", "ignore", "inherit"], env: { ...process.env, FIXTURE_PIPE: `stillfail-turns-${process.pid}-${at.name}` },
  });
  const over = once(parent, "exit");
  if (stays) {
    // (it began no later than the runner said it did, as one does that got the pid within the second)
    startedAt = Date.now();
    stays(parent);
  } else await over;
  const [left] = await at.fixture.when(() => at.fixture.all().length === 2 && at.fixture.agents().length === 1 && at.fixture.agents());
  const both = at.fixture.all();
  await writeFile(file, JSON.stringify({ ...JSON.parse(kept), ...said, runner: parent.pid, pid: left.pid, pgid: left.pid, startedAt }));
  return both;
}

/** The next station ends the agent left and what that started, `both`, and only then begins one for the next message. That
 *  one is given each message once, but not the first where the station before noted that its agent read it. */
async function endedFirst(at, both) {
  const noted = at.noted(), before = at.fixture.prompts.length;
  await at.say(await at.door(await at.start()), "fixture-second");
  // (none is told to go before: the one left would end by itself)
  await Promise.all(both.map((p) => p.ended));
  // (the turn that was cut off may go on by itself before that message is taken)
  at.fixture.go();
  const { pid } = await at.fixture.when(() => at.fixture.prompts.find((p) => p.what.includes("second")));
  assert.deepEqual(at.fixture.agents().map((p) => p.pid), [pid]);
  const given = at.fixture.prompts.slice(before).flatMap((p) => p.what).filter((w) => w !== "station");
  assert.deepEqual(given, noted ? ["second"] : ["first", "second"], `the first message ${noted ? "" : "not "}noted as read`);
}

const cases = {
  async "handed over"(at) {
    const next = await at.start();
    await next.next("taking");
    at.first.send({ op: "handover" });
    next.send({ op: "carried", carried: (await at.first.next("carry")).carry });
    assert.deepEqual(await at.first.ended, [0, null]);
    await wentOn(at, await at.door(next));
  },
  async "stopped and started"(at) {
    at.first.send({ op: "stop" });
    assert.deepEqual(await at.first.ended, [0, null]);
    await wentOn(at, await at.door(await at.start()));
  },
  async "killed and started"(at) {
    at.first.child.kill("SIGKILL");
    await at.first.ended;
    await wentOn(at, await at.door(await at.start()));
  },
  async "killed with its runner"(at, late) {
    const before = at.fixture.all();
    const { runner: pid } = await at.runner();
    at.first.child.kill("SIGKILL");
    await at.first.ended;
    await kill(pid, late);
    // (all of it: what the agent started works on in the same files)
    await Promise.all(before.map((p) => p.ended));
    await begunAgain(at, await at.door(await at.start()));
  },
  // Windows started again, and the runner's pid went to a service, which nobody may open.
  async "its runner's pid a service's since"(at, late) {
    const before = at.fixture.all();
    const { file, runner: pid } = await at.runner();
    at.first.child.kill("SIGKILL");
    await at.first.ended;
    const kept = await readFile(file, "utf8");
    await kill(pid, late);
    await Promise.all(before.map((p) => p.ended));
    const service = spawn("ping.exe", ["-n", "600", "127.0.0.1"], { stdio: "ignore" });
    try {
      shut(service.pid);
      assert.throws(() => process.kill(service.pid, 0), { code: "EPERM" });
      await writeFile(file, JSON.stringify({ ...JSON.parse(kept), runner: service.pid }));
      await begunAgain(at, await at.door(await at.start()));
    } finally {
      service.kill();
    }
  },
  // A release from before: its runner ended with it, its agent did not.
  async "left by a release from before"(at, late) {
    await endedFirst(at, await leftBy(at, late));
  },
  // The same, and Windows gave the runner's pid out again within the second: a process that is no runner has it. The agent
  // left is ended first, then one begins. Were that process taken for the runner in the first alone, both would run.
  // The station's own went to what that agent started: were it taken for the station before, the next one would wait for
  // it, and end nothing.
  async "left by a release from before, its runner's pid another's"(at, late) {
    let parent;
    const both = await leftBy(at, late, (p) => { parent = p; });
    const hub = join(at.data, "run", "hub.json");
    // (by the clock it may be that station: only the start that Windows recorded tells them apart)
    await writeFile(hub, JSON.stringify({ ...JSON.parse(await readFile(hub, "utf8")), pid: both.find((p) => p.kind === "child").pid, startedAt: Date.now() }));
    try {
      await endedFirst(at, both);
      assert.equal(parent.exitCode, null, "the process that has the runner's pid is let be");
    } finally {
      parent.kill();
    }
  },
};

const failed = [];
for (const [name, run] of Object.entries(cases)) {
  if (only && name !== only) continue;
  const from = performance.now();
  const dir = name.replaceAll(" ", "-");
  const at = await place(dir);
  try {
    await within((late) => at.begin().then(() => run(at, late)).then(at.stop));
    assert.deepEqual(at.fixture.second, [], "agents started beside another of their chat");
    console.log(`windows_turns: ok ${name} (${Math.round(performance.now() - from)} ms)`);
  } catch (e) {
    failed.push(name);
    console.log(`windows_turns: FAILED ${name}: ${e.stack}`);
    console.log(`  agents ${JSON.stringify(at.fixture.all())}, beside another ${JSON.stringify(at.fixture.second)}, prompts ${JSON.stringify(at.fixture.prompts)}\n  turns ${JSON.stringify(at.turns())}\n  runners ${JSON.stringify(await at.runner().catch((e) => e.message))}`);
  } finally {
    await at.close();
  }
}
await rm(root, { recursive: true, force: true }).catch((e) => console.log(`left ${root}: ${e.message}`));
assert.deepEqual(failed, []);
