import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, test, type TestContext } from "node:test";
import {
  defaults, filesOf, inputsByGit, inputsIn, inputsOf, key, missingWanted, pair, partNames, pathspec, PION_GIT_EXTRAHEADER_KEY,
  pionGitAuthEnv, rustEnv, targetsOf, tree, type Tree,
} from "../scripts/native.ts";
import { planMatrix } from "./plan-matrix.ts";

// What plan's natives step (pipeline.yml) leans on: native.ts reads the checkout's keys off one git listing as git
// would per part, and one `missing` answers every list plan splits.

const exec = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));

const shSq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

// Capture root's full git tree listing once for all read-only tests in this file (none mutate `root`).
// Tests still exercise real `git` end-to-end on their primary cases; secondary subprocesses reuse these exact bytes.
type RootSnapshot = { tree: Tree; bin: string | null };
let cachedRootSnapshot: RootSnapshot | null = null;
const rootSnapshot = (): RootSnapshot => {
  if (cachedRootSnapshot) return cachedRootSnapshot;
  const lsFilesRaw = execFileSync("git", ["ls-files", "-s", "-z"], { cwd: root, maxBuffer: 64 << 20 });
  const diffFilesRaw = execFileSync("git", ["diff-files", "--name-only", "-z"], { cwd: root, maxBuffer: 64 << 20 });
  const lsOthersRaw = execFileSync("git", ["ls-files", "-o", "--exclude-standard", "-z"], { cwd: root, maxBuffer: 64 << 20 });
  const staged: [string, string][] = [];
  for (const line of lsFilesRaw.toString("utf8").split("\0")) {
    if (!line) continue;
    const [meta, path] = line.split("\t");
    staged.push([path!, meta!.split(" ")[1]!]);
  }
  const tracked = diffFilesRaw.toString("utf8").split("\0").filter(Boolean);
  const untracked = lsOthersRaw.toString("utf8").split("\0").filter(Boolean);
  const dirty = [...new Set([...tracked, ...untracked])];
  let bin: string | null = null;
  if (process.platform !== "win32") {
    const dir = mkdtempSync(join(tmpdir(), "native-root-snap-"));
    process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
    const fLs = join(dir, "ls-files");
    const fDiff = join(dir, "diff-files");
    const fOthers = join(dir, "ls-others");
    writeFileSync(fLs, lsFilesRaw);
    writeFileSync(fDiff, diffFilesRaw);
    writeFileSync(fOthers, lsOthersRaw);
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), `#!/bin/sh
if [ "$PWD" = ${shSq(root)} ]; then
  if [ "$#" -eq 3 ] && [ "$1" = "ls-files" ] && [ "$2" = "-s" ] && [ "$3" = "-z" ]; then exec cat ${shSq(fLs)}; fi
  if [ "$#" -eq 3 ] && [ "$1" = "diff-files" ] && [ "$2" = "--name-only" ] && [ "$3" = "-z" ]; then exec cat ${shSq(fDiff)}; fi
  if [ "$#" -eq 4 ] && [ "$1" = "ls-files" ] && [ "$2" = "-o" ] && [ "$3" = "--exclude-standard" ] && [ "$4" = "-z" ]; then exec cat ${shSq(fOthers)}; fi
fi
exec ${shSq(realGit)} "$@"
`, { mode: 0o755 });
  }
  cachedRootSnapshot = { tree: { root, staged, dirty, hashes: new Map() }, bin };
  return cachedRootSnapshot;
};
const rootTree = (): Tree => rootSnapshot().tree;
const snapPath = (base = process.env.PATH ?? "") => {
  const b = rootSnapshot().bin;
  return b ? `${b}:${base}` : base;
};

const runCases = async (cases: (() => Promise<void>)[]) => {
  let next = 0;
  const workers = Array.from({ length: Math.min(4, cases.length) }, async () => {
    while (next < cases.length) {
      const fn = cases[next++];
      if (fn) await fn();
    }
  });
  const results = await Promise.allSettled(workers);
  for (const result of results) if (result.status === "rejected") throw result.reason;
};

// Async replacement for spawnSync/execFileSync so describe({ concurrency }) overlaps child processes on one event loop.
const spawnAsync = (
  file: string,
  args: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeout?: number; killGroup?: boolean } = {},
) =>
  new Promise<{ status: number | null; stdout: string; stderr: string; error?: Error }>((resolve) => {
    const child = spawn(file, [...args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: [opts.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      timeout: opts.timeout,
      killSignal: "SIGKILL",
      ...(opts.killGroup ? { detached: true } : {}),
    });
    const stopGroup = () => {
      if (opts.killGroup && child.pid && child.pid > 1) {
        try { process.kill(-child.pid, "SIGKILL"); } catch {}
      }
    };
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (res: { status: number | null; stdout: string; stderr: string; error?: Error }) => {
      if (done) return;
      done = true;
      resolve(res);
    };
    child.stdout?.setEncoding("utf8").on("data", (d) => { stdout += d; });
    child.stderr?.setEncoding("utf8").on("data", (d) => { stderr += d; });
    child.on("exit", stopGroup);
    child.on("error", (error) => finish({ status: null, stdout, stderr, error }));
    child.on("close", (status, signal) => finish({
      status,
      stdout,
      stderr,
      ...(signal && opts.timeout ? { error: new Error(`timeout or killed by ${signal}`) } : {}),
    }));
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });

const execChecked = async (
  file: string,
  args: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeout?: number } = {},
): Promise<string> => {
  const res = await spawnAsync(file, args, opts);
  assert.ifError(res.error);
  assert.equal(res.status, 0, `${file} ${args.join(" ")} exited ${res.status}: ${res.stderr}`);
  return res.stdout;
};

function virtualKey(part: string, target: string, file: string, lock?: string) {
  return key(part, pair([part, target])[1], (paths) => inputsIn({
    root, staged: [[file, "changed"]], dirty: [], hashes: new Map(),
  }, paths)!, lock);
}

describe("native-missing-plan", { concurrency: 3 }, () => {
test("only the Windows test archives depend on shell tests and no archive depends on documentation", () => {
  const production = ["shell", "shell-station", "shell-apple", "shell-apple-station"];
  const embedded = ["pion-reader", "station-pion"];
  const suite = "shell-tests-win";
  assert.equal(production.flatMap(targetsOf).length, 13);
  assert.equal(embedded.flatMap(targetsOf).length, 10);
  assert.deepEqual(targetsOf(suite), ["win32-x64", "win32-arm64"]);
  for (const target of targetsOf(suite)) {
    assert.deepEqual(filesOf(suite, target), ["tests"]);
    assert.deepEqual(filesOf("shell", target), ["stillfail_shell.dll", "stillfail_shell.dll.lib"]);
    assert.ok(!defaults(true, false, false).some(([p]) => p === suite), "prebuild.yml alone builds it");
  }
  for (const part of [...production, ...embedded, suite]) for (const target of targetsOf(part)) {
    const before = virtualKey(part, target, "unrelated");
    for (const path of ["src/tests.rs", "src/station_fs_tests.rs", "src/nested/more_tests.rs", "tests/transport_contract.rs", "tests/data/file"]) {
      assert.equal(virtualKey(part, target, "client/shell/" + path) !== before, part === suite, part + ":" + target + " " + path);
    }
    for (const file of ["client/shell/README.md", "client/shell/tests/guide.md"]) {
      assert.equal(virtualKey(part, target, file), before, part + ":" + target + " " + file);
    }
    for (const file of ["client/shell/src/lib.rs", "client/shell/src/iroh_ops.rs", "libs/mesh-transport/src/lib.rs"]) {
      assert.notEqual(virtualKey(part, target, file), before, part + ":" + target + " " + file);
    }
  }
});

test("the browser keys only the resolved lock graph and its sources", () => {
  const lock = readFileSync(join(root, "client/Cargo.lock"), "utf8");
  const wasm = (contents: string, file = "unrelated") => virtualKey("iroh-wasm", "wasm32", file, contents);
  const before = wasm(lock);
  assert.equal(wasm(lock, "client/Cargo.lock"), before);
  for (const file of ["client/iroh-wasm/src/lib.rs", "libs/mesh-transport/src/lib.rs"]) assert.notEqual(wasm(lock, file), before);
  for (const name of ["argon2", "image", "mesh-transport", "iroh"]) {
    const changed = lock.replace('name = "' + name + '"\nversion = "', '$&9.');
    assert.notEqual(changed, lock);
    assert.equal(wasm(changed) !== before, name === "iroh" || name === "mesh-transport", name);
  }

  const graph = `version = 4
[[package]]
name = "stillfail-iroh-wasm"
version = "1"
dependencies = ["mesh"]
[[package]]
name = "mesh"
version = "1"
dependencies = ["leaf 1 (registry+a)"]
[[package]]
name = "leaf"
version = "1"
source = "registry+a"
checksum = "abc"
[[package]]
name = "leaf"
version = "1"
source = "registry+b"
checksum = "xyz"
`;
  assert.equal(wasm(lock + '\n[patch.unused]\nname = "other"\nversion = "1"\n'), before);
  const last = graph.slice(0, graph.lastIndexOf("[[package]]"));
  assert.equal(wasm(last + '\n[patch.unused]\ndependencies = ["unused"]\n'), wasm(last));
  assert.equal(wasm(graph), wasm(graph.replace("xyz", "other")));
  assert.notEqual(wasm(graph), wasm(graph.replace("abc", "other")));
  assert.notEqual(wasm(graph), wasm(graph.replaceAll("registry+a", "registry+c")));
  assert.throws(() => wasm(graph.replace("leaf 1 (registry+a)", "leaf 1")), /ambiguous/);
  assert.throws(() => wasm(graph.replace("leaf 1 (registry+a)", "missing")), /missing/);
});

test("a sparse checkout keys browser iroh from the index but a deleted lockfile fails", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "native-sparse-lock-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  const git = (...args: string[]) => execChecked("git", args, { cwd, env });
  const script = "scripts/native.ts", lock = "client/Cargo.lock";
  const args = [script, "key", "iroh-wasm", "wasm32"];
  const read = async () => (await execChecked(process.execPath, args, { cwd, env })).trim();
  await git("init", "-q");
  for (const f of [script, lock, "client/Cargo.toml"]) {
    mkdirSync(dirname(join(cwd, f)), { recursive: true });
    writeFileSync(join(cwd, f), readFileSync(join(root, f)));
  }
  await git("add", ".");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--no-gpg-sign", "-qm", "fixture");
  const full = await read();
  await git("sparse-checkout", "set", "--cone", "scripts");
  assert.ok(!existsSync(join(cwd, lock)));
  assert.equal(await read(), full);
  await git("sparse-checkout", "disable");
  const file = join(cwd, lock);
  writeFileSync(file, readFileSync(file, "utf8").replace(/(name = "mesh-transport"\r?\nversion = ")/, "$&9."));
  assert.notEqual(await read(), full);
  rmSync(file);
  const deleted = await spawnAsync(process.execPath, args, { cwd, env });
  assert.notEqual(deleted.status, 0);
  assert.match(deleted.stderr, /ENOENT.*Cargo\.lock/);
});

test("shell test changes keep Rust checks and run Windows tests in the queue", async () => {
  const cases: [string, string][] = [];
  for (const file of ["tests.rs", "station_fs_tests.rs"]) for (const event of ["pull_request", "merge_group", "push"]) {
    cases.push([`client/shell/src/${file}`, event]);
  }
  const script = `PLAN_SOURCE=1; . scripts/plan.sh; range=
while IFS=$'\\t' read -r changed event; do
  GITHUB_EVENT_NAME="$event"
  if [ "$event" = push ]; then GITHUB_REF=refs/heads/main; else GITHUB_REF=refs/heads/topic; fi
  decide
  echo "$changed $event $check_rust $windows_natives"
done`;
  const lines = (await execChecked("bash", ["-c", script], {
    cwd: root,
    input: cases.map(([f, e]) => `${f}\t${e}`).join("\n") + "\n",
  })).trim().split("\n");
  assert.equal(lines.length, cases.length);
  for (const [i, [file, event]] of cases.entries()) {
    const wantWin = event === "pull_request" ? "false" : "true";
    assert.equal(lines[i], `${file} ${event} true ${wantWin}`, `${file} (${event})`);
  }
  const workflow = readFileSync(join(root, ".github/workflows/pipeline.yml"), "utf8");
  const job = workflow.split("\n  windows-natives:")[1]!.split(/\n  [\w-]+:/)[0]!;
  assert.match(job, /fetch shell-tests-win \$\{\{ matrix.target \}\}/);
  assert.match(job, /for t in "\$suite"\/tests\/\*\.exe;.*"\$t" --test-threads=2/);
});

test("every part's key off one listing of the checkout is git's own, file by file", () => {
  const listed = rootTree();
  // Collect the pathspecs of dependencies too, then compare every target against git directly in-process.
  const unique = new Map<string, string[]>();
  for (const part of partNames()) for (const target of targetsOf(part)) {
    key(part, target as never, (paths) => {
      unique.set(JSON.stringify(paths), paths);
      const files = inputsIn(listed, paths);
      assert.ok(files, `${part}:${target}: ${paths.join(" ")}`);
      return files;
    });
  }
  const byGit = new Map<string, [string, string][]>();
  for (const [k, paths] of unique) byGit.set(k, inputsByGit(paths));
  const git = (paths: string[]) => byGit.get(JSON.stringify(paths))!;
  let parts = 0;
  for (const part of partNames()) for (const target of targetsOf(part)) {
    const ours = key(part, target as never, (paths) => {
      const off = inputsIn(listed, paths);
      assert.ok(off, `${part}:${target}: a pathspec the listing does not answer (${paths.join(" ")})`);
      assert.deepEqual(off, git(paths), `${part}:${target}`);
      return off;
    });
    assert.equal(ours, key(part, target as never, git), `${part}:${target}`);
    parts++;
  }
  assert.ok(parts > 40, `${parts} parts and targets`);
});

test("one part's key asks git of its own paths alone, and is the one off a listing of the checkout", async (t) => {
  const listed = rootTree();
  const dir = mkdtempSync(join(tmpdir(), "native-one-key-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  writeFileSync(join(dir, "git"), `#!/bin/sh\nprintf '%s ' "$@" >> "$CALLS"; echo >> "$CALLS"\nexec "${git}" "$@"\n`);
  chmodSync(join(dir, "git"), 0o755);
  const targets = [["shell-apple", "ios-arm64"], ["pion-reader", "darwin-arm64"]] as const;
  await Promise.all(targets.map(async ([part, target]) => {
    const calls = join(dir, target);
    const ours = key(part, target);
    assert.equal(ours, key(part, target, (paths) => inputsIn(listed, paths)!), `${part}:${target}`);
    const run = await exec(process.execPath, [join(root, "scripts/native.ts"), "key", part, target],
      { cwd: root, encoding: "utf8", env: { ...process.env, CALLS: calls, PATH: `${dir}:${process.env.PATH}` } });
    assert.equal(run.stdout.trim(), ours, `${part}:${target}`);
    const lists = readFileSync(calls, "utf8").split("\n").filter((c) => c.startsWith("ls-files "));
    assert.ok(lists.length >= 2, lists.join("\n"));
    for (const c of lists) assert.match(c, / -- \S/, c);
  }));
});

test("a listing with changed, new, deleted, staged and ignored files is what git lists of each pathspec", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-inputs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // (a git hook running this, pre-push's check, hands it GIT_DIR and the like: kept, they took this repository's
  // commands, native.ts's listings too, to the checkout's own: a commit on its branch, the user in its shared config)
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  const g = (...args: string[]) => execChecked("git", args, { cwd: dir, env });
  const put = (path: string, text: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
  await g("init", "-q");
  await g("config", "user.email", "t@example.com"); await g("config", "user.name", "t"); await g("config", "commit.gpgsign", "false");
  for (const f of ["a.txt", "src/lib.mbt", "src/lib_test.mbt", "src/sub/x_wbtest.mbt", "src/sub/pkg.generated.mbti",
    "src/sub/keep.rs", "src/tests/t.rs", "src/examples/e.rs", "src2/other.txt", "tool/run.mjs", "tool/run.test.mjs",
    "tool/deep/run.test.mjs", "gone.txt", "src/gone.mbt", ".gitignore"]) put(f, f === ".gitignore" ? "*.log\nbuild/\n" : `${f}\n`);
  await g("add", "-A"); await g("commit", "-qm", "one");
  put("src/lib.mbt", "changed\n");
  put("src/new.mbt", "new\n");
  put("src/new_test.mbt", "new test\n");
  put("src/sub/deeper/fresh.rs", "fresh\n");
  put("src/debug.log", "ignored\n");
  put("src/build/out.o", "ignored\n");
  put("src2/staged.txt", "staged\n"); await g("add", "src2/staged.txt");
  put("src2/staged.txt", "staged, then changed\n");
  rmSync(join(dir, "gone.txt")); rmSync(join(dir, "src/gone.mbt"));
  const specs = [
    ["src"], ["src2"], ["a.txt", "gone.txt"], ["src", "src2", "tool", "a.txt"], ["nothing/here"], ["src/sub"],
    ["src", ":(exclude,glob)**/*_test.mbt", ":(exclude,glob)**/*_wbtest.mbt", ":(exclude,glob)**/pkg.generated.mbti"],
    ["src", ":(exclude,glob)src/**/*.rs"], ["tool", ":(exclude,glob)tool/*test.mjs"], ["src/lib.mbt"], ["sr"],
  ];
  // tree and inputsByGit also spawn git. Give them the same hook-free environment.
  await execChecked(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { tree, inputsIn, inputsByGit } from "./scripts/native.ts";
    const dir = process.argv[1], listed = tree(dir);
    for (const paths of JSON.parse(process.argv[2])) {
      assert.deepEqual(inputsIn(listed, paths), inputsByGit(paths, dir), paths.join(" "));
    }
  `, dir, JSON.stringify(specs)], { cwd: root, env });
  // (what it does not answer as git does goes to git)
  for (const paths of [["."], ["src/"], ["src/*.mbt"], [":(glob)src"], [":!src"], ["./src"], [""], [":(exclude,glob)src/[ab].mbt", "src"],
    [":(exclude,glob)**/*_test.mbt"]]) assert.equal(pathspec(paths), null, paths.join(" "));
});

const BRANCH = Object.fromEntries([...readFileSync(join(root, ".github/workflows/pipeline.yml"), "utf8")
  .matchAll(/^ {2}(BRANCH_[A-Z_]+): (.+)$/gm)].map((m) => [m[1]!, m[2]!.trim().split(/\s+/)]));

test("plan splits one missing by what its lists name, as each list asked alone did", () => {
  // Apple's are the darwin-* and ios-* targets, which plan's step tells apart by name. Every part made of
  // Rust is the prebuild workflow's alone: no list names one.
  const mac = defaults(false, true, false), linux = defaults(false, false, true);
  assert.ok(mac.length > 0 && mac.every(([, t]) => /^(darwin|ios)-/.test(t)), JSON.stringify(mac));
  assert.ok(linux.length > 0 && linux.every(([, t]) => !/^(darwin|ios)-/.test(t)), JSON.stringify(linux));
  assert.ok(![...mac, ...linux].some(([p]) => /^(shell|mesh|rescue|screen|archive-rs|station-load|iroh-wasm)/.test(p)), JSON.stringify([...mac, ...linux]));
  assert.ok(mac.some(([p, t]) => p === "station-pion" && t === "darwin-arm64"));
  for (const t of ["linux-x64", "linux-arm64", "win32-x64"]) {
    assert.ok(linux.some(([p, target]) => p === "station-pion" && target === t), `missing station-pion:${t} in --linux defaults`);
  }
  assert.deepEqual(missingWanted(["--linux", "--mac"]).map(String).sort(), [...mac, ...linux].map(String).sort());
  // The BRANCH_ lists say each part:target as missing answers it.
  assert.deepEqual(Object.keys(BRANCH).sort(), [
    "BRANCH_MAC_NATIVES",
    "BRANCH_MAC_READER",
    "BRANCH_MAC_STATION_PION",
    "BRANCH_NATIVES",
    "BRANCH_WIN_NATIVES",
    "BRANCH_WIN_READER",
  ]);
  assert.ok(!BRANCH.BRANCH_NATIVES!.some((a) => /:(android-arm64|win32-x64)$/.test(a)), "BRANCH_NATIVES excludes android-arm64 and win32-x64");
  assert.deepEqual(BRANCH.BRANCH_MAC_READER, ["cli:darwin-arm64", "updater:darwin-arm64"]);
  assert.deepEqual(BRANCH.BRANCH_MAC_STATION_PION, ["station-pion:darwin-arm64"]);
  for (const list of Object.values(BRANCH)) for (const a of list) assert.equal(pair(a.split(":")).join(":"), a);
  // One flag alone, parts alone, or neither: what missing took before.
  for (const [w, m, l] of [[true, false, false], [false, true, false], [false, false, true]] as const) {
    assert.deepEqual(missingWanted([w ? "--windows" : m ? "--mac" : "--linux"]), defaults(w, m, l));
  }
  assert.deepEqual(missingWanted([]), defaults(false, false, false));
  assert.deepEqual(missingWanted(BRANCH.BRANCH_NATIVES!), BRANCH.BRANCH_NATIVES!.map((a) => pair(a.split(":"))));
  assert.deepEqual(missingWanted(["pion-reader:linux-x64", "--linux", "pion-reader:linux-x64"]).filter(([p, t]) => p === "pion-reader" && t === "linux-x64").length, 1);
});

test("one missing for every list plan asks checks R2 first, uses GraphQL for misses, and falls back to REST", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-missing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const preload = join(dir, "preload.mjs");
  // Parts absent from R2; `runner-darwin-arm64-` is also present only in the release when NATIVE_TEST_IN_RELEASE=1.
  const lacking = [
    "mesh-darwin-arm64-",
    "runner-darwin-arm64-",
    "pion-reader-linux-x64-",
    "shell-station-linux-x64-",
    "shell-apple-station-darwin-arm64-",
    "station-pion-darwin-arm64-",
    "station-pion-linux-x64-",
    "station-pion-win32-x64-",
  ];
  writeFileSync(preload, `
    import { appendFileSync } from 'node:fs';
    const lacking = ${JSON.stringify(lacking)};
    globalThis.fetch = async (at, init = {}) => {
      const url = new URL(at);
      const name = url.pathname.split('/').at(-1);
      appendFileSync(process.env.REQUESTS, url.hostname + ' ' + url.pathname + '\\n');
      if (url.hostname === 'app.still.fail') return new Response(lacking.some((l) => name.startsWith(l)) ? '' : 'a', { status: lacking.some((l) => name.startsWith(l)) ? 404 : 206 });
      if (url.hostname === 'api.github.com' && url.pathname === '/graphql') {
        if (process.env.NATIVE_TEST_GQL_FAIL === '1') return new Response('', { status: 502 });
        const { variables } = JSON.parse(String(init.body || '{}'));
        const release = {};
        for (const [k, v] of Object.entries(variables || {})) {
          if (!/^n\\d+$/.test(k)) continue;
          const idx = k.slice(1);
          const inRel = process.env.NATIVE_TEST_IN_RELEASE === '1' && String(v).startsWith('runner-darwin-arm64-');
          release['a' + idx] = { nodes: inRel ? [{ name: v }] : [] };
        }
        return Response.json({ data: { repository: { release } } });
      }
      if (url.hostname === 'api.github.com' && url.pathname.endsWith('/releases/tags/native-artifacts')) return Response.json({ assets: [] });
      throw new Error('unexpected request ' + at);
    };
  `);
  let seq = 0;
  const runMissing = async (extraEnv: Record<string, string>, ...args: string[]) => {
    const requests = join(dir, `requests-${seq++}.log`);
    const run = await exec(process.execPath, ["--import", preload, join(root, "scripts/native.ts"), "missing", ...args], {
      cwd: root, encoding: "utf8", env: { ...process.env, REQUESTS: requests, STILLFAIL_NATIVE_RETRY_MS: "0", STILLFAIL_DIRECT_DNS: "",
        STILLFAIL_NATIVE_STORE: "https://app.still.fail/releases/natives", STILLFAIL_NATIVE_REPO: "AFK-surf/monoid",
        STILLFAIL_NATIVE_RELEASE: "native-artifacts", STILLFAIL_NATIVE_GITHUB: "https://github.com",
        STILLFAIL_NATIVE_GITHUB_API: "https://api.github.com", GH_TOKEN: "native-test-token", GITHUB_TOKEN: "", ...extraEnv },
    });
    const asked = readFileSync(requests, "utf8").split("\n").filter(Boolean);
    return { out: run.stdout.split("\n").filter(Boolean), asked };
  };
  const useSnap = { PATH: snapPath() };
  const missing = async (extraEnv: Record<string, string>, ...args: string[]) => {
    const { out, asked } = await runMissing(extraEnv, ...args);
    assert.deepEqual(asked.filter((r) => r.startsWith("api.github.com ")), ["api.github.com /graphql"]);
    return out;
  };
  const want = [
    ...BRANCH.BRANCH_NATIVES!,
    ...BRANCH.BRANCH_WIN_READER!,
    ...BRANCH.BRANCH_MAC_NATIVES!,
    ...BRANCH.BRANCH_MAC_READER!,
    ...BRANCH.BRANCH_MAC_STATION_PION!,
    "station-pion:linux-x64",
    "station-pion:linux-arm64",
    "shell-station:linux-x64",
    "shell-station:win32-x64",
    "pion-reader:linux-x64",
  ];
  // Run `branch` against real git; the remaining cases reuse the exact snapshot bytes of `root`.
  const [allHit, gqlHit, both, mac, linux, restFallback, branch] = await Promise.all([
    runMissing(useSnap, "runner:linux-x64", "pion-reader:darwin-arm64"),
    runMissing({ ...useSnap, NATIVE_TEST_IN_RELEASE: "1" }, "--mac"),
    missing(useSnap, "--linux", "--mac"), missing(useSnap, "--mac"), missing(useSnap, "--linux"),
    runMissing({ ...useSnap, NATIVE_TEST_GQL_FAIL: "1" }, "--mac"),
    missing({}, ...want),
  ]);
  // When every wanted part is already in R2, zero GitHub API calls are made.
  assert.deepEqual(allHit.out, []);
  assert.equal(allHit.asked.filter((r) => r.startsWith("api.github.com ")).length, 0, allHit.asked.join("\n"));

  // When parts are absent from R2, one GraphQL query checks only the lacking names (0 REST calls).
  assert.deepEqual(gqlHit.out, ["station-pion:darwin-arm64"]);
  assert.deepEqual(gqlHit.asked.filter((r) => r.startsWith("api.github.com ")), ["api.github.com /graphql"]);

  // main's: --linux and --mac at once, Apple's first
  assert.deepEqual(both, [
    "runner:darwin-arm64",
    "station-pion:darwin-arm64",
    "pion-reader:linux-x64",
    "station-pion:linux-x64",
    "station-pion:win32-x64",
  ]);
  assert.deepEqual(mac, ["runner:darwin-arm64", "station-pion:darwin-arm64"]);
  assert.deepEqual(linux, ["pion-reader:linux-x64", "station-pion:linux-x64", "station-pion:win32-x64"]);
  // GraphQL failure cleanly falls back to REST release listing once.
  assert.deepEqual(restFallback.out, ["runner:darwin-arm64", "station-pion:darwin-arm64"]);
  assert.deepEqual(restFallback.asked.filter((r) => r.startsWith("api.github.com ")), [
    "api.github.com /graphql",
    "api.github.com /repos/AFK-surf/monoid/releases/tags/native-artifacts",
  ]);
  // a branch's: every list and the runners' station-pion, each once; the parts made of Rust it names too (mesh, the static shells) are never planned
  assert.deepEqual(branch, [
    "pion-reader:linux-x64",
    "station-pion:win32-x64",
    "runner:darwin-arm64",
    "station-pion:darwin-arm64",
    "station-pion:linux-x64",
  ]);
});

test("plan.sh triggers station on pion-reader and station-pion production inputs and ignores tests and docs", { skip: process.platform === "win32" }, async () => {
  const cases: [string, boolean][] = [
    ["pion/station/TOOLCHAIN", true],
    ["pion/station/pion.toml", true],
    ["pion/station/pion.lock", true],
    ["pion/station/scripts/build.sh", true],
    ["pion/station/scripts/ensure-pionc.sh", true],
    ["pion/station/packages/smoke/src/main.pion", true],
    ["pion/station/packages/readops_core/src/selftest.pion", true],
    ["pion/base/packages/base_codec/src/lib.pion", true],
    ["pion/station-main/pion.toml", true],
    ["pion/station-main/packages/station_cli/src/cli.pion", true],
    ["pion/station-host/pion.lock", true],
    ["pion/station-host/scripts/build.sh", true],
    ["pion/station-host/host_main/src/main.pion", true],
    ["pion/station-host/host_native/native/net.h", true],
    ["pion/rules/packages/lock/src/lock.pion", true],
    ["pion/sched/packages/sched_core/src/decide.pion", true],
    ["client/i18n/catalog/zh/station.json", true],
    ["client/i18n/brand.ts", true],
    ["pion/station/packages/readops_chats/src/readops_chats_test.pion", false],
    ["pion/station/packages/host_shim/native/host_shim_test.c", false],
    ["pion/base/packages/base_codec/src/lib_test.pion", false],
    ["pion/station/AGENTS.md", false],
    ["pion/station/README.md", false],
    ["pion/station-main/packages/station_cli/src/station_cli_test.pion", false],
    ["pion/station-main/packages/station_sys/native/station_sys_test.c", false],
    ["pion/station-main/packages/station_replica/scripts/sfb1-interop.mjs", false],
    ["pion/station-main/AGENTS.md", false],
    ["pion/station-main/CLAUDE.md", false],
    ["pion/station-main/README.md", false],
    ["pion/station-host/AGENTS.md", false],
    ["pion/station-host/tests/e2e/comma-worker.test.ts", false],
    ["pion/station-host/host_upkeep/tests/integration.mjs", false],
    ["pion/station-host/host_mesh/integration/src/main.pion", false],
    ["pion/rules/packages/lock/src/lock_test.pion", false],
    ["pion/rules/packages/AGENTS.md", false],
    ["pion/rules/packages/README.md", false],
    ["pion/sched/packages/sched_core/sched_test.pion", false],
    ["pion/sched/packages/sched_cli/src/main.pion", false],
  ];
  const script = `PLAN_SOURCE=1; . scripts/plan.sh; range=
while IFS= read -r changed; do decide; echo "$changed $station"; done`;
  const out = (await execChecked("bash", ["-c", script], {
    cwd: root,
    input: cases.map(([p]) => p).join("\n") + "\n",
  })).trim().split("\n");
  for (const [i, [path, expected]] of cases.entries()) {
    assert.equal(out[i], `${path} ${expected}`, path);
  }
  const stationPionFiles = inputsIn(rootTree(), inputsOf("station-pion"));
  assert.ok(stationPionFiles, "expected station-pion inputs from git tree");
  assert.equal(
    stationPionFiles.some(([f]) => f === "pion/station-main/packages/station_replica/scripts/sfb1-interop.mjs"),
    false,
    "sfb1-interop.mjs test script must be excluded from station-pion inputs",
  );
});

test("native.ts status uses GraphQL publishedNames with zero REST calls when GH_TOKEN is set", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-status-gql-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const requests = join(dir, "requests"), preload = join(dir, "preload.mjs");
  writeFileSync(preload, `
    import { appendFileSync } from 'node:fs';
    globalThis.fetch = async (at, init = {}) => {
      const url = new URL(at);
      appendFileSync(${JSON.stringify(requests)}, url.hostname + ' ' + url.pathname + '\\n');
      if (url.hostname === 'api.github.com' && url.pathname === '/graphql') {
        const { variables } = JSON.parse(String(init.body || '{}'));
        const release = {};
        for (const [k, v] of Object.entries(variables || {})) {
          if (!/^n\\d+$/.test(k)) continue;
          const idx = k.slice(1);
          release['a' + idx] = { nodes: String(v).startsWith('mesh-linux-x64-') ? [{ name: v }] : [] };
        }
        return Response.json({ data: { repository: { release } } });
      }
      throw new Error('unexpected REST request ' + at);
    };
  `);
  const run = await spawnAsync(process.execPath, ["--import", preload, join(root, "scripts/native.ts"), "status"], {
    cwd: root,
    env: {
      ...process.env,
      PATH: snapPath(),
      STILLFAIL_NATIVE_RETRY_MS: "0",
      STILLFAIL_DIRECT_DNS: "",
      STILLFAIL_NATIVE_REPO: "AFK-surf/monoid",
      STILLFAIL_NATIVE_RELEASE: "native-artifacts",
      STILLFAIL_NATIVE_GITHUB_API: "https://api.github.com",
      GH_TOKEN: "native-test-token",
      GITHUB_TOKEN: "",
    },
  });
  assert.equal(run.status, 0, run.stderr);
  const asked = readFileSync(requests, "utf8").split("\n").filter(Boolean);
  assert.ok(asked.length >= 1, "expected at least one GraphQL batch");
  assert.ok(asked.every((r) => r === "api.github.com /graphql"), asked.join("\n"));
  assert.match(run.stdout, /^mesh\s+linux-x64\s+\S+\s+\S+\s+published$/m);
});

const mergeSha = "1234567890abcdef1234567890abcdef12345678";

const ignoredRuns = [
  { id: 551, event: "pull_request", status: "completed", conclusion: "skipped" },
  { id: 552, event: "merge_group", status: "completed", conclusion: "success" },
  { id: 553, event: "pull_request", status: "completed", conclusion: "cancelled" },
  { id: 554, event: "workflow_dispatch", status: "in_progress", conclusion: null },
];
const prRuns = (id: number) => JSON.stringify({
  workflow_runs: [...ignoredRuns, { id, event: "pull_request", status: "in_progress", conclusion: null }],
});

test("a skipped draft, cancelled PR or queue run cannot stand in for a ready PR", { skip: process.platform === "win32" }, () => {
  const result = execFileSync("bash", ["-ec", `
    source scripts/wait-shell.sh
    api() { jq -r "$2"; }
    pipeline_run '.id // empty'
  `], { cwd: root, env: { ...process.env, GITHUB_REF: "refs/pull/42/merge" }, input: JSON.stringify({ workflow_runs: ignoredRuns }), encoding: "utf8" });
  assert.equal(result, "");
});

test("pipeline_run filters by event=merge_group under GITHUB_EVENT_NAME=merge_group and ignores cancelled/skipped runs", { skip: process.platform === "win32" }, () => {
  const mgRuns = JSON.stringify({
    workflow_runs: [
      { id: 601, event: "merge_group", status: "completed", conclusion: "cancelled" },
      { id: 602, event: "merge_group", status: "completed", conclusion: "skipped" },
      { id: 603, event: "merge_group", status: "in_progress", conclusion: null },
    ],
  });
  const got = execFileSync("bash", ["-ec", `
    source scripts/wait-shell.sh
    api() { echo "$1" >&2; jq -r "$2"; }
    pipeline_run '.id // empty'
  `], {
    cwd: root,
    env: { ...process.env, GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-42-abc", GITHUB_EVENT_NAME: "merge_group", GITHUB_SHA: "a".repeat(40) },
    input: mgRuns,
    encoding: "utf8",
  });
  assert.equal(got.trim(), "603");

  // Negative: when all merge_group runs are cancelled or skipped, returns empty and queries event=merge_group.
  const onlyIgnored = JSON.stringify({
    workflow_runs: [
      { id: 604, event: "merge_group", status: "completed", conclusion: "cancelled" },
      { id: 605, event: "merge_group", status: "completed", conclusion: "skipped" },
    ],
  });
  const neg = spawnSync("bash", ["-ec", `
    source scripts/wait-shell.sh
    api() { echo "$1" >&2; jq -r "$2"; }
    pipeline_run '.id // empty'
  `], {
    cwd: root,
    env: { ...process.env, GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-42-abc", GITHUB_EVENT_NAME: "merge_group", GITHUB_SHA: "a".repeat(40) },
    input: onlyIgnored,
    encoding: "utf8",
  });
  assert.equal(neg.status, 0, neg.stderr);
  assert.equal(neg.stdout.trim(), "");
  assert.match(neg.stderr, /event=merge_group/);

  // Regression: when GITHUB_EVENT_NAME=merge_group leaks from a merge-queue runner alongside a PR ref,
  // pipeline_run must take the PR branch (no event=merge_group query, and merge_group runs ignored).
  const prUnderMgEnv = spawnSync("bash", ["-ec", `
    source scripts/wait-shell.sh
    api() { echo "$1" >&2; jq -r "$2"; }
    pipeline_run '.id // empty'
  `], {
    cwd: root,
    env: { ...process.env, GITHUB_REF: "refs/pull/42/merge", GITHUB_EVENT_NAME: "merge_group", GITHUB_SHA: "a".repeat(40) },
    input: JSON.stringify({ workflow_runs: ignoredRuns }),
    encoding: "utf8",
  });
  assert.equal(prUnderMgEnv.status, 0, prUnderMgEnv.stderr);
  assert.equal(prUnderMgEnv.stdout.trim(), "");
  assert.doesNotMatch(prUnderMgEnv.stderr, /event=merge_group/);
});

test("only a successful shell job retries an empty artifact index, twice at most and within the deadline", { skip: process.platform === "win32" }, () => {
  for (const [state, budget, tries] of [
    ["completed success", 60, 3], ["completed success", 2, 1], ["completed success", 0, 0],
    ["completed failure", 60, 1], ["completed skipped", 60, 1], ["completed cancelled", 60, 1],
  ] as const) {
    const res = spawnSync("bash", ["-ec", `
      source scripts/wait-shell.sh
      date() { echo 1000; }
      sleep() { :; }
      api() { echo probe >&2; if [ "$attempt" -eq 3 ]; then echo "natives-linux-x64-shell-${mergeSha}"; fi; }
      shell_artifact 555 linux-x64 "${state}" ${1000 + budget}
    `], { cwd: root, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, "probe\n".repeat(tries), state);
    assert.equal(res.stdout.trim(), tries === 3 ? `natives-linux-x64-shell-${mergeSha}` : "", state);
  }
});

test("acquire-shell-station.sh skips /artifacts while queued and restores once in_progress", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acquire-shell-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), inbox = join(dir, "runner-temp"), calls = join(dir, "calls.log"), tickFile = join(dir, "tick"), githubEnv = join(dir, "github-env");
  mkdirSync(bin, { recursive: true });
  mkdirSync(inbox, { recursive: true });
  writeFileSync(tickFile, "0");
  writeFileSync(githubEnv, "");
  const realNode = process.execPath;
  const assetName = `shell-station-linux-x64-${key("shell-station", "linux-x64")}.tar.gz`;
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "key" ]; then
  echo "${key("shell-station", "linux-x64")}"
  exit 0
fi
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "missing" ]; then
  echo "shell-station:linux-x64"
  exit 0
fi
if [ "$1" = "scripts/native-handoff.mjs" ] && [ "$2" = "get" ]; then
  echo "handoff:$*" >> "${calls}"
  touch "$3/${assetName}"
  exit 0
fi
exec "${realNode}" "$@"
`);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${calls}"
if [ "$1" = "api" ]; then
  case "$2" in
    *pipeline.yml/runs*) jq -r "$4" <<< '${prRuns(999999)}' ;;
    *actions/runs/999999/jobs*)
      n=$(cat "${tickFile}")
      n=$((n + 1))
      echo "$n" > "${tickFile}"
      if [ "$n" -eq 1 ]; then echo "queued "; else echo "in_progress "; fi
      ;;
    *actions/runs/999999/artifacts*)
      echo "natives-linux-x64-shell-deadbeef"
      echo "natives-linux-x64-${mergeSha}"
      echo "natives-linux-x64-shell-${mergeSha}"
      ;;
  esac
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "download" ]; then
  exit 0
fi
exit 1
`);
  chmodSync(join(bin, "node"), 0o755);
  chmodSync(join(bin, "gh"), 0o755);
  const run = await spawnAsync("bash", [join(root, "scripts/acquire-shell-station.sh"), "linux-x64", "10"], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      JOB_END: String(Math.floor(Date.now() / 1000) + 120),
      RUNNER_TEMP: inbox,
      GITHUB_ENV: githubEnv,
      GITHUB_REPOSITORY: "AFK-surf/monoid",
      GITHUB_REF: "refs/pull/42/merge",
      GITHUB_SHA: "deadbeef",
      PIPELINE_HEAD_SHA: "prhead111",
      GH_TOKEN: "test-token",
      ACQUIRE_POLL_SLEEP: "0",
    },
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.equal(readFileSync(githubEnv, "utf8").trim(), `STILLFAIL_NATIVE_INBOX=${inbox}/natives`);
  const log = readFileSync(calls, "utf8").split("\n").filter(Boolean);
  assert.ok(log.some((line) => line.includes("head_sha=prhead111&per_page=10")));
  assert.ok(log.some((line) => line.includes(`-n natives-linux-x64-shell-${mergeSha} `)));
  assert.ok(log.includes(`handoff:scripts/native-handoff.mjs get ${inbox}/natives ${mergeSha} --targets linux-x64`));
  // First tick was queued -> /artifacts must NOT be polled until tick 2 (in_progress).
  assert.equal(log.filter((l) => l.includes("/jobs")).length, 2, log.join("\n"));
  assert.equal(log.filter((l) => l.includes("/artifacts")).length, 1, log.join("\n"));
});

test("wait-shell.sh fails fast on main/PR when pipeline is queued or any watched target failed, and hands off cleanly when all remaining builders are in_progress", { skip: process.platform === "win32" }, async (t) => {
  const realNode = process.execPath;
  const realDate = execFileSync("which", ["date"], { encoding: "utf8" }).trim();
  const realSleep = execFileSync("which", ["sleep"], { encoding: "utf8" }).trim();
  const bashSq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  const runWait = (opts: {
    ref: string;
    specs: string[];
    missingTicks: string[][];
    pipeRun: string;
    pipeJobs: string;
    mnRun?: string;
    mnJobs?: string;
    branchPipeRun?: string;
    branchPipeJobs?: string;
    branchMnRun?: string;
    branchMnJobs?: string;
    pipeArts?: string;
    /** Epoch returned before each sleep tick (advances only when wait-shell calls sleep). */
    sleepEpochs?: number[];
    jobEnd?: number;
  }) => {
    const dir = mkdtempSync(join(tmpdir(), "wait-shell-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const bin = join(dir, "bin"), calls = join(dir, "calls.log"), tickFile = join(dir, "missing-tick"), stepFile = join(dir, "clock-step");
    mkdirSync(bin, { recursive: true });
    writeFileSync(calls, "");
    writeFileSync(tickFile, "0");
    writeFileSync(stepFile, "0");
    const epochs = opts.sleepEpochs ?? [1000, 1015];
    const lastEpoch = epochs[epochs.length - 1]!;
    const epochCases = epochs.slice(0, -1).map((e, i) => `  ${i}) printf '%s\\n' ${e} ;;`).join("\n");
    const lastTick = opts.missingTicks[opts.missingTicks.length - 1] ?? [];
    const tickCases = opts.missingTicks.slice(0, -1).map((arr, i) =>
      `  ${i}) ${arr.length ? `printf '%s\\n' ${bashSq(arr.join("\n"))}` : ":"} ;;`,
    ).join("\n");
    writeFileSync(join(bin, "date"), `#!/bin/sh
if [ "\${1:-}" = "+%s" ]; then
  n=""; IFS= read -r n < ${bashSq(stepFile)} 2>/dev/null || [ -n "$n" ] || n=0
  case "$n" in
${epochCases}
  *) printf '%s\\n' ${lastEpoch} ;;
  esac
  exit 0
fi
exec ${bashSq(realDate)} "$@"
`);
    writeFileSync(join(bin, "sleep"), `#!/bin/sh
if [ "\${1:-}" = "3" ]; then
  n=""; IFS= read -r n < ${bashSq(stepFile)} 2>/dev/null || [ -n "$n" ] || n=0
  printf '%s\\n' "$((n + 1))" > ${bashSq(stepFile)}
  exit 0
fi
exec ${bashSq(realSleep)} "$@"
`);
    writeFileSync(join(bin, "node"), `#!/bin/sh
if [ "\${1:-}" = "scripts/native.ts" ] && [ "\${2:-}" = "missing" ]; then
  n=""; IFS= read -r n < ${bashSq(tickFile)} 2>/dev/null || [ -n "$n" ] || n=0
  printf '%s\\n' "$((n + 1))" > ${bashSq(tickFile)}
  case "$n" in
${tickCases}
  *) ${lastTick.length ? `printf '%s\\n' ${bashSq(lastTick.join("\n"))}` : ":"} ;;
  esac
  exit 0
fi
exec ${bashSq(realNode)} "$@"
`);
    writeFileSync(join(bin, "gh"), `#!/bin/sh
printf '%s\\n' "$*" >> ${bashSq(calls)}
if [ "\${1:-}" = "api" ]; then
  case "\${2:-}" in
    *pipeline.yml/runs*branch=main*) printf '%s\\n' ${bashSq(opts.branchPipeRun ?? opts.pipeRun)} ;;
    *pipeline.yml/runs*) printf '%s\\n' ${bashSq(opts.pipeRun)} ;;
    *main-natives-linux.yml/runs*branch=main*) printf '%s\\n' ${bashSq(opts.branchMnRun ?? opts.mnRun ?? "")} ;;
    *main-natives-linux.yml/runs*) printf '%s\\n' ${bashSq(opts.mnRun ?? "")} ;;
    *actions/runs/100/jobs*) printf '%s\\n' ${bashSq(opts.pipeJobs)} ;;
    *actions/runs/200/jobs*) printf '%s\\n' ${bashSq(opts.mnJobs ?? "{}")} ;;
    *actions/runs/300/jobs*) printf '%s\\n' ${bashSq(opts.branchMnJobs ?? "{}")} ;;
    *actions/runs/301/jobs*) printf '%s\\n' ${bashSq(opts.branchPipeJobs ?? "{}")} ;;
    *actions/runs/100/artifacts*) printf '%s\\n' ${bashSq(opts.pipeArts ?? '{"artifacts":[]}')} ;;
  esac
  exit 0
fi
exit 1
`);
    chmodSync(join(bin, "date"), 0o755);
    chmodSync(join(bin, "sleep"), 0o755);
    chmodSync(join(bin, "node"), 0o755);
    chmodSync(join(bin, "gh"), 0o755);
    return new Promise<{ res: { status: number | null; stdout: string; stderr: string }; log: string[] }>((resolve) => {
      execFile("bash", [join(root, "scripts/wait-shell.sh"), ...opts.specs], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          JOB_END: String(opts.jobEnd ?? 1025),
          GITHUB_REPOSITORY: "AFK-surf/monoid",
          GITHUB_REF: opts.ref,
          GITHUB_SHA: "deadbeef",
          PIPELINE_HEAD_SHA: "deadbeef",
          GH_TOKEN: "test-token",
          WAIT_SHELL_POLL_SLEEP: "3",
          WAIT_SHELL_NO_RUN_GRACE: "0",
          WAIT_SHELL_RESERVE: "16",
        },
      }, (err, stdout, stderr) => {
        const status = err ? (typeof err.code === "number" ? err.code : null) : 0;
        const log = readFileSync(calls, "utf8").split("\n").filter(Boolean);
        resolve({ res: { status, stdout, stderr }, log });
      });
    });
  };
  await runCases([
    // 1. Main with pipeline queued (no jobs started) and no main-natives-linux active -> fail fast (exit 1).
    async () => {
      const queuedMain = await runWait({
        ref: "refs/heads/main",
        specs: ["shell-station:linux-x64", "shell-station:linux-arm64"],
        missingTicks: [["shell-station:linux-x64", "shell-station:linux-arm64"]],
        pipeRun: "100 queued ",
        pipeJobs: '{"jobs":[]}',
        mnRun: "",
        sleepEpochs: [1000, 1015],
      });
      assert.equal(queuedMain.res.status, 1, queuedMain.res.stdout + queuedMain.res.stderr);
      assert.match(queuedMain.res.stdout, /failing fast instead of fanning out doomed downstream jobs/);
      assert.ok(queuedMain.log.some((l) => l.includes("pipeline.yml/runs?head_sha=deadbeef&event=schedule&per_page=10")), queuedMain.log.join("\n"));
    },
    // 2. Main with pipeline queued, but main-natives-linux publish job in_progress -> clean handoff (exit 0).
    async () => {
      const activeMn = await runWait({
        ref: "refs/heads/main",
        specs: ["shell-station:linux-x64"],
        missingTicks: [["shell-station:linux-x64"]],
        pipeRun: "100 queued ",
        pipeJobs: '{"jobs":[]}',
        mnRun: "200 in_progress ",
        mnJobs: '{"jobs":[{"name":"publish (linux-x64 · shell)","status":"in_progress","conclusion":null}]}',
        sleepEpochs: [1000, 1015],
      });
      assert.equal(activeMn.res.status, 0, activeMn.res.stdout + activeMn.res.stderr);
      assert.match(activeMn.res.stdout, /handing off cleanly to downstream jobs/);
    },
    // 3. Main with pipeline superseded/cancelled while main-natives-linux publishes on tick 2 -> exits 0.
    async () => {
      const publishedByMn = await runWait({
        ref: "refs/heads/main",
        specs: ["shell-station:linux-x64", "mesh:linux-x64"],
        missingTicks: [["shell-station:linux-x64", "mesh:linux-x64"], []],
        pipeRun: "100 completed cancelled",
        pipeJobs: '{"jobs":[]}',
        mnRun: "200 in_progress ",
        mnJobs: '{"jobs":[{"name":"publish (linux-x64 · shell)","status":"in_progress","conclusion":null},{"name":"publish (linux-x64 · mesh)","status":"in_progress","conclusion":null}]}',
        sleepEpochs: [1000, 1001, 1002],
      });
      assert.equal(publishedByMn.res.status, 0, publishedByMn.res.stdout + publishedByMn.res.stderr);
      assert.match(publishedByMn.res.stdout, /published after/);
    },
    // 4. Main with pipeline cancelled, mesh:linux-x64 failed & still missing, and ONLY arm64 shell in_progress -> fail fast (exit 1).
    async () => {
      const partialFailMain = await runWait({
        ref: "refs/heads/main",
        specs: ["shell-station:linux-arm64", "mesh:linux-x64"],
        missingTicks: [["shell-station:linux-arm64", "mesh:linux-x64"], ["mesh:linux-x64"]],
        pipeRun: "100 completed cancelled",
        pipeJobs: '{"jobs":[]}',
        mnRun: "200 in_progress ",
        mnJobs: '{"jobs":[{"name":"publish (linux-arm64 · shell)","status":"in_progress","conclusion":null},{"name":"publish (linux-x64 · mesh)","status":"completed","conclusion":"failure"}]}',
        sleepEpochs: [1000, 1015],
      });
      assert.equal(partialFailMain.res.status, 1, partialFailMain.res.stdout + partialFailMain.res.stderr);
      assert.match(partialFailMain.res.stdout, /mesh:linux-x64/);
    },
    // 5. Main with pipeline cancelled, mesh job failed BUT re-check confirms mesh is already published,
    // while remaining arm64 shell is in_progress in main-natives-linux -> clean handoff (exit 0).
    async () => {
      const deadAlreadyPublishedMain = await runWait({
        ref: "refs/heads/main",
        specs: ["shell-station:linux-arm64", "mesh:linux-x64"],
        missingTicks: [["shell-station:linux-arm64", "mesh:linux-x64"], []],
        pipeRun: "100 completed cancelled",
        pipeJobs: '{"jobs":[]}',
        mnRun: "200 in_progress ",
        mnJobs: '{"jobs":[{"name":"publish (linux-arm64 · shell)","status":"in_progress","conclusion":null},{"name":"publish (linux-x64 · mesh)","status":"completed","conclusion":"failure"}]}',
        sleepEpochs: [1000, 1015],
      });
      assert.equal(deadAlreadyPublishedMain.res.status, 0, deadAlreadyPublishedMain.res.stdout + deadAlreadyPublishedMain.res.stderr);
      assert.match(deadAlreadyPublishedMain.res.stdout, /handing off cleanly to downstream jobs/);
    },
    // 6. PR branch with queued natives-build skips /artifacts and fails fast at deadline.
    async () => {
      const queuedPr = await runWait({
        ref: "refs/heads/feat/test",
        specs: ["shell-station:linux-x64"],
        missingTicks: [["shell-station:linux-x64"]],
        pipeRun: "100 in_progress ",
        pipeJobs: '{"jobs":[{"name":"natives-build (linux-x64 · shell)","status":"queued","conclusion":null}]}',
        sleepEpochs: [1000, 1015],
      });
      assert.equal(queuedPr.res.status, 1, queuedPr.res.stdout + queuedPr.res.stderr);
      assert.equal(queuedPr.log.filter((l) => l.includes("/artifacts")).length, 0, queuedPr.log.join("\n"));
    },
    // 7. PR branch where x64 failed and arm64 succeeded (mixed) -> fail fast consistently (exit 1).
    async () => {
      const mixedFailedPr = await runWait({
        ref: "refs/heads/feat/test",
        specs: ["shell-station:linux-x64", "shell-station:linux-arm64"],
        missingTicks: [["shell-station:linux-x64", "shell-station:linux-arm64"]],
        pipeRun: "100 in_progress ",
        pipeJobs: '{"jobs":[{"name":"natives-build (linux-x64 · shell)","status":"completed","conclusion":"failure"},{"name":"natives-build (linux-arm64 · shell)","status":"completed","conclusion":"success"}]}',
        sleepEpochs: [1000, 1001],
      });
      assert.equal(mixedFailedPr.res.status, 1, mixedFailedPr.res.stdout + mixedFailedPr.res.stderr);
      assert.match(mixedFailedPr.res.stdout, /shell-station:linux-x64/);
    },
    // 8. PR branch where x64 failed and arm64 is still in_progress -> fail fast consistently (exit 1).
    async () => {
      const mixedRunningPr = await runWait({
        ref: "refs/heads/feat/test",
        specs: ["shell-station:linux-x64", "shell-station:linux-arm64"],
        missingTicks: [["shell-station:linux-x64", "shell-station:linux-arm64"]],
        pipeRun: "100 in_progress ",
        pipeJobs: '{"jobs":[{"name":"natives-build (linux-x64 · shell)","status":"completed","conclusion":"failure"},{"name":"natives-build (linux-arm64 · shell)","status":"in_progress","conclusion":null}]}',
        sleepEpochs: [1000, 1015],
      });
      assert.equal(mixedRunningPr.res.status, 1, mixedRunningPr.res.stdout + mixedRunningPr.res.stderr);
      assert.match(mixedRunningPr.res.stdout, /shell-station:linux-x64/);
    },
    // 9. Main where dedicated mesh slot failed while generic natives-build (linux-x64) succeeded -> dedicated slot wins (exit 1).
    async () => {
      const dedicatedSlotWins = await runWait({
        ref: "refs/heads/main",
        specs: ["mesh:linux-x64"],
        missingTicks: [["mesh:linux-x64"]],
        pipeRun: "100 in_progress ",
        pipeJobs: '{"jobs":[{"name":"natives-build (linux-x64 · mesh)","status":"completed","conclusion":"failure"},{"name":"natives-build (linux-x64)","status":"completed","conclusion":"success"}]}',
        mnRun: "200 completed success",
        mnJobs: '{"jobs":[]}',
        sleepEpochs: [1000, 1015],
      });
      assert.equal(dedicatedSlotWins.res.status, 1, dedicatedSlotWins.res.stdout + dedicatedSlotWins.res.stderr);
      assert.match(dedicatedSlotWins.res.stdout, /mesh:linux-x64/);
    },
    // 10. Main where mesh was queued and arm64 in_progress on tick 1, then final check at deadline confirms
    // mesh published and only arm64 remains missing -> recomputes against remaining [arm64] and hands off (exit 0).
    async () => {
      const latePartialPublish = await runWait({
        ref: "refs/heads/main",
        specs: ["mesh:linux-x64", "shell-station:linux-arm64"],
        missingTicks: [["mesh:linux-x64", "shell-station:linux-arm64"], ["shell-station:linux-arm64"]],
        pipeRun: "100 in_progress ",
        pipeJobs: '{"jobs":[{"name":"natives-build (linux-x64 · mesh)","status":"queued","conclusion":null},{"name":"natives-build (linux-arm64 · shell)","status":"in_progress","conclusion":null}]}',
        mnRun: "200 completed success",
        mnJobs: '{"jobs":[]}',
        sleepEpochs: [1000, 1010],
      });
      assert.equal(latePartialPublish.res.status, 0, latePartialPublish.res.stdout + latePartialPublish.res.stderr);
      assert.match(latePartialPublish.res.stdout, /handing off cleanly to downstream jobs/);
    },
    // 11. PR branch where main publishes the same content key while waiting, causing PR pipeline
    // to skip natives (`completed skipped`) -> re-check confirms published and exits 0.
    async () => {
      const prPublishedWhileWaiting = await runWait({
        ref: "refs/heads/feat/test",
        specs: ["shell-station:linux-x64"],
        missingTicks: [["shell-station:linux-x64"], []],
        pipeRun: "100 in_progress ",
        pipeJobs: '{"jobs":[{"name":"plan","status":"completed","conclusion":"success"},{"name":"natives","status":"completed","conclusion":"skipped"}]}',
        sleepEpochs: [1000, 1001],
      });
      assert.equal(prPublishedWhileWaiting.res.status, 0, prPublishedWhileWaiting.res.stdout + prPublishedWhileWaiting.res.stderr);
      assert.match(prPublishedWhileWaiting.res.stdout, /settled after/);
    },
    // 12. PR branch where pipeline skips natives AND the target is still missing -> fails fast (exit 1).
    async () => {
      const prSkippedStillMissing = await runWait({
        ref: "refs/heads/feat/test",
        specs: ["shell-station:linux-x64"],
        missingTicks: [["shell-station:linux-x64"]],
        pipeRun: "100 in_progress ",
        pipeJobs: '{"jobs":[{"name":"plan","status":"completed","conclusion":"success"},{"name":"natives","status":"completed","conclusion":"skipped"}]}',
        sleepEpochs: [1000, 1001],
      });
      assert.equal(prSkippedStillMissing.res.status, 1, prSkippedStillMissing.res.stdout + prSkippedStillMissing.res.stderr);
      assert.match(prSkippedStillMissing.res.stdout, /shell-station:linux-x64/);
    },
    // 13. Main with pipeline cancelled, same-SHA main-natives-linux active for other (launcher+runner) & rescue -> publishes on tick 2 (exit 0).
    async () => {
      const otherRescuePublished = await runWait({
        ref: "refs/heads/main",
        specs: ["launcher:linux-x64", "runner:linux-x64", "rescue:linux-x64"],
        missingTicks: [["launcher:linux-x64", "runner:linux-x64", "rescue:linux-x64"], []],
        pipeRun: "100 completed cancelled",
        pipeJobs: '{"jobs":[]}',
        mnRun: "200 in_progress ",
        mnJobs: '{"jobs":[{"name":"publish (linux-x64 · other)","status":"in_progress","conclusion":null},{"name":"publish (linux-x64 · rescue)","status":"in_progress","conclusion":null}]}',
        sleepEpochs: [1000, 1001, 1002],
      });
      assert.equal(otherRescuePublished.res.status, 0, otherRescuePublished.res.stdout + otherRescuePublished.res.stderr);
      assert.match(otherRescuePublished.res.stdout, /published after/);
    },
    // 14. Main with pipeline cancelled, same-SHA main-natives-linux other & rescue still in_progress at deadline -> deterministic clean handoff (exit 0).
    async () => {
      const otherRescueHandoff = await runWait({
        ref: "refs/heads/main",
        specs: ["launcher:linux-x64", "runner:linux-x64", "rescue:linux-x64"],
        missingTicks: [["launcher:linux-x64", "runner:linux-x64", "rescue:linux-x64"]],
        pipeRun: "100 completed cancelled",
        pipeJobs: '{"jobs":[]}',
        mnRun: "200 in_progress ",
        mnJobs: '{"jobs":[{"name":"publish (linux-x64 · other)","status":"in_progress","conclusion":null},{"name":"publish (linux-x64 · rescue)","status":"in_progress","conclusion":null}]}',
        sleepEpochs: [1000, 1015],
      });
      assert.equal(otherRescueHandoff.res.status, 0, otherRescueHandoff.res.stdout + otherRescueHandoff.res.stderr);
      assert.match(otherRescueHandoff.res.stdout, /handing off cleanly to downstream jobs/);
    },
    // 15. Cross-SHA rapid-merge (Commit A touched launcher -> main-natives-linux 300 active; Commit B did not touch
    // launcher so same-SHA mn_run is empty, and Commit C superseded B's pipeline -> completed cancelled): B keeps
    // polling native.ts missing and exits 0 once its exact content key lands, but refuses blind handoff (exit 1)
    // if the same-slot cross-SHA job (e.g. a different key K2 or runner-only) has not published K1 by deadline.
    async () => {
      const crossShaPublished = await runWait({
        ref: "refs/heads/main",
        specs: ["launcher:linux-x64"],
        missingTicks: [["launcher:linux-x64"], []],
        pipeRun: "100 completed cancelled",
        pipeJobs: '{"jobs":[]}',
        mnRun: "",
        branchPipeRun: "",
        branchMnRun: "300 in_progress ",
        branchMnJobs: '{"jobs":[{"name":"plan","status":"completed","conclusion":"success"},{"name":"publish (linux-x64 · other)","status":"in_progress","conclusion":null}]}',
        sleepEpochs: [1000, 1001, 1002],
      });
      assert.equal(crossShaPublished.res.status, 0, crossShaPublished.res.stdout + crossShaPublished.res.stderr);
      assert.match(crossShaPublished.res.stdout, /published after/);
    },
    async () => {
      const crossShaSameSlotWrongKey = await runWait({
        ref: "refs/heads/main",
        specs: ["launcher:linux-x64"],
        missingTicks: [["launcher:linux-x64"]],
        pipeRun: "100 completed cancelled",
        pipeJobs: '{"jobs":[]}',
        mnRun: "",
        branchPipeRun: "",
        branchMnRun: "300 in_progress ",
        branchMnJobs: '{"jobs":[{"name":"plan","status":"completed","conclusion":"success"},{"name":"publish (linux-x64 · other)","status":"in_progress","conclusion":null}]}',
        sleepEpochs: [1000, 1015],
      });
      assert.equal(crossShaSameSlotWrongKey.res.status, 1, crossShaSameSlotWrongKey.res.stdout + crossShaSameSlotWrongKey.res.stderr);
      assert.match(crossShaSameSlotWrongKey.res.stdout, /failing fast instead of fanning out doomed downstream jobs/);
    },
    // 16. Cross-SHA fallback via active branch=main pipeline.yml: waits and exits 0 once B's exact content key lands,
    // but fails fast at deadline if still missing (same-slot cross-SHA pipeline never authorizes blind handoff).
    async () => {
      const crossShaPipelinePublished = await runWait({
        ref: "refs/heads/main",
        specs: ["launcher:linux-x64"],
        missingTicks: [["launcher:linux-x64"], []],
        pipeRun: "100 completed cancelled",
        pipeJobs: '{"jobs":[]}',
        mnRun: "",
        branchPipeRun: "301 in_progress ",
        branchPipeJobs: '{"jobs":[{"name":"natives-build (linux-x64 · other)","status":"in_progress","conclusion":null}]}',
        branchMnRun: "",
        sleepEpochs: [1000, 1001, 1002],
      });
      assert.equal(crossShaPipelinePublished.res.status, 0, crossShaPipelinePublished.res.stdout + crossShaPipelinePublished.res.stderr);
      assert.match(crossShaPipelinePublished.res.stdout, /published after/);
      assert.ok(crossShaPipelinePublished.log.some((l) => l.includes("pipeline.yml/runs?branch=main&event=schedule")));
    },
    async () => {
      const crossShaPipelineWrongKey = await runWait({
        ref: "refs/heads/main",
        specs: ["launcher:linux-x64"],
        missingTicks: [["launcher:linux-x64"]],
        pipeRun: "100 completed cancelled",
        pipeJobs: '{"jobs":[]}',
        mnRun: "",
        branchPipeRun: "301 in_progress ",
        branchPipeJobs: '{"jobs":[{"name":"natives-build (linux-x64 · other)","status":"in_progress","conclusion":null}]}',
        branchMnRun: "",
        sleepEpochs: [1000, 1015],
      });
      assert.equal(crossShaPipelineWrongKey.res.status, 1, crossShaPipelineWrongKey.res.stdout + crossShaPipelineWrongKey.res.stderr);
      assert.match(crossShaPipelineWrongKey.res.stdout, /failing fast instead of fanning out doomed downstream jobs/);
    },
    // 17. Negative guard: cross-SHA main-natives-linux 300 finished plan and is ONLY building mesh (not other),
    // while Commit B's pipeline was cancelled and launcher:linux-x64 is still missing -> fails fast (exit 1).
    async () => {
      const crossShaUnrelatedSlot = await runWait({
        ref: "refs/heads/main",
        specs: ["launcher:linux-x64"],
        missingTicks: [["launcher:linux-x64"]],
        pipeRun: "100 completed cancelled",
        pipeJobs: '{"jobs":[]}',
        mnRun: "",
        branchPipeRun: "",
        branchMnRun: "300 in_progress ",
        branchMnJobs: '{"jobs":[{"name":"plan","status":"completed","conclusion":"success"},{"name":"publish (linux-x64 · mesh)","status":"in_progress","conclusion":null}]}',
        sleepEpochs: [1000, 1015],
      });
      assert.equal(crossShaUnrelatedSlot.res.status, 1, crossShaUnrelatedSlot.res.stdout + crossShaUnrelatedSlot.res.stderr);
      assert.match(crossShaUnrelatedSlot.res.stdout, /launcher:linux-x64/);
    },
    // 18. wait-shell.sh also recognizes decoupled natives-build-linux job names on PR branches and main.
    async () => {
      const hostSplitPr = await runWait({
        ref: "refs/heads/feat/test",
        specs: ["shell-station:linux-x64", "shell-station:linux-arm64"],
        missingTicks: [["shell-station:linux-x64", "shell-station:linux-arm64"]],
        pipeRun: "100 in_progress ",
        pipeJobs: '{"jobs":[{"name":"natives-build-linux (linux-x64 · shell)","status":"in_progress","conclusion":null},{"name":"natives-build (linux-arm64 · shell)","status":"in_progress","conclusion":null}]}',
        sleepEpochs: [1000, 1015],
      });
      assert.equal(hostSplitPr.res.status, 0, hostSplitPr.res.stdout + hostSplitPr.res.stderr);
      assert.match(hostSplitPr.res.stdout, /handing off cleanly to downstream jobs/);
    },
  ]);
});

test("wait-shell.sh under with-timeout.sh hands off (exit 0, not 124) even when an ordinary missing probe hangs past deadline", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wait-shell-timeout-handoff-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), tickFile = join(dir, "tick");
  mkdirSync(bin, { recursive: true });
  writeFileSync(tickFile, "0");
  const realNode = process.execPath;
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "missing" ]; then
  n=$(cat "${tickFile}")
  echo $((n + 1)) > "${tickFile}"
  # Tick 0 (initial check) returns immediately; tick 1 (ordinary loop poll) hangs 20 s
  # (longer than outer JOB_END - 5 = +13 s) to prove run_bounded cuts it at JOB_END - 11 (+7 s; >=6 s tick-0 margin) and hands off 0.
  if [ "$n" -gt 0 ]; then sleep 20; fi
  echo "shell-station:linux-arm64"
  exit 0
fi
exec "${realNode}" "$@"
`);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
if [ "$1" = "api" ]; then
  case "$2" in
    *pipeline.yml/runs*) printf '100 queued \\n' ;;
    *main-natives-linux.yml/runs*) printf '200 in_progress \\n' ;;
    *actions/runs/100/jobs*) printf '{"jobs":[]}\\n' ;;
    *actions/runs/200/jobs*) printf '{"jobs":[{"name":"publish (linux-arm64 · shell)","status":"in_progress","conclusion":null}]}\\n' ;;
  esac
  exit 0
fi
exit 1
`);
  chmodSync(join(bin, "node"), 0o755);
  chmodSync(join(bin, "gh"), 0o755);
  const jobEnd = Math.floor(Date.now() / 1000) + 18;
  const res = await spawnAsync("bash", [
    join(root, "scripts/with-timeout.sh"),
    `@${jobEnd - 5}`,
    "bash",
    join(root, "scripts/wait-shell.sh"),
    "shell-station:linux-arm64",
  ], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      JOB_END: String(jobEnd),
      GITHUB_REPOSITORY: "AFK-surf/monoid",
      GITHUB_REF: "refs/heads/main",
      GITHUB_SHA: "deadbeef",
      GH_TOKEN: "test-token",
      WAIT_SHELL_POLL_SLEEP: "1",
      WAIT_SHELL_NO_RUN_GRACE: "0",
      WAIT_SHELL_RESERVE: "12",
    },
  });
  assert.equal(res.status, 0, `expected handoff 0, got ${res.status}:\n${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /handing off cleanly to downstream jobs/);
});

test("native.ts REST fallback ignores 0-byte starter assets and concurrent upload conflict skips --clobber", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-starter-conflict-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), cache = join(dir, "cache"), ghLog = join(dir, "gh.log");
  mkdirSync(bin, { recursive: true });
  mkdirSync(cache, { recursive: true });
  writeFileSync(ghLog, "");

  const runnerKey = key("runner", "linux-x64");
  const runnerAsset = `runner-linux-x64-${runnerKey}.tar.gz`;
  const cachedDir = join(cache, "runner", `linux-x64-${runnerKey}`);
  mkdirSync(cachedDir, { recursive: true });
  writeFileSync(join(cachedDir, "stillfail-runner"), "fake-runner-binary");
  writeFileSync(join(cachedDir, "manifest.json"), JSON.stringify({ from: "built" }));

  const runWithServer = async (mode: "starter" | "conflict" | "broken-starter", cmdArgs: string[], extraEnv: Record<string, string> = {}) => {
    let graphqlCalls = 0;
    const deleted: number[] = [];
    const srv = createServer((req, res) => {
      if (req.url === "/graphql") {
        graphqlCalls++;
        if (mode === "starter") {
          res.writeHead(502); res.end("bad gateway"); return;
        }
        const found = mode === "conflict" && graphqlCalls >= 3 ? [{ name: runnerAsset, size: 1234 }] : [];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { repository: { release: { a0: { nodes: found } } } } }));
        return;
      }
      if (req.url === "/repos/AFK-surf/monoid/releases/tags/native-artifacts") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: 42, assets: [] }));
        return;
      }
      if (req.url?.startsWith("/repos/AFK-surf/monoid/releases/42/assets")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([{ id: 7, name: runnerAsset, created_at: "2026-12-05T00:00:00Z", size: 0, state: "starter" }]));
        return;
      }
      if (req.method === "DELETE" && req.url === "/repos/AFK-surf/monoid/releases/assets/7") {
        deleted.push(7);
        res.writeHead(204); res.end();
        return;
      }
      res.writeHead(404); res.end("not found");
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const addr = srv.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;
    try {
      return await new Promise<{ status: number; stdout: string; stderr: string; deleted: number[] }>((resolve, reject) => {
        const child = spawn(process.execPath, [join(root, "scripts/native.ts"), ...cmdArgs], {
          cwd: root,
          env: {
            ...process.env,
            ...extraEnv,
            STILLFAIL_NATIVE_GITHUB_API: base,
            STILLFAIL_NATIVE_STORE: `${base}/store-404`,
            STILLFAIL_NATIVE_REPO: "AFK-surf/monoid",
            STILLFAIL_NATIVE_CACHE: cache,
            STILLFAIL_NATIVE_UPLOAD_RETRY_MS: "0",
            GH_TOKEN: "test-token",
            GITHUB_TOKEN: "",
          },
        });
        let stdout = "", stderr = "";
        child.stdout.on("data", (d) => { stdout += String(d); });
        child.stderr.on("data", (d) => { stderr += String(d); });
        child.on("error", reject);
        child.on("close", (code) => resolve({ status: code ?? 1, stdout, stderr, deleted }));
      });
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  };

  // Case 1: GraphQL 502 -> REST returns size=0 state=starter -> must still report missing.
  const starterRes = await runWithServer("starter", ["missing", "runner:linux-x64"]);
  assert.equal(starterRes.status, 0, starterRes.stderr);
  assert.equal(starterRes.stdout.trim(), "runner:linux-x64", starterRes.stdout + starterRes.stderr);

  // Case 2: Concurrent publisher wins before gh release upload -> upload returns already_exists,
  // post-error GraphQL confirms complete asset -> must NOT retry with --clobber and must succeed.
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${ghLog}"
echo "HTTP 422: already_exists" >&2
exit 1
`);
  chmodSync(join(bin, "gh"), 0o755);
  const conflictRes = await runWithServer("conflict", ["ensure", "--publish", "runner:linux-x64"], {
    PATH: `${bin}:${snapPath()}`,
  });
  assert.equal(conflictRes.status, 0, conflictRes.stdout + conflictRes.stderr);
  assert.match(conflictRes.stdout, /published already/);
  const ghCalls = readFileSync(ghLog, "utf8").split("\n").filter(Boolean);
  assert.equal(ghCalls.length, 1, `expected single upload attempt with no --clobber retry:\n${ghCalls.join("\n")}`);
  assert.ok(!ghCalls[0]!.includes("--clobber"), ghCalls[0]);

  // Case 3: Broken 0-byte starter asset causes attempt 1 to fail -> deletes broken asset by ID (7)
  // and retries attempt 2 cleanly without --clobber.
  const ghLog2 = join(dir, "gh2.log"), ghTry = join(dir, "gh2.try");
  writeFileSync(ghLog2, "");
  writeFileSync(ghTry, "0");
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${ghLog2}"
n=$(cat "${ghTry}")
echo $((n + 1)) > "${ghTry}"
if [ "$n" -eq 0 ]; then
  echo "HTTP 422: already_exists" >&2
  exit 1
fi
exit 0
`);
  chmodSync(join(bin, "gh"), 0o755);
  const starterCleanRes = await runWithServer("broken-starter", ["ensure", "--publish", "runner:linux-x64"], {
    PATH: `${bin}:${snapPath()}`,
  });
  assert.equal(starterCleanRes.status, 0, starterCleanRes.stdout + starterCleanRes.stderr);
  assert.deepEqual(starterCleanRes.deleted, [7]);
  const ghCalls2 = readFileSync(ghLog2, "utf8").split("\n").filter(Boolean);
  assert.equal(ghCalls2.length, 2, ghCalls2.join("\n"));
  assert.ok(ghCalls2.every((c) => !c.includes("--clobber")), ghCalls2.join("\n"));
});

test("acquire-pipeline-natives.sh waits on main until non-runner parts publish", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acquire-main-mesh-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), out = join(dir, "out"), tickFile = join(dir, "tick");
  mkdirSync(bin, { recursive: true });
  writeFileSync(tickFile, "0");
  const realNode = process.execPath;
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "key" ]; then
  echo "0123456789abcdef01234567"
  exit 0
fi
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "missing" ]; then
  n=$(cat "${tickFile}")
  echo $((n + 1)) > "${tickFile}"
  if [ "$n" -lt 2 ]; then echo "mesh:linux-x64"; fi
  exit 0
fi
exec "${realNode}" "$@"
`);
  chmodSync(join(bin, "node"), 0o755);
  const run = await spawnAsync("bash", [join(root, "scripts/acquire-pipeline-natives.sh"), "linux-x64", "10", out, "mesh"], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      JOB_END: String(Math.floor(Date.now() / 1000) + 120),
      GITHUB_REF: "refs/heads/main",
      ACQUIRE_POLL_SLEEP: "0",
    },
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.match(run.stdout, /published mesh:linux-x64 after/);
  assert.equal(readFileSync(tickFile, "utf8").trim(), "3");
});

test("acquire-pipeline-natives.sh builds missing linux-x64 launcher locally on branches without waiting on gh", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acquire-branch-launcher-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), out = join(dir, "out"), logFile = join(dir, "calls.log");
  mkdirSync(bin, { recursive: true });
  const realNode = process.execPath;
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "key" ]; then
  echo "abcdef0123456789abcdef01"
  exit 0
fi
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "missing" ]; then
  echo "launcher:linux-x64"
  exit 0
fi
exec "${realNode}" "$@"
`);
  writeFileSync(join(bin, "uname"), `#!/usr/bin/env bash
if [ "$1" = "-s" ]; then echo Linux; elif [ "$1" = "-m" ]; then echo x86_64; else echo Linux; fi
`);
  mkdirSync(join(dir, "pion/launcher/scripts"), { recursive: true });
  writeFileSync(join(dir, "pion/launcher/scripts/build.sh"), `set -e
[[ "$PION_REQUIRE_PINNED" == 1 && "$LAUNCHER_HOST_CC" == 1 && "$1" == linux-x64 ]]
[[ -z "$PIONC$ZIG_BIN$LAUNCHER_OPT" ]]
[[ "$PION_TOKEN" == fixture && "$GIT_CONFIG_KEY_0" == http.https://github.com/.extraheader ]]
echo "launcher:$1" >> "${logFile}"
printf launcher > "$2"
`);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
echo "gh:$*" >> "${logFile}"
exit 99
`);
  for (const name of ["node", "uname", "gh"]) chmodSync(join(bin, name), 0o755);
  const run = await spawnAsync("bash", [join(root, "scripts/acquire-pipeline-natives.sh"), "linux-x64", "70", out, "launcher", "mesh"], {
    cwd: dir,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      PIONC: "bad", ZIG_BIN: "bad", LAUNCHER_OPT: "bad", PION_TOKEN: "fixture",
      JOB_END: "1",
      GITHUB_REF: "refs/pull/10968/merge",
      GITHUB_SHA: "deadbeef",
      GITHUB_REPOSITORY: "AFK-surf/monoid",
    },
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const calls = readFileSync(logFile, "utf8").trim().split("\n");
  assert.equal(calls.length, 1, calls.join("\n"));
  assert.equal(calls[0], "launcher:linux-x64");
  const archive = join(out, "launcher-linux-x64-abcdef0123456789abcdef01.tar.gz");
  const list = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(list.stdout.trim().split("\n"), ["stillfail-station"]);
});

test("acquire-pipeline-natives.sh builds missing linux-x64 stillfail-cli locally on branches and main without waiting", { skip: process.platform === "win32" }, async (t) => {
  for (const ref of ["refs/pull/11047/merge", "refs/heads/main"]) {
    const dir = mkdtempSync(join(tmpdir(), "acquire-cli-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const bin = join(dir, "bin"), out = join(dir, "out"), logFile = join(dir, "calls.log");
    // (a checkout of the script alone, its pion/cli's build a stand-in's)
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "pion/cli/scripts"), { recursive: true });
    writeFileSync(join(dir, "scripts/acquire-pipeline-natives.sh"), readFileSync(join(root, "scripts/acquire-pipeline-natives.sh")));
    writeFileSync(join(dir, "pion/cli/scripts/build.sh"), `echo "build:$1 pinned=$PION_REQUIRE_PINNED cc=$CLI_HOST_CC" >> "${logFile}"\nprintf cli > "$2"\n`);
    writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
case "$2" in key) echo "$3-0123456789abcdef" ;; missing) echo "cli:linux-x64" ;; *) exit 98 ;; esac
`);
    writeFileSync(join(bin, "uname"), `#!/usr/bin/env bash
if [ "$1" = "-m" ]; then echo x86_64; else echo Linux; fi
`);
    writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
echo "gh:$*" >> "${logFile}"
exit 99
`);
    for (const name of ["node", "uname", "gh"]) chmodSync(join(bin, name), 0o755);
    const run = await spawnAsync("bash", ["scripts/acquire-pipeline-natives.sh", "linux-x64", "70", out, "runner", "cli"], {
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        JOB_END: String(Math.floor(Date.now() / 1000) + 180),
        GITHUB_REF: ref,
        GITHUB_SHA: "deadbeef",
        GITHUB_REPOSITORY: "AFK-surf/monoid",
        ACQUIRE_POLL_SLEEP: "60",
        CLI_HOST_CC: "0",
      },
    });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.equal(readFileSync(logFile, "utf8"), "build:linux-x64 pinned=1 cc=1\n", ref);
    const archive = join(out, "cli-linux-x64-cli-0123456789abcdef.tar.gz");
    const list = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
    assert.deepEqual(list.stdout.trim().split("\n"), ["stillfail-cli"], list.stderr);
  }
});

test("Linux runner builds with pinned Pion and Ghostty before polling on branches and main", { skip: process.platform === "win32" }, async (t) => {
  for (const ref of ["refs/pull/123/merge", "refs/heads/main"]) {
    const dir = mkdtempSync(join(tmpdir(), "acquire-runner-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const bin = join(dir, "bin"), out = join(dir, "out");
    for (const d of [bin, join(dir, "scripts"), join(dir, "pion/runner/scripts")]) mkdirSync(d, { recursive: true });
    for (const script of ["acquire-pipeline-natives.sh", "wait-shell.sh"]) {
      writeFileSync(join(dir, "scripts", script), readFileSync(join(root, "scripts", script)));
    }
    writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
case "$2" in
  key) echo "$3-0123456789abcdef" ;;
  missing) echo runner:linux-x64 ;;
  path) [[ "$3:$4" == ghostty-vt:linux-x64 ]] || exit 97; echo "$PWD/vt" ;;
  *) exit 98 ;;
esac
`);
    writeFileSync(join(bin, "uname"), '#!/bin/sh\nif [ "$1" = -m ]; then echo x86_64; else echo Linux; fi\n');
    writeFileSync(join(bin, "gh"), '#!/bin/sh\ntouch gh-called\nexit 99\n');
    for (const name of ["node", "uname", "gh"]) chmodSync(join(bin, name), 0o755);
    writeFileSync(join(dir, "pion/runner/scripts/build.sh"), `set -e
[[ "$GHOSTTY_VT_DIR" == "$PWD/vt" && "$PION_REQUIRE_PINNED" == 1 && "$RUNNER_HOST_CC" == 1 ]]
[[ -z "$PIONC$RUNNER_OPT$ZIG_BIN" && "$1" == linux-x64 ]]
printf pion > "$2"
`);
    const run = await spawnAsync("bash", ["scripts/acquire-pipeline-natives.sh", "linux-x64", "70", out, "runner"], {
      cwd: dir, timeout: 10000,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, JOB_END: String(Math.floor(Date.now() / 1000) + 120), GITHUB_REPOSITORY: "test/repo", GITHUB_REF: ref, PIONC: "bad", ZIG_BIN: "bad", RUNNER_OPT: "bad" },
    });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.equal(existsSync(join(dir, "gh-called")), false);
    assert.doesNotMatch(run.stdout, /restoring from the same-SHA pipeline/);
    const archive = "runner-linux-x64-runner-0123456789abcdef.tar.gz";
    assert.deepEqual(readdirSync(out), [archive], run.stderr + run.stdout);
    const unpack = spawnSync("tar", ["-xOzf", join(out, archive), "stillfail-runner"], { encoding: "utf8" });
    assert.equal(unpack.stdout, "pion", unpack.stderr);
  }
});

test("a sparse checkout without runner sources takes the pipeline archive without fetching Ghostty", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acquire-sparse-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), out = join(dir, "out");
  mkdirSync(bin);
  mkdirSync(join(dir, "scripts"));
  writeFileSync(join(dir, "scripts/wait-shell.sh"), readFileSync(join(root, "scripts/wait-shell.sh")));
  const archive = "runner-linux-x64-runner-0123456789abcdef.tar.gz";
  writeFileSync(join(bin, "uname"), '#!/bin/sh\nif [ "$1" = -m ]; then echo x86_64; else echo Linux; fi\n');
  writeFileSync(join(bin, "node"), `#!/bin/sh
case "$2" in
  missing) echo runner:linux-x64 ;;
  key) echo runner-0123456789abcdef ;;
  path) touch path-called; exit 97 ;;
  get) echo restored > "$3/${archive}" ;;
  *) exit 98 ;;
esac
`);
  writeFileSync(join(bin, "gh"), `#!/bin/sh
case "$2" in
  */artifacts*) echo natives-linux-x64-${"a".repeat(40)} ;;
  */runs*) echo 123 ;;
  download) exit 0 ;;
  *) exit 99 ;;
esac
`);
  for (const name of ["node", "uname", "gh"]) chmodSync(join(bin, name), 0o755);
  const run = await spawnAsync("bash", [join(root, "scripts/acquire-pipeline-natives.sh"), "linux-x64", "70", out, "runner"], {
    cwd: dir, timeout: 10000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, JOB_END: String(Math.floor(Date.now() / 1000) + 120), GITHUB_REF: "refs/pull/123/merge", GITHUB_REPOSITORY: "test/repo" },
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.equal(existsSync(join(dir, "path-called")), false);
  assert.doesNotMatch(run.stdout + run.stderr, /::warning::/);
  assert.match(run.stdout, /restoring from the same-SHA pipeline/);
  assert.equal(readFileSync(join(out, archive), "utf8").trim(), "restored");
});

test("acquire-pipeline-natives.sh on main builds missing linux-x64 launcher immediately without polling", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acquire-main-fallback-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), out = join(dir, "out"), logFile = join(dir, "calls.log");
  mkdirSync(bin, { recursive: true });
  const realNode = process.execPath;
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "key" ]; then
  echo "$3-0123456789abcdef"
  exit 0
fi
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "missing" ]; then
  echo "missing:$*" >> "${logFile}"
  echo "launcher:linux-x64"
  exit 0
fi
exec "${realNode}" "$@"
`);
  writeFileSync(join(bin, "uname"), `#!/usr/bin/env bash
if [ "$1" = "-s" ]; then echo Linux; elif [ "$1" = "-m" ]; then echo x86_64; else echo Linux; fi
`);
  mkdirSync(join(dir, "pion/launcher/scripts"), { recursive: true });
  writeFileSync(join(dir, "pion/launcher/scripts/build.sh"), `set -e
[[ "$PION_REQUIRE_PINNED" == 1 && "$LAUNCHER_HOST_CC" == 1 && "$1" == linux-x64 ]]
[[ -z "$PIONC$ZIG_BIN$LAUNCHER_OPT" ]]
[[ "$PION_TOKEN" == fixture && "$GIT_CONFIG_KEY_0" == http.https://github.com/.extraheader ]]
echo "launcher:$1" >> "${logFile}"
printf launcher > "$2"
`);
  for (const name of ["node", "uname"]) chmodSync(join(bin, name), 0o755);
  const run = await spawnAsync("bash", [join(root, "scripts/acquire-pipeline-natives.sh"), "linux-x64", "70", out, "launcher"], {
    cwd: dir,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      PIONC: "bad", ZIG_BIN: "bad", LAUNCHER_OPT: "bad", PION_TOKEN: "fixture",
      JOB_END: "1",
      GITHUB_REF: "refs/heads/main",
      ACQUIRE_POLL_SLEEP: "60",
    },
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const calls = readFileSync(logFile, "utf8").trim().split("\n");
  assert.equal(calls.length, 2, calls.join("\n"));
  assert.match(calls[0]!, /^missing:scripts\/native\.ts missing launcher:linux-x64$/);
  assert.equal(calls[1], "launcher:linux-x64");
  const list = spawnSync("tar", ["-tzf", join(out, "launcher-linux-x64-launcher-0123456789abcdef.tar.gz")], { encoding: "utf8" });
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(list.stdout.trim().split("\n"), ["stillfail-station"]);
});

test("acquire-pipeline-natives.sh skips prebuilt shell on branches without calling gh or sleeping", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acquire-branch-shell-skip-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), out = join(dir, "out"), logFile = join(dir, "calls.log");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, "scripts/wait-shell.sh"), readFileSync(join(root, "scripts/wait-shell.sh")));
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
case "$2" in
  key) echo "111111111111111111111111" ;;
  missing) echo "shell:linux-x64" ;;
  *) exit 97 ;;
esac
`);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
echo "gh:$*" >> "${logFile}"
exit 99
`);
  writeFileSync(join(bin, "sleep"), `#!/usr/bin/env bash
echo "sleep:$*" >> "${logFile}"
exit 98
`);
  for (const name of ["node", "gh", "sleep"]) chmodSync(join(bin, name), 0o755);
  const run = await spawnAsync("bash", [join(root, "scripts/acquire-pipeline-natives.sh"), "linux-x64", "10", out, "shell"], {
    cwd: dir,
    timeout: 10000,
    env: {
      PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOME: dir,
      RUNNER_TEMP: dir,
      JOB_END: String(Math.floor(Date.now() / 1000) + 120),
      GITHUB_REF: "refs/pull/15377/merge",
      GITHUB_SHA: "deadbeef",
      GITHUB_REPOSITORY: "AFK-surf/monoid",
      GH_TOKEN: "fixture",
    },
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.equal(existsSync(logFile), false, existsSync(logFile) ? readFileSync(logFile, "utf8") : "");
  assert.match(run.stdout, /shell:linux-x64/);
  assert.match(run.stdout, /prebuild\.yml/);
  assert.match(run.stdout, /pipeline\.yml/);
  assert.match(run.stdout, /MISSING_PREBUILD/);
});

test("acquire-pipeline-natives.sh stops once the updater is restored even when shell is also missing", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acquire-branch-shell-mesh-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), out = join(dir, "out"), logFile = join(dir, "calls.log");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, "scripts/wait-shell.sh"), readFileSync(join(root, "scripts/wait-shell.sh")));
  const shellKey = "111111111111111111111111";
  const updaterKey = "222222222222222222222222";
  const updaterArchive = `updater-linux-x64-${updaterKey}.tar.gz`;
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
case "$2" in
  key)
    if [ "$3" = shell ]; then echo "${shellKey}"; else echo "${updaterKey}"; fi
    ;;
  missing) printf 'shell:linux-x64\\nupdater:linux-x64\\n' ;;
  get) echo restored > "$3/${updaterArchive}" ;;
  *) exit 97 ;;
esac
`);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
case "$2" in
  */artifacts*) echo "natives-linux-x64-${"a".repeat(40)}" ;;
  */runs*) echo 123 ;;
  download) exit 0 ;;
  *) exit 99 ;;
esac
`);
  writeFileSync(join(bin, "sleep"), `#!/usr/bin/env bash
echo "sleep:$*" >> "${logFile}"
exit 98
`);
  for (const name of ["node", "gh", "sleep"]) chmodSync(join(bin, name), 0o755);
  const run = await spawnAsync("bash", [join(root, "scripts/acquire-pipeline-natives.sh"), "linux-x64", "10", out, "shell", "updater"], {
    cwd: dir,
    timeout: 10000,
    env: {
      PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOME: dir,
      RUNNER_TEMP: dir,
      JOB_END: String(Math.floor(Date.now() / 1000) + 120),
      GITHUB_REF: "refs/pull/15377/merge",
      GITHUB_SHA: "deadbeef",
      GITHUB_REPOSITORY: "AFK-surf/monoid",
      GH_TOKEN: "fixture",
    },
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.equal(existsSync(logFile), false, existsSync(logFile) ? readFileSync(logFile, "utf8") : "");
  assert.doesNotMatch(run.stdout + run.stderr, /::warning::/);
  assert.match(run.stdout, /shell:linux-x64/);
  assert.match(run.stdout, /MISSING_PREBUILD/);
  assert.equal(readFileSync(join(out, updaterArchive), "utf8").trim(), "restored");
  assert.equal(existsSync(join(out, `shell-linux-x64-${shellKey}.tar.gz`)), false);
});

/// Whether a file passes a workflow's `on.push.paths` as GitHub Actions takes them: patterns in order, the last one a
/// file matches deciding (a `!` one leaving it out); `**` spans directories, `*` stays within one. Only that subset:
/// a pattern with other filter syntax (`?`, `+`, `[`, `]`, which GitHub reads otherwise) or none at all is refused.
function actionsPaths(patterns: string[]): (file: string) => boolean {
  const rules = patterns.map((raw) => {
    const out = raw.startsWith("!");
    const glob = out ? raw.slice(1) : raw;
    if (!glob || /[?+[\]]/.test(glob)) throw new Error(`paths pattern not supported here: ${JSON.stringify(raw)}`);
    let re = "";
    for (let i = 0; i < glob.length;) {
      if (glob.startsWith("**/", i)) { re += "(?:.*/)?"; i += 3; }
      else if (glob.startsWith("**", i)) { re += ".*"; i += 2; }
      else if (glob[i] === "*") { re += "[^/]*"; i++; }
      else { re += glob[i]!.replace(/[.+^${}()|[\]\\/]/g, "\\$&"); i++; }
    }
    return { out, re: new RegExp(`^${re}$`) };
  });
  return (file) => {
    let hit = false;
    for (const r of rules) if (r.re.test(file)) hit = !r.out;
    return hit;
  };
}

test("actionsPaths: GitHub's paths semantics", () => {
  const m = actionsPaths(["a/**", "!a/**/*_test.pion", "!a/**/tests/**", "a/x/keep_test.pion"]);
  assert.ok(m("a/b/c.pion") && m("a/c.pion") && m("a/x/keep_test.pion"));
  assert.ok(!m("a/b/c_test.pion") && !m("a/c_test.pion") && !m("a/b/tests/x.ts") && !m("b/c.pion") && !m("ab/c.pion"));
  assert.ok(!actionsPaths(["a/*"])("a/b/c") && actionsPaths(["a/*"])("a/b"));
  for (const bad of ["", "!", "a/*.jsx?", "a/b+", "a/[ab]", "!a/]"]) assert.throws(() => actionsPaths([bad]), /not supported/, bad);
});

// main-natives-linux.yml publishes every `--linux --mac` part on main when pipeline.yml is queued or superseded; a
// push that changes any of their inputs must start it, or beta-station waits on natives no one builds (a station-main
// change once left `wait-natives` waiting 12 minutes). Pure test and doc changes, out of every key, must not start it.
test("main-natives-linux.yml push paths are exactly the published --linux --mac parts' inputs", async () => {
  const yml = readFileSync(join(root, ".github/workflows/main-natives-linux.yml"), "utf8");
  const pathsBlock = /paths:\n((?:      (?:- .+|#.*)\n)+)/.exec(yml);
  assert.ok(pathsBlock, "main-natives-linux.yml has on.push.paths");
  const patterns = pathsBlock[1]!.trim().split("\n").filter((l) => !/^\s*#/.test(l)).map((l) => l.replace(/^\s*-\s*"?([^"]+)"?\s*$/, "$1"));
  const matches = actionsPaths(patterns);
  const watchedParts = [...new Set(missingWanted(["--linux", "--mac"]).map(([part]) => part))];
  for (const part of ["launcher", "runner", "pion-reader", "station-pion", "cli", "updater"]) {
    assert.ok(watchedParts.includes(part), `${part} is published by main-natives-linux.yml`);
  }
  // The key test above compares this listing with git for every part and target. (The static shells are not built here,
  // but the readers linked with them are: a change of a shell makes new keys of theirs.)
  const checkout = rootTree();
  const inputs = new Set([...watchedParts, "shell-station", "shell-apple", "shell-apple-station"].flatMap((part) => {
    const paths = inputsOf(part);
    return (inputsIn(checkout, paths) ?? inputsByGit(paths)).map(([file]) => file);
  }));
  assert.ok(inputs.size > 2000, `${inputs.size} input files`);
  const uncovered = [...inputs].filter((f) => !matches(f));
  assert.deepEqual(uncovered, [], `main-natives-linux.yml paths missing: ${uncovered.join(", ")}`);
  // Besides the parts' inputs, only what makes their keys or builds them on this workflow.
  const tooling = actionsPaths(["scripts/native.ts", "scripts/mesh-base.ts", ".github/actions/setup-native-linux/**", ".github/workflows/main-natives-linux.yml"]);
  const listed = (await execChecked("git", ["ls-files", "-z"], { cwd: root })).split("\0").filter(Boolean);
  const extra = listed.filter((f) => matches(f) && !inputs.has(f) && !tooling(f));
  assert.deepEqual(extra, [], `main-natives-linux.yml paths start it for files in no key: ${extra.join(", ")}`);
  assert.ok(matches("pion/station-main/packages/station_drivers/src/drivers.pion"));
  assert.ok(!matches("pion/station-main/packages/station_drivers/src/claude_key_helper_test.pion"));
  assert.ok(!matches("pion/station-host/tests/e2e/blackbox-http-accounts-quota.test.ts"));
  // main-natives-linux.yml checks all `--linux --mac` parts so blocked main pipelines never strand cross/Mac/reader keys.
  const mnMissingMatch = /missing="\$\(node scripts\/native\.ts missing ([^"]+)\)"/.exec(yml);
  assert.ok(mnMissingMatch, "main-natives-linux.yml runs node scripts/native.ts missing");
  assert.deepEqual(mnMissingMatch[1]!.trim().split(/\s+/), ["--linux", "--mac"]);
  // pion-station-main.yml still watches the exact 6 Linux station specs it consumes on main.
  const expectedTargets = ["shell-station:linux-x64", "shell-station:linux-arm64", "mesh:linux-x64", "launcher:linux-x64", "runner:linux-x64", "rescue:linux-x64"];
  const mainPion = readFileSync(join(root, ".github/workflows/pion-station-main.yml"), "utf8");
  const shellCheckWantMatch = /if \[ "\$GITHUB_REF" = refs\/heads\/main \]; then\n\s+want=\(([^)]+)\)/.exec(mainPion);
  assert.ok(shellCheckWantMatch, "pion-station-main.yml shell-check defines main want=(...)");
  assert.deepEqual(shellCheckWantMatch[1]!.trim().split(/\s+/), expectedTargets);
  const waitShellMainMatch = /if \[ "\$GITHUB_REF" = refs\/heads\/main \]; then\n\s+bash scripts\/with-timeout\.sh @\$\(\(JOB_END - 5\)\) bash scripts\/wait-shell\.sh ([^\n]+)/.exec(mainPion);
  assert.ok(waitShellMainMatch, "pion-station-main.yml wait-shell invokes wait-shell.sh on main");
  assert.deepEqual(waitShellMainMatch[1]!.trim().split(/\s+/), expectedTargets);
  assert.match(
    mainPion,
    new RegExp([
      String.raw`other_parts=\(runner mesh\)\n`,
      String.raw`\s+other_ensure_specs=\(runner:linux-x64 mesh:linux-x64\)\n`,
      String.raw`\s+\[ "\$NEED_RESCUE" = "true" \] && other_parts\+=\(rescue\) && other_ensure_specs\+=\(rescue:linux-x64\)\n`,
      String.raw`\s+\[ "\$NEED_CLI" = "true" \] && other_parts\+=\(cli\) && other_ensure_specs\+=\(cli:linux-x64\)\n`,
      String.raw`\s+rm -f "\$RUNNER_TEMP\/acq-other\.log"[^\n]*\n`,
      String.raw`(?:\s+#.*\n)*`,
      String.raw`\s+nohup setsid env -u GITHUB_ENV bash -c '\n`,
      String.raw`[\s\S]*?bash scripts\/acquire-pipeline-natives\.sh linux-x64 70 "\$dir\/natives-other" "\$\{parts\[@\]\}" > "\$dir\/acq-other\.log" 2>&1 &&\n`,
      String.raw`\s+mkdir -p "\$dir\/natives-other" &&\n`,
      String.raw`\s+STILLFAIL_NATIVE_INBOX="\$dir\/natives-other" node scripts\/native\.ts ensure "\$\{specs\[@\]\}" > "\$dir\/natives-other\.log" 2>&1\n`,
    ].join("")),
  );
});

test("pion-station-main runs launcher guards for either launcher's files on PRs and the merge queue", { skip: process.platform === "win32" }, async (t) => {
  const workflow = readFileSync(join(root, ".github/workflows/pion-station-main.yml"), "utf8");
  const emit = /^ {10}emit_plan\(\) \{[\s\S]*?^ {10}\}$/m.exec(workflow);
  assert.ok(emit, "workflow defines emit_plan");
  // (the planner's own tests, which emit_plan waits for in the workflow, are not what this exercises)
  const script = "plan_tests_passed() { :; }\n" + emit[0].replace(/^ {10}/gm, "") + `
    plan="$(python3 pion/station-main/scripts/ci_plan_pion_station_main.py --nul "$@" < "$CHANGED")"
    emit_plan "$plan" "" "$CHANGED"
  `;
  const dir = mkdtempSync(join(tmpdir(), "launcher-guards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cases: (() => Promise<void>)[] = [];
  for (const args of [["--pr"], []]) {
    for (const [path, expected] of [
      ["pion/launcher/launcher/src/engine.pion", true],
      ["pion/launcher/tests/blackbox/tests/launcher.rs", true],
      ["pion/launcher-other/src/main.pion", false],
    ] as const) cases.push(async () => {
      const tmp = mkdtempSync(join(dir, "case-"));
      const changed = join(tmp, "changed.z"), output = join(tmp, "output");
      writeFileSync(changed, path + "\0");
      writeFileSync(output, "");
      await exec("bash", ["-euo", "pipefail", "-c", script, "--", ...args], {
        cwd: root, env: { ...process.env, CHANGED: changed, GITHUB_OUTPUT: output },
      });
      const lines = readFileSync(output, "utf8").split("\n");
      assert.ok(lines.includes("test_harness=false"), "exercise the path filter without a forced harness");
      assert.ok(lines.includes(`launcher_guards=${expected}`), `${args[0] ?? "merge_group"}: ${path}`);
      if (path === "pion/launcher/tests/blackbox/tests/launcher.rs") {
        for (const flag of ["host_portable_x64", "host_token", "host_engines", "host_rows_parity", "host_unit"]) {
          assert.ok(lines.includes(`${flag}=false`), `${args[0] ?? "merge_group"}: ${path} must keep ${flag}=false`);
        }
      }
    });
  }
  await runCases(cases);
});

// The Linux host jobs link shell-station alone: every other native part (runner, mesh, cli, launcher, archive-rs, the
// client shell, the relay) is the suites' and is acquired and ensured from an inbox of its own beside the builds, as
// station-host-e2e's are, and read only once that subshell ended (`at "natives ready"`).
test("pion-station-main Linux host jobs ensure their non-link natives beside the builds, read only once ready", () => {
  const mainPion = readFileSync(join(root, ".github/workflows/pion-station-main.yml"), "utf8");
  const jobs: Record<string, string[]> = {
    "station-host": ["runner", "mesh", "cli", "launcher"],
    "station-host-sessions": ["runner", "cli", "archive-rs"],
    "station-host-upkeep": ["runner", "archive-rs"],
    "station-host-engines": ["launcher", "mesh", "runner"],
    "station-host-rows-parity": ["launcher", "mesh", "runner"],
    "station-host-token": ["shell", "runner", "mesh", "launcher", "iroh-relay"],
  };
  const buildsHost = new Set(["station-host", "station-host-sessions", "station-host-upkeep"]);
  const detachedNatives = new Set(["station-host-rows-parity"]);
  const prefetchesToken = new Set(["station-host-token"]);
  const hasPionToken = new Set(["station-host", "station-host-sessions", "station-host-upkeep", "station-host-token", "station-host-engines", "station-host-rows-parity"]);
  for (const [job, parts] of Object.entries(jobs)) {
    const start = mainPion.indexOf(`\n  ${job}:\n`);
    assert.ok(start >= 0, `missing ${job} job`);
    const rest = mainPion.slice(start + job.length + 5);
    const body = rest.slice(0, /\n  [a-z0-9_-]+:\n/.exec(rest)?.index ?? rest.length);
    if (job === "station-host-sessions") {
      assert.match(body, /sparse-checkout: \*host-sessions-paths\n        if: steps\.checkout\.outcome != 'success'\n/);
      assert.match(body, /INPUT_SPARSE_CHECKOUT: &host-sessions-paths \|\n(?: {12}.+\n)* {12}pion\/runner\n/);
    }
    const other = detachedNatives.has(job)
      ? /\n(\s+)nohup setsid env -u GITHUB_ENV bash -c '\n[\s\S]*?bash scripts\/acquire-pipeline-natives\.sh linux-x64 70 "\$1\/natives-other" [^\n]+ > "\$1\/acq-other\.log" 2>&1 &&\n\s+mkdir -p "\$1\/natives-other" &&\n\s+STILLFAIL_NATIVE_INBOX="\$1\/natives-other" node scripts\/native\.ts ensure ([^>\n]+)> "\$1\/natives-other\.log" 2>&1\n/.exec(body)
      : prefetchesToken.has(job)
        ? /\n(\s+)\(\n\s+set -euo pipefail\n\s+pf_rc=0\n\s+wait_prefetch prefetch-other "prefetch-pipeline-natives" "\$\(\(JOB_END - 25\)\)" \|\| pf_rc=\$\?\n\s+if \[ "\$pf_rc" -eq 124 \]; then\n\s+cat "\$RUNNER_TEMP\/prefetch-other\.log" 2>\/dev\/null \|\| true\n\s+exit 124\n\s+fi\n\s+if \[ "\$pf_rc" -eq 0 \] && STILLFAIL_NATIVE=offline node scripts\/native\.ts fetch-many [^\n]+ > \/dev\/null 2>&1; then\n\s+exit 0\n\s+fi\n\s+export GH_TOKEN="\$gh_token"( PION_TOKEN="\$pion_token")?\n\s+bash scripts\/acquire-pipeline-natives\.sh linux-x64 70 "\$RUNNER_TEMP\/natives-other" [^\n]+\n\s+mkdir -p "\$RUNNER_TEMP\/natives-other"\n\s+STILLFAIL_NATIVE_INBOX="\$RUNNER_TEMP\/natives-other" \\\n\s+node scripts\/native\.ts ensure ([^>\n]+)> "\$RUNNER_TEMP\/natives-other\.log" 2>&1\n\1\) \|\| \{ cat "\$RUNNER_TEMP\/prefetch-other\.log" "\$RUNNER_TEMP\/acq-other\.log" "\$RUNNER_TEMP\/natives-other\.log" 2>\/dev\/null \|\| true; exit 1; \}/.exec(body)
      : buildsHost.has(job)
        ? /\n(\s+)\(\n\s+set -euo pipefail\n\s+pf_rc=0\n\s+wait_prefetch prefetch-other "prefetch-pipeline-natives" "\$\(\(JOB_END - 25\)\)" \|\| pf_rc=\$\?\n\s+if \[ "\$pf_rc" -eq 124 \]; then\n\s+cat "\$RUNNER_TEMP\/prefetch-other\.log" 2>\/dev\/null \|\| true\n\s+exit 124\n\s+fi\n\s+if \[ "\$pf_rc" -eq 0 \] && STILLFAIL_NATIVE=offline node scripts\/native\.ts fetch-many [^\n]+ > \/dev\/null 2>&1; then\n\s+exit 0\n\s+fi\n\s+export GH_TOKEN="\$gh_token"( PION_TOKEN="\$pion_token")?\n\s+bash scripts\/acquire-pipeline-natives\.sh linux-x64 70 "\$RUNNER_TEMP\/natives-other" [^\n]+\n\s+mkdir -p "\$RUNNER_TEMP\/natives-other"\n\s+STILLFAIL_NATIVE_INBOX="\$RUNNER_TEMP\/natives-other" \\\n\s+node scripts\/native\.ts ensure ([^>\n]+)> "\$RUNNER_TEMP\/natives-other\.log" 2>&1\n\1\)(?: & p_other=\$!| 9>&-\n\s+st=\$\?\n\s+printf 'other %d\\n' "\$st" >&9\n\s+exit "\$st"\n\s+\) & p_other=\$!)/.exec(body)
        : /\n(\s+)\(\n\s+set -euo pipefail\n\s+export GH_TOKEN="\$gh_token"( PION_TOKEN="\$pion_token")?\n\s+bash scripts\/acquire-pipeline-natives\.sh linux-x64 70 "\$RUNNER_TEMP\/natives-other" [^\n]+\n\s+mkdir -p "\$RUNNER_TEMP\/natives-other"\n\s+STILLFAIL_NATIVE_INBOX="\$RUNNER_TEMP\/natives-other" \\\n\s+node scripts\/native\.ts ensure ([^>\n]+)> "\$RUNNER_TEMP\/natives-other\.log" 2>&1\n\1\)(?: & p_other=\$!| 9>&-\n\s+st=\$\?\n\s+printf 'other %d\\n' "\$st" >&9\n\s+exit "\$st"\n\s+\) & p_other=\$!)/.exec(body);
    assert.ok(other, `${job}: its other natives are ensured in a subshell of their own (inbox natives-other)`);
    const ensureList = detachedNatives.has(job) ? other[2]! : other[3]!;
    assert.deepEqual(ensureList.trim().split(/\s+/).sort(), parts.map((p) => `${p}:linux-x64`).sort(), `${job}: the parts it ensures beside the build`);
    if (detachedNatives.has(job)) {
      const startNativesIdx = body.indexOf("id: start-natives\n");
      const mainStepId = "rows-parity";
      const mainStepIdx = body.indexOf(`id: ${mainStepId}\n`);
      assert.ok(startNativesIdx >= 0 && startNativesIdx < other.index && other.index < mainStepIdx, `${job}: start-natives launches before main step`);
      assert.match(body, /if: always\(\) && \(steps\.start-natives\.outcome == 'success'/, `${job}: always() cleans up detached natives`);
      const mainBody = body.slice(mainStepIdx);
      assert.doesNotMatch(mainBody, /\b(?:GH|PION)_TOKEN\b/, `${job}: main step receives no tokens`);
      assert.match(mainBody, /wait_bg acq-other "acquire-pipeline-natives"[\s\S]*?at "natives ready"/, `${job}: waits for acq-other before natives ready`);
      const readyAt = body.indexOf(`at "natives ready"`);
      assert.ok(other.index >= 0 && readyAt > other.index, `${job}: natives are waited for after start-natives`);
      for (const m of body.matchAll(/native\.ts (?:path|file) ([a-z-]+) linux-x64/g)) {
        assert.ok(m.index! > readyAt, `${job}: ${m[0]} is read only once the natives are ready`);
      }
      continue;
    }
    if (prefetchesToken.has(job)) {
      const mainStepIdx = body.indexOf("id: token\n");
      const mainBody = body.slice(mainStepIdx);
      const startNatives = /id: start-natives\n[\s\S]*?nohup setsid env -u GITHUB_ENV -u PION_TOKEN bash -c '[\s\S]*?node scripts\/native\.ts fetch-many ([^'\n]+)\n/.exec(body);
      assert.ok(startNatives, `${job}: start-natives runs detached fetch-many without GITHUB_ENV or PION_TOKEN`);
      assert.doesNotMatch(startNatives[0], /acquire-pipeline-natives\.sh|native\.ts ensure|\bpionc\b/, `${job}: start-natives never invokes acquire, ensure, or pionc`);
      assert.deepEqual(startNatives[1]!.trim().split(/\s+/).sort(), parts.map((p) => `${p}:linux-x64`).sort(), `${job}: start-natives prefetches the job's natives`);
      const pionCasIdx = body.indexOf("id: pion-cas\n");
      const tokensAt = body.indexOf("\n          gh_token=${GH_TOKEN:-} pion_token=${PION_TOKEN:-}\n          unset GH_TOKEN PION_TOKEN\n");
      assert.ok(startNatives.index < pionCasIdx && pionCasIdx < tokensAt && tokensAt < other.index, `${job}: start-natives runs before pion-cas and tokens are unset before fallback`);
      assert.match(body, /id: start-pnpm\n        run: \|\n[\s\S]*?nohup setsid env -u GITHUB_ENV -u GH_TOKEN -u PION_TOKEN bash -c '[\s\S]*?pnpm --dir station install[\s\S]*?pnpm --dir cloud install/, `${job}: start-pnpm runs detached without GITHUB_ENV or tokens`);
      assert.match(body, /if: always\(\) && \(steps\.start-natives\.outcome == 'success' \|\| steps\.start-pnpm\.outcome == 'success' \|\| steps\.start-stdio-compile\.outcome == 'success'\) && steps\.token\.outcome != 'success'/, `${job}: always() cleans up detached natives, pnpm, and core compile`);
      assert.match(body, /for prefix in prefetch-other pnpm-bg pnpm-cloud-bg core-compile;/, `${job}: always() stops prefetch-other`);
      assert.match(body, /trap '[^']*stop_bg prefetch-other;/, `${job}: EXIT trap stops prefetch-other`);
      assert.doesNotMatch(mainBody, /fb241_pion_bridge_src|p_fb241_bridge/, `${job}: consumes prebuilt fb241_pion_bridge instead of compiling it`);
      assert.match(mainBody, /FB241_PION_BRIDGE_BIN="\$fb241_bridge"/, `${job}: passes downloaded fb241_pion_bridge`);
      assert.match(mainBody, /wait_bg pnpm-bg "station pnpm install"/, `${job}: waits for station pnpm install`);
      assert.match(mainBody, /wait_bg pnpm-cloud-bg "cloud pnpm install"/, `${job}: waits for cloud pnpm install`);
      assert.doesNotMatch(mainBody, /^\s*export GIT_CONFIG/m, `${job}: no git credentials exported in the step's shell`);
      const uses = [...mainBody.matchAll(/\$\{?(?:GH|PION)_TOKEN\b/g)].map((m) => mainBody.slice(mainBody.lastIndexOf("\n", m.index!) + 1, mainBody.indexOf("\n", m.index!)).trim());
      assert.deepEqual(
        uses,
        ["gh_token=${GH_TOKEN:-} pion_token=${PION_TOKEN:-}", "gh_token=${GH_TOKEN:-} pion_token=${PION_TOKEN:-}"],
        `${job}: the tokens are read once`,
      );
      const readyAt = body.indexOf(`at "natives ready"`);
      assert.ok(readyAt > other.index, `${job}: natives are waited for before natives ready`);
      for (const m of body.matchAll(/native\.ts (?:path|file) ([a-z-]+) linux-x64/g)) {
        assert.ok(m.index! > readyAt, `${job}: ${m[0]} is read only once the natives are ready`);
      }
      continue;
    }
    // (the natives' subshell alone gets PION_TOKEN, and only where it may build a CLI or launcher from Pion)
    assert.equal(Boolean(other[2]), parts.includes("cli") || parts.includes("launcher"), `${job}: PION_TOKEN goes to its natives only for a CLI or launcher`);
    // The step's tokens are taken into unexported variables before anything starts, and handed on by name alone.
    const expectedTokenLine = hasPionToken.has(job)
      ? "\n          gh_token=${GH_TOKEN:-} pion_token=${PION_TOKEN:-}\n          unset GH_TOKEN PION_TOKEN\n"
      : "\n          gh_token=${GH_TOKEN:-}\n          unset GH_TOKEN\n";
    const tokensAt = body.indexOf(expectedTokenLine);
    assert.ok(tokensAt >= 0 && tokensAt < other.index, `${job}: unset tokens before anything starts`);
    if (buildsHost.has(job)) {
      const startShell = /id: start-shell\n[\s\S]*?nohup setsid env -u GITHUB_ENV bash -c '[\s\S]*?acquire-shell-station\.sh linux-x64 70/.exec(body);
      assert.ok(startShell, `${job}: start-shell runs detached with GITHUB_ENV unset`);
      assert.ok(startShell.index < tokensAt, `${job}: start-shell starts before the main step`);
      const startNatives = /id: start-natives\n[\s\S]*?nohup setsid env -u GITHUB_ENV -u PION_TOKEN bash -c '[\s\S]*?node scripts\/native\.ts fetch-many ([^'\n]+)\n/.exec(body);
      assert.ok(startNatives, `${job}: start-natives runs detached fetch-many without GITHUB_ENV or PION_TOKEN`);
      assert.doesNotMatch(startNatives[0], /acquire-pipeline-natives\.sh|native\.ts ensure|\bpionc\b/, `${job}: start-natives never invokes acquire, ensure, or pionc`);
      assert.deepEqual(startNatives[1]!.trim().split(/\s+/).sort(), parts.map((p) => `${p}:linux-x64`).sort(), `${job}: start-natives prefetches the job's non-link natives`);
      const pionCasIdx = body.indexOf("id: pion-cas\n");
      assert.ok(startNatives.index > startShell.index && startNatives.index < pionCasIdx && pionCasIdx < tokensAt, `${job}: start-natives runs before pion-cas and toolchain restores`);
      assert.match(body, /if: always\(\) && \(steps\.start-shell\.outcome == 'success' \|\| steps\.start-natives\.outcome == 'success'/, `${job}: always() cleans up detached shell-station and natives prefetch`);
      assert.match(body, /trap '[^']*stop_bg prefetch-other;/, `${job}: EXIT trap stops prefetch-other`);
    } else {
      assert.doesNotMatch(body, /acquire-shell-station\.sh|shell-station:linux-x64/, `${job}: consumes shared host binary instead of shell-station`);
    }
    if (job === "station-host") {
      const startPnpm = /id: start-pnpm\n        run: \|\n[\s\S]*?nohup setsid env -u GITHUB_ENV -u GH_TOKEN -u PION_TOKEN bash -c '\n[\s\S]*?pnpm --dir station install/.exec(body);
      assert.ok(startPnpm, `${job}: start-pnpm runs detached without GITHUB_ENV or tokens`);
      assert.ok(startPnpm.index < tokensAt, `${job}: start-pnpm starts before the main step`);
      assert.match(body, /if: always\(\) && \(steps\.start-shell\.outcome == 'success' \|\| steps\.start-natives\.outcome == 'success' \|\| steps\.start-pnpm\.outcome == 'success'\)/, `${job}: always() cleans up detached pnpm install`);
      assert.doesNotMatch(body.slice(body.indexOf("id: host\n"), tokensAt), /pnpm --dir /, `${job}: main step starts no pnpm before unsetting tokens`);
    } else {
      const pnpmAt = body.search(/pnpm --dir /);
      assert.ok(pnpmAt < 0 || pnpmAt > tokensAt, `${job}: pnpm starts after the tokens are unset`);
    }
    assert.doesNotMatch(body, /^\s*export GIT_CONFIG/m, `${job}: no git credentials exported in the step's shell`);
    const uses = [...body.matchAll(/\$\{?(?:GH|PION)_TOKEN\b/g)].map((m) => body.slice(body.lastIndexOf("\n", m.index!) + 1, body.indexOf("\n", m.index!)).trim());
    assert.deepEqual(
      uses,
      hasPionToken.has(job)
        ? ["gh_token=${GH_TOKEN:-} pion_token=${PION_TOKEN:-}", "gh_token=${GH_TOKEN:-} pion_token=${PION_TOKEN:-}"]
        : ["gh_token=${GH_TOKEN:-}"],
      `${job}: the tokens are read once`,
    );
    for (const m of body.matchAll(/(?:^|[\s(])pionc (?:build|run|test|fmt)(?: --?[\w-]+(?: [\w-]+)?)* pion\//gm)) {
      const line = body.slice(body.lastIndexOf("\n", m.index!) + 1, body.indexOf("\n", m.index!));
      // (or the function or subshell it runs in exports them for itself)
      const scope = body.slice(Math.max(0, body.lastIndexOf("() {\n", m.index!), body.lastIndexOf("(\n", m.index!)), m.index!);
      assert.ok(/\benv (?:\S+ )*\$\{git_auth\[@\]\+"\$\{git_auth\[@\]\}"\} pionc\b/.test(line) || /\[ "\$\{#git_auth\[@\]\}" -eq 0 \] \|\| export "\$\{git_auth\[@\]\}"/.test(scope),
        `${job}: ${line.trim()} is given the git credentials`);
    }
    // Only Pion builds get the git credentials: no Node suite, whether given them on its line or in an exporting scope.
    for (const m of body.matchAll(/\benv (?:\S+ )*\$\{git_auth\[@\]\+"\$\{git_auth\[@\]\}"\} /g)) {
      let end = m.index!;
      do end = body.indexOf("\n", end + 1); while (end > 0 && body[end - 1] === "\\");
      const command = body.slice(m.index!, end);
      assert.doesNotMatch(command, /(?:^|\s)node /, `${job}: ${command.trim()} gives the git credentials to Node`);
      assert.match(command, /\bpionc (?:build|run|test|fmt) |build-e2e-stdio\.sh/, `${job}: ${command.trim()} gives them to a Pion build`);
    }
    for (const m of body.matchAll(/\[ "\$\{#git_auth\[@\]\}" -eq 0 \] \|\| export "\$\{git_auth\[@\]\}"\n/g)) {
      const indent = body.slice(body.lastIndexOf("\n", m.index!) + 1, m.index!).length - 2;
      const close = new RegExp(`\\n {${indent}}[})]`).exec(body.slice(m.index!));
      assert.ok(close, `${job}: the scope exporting git_auth ends`);
      const scope = body.slice(m.index!, m.index! + close.index);
      assert.doesNotMatch(scope, /(?:^|\s)node /m, `${job}: a scope exporting git_auth runs Node`);
    }
    // Every reader of the natives waits for the subshell first.
    if (job === "station-host-sessions") {
      // (no `wait -n`: each lane says it ended on fd 9, the step's FIFO, which run_lanes reads)
      assert.doesNotMatch(body, /^[^#\n]*\bwait -n/m, `${job}: no wait -n`);
      assert.match(body, /\n\s+exec 9<>"\$lane_ev"\n[\s\S]*\) & p_other=\$!/, `${job}: fd 9 is open before p_other starts`);
      assert.match(body, /\n\s+other\)\n\s+wait "\$p_other" 2>\/dev\/null \|\| true; p_other=""\n\s+\[ "\$st" -eq 0 \] \|\| \{[^\n]+exit 1; \}\n\s+natives_ready\n\s+natives=ready\n/, `${job}: run_lanes takes the natives as p_other ends`);
      for (const lane of ["shards_lane", "suites_lane"]) {
        assert.match(body, new RegExp(`if \\[ "\\$natives" = ready \\] && [^\\n]+; then\\n\\s+[a-z_]+=1; ${lane} 9>&- & `), `${job}: ${lane} waits for the natives`);
      }
      // At most two compiles at once: p_other and hub_rig's build start it (or build_hub_rig and build_upkeep when
      // start-natives already prefetched everything), and each later one takes a free slot.
      assert.match(body, /if \[ -n "\$p_other" \]; then slots=\$\(\(slots \+ 1\)\); else natives=ready; fi\n\s+launch_slot bhr build_hub_rig; p_bhr=\$!; slots=\$\(\(slots \+ 1\)\)\n\s+if \[ "\$slots" -lt 2 \] && \[ -z "\$up" \]; then\n\s+up=building; launch_slot bup build_upkeep; p_bup=\$!; slots=\$\(\(slots \+ 1\)\)\n\s+fi\n/);
      for (const lane of ["launch_slot bup build_upkeep", "launch_slot mesh mesh_lane", "launch_slot contracts contracts_lane"]) {
        const at = body.indexOf(lane);
        assert.ok(at > 0, `${job}: ${lane}`);
        const head = body.slice(body.lastIndexOf("if ", at), at);
        assert.match(head, /^if \[ "\$slots" -lt 2 \] && /, `${job}: ${lane} only into a free slot`);
        assert.equal(body.split(lane).length, lane === "launch_slot bup build_upkeep" ? 3 : 2, `${job}: ${lane} starts in its expected place(s)`);
        assert.match(body.slice(at), /^launch_slot [a-z]+ [a-z_]+; p_[a-z]+=\$!; slots=\$\(\(slots \+ 1\)\)\n/, `${job}: ${lane} counts its slot`);
      }
    } else if (buildsHost.has(job)) {
      assert.match(body, /\n\s+wait "\$p_other" \|\| \{ p_other=""; cat "\$RUNNER_TEMP\/prefetch-other\.log" "\$RUNNER_TEMP\/acq-other\.log" "\$RUNNER_TEMP\/natives-other\.log" 2>\/dev\/null; exit 1; \}\n\s+p_other=""\n\s+at "natives ready"\n/, `${job}: waits for p_other before the natives are read`);
    } else {
      assert.match(body, /\n\s+wait "\$p_other" \|\| \{ p_other=""; cat "\$RUNNER_TEMP\/acq-other\.log" "\$RUNNER_TEMP\/natives-other\.log" 2>\/dev\/null; exit 1; \}\n\s+p_other=""\n\s+at "natives ready"\n/, `${job}: waits for p_other before the natives are read`);
    }
    assert.doesNotMatch(body, /cp -n "\$f" "\$STILLFAIL_NATIVE_INBOX\/"/, `${job}: no inbox merged before one ensure`);
    const otherAt = other.index;
    const readyAt = body.indexOf(`at "natives ready"`);
    if (buildsHost.has(job)) {
      assert.match(body, /\n\s+GH_TOKEN="\$gh_token" node scripts\/native\.ts ensure shell-station:linux-x64 > "\$RUNNER_TEMP\/natives-shell\.log" 2>&1 /, `${job}: shell-station alone before the build`);
      const firstBuild = body.search(/pionc build /);
      if (job === "station-host-sessions") {
        assert.ok(otherAt >= 0 && firstBuild > body.indexOf("id: start-natives\n") && otherAt > firstBuild, `${job}: prefetch starts before the build and miss fallback stays after pion-cas/toolchain`);
      } else {
        assert.ok(otherAt >= 0 && firstBuild > otherAt && readyAt > firstBuild, `${job}: the build starts beside the natives, before they are waited for`);
      }
    } else {
      assert.ok(otherAt >= 0 && readyAt > otherAt, `${job}: natives are waited for after p_other starts`);
    }
    for (const m of body.matchAll(/native\.ts (?:path|file) ([a-z-]+) linux-x64/g)) {
      if (m[1] === "shell-station") continue;
      if (job === "station-host-sessions") {
        assert.ok(m.index! > readyAt && m.index! < otherAt, `${job}: ${m[0]} is inside natives_ready, called only once prefetched or p_other ends`);
      } else {
        assert.ok(m.index! > readyAt, `${job}: ${m[0]} is read only once the natives are ready`);
      }
    }
  }
});

// station-host-sessions' run_lanes, as the workflow has it, over stub lanes each held until the test lets it end: the
// three ways its natives and its two builds can end, and each of them failing. Nothing waits on a clock: a stub says it
// started on a FIFO and ends when released on its own; the natives and the builds are released in the order a case
// names, each only once some lane started after the one released before it (run_lanes took that end in), everything
// else as soon as it starts.
test("pion-station-main station-host-sessions run_lanes holds two compiles at most and starts nothing a failure stopped", { skip: process.platform === "win32" }, async () => {
  const mainPion = readFileSync(join(root, ".github/workflows/pion-station-main.yml"), "utf8");
  const start = mainPion.indexOf("\n  station-host-sessions:\n");
  const body = mainPion.slice(start, mainPion.indexOf("\n  station-host-portable:\n", start));
  const lanes = /\n {10}# >>> run_lanes[^\n]*\n((?: {10}.*\n)+?) {10}# <<< run_lanes\n {10}run_lanes\n/.exec(body);
  assert.ok(lanes, "station-host-sessions defines run_lanes between its marks and runs it");
  const fn = lanes[1]!.replace(/^ {10}/gm, "");
  const SLOTS = new Set(["other", "bhr", "bup", "mesh", "contracts"]);
  // order: the natives and builds released in that order; fail: lanes ending 1 (a function's return); exit: lanes
  // whose function calls exit 1; early: the natives' subshell ended (and said so on fd 9) before run_lanes began;
  // prefetched: start-natives already fetched every archive before run_lanes, so p_other is empty;
  // bhrBeforePid: hold bhr inside launch_slot's inner subshell before it writes $D/pids until other fails.
  type Case = { order: string[]; fail?: string[]; exit?: string[]; early?: boolean; prefetched?: boolean; bhrBeforePid?: boolean };
  const run = async ({ order, fail = [], exit = [], early = false, prefetched = false, bhrBeforePid = false }: Case) => {
    const dir = mkdtempSync(join(tmpdir(), "run-lanes-"));
    try {
      const end = (n: string) => (exit.includes(n) ? "; exit 1" : "");
      const rc = (n: string) => (fail.includes(n) ? 1 : 0);
      const script = `set -euo pipefail
D=${JSON.stringify(dir)}
LOG="$D/log"
RUNNER_TEMP="$D"
mkfifo "$D/ev" "$D/lanes"${bhrBeforePid ? ` "$D/bhr-pre-pid" "$D/bhr-go"` : ""}
for n in other bhr bup mesh contracts shards suites; do mkfifo "$D/rel-$n"; done
exec 9<>"$D/lanes"
controller() {
  local order=(${order.join(" ")}) pending=() rest=() n p progressed armed=1
  exec 3<>"$D/ev"
  while read -r n <&3; do
    pending+=("$n")
    armed=1
    progressed=1
    while [ "$progressed" = 1 ]; do
      progressed=0
      rest=()
      for p in \${pending[@]+"\${pending[@]}"}; do
        case " other bhr bup " in
          *" $p "*)
            if [ "$armed" = 1 ] && [ "\${#order[@]}" -gt 0 ] && [ "\${order[0]}" = "$p" ]; then
              echo go > "$D/rel-$p"; order=("\${order[@]:1}"); progressed=1; armed=0
            else
              rest+=("$p")
            fi ;;
          *) echo go > "$D/rel-$p"; progressed=1 ;;
        esac
      done
      pending=(\${rest[@]+"\${rest[@]}"})
    done
  done
}
controller 9>&- & ctl=$!
p_shell="" p_other="" p_bhr="" p_bup="" p_mesh="" p_shards="" p_contracts="" p_up=""
trap 'pids=""; [ -f "$D/pids" ] && pids=$(tr "\\n" " " < "$D/pids"); kill $ctl \${p_other:-} \${p_bhr:-} \${p_bup:-} \${p_mesh:-} \${p_shards:-} \${p_contracts:-} \${p_up:-} $pids 2>/dev/null || true' EXIT
at() { :; }
stub() {${bhrBeforePid ? ` if [ "$1" = "bhr" ]; then echo ready > "$D/bhr-pre-pid"; read -r _ < "$D/bhr-go"; fi;` : ""} echo "$BASHPID" >> "$D/pids"; echo "start $1" >> "$LOG"; echo "$1" > "$D/ev"; read -r _ < "$D/rel-$1"; echo "end $1" >> "$LOG"; return "$2"; }
build_hub_rig() { stub bhr ${rc("bhr")}${end("bhr")}; }
build_upkeep() { stub bup ${rc("bup")}${end("bup")}; }
mesh_lane() { stub mesh 0; }
contracts_lane() { stub contracts 0; }
shards_lane() { stub shards 0; }
suites_lane() { stub suites 0; }
natives_ready() { echo natives >> "$LOG"; }
${prefetched ? `natives_ready; p_other=""` : early ? `( set +e; ( exit ${rc("other")} ) 9>&-; st=$?; echo "start other" >> "$LOG"; echo "end other" >> "$LOG"; printf 'other %d\\n' "$st" >&9; exit "$st" ) & p_other=$!
wait "$p_other" || true` : `( set +e; ( ${bhrBeforePid ? `read -r _ < "$D/bhr-pre-pid"; ` : ""}stub other ${rc("other")} ) 9>&-; st=$?; printf 'other %d\\n' "$st" >&9; exit "$st" ) & p_other=$!`}
${fn}eval "orig_$(declare -f launch_slot)"
launch_slot() { echo "launch $1 $slots" >> "$LOG"; orig_launch_slot "$@"; }
run_lanes
echo "rc $rc" >> "$LOG"
`;
      const r = await spawnAsync("bash", ["-c", script], { timeout: 60_000, killGroup: true });
      let events: string[] = [];
      try {
        events = readFileSync(join(dir, "log"), "utf8").trim().split("\n");
      } catch {}
      return { status: r.status, events, stderr: r.stderr ?? "" };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const ok = (seen: Set<string>, status: number | null, said: string) => { assert.equal(status, 0); assert.equal(said, "rc 0"); };
  const cases: [Case, (seen: Set<string>, status: number | null, said: string) => void][] = [
    [{ order: ["other", "bhr", "bup"] }, ok],
    [{ order: ["bhr", "other", "bup"] }, ok],
    [{ order: ["bhr", "bup", "other"] }, ok],
    [{ order: ["other", "bup", "bhr"] }, ok],
    [{ order: ["bhr", "bup"], early: true }, ok],
    [{ order: ["other", "bhr", "bup"], fail: ["bhr"] }, (seen, status, said) => { assert.equal(said, "rc 1"); assert.ok(!seen.has("start shards") && seen.has("start mesh") && seen.has("start suites")); }],
    [{ order: ["other", "bhr", "bup"], fail: ["bup"] }, (seen, status, said) => { assert.equal(said, "rc 1"); assert.ok(!seen.has("start contracts") && !seen.has("start suites") && seen.has("start shards")); }],
    [{ order: ["other", "bhr", "bup"], exit: ["bup"] }, (seen, status, said) => { assert.equal(said, "rc 1"); assert.ok(!seen.has("start contracts") && !seen.has("start suites") && seen.has("start shards")); }],
    [{ order: ["other", "bhr", "bup"], fail: ["other"] }, (seen, status) => { assert.equal(status, 1); assert.ok(!seen.has("start shards") && !seen.has("start suites")); }],
    [{ order: ["other", "bhr", "bup"], fail: ["other"], bhrBeforePid: true }, (seen, status) => { assert.equal(status, 1); assert.ok(!seen.has("start bhr") && !seen.has("start shards") && !seen.has("start suites")); }],
    [{ order: ["bhr", "bup"], prefetched: true }, ok],
    [{ order: ["bup", "bhr"], prefetched: true }, ok],
    [{ order: ["bhr", "bup"], prefetched: true, fail: ["bup"] }, (seen, _status, said) => { assert.equal(said, "rc 1"); assert.ok(!seen.has("start contracts") && !seen.has("start suites") && seen.has("start shards")); }],
  ];
  for (const [c, check] of cases) {
    const name = `${c.prefetched ? "prefetched, " : c.early ? "natives first, " : ""}${c.bhrBeforePid ? "bhr before pid, " : ""}${c.order.join("->")}${c.fail?.length ? `, ${c.fail.join(" ")} failing` : ""}${c.exit?.length ? `, ${c.exit.join(" ")} exiting 1` : ""}`;
    const { status, events, stderr } = await run(c);
    const said = `${name} (status ${status}; ${events.join(", ")}; stderr: ${stderr.trim()})`;
    const live = new Set<string>();
    const seen = new Set<string>();
    let peak = 0;
    for (const e of events) {
      const [what, lane, slots] = e.split(" ");
      // (what run_lanes counted running as it took a slot: one free, whatever ended unread)
      if (what === "launch") assert.ok(Number(slots) <= 1, `${lane} launched with ${slots} slots taken: ${said}`);
      if (what === "start") {
        if (SLOTS.has(lane!)) live.add(lane!);
        peak = Math.max(peak, live.size);
        const needs: Record<string, string[]> = { mesh: ["end bhr"], contracts: ["end bup"], shards: ["natives", "end bhr"], suites: ["natives", "end bup"] };
        for (const need of needs[lane!] ?? []) assert.ok(seen.has(need), `${lane} started before ${need}: ${said}`);
      } else if (what === "end") {
        live.delete(lane!);
      }
      seen.add(e);
    }
    assert.ok(peak <= 2, `${peak} compiles at once: ${said}`);
    if (!c.fail?.length && !c.exit?.length) {
      for (const lane of ["mesh", "contracts", "shards", "suites"]) assert.ok(seen.has(`end ${lane}`), `${lane} ran: ${said}`);
    }
    try {
      check(seen, status, events.find((e) => e.startsWith("rc ")) ?? "");
    } catch (e) {
      throw new Error(`${said}: ${(e as Error).message}`);
    }
  }
});

test("native.ts fetch-many validates the batch, lists once and finishes after a miss", async t => {
  const cache = mkdtempSync(join(tmpdir(), "fetch-many-"));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const trace = join(cache, "git.jsonl");
  const run = (...args: string[]) => spawnAsync(process.execPath, ["scripts/native.ts", "fetch-many", ...args], {
    cwd: root,
    env: { ...process.env, STILLFAIL_NATIVE_CACHE: cache, STILLFAIL_NATIVE: "offline", GIT_TRACE2_EVENT: trace },
  });
  const listed = rootTree();
  const specs = ["mesh:linux-x64", "mesh:linux-arm64"];
  const paths = specs.map(spec => {
    const [part, target] = pair(spec.split(":"));
    const dir = join(cache, part, target + "-" + key(part, target, (paths) => inputsIn(listed, paths)!));
    mkdirSync(dir, { recursive: true });
    for (const file of filesOf(part, target)) writeFileSync(join(dir, file), "cached");
    writeFileSync(join(dir, "manifest.json"), "{}");
    return dir;
  });
  const invalid = [[], ["mesh"], ["mesh:linux-x64:extra"], ["mesh:bad"], ["bad:linux-x64"], [specs[0]!, "mesh:"]];
  await runCases(invalid.map((args, i) => async () => {
    const log = join(cache, `invalid-${i}.jsonl`);
    await assert.rejects(exec(process.execPath, ["scripts/native.ts", "fetch-many", ...args], {
      cwd: root, env: { ...process.env, STILLFAIL_NATIVE_CACHE: cache, STILLFAIL_NATIVE: "offline", GIT_TRACE2_EVENT: log },
    }), (error: Error & { code: number; stderr: string; stdout: string }) => {
      assert.equal(error.code, 1);
      if (i === invalid.length - 1) assert.equal(error.stdout, "");
      else assert.ok(error.stderr);
      return true;
    });
    assert.ok(!existsSync(log), "reject invalid specs before computing any key");
  }));
  assert.ok(!existsSync(trace), "reject invalid specs before computing any key");
  const hit = await run(...specs);
  assert.equal(hit.status, 0, hit.stderr);
  assert.deepEqual(hit.stdout.trim().split("\n"), paths);
  const listings = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(e => e.event === "start" && (e.argv[1] === "ls-files" || e.argv[1] === "diff-files")).map(e => e.argv.slice(1));
  assert.deepEqual(listings, [
    ["ls-files", "-s", "-z"],
    ["diff-files", "--name-only", "-z"],
    ["ls-files", "-o", "--exclude-standard", "-z"],
  ]);
  const miss = await run("runner:linux-x64", ...specs, "runner:linux-x64");
  assert.equal(miss.status, 1);
  assert.match(miss.stderr, /runner:linux-x64: .*is not prebuilt/);
  assert.match(miss.stderr, /could not fetch 1 of 3/);
  assert.equal(miss.stdout, hit.stdout);
});

test("main-natives-linux.yml plan partitions every --linux and --mac part without drops or duplicates", async () => {
  const yml = readFileSync(join(root, ".github/workflows/main-natives-linux.yml"), "utf8");
  const scriptMatch = /      - id: plan\n        env:\n          GH_TOKEN: \$\{\{ github\.token \}\}\n        run: \|\n((?:          .*\n|\n)+?)\n  publish:/.exec(yml);
  assert.ok(scriptMatch, "extracts plan bash script from main-natives-linux.yml");
  const planScript = scriptMatch[1]!
    .replace(/^          /gm, "")
    .replace(/\$\{\{ vars\.MINI1 \}\}/g, "on");
  const expected = [
    ...defaults(false, false, true),
    ...defaults(false, true, false),
  ].map(([p, t]) => `${p}:${t}`);
  assert.ok(expected.length >= 36, `expected >= 36 parts, got ${expected.length}`);

  const runPlan = async (missingStdout: string, eventName: string, ghStub = "") => {
    const tmp = mkdtempSync(join(tmpdir(), "mn-plan-"));
    try {
      const bin = join(tmp, "bin");
      mkdirSync(bin);
      writeFileSync(join(tmp, "missing.txt"), missingStdout);
      writeFileSync(join(bin, "node"), `#!/bin/sh\ncat "${join(tmp, "missing.txt")}"\n`);
      chmodSync(join(bin, "node"), 0o755);
      writeFileSync(join(bin, "gh"), `#!/bin/sh\n${ghStub || "exit 1"}\n`);
      chmodSync(join(bin, "gh"), 0o755);
      const outPath = join(tmp, "github_output");
      writeFileSync(outPath, "");
      const res = await spawnAsync("bash", ["-c", planScript], {
        cwd: root,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_OUTPUT: outPath,
          GITHUB_EVENT_NAME: eventName,
          GITHUB_REPOSITORY: "AFK-surf/monoid",
          GITHUB_SHA: "deadbeef",
        },
      });
      assert.equal(res.status, 0, res.stderr + res.stdout);
      const out: Record<string, string> = {};
      for (const line of readFileSync(outPath, "utf8").split("\n")) {
        const eq = line.indexOf("=");
        if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
      }
      return out;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };

  // Full --linux --mac set on workflow_dispatch: 100% covered, 0 dropped, 0 duplicated, wait-shell labels preserved.
  const full = await runPlan(expected.join("\n") + "\n", "workflow_dispatch");
  const s1 = JSON.parse(full.matrix!).include as Array<{ parts: string; label: string }>;
  const s2 = JSON.parse(full.readers_matrix!).include as Array<{ parts: string; label: string; target: string; cas_slot: string }>;
  const labels1 = new Set(s1.map((e) => e.label));
  for (const req of ["linux-x64 · other", "linux-arm64 · other", "win32-x64 · other", "win32-arm64 · other"]) {
    assert.ok(labels1.has(req), `stage-1 missing wait-shell label ${req}`);
  }
  const labels2 = new Set(s2.map((e) => e.label));
  for (const req of ["linux-x64 · readers", "linux-arm64 · readers", "win32-x64 · readers", "win32-arm64 · readers"]) {
    assert.ok(labels2.has(req), `readers missing label ${req}`);
  }
  const planned = [
    ...s1.flatMap((e) => e.parts.split(/\s+/)),
    ...s2.flatMap((e) => e.parts.split(/\s+/)),
    ...(full.missing_mac_list ? full.missing_mac_list.split(/\s+/) : []),
    ...(full.missing_mac_reader_list ? full.missing_mac_reader_list.split(/\s+/) : []),
    ...(full.missing_mac_station_pion_list ? full.missing_mac_station_pion_list.split(/\s+/) : []),
  ].filter(Boolean);
  assert.equal(planned.length, expected.length, "no duplicate specs across planned buckets");
  assert.deepEqual([...planned].sort(), [...expected].sort());
  assert.equal(full.mac_runner, '["self-hosted","quick"]');

  // Empty missing list emits valid empty outputs.
  const empty = await runPlan("", "workflow_dispatch");
  assert.equal(empty.matrix, '{"include":[]}');
  assert.equal(empty.readers_matrix, '{"include":[]}');
  assert.equal(empty.missing_mac_list, "");
  assert.equal(empty.missing_mac_station_pion_list, "");

  const readers = (matrix: string) => (JSON.parse(matrix).include as { parts: string }[]).map(e => e.parts);
  const mixed = await runPlan("runner:linux-x64\nstation-pion:linux-x64\npion-reader:win32-x64\n", "workflow_dispatch");
  assert.deepEqual(readers(mixed.matrix!), ["runner:linux-x64"]);
  assert.deepEqual(readers(mixed.readers_matrix!), ["station-pion:linux-x64", "pion-reader:win32-x64"]);

  const pipeline = (status: string, plan: string) => String.raw`case "$2" in
      *main-natives-linux.yml/runs*) echo 1 ;;
      *pipeline.yml/runs?head_sha=deadbeef\&event=schedule\&per_page=1) echo "${status ? `999 ${status}` : " "}" ;;
      */999/jobs?per_page=20) echo "${plan}" ;;
    esac`;
  const missing = "station-pion:linux-x64\nstation-pion:darwin-arm64\n";
  for (const [event, stub] of [
    ["push", pipeline("in_progress", "in_progress ")],
    ["schedule", pipeline("in_progress", "completed success")],
  ] as const) {
    const skipped = await runPlan(missing, event, stub);
    assert.equal(skipped.matrix, '{"include":[]}');
    assert.equal(skipped.readers_matrix, '{"include":[]}');
    assert.equal(skipped.missing_mac_station_pion_list, "");
  }

  // A queued run must not claim the publish even if its jobs endpoint returns an old success.
  for (const [event, stub] of [
    ["push", pipeline("completed", "completed success")],
    ["schedule", pipeline("completed", "completed success")],
    ["schedule", pipeline("queued", "completed success")],
    ["push", pipeline("queued", "completed success")],
    ["push", pipeline("", "")],
    ["push", pipeline("in_progress", "queued ")],
  ] as const) {
    const published = await runPlan(missing, event, stub);
    assert.deepEqual(readers(published.readers_matrix!), ["station-pion:linux-x64"]);
    assert.equal(published.missing_mac_station_pion_list, "station-pion:darwin-arm64");
  }

  // Schedule stops retrying once the same SHA already has >= 2 failed schedule runs (protects shared Mac runner).
  const cappedSchedule = await runPlan(
    "station-pion:darwin-arm64\n",
    "schedule",
    'case "$*" in *main-natives-linux.yml/runs*) echo "2" ;; *) exit 1 ;; esac',
  );
  assert.equal(cappedSchedule.matrix, '{"include":[]}');
  assert.equal(cappedSchedule.readers_matrix, '{"include":[]}');
  assert.equal(cappedSchedule.missing_mac_station_pion_list, "");
  assert.match(yml, /schedule:\n\s+- cron: "\*\/15 \* \* \* \*"/);
});

test("pion-tui.yml and pion-wasm-vm.yml do not double-trigger internal PRs on both push ** and pull_request", () => {
  for (const wf of ["pion-tui.yml", "pion-wasm-vm.yml"]) {
    const yml = readFileSync(join(root, ".github/workflows", wf), "utf8");
    assert.match(yml, /on:\n\s+push:\n\s+branches: \[main\]/, `${wf} should scope push to main when pull_request is present`);
    assert.match(yml, /\n  pull_request:\n/, `${wf} keeps pull_request coverage`);
  }
});

// pion-tui.yml checks the standalone `tui_host` and `monoid_app` against lockfiles of their own, so a change to any
// local package they reach (by `path`, or by `{ workspace = true }` through that package's workspace) must run it on
// the PR, before main's pipeline builds the TUI with `--locked`.
test("pion-tui.yml runs on and checks out every local package the TUI reaches", () => {
  const yml = readFileSync(join(root, ".github/workflows/pion-tui.yml"), "utf8");
  // Each line without its comment: a `#` outside a string to the line's end.
  const uncommented = (text: string) =>
    text.split("\n").map((line) => line.replace(/^((?:[^#"']|"[^"]*"|'[^']*')*)#.*$/, "$1")).join("\n");
  const section = (text: string, name: string) =>
    text.split(new RegExp(`^\\[${name.replace(".", "\\.")}\\]\\s*$`, "m"))[1]?.split(/^\s*\[/m)[0] ?? "";
  const manifest = (dir: string) => uncommented(readFileSync(join(root, dir, "pion.toml"), "utf8"));
  const pathOf = (line: string) => /\bpath\s*=\s*(?:"([^"]+)"|'([^']+)')/.exec(line)?.slice(1).find(Boolean);
  const workspaceOf = (dir: string) => {
    for (let up = dirname(dir); up !== "." && up.startsWith("pion"); up = dirname(up)) {
      try {
        if (/^\[workspace\]\s*$/m.test(manifest(up))) return up;
      } catch {}
    }
    return undefined;
  };
  const packages = new Set<string>();
  // The workspace manifests an inherited dependency is read from: changing one moves what the TUI locks.
  const workspaceManifests = new Set<string>();
  const visit = (dir: string) => {
    if (packages.has(dir)) return;
    packages.add(dir);
    for (const line of section(manifest(dir), "dependencies").split("\n")) {
      const path = pathOf(line);
      if (path) {
        visit(posix.normalize(posix.join(dir, path)));
        continue;
      }
      const inherited = /^\s*([\w-]+)\s*=.*\bworkspace\s*=\s*true/.exec(line)?.[1];
      if (!inherited) continue;
      const ws = workspaceOf(dir);
      assert.ok(ws, `${dir}: ${inherited} inherits from a workspace, but none encloses it`);
      workspaceManifests.add(`${ws}/pion.toml`);
      const entry = section(manifest(ws), "workspace.dependencies").split("\n").find((l) => new RegExp(`^\\s*${inherited}\\s*=`).test(l));
      assert.ok(entry, `${ws}: no [workspace.dependencies] entry for ${inherited} (${dir})`);
      const wsPath = pathOf(entry);
      if (wsPath) visit(posix.normalize(posix.join(ws, wsPath)));
    }
  };
  visit("pion/tui/packages/tui_host");
  visit("pion/tui/packages/monoid_app");
  assert.ok(packages.has("pion/client-core/packages/core_runtime"), "the walk reaches core_runtime");
  assert.ok(packages.has("pion/station/packages/sqlite_ffi"), "the walk follows workspace-inherited paths");
  assert.ok(workspaceManifests.has("pion/app/pion.toml"), "the walk notes the workspaces it inherits from");

  const listUnder = (head: RegExp) => {
    const found = head.exec(yml);
    assert.ok(found, `pion-tui.yml has ${head}`);
    const rest = yml.slice(found.index + found[0].length).split("\n").slice(1);
    const items: string[] = [];
    for (const line of rest) {
      const item = /^\s+-\s+"?([^"]+?)"?\s*$/.exec(line);
      if (item) items.push(item[1]!);
      else if (items.length || line.trim()) break;
    }
    return items;
  };
  const sparse = (() => {
    const block = /sparse-checkout: \|\n((?:\s{12}.+\n)+)/.exec(yml);
    assert.ok(block, "pion-tui.yml has a sparse checkout");
    return block[1]!.split("\n").map((l) => l.trim()).filter(Boolean);
  })();
  const triggers = {
    push: listUnder(/\n  push:\n    branches: \[main\]\n    paths:/),
    pull_request: listUnder(/\n  pull_request:\n    paths:/),
  };
  const globCovers = (glob: string, dir: string) =>
    glob.endsWith("/**") ? dir === glob.slice(0, -3) || dir.startsWith(glob.slice(0, -2)) : false;
  const sparseCovers = (entry: string, dir: string) => entry.endsWith("/") && `/${dir}/`.startsWith(entry);
  for (const dir of [...packages].sort()) {
    for (const [event, paths] of Object.entries(triggers)) {
      assert.ok(paths.some((g) => globCovers(g, dir)), `pion-tui.yml ${event}.paths misses ${dir}/**`);
    }
    assert.ok(sparse.some((e) => sparseCovers(e, dir)), `pion-tui.yml sparse-checkout misses /${dir}/`);
  }
  const fileCovered = (glob: string, file: string) =>
    glob === file || (glob.endsWith("/**") && file.startsWith(glob.slice(0, -2)));
  const sparseFileCovered = (entry: string, file: string) =>
    entry === `/${file}` || (entry.endsWith("/") && `/${file}`.startsWith(entry)) ||
    (entry === "/pion/**/pion.toml" && file.startsWith("pion/") && file.endsWith("/pion.toml"));
  for (const file of [...workspaceManifests].sort()) {
    for (const [event, paths] of Object.entries(triggers)) {
      assert.ok(paths.some((g) => fileCovered(g, file)), `pion-tui.yml ${event}.paths misses ${file}`);
    }
    assert.ok(sparse.some((e) => sparseFileCovered(e, file)), `pion-tui.yml sparse-checkout misses /${file}`);
  }
  assert.deepEqual(triggers.push, triggers.pull_request, "push and pull_request watch the same paths");
});

test("pipeline.yml plan separates Linux x64, Wasm, Android and cross targets and scopes branch natives to consumers", { skip: process.platform === "win32" }, async () => {
  const yml = readFileSync(join(root, ".github/workflows/pipeline.yml"), "utf8");
  const envVars: Record<string, string> = {};
  for (const m of yml.matchAll(/^ {2}(BRANCH_[A-Z0-9_]+): (.+)$/gm)) {
    envVars[m[1]!] = m[2]!.trim();
  }
  const planJobSh = readFileSync(join(root, "scripts/plan-job.sh"), "utf8");
  const scriptMatch = /# >>> natives\n([\s\S]+?)# <<< natives\n/.exec(planJobSh);
  assert.ok(scriptMatch, "extracts plan natives script from scripts/plan-job.sh");
  const script = scriptMatch[1]!;

  const allLinux = defaults(false, false, true).map(([p, t]) => `${p}:${t}`);
  const allMac = defaults(false, true, false).map(([p, t]) => `${p}:${t}`);
  const allParts = [...allLinux, ...allMac];
  const sharedTmp = mkdtempSync(join(tmpdir(), "pipe-natives-plan-"));
  const sharedBin = join(sharedTmp, "bin");
  mkdirSync(sharedBin);
  // Fast pure-shell stub for `node scripts/native.ts missing <args...>` matching missingWanted(args) against allParts.
  writeFileSync(join(sharedBin, "node"), `#!/bin/sh
if [ "\${1:-}" = "scripts/native.ts" ] && [ "\${2:-}" = "missing" ]; then
  shift 2
  seen=" "
  emit() {
    case "$seen" in *" $1 "*) ;; *) seen="$seen$1 "; printf '%s\\n' "$1" ;; esac
  }
  for a in "$@"; do
    case "$a" in
      --linux) for p in ${allLinux.join(" ")}; do emit "$p"; done ;;
      --mac) for p in ${allMac.join(" ")}; do emit "$p"; done ;;
      *) case " ${allParts.join(" ")} " in *" $a "*) emit "$a" ;; esac ;; # (missing names no part made of Rust)
    esac
  done
  exit 0
fi
exec "${process.execPath}" "$@"
`);
  chmodSync(join(sharedBin, "node"), 0o755);

  let runIdx = 0;
  const runNativesPlan = async (ref: string, planFlags: Record<string, string>, event = "push") => {
    const tmp = join(sharedTmp, `r${++runIdx}`);
    mkdirSync(tmp);
    const planText = Object.entries(planFlags).map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
    writeFileSync(join(tmp, "plan"), planText);
    const outPath = join(tmp, "github_output");
    writeFileSync(outPath, "");
    await exec("bash", ["-euo", "pipefail", "-c", script], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        MAC_DESKTOP_BUILD: "false",
        MINI1: "on",
        ...envVars,
        PATH: `${sharedBin}:${process.env.PATH}`,
        RUNNER_TEMP: tmp,
        GITHUB_OUTPUT: outPath,
        GITHUB_REF: ref,
        GITHUB_EVENT_NAME: event,
      },
    });
    const out: Record<string, string> = {};
    for (const line of readFileSync(outPath, "utf8").split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
    }
    return out;
  };
  try {

  const stationFlags = { station: "true", station_host_macos: "true", station_windows_test: "true" };
  const [mainOut, pr, empty] = await Promise.all([
    runNativesPlan("refs/heads/main", {}),
    runNativesPlan("refs/pull/42/merge", stationFlags, "pull_request"),
    runNativesPlan("refs/pull/42/merge", {}, "pull_request"),
  ]);
  const [queue, fromHost, dispatch, smoke] = await Promise.all([
    runNativesPlan("refs/heads/gh-readonly-queue/main/pr-42", stationFlags, "merge_group"),
    runNativesPlan("refs/heads/gh-readonly-queue/main/pr-42",
    { station: "true", station_host_macos_build: "true" }, "merge_group"),
    runNativesPlan("refs/heads/topic",
    { station: "true", station_host_macos_build: "true" }, "workflow_dispatch"),
    runNativesPlan("refs/heads/gh-readonly-queue/main/pr-42",
    { release_smoke: "true", station_host_macos_build: "true" }, "merge_group"),
  ]);
  const [quietBranch, macHostBranch, stationAndHost, winTestBranch, smokeBranch] = await Promise.all([
    runNativesPlan("refs/heads/feat/ui-only", {
      station: "false",
      station_windows_test: "false",
      release_smoke: "false",
      mac_build_macos: "false",
      check_mac: "false",
      station_host_macos: "false",
    }),
    runNativesPlan("refs/heads/feat/host-test", {
      station: "false",
      station_windows_test: "false",
      release_smoke: "false",
      mac_build_macos: "false",
      check_mac: "false",
      station_host_macos: "true",
      station_host_macos_sessions: "true",
    }),
    runNativesPlan("refs/heads/feat/station-host", { station: "true", station_host_macos: "true" }),
    runNativesPlan("refs/heads/feat/win-host-test", {
      station: "false",
      station_windows_test: "true",
      release_smoke: "false",
      mac_build_macos: "false",
      check_mac: "false",
      station_host_macos: "false",
    }),
    runNativesPlan("refs/heads/feat/ci-smoke", {
      station: "false",
      station_windows_test: "false",
      release_smoke: "true",
      mac_build_macos: "false",
      check_mac: "false",
      station_host_macos: "false",
    }),
  ]);
  // Every missing part goes to exactly one build.
  const host1 = JSON.parse(mainOut.linux_host_matrix!).include as Array<{ target: string; parts: string }>;
  const host2 = JSON.parse(mainOut.linux_host_readers_matrix!).include as Array<{ target: string; parts: string }>;
  const cross1 = JSON.parse(mainOut.linux_matrix!).include as Array<{ target: string; parts: string }>;
  assert.ok(host1.length > 0 && host1.every((e) => e.target === "linux-x64"), JSON.stringify(host1));
  // On main linux-x64's readers build beside its other parts.
  assert.deepEqual(host2, []);
  assert.ok(cross1.length > 0 && cross1.every((e) => ["linux-arm64", "win32-x64", "win32-arm64"].includes(e.target)), JSON.stringify(cross1));
  const mainPlanned = [
    ...host1.flatMap((e) => e.parts.split(/\s+/)),
    ...cross1.flatMap((e) => e.parts.split(/\s+/)),
    ...(mainOut.missing_mac_list ? mainOut.missing_mac_list.split(/\s+/) : []),
    ...(mainOut.missing_mac_reader_list ? mainOut.missing_mac_reader_list.split(/\s+/) : []),
    ...(mainOut.missing_mac_station_pion_list ? mainOut.missing_mac_station_pion_list.split(/\s+/) : []),
  ].filter(Boolean);
  assert.equal(mainPlanned.length, allParts.length, "no duplicate specs on main");
  assert.deepEqual([...mainPlanned].sort(), [...allParts].sort());

  for (const key of ["mac", "mac_reader", "mac_station_pion", "mac_main"]) {
    assert.equal(pr[`missing_${key}_list`], "", key);
  }
  assert.doesNotMatch(pr.branch_manifests!, /win32|mac|ios|android/);
  // Nothing a PR plans is made of Rust.
  assert.doesNotMatch(pr.linux_host_matrix!, /(shell|mesh|rescue|screen|archive-rs|iroh-wasm)[a-z-]*:/);
  assert.match(pr.linux_host_matrix!, /station-pion:linux-x64/);
  assert.equal(pr.linux_matrix, '{"include":[]}');
  assert.equal(empty.linux_matrix, '{"include":[]}');
  assert.equal(fromHost.mac_bundle_from_host, "true");
  assert.equal(fromHost.natives_mac_station_pion, "ready");
  assert.doesNotMatch(fromHost.branch_manifests!, /natives-mac-station-pion/);
  assert.doesNotMatch(fromHost.missing_mac_main_list!, /station-pion:/);
  for (const other of [pr, mainOut, queue, dispatch]) {
    assert.equal(other.mac_bundle_from_host, "false");
  }
  for (const ordinary of [queue, smoke]) {
    assert.equal(ordinary.natives_mac_station_pion, "needed");
    assert.match(ordinary.branch_manifests!, /natives-mac-station-pion/);
  }
  for (const target of ["linux-x64", "linux-arm64", "win32-x64", "win32-arm64"]) {
    assert.ok((queue.linux_host_matrix! + queue.linux_matrix!).includes(`updater:${target}`), target);
  }
  assert.match(queue.linux_matrix!, /win32-arm64/);
  assert.match(queue.linux_matrix!, /win32-x64/);
  assert.match(queue.linux_matrix!, /station-pion:linux-arm64/);
  assert.match(queue.missing_mac_list!, /darwin-arm64/);
  assert.match(queue.missing_mac_reader_list!, /cli:darwin-arm64/);
  assert.doesNotMatch(queue.missing_mac_reader_list!, /pion-reader:darwin-arm64/);
  assert.match(queue.linux_matrix!, /pion-reader:win32-x64/);

  // 2. Non-station PR branch: zero cross-builds (no win32-*, linux-arm64, android-arm64), no Apple jobs.
  assert.equal(quietBranch.linux_matrix, '{"include":[]}', "non-station branch builds zero cross targets");

  // 3. Branch with station_host_macos_sessions=true (and station=false): plans no native build; sessions fetches or builds cli in place.
  assert.equal(macHostBranch.missing_mac_reader_list, "");
  assert.equal(macHostBranch.natives_mac_reader, "ready");
  assert.ok(!macHostBranch.branch_manifests!.split(" ").includes("natives-mac-reader"));
  assert.equal(macHostBranch.missing_mac_list, "");
  assert.equal(macHostBranch.missing_mac_main_list, "");
  assert.equal(macHostBranch.linux_matrix, '{"include":[]}');

  assert.equal(stationAndHost.missing_mac_reader_list, "cli:darwin-arm64 updater:darwin-arm64");

  // 4. Branch with station_windows_test=true (and station=false): plans win32-x64 + win32-arm64 + win readers, never android-arm64.
  assert.ok(winTestBranch.linux_matrix!.includes("win32-x64") && winTestBranch.linux_matrix!.includes("win32-arm64"), winTestBranch.linux_matrix);
  assert.match(winTestBranch.linux_matrix!, /pion-reader:win32-x64 station-pion:win32-x64/);

  // 5. Branch with release_smoke=true: Linux x64's parts without cross-builds.
  assert.ok(smokeBranch.linux_host_matrix!.includes("station-pion:linux-x64"), smokeBranch.linux_host_matrix);
  assert.equal(smokeBranch.linux_matrix, '{"include":[]}');

  // 6. check-base runs G3 (station-pion) only when check_base_g3=true: a G3 change plans station-pion:linux-x64
  //    once; non-G3 check-base or check_base=false plans no station-pion.
  const quiet = { station: "false", station_windows_test: "false", release_smoke: "false", mac_build_macos: "false", check_mac: "false", station_host_macos: "false" };
  const stationPionPlanned = (out: Record<string, string>) =>
    [out.linux_host_matrix!, out.linux_host_readers_matrix!].flatMap((m) => JSON.parse(m).include as Array<{ parts: string }>).flatMap((e) => e.parts.split(/\s+/)).filter((p) => p === "station-pion:linux-x64").length;
  for (const [ref, event] of [["refs/pull/42/merge", "pull_request"], ["refs/heads/gh-readonly-queue/main/pr-42", "merge_group"]] as const) {
    const [g3, other, none, station] = await Promise.all([
      runNativesPlan(ref, { ...quiet, check_base: "true", check_base_g3: "true" }, event),
      runNativesPlan(ref, { ...quiet, check_base: "true", check_base_g3: "false" }, event),
      runNativesPlan(ref, { ...quiet, check_base: "false", check_base_g3: "false" }, event),
      runNativesPlan(ref, { ...quiet, station: "true", check_base: "true", check_base_g3: "true" }, event),
    ]);
    assert.equal(stationPionPlanned(g3), 1, `${event}: check_base_g3 plans station-pion`);
    assert.equal(stationPionPlanned(other), 0, `${event}: non-G3 check_base plans no station-pion`);
    assert.equal(stationPionPlanned(none), 0, `${event}: no check_base, no station-pion`);
    assert.equal(stationPionPlanned(station), 1, `${event}: station and check_base_g3 plan it once`);
    // A workflow that has check-base check every file has G3 run too; one of plan.sh's standalone_wf does not.
    const workflows = await planMatrix(["deploy-link", "release-link-cli"].map((name) => ({
      changed: `.github/workflows/${name}.yml`, GITHUB_EVENT_NAME: event, GITHUB_REF: ref, range: `${"a".repeat(40)}..${"b".repeat(40)}`,
    })));
    const [widened, standalone] = await Promise.all(workflows.map(({ flags }) => runNativesPlan(ref, flags, event)));
    assert.equal(stationPionPlanned(widened!), 1, `${event}: a workflow outside standalone_wf plans station-pion`);
    assert.equal(stationPionPlanned(standalone!), 0, `${event}: a standalone workflow plans no station-pion`);
  }
  } finally {
    rmSync(sharedTmp, { recursive: true, force: true });
  }
});

test("check-base and check-linux take what changed from plan's range, so a queue's PRs ahead never turn it into range=all", { skip: process.platform === "win32" }, async () => {
  const yml = readFileSync(join(root, ".github/workflows/pipeline.yml"), "utf8");
  for (const job of ["check-base", "check-linux"]) {
    const body = new RegExp(`\\n  ${job}:\\n([\\s\\S]*?)\\n  [a-z][a-z0-9-]*:\\n`).exec(yml)?.[1];
    assert.ok(body, job);
    const block = /^ {10}if \[ "\$range" != all \]; then\n[\s\S]*?^ {10}fi$/m.exec(body!)?.[0];
    assert.ok(block, `${job}: its .github/ escalation block`);
    assert.doesNotMatch(block!, /merge-base/, `${job}: no diff from merge-base origin/main`);
    const run = async (range: string, gitOut: string, gitExit = 0) => {
      const tmp = mkdtempSync(join(tmpdir(), "check-range-"));
      try {
        const bin = join(tmp, "bin");
        mkdirSync(bin);
        // (what git prints goes by a file: 5,000 lines in one variable pass Linux's 128 KiB limit on each, E2BIG)
        writeFileSync(join(tmp, "git-out"), gitOut);
        writeFileSync(join(bin, "git"), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${join(tmp, "calls")}"\ncat "${join(tmp, "git-out")}"\nexit "$GIT_EXIT"\n`);
        chmodSync(join(bin, "git"), 0o755);
        const res = await spawnAsync("bash", ["-euo", "pipefail", "-c", `range='${range}'\n${block!.replace(/^ {10}/gm, "")}\necho "range=$range"`], {
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GIT_EXIT: String(gitExit) },
        });
        assert.ifError(res.error);
        const calls = existsSync(join(tmp, "calls")) ? readFileSync(join(tmp, "calls"), "utf8").trim().split("\n") : [];
        return { status: res.status, out: res.stdout.trim(), calls };
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    };
    // 1. range=all: git is never asked and the range stays all.
    const all = await run("all", "", 1);
    assert.deepEqual([all.status, all.out, all.calls], [0, "range=all", []], `${job}: all`);
    // 2. Only product files: the two-dot range alone is diffed and kept.
    const plain = await run("aaa..bbb", "pion/client-core/x.pion\ncloud/src/y.ts\n");
    assert.deepEqual([plain.status, plain.out, plain.calls], [0, "range=aaa..bbb", ["diff --name-only aaa..bbb"]], `${job}: product files`);
    // 3. Only a workflow the escalation leaves out: kept.
    const exempt = await run("aaa..bbb", ".github/workflows/pion-station-main.yml\n");
    assert.deepEqual([exempt.status, exempt.out], [0, "range=aaa..bbb"], `${job}: exempt workflow`);
    // 4. The pipeline itself (among many lines, so a closed pipe cannot pass for no match): all.
    const many = Array.from({ length: 5000 }, (_, i) => `.github/workflows/pipeline.yml\n.github/x${i}.yml`).join("\n");
    const ci = await run("aaa..bbb", many + "\n");
    assert.deepEqual([ci.status, ci.out], [0, "range=all"], `${job}: pipeline.yml`);
    // 5. git cannot diff the range: the step fails, never runs as if nothing changed.
    const broken = await run("aaa..bbb", "", 128);
    assert.notEqual(broken.status, 0, `${job}: a failed diff fails`);
    assert.doesNotMatch(broken.out, /range=/, `${job}: a failed diff runs nothing after it`);
  }
});

test("CLI reuses a private C driver name only for the same compiler command", async (t) => {
  const sh = readFileSync(join(root, "pion/cli/scripts/build.sh"), "utf8");
  const dir = mkdtempSync(join(tmpdir(), "station-cc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Run the target and wrapper sections without downloading Zig or compiling the CLI.
  const targets = sh.slice(sh.indexOf('case "$target" in\n  darwin-arm64)'), sh.indexOf('# pionc compiles every'));
  const wrapper = sh.slice(sh.indexOf('cat > "$work/cc.sh"'), sh.indexOf('sh "$ROOT/pion/station/scripts/ensure-pionc.sh" --with-cc'));
  async function driver(target: string, hash = "sha256sum", flag = "-O2", prefix = "build-") {
    const bin = mkdtempSync(join(dir, "bin-"));
    const work = mkdtempSync(join(dir, prefix));
    const name = (await execChecked("bash", ["-euc", `
      ensure_zig() { echo zig; }
      ${targets}
      cc_extra+=("$flag")
      for tool in cat chmod mv mktemp rm sh $hash; do ln -s "$(command -v "$tool")" "$bin/$tool"; done
      PATH="$bin"
      ${wrapper}
      sh "$root/pion/station/scripts/ensure-pionc.sh" --with-cc "$work/cc.sh" sh -ec '
        test -x "$(command -v "$CC")"
        echo "$CC"
      '
    `], { env: { ...process.env, root, bin, work, target, flag, hash, CLI_HOST_CC: "0" } })).trim();
    return name;
  }
  const mac = await driver("darwin-arm64");
  assert.match(mac, /^station-cc-[a-f0-9]{64}$/);
  assert.equal(await driver("darwin-arm64"), mac);
  assert.equal(await driver("darwin-arm64", "shasum"), mac);
  assert.notEqual(await driver("darwin-arm64", "sha256sum", "-Os"), mac);
  const linux = await driver("linux-x64");
  assert.match(linux, /^station-cc-[a-f0-9]{64}$/);
  assert.notEqual(linux, mac);
  assert.notEqual(linux, await driver("linux-arm64"));
  assert.equal(await driver("darwin-arm64", "sha256sum", "-O2", "a:b-"), mac);
  const windows = await driver("win32-arm64");
  assert.match(windows, /^station-cc-[a-f0-9]{64}$/);
  assert.equal(await driver("win32-arm64"), windows);
  assert.notEqual(windows, await driver("win32-x64"));
});

test("station-host gives pionc the target driver and the pinned revision", () => {
  const sh = readFileSync(join(root, "pion/station-host/scripts/build.sh"), "utf8");
  const targets = sh.slice(sh.indexOf('case "$target" in\n  darwin-arm64)'), sh.indexOf('if [ -n "${SHELL_LIB:-}"'));
  const exportCC = sh.split("\n").find((line) => line.startsWith("export CC="));
  assert.ok(exportCC);
  function driver(target: string, sha = "a".repeat(40)) {
    return execFileSync("bash", ["-euc", `
      ensure_zig() { echo zig; }
      ${targets}
      ${exportCC}
      echo "$CC"
    `], { encoding: "utf8", env: { ...process.env, target, PION_SHA: sha } }).trim();
  }
  assert.match(driver("linux-x64"), /^zig cc -target x86_64-linux-gnu\.2\.28 /);
  assert.match(driver("win32-arm64"), /^zig cc -target aarch64-windows-gnu /);
  assert.match(driver("darwin-arm64"), /^cc -arch arm64 /);
  assert.notEqual(driver("linux-x64"), driver("linux-x64", "b".repeat(40)));
});

test("station builds reject a manifest for another runtime, linker or target", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "station-provenance-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pionc = join(dir, "pionc");
  const rt = join(dir, "pion_rt.o");
  writeFileSync(pionc, '#!/bin/sh\ntest "$*" = "provenance --json -- out" && echo "$MANIFEST"\n', { mode: 0o755 });
  writeFileSync(rt, "runtime");
  const hash = createHash("sha256").update("runtime").digest("hex");
  function verify(target: string, linker: string) {
    const manifest = { target, link: { linker_kind: linker, rt_sha256: hash } };
    return spawnSync("sh", ["pion/station/scripts/ensure-pionc.sh", "--verify-provenance", "out", "amd64_sysv"], {
      cwd: root, encoding: "utf8", env: { ...process.env, PIONC: pionc, PION_RT_LIB: rt, MANIFEST: JSON.stringify(manifest) },
    });
  }
  assert.equal(verify("amd64_sysv", "lld").status, 0);
  assert.match(verify("arm64", "lld").stderr, /target or linker/);
  assert.match(verify("amd64_sysv", "ld64").stderr, /target or linker/);
  writeFileSync(rt, "other");
  assert.match(verify("amd64_sysv", "lld").stderr, /linked runtime/);
});

test("station-host's zig download gives up on a stalled connection instead of hanging to the job's limit", () => {
  const sh = readFileSync(join(root, "pion/station-host/scripts/build.sh"), "utf8");
  const line = sh.split("\n").find((l) => l.includes('-o "$stage/zig.tar.xz"'));
  assert.ok(line, "zig's curl");
  for (const flag of ["--connect-timeout 15", "--speed-limit 1024", "--speed-time 20"]) assert.ok(line!.includes(` ${flag} `), flag);
});

test("pion-station-main token, engines, and rows-parity jobs never build standalone pion-reader; token links the multi-call stillfail-pion", () => {
  const mainPion = readFileSync(join(root, ".github/workflows/pion-station-main.yml"), "utf8");
  for (const job of ["station-host-token", "station-host-engines", "station-host-rows-parity"]) {
    const start = mainPion.indexOf(`\n  ${job}:\n`);
    assert.ok(start >= 0, `missing ${job} job`);
    const rest = mainPion.slice(start + job.length + 5);
    const nextMatch = /\n  [a-z0-9_-]+:\n/.exec(rest);
    const body = nextMatch ? rest.slice(0, nextMatch.index) : rest;
    assert.doesNotMatch(body, /native\.ts ensure[^\n]*pion-reader:linux-x64/, `${job} must not build/ensure standalone pion-reader:linux-x64`);
    // The last release on Node brings its own reader.
    if (job === "station-host-token") assert.match(body, /ln -sf "\$host_bin" "\$reader_bin"/, `${job} must link multi-call stillfail-pion -> $host_bin`);
    else assert.match(body, /bash scripts\/last-node-release\.sh /, `${job} must take the last release on Node`);
  }
  const portStart = mainPion.indexOf("\n  station-host-portable:\n");
  assert.ok(portStart >= 0, "missing station-host-portable job");
  const portRest = mainPion.slice(portStart + 25);
  const portNext = /\n  [a-z0-9_-]+:\n/.exec(portRest);
  const portBody = portNext ? portRest.slice(0, portNext.index) : portRest;
  const portAcq = portBody.match(/acquire-pipeline-natives\.sh[^\n]+/)?.[0] ?? "";
  assert.match(portAcq, /\blauncher\b/, `station-host-portable must acquire launcher in parallel: ${portAcq}`);
  assert.match(portBody, /STILLFAIL_NATIVE_INBOX="\$RUNNER_TEMP\/natives-e2e"[\s\\]*\n?\s*node scripts\/native\.ts (?:fetch launcher|ensure [^\n]*\blauncher:linux-x64\b)/, "station-host-portable must ensure/fetch launcher from natives-e2e inbox");
  // station-host runs launcher-install-guards-parity.test.ts, so it must acquire/ensure launcher even on branches
  // that modify pion/launcher (where the new key is not yet published).
  const hostStart = mainPion.indexOf("\n  station-host:\n");
  assert.ok(hostStart >= 0, "missing station-host job");
  const hostRest = mainPion.slice(hostStart + 16);
  const hostNext = /\n  [a-z0-9_-]+:\n/.exec(hostRest);
  const hostBody = hostNext ? hostRest.slice(0, hostNext.index) : hostRest;
  const hostAcq = hostBody.match(/acquire-pipeline-natives\.sh[^\n]+/)?.[0] ?? "";
  assert.match(hostAcq, /\blauncher\b/, `station-host must acquire launcher in parallel: ${hostAcq}`);
  assert.match(hostBody, /native\.ts ensure[^\n]*launcher:linux-x64/, "station-host must ensure launcher:linux-x64");
  assert.match(hostBody, /STILLFAIL_LAUNCHER=\$\(node scripts\/native\.ts file launcher linux-x64\)/, "station-host must export STILLFAIL_LAUNCHER");
  // station-host also runs builders-carry-permit-parity.test.ts, which reads STILLFAIL_PION_READER (else
  // `native.ts path pion-reader` cold-builds standalone pion-reader with Zig inside the 3m job whenever
  // client/shell or pion/station/packages change): reuse the multi-call stillfail-pion symlink.
  assert.doesNotMatch(hostBody, /native\.ts ensure[^\n]*pion-reader:linux-x64/, "station-host must not build/ensure standalone pion-reader:linux-x64");
  assert.match(hostBody, /ln -sf "\$binary" "\$reader_bin"/, "station-host must link multi-call stillfail-pion -> $binary");
  assert.match(hostBody, /STILLFAIL_PION_READER="\$reader_bin"/, "station-host must pass STILLFAIL_PION_READER=$reader_bin to host.tap");
});

test("pion-station gate jobs skip when build-linux was skipped due to wait-shell failure", () => {
  const wf = readFileSync(join(root, ".github/workflows/pion-station.yml"), "utf8");
  const expectedJobs = ["gate-reader-parity"];
  const needsBuildLinux = (body: string): boolean => {
    const m = /^([ \t]+)needs:[ \t]*(.*)$/m.exec(body);
    if (!m) return false;
    const indent = m[1] ?? "";
    const rest = m[2] ?? "";
    const inline = rest.replace(/#.*$/, "").trim();
    if (inline) {
      if (inline.startsWith("[")) return /(^|[\s,\['"])build-linux($|[\s,\]'"])/.test(inline);
      return inline.replace(/^['"]|['"]$/g, "") === "build-linux";
    }
    const tail = body.slice(m.index + m[0].length);
    for (const line of tail.split("\n").slice(1)) {
      if (/^\s*(?:#.*)?$/.test(line)) continue;
      const stripped = line.replace(/#.*$/, "");
      const lineIndent = /^[ \t]*/.exec(stripped)?.[0] ?? "";
      if (lineIndent.length < indent.length) break;
      const trimmed = stripped.slice(lineIndent.length).trim();
      if (lineIndent.length === indent.length && !trimmed.startsWith("-")) break;
      if (/^-[ \t]+['"]?build-linux['"]?$/.test(trimmed)) return true;
    }
    return false;
  };
  // Discover every job in pion-station.yml that lists build-linux in needs: (inline, scalar, or block list),
  // excluding the summary pion-station-gate job which verifies build-linux via its own step script.
  const jobBlocks = [...wf.matchAll(/\n  ([a-z0-9_-]+):\n([\s\S]*?)(?=\n  [a-z0-9_-]+:\n|$)/g)];
  const buildLinuxConsumers = jobBlocks.flatMap((m) => {
    const name = m[1];
    const body = m[2];
    return name && name !== "pion-station-gate" && body && needsBuildLinux(body) ? [{ name, body }] : [];
  });
  assert.deepEqual(
    buildLinuxConsumers.map((j) => j.name).sort(),
    [...expectedJobs].sort(),
    "update expectedJobs if new build-linux consumers are added to pion-station.yml",
  );
  const gateBlock = jobBlocks.find((m) => m[1] === "pion-station-gate")?.[2] ?? "";
  assert.ok(gateBlock.length > 0 && needsBuildLinux(gateBlock), "pion-station-gate must exist and need build-linux");
  assert.match(
    gateBlock,
    /PLAN_BUILD_LINUX:\s*\$\{\{\s*needs\.pion-unit\.outputs\.run_build_linux\s*\}\}/,
    "pion-station-gate must inspect needs.pion-unit.outputs.run_build_linux",
  );
  assert.match(
    gateBlock,
    /\[\s*"\$PLAN_BUILD_LINUX"\s*=\s*"true"\s*\]\s*&&\s*\[\s*"\$RES_BUILD_LINUX"\s*!=\s*"success"\s*\]/,
    "pion-station-gate must fail when run_build_linux == 'true' and build-linux != 'success'",
  );
  const guardedExpr =
    "(needs.build-linux.result == 'success' || (needs.build-linux.result == 'skipped' && needs.pion-unit.outputs.run_build_linux != 'true'))";
  for (const { name, body } of buildLinuxConsumers) {
    const ifLine = body.match(/^\s+if:\s*(.+)$/m)?.[1] ?? "";
    assert.ok(ifLine.length > 0, `${name} must have a job-level if: guard`);
    assert.ok(
      ifLine.includes(guardedExpr),
      `${name} must require build-linux success whenever run_build_linux == 'true'`,
    );
    const remaining = ifLine.replace(guardedExpr, "");
    assert.doesNotMatch(
      remaining,
      /\bneeds\.build-linux\.result\b/,
      `${name} must not bypass the guarded build-linux result check elsewhere in if:`,
    );
  }
});

test("wait-shell and acquire-pipeline-natives find the run by PR head and verify the receipt by merge SHA", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pipeline-head-sha-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), out = join(dir, "out"), calls = join(dir, "calls.log");
  mkdirSync(bin, { recursive: true });
  writeFileSync(calls, "");
  const realNode = process.execPath;
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "key" ]; then echo "0123456789abcdef01234567"; exit 0; fi
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "missing" ]; then echo "updater:linux-x64"; exit 0; fi
if [ "$1" = "scripts/native-handoff.mjs" ]; then
  printf 'handoff:%s\\n' "$*" >> "${calls}"
  touch "$3/updater-linux-x64-0123456789abcdef01234567.tar.gz"
  exit 0
fi
exec "${realNode}" "$@"
`);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
printf 'gh:%s\\n' "$*" >> "${calls}"
if [ "$1" = "api" ]; then
  case "$2" in
    *pipeline.yml/runs*) jq -r "$4" <<< '${prRuns(555)}' ;;
    *actions/runs/555/artifacts*) printf 'natives-linux-x64-${mergeSha}\\n' ;;
    *actions/runs/555/jobs*) printf '{"jobs":[{"name":"natives-build-linux (linux-x64)","status":"in_progress","conclusion":null}]}' ;;
  esac
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "download" ]; then exit 0; fi
exit 1
`);
  chmodSync(join(bin, "node"), 0o755);
  chmodSync(join(bin, "gh"), 0o755);

  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    JOB_END: String(Math.floor(Date.now() / 1000) + 180),
    GITHUB_REPOSITORY: "AFK-surf/monoid",
    GITHUB_REF: "refs/pull/42/merge",
    GITHUB_SHA: "mergecommit999",
    PIPELINE_HEAD_SHA: "prhead111",
    GH_TOKEN: "test-token",
  };
  const acq = await spawnAsync("bash", [join(root, "scripts/acquire-pipeline-natives.sh"), "linux-x64", "10", out, "updater"], {
    cwd: root,
    env,
  });
  assert.equal(acq.status, 0, acq.stderr + acq.stdout);
  const acqLog = readFileSync(calls, "utf8");
  assert.match(acqLog, /pipeline\.yml\/runs\?head_sha=prhead111&per_page=10/);
  assert.ok(acqLog.includes(`-n natives-linux-x64-${mergeSha} `));
  assert.ok(acqLog.includes(`handoff:scripts/native-handoff.mjs get ${out}/.default ${mergeSha} --targets linux-x64`));
  assert.doesNotMatch(acqLog, /&event=push/);
  assert.doesNotMatch(acqLog, /mergecommit999/);

  writeFileSync(calls, "");
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
printf 'gh:%s\\n' "$*" >> "${calls}"
if [ "$1" = "api" ]; then
  case "$2" in
    *pipeline.yml/runs*) jq -r "$4" <<< '${prRuns(555)}' ;;
    *actions/runs/555/jobs*) printf '{"jobs":[{"name":"natives-build-linux (linux-x64)","status":"in_progress","conclusion":null}]}' ;;
    *actions/runs/555/artifacts*) printf '{"artifacts":[{"name":"natives-linux-x64-${mergeSha}","expired":false}]}' ;;
  esac
  exit 0
fi
exit 1
`);
  chmodSync(join(bin, "gh"), 0o755);
  const wait = await spawnAsync("bash", [join(root, "scripts/wait-shell.sh"), "updater:linux-x64"], {
    cwd: root,
    timeout: 10000,
    env: { ...env, WAIT_SHELL_POLL_SLEEP: "1", WAIT_SHELL_NO_RUN_GRACE: "0" },
  });
  assert.equal(wait.status, 0, wait.stderr + wait.stdout);
  const waitLog = readFileSync(calls, "utf8");
  assert.match(waitLog, /pipeline\.yml\/runs\?head_sha=prhead111&per_page=10/);
  assert.match(waitLog, /actions\/runs\/555\/artifacts/);
  assert.doesNotMatch(waitLog, /mergecommit999|&event=push/);
});

test("pion-station checks out the pipeline merge tree while pion-station-main still pins the PR head", async () => {
  const expectedRef = "ref: ${{ github.event_name == 'pull_request' && github.event.pull_request.head.sha || '' }}";
  for (const [name, minCount] of [
    ["pion-station-main.yml", 12],
    ["pion-station.yml", 4],
  ] as const) {
    const wf = readFileSync(join(root, ".github/workflows", name), "utf8");
    if (name === "pion-station.yml") {
      assert.match(wf, /PIPELINE_HEAD_SHA: .*github\.event\.pull_request\.head\.sha/);
      assert.match(wf, /git rev-parse -q --verify HEAD\^1 \|\| git merge-base origin\/main HEAD/);
      assert.ok(!wf.includes(expectedRef));
    }
    // Read the same ref for a literal mapping and for the retry's YAML alias.
    const jobs: Record<string, { steps?: { uses?: string; with?: { ref?: string } }[] }> =
      JSON.parse(await execChecked("ruby", ["-ryaml", "-rjson", "-e",
        'puts JSON.generate(YAML.safe_load(STDIN.read, aliases: true).fetch("jobs"))',
      ], { input: wf }));
    let count = 0;
    for (const [job, config] of Object.entries(jobs)) {
      for (const step of config.steps ?? []) {
        if (!step.uses?.startsWith("actions/checkout@")) continue;
        count++;
        assert.equal(step.uses, "actions/checkout@v7", job);
        assert.equal(step.with?.ref, name === "pion-station-main.yml" ? expectedRef.slice(5) : undefined, job);
      }
    }
    assert.ok(count >= minCount, `${name}: expected >= ${minCount} actions/checkout@v7 steps, got ${count}`);
  }
});

// The Pion builders' git credentials (pion.lock's private checkouts): PION_TOKEN as one more `GIT_CONFIG_*` header.
test("pionGitAuthEnv: no token, the environment as it was", () => {
  for (const env of [{}, { PION_TOKEN: "" }, { PION_TOKEN: "  \n" }, { PION_TOKEN: "", GIT_CONFIG_COUNT: "1" }]) {
    assert.equal(pionGitAuthEnv(env), env);
  }
});

test("pionGitAuthEnv: a token with no git config: the header as key 0, the token trimmed", () => {
  const env = { PION_TOKEN: " ghs_abc\n", PATH: "/bin" };
  const out = pionGitAuthEnv(env);
  assert.deepEqual(out, {
    PION_TOKEN: " ghs_abc\n", PATH: "/bin", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: PION_GIT_EXTRAHEADER_KEY,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from("x-access-token:ghs_abc").toString("base64")}`,
  });
  assert.equal(PION_GIT_EXTRAHEADER_KEY, "http.https://github.com/.extraheader");
  assert.deepEqual(env, { PION_TOKEN: " ghs_abc\n", PATH: "/bin" }, "the given environment is not changed");
  // A count that is no count is none.
  for (const bad of ["", "-1", "x", "1.5"]) {
    const o = pionGitAuthEnv({ PION_TOKEN: "t", GIT_CONFIG_COUNT: bad });
    assert.equal(o.GIT_CONFIG_COUNT, "1", `GIT_CONFIG_COUNT=${JSON.stringify(bad)}`);
    assert.equal(o.GIT_CONFIG_KEY_0, PION_GIT_EXTRAHEADER_KEY);
  }
});

test("pionGitAuthEnv: after git config already set, appended, never written over", () => {
  const env = { PION_TOKEN: "t", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" };
  assert.deepEqual(pionGitAuthEnv(env), {
    ...env, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_1: PION_GIT_EXTRAHEADER_KEY,
    GIT_CONFIG_VALUE_1: `Authorization: Basic ${Buffer.from("x-access-token:t").toString("base64")}`,
  });
});

test("pionGitAuthEnv: a github.com header already set is kept, never sent twice", () => {
  const env = {
    PION_TOKEN: "t", GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*",
    GIT_CONFIG_KEY_1: PION_GIT_EXTRAHEADER_KEY, GIT_CONFIG_VALUE_1: "Authorization: Basic b3RoZXI=",
  };
  assert.equal(pionGitAuthEnv(env), env);
});

test("pionGitAuthEnv: given to the Pion builders' build scripts alone, never to Cargo's", () => {
  const src = readFileSync(join(root, "scripts/native.ts"), "utf8");
  const calls = [...src.matchAll(/run\("bash", \[join\(ROOT, "([^"]+)"\)[^\n]*\{ env: pionGitAuthEnv\(env\) \}\);/g)].map((m) => m[1]);
  assert.deepEqual(calls.sort(), [
    "pion/cli/scripts/build.sh", "pion/launcher/scripts/build.sh", "pion/runner/scripts/build.sh", "pion/station-host/scripts/build.sh", "pion/station/scripts/build.sh", "pion/updater/scripts/build.sh",
  ]);
  assert.equal(src.match(/pionGitAuthEnv\(/g)!.length, 7, "the definition and the six Pion builders' calls");
});

/// Plan's natives step (pipeline.yml) run on a plan of these flags, with a node that answers every part asked missing:
/// what it asked `native.ts missing` and what it put in GITHUB_OUTPUT.
function nativesStep(t: TestContext) {
  const planJobSh = readFileSync(join(root, "scripts/plan-job.sh"), "utf8");
  const m = /# >>> natives\n([\s\S]+?)# <<< natives\n/.exec(planJobSh);
  assert.ok(m, "scripts/plan-job.sh has plan's natives step");
  const script = m[1]!;

  // A short list can fit in the pipe before grep exits, so a successful run alone cannot rule out SIGPIPE.
  assert.doesNotMatch(script, /(?<!\|)\|\s*grep\s+-\w*q/);
  const shared = mkdtempSync(join(tmpdir(), "natives-plan-"));
  t.after(() => rmSync(shared, { recursive: true, force: true }));
  const bin = join(shared, "bin");
  mkdirSync(bin, { recursive: true });
  // By default every requested part is missing. Tests can supply the exact misses instead.
  writeFileSync(join(bin, "node"), `#!/bin/sh
if [ "\${1:-}" = "scripts/native.ts" ] && [ "\${2:-}" = "missing" ]; then
  shift 2
  printf '%s\\n' "$*" >> "$FAKE_CALLS_FILE"
  if [ -n "$FAKE_MISSING" ]; then
    printf '%s\\n' "$FAKE_MISSING"
    exit 0
  fi
  seen=" "
  emit() {
    case "$seen" in *" $1 "*) ;; *) seen="$seen$1 "; printf '%s\\n' "$1" ;; esac
  }
  for a in "$@"; do
    if [ "$a" = "--mac" ]; then
      for p in $BRANCH_MAC_NATIVES $BRANCH_MAC_READER $BRANCH_MAC_STATION_PION; do emit "$p"; done
    else
      emit "$a"
    fi
  done
  exit 0
fi
exit 1
`);
  chmodSync(join(bin, "node"), 0o755);
  const branchEnv = Object.fromEntries(
    [...readFileSync(join(root, ".github/workflows/pipeline.yml"), "utf8").matchAll(/^ {2}(BRANCH_[A-Z0-9_]+): (.+)$/gm)].map((x) => [x[1]!, x[2]!.trim()]),
  );
  let seq = 0;
  const runNatives = async (eventName: string, planFlags: Record<string, string>, missing: string[] = [], ref = "refs/heads/branch") => {
    const dir = join(shared, `r${++seq}`);
    const runnerTemp = join(dir, "tmp"), ghOut = join(dir, "out"), calls = join(dir, "calls");
    mkdirSync(runnerTemp, { recursive: true });
    writeFileSync(ghOut, "");
    writeFileSync(calls, "");
    writeFileSync(
      join(runnerTemp, "plan"),
      Object.entries(planFlags).map(([k, v]) => `${k}=${v}`).join("\n") + "\n",
    );
    await exec("bash", ["-euo", "pipefail", "-c", script], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        MAC_DESKTOP_BUILD: "false",
        MINI1: "on",
        ...branchEnv,
        PATH: `${bin}:${process.env.PATH}`,
        RUNNER_TEMP: runnerTemp,
        GITHUB_OUTPUT: ghOut,
        FAKE_CALLS_FILE: calls,
        FAKE_MISSING: missing.join("\n"),
        GITHUB_REF: ref,
        GITHUB_EVENT_NAME: eventName,
      },
    });
    const missingCalls = readFileSync(calls, "utf8").split("\n").filter(Boolean);
    const out = Object.fromEntries(
      readFileSync(ghOut, "utf8").trim().split("\n").filter(Boolean).map((l) => {
        const i = l.indexOf("=");
        return [l.slice(0, i), l.slice(i + 1)];
      }),
    );
    return { missingCalls, out };
  };
  return runNatives;
}

test("pipeline.yml plan natives step scopes Linux want to actual consumers and skips native.ts missing when empty", { skip: process.platform === "win32" }, async (t) => {
  const runNatives = nativesStep(t);

  const cases: (() => Promise<void>)[] = [];
  // No Linux-native consumers enabled: skips native.ts missing entirely (zero Linux natives).
  for (const ev of ["pull_request", "merge_group"]) cases.push(async () => {
    const r = await runNatives(ev, {
      check_base: "false",
      check_linux: "false",
      station_tests: "false",
      station: "false",
      mac_build_macos: "false",
      release_smoke: "false",
      side_core: "false",
      bundle: "false",
      station_host_sessions: "false",
    });
    assert.deepEqual(r.missingCalls, [], `${ev} pure pion/app must not call native.ts missing`);
    assert.equal(r.out.linux_host_matrix, '{"include":[]}', `${ev} pure pion/app linux_host_matrix empty`);
  });

  // bundle=true alone: its only native part is Rust, the prebuild workflow's.
  for (const ev of ["pull_request", "merge_group"]) cases.push(async () => {
    const r = await runNatives(ev, { bundle: "true" });
    assert.deepEqual(r.missingCalls, [], `${ev} bundle-only builds no native part`);
  });

  // Only station_host_sessions=true: wants runner, cli on linux-x64.
  for (const ev of ["pull_request", "merge_group"]) cases.push(async () => {
    const r = await runNatives(ev, { station_host_sessions: "true" });
    assert.equal(r.missingCalls.length, 1);
    assert.deepEqual(r.missingCalls[0]!.trim().split(/\s+/).sort(), ["cli:linux-x64", "runner:linux-x64"]);
  });

  // station=true still requests full BRANCH_NATIVES.
  for (const ev of ["pull_request", "merge_group"]) cases.push(async () => {
    const r = await runNatives(ev, { station: "true" });
    assert.equal(r.missingCalls.length, 1);
    const asked = new Set(r.missingCalls[0]!.trim().split(/\s+/));
    for (const part of BRANCH.BRANCH_NATIVES!) {
      assert.ok(asked.has(part), `${ev} station=true must include ${part}`);
    }
  });

  // Non-G3 check_base=true (check_base_g3=false) skips native.ts missing completely.
  for (const ev of ["pull_request", "merge_group"]) cases.push(async () => {
    const r = await runNatives(ev, { check_base: "true", check_base_g3: "false" });
    assert.deepEqual(r.missingCalls, [], `${ev} non-G3 check_base must not call native.ts missing`);
    assert.equal(r.out.linux_host_matrix, '{"include":[]}');
    assert.equal(r.out.linux_host_readers_matrix, '{"include":[]}');
  });

  // check_base=true + check_base_g3=true requests only G3's exact Linux natives (no cli).
  for (const ev of ["pull_request", "merge_group"]) cases.push(async () => {
    const r = await runNatives(ev, { check_base: "true", check_base_g3: "true" });
    assert.equal(r.missingCalls.length, 1);
    const parts = r.missingCalls[0]!.trim().split(/\s+/);
    assert.equal(parts.length, new Set(parts).size, `${ev} check_base_g3 has no duplicates: ${parts}`);
    assert.deepEqual(
      parts.sort(),
      ["pion-reader:linux-x64", "runner:linux-x64", "station-pion:linux-x64"],
      `${ev} check_base_g3 exact natives`,
    );
  });

  // check_linux=true requests only cli:linux-x64 (bundle=true adds nothing).
  for (const ev of ["pull_request", "merge_group"]) cases.push(async () => {
    const r = await runNatives(ev, { check_linux: "true" });
    assert.equal(r.missingCalls.length, 1);
    assert.deepEqual(
      r.missingCalls[0]!.trim().split(/\s+/).sort(),
      ["cli:linux-x64"],
      `${ev} check_linux exact natives`,
    );
    const rDedup = await runNatives(ev, { bundle: "true", check_linux: "true" });
    assert.equal(rDedup.missingCalls.length, 1);
    const parts = rDedup.missingCalls[0]!.trim().split(/\s+/);
    assert.equal(parts.length, new Set(parts).size, `${ev} bundle+check_linux deduplicated`);
    assert.deepEqual(parts, ["cli:linux-x64"]);
  });

  // station_tests=true + check_base_g3=true includes BRANCH_NATIVES and station-pion:linux-x64 with no duplicates.
  for (const ev of ["pull_request", "merge_group"]) cases.push(async () => {
    const r = await runNatives(ev, { station_tests: "true", check_base: "true", check_base_g3: "true" });
    assert.equal(r.missingCalls.length, 1);
    const parts = r.missingCalls[0]!.trim().split(/\s+/);
    assert.equal(parts.length, new Set(parts).size, `${ev} station_tests+check_base_g3 has no duplicates`);
    assert.deepEqual(
      parts.sort(),
      [...new Set([...BRANCH.BRANCH_NATIVES!, "station-pion:linux-x64"])].sort(),
      `${ev} station_tests+check_base_g3 natives`,
    );
  });

  // side_core=true: the core's end to end runs (scripts/e2e-local.sh) run the shipped station, alone or beside G3.
  for (const ev of ["pull_request", "merge_group"]) for (const g3 of ["false", "true"]) cases.push(async () => {
    const r = await runNatives(ev, { side_core: "true", check_base: g3, check_base_g3: g3 });
    assert.equal(r.missingCalls.length, 1);
    const parts = r.missingCalls[0]!.trim().split(/\s+/);
    assert.equal(parts.length, new Set(parts).size, `${ev} side_core has no duplicates: ${parts}`);
    assert.deepEqual(parts.sort(), [...BRANCH.BRANCH_NATIVES!, "station-pion:linux-x64"].sort(), `${ev} side_core natives`);
  });

  // merge_group macOS station-host shard split: neither unit/build nor sessions plans natives-mac-reader (sessions builds missing cli in place).
  cases.push(async () => {
    const unitOnly = await runNatives("merge_group", { station_host_macos: "true", station_host_macos_unit: "true", station_host_macos_sessions: "false" });
    assert.deepEqual(unitOnly.missingCalls, []);
    assert.equal(unitOnly.out.natives_mac_reader, "ready");

    const sessOnly = await runNatives("merge_group", { station_host_macos: "true", station_host_macos_sessions: "true" });
    assert.deepEqual(sessOnly.missingCalls, []);
    assert.equal(sessOnly.out.natives_mac_reader, "ready");

    // station=true still plans BRANCH_MAC_READER (cli + updater, without retired pion-reader) in natives-mac-reader.
    const withStation = await runNatives("merge_group", { station: "true", station_host_macos: "true", station_host_macos_sessions: "true" });
    assert.equal(withStation.out.natives_mac_reader, "needed");
    assert.equal(withStation.out.missing_mac_reader_list, "cli:darwin-arm64 updater:darwin-arm64");

    // check_mac=true alone plans natives-mac (helper) without planning natives-mac-reader.
    const checkMacOnly = await runNatives("merge_group", { check_mac: "true" });
    assert.equal(checkMacOnly.out.natives_mac, "needed");
    assert.equal(checkMacOnly.out.natives_mac_reader, "ready");
    assert.equal(checkMacOnly.out.missing_mac_reader_list, "");
    assert.ok(!checkMacOnly.out.branch_manifests!.split(" ").includes("natives-mac-reader"));
  });

  await runCases(cases);
});

test("every Add-MpPreference in the workflows goes on when Defender is unavailable (0x800106ba)", () => {
  const dir = join(root, ".github/workflows");
  let n = 0;
  for (const f of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      if (!line.includes("Add-MpPreference")) continue;
      n++;
      assert.match(line, /\btry \{ Add-MpPreference .*-ErrorAction Stop \}/, `${f}: ${line.trim()}`);
    }
  }
  assert.ok(n >= 10, `${n} Add-MpPreference`);
});

function parseWorkflowJobs(text: string): Array<{ name: string; runsOn: string; strategy: string; steps: string[] }> {
  const lines = text.split("\n");
  const out: Array<{ name: string; runsOn: string; strategy: string; steps: string[] }> = [];
  const stepLists = new Map<string, string[]>();
  let inJobs = false;
  let cur: { name: string; lines: string[] } | null = null;
  for (const line of lines) {
    if (/^jobs:\s*$/.test(line)) {
      inJobs = true;
      continue;
    }
    if (inJobs && /^\S/.test(line)) {
      if (cur) { out.push(finalize(cur)); cur = null; }
      inJobs = false;
    }
    if (!inJobs) continue;
    const m = /^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$/.exec(line);
    if (m) {
      if (cur) out.push(finalize(cur));
      cur = { name: m[1]!, lines: [] };
      continue;
    }
    if (cur) cur.lines.push(line);
  }
  if (cur) out.push(finalize(cur));
  return out;

  function finalize(raw: { name: string; lines: string[] }) {
    let runsOn = "";
    const stratLines: string[] = [];
    const steps: string[] = [];
    let inStrat = false;
    let inSteps = false;
    let curStep: string[] | null = null;
    for (const ln of raw.lines) {
      const rm = /^    runs-on:\s*(.+?)\s*$/.exec(ln);
      if (rm) runsOn = rm[1]!;
      if (/^    strategy:\s*(?:#.*)?$/.test(ln)) { inStrat = true; inSteps = false; continue; }
      const list = /^    steps:\s*(?:([&*])([\w-]+)\s*)?(?:#.*)?$/.exec(ln);
      if (list) {
        inStrat = false;
        inSteps = list[1] !== "*";
        if (list[1] === "&") stepLists.set(list[2]!, steps);
        if (list[1] === "*") {
          const shared = stepLists.get(list[2]!);
          assert.ok(shared, `${raw.name} references unknown steps *${list[2]}`);
          steps.push(...shared);
        }
        continue;
      }
      if (/^    [A-Za-z0-9_-]+:/.test(ln)) {
        inStrat = false;
        if (inSteps) {
          if (curStep) { steps.push(curStep.join("\n")); curStep = null; }
          inSteps = false;
        }
      }
      if (inStrat) stratLines.push(ln);
      if (inSteps) {
        if (/^      - /.test(ln)) {
          if (curStep) steps.push(curStep.join("\n"));
          curStep = [ln];
        } else if (curStep) {
          curStep.push(ln);
        }
      }
    }
    if (curStep) steps.push(curStep.join("\n"));
    return { name: raw.name, runsOn, strategy: stratLines.join("\n"), steps };
  }
}

test("every macOS job disables Spotlight only on GitHub-hosted runners and marks RUNNER_TEMP before checkout", () => {
  const dir = join(root, ".github/workflows");
  let macJobs = 0;
  for (const f of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort()) {
    const jobs = parseWorkflowJobs(readFileSync(join(dir, f), "utf8"));
    for (const j of jobs) {
      if (!j.runsOn) continue;
      const r = j.runsOn.toLowerCase();
      const isMac = r.includes("macos") || r.includes("xcode") || r.includes("mac_runner") || r.includes("natives_mac");
      if (!isMac) continue;
      macJobs++;
      const spotIdx = j.steps.findIndex((s) => s.includes("mdutil -a -i off"));
      assert.notEqual(spotIdx, -1, `${f}::${j.name} missing Spotlight disable step`);
      const spot = j.steps[spotIdx]!;
      assert.match(
        spot,
        /if \[ "\$\{RUNNER_ENVIRONMENT:-\}" = "github-hosted" \]; then\s+sudo mdutil -a -i off >\/dev\/null 2>&1 \|\| true\s+fi <\/dev\/null >\/dev\/null 2>&1 &/,
        `${f}::${j.name} must run mdutil in the background only on GitHub-hosted runners`,
      );
      assert.match(
        spot,
        /touch "\$RUNNER_TEMP\/\.metadata_never_index" 2>\/dev\/null \|\| true/,
        `${f}::${j.name} must mark $RUNNER_TEMP/.metadata_never_index`,
      );
      if (r.includes("ubuntu")) {
        assert.match(spot, /if:\s*runner\.os == 'macOS'/, `${f}::${j.name} mixed-OS job must guard Spotlight step with runner.os == 'macOS'`);
      }
      const checkoutIdx = j.steps.findIndex((s) => /uses:\s*actions\/checkout@/.test(s));
      if (checkoutIdx !== -1) {
        assert.ok(spotIdx < checkoutIdx, `${f}::${j.name} must disable Spotlight before actions/checkout`);
      }
    }
  }
  assert.ok(macJobs >= 36, `expected >= 36 macOS jobs, saw ${macJobs}`);
});

test("every Windows build/test job guards Defender changes on github-hosted and newly added steps bound pwsh to 12000ms", () => {
  const dir = join(root, ".github/workflows");
  // Pure windows-11-arm jobs where Tamper Protection keeps real-time monitoring on while pwsh + Defender WMI
  // spend ~20-45 s (longer than or rivaling the job itself; see pipeline.yml's windows-11-arm comments).
  const winArm64Allowlist = new Set([
    "pion-updater.yml::windows-arm64",
    "pion-launcher.yml::windows-arm64",
    "pion-runner.yml::windows-arm64",
    "pipeline.yml::station-win-arm64",
    "pipeline.yml::station-win-arm64-installer",
  ]);
  // Jobs where Windows x64 Defender exclusions + real-time disable were added with bounded non-blocking 12000ms pwsh.
  const boundedRequired = new Set([
    "pion-launcher.yml::windows-x64",
    "pion-runner.yml::windows-x64",
    "pipeline.yml::windows-natives",
    "prebuild.yml::build",
  ]);
  // Tamper Protection keeps real-time monitoring on; installer test only needs path exclusions.
  const exclusionsOnly = new Set(["preview.yml::windows-arm64-setup"]);

  let winJobs = 0;
  for (const f of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort()) {
    const jobs = parseWorkflowJobs(readFileSync(join(dir, f), "utf8"));
    for (const j of jobs) {
      if (!j.runsOn) continue;
      const r = j.runsOn.toLowerCase();
      const s = j.strategy.toLowerCase();
      const id = `${f}::${j.name}`;
      const isWin = r.includes("windows") || (s.includes("windows") && r.includes("matrix")) || id === "prebuild.yml::build";
      if (!isWin) continue;
      if (winArm64Allowlist.has(id)) continue;
      winJobs++;
      const defIdx = j.steps.findIndex((st) => st.includes("Add-MpPreference"));
      assert.notEqual(defIdx, -1, `${id} missing Windows Defender step`);
      const step = j.steps[defIdx]!;
      const hasStepIf = /if:[^\n]*runner\.environment == 'github-hosted'/.test(step);
      const hasScriptGuard = /if \(\$env:RUNNER_ENVIRONMENT -eq 'github-hosted'\)/.test(step);
      assert.ok(hasStepIf || hasScriptGuard, `${id} must guard Defender mutations on github-hosted`);
      if (id === "pipeline.yml::windows-natives") {
        assert.match(step, /if:\s*runner\.environment == 'github-hosted' && runner\.arch != 'ARM64'/, `${id} must skip Defender pwsh on windows-11-arm`);
      }
      if (id === "prebuild.yml::build") {
        assert.match(step, /if:\s*runner\.os == 'Windows' && runner\.arch != 'ARM64' && runner\.environment == 'github-hosted'/, `${id} must guard on Windows x64 + github-hosted`);
      }
      if (!exclusionsOnly.has(id)) {
        assert.match(step, /Set-MpPreference -DisableRealtimeMonitoring \$true -ErrorAction Stop/, `${id} must disable Defender real-time monitoring`);
      }
      if (boundedRequired.has(id)) {
        assert.match(step, /AsyncWaitHandle\.WaitOne\(12000\)/, `${id} must bound Defender pwsh step to 12000ms`);
        assert.match(step, /\$ps\.BeginStop\(\$null,\s*\$null\)/, `${id} must stop timed-out Defender runspace non-blockingly`);
      }
      const checkoutIdx = j.steps.findIndex((st) => /uses:\s*actions\/checkout@/.test(st));
      if (checkoutIdx !== -1) {
        assert.ok(defIdx < checkoutIdx, `${id} must configure Defender before actions/checkout`);
      }
    }
  }
  assert.ok(winJobs >= 17, `expected >= 17 Windows jobs, saw ${winJobs}`);
});

// Each test owns a separate nativesStep fixture and each invocation its own runner directory.
describe("native matrices", { concurrency: 3 }, () => {
  test("native plans match whole parts at either end of a list under pipefail", { skip: process.platform === "win32" }, async (t) => {
    const run = nativesStep(t);
    const parts = ["cli:win32-x64", "updater:win32-x64", "pion-reader:win32-x64"];
    for (const missing of [parts, [...parts].reverse()]) {
      const { out } = await run("merge_group", { station: "true" }, [...missing, "helper:darwin-arm64"]);
      assert.deepEqual(JSON.parse(out.linux_matrix!).include, [
        { target: "win32-x64", label: "win32-x64", parts: missing.join(" "), checkout: "full" },
      ]);
      assert.equal(out.missing_mac_list, "helper:darwin-arm64");
      assert.equal(out.natives_mac_runner, '"macos-26"');
      assert.deepEqual(out.branch_manifests!.split(" "), ["natives-win32-x64", "natives-mac"]);
    }
  });

  test("pipeline.yml plan routes reader-only linux-x64 builds to natives-readers-linux on branches only", { skip: process.platform === "win32" }, async (t) => {
    const run = nativesStep(t);
    const cases = [
      ["station-pion:linux-x64"],
      ["pion-reader:linux-x64"],
      ["pion-reader:linux-x64", "station-pion:linux-x64"],
    ];
    // (a) pull_request and merge_group: reader-only linux-x64 goes to natives-readers-linux without starting natives-build-linux.
    for (const [event, ref] of [["pull_request", "refs/pull/42/merge"], ["merge_group", "refs/heads/gh-readonly-queue/main/pr-42"]] as const) {
      for (const parts of cases) {
        const { out } = await run(event, { station: "true" }, parts, ref);
        assert.equal(out.linux_host_matrix, '{"include":[]}', `${event} ${parts.join(" ")}`);
        assert.deepEqual(JSON.parse(out.linux_host_readers_matrix!).include, [
          { target: "linux-x64", parts: parts.join(" ") },
        ], `${event} ${parts.join(" ")}`);
        const manifests = out.branch_manifests!.split(" ").filter(Boolean);
        assert.ok(manifests.includes("natives-linux-x64-readers"), `${event} ${parts.join(" ")}: ${out.branch_manifests}`);
        assert.ok(!manifests.includes("natives-linux-x64"), `${event} ${parts.join(" ")}: ${out.branch_manifests}`);
      }
      // (c) Non-reader linux-x64 missing alongside station-pion (without shell-station) stays merged in one VM.
      const mixed = (await run(event, { station: "true" }, ["runner:linux-x64", "station-pion:linux-x64"], ref)).out;
      assert.deepEqual(JSON.parse(mixed.linux_host_matrix!).include, [
        { target: "linux-x64", label: "linux-x64", parts: "runner:linux-x64 station-pion:linux-x64", checkout: "full" },
      ], `${event} mixed`);
      assert.equal(mixed.linux_host_readers_matrix, '{"include":[]}', `${event} mixed`);
      const mixedManifests = mixed.branch_manifests!.split(" ").filter(Boolean);
      assert.ok(mixedManifests.includes("natives-linux-x64"), `${event} mixed: ${mixed.branch_manifests}`);
      assert.ok(!mixedManifests.includes("natives-linux-x64-readers"), `${event} mixed: ${mixed.branch_manifests}`);
    }
    // (b) main keeps reader-only linux-x64 in natives-build-linux for mq-station-pion reuse and publishing.
    for (const parts of cases) {
      const { out } = await run("push", { station: "true" }, parts, "refs/heads/main");
      assert.deepEqual(JSON.parse(out.linux_host_matrix!).include, [
        { target: "linux-x64", label: "linux-x64", parts: parts.join(" "), checkout: "station-pion" },
      ], `main ${parts.join(" ")}`);
      assert.equal(out.linux_host_readers_matrix, '{"include":[]}', `main ${parts.join(" ")}`);
      assert.equal(out.branch_manifests, "", `main ${parts.join(" ")}`);
    }
  });

  test("pipeline.yml plan selects sparse checkout mode for updater independently of token order", { skip: process.platform === "win32" }, async (t) => {
    const run = nativesStep(t);
    const solo = (await run("merge_group", { station: "true" }, ["updater:win32-x64"], "refs/heads/gh-readonly-queue/main/pr-42")).out;
    assert.deepEqual(JSON.parse(solo.linux_matrix!).include, [
      { target: "win32-x64", label: "win32-x64", parts: "updater:win32-x64", checkout: "updater" },
    ]);
    const combo = (await run("merge_group", { station: "true" }, ["updater:win32-x64", "station-pion:win32-x64"], "refs/heads/gh-readonly-queue/main/pr-42")).out;
    assert.deepEqual(JSON.parse(combo.linux_matrix!).include, [
      { target: "win32-x64", label: "win32-x64", parts: "updater:win32-x64 station-pion:win32-x64", checkout: "station-pion" },
    ]);
    const full = (await run("merge_group", { station: "true" }, ["updater:win32-x64", "cli:win32-x64"], "refs/heads/gh-readonly-queue/main/pr-42")).out;
    assert.deepEqual(JSON.parse(full.linux_matrix!).include, [
      { target: "win32-x64", label: "win32-x64", parts: "updater:win32-x64 cli:win32-x64", checkout: "full" },
    ]);
  });
});

test("pipeline.yml and main-natives-linux.yml plan natives-mac: on macos-26 with MINI1=off, on Mini1 for main otherwise", { skip: process.platform === "win32" }, async () => {
  const yml = readFileSync(join(root, ".github/workflows/pipeline.yml"), "utf8");
  const envVars: Record<string, string> = {};
  for (const m of yml.matchAll(/^ {2}(BRANCH_[A-Z0-9_]+): (.+)$/gm)) envVars[m[1]!] = m[2]!.trim();
  const planJobSh = readFileSync(join(root, "scripts/plan-job.sh"), "utf8");
  const body = /# >>> natives\n([\s\S]+?)# <<< natives\n/.exec(planJobSh)![1]!;
  const allLinuxSpecs = defaults(false, false, true).map(([p, t]) => `${p}:${t}`);
  const allMacSpecs = defaults(false, true, false).map(([p, t]) => `${p}:${t}`);
  const allWinSpecs = defaults(true, false, false).map(([p, t]) => `${p}:${t}`);
  const allDefaultSpecs = defaults(false, false, false).map(([p, t]) => `${p}:${t}`);
  const run = async (mini1: string, ref: string, flags: Record<string, string>, event = "push", only?: string[]) => {
    const tmp = mkdtempSync(join(tmpdir(), "mac-matrix-plan-"));
    try {
      const bin = join(tmp, "bin");
      mkdirSync(bin);
      const onlyCases = only ? only.map((s) => `${s}) printf '%s\\n' "$1" ;;`).join("\n      ") : "";
      const filterEmit = only
        ? `case "$1" in\n      ${onlyCases}\n      *) ;;\n    esac`
        : `printf '%s\\n' "$1"`;
      // `node scripts/native.ts missing <args>`: everything wanted is missing (or only `only` of it), without booting Node.
      writeFileSync(join(bin, "node"), `#!/bin/sh
if [ "\${1:-}" = "scripts/native.ts" ] && [ "\${2:-}" = "missing" ]; then
  shift 2
  has_w=0; has_m=0; has_l=0; has_p=0
  for a in "$@"; do
    case "$a" in
      --windows) has_w=1 ;;
      --mac) has_m=1 ;;
      --linux) has_l=1 ;;
      *:*) has_p=1 ;;
      *) exec ${shSq(process.execPath)} -e 'import { missingWanted } from ${JSON.stringify(join(root, "scripts/native.ts"))}; const only = ${JSON.stringify(only ?? null)}; for (const [p, t] of missingWanted(process.argv.slice(1))) if (!only || only.includes(p + ":" + t)) console.log(p + ":" + t);' -- "$@" ;;
    esac
  done
  seen=" "
  emit() {
    case "$seen" in *" $1 "*) ;; *) seen="$seen$1 "; ${filterEmit} ;; esac
  }
  if [ "$has_w" = 1 ]; then for p in ${allWinSpecs.join(" ")}; do emit "$p"; done; fi
  if [ "$has_m" = 1 ]; then for p in ${allMacSpecs.join(" ")}; do emit "$p"; done; fi
  if [ "$has_l" = 1 ]; then for p in ${allLinuxSpecs.join(" ")}; do emit "$p"; done; fi
  for a in "$@"; do
    case "$a" in --windows|--mac|--linux) ;; *) case " ${allDefaultSpecs.join(" ")} " in *" $a "*) emit "$a" ;; esac ;; esac
  done
  if [ "$has_w$has_m$has_l$has_p" = "0000" ]; then for p in ${allDefaultSpecs.join(" ")}; do emit "$p"; done; fi
  exit 0
fi
exec ${shSq(process.execPath)} "$@"
`);
      chmodSync(join(bin, "node"), 0o755);
      writeFileSync(join(tmp, "plan"), Object.entries(flags).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
      const out = join(tmp, "out");
      writeFileSync(out, "");
      const res = await spawnAsync("bash", ["-euo", "pipefail", "-c", body], {
        cwd: root,
        env: { ...process.env, MAC_DESKTOP_BUILD: "false", MINI1: mini1, ...envVars, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: tmp, GITHUB_OUTPUT: out, GITHUB_REF: ref, GITHUB_EVENT_NAME: event },
      });
      assert.equal(res.status, 0, res.stderr + res.stdout);
      const kv: Record<string, string> = {};
      for (const line of readFileSync(out, "utf8").split("\n")) { const eq = line.indexOf("="); if (eq > 0) kv[line.slice(0, eq)] = line.slice(eq + 1); }
      return kv;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };
  const macDefaults = allMacSpecs.filter((p) => !/^(pion-reader|cli|updater|station-pion):/.test(p)).sort();
  for (const [mini1, runner] of [["off", '"macos-26"'], ["on", '["self-hosted","quick"]']] as const) {
    const main = await run(mini1, "refs/heads/main", {});
    assert.equal(main.natives_mac_runner, runner);
    assert.deepEqual(main.missing_mac_list!.split(" ").sort(), macDefaults);
    assert.equal(main.branch_manifests, "");
  }

  // a queue run names natives-mac's manifest
  const queue = await run("off", "refs/heads/gh-readonly-queue/main/pr-42", { check_mac: "true" }, "merge_group");
  assert.ok(queue.branch_manifests!.split(" ").includes("natives-mac"), queue.branch_manifests);

  // a branch with no Mac checks: nothing planned
  const quiet = await run("off", "refs/heads/feat/x", { check_mac: "false" });
  assert.equal(quiet.missing_mac_list, "");
  assert.equal(quiet.natives_mac, "ready");
  assert.doesNotMatch(quiet.branch_manifests!, /natives-mac/);

  // main-natives-linux.yml's plan: publish-mac's list and runner
  const mn = readFileSync(join(root, ".github/workflows/main-natives-linux.yml"), "utf8");
  const mnScript = /      - id: plan\n        env:\n          GH_TOKEN: \$\{\{ github\.token \}\}\n        run: \|\n((?:          .*\n|\n)+?)\n  publish:/.exec(mn)![1]!.replace(/^          /gm, "");
  const mnRun = async (mini1: string, missing: string[]) => {
    const tmp = mkdtempSync(join(tmpdir(), "mn-mac-matrix-"));
    try {
      const bin = join(tmp, "bin");
      mkdirSync(bin);
      writeFileSync(join(tmp, "missing.txt"), missing.join("\n") + "\n");
      writeFileSync(join(bin, "node"), `#!/bin/sh\ncat "${join(tmp, "missing.txt")}"\n`);
      chmodSync(join(bin, "node"), 0o755);
      writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n");
      chmodSync(join(bin, "gh"), 0o755);
      const out = join(tmp, "out");
      writeFileSync(out, "");
      const res = await spawnAsync("bash", ["-c", mnScript.replace(/\$\{\{ vars\.MINI1 \}\}/g, mini1)], {
        cwd: root,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: out, GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REPOSITORY: "AFK-surf/monoid", GITHUB_SHA: "deadbeef" },
      });
      assert.equal(res.status, 0, res.stderr + res.stdout);
      const kv: Record<string, string> = {};
      for (const line of readFileSync(out, "utf8").split("\n")) { const eq = line.indexOf("="); if (eq > 0) kv[line.slice(0, eq)] = line.slice(eq + 1); }
      return kv;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };
  const mnOff = await mnRun("off", ["launcher:darwin-arm64", "helper:darwin-arm64", "pion-reader:darwin-arm64"]);
  assert.equal(mnOff.mac_runner, '"macos-26"');
  assert.equal(mnOff.missing_mac_list, "launcher:darwin-arm64 helper:darwin-arm64");
  assert.equal(mnOff.missing_mac_reader_list, "pion-reader:darwin-arm64");
  assert.equal((await mnRun("on", ["launcher:darwin-arm64"])).mac_runner, '["self-hosted","quick"]');
  assert.equal((await mnRun("off", ["pion-reader:darwin-arm64"])).missing_mac_list, "");
  assert.equal((await mnRun("off", [])).missing_mac_list, "");
});
});

test("rustEnv: Cargo and its build.rs never get PION_TOKEN, whatever else the process has", () => {
  const had = Object.hasOwn(process.env, "PION_TOKEN");
  const before = process.env.PION_TOKEN;
  try {
    process.env.PION_TOKEN = "ghs_secret";
    const env = rustEnv({ CARGO_TARGET_DIR: "/tmp/t" });
    assert.equal("PION_TOKEN" in env, false);
    assert.equal(env.CARGO_TARGET_DIR, "/tmp/t");
    assert.equal(env.CARGO_INCREMENTAL, "0");
    assert.equal(process.env.PION_TOKEN, "ghs_secret", "the process keeps its own");
  } finally {
    if (had) process.env.PION_TOKEN = before;
    else delete process.env.PION_TOKEN;
  }
});

test("check-linux keeps native handoff and bounds history only on explicit planner approval", () => {
  const yaml = readFileSync(join(root, ".github/workflows/pipeline.yml"), "utf8");
  const linux = yaml.split("\n  check-linux:\n")[1]!.split(/\n  [a-z][a-z0-9-]*:\n/)[0]!;
  assert.ok(linux.includes("uses: ./.github/actions/natives"));
  assert.ok(linux.includes("PLAN_RANGE: ${{ needs.plan.outputs.range }}"));
  const block = linux.match(/^          hist_log=\$\(mktemp\)\n[\s\S]*?^          trap - EXIT$/m)![0].replace(/^ {10}/gm, "");
  for (const [flag, expectHist, expectPnpm] of [
    ["true", "scripts/git-history.sh --bounded main / 1", 0],
    ["false", "scripts/git-history.sh main /", 3],
    ["", "scripts/git-history.sh main /", 3],
  ] as const) {
    const tmp = mkdtempSync(join(tmpdir(), "cl1-hist-"));
    try {
      const bin = join(tmp, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "pnpm"), `#!/usr/bin/env bash\necho "$*" >> "${join(tmp, "pnpm")}"\nexit "\${STUB_PNPM_RC:-0}"\n`, { mode: 0o755 });
      const stub = `bash() { echo "$* / \${GIT_HISTORY_REQUIRE_ANCESTOR:-}" >> "${join(tmp, "hist")}"; exit "\${STUB_HIST_RC:-0}"; }\n`;
      const body = block.replaceAll("${{ needs.plan.outputs.check_linux_bounded }}", flag);
      const res = spawnSync("bash", ["-euo", "pipefail", "-c", stub + body], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GIT_HISTORY_REQUIRE_ANCESTOR: "" },
      });
      assert.equal(res.status, 0, res.stderr + res.stdout);
      assert.equal(readFileSync(join(tmp, "hist"), "utf8").trim(), expectHist);
      const pnpmCalls = existsSync(join(tmp, "pnpm")) ? readFileSync(join(tmp, "pnpm"), "utf8").trim().split("\n") : [];
      assert.equal(pnpmCalls.length, expectPnpm);
      if (flag !== "true") {
        // Error from either background job must fail the step instead of proceeding to check.sh.
        for (const [hRc, pRc, want] of [[7, 0, 7], [0, 9, 9]] as const) {
          const failRes = spawnSync("bash", ["-euo", "pipefail", "-c", stub + body], {
            encoding: "utf8",
            env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GIT_HISTORY_REQUIRE_ANCESTOR: "", STUB_HIST_RC: String(hRc), STUB_PNPM_RC: String(pRc) },
          });
          assert.equal(failRes.status, want);
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("prebuild.yml again reruns failed pull_request and push runs across consumer workflows", { skip: process.platform === "win32" }, (t) => {
  const yaml = readFileSync(join(root, ".github/workflows/prebuild.yml"), "utf8");
  const again = yaml.split("\n  again:\n")[1]!.split(/\n  [a-z][a-z0-9-]*:\n/)[0]!;
  const block = again.match(/^        run: \|\n([\s\S]*)$/m)?.[1]?.replace(/^ {10}/gm, "");
  assert.ok(block, "missing again run block");
  const dir = mkdtempSync(join(tmpdir(), "prebuild-again-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), logFile = join(dir, "gh.log");
  mkdirSync(bin, { recursive: true });
  const realJq = spawnSync("which", ["jq"], { encoding: "utf8" }).stdout.trim();
  assert.ok(realJq, "jq must be installed");
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${logFile}"
cmd="$1 $2"
shift 2
wf=""
jq_expr=""
ev_filter=""
id=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -w) wf="$2"; shift 2 ;;
    --jq) jq_expr="$2"; shift 2 ;;
    --event) ev_filter="$2"; shift 2 ;;
    -R|--commit|-L|--json) shift 2 ;;
    --failed) shift ;;
    *) [ -z "$id" ] && id="$1"; shift ;;
  esac
done
case "$cmd" in
  "run list")
    case "$wf" in
      pipeline.yml) json='[{"databaseId":101,"event":"merge_group"},{"databaseId":102,"event":"pull_request"}]' ;;
      preview.yml) json='[{"databaseId":201,"event":"workflow_dispatch"}]' ;;
      pion-station-main.yml) json='[{"databaseId":301,"event":"workflow_dispatch"},{"databaseId":302,"event":"pull_request"}]' ;;
      pion-ui.yml) json='[{"databaseId":401,"event":"merge_group"},{"databaseId":402,"event":"push"}]' ;;
      *) json='[]' ;;
    esac
    if [ -n "$ev_filter" ]; then
      json="$(printf '%s' "$json" | "${realJq}" -c --arg ev "$ev_filter" '[.[] | select(.event == $ev)]')"
    fi
    printf '%s' "$json" | "${realJq}" -r "$jq_expr"
    ;;
  "run view")
    case "$id" in
      102) json='{"workflowName":"pipeline","status":"completed","conclusion":"failure"}' ;;
      302) json='{"workflowName":"pion-station-main","status":"completed","conclusion":"failure"}' ;;
      402) json='{"workflowName":"pion-ui","status":"completed","conclusion":"success"}' ;;
      *) exit 96 ;;
    esac
    printf '%s' "$json" | "${realJq}" -r "$jq_expr"
    ;;
  "run rerun")
    echo "rerun:$id" >> "${logFile}.reruns"
    ;;
  *) exit 95 ;;
esac
`);
  chmodSync(join(bin, "gh"), 0o755);
  const res = spawnSync("bash", ["-euo", "pipefail", "-c", block], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOME: dir,
      GITHUB_REPOSITORY: "AFK-surf/monoid",
      GITHUB_SHA: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
      GH_TOKEN: "fixture",
    },
  });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.match(res.stdout, /preview\.yml: no run of deadbeefdeadbeefdeadbeefdeadbeefdeadbeef/);
  assert.match(res.stdout, /pion-ui: completed success \(run 402\)/);
  const reruns = existsSync(`${logFile}.reruns`) ? readFileSync(`${logFile}.reruns`, "utf8").trim().split("\n") : [];
  assert.deepEqual(reruns, ["rerun:102", "rerun:302"], res.stdout + "\n" + readFileSync(logFile, "utf8"));
});
