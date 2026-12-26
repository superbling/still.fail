import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, get as httpGet, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

// `stillfail admin` (bin/stillfail, bin/stillfail.cmd, bin/stillfail.ps1, all through stillfail-cli: pion/cli, STILLFAIL_CLI
// as `node scripts/native.ts run cli --` gives it) runs the Pion station's admin CLI, and in a clone, which has none,
// Node's, which says the same (station/test/mb-admin-cli.test.ts holds the one to the other). With neither it
// says to update or reinstall, and never runs the `stillfail-reader` an older release left beside it.

const root = fileURLToPath(new URL("..", import.meta.url));
const unix = process.platform !== "win32";
const skipUnix = unix ? false : "bin/stillfail is the Unix command (bin/stillfail.ps1 is Windows')";

const onWindows = process.platform === "win32";
const stillfailCli = process.env.STILLFAIL_CLI ?? "";
assert.ok(stillfailCli && existsSync(stillfailCli), "STILLFAIL_CLI names stillfail-cli: node scripts/native.ts run cli -- node --test test/stillfail-admin-wrapper.test.ts");

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

function run(file: string, args: string[], env: Record<string, string>, cwd?: string): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

// A PATH with only what bin/stillfail's admin branch calls, so that no node is found on it unless a test puts one.
function toolsDir(base: string): string {
  const dir = join(base, "tools");
  mkdirSync(dir);
  for (const tool of ["readlink", "dirname", "basename"]) {
    const at = ["/usr/bin", "/bin"].map((d) => join(d, tool)).find((p) => existsSync(p));
    assert.ok(at, `${tool} is on this machine`);
    symlinkSync(at, join(dir, tool));
  }
  return dir;
}

// What a fake entry saw: which one ran, its arguments, the two variables the command gives it.
const reportJs = (who: string) => `
const out = { who: ${JSON.stringify(who)}, args: process.argv.slice(2), cmd: process.env.STILLFAIL_CMD ?? null, data: process.env.STILLFAIL_DATA ?? null, ...(process.env.FAKE_CWD ? { cwd: process.cwd() } : {}) };
process.stdout.write(JSON.stringify(out) + "\\n");
process.stderr.write("to stderr from " + ${JSON.stringify(who)} + "\\n");
process.exitCode = Number(process.env.FAKE_EXIT ?? "0");
`;

const readerSh = `#!/bin/sh
{
  printf '%s\\n' "reader"
  printf 'cmd=%s\\n' "\${STILLFAIL_CMD:-}"
  printf 'data=%s\\n' "\${STILLFAIL_DATA:-}"
  for a in "$@"; do printf 'arg=%s\\n' "$a"; done
} > "$FAKE_READER_LOG"
echo "reader ran" >&2
exit "\${FAKE_EXIT:-0}"
`;

const pionSh = `#!/bin/sh
printf '%s\\n' "pion" "cmd=\${STILLFAIL_CMD:-}" "data=\${STILLFAIL_DATA:-}"
for a in "$@"; do printf 'arg=%s\\n' "$a"; done
echo "to stderr from pion" >&2
exit "\${FAKE_EXIT:-0}"
`;

interface Layout {
  app: string;
  data: string;
  readerLog: string;
  base: string;
  tools: string;
}

// An app directory laid out as a release (station/stillfail-station-pion, node/bin/node) or as a clone (bin/admin-cli.ts),
// each part only when asked for; `js` and `reader` are what an older release left there, which nothing runs.
function layout(t: TestContext, parts: { pion?: boolean; js?: boolean; ts?: boolean; reader?: boolean; node?: boolean }): Layout {
  const base = mkdtempSync(join(tmpdir(), "sf-admin-wrapper-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const app = join(base, "app");
  mkdirSync(join(app, "bin"), { recursive: true });
  mkdirSync(join(app, "station"), { recursive: true });
  copyFileSync(join(root, "bin", "stillfail"), join(app, "bin", "stillfail"));
  chmodSync(join(app, "bin", "stillfail"), 0o755);
  copyFileSync(stillfailCli, join(app, "station", "stillfail-cli"));
  chmodSync(join(app, "station", "stillfail-cli"), 0o755);
  if (parts.js) writeFileSync(join(app, "station", "admin-cli.js"), reportJs("admin-cli.js"));
  // Type annotations: Node runs the clone's TypeScript as it is.
  if (parts.ts) writeFileSync(join(app, "bin", "admin-cli.ts"), `const typed: string = "ts";\nvoid typed;\n${reportJs("admin-cli.ts")}`);
  if (parts.pion) {
    writeFileSync(join(app, "station", "stillfail-station-pion"), pionSh);
    chmodSync(join(app, "station", "stillfail-station-pion"), 0o755);
  }
  if (parts.reader) {
    writeFileSync(join(app, "station", "stillfail-reader"), readerSh);
    chmodSync(join(app, "station", "stillfail-reader"), 0o755);
  }
  if (parts.node) {
    mkdirSync(join(app, "node", "bin"), { recursive: true });
    symlinkSync(process.execPath, join(app, "node", "bin", "node"));
  }
  const data = join(base, "data dir");
  mkdirSync(data);
  return { app, data, readerLog: join(base, "reader.log"), base, tools: toolsDir(base) };
}

function envFor(l: Layout, more: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: l.tools,
    HOME: l.base,
    STILLFAIL_DATA: l.data,
    FAKE_READER_LOG: l.readerLog,
    ...more,
  };
}

const args = ["users", "get", "a b@example.test", "--json", "--origin", "http://x y"];

function parseReport(stdout: string): { who: string; args: string[]; cmd: string | null; data: string | null } {
  const line = stdout.trim().split("\n")[0]!;
  return JSON.parse(line);
}

test("a release with the Pion station runs its admin CLI, whichever engine is named, with no Node there too", { skip: skipUnix }, async (t) => {
  for (const node of [true, false]) {
    const l = layout(t, { pion: true, js: true, node });
    for (const more of [{}, { STILLFAIL_STATION_ENGINE: "node" }]) {
      const r = await run(join(l.app, "bin", "stillfail"), ["admin", ...args], envFor(l, { FAKE_EXIT: "3", ...more }));
      assert.deepEqual(r, {
        code: 3,
        stdout: ["pion", "cmd=stillfail", `data=${l.data}`, "arg=admin", ...args.map((a) => `arg=${a}`), ""].join("\n"),
        stderr: "to stderr from pion\n",
      });
    }
  }
});

test("a clone runs admin-cli.ts by its Node, never an admin-cli.js or a reader left there", { skip: skipUnix }, async (t) => {
  const l = layout(t, { ts: true, js: true, reader: true, node: true });
  const r = await run(join(l.app, "bin", "stillfail"), ["admin", ...args], envFor(l, { FAKE_EXIT: "3" }));
  assert.equal(r.code, 3, r.stderr);
  assert.deepEqual(parseReport(r.stdout), { who: "admin-cli.ts", args, cmd: "stillfail", data: l.data });
  assert.equal(r.stderr, "to stderr from admin-cli.ts\n");
  assert.equal(existsSync(l.readerLog), false, "the reader did not run");
});

test("Node is taken from STILLFAIL_NODE or the PATH where the clone has none of its own", { skip: skipUnix }, async (t) => {
  const l = layout(t, { ts: true, reader: true });
  const byEnv = await run(join(l.app, "bin", "stillfail"), ["admin", ...args], envFor(l, { STILLFAIL_NODE: process.execPath }));
  assert.equal(byEnv.code, 0, byEnv.stderr);
  assert.equal(parseReport(byEnv.stdout).who, "admin-cli.ts");
  symlinkSync(process.execPath, join(l.tools, "node"));
  const byPath = await run(join(l.app, "bin", "stillfail"), ["admin", ...args], envFor(l));
  assert.equal(byPath.code, 0, byPath.stderr);
  assert.deepEqual(parseReport(byPath.stdout), { who: "admin-cli.ts", args, cmd: "stillfail", data: l.data });
  assert.equal(existsSync(l.readerLog), false, "the reader did not run");
});

test("called as another product's command, admin-cli is told that command's name", { skip: skipUnix }, async (t) => {
  const l = layout(t, { ts: true, reader: true, node: true });
  const link = join(l.base, "links", "monoid");
  mkdirSync(dirname(link));
  symlinkSync(join(l.app, "bin", "stillfail"), link);
  const r = await run(link, ["admin", ...args], envFor(l));
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(parseReport(r.stdout), { who: "admin-cli.ts", args, cmd: "monoid", data: l.data });
});

test("one with neither the Pion station nor a clone's Node and source says to update or reinstall, exit 1, and never runs a reader left there", { skip: skipUnix }, async (t) => {
  for (const parts of [{ reader: true, node: true }, { js: true, reader: true, node: true }, { ts: true }, { node: true }]) {
    const l = layout(t, parts);
    const r = await run(join(l.app, "bin", "stillfail"), ["admin", "whoami"], envFor(l));
    assert.equal(r.code, 1, JSON.stringify(parts));
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /^stillfail admin: .*\/station\/stillfail-station-pion cannot be run; update \(stillfail update\) or reinstall still\.fail\n$/);
    assert.equal(existsSync(l.readerLog), false, "the reader did not run");
  }
});

// This clone's own command and admin CLI against a cloud on 127.0.0.1: what `stillfail admin` prints and exits with is
// what admin-cli.ts run directly prints and exits with.
test("bin/stillfail admin is bin/admin-cli.ts run directly, against a local cloud", { skip: skipUnix }, async (t) => {
  const calls: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    calls.push(`${req.method} ${req.url} ${req.headers.authorization ?? ""}`);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== "Bearer sfa_wrapper_key") return send(401, { error: "unauthorized" });
    if (req.method === "GET" && req.url === "/v1/admin/me") return send(200, { email: "ops@example.test", key: { id: "ak_1", name: "Ops", prefix: "sfa_wrapper" } });
    return send(404, { error: "not_found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const base = mkdtempSync(join(tmpdir(), "sf-admin-wrapper-real-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const data = join(base, "data");
  mkdirSync(data);
  // No proxy of this machine's in between.
  const env = {
    PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
    HOME: base,
    STILLFAIL_NODE: process.execPath,
    STILLFAIL_CLI: stillfailCli,
    STILLFAIL_DATA: data,
  };
  const cases: { argv: string[]; env?: Record<string, string> }[] = [
    { argv: ["--origin", origin, "--key", "sfa_wrapper_key", "whoami"] },
    { argv: ["--origin", origin, "--key", "sfa_wrapper_key", "--json", "whoami"] },
    { argv: ["--origin", origin, "whoami"], env: { STILLFAIL_ADMIN_KEY: "sfa_wrong" } },
    { argv: ["--origin", origin, "--key", "sfa_wrapper_key", "feedback", "get", "FB-1"] },
    { argv: ["--origin", origin, "whoami"] },
    { argv: ["--origin"] },
    { argv: ["--key", "sfa_wrapper_key", "users", "list", "--bogus"] },
    { argv: ["--help"] },
  ];
  for (const c of cases) {
    const caseEnv = { ...env, ...c.env };
    const viaCommand = await run(join(root, "bin", "stillfail"), ["admin", ...c.argv], caseEnv);
    const direct = await run(process.execPath, [join(root, "bin", "admin-cli.ts"), ...c.argv], { ...caseEnv, STILLFAIL_CMD: "stillfail" });
    assert.deepEqual(viaCommand, direct, c.argv.join(" "));
  }
  const [ok, okJson, wrong, missing, noKey, noOrigin, bogus, help] = await Promise.all(
    cases.map((c) => run(join(root, "bin", "stillfail"), ["admin", ...c.argv], { ...env, ...c.env })),
  );
  assert.equal(ok!.code, 0, ok!.stderr);
  assert.match(ok!.stdout, /ops@example\.test/);
  assert.equal(okJson!.code, 0, okJson!.stderr);
  assert.equal(JSON.parse(okJson!.stdout).email, "ops@example.test");
  assert.notEqual(wrong!.code, 0);
  assert.notEqual(missing!.code, 0);
  assert.equal(noKey!.code, 1);
  assert.match(noKey!.stderr, /missing Admin API key/);
  assert.equal(noOrigin!.code, 2);
  assert.equal(bogus!.code, 2);
  assert.equal(help!.code, 0);
  assert.match(help!.stdout, /^Usage: stillfail admin/);
  assert.ok(calls.includes("GET /v1/admin/me Bearer sfa_wrapper_key"), calls.join("\n"));
  assert.ok(calls.includes("GET /v1/admin/me Bearer sfa_wrong"), calls.join("\n"));
});

test("STILLFAIL_CMD the caller gave is kept, to admin-cli", { skip: skipUnix }, async (t) => {
  const l = layout(t, { ts: true, node: true });
  const byNode = await run(join(l.app, "bin", "stillfail"), ["admin", "whoami"], envFor(l, { STILLFAIL_CMD: "monoid" }));
  assert.equal(byNode.code, 0, byNode.stderr);
  assert.equal(parseReport(byNode.stdout).cmd, "monoid");
});

test("a STILLFAIL_NODE that is not there gives way to the clone's Node before the PATH's", { skip: skipUnix }, async (t) => {
  const l = layout(t, { ts: true, reader: true, node: true });
  // A node on the PATH that must not run.
  writeFileSync(join(l.tools, "node"), "#!/bin/sh\necho path-node\nexit 9\n");
  chmodSync(join(l.tools, "node"), 0o755);
  const r = await run(join(l.app, "bin", "stillfail"), ["admin", "whoami"], envFor(l, { STILLFAIL_NODE: join(l.base, "no-node") }));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(parseReport(r.stdout).who, "admin-cli.ts");
  // STILLFAIL_NODE a directory: not a Node either.
  const dir = await run(join(l.app, "bin", "stillfail"), ["admin", "whoami"], envFor(l, { STILLFAIL_NODE: l.base }));
  assert.equal(dir.code, 0, dir.stderr);
  assert.equal(parseReport(dir.stdout).who, "admin-cli.ts");
  assert.equal(existsSync(l.readerLog), false, "the reader did not run");
});

// --data, as the reader's port takes it (station/mb/src/station_main/admin_cli.mbt): the data directory whose
// mesh/cloud.json names the cloud, over STILLFAIL_DATA; the last one given counts.
test("admin-cli takes --data, the last one given, over STILLFAIL_DATA; --data with no value exits 2", { skip: skipUnix }, async (t) => {
  const seen: string[] = [];
  const server = (name: string) => {
    const s = createServer((req: IncomingMessage, res: ServerResponse) => {
      seen.push(`${name} ${req.url}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ email: `${name}@example.test` }));
    });
    return new Promise<string>((resolve) => s.listen(0, "127.0.0.1", () => {
      t.after(() => s.close());
      resolve(`http://127.0.0.1:${(s.address() as { port: number }).port}`);
    }));
  };
  const base = mkdtempSync(join(tmpdir(), "sf-admin-cli-data-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dataWith = async (name: string) => {
    const dir = join(base, `${name} data`);
    mkdirSync(join(dir, "mesh"), { recursive: true });
    writeFileSync(join(dir, "mesh", "cloud.json"), JSON.stringify({ origin: await server(name) }));
    return dir;
  };
  const [envData, first, last] = [await dataWith("env"), await dataWith("first"), await dataWith("last")];
  const env = { PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter), HOME: base, STILLFAIL_NODE: process.execPath, STILLFAIL_CLI: stillfailCli, STILLFAIL_DATA: envData, STILLFAIL_ADMIN_KEY: "sfa_k" };
  const cli = join(root, "bin", "admin-cli.ts");
  const byEnv = await run(process.execPath, [cli, "whoami"], env);
  assert.equal(byEnv.code, 0, byEnv.stderr);
  assert.match(byEnv.stdout, /env@example\.test/);
  const byFlag = await run(process.execPath, [cli, "--data", first, "whoami"], env);
  assert.equal(byFlag.code, 0, byFlag.stderr);
  assert.match(byFlag.stdout, /first@example\.test/);
  const lastWins = await run(process.execPath, [cli, "--data", first, "whoami", "--data", last], env);
  assert.equal(lastWins.code, 0, lastWins.stderr);
  assert.match(lastWins.stdout, /last@example\.test/);
  const noValue = await run(process.execPath, [cli, "whoami", "--data"], env);
  assert.deepEqual(noValue, { code: 2, stdout: "", stderr: "--data requires a value\n" });
  // Through the command: the person's --data over the data it was given.
  const viaCommand = await run(join(root, "bin", "stillfail"), ["admin", "--data", last, "whoami"], env);
  assert.equal(viaCommand.code, 0, viaCommand.stderr);
  assert.match(viaCommand.stdout, /last@example\.test/);
  assert.deepEqual(seen, ["env /v1/admin/me", "first /v1/admin/me", "last /v1/admin/me", "last /v1/admin/me"]);
});

test("admin-cli run through a link to it runs, as it does by its own path", { skip: skipUnix }, async (t) => {
  const base = mkdtempSync(join(tmpdir(), "sf-admin-cli-link-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const link = join(base, "admin-cli.ts");
  symlinkSync(join(root, "bin", "admin-cli.ts"), link);
  const env = { PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter), HOME: base };
  const linked = await run(process.execPath, [link, "--help"], env);
  const direct = await run(process.execPath, [join(root, "bin", "admin-cli.ts"), "--help"], env);
  assert.equal(linked.code, 0, linked.stderr);
  assert.match(linked.stdout, /^Usage: stillfail admin/);
  assert.deepEqual(linked, direct);
  // A clone whose bin/admin-cli.ts is a link, run by the command.
  const app = join(base, "app");
  mkdirSync(join(app, "bin"), { recursive: true });
  copyFileSync(join(root, "bin", "stillfail"), join(app, "bin", "stillfail"));
  chmodSync(join(app, "bin", "stillfail"), 0o755);
  symlinkSync(join(root, "bin", "admin-cli.ts"), join(app, "bin", "admin-cli.ts"));
  const viaCommand = await run(join(app, "bin", "stillfail"), ["admin", "--help"], { ...env, STILLFAIL_NODE: process.execPath, STILLFAIL_CLI: stillfailCli, STILLFAIL_DATA: base });
  assert.deepEqual(viaCommand, direct);
});

test("bin/stillfail does not concatenate partial stdout when readlink -f fails", { skip: skipUnix }, async (t) => {
  const base = mkdtempSync(join(tmpdir(), "sf-readlink-fail-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const app = join(base, "app");
  const tools = toolsDir(base);
  mkdirSync(join(app, "bin"), { recursive: true });
  copyFileSync(join(root, "bin", "stillfail"), join(app, "bin", "stillfail"));
  chmodSync(join(app, "bin", "stillfail"), 0o755);
  symlinkSync(join(root, "bin", "admin-cli.ts"), join(app, "bin", "admin-cli.ts"));
  // Model macOS BSD `readlink -f` printing a partial path to stdout and exiting 1.
  rmSync(join(tools, "readlink"));
  writeFileSync(join(tools, "readlink"), "#!/bin/sh\nprintf '%s\\n' '/nonexistent/.stillfail/app'\nexit 1\n");
  chmodSync(join(tools, "readlink"), 0o755);
  const env = { PATH: [tools, dirname(process.execPath)].join(delimiter), HOME: base, STILLFAIL_NODE: process.execPath, STILLFAIL_CLI: stillfailCli, STILLFAIL_DATA: base };
  const r = await run(join(app, "bin", "stillfail"), ["admin", "--help"], env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^Usage: stillfail admin/);
});

// Windows' scripts keep what removes the release with no stillfail-cli.exe; every other command is stillfail-cli.exe's
// alone, `update` and `replace` from a copy of it beside a copy of stillfail.cmd.
test("bin/stillfail.ps1 and bin/stillfail.cmd have no command of stillfail-cli's of their own", () => {
  const ps1 = readFileSync(join(root, "bin", "stillfail.ps1"), "utf8");
  const branches = ps1.slice(ps1.indexOf("\nswitch ("));
  const firsts = [...branches.matchAll(/^  \{ \$a\[0\] -eq '([a-z-]+)'/gm)].map((m) => m[1]);
  assert.deepEqual(firsts, ["uninstall"]);
  assert.doesNotMatch(ps1, /replace-prepare|STILLFAIL_ARCHIVE|-Verb RunAs|handover/);
  assert.match(branches, /\n  default \{ RunCli \}\n\}\n$/);
  assert.doesNotMatch(ps1, /admin-cli|stillfail-station-pion'|STILLFAIL_NODE'/);
  assert.doesNotMatch(ps1, /\$a\[\d+\.\.\(\$a\.Count\)\]/, "no unguarded slice ending at $a.Count");
  const cmd = readFileSync(join(root, "bin", "stillfail.cmd"), "utf8");
  const gotos = [...cmd.matchAll(/^if \/i "%~([12])"=="([a-z-]+)" goto (\w+)/gm)].map((m) => m.slice(1).join(" "));
  assert.deepEqual(gotos, ["1 uninstall aside", "1 update aside", "1 replace aside", "1 uninstall uninstall"]);
});

// A PowerShell literal: single-quoted, its quotes doubled.
const psLiteral = (s: string) => `'${s.replace(/'/g, "''")}'`;

test("bin/stillfail.ps1 admin under Windows PowerShell 5.1 and PowerShell 7", { skip: onWindows ? false : "bin/stillfail.ps1 is Windows'" }, async (t) => {
  const base = mkdtempSync(join(tmpdir(), "sf-admin-wrapper-ps-"));
  t.after(() => removeTempDir(base));
  const app = join(base, "app");
  mkdirSync(join(app, "bin"), { recursive: true });
  mkdirSync(join(app, "station"), { recursive: true });
  const script = join(app, "bin", "stillfail.ps1");
  copyFileSync(join(root, "bin", "stillfail.ps1"), script);
  copyFileSync(stillfailCli, join(app, "station", "stillfail-cli.exe"));
  // (a clone's: what stillfail-cli runs of it is a script, which says what it was given)
  const adminTs = join(app, "bin", "admin-cli.ts");
  writeFileSync(adminTs, reportJs("admin-cli.ts"));
  const data = join(base, "data dir");
  mkdirSync(data);
  // (Windows' own variables kept, cmd.exe's among them; none of the station's)
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && !/^STILLFAIL_|^FAKE_/i.test(e[0])));
  Object.assign(env, { STILLFAIL_DATA: data, STILLFAIL_NODE: process.execPath });

  const shells: { exe: string; version: string }[] = [];
  for (const exe of ["powershell.exe", "pwsh.exe"]) {
    const probe = await run(exe, ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"], env).catch(() => null);
    if (probe && probe.code === 0) shells.push({ exe, version: probe.stdout.trim() });
  }
  assert.ok(shells.some((s) => s.exe === "powershell.exe" && s.version.startsWith("5.1")), `Windows PowerShell 5.1 is on every Windows: ${JSON.stringify(shells)}`);
  // CI's Windows has both: neither is let off there.
  if (process.env.CI) assert.ok(shells.some((s) => s.exe === "pwsh.exe" && Number(s.version.split(".")[0]) >= 7), `PowerShell 7 is on CI's Windows: ${JSON.stringify(shells)}`);

  for (const { exe, version } of shells) {
    await t.test(`${exe} (${version})`, async () => {
      // As a caller of its own runs it (stillfail.cmd runs stillfail-cli.exe itself).
      const byFile = (argv: string[], more: Record<string, string> = {}) =>
        run(exe, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "admin", ...argv], { ...env, ...more });
      // Each argument exactly as PowerShell holds it (no command line of powershell.exe's own in between).
      const byCall = (argv: string[], more: Record<string, string> = {}) => {
        const command = `& ${psLiteral(script)} admin ${argv.map(psLiteral).join(" ")}; exit $LASTEXITCODE`;
        return run(exe, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")], { ...env, ...more });
      };
      for (const argv of [[], ["whoami"], ["--help"], ["whoami", "--json", "a b"]]) {
        const r = await byFile(argv);
        assert.equal(r.code, 0, `${argv.join(" ")}: ${r.stderr}`);
        assert.deepEqual(parseReport(r.stdout), { who: "admin-cli.ts", args: argv, cmd: "stillfail", data }, argv.join(" "));
      }
      const exact = ["pre", "", "post", 'a"b', 'say "hi there"', "C:\\dir with space\\", "back\\\\\"slash", "tab\there", "a\\\n", "--json"];
      for (const argv of [[], ["whoami"], exact]) {
        const r = await byCall(argv);
        assert.equal(r.code, 0, `${JSON.stringify(argv)}: ${r.stderr}`);
        assert.deepEqual(parseReport(r.stdout).args, argv);
      }
      // Started from one folder, moved to another: Node runs in the one PowerShell is at, where a relative --data (cfg)
      // is found.
      const started = join(base, "started");
      const moved = join(base, "moved");
      mkdirSync(started, { recursive: true });
      mkdirSync(moved, { recursive: true });
      const command = `Set-Location -LiteralPath ${psLiteral(moved)}; & ${psLiteral(script)} admin --data cfg whoami; exit $LASTEXITCODE`;
      const inMoved = await run(exe, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")], { ...env, FAKE_CWD: "1" }, started);
      assert.equal(inMoved.code, 0, inMoved.stderr);
      const report = parseReport(inMoved.stdout) as { cwd?: string; args: string[] };
      assert.equal(realpathSync.native(report.cwd!).toLowerCase(), realpathSync.native(moved).toLowerCase());
      assert.deepEqual(report.args.slice(-3), ["--data", "cfg", "whoami"]);
      const kept = await byFile(["whoami"], { STILLFAIL_CMD: "monoid" });
      assert.equal(parseReport(kept.stdout).cmd, "monoid");
      const failed = await byFile(["whoami"], { FAKE_EXIT: "3" });
      assert.equal(failed.code, 3, failed.stderr);
      assert.equal(failed.stderr.trim(), "to stderr from admin-cli.ts");
      rmSync(adminTs);
      try {
        const missing = await byFile(["whoami"]);
        assert.equal(missing.code, 1);
        assert.match(missing.stderr.trim(), /^stillfail admin: .*\\station\\stillfail-station-pion\.exe cannot be run; update \(stillfail update\) or reinstall still\.fail$/);
      } finally {
        writeFileSync(adminTs, reportJs("admin-cli.ts"));
      }
    });
  }
});

// One argument as a batch file's `%*` hands it on and CommandLineToArgvW reads it back: quoted, its quotes escaped with
// the backslashes before them doubled. (No `%`, and no `"` beside cmd's own special characters: cmd would read those.)
function cmdArg(s: string): string {
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}
// What `cmd.exe /d /s /c` is given to run `script` with `argv`: the whole line in quotes of its own, which /s takes off.
const cmdLine = (script: string, argv: string[]): string => `/d /s /c "${[cmdArg(script), ...argv.map(cmdArg)].join(" ")}"`;

test("a line for cmd.exe quotes each argument", () => {
  assert.equal(cmdArg("status"), '"status"');
  assert.equal(cmdArg(""), '""');
  assert.equal(cmdArg("C:\\dir with space\\"), '"C:\\dir with space\\\\"');
  assert.equal(cmdArg('say "hi"'), '"say \\"hi\\""');
  assert.equal(cmdArg('a\\"b'), '"a\\\\\\"b"');
  assert.equal(cmdLine("C:\\a b\\x.cmd", ["admin", ""]), '/d /s /c ""C:\\a b\\x.cmd" "admin" """');
});

interface LeftInfo {
  port: number;
  pid: number;
  cwd: string;
}

const removeTempDir = (dir: string): void => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

function readLeftInfo(portFile: string): LeftInfo | null {
  if (!existsSync(portFile)) return null;
  const raw = readFileSync(portFile, "utf8").trim();
  if (!raw) return null;
  return JSON.parse(raw) as LeftInfo;
}

// Detached child scripts for the `start` subtest: `left` runs with cwd outside `home`, publishes its port/pid/cwd
// atomically, and closes the HTTP connection before exiting so `home` holds no open directory handle on Windows.
function writeDetachedLeftFixture(cwd: string, portFile: string): void {
  const leftFile = join(cwd, "left");
  writeFileSync(leftFile, `const fs = require("node:fs");
const http = require("node:http");
const tmp = ${JSON.stringify(`${portFile}.tmp`)};
const server = http.createServer((_q, r) => {
  r.setHeader("connection", "close");
  r.end("still here");
  server.close();
});
server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  fs.writeFileSync(tmp, JSON.stringify({ port: addr.port, pid: process.pid, cwd: process.cwd() }));
  fs.renameSync(tmp, ${JSON.stringify(portFile)});
});
`);
  writeFileSync(join(cwd, "run"), `${reportJs("run")}
const fs = require("node:fs");
const os = require("node:os");
require("node:child_process").spawn(process.execPath, [${JSON.stringify(leftFile)}], { cwd: os.tmpdir(), detached: true, stdio: "ignore" }).unref();
(function poll() { if (!fs.existsSync(${JSON.stringify(portFile)})) setImmediate(poll); })();
`);
}

// Reads `left`'s HTTP reply and waits for the TCP socket close driven by `left`'s graceful shutdown.
function contactLeft(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    let ended = false;
    let closed = false;
    let settled = false;
    const finish = () => {
      if (!settled && ended && closed) {
        settled = true;
        resolve(body);
      }
    };
    const fail = (err: Error) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };
    const req = httpGet({ host: "127.0.0.1", port, path: "/", agent: false, headers: { connection: "close" } }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("end", () => { ended = true; finish(); });
      res.on("error", fail);
      if (res.socket.destroyed) {
        closed = true;
        finish();
      } else {
        res.socket.once("close", () => { closed = true; finish(); });
      }
    });
    req.on("error", fail);
  });
}

function stopDetachedLeft(portFile: string): void {
  let info: LeftInfo | null = null;
  try { info = readLeftInfo(portFile); } catch { return; }
  if (!info) return;
  try { process.kill(info.pid); } catch { /* Already exited. */ }
}

test("detached left fixture runs outside temp home, exits cleanly on HTTP close, and cleans up if uncontacted", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "sf-left-fixture-"));
  const port = join(home, "port");
  const cwd = join(home, "at");
  mkdirSync(cwd);
  let contacted = false;
  t.after(() => {
    if (!contacted) stopDetachedLeft(port);
    removeTempDir(home);
  });
  writeDetachedLeftFixture(cwd, port);

  const started = await run(process.execPath, [join(cwd, "run")], { PATH: process.env.PATH ?? "" }, cwd);
  assert.equal(started.code, 0, started.stderr);
  const info = readLeftInfo(port);
  assert.ok(info, "detached left process wrote port info");
  const realHome = realpathSync(home);
  const realLeftCwd = realpathSync(info.cwd);
  assert.notEqual(realLeftCwd, realHome, "detached child must not hold home as cwd");
  assert.equal(realLeftCwd.startsWith(realHome + sep), false, `detached child cwd ${realLeftCwd} must stay outside ${realHome}`);
  assert.equal(await contactLeft(info.port), "still here");
  contacted = true;

  // Failure path: if an assertion fails before HTTP contact, cleanup terminates the detached child before rmSync.
  const orphanHome = mkdtempSync(join(tmpdir(), "sf-left-orphan-"));
  const orphanPort = join(orphanHome, "port");
  const orphanCwd = join(orphanHome, "at");
  mkdirSync(orphanCwd);
  t.after(() => {
    stopDetachedLeft(orphanPort);
    removeTempDir(orphanHome);
  });
  writeDetachedLeftFixture(orphanCwd, orphanPort);
  const orphanRun = await run(process.execPath, [join(orphanCwd, "run")], { PATH: process.env.PATH ?? "" }, orphanCwd);
  assert.equal(orphanRun.code, 0, orphanRun.stderr);
  const orphanInfo = readLeftInfo(orphanPort);
  assert.ok(orphanInfo, "orphan left process wrote port info");
  stopDetachedLeft(orphanPort);
  removeTempDir(orphanHome);
  assert.equal(existsSync(orphanHome), false);
});

test("bin/stillfail.cmd runs stillfail-cli.exe itself, with no PowerShell", { skip: onWindows ? false : "bin/stillfail.cmd is Windows'" }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "sf-cmd-"));
  const port = join(home, "port");
  let leftContacted = false;
  t.after(() => {
    if (!leftContacted) stopDetachedLeft(port);
    removeTempDir(home);
  });
  const app = join(home, ".monoid", "app");
  for (const d of ["bin", "station", "node"]) mkdirSync(join(app, d), { recursive: true });
  const script = join(app, "bin", "stillfail.cmd");
  copyFileSync(join(root, "bin", "stillfail.cmd"), script);
  copyFileSync(stillfailCli, join(app, "station", "stillfail-cli.exe"));
  // (a clone's admin CLI: a script, which says what it was given)
  writeFileSync(join(app, "bin", "admin-cli.ts"), reportJs("admin-cli.ts"));
  // The launcher and the Pion station are Node, which takes its first argument (the command) for a script here to run.
  const cwd = join(home, "at");
  mkdirSync(cwd);
  for (const file of ["status", "id", "enroll", "lock", "heap", "worktree", "admin"]) writeFileSync(join(cwd, file), reportJs(file));
  // What a station leaves running as it ends: a process of its own, answering on a port it says.
  writeDetachedLeftFixture(cwd, port);
  // (no PowerShell on the PATH, nor anything else)
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && !/^STILLFAIL_|^FAKE_|^path$/i.test(e[0])));
  Object.assign(env, { PATH: "", USERPROFILE: home, STILLFAIL_STATION_BIN: process.execPath, STILLFAIL_NODE: process.execPath });
  const call = (argv: string[], more: Record<string, string> = {}): Promise<Run> => new Promise((resolve, reject) => {
    const child = spawn(env.ComSpec ?? env.COMSPEC ?? "C:\\Windows\\System32\\cmd.exe", [cmdLine(script, argv)], { env: { ...env, ...more }, cwd, windowsVerbatimArguments: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
  const own = join(home, ".monoid");
  const told = ["--data", own];
  const held = async (cases: { argv: string[]; who: string; args: string[]; cmd?: string; data?: string }[]): Promise<void> => {
    for (const c of cases) {
      const r = await call(c.argv, { FAKE_EXIT: "7" });
      assert.equal(r.code, 7, `${c.argv.join(" ")}: ${r.stderr}`);
      assert.deepEqual(parseReport(r.stdout), { who: c.who, args: c.args, cmd: c.cmd ?? null, data: c.data ?? null }, c.argv.join(" "));
      assert.equal(r.stderr, `to stderr from ${c.who}\n`, c.argv.join(" "));
    }
  };
  const words = ["pre", "", "post", 'say "hi there"', "C:\\dir with space\\", "中 文", "x & y", "(p)"];
  await held([
    { argv: ["status", "--json"], who: "status", args: ["--json", ...told] },
    { argv: ["STATION", "status"], who: "status", args: told },
    { argv: ["station", "id"], who: "id", args: told },
    { argv: ["station", "enroll", "https://cloud.example.test", "tok", "--rig", "a;b,c=d"], who: "enroll", args: ["https://cloud.example.test", "tok", "--rig", "a;b,c=d", ...told] },
    { argv: ["lock", "reset", "--workspace", "w 1"], who: "lock", args: ["reset", "--workspace", "w 1", ...told] },
    { argv: ["heap"], who: "heap", args: told },
    { argv: ["admin", ...words], who: "admin-cli.ts", args: words, cmd: "monoid", data: own },
  ]);
  // Only the Pion station has a `worktree`, and its own admin CLI comes before the clone's.
  const pion = join(app, "station", "stillfail-station-pion.exe");
  const without = await call(["worktree", "add"]);
  assert.equal(without.code === 1 ? without.stderr.trim() : "", `stillfail worktree: ${pion} cannot be run; reinstall still.fail`);
  copyFileSync(process.execPath, pion);
  await held([
    { argv: ["worktree", "add", "a path"], who: "worktree", args: ["add", "a path"] },
    { argv: ["-C", "r r", "worktree", "add"], who: "worktree", args: ["-C", "r r", "add"] },
    { argv: ["-Cr", "worktree", "add"], who: "worktree", args: ["-C", "r", "add"] },
    { argv: ["admin", ...words], who: "admin", args: words, cmd: "monoid", data: own },
  ]);
  const usage = await call([]);
  assert.equal(usage.code, 2);
  assert.match(usage.stderr, /^usage: stillfail start .* \| stillfail screen-service install\|uninstall\|status \| /);
  const version = await call(["--version"]);
  assert.deepEqual(version, usage, "stillfail-cli's own words are no command of stillfail's");
  const screen = await call(["screen-service", "status"]);
  assert.equal(screen.code === 1 ? screen.stderr.trim() : "", `stillfail screen-service: stillfail-screen-svc.exe not found in ${app}`);
  for (const sub of ["install", "uninstall"]) {
    const missing = await call(["screen-service", sub]);
    assert.equal(missing.code === 1 ? missing.stderr.trim() : "", `stillfail screen-service: stillfail-screen-svc.exe not found in ${app}`);
  }
  // update and replace: from copies of stillfail.cmd and of stillfail-cli.exe in the temporary folder (the program's
  // taken away after), the launcher's `update` (Node running the script `update` here) saying what to run: Windows PowerShell's installer, told the data and
  // what the launcher let through, its exit code the command's.
  const toldFile = join(home, "told");
  const asked = join(home, "asked");
  const installer = join(home, "installer.ps1");
  writeFileSync(installer, `[IO.File]::WriteAllLines(${psLiteral(toldFile)}, [string[]]@(Get-ChildItem env: | Where-Object { $_.Name -like 'STILLFAIL_*' } | Sort-Object Name | ForEach-Object { $_.Name + '=' + $_.Value }))\nexit 5\n`);
  const plan = [`script=${installer}`, "STILLFAIL_ORIGIN=https://cloud.example.test", "STILLFAIL_CHANNEL=beta", "STILLFAIL_RELEASE_SHA256=aa11", "STILLFAIL_NODE_SHA256=bb22", "STILLFAIL_INSTALL_LANG=zh", "STILLFAIL_ARCHIVE=C:\\a b\\made.tar", "STILLFAIL_OTHER=no"];
  writeFileSync(join(cwd, "update"), `require("node:fs").writeFileSync(${JSON.stringify(asked)}, JSON.stringify(process.argv.slice(2)));
if (process.argv.includes("--replace-status")) { console.log("replace status"); process.exitCode = 3; } else console.log(${JSON.stringify(plan.join("\n"))});`);
  const copies = () => readdirSync(tmpdir()).filter((n) => /^stillfail-\d+-cli\.exe$/i.test(n)).sort();
  const before = copies();
  const updated = await call(["update", "--beta"]);
  assert.equal(updated.code, 5, updated.stderr);
  assert.deepEqual(JSON.parse(readFileSync(asked, "utf8")), ["--beta", "--app", app, "--data", own]);
  const passed = readFileSync(toldFile, "utf8").trim().split(/\r?\n/).filter((l) => !/^STILLFAIL_(STATION_BIN|NODE|STATION_ENGINE)=/.test(l));
  assert.deepEqual(passed, ["STILLFAIL_ARCHIVE=C:\\a b\\made.tar", "STILLFAIL_CHANNEL=beta", `STILLFAIL_DATA=${own}`, "STILLFAIL_INSTALL_LANG=zh", "STILLFAIL_NODE_SHA256=bb22", "STILLFAIL_ORIGIN=https://cloud.example.test", "STILLFAIL_RELEASE_SHA256=aa11"]);
  const status = await call(["replace", "--status"]);
  assert.equal(status.code, 3, status.stderr);
  assert.equal(status.stdout.trim(), "replace status");
  assert.deepEqual(JSON.parse(readFileSync(asked, "utf8")), ["--replace-status", "--app", app, "--data", own]);
  assert.deepEqual(copies(), before, "the copies of stillfail-cli.exe are taken away");
  // Another stillfail-cli.exe than the release's, then none.
  rmSync(join(app, "station", "stillfail-cli.exe"));
  assert.equal(parseReport((await call(["status"], { STILLFAIL_CLI: stillfailCli })).stdout).who, "status");
  const none = await call(["status"]);
  assert.equal(none.code, 1);
  assert.match(none.stderr, /stillfail-cli\.exe"; reinstall still\.fail/);
  // The station `start` ran has ended, and stillfail-cli.exe with it: what it left runs on, the next station's to take up.
  const started = await call(["start", "--port", "1"], { STILLFAIL_CLI: stillfailCli, STILLFAIL_DATA: "D:\\mine" });
  assert.equal(started.code, 0, started.stderr);
  assert.deepEqual(parseReport(started.stdout).args, ["--app", app, "--data", "D:\\mine", "--port", "1"]);
  const info = readLeftInfo(port);
  assert.ok(info, "detached left process wrote port info");
  assert.equal(await contactLeft(info.port), "still here");
  leftContacted = true;
});
