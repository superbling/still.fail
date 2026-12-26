import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// The station's test runner gives its files one Node compile cache for the run (station/test/run-files.mjs): a
// module a file before compiled is taken from it, one changed since is compiled again, errors keep their own file and
// line, a cache the caller names is the one used, and nothing is left in the scratch once the run ends.
test("a change to the station's test runner alone runs the station's suite", () => {
  const plan = execFileSync("bash", ["scripts/plan.sh"], { input: "station/test/run-files.mjs\n", encoding: "utf8" });
  assert.match(plan, /^station_tests=true$/m);
});

const skip = process.platform === "win32" ? "the station's suite runs on Linux and macOS" : false;
test("station files share one compile cache for the run; changes and errors stay the source's", { skip }, t => {
  const root = mkdtempSync(join(tmpdir(), "compile-cache-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "station");
  for (const dir of ["station/lib", "station/test", "tmp"]) mkdirSync(join(root, dir), { recursive: true });
  for (const f of ["run-files.mjs", "setup-env.mjs", "left-running.ts", "pion-pinned.ts"]) {
    copyFileSync(join("station/test", f), join(cwd, "test", f));
  }
  const write = (file: string, text: string) => writeFileSync(join(cwd, file), text);
  write("package.json", '{"type":"module"}');
  for (const name of ["same", "changed"]) write("lib/" + name + ".ts", "export const value: number = 1;\nexport const stack = new Error().stack;");
  // (files one at a time: the first's process has written the cache, at its exit, as the second begins)
  write("test/a-first.test.ts", `
    import assert from "node:assert/strict";
    import { getCompileCacheDir } from "node:module";
    import { test } from "node:test";
    test("first", async () => {
      assert.ok(getCompileCacheDir(), "a compile cache");
      assert.ok(!getCompileCacheDir().startsWith(process.env.STILLFAIL_TEST_TMP), "beside the scratch, not in it");
      const same = await import("../lib/same.ts");
      assert.equal(same.value, 1);
      assert.ok(same.stack.includes("/lib/same.ts:2:"), same.stack);
      console.log("cache", getCompileCacheDir());
    });
  `);
  write("test/b-second.test.ts", `
    import assert from "node:assert/strict";
    import { readdirSync, writeFileSync } from "node:fs";
    import { getCompileCacheDir } from "node:module";
    import { test } from "node:test";
    test("second", async () => {
      assert.ok(readdirSync(getCompileCacheDir(), { recursive: true }).length > 0, "what the first compiled is there");
      const same = await import("../lib/same.ts");
      assert.equal(same.value, 1);
      assert.ok(same.stack.includes("/lib/same.ts:2:"), same.stack);
      writeFileSync("lib/changed.ts", "export const value: number = 2;");
      assert.equal((await import("../lib/changed.ts")).value, 2);
    });
  `);
  const run = (files: string[], env: Record<string, string> = {}) => {
    const result = spawnSync(process.execPath, ["./test/run-files.mjs", ...files], {
      cwd, encoding: "utf8",
      env: { PATH: process.env.PATH, TMPDIR: join(root, "tmp"), STILLFAIL_TEST_TMP_BASE: join(root, "tmp"), STILLFAIL_NODE_TEST_JOBS: "1", ...env },
    });
    assert.ifError(result.error);
    assert.deepEqual(readdirSync(join(root, "tmp")), [], "the run's scratch and cache are gone");
    return { status: result.status, log: result.stdout + result.stderr };
  };
  // Two files register tests in the same helper. Large weights make even short tests appear in the timing report.
  mkdirSync(join(root, "scripts"));
  writeFileSync(join(root, "scripts/station-slice.sh"), "test/one.test.ts:600 test/two.test.ts:600");
  write("test/helper.ts", 'import { test } from "node:test"; test("shared", () => {});');
  const entries = ["test/one.test.ts", "test/two.test.ts"];
  for (const file of entries) write(file, 'import "./helper.ts";');
  const timing = run(entries, { STILLFAIL_NODE_TEST_JOBS: "2", STILLFAIL_TEST_TIMING: "1" });
  assert.equal(timing.status, 0, timing.log);
  assert.match(timing.log, /\[timing\] station all: 2 files,/);
  for (const file of entries) assert.ok(timing.log.includes(file + ":"), timing.log);
  assert.doesNotMatch(timing.log, /helper\.ts:/);
  // (the second file changes changed.ts: a later run starts from it as written)
  const ok = run(["test/a-first.test.ts", "test/b-second.test.ts"]);
  assert.equal(ok.status, 0, ok.log);
  write("lib/changed.ts", "export const value: number = 1;\nexport const stack = new Error().stack;");
  const own = join(root, "own-cache");
  const kept = run(["test/a-first.test.ts", "test/b-second.test.ts"], { NODE_COMPILE_CACHE: own });
  assert.equal(kept.status, 0, kept.log);
  assert.ok(kept.log.includes("cache " + own), kept.log);
  assert.ok(readdirSync(own, { recursive: true }).length > 0, "the caller's cache is kept");
  write("lib/broken.ts", "const n: number = 1;\nconst bad: number = ;");
  write("lib/throws.ts", 'import assert from "node:assert/strict";\nconst n: number = 1;\nassert.equal(n, 2);');
  write("test/syntax.test.ts", 'import "../lib/broken.ts";');
  write("test/fail.test.ts", 'import "../lib/same.ts";\nawait import("../lib/throws.ts");');
  for (let i = 0; i < 2; i++) {
    const bad = run(["test/syntax.test.ts", "test/fail.test.ts"], { NODE_COMPILE_CACHE: own });
    assert.equal(bad.status, 1, bad.log);
    assert.match(bad.log, /broken\.ts:2\b/);
    assert.match(bad.log, /ERR_INVALID_TYPESCRIPT_SYNTAX/);
    assert.match(bad.log, /throws\.ts:3\b/);
    assert.match(bad.log, /ERR_ASSERTION/);
  }
});

test("slot-weighted scheduler bounds lock-fork-pool and rules-fork-runner concurrency", { skip }, t => {
  const root = mkdtempSync(join(tmpdir(), "slot-sched-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "station");
  for (const dir of ["scripts", "station/test", "tmp"]) mkdirSync(join(root, dir), { recursive: true });
  for (const f of ["run-files.mjs", "setup-env.mjs", "left-running.ts", "pion-pinned.ts"]) {
    copyFileSync(join("station/test", f), join(cwd, "test", f));
  }
  const write = (file: string, text: string) => writeFileSync(join(cwd, file), text);
  write("package.json", '{"type":"module"}');
  writeFileSync(join(root, "scripts/station-slice.sh"), 'core_weighted="test/cw.test.ts"\nlong="test/rfr.test.ts:7"\n');
  write("test/rules-fork-runner.ts", "export const RUNNER = true;\n");
  const makeTest = (name: string, extraImport: string, body: string) => write(`test/${name}`, `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
${extraImport}
const K = "LOCK_FORK_" + "WORKERS";
test("${name}", async () => {
  const dir = process.env.SLOT_LOG_DIR!;
  const log = (ev: string) => appendFileSync(join(dir, "events.jsonl"), JSON.stringify({ file: "${name}", ev, workers: process.env[K] ?? null, batch: process.env.STILLFAIL_TEST_BATCH ?? null }) + "\\n");
  const waitFor = async (flag: string) => {
    const deadline = Date.now() + 3000;
    while (!existsSync(join(dir, flag)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  };
  void waitFor;
  const slotCase = process.env.SLOT_CASE;
  log("start");
  ${body}
  log("end");
});
`);
  makeTest("cw.test.ts", "", `
    if (slotCase === "pack") {
      writeFileSync(join(dir, "cw-started"), "1");
      await waitFor("rfr-started");
      await waitFor("batch-started");
    }
  `);
  makeTest("rfr.test.ts", 'import { RUNNER } from "./rules-fork-runner.ts";', `
    void RUNNER;
    if (slotCase === "pack") {
      writeFileSync(join(dir, "rfr-started"), "1");
      await waitFor("cw-started");
    }
  `);
  for (const name of ["p1.test.ts", "p2.test.ts", "p3.test.ts", "p4.test.ts"]) {
    makeTest(name, "", `
      if (slotCase === "pack") writeFileSync(join(dir, "batch-started"), "1");
    `);
  }
  const files = ["test/p1.test.ts", "test/p2.test.ts", "test/p3.test.ts", "test/p4.test.ts", "test/rfr.test.ts", "test/cw.test.ts"];
  const runCase = (slotCase: string, jobs: string, caller?: string) => {
    const logDir = mkdtempSync(join(root, "case-"));
    const env: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      TMPDIR: join(root, "tmp"),
      STILLFAIL_TEST_TMP_BASE: join(root, "tmp"),
      STILLFAIL_NODE_TEST_JOBS: jobs,
      SLOT_LOG_DIR: logDir,
      SLOT_CASE: slotCase,
    };
    if (caller !== undefined) env.LOCK_FORK_WORKERS = caller;
    const res = spawnSync(process.execPath, ["./test/run-files.mjs", ...files], { cwd, encoding: "utf8", env });
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const evs = readdirSync(logDir).includes("events.jsonl")
      ? readFileSync(join(logDir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
      : [];
    const byFile = new Map<string, { workers: string | null; batch: string | null }>();
    for (const e of evs) if (e.ev === "start") byFile.set(e.file, { workers: e.workers, batch: e.batch });
    return { evs, byFile };
  };
  const checkBudget = (evs: { file: string; ev: string }[], jobs: number, poolCost: number) => {
    const active = new Set<string>();
    let maxCost = 0;
    let cwAndRfr = false;
    let cwAndBatch = false;
    for (const e of evs) {
      if (e.ev === "start") active.add(e.file);
      else active.delete(e.file);
      const batchActive = [...active].some((f) => f.startsWith("p"));
      const cost = (active.has("cw.test.ts") ? poolCost : 0) + (active.has("rfr.test.ts") ? poolCost : 0) + (batchActive ? 1 : 0);
      if (cost > maxCost) maxCost = cost;
      if (active.has("cw.test.ts") && active.has("rfr.test.ts")) cwAndRfr = true;
      if (active.has("cw.test.ts") && batchActive) cwAndBatch = true;
      assert.ok(cost <= jobs, `slot budget exceeded: ${cost} > ${jobs} (${[...active].join(",")})`);
    }
    return { maxCost, cwAndRfr, cwAndBatch };
  };

  // jobs=4 default: cw(2) + rfr(2) pack at cap 4, then batch(1) backfills beside cw(2).
  const pack = runCase("pack", "4");
  assert.equal(pack.byFile.get("cw.test.ts")?.batch, "1");
  assert.equal(pack.byFile.get("cw.test.ts")?.workers, "2");
  assert.equal(pack.byFile.get("rfr.test.ts")?.workers, "2");
  assert.equal(pack.byFile.get("p1.test.ts")?.workers, null);
  const packStats = checkBudget(pack.evs, 4, 2);
  assert.equal(packStats.cwAndRfr, true, "cw(2) and rfr(2) should run concurrently");
  assert.equal(packStats.cwAndBatch, true, "batch(1) should backfill while cw(2) still runs");

  // jobs=1 default: clamped to 1 worker and cost 1 (no deadlock, strictly serial).
  const one = runCase("serial", "1");
  assert.equal(one.byFile.get("cw.test.ts")?.workers, "1");
  assert.equal(one.byFile.get("rfr.test.ts")?.workers, "1");
  assert.equal(one.byFile.get("p1.test.ts")?.workers, null);
  assert.equal(checkBudget(one.evs, 1, 1).maxCost, 1);

  // Explicit LOCK_FORK_WORKERS=4 passthrough: exclusive cost=4.
  const four = runCase("exclusive", "4", "4");
  assert.equal(four.byFile.get("cw.test.ts")?.workers, "4");
  assert.equal(four.byFile.get("rfr.test.ts")?.workers, "4");
  assert.equal(four.byFile.get("p1.test.ts")?.workers, "4");
  const fourStats = checkBudget(four.evs, 4, 4);
  assert.equal(fourStats.cwAndRfr, false);
  assert.equal(fourStats.cwAndBatch, false);

  // Invalid caller values fall back to default only for fork-pool files.
  for (const bad of ["0", "foo"]) {
    const res = runCase("fallback", "4", bad);
    assert.equal(res.byFile.get("cw.test.ts")?.workers, "2");
    assert.equal(res.byFile.get("rfr.test.ts")?.workers, "2");
    assert.equal(res.byFile.get("p1.test.ts")?.workers, bad);
    checkBudget(res.evs, 4, 2);
  }
});

test("batched worker isolates per-file lifecycle hooks and resets the console", { skip }, t => {
  const root = mkdtempSync(join(tmpdir(), "batch-scope-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "station");
  for (const dir of ["scripts", "station/test", "tmp"]) mkdirSync(join(root, dir), { recursive: true });
  for (const f of ["run-files.mjs", "setup-env.mjs", "left-running.ts", "pion-pinned.ts"]) {
    copyFileSync(join("station/test", f), join(cwd, "test", f));
  }
  const write = (file: string, text: string) => writeFileSync(join(cwd, file), text);
  write("package.json", '{"type":"module"}');
  writeFileSync(join(root, "scripts/station-slice.sh"), 'long="test/a.test.ts:1 test/b.test.ts:1 test/c.test.ts:1 test/d.test.ts:1 test/e.test.ts:1"\n');
  const logFile = join(root, "order.jsonl");
  const logHelper = `import { appendFileSync } from "node:fs"; const rec = (v: string) => appendFileSync(${JSON.stringify(logFile)}, v + "\\n");`;
  write("test/a.test.ts", `
    import { after, before, test } from "node:test";
    ${logHelper}
    rec("a:toplevel");
    console.log = () => { rec("a:leaked-console"); };
    before(() => rec("a:before"));
    after(async () => {
      await new Promise((r) => setTimeout(r, 15));
      rec("a:after");
      console.error = () => { rec("a:leaked-error"); };
    });
    test("a1", () => rec("a:t1"));
  `);
  write("test/b.test.ts", `
    import assert from "node:assert/strict";
    import { after, test } from "node:test";
    ${logHelper}
    const origLog = console.log;
    const origErr = console.error;
    rec("b:toplevel");
    after(() => rec("b:after"));
    test("b1", () => {
      rec("b:t1");
      assert.equal(console.log, origLog);
      assert.equal(console.error, origErr);
      console.log("ok");
      console.error("ok");
    });
  `);
  write("test/c.test.ts", `
    import { after, test } from "node:test";
    import assert from "node:assert/strict";
    ${logHelper}
    after(() => rec("c:after"));
    test("c1", () => {
      rec("c:t1");
      assert.equal(process.env.STILLFAIL_TEST_BATCH, "1");
    });
  `);
  write("test/d.test.ts", `
    import { test } from "node:test";
    ${logHelper}
    test("d1", () => rec("d:t1"));
  `);
  write("test/e.test.ts", `
    import { test } from "node:test";
    ${logHelper}
    test("e1", () => rec("e:t1"));
  `);
  const runBatch = (files: string[]) => {
    writeFileSync(logFile, "");
    const res = spawnSync(process.execPath, ["./test/run-files.mjs", ...files], {
      cwd,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        TMPDIR: join(root, "tmp"),
        STILLFAIL_TEST_TMP_BASE: join(root, "tmp"),
        STILLFAIL_NODE_TEST_JOBS: "1",
        STILLFAIL_TEST_TIMING: "1",
      },
    });
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.deepEqual(readdirSync(join(root, "tmp")), [], "no scratch or wrapper left behind");
    const lines = readFileSync(logFile, "utf8").trim().split("\n");
    return { lines, out: res.stdout + res.stderr };
  };
  const ok = runBatch(["test/a.test.ts", "test/b.test.ts", "test/c.test.ts", "test/d.test.ts", "test/e.test.ts"]);
  assert.deepEqual(ok.lines, [
    "a:toplevel", "a:before", "a:t1", "a:after",
    "b:toplevel", "b:t1", "b:after",
    "c:t1", "c:after",
    "d:t1",
    "e:t1",
  ]);
  assert.match(ok.out, /\[timing\] station all: 5 files,/);
  assert.doesNotMatch(ok.out, /batch-entry-/);
  assert.ok(!ok.lines.some((l) => l.includes("leaked")), ok.lines.join(","));

  // A file that throws during top-level import fails only itself, runs cleanup, and lets later files pass.
  write("test/boom.test.ts", `import { test } from "node:test";\n${logHelper}\nrec("boom:toplevel");\nthrow new Error("top-level boom");\ntest("unreachable", () => {});\n`);
  writeFileSync(logFile, "");
  const bad = spawnSync(process.execPath, ["./test/run-files.mjs", "test/a.test.ts", "test/boom.test.ts", "test/b.test.ts", "test/d.test.ts", "test/e.test.ts"], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      TMPDIR: join(root, "tmp"),
      STILLFAIL_TEST_TMP_BASE: join(root, "tmp"),
      STILLFAIL_NODE_TEST_JOBS: "1",
      STILLFAIL_TEST_TIMING: "1",
    },
  });
  assert.ifError(bad.error);
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.deepEqual(readdirSync(join(root, "tmp")), [], "no scratch or wrapper left behind after failure");
  assert.deepEqual(readFileSync(logFile, "utf8").trim().split("\n"), [
    "a:toplevel", "a:before", "a:t1", "a:after",
    "boom:toplevel",
    "b:toplevel", "b:t1", "b:after",
    "d:t1",
    "e:t1",
  ]);
  assert.match(bad.stdout + bad.stderr, /top-level boom/);
  assert.match(bad.stdout + bad.stderr, /\[timing\] station all: 5 files,/);
});

test("a helper with hooks of its own keeps its users out of the shared batch", { skip }, t => {
  const root = mkdtempSync(join(tmpdir(), "batch-hook-helper-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "station");
  for (const dir of ["scripts", "station/test", "tmp"]) mkdirSync(join(root, dir), { recursive: true });
  for (const f of ["run-files.mjs", "setup-env.mjs", "left-running.ts", "pion-pinned.ts"]) {
    copyFileSync(join("station/test", f), join(cwd, "test", f));
  }
  const write = (file: string, text: string) => writeFileSync(join(cwd, file), text);
  write("package.json", '{"type":"module"}');
  writeFileSync(join(root, "scripts/station-slice.sh"), 'long="test/p1.test.ts:1 test/p2.test.ts:1 test/p3.test.ts:1 test/p4.test.ts:1"\n');
  const logFile = join(root, "cleanup.jsonl");
  const rec = `import { appendFileSync } from "node:fs"; const rec = (v: string) => appendFileSync(${JSON.stringify(logFile)}, v + "\\n");`;
  write("test/ran.ts", `${rec} export const ran = () => rec("batch:" + process.argv.slice(4).join(","));\n`);
  for (const n of [1, 2, 3, 4]) write(`test/p${n}.test.ts`, `import { test } from "node:test"; import { ran } from "./ran.ts"; test("p${n}", ran);\n`);
  write("test/hook-helper.ts", `import { after } from "node:test"; ${rec} export const HOOK = true; after(() => rec("hook:" + process.argv.slice(4).join(",")));\n`);
  write("test/hook-bridge.ts", `export { HOOK } from "./hook-helper.ts";\n`);
  write("test/hook-user.test.ts", `import assert from "node:assert/strict"; import { test } from "node:test"; import { HOOK } from "./hook-bridge.ts"; test("isolated", () => { void HOOK; assert.equal(process.env.STILLFAIL_TEST_BATCH, "1"); });\n`);

  const files = ["test/p1.test.ts", "test/p2.test.ts", "test/p3.test.ts", "test/p4.test.ts"];
  const res = spawnSync(process.execPath, ["./test/run-files.mjs", ...files, "test/hook-user.test.ts"], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      TMPDIR: join(root, "tmp"),
      STILLFAIL_TEST_TMP_BASE: join(root, "tmp"),
      STILLFAIL_NODE_TEST_JOBS: "1",
    },
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.deepEqual(readdirSync(join(root, "tmp")), []);
  // The four plain files share one process; the helper is imported through another file, and its user has its own.
  assert.deepEqual(readFileSync(logFile, "utf8").trim().split("\n"), [
    ...files.map(() => "batch:" + files.join(",")),
    "hook:test/hook-user.test.ts",
  ]);
});
