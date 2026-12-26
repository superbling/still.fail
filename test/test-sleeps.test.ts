// scripts/test-sleeps.ts: real waits in the tests are counted by file and held to a list that only falls.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MAIN_SCOPE_SOURCE, META_TRIGGER_SOURCE, PION_UNIT, PION_UNIT_SOURCE, SCOPE, baseCounts, judge, matchesFilter, parseCliArgs, parseDiffBaseMap, sideFiles, waits } from "../scripts/test-sleeps.ts";

test("each way of waiting on the wall is counted, a comment's and a test clock's not", () => {
  assert.equal(waits("await new Promise((r) => setTimeout(r, 50));"), 1);
  assert.equal(waits("const t = setInterval(f, 10);"), 1);
  assert.equal(waits("await sleep(5);\nawait waitFor(() => ok, 20_000);\nawait until(\"x\", () => ok);"), 3);
  assert.equal(waits("std::thread::sleep(Duration::from_millis(10));\ntokio::time::sleep(d).await;\nthread::sleep(d);", "client/shell/src/tests.rs"), 3);
  assert.equal(waits("let _ = sleep_ms(w, 10)", "pion/x/tests/a.pion"), 1);
  assert.equal(waits("usleep(1000); nanosleep(&ts, NULL);", "pion/x/tests/a.c"), 2);
  assert.equal(waits("// await sleep(5) once\n/**\n * setTimeout( in a doc\n */\nyield* Effect.sleep(\"1 second\");"), 0);
  assert.equal(waits("tokio::time::sleep(d).await; // test-clock: the runtime is paused", "client/shell/src/tests.rs"), 0);
  assert.equal(waits("const asleep = 1; isUntil(x); waitForever;"), 0);
});

test("the tests in scope, and what scripts/side.sh runs left out", () => {
  for (const f of ["station/test/a.test.ts", "cloud/test/a.test.ts", "test/b.test.ts", "e2e/peer.ts", "pion/station-host/tests/e2e/c.test.ts", "pion/station-host/host_connects/tests/src/d.pion", "client/shell/src/tests.rs"]) assert.ok(SCOPE.test(f), f);
  for (const f of ["station/assets/a.mjs", "cloud/src/a.ts", "station/side/a.test.ts", "client/shell/src/lib.rs", "pion/station-host/host_main/src/a.pion"]) assert.ok(!SCOPE.test(f), f);
  const side = sideFiles("run e2e/rigs.ts and pion/station-host/tests/steady/*.test.ts", ["e2e/rigs.ts", "e2e/peer.ts", "pion/station-host/tests/steady/load.test.ts", "pion/station-host/tests/e2e/x.test.ts"]);
  assert.deepEqual([...side].sort(), ["e2e/rigs.ts", "pion/station-host/tests/steady/load.test.ts"]);
});

test("the list holds each file at what it has: more, a new file, or less are off; lowering never raises", () => {
  const allow = { "a.ts": 3, "b.ts": 2, "gone.ts": 1 };
  const { off, lowered } = judge(new Map([["a.ts", 3], ["b.ts", 4], ["c.ts", 1]]), allow);
  assert.deepEqual(off, [
    { file: "b.ts", now: 4, allowed: 2 },
    { file: "c.ts", now: 1, allowed: undefined },
    { file: "gone.ts", now: 0, allowed: 1 },
  ]);
  assert.deepEqual(lowered, { "a.ts": 3, "b.ts": 2 });
  assert.deepEqual(judge(new Map([["a.ts", 2]]), { "a.ts": 3 }).off, [{ file: "a.ts", now: 2, allowed: 3 }]);
  assert.deepEqual(judge(new Map([["a.ts", 3]]), { "a.ts": 3 }).off, []);
});

test("read as code: a call in a string or a comment is none, a space before the arguments is a call", () => {
  // TypeScript, by its parser
  assert.equal(waits('assert.equal(waits("await sleep(5);"), 1);\nconst s = `setTimeout(f, 1)`;'), 0);
  assert.equal(waits("await sleep (5);\nsetTimeout\t(f, 1);\nawait until<string>(look, ok);"), 3);
  assert.equal(waits("x.sleep(5); Effect.sleep(5); await x.waitFor(ok);"), 1);
  // Each syntax must reach the parser even when it is the only call in the file.
  assert.equal(waits("until<string>(look, ok)"), 1);
  for (const file of ["x.ts", "x.js"]) {
    for (const src of ["obj.waitFor?.(ok)", "sleep_ms /* delay */ (1)", "sleep_us // next line\n(2)",
      "until\u0085(ready)", "setInterval\u200b(f, 10)", "// sleep\nw\\u0061itFor(ok)"]) {
      assert.equal(waits(src, file), 1, src);
    }
    assert.equal(waits("const untilNext = 0; const sleep = fn; const f = obj.waitFor;", file), 0);
  }
  // Rust, Pion and C, by their tokens
  assert.equal(waits('let s = "thread::sleep(d)"; // sleep(d)\n/* sleep(d) /* nested */ sleep(d) */\nlet r = r#"sleep(d)"#;', "client/shell/src/tests.rs"), 0);
  assert.equal(waits("std::thread::sleep (d);\nlet c = 'x'; fn f<'a>(x: &'a str) { tokio::time::sleep(d).await }", "client/shell/src/tests.rs"), 2);
  assert.equal(waits('let s = "sleep_ms(w, 1)"\nlet _ = sleep_ms (w, 10) // sleep_ms(w, 1)\n#|sleep_ms(w, 1)', "pion/x/tests/a.pion"), 1);
  assert.equal(waits('printf("usleep(1)"); /* usleep(1) */ usleep (1000);', "pion/x/tests/a.c"), 1);
});

test("against the base, each changed file counted again by this counter: a wait added fails, whatever else changed", () => {
  const counts = new Map([["a.ts", 2], ["b.ts", 1], ["c.ts", 1]]);
  const allow = { "a.ts": 2, "b.ts": 1, "c.ts": 1 };
  // a change (the counter or the lexer among it) that added a wait to a.ts and raised its allowance with it, and a
  // new file c.ts with one; b.ts lost none
  const base = new Map([["a.ts", 1], ["b.ts", 1], ["c.ts", 0]]);
  assert.deepEqual(judge(counts, allow, base).raised, [
    { file: "a.ts", now: 2, was: 1 },
    { file: "c.ts", now: 1, was: 0 },
  ]);
  assert.deepEqual(judge(counts, allow, new Map([["a.ts", 3], ["b.ts", 1], ["c.ts", 1]])).raised, []);
  // no base (`check.sh all`): the counts against the list alone
  assert.deepEqual(judge(counts, allow).raised, []);
  // the base's text counted by this counter: a wait the base had in a string is none there either
  assert.deepEqual(baseCounts(["t.ts", "new.ts"], (f) => (f === "t.ts" ? 'const s = "sleep(1)";\nawait sleep(1);' : undefined)), new Map([["t.ts", 1], ["new.ts", 0]]));
});

test("what scripts/side.sh runs is read from its commands, never its comments", () => {
  const tracked = ["e2e/rigs.ts", "station/test/a.test.ts", "station/test/b.test.ts", "station/test/c.test.ts"];
  const sh = [
    "# station/test/a.test.ts is not the side run's, though this comment names it",
    "  run e2e/rigs.ts   # and station/test/b.test.ts named after a command",
    'echo "#station/test/c.test.ts" # a quoted # is no comment',
  ].join("\n");
  assert.deepEqual([...sideFiles(sh, tracked)].sort(), ["e2e/rigs.ts", "station/test/c.test.ts"]);
});

test("parseDiffBaseMap follows renames (R) to their old path and keeps copies (C) and other statuses on the new path", () => {
  const nul = [
    "M", "a.ts",
    "A", "new.ts",
    "D", "gone.ts",
    "R099", "old/moved.rs", "pion/x/tests/moved.rs",
    "R098", "old/a.rs", "pion/x/tests/a.c",
    "R099", "docs/a.md", "pion/x/tests/a.ts",
    "C100", "old/copied.rs", "pion/x/tests/copied.rs",
    "",
  ].join("\0");
  assert.deepEqual(
    [...parseDiffBaseMap(nul).entries()],
    [
      ["a.ts", "a.ts"],
      ["new.ts", "new.ts"],
      ["gone.ts", "gone.ts"],
      ["pion/x/tests/moved.rs", "old/moved.rs"],
      ["pion/x/tests/a.c", "pion/x/tests/a.c"],
      ["pion/x/tests/a.ts", "pion/x/tests/a.ts"],
      ["pion/x/tests/copied.rs", "pion/x/tests/copied.rs"],
    ],
  );
  const diffMap = parseDiffBaseMap("R099\0old/moved.rs\0pion/x/tests/moved.rs\0");
  const baseFiles = new Map<string, string>([
    ["old/moved.rs", "fn t() { std::thread::sleep(d); }"],
  ]);
  const readBase = (f: string) => baseFiles.get(diffMap.get(f) ?? f);
  const base = baseCounts([...diffMap.keys()], readBase);
  assert.deepEqual(base, new Map([["pion/x/tests/moved.rs", 1]]));
  // Pure rename with unchanged waits passes when allow.json records the migrated baseline.
  const same = judge(new Map([["pion/x/tests/moved.rs", 1]]), { "pion/x/tests/moved.rs": 1 }, base);
  assert.deepEqual(same.off, []);
  assert.deepEqual(same.raised, []);
  // Adding even one wait during rename still fails `raised`, even if allow.json is raised in lockstep.
  const plusOne = judge(new Map([["pion/x/tests/moved.rs", 2]]), { "pion/x/tests/moved.rs": 2 }, base);
  assert.deepEqual(plusOne.off, []);
  assert.deepEqual(plusOne.raised, [{ file: "pion/x/tests/moved.rs", now: 2, was: 1 }]);
});

test("pion unit *_test.pion files are in scope and checked inline via check.sh without parser gate", () => {
  const unitFiles = [
    "pion/station-host/host_sessions/src/foo_test.pion",
    "pion/app/packages/sfpages/src/bar_wbtest_test.pion",
    "pion/client-core/packages/sync/src/baz_test.pion",
  ];
  for (const f of unitFiles) {
    assert.ok(SCOPE.test(f), `SCOPE must cover ${f}`);
    assert.equal(waits("let _ = usleep(1000)", f), 1);
    assert.equal(waits("sleep_ms(w, 10)", f), 1);
    assert.equal(waits("sleep(1)", f), 1);
    assert.equal(waits("x.sleep(1)\n// sleep(1)\nsleep(1) // test-clock: fake clock", f), 0);
    assert.equal(waits('extern "C" fn usleep(usec : Int) -> Int\nfn Fake::until(self : Fake) -> Unit {}', f), 0);
    assert.equal(waits("fn until(&self, what: &str) {}", "client/shell/src/tests.rs"), 0);
    const raised = judge(new Map([[f, 1]]), { [f]: 1 }, new Map([[f, 0]])).raised;
    assert.deepEqual(raised, [{ file: f, now: 1, was: 0 }]);
  }
  assert.ok(!SCOPE.test("pion/station-host/host_sessions/src/foo.pion"));
  assert.ok(!SCOPE.test("pion/app/packages/sfpages/src/bar_test.pion.bak"));

  const checkSh = readFileSync(new URL("../scripts/check.sh", import.meta.url), "utf8");
  const mainMatch = checkSh.match(/sleeps_main='([^']+)'/);
  assert.ok(mainMatch, "scripts/check.sh must define sleeps_main for parser_gates");
  const mainTrigger = new RegExp(mainMatch[1]!);
  for (const f of unitFiles) {
    assert.equal(mainTrigger.test(f), false, `sleeps_main must not send ${f} to parsed()`);
  }
  assert.equal(mainTrigger.test("pion/station-host/tests/e2e/c.test.ts"), true);
  assert.equal(mainTrigger.test("client/shell/src/tests.rs"), true);
  assert.match(checkSh, /step --inline "the tests' real waits only fall \(pion unit tests\)" index node scripts\/test-sleeps\.ts --only-pion-unit \$sleeps_base/);
});

test("CLI filter flags (--without-pion-unit, --only-pion-unit) partition scope and reject --write", () => {
  const pionOnly = parseCliArgs(["--only-pion-unit"]);
  assert.equal(pionOnly.onlyPionUnit, true);
  assert.equal(pionOnly.withoutPionUnit, false);
  assert.equal(matchesFilter("pion/app/packages/sfpages/src/bar_test.pion", pionOnly), true);
  assert.equal(matchesFilter("pion/station-host/host_sessions/src/foo_test.pion", pionOnly), true);
  assert.equal(matchesFilter("pion/app/tests/e2e/foo.ts", pionOnly), false);
  assert.equal(matchesFilter("station/test/a.test.ts", pionOnly), false);

  const base = parseCliArgs(["--without-pion-unit"]);
  assert.equal(matchesFilter("pion/app/packages/sfpages/src/bar_test.pion", base), false);
  assert.equal(matchesFilter("pion/station-host/tests/e2e/foo.test.ts", base), true);
  assert.equal(matchesFilter("station/test/a.test.ts", base), true);

  assert.throws(() => parseCliArgs(["--without-pion-unit", "--only-pion-unit"]), /cannot be combined/);
  assert.throws(() => parseCliArgs(["--write", "--without-pion-unit"]), /cannot be combined/);
  assert.throws(() => parseCliArgs(["--write", "--only-pion-unit"]), /cannot be combined/);
  assert.throws(() => parseCliArgs(["--base"]), /requires a git ref/);
  assert.throws(() => parseCliArgs(["--bogus"]), /unknown argument/);
});

test("aliases imported or required from timer modules are counted without matching unrelated delay/pause functions", () => {
  // Named imports across all four module specifiers, including setInterval and string export names.
  assert.equal(waits('import { setTimeout as delay } from "node:timers/promises";\nawait delay(10);'), 1);
  assert.equal(waits('import { setTimeout as pause } from "timers/promises";\nawait pause(20);'), 1);
  assert.equal(waits('import { setInterval as every } from "node:timers";\nevery(10);'), 1);
  assert.equal(waits('import { "setTimeout" as wait } from "timers";\nwait(cb, 10);'), 1);
  // Alias used before its import line (module-scoped hoisting).
  assert.equal(waits('export const run = () => delay(5);\nimport { setTimeout as delay } from "node:timers/promises";'), 1);
  // Default and namespace imports, including property access, bracket access, destructuring, and .promises.
  assert.equal(waits('import timers from "node:timers/promises";\nawait timers.setTimeout(10);\nawait timers["setInterval"](5);'), 2);
  assert.equal(waits('import * as timers from "timers/promises";\nconst { setTimeout: pause } = timers;\nconst d = timers.setTimeout;\nawait pause(1); await d(2); await timers.setTimeout(3);'), 3);
  assert.equal(waits('import * as timers from "node:timers";\nconst { setTimeout: pause } = timers.promises;\nawait pause(1);'), 1);
  // CommonJS require() and dynamic import() forms (including var escaping an if block).
  assert.equal(waits('const { setTimeout: delay } = require("node:timers/promises");\nawait delay(10);', "x.cjs"), 1);
  assert.equal(waits('const { promises: { setTimeout: pause } } = require("node:timers");\nawait pause(10);', "x.js"), 1);
  assert.equal(waits('const d = require("timers/promises").setTimeout;\nawait d(10);', "x.js"), 1);
  assert.equal(waits('async function f() { const { setTimeout: pause } = await import("node:timers/promises"); await pause(10); }', "x.mjs"), 1);
  assert.equal(waits('if (ok) { var { setTimeout: pause } = require("node:timers/promises"); }\npause(10);', "x.js"), 1);
  assert.equal(waits('import timers = require("node:timers/promises");\nawait timers.setTimeout(10);', "x.ts"), 1);
  // Named imports for promises/default re-export the timer namespace.
  assert.equal(waits('import { promises as t } from "node:timers";\nconst { setTimeout: pause } = t;\nawait pause(10);'), 1);
  assert.equal(waits('import { default as t } from "node:timers/promises";\nconst { setTimeout: pause } = t;\nawait pause(10);'), 1);
  // Alias re-binding propagates alias status, while shadowing blocks it.
  assert.equal(waits('import { setTimeout as delay } from "node:timers/promises";\nconst pause = delay;\nawait pause(10);'), 1);
  assert.equal(waits('import { setTimeout as delay } from "node:timers/promises";\nfunction f(delay: () => void) { const pause = delay; pause(); }'), 0);
  // Waits inside destructuring defaults and computed property keys must still be counted.
  assert.equal(waits('const { wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = opts;'), 1);
  assert.equal(waits('const { a = setTimeout(f, 1), b: [c = sleep(5)] } = opts;'), 2);
  assert.equal(waits('const { [await until(ok)]: x } = o;'), 1);
  // test-clock: skips alias calls just like direct calls.
  assert.equal(waits('import { setTimeout as delay } from "node:timers/promises";\nawait delay(10); // test-clock: fake clock\nawait delay(20);'), 1);
  // Non-timer local functions, strings, comments, type-only imports, and setImmediate must NOT be counted.
  assert.equal(waits('function delay(ms: number) { return ms; }\nconst pause = () => 0;\ndelay(10); pause();'), 0);
  assert.equal(waits('const delay = paced();\nassert.equal(delay(0, { a: 80 }), 0);'), 0);
  assert.equal(waits('import type { setTimeout as delay } from "node:timers/promises";\ndelay(1);'), 0);
  assert.equal(waits('import { setImmediate as nextTick } from "node:timers/promises";\nawait nextTick();'), 0);
  assert.equal(waits('import { setTimeout as delay } from "node:timers/promises";\nconst s = "delay(10)"; // delay(20)\nfunction f() { const delay = () => 1; delay(); }\nfunction g(delay: () => void) { delay(); }\nfunction h() { function delay() {} delay(); }\ntry {} catch (delay) { (delay as () => void)(); }\nfor (const delay of xs) { delay(); }\nawait delay(30);'), 1);
  // Adding a timer-alias wait fails --base check even if allow.json is raised in lockstep.
  const before = baseCounts(["a.ts"], () => 'import { setTimeout as delay } from "node:timers/promises";\nawait delay(10);');
  const after = new Map([["a.ts", waits('import { setTimeout as delay } from "node:timers/promises";\nawait delay(10);\nawait delay(20);')]]);
  assert.deepEqual(judge(after, { "a.ts": 2 }, before).raised, [{ file: "a.ts", now: 2, was: 1 }]);
  // A tested pace of that name, called as the replica's own test calls it, is no wait.
  assert.equal(waits('const delay = paced();\nassert.equal(delay(1000, { recentCpu: 50 }), 0);\nassert.equal(delay(1000, { recentCpu: 80 }), 1000);'), 0);
});

test("scripts/check.sh sleeps_main stays aligned with SCOPE including cloud/test/", () => {
  const checkSh = readFileSync(new URL("../scripts/check.sh", import.meta.url), "utf8");
  const m = checkSh.match(/^sleeps_main='([^']+)'$/m);
  assert.ok(m, "sleeps_main found in scripts/check.sh");
  assert.equal(m[1], `${MAIN_SCOPE_SOURCE}|${META_TRIGGER_SOURCE}`, "sleeps_main stays strictly identical to test-sleeps.ts exports");
  const inlineBlock = checkSh.match(/STILLFAIL_TEST_SLEEPS_WITHOUT_PION_UNIT:-}" != 1 \] &&\s+touches '([^']+)' &&/);
  assert.ok(inlineBlock, "inline pion-unit trigger found in scripts/check.sh");
  assert.equal(inlineBlock[1], `${PION_UNIT_SOURCE}|${META_TRIGGER_SOURCE}`, "check.sh inline pion-unit trigger stays strictly identical to test-sleeps.ts exports");
  const sleepsMain = new RegExp(m[1]!);
  for (const f of [
    "station/test/a.test.ts",
    "cloud/test/lifecycle.test.ts",
    "test/b.test.ts",
    "e2e/peer.ts",
    "pion/station-host/tests/e2e/c.test.ts",
    "client/shell/src/tests.rs",
    "client/shell/tests/iroh_transport_contract.rs",
    "libs/mesh-transport/tests/backup_timing_matrix.rs",
    "station/native/rescue/tests/direct_dial_security.rs",
  ]) {
    assert.ok(SCOPE.test(f), `SCOPE matches ${f}`);
    assert.ok(sleepsMain.test(f), `sleeps_main matches ${f}`);
  }
  for (const f of [
    "pion/app/native/station_own_test.c",
    "pion/station-host/host_upkeep/native/command_win_test.c",
    "pion/station-main/packages/station_sys/native/station_sys_test.c",
  ]) {
    assert.ok(SCOPE.test(f), `SCOPE matches ${f}`);
    assert.ok(PION_UNIT.test(f), `PION_UNIT matches ${f}`);
    assert.ok(!sleepsMain.test(f), `sleeps_main excludes inline unit test ${f}`);
  }
  for (const f of [
    "station/assets/a.mjs",
    "cloud/src/a.ts",
    "client/shell/src/lib.rs",
    "libs/mesh-transport/src/lib.rs",
    "station/native/rescue/src/lib.rs",
  ]) {
    assert.ok(!SCOPE.test(f), `SCOPE excludes ${f}`);
    assert.ok(!sleepsMain.test(f), `sleeps_main excludes ${f}`);
  }
  const cSide = sideFiles(
    "cc -o out pion/client-core/packages/core_abi/native/core_abi_test.c # pion/app/native/station_own_test.c",
    ["pion/client-core/packages/core_abi/native/core_abi_test.c", "pion/app/native/station_own_test.c"],
  );
  assert.deepEqual([...cSide], ["pion/client-core/packages/core_abi/native/core_abi_test.c"]);
  // sideFiles requires whole shell argument boundaries (allows quotes, `=`, globs, and leading `../`).
  const boundedSide = sideFiles(
    [
      'cc pion/x_test.cpp nested/pion/x_test.c nested/../pion/x_test.c pion/x_test.c.in',
      'run "../pion/station-host/tests/peer_multistation_e2e.mjs" FILE=pion/ok_test.c pion/glob/*.test.ts',
    ].join("\n"),
    [
      "pion/x_test.c",
      "pion/station-host/tests/peer_multistation_e2e.mjs",
      "pion/ok_test.c",
      "pion/glob/a.test.ts",
    ],
  );
  assert.deepEqual(
    [...boundedSide].sort(),
    ["pion/glob/a.test.ts", "pion/ok_test.c", "pion/station-host/tests/peer_multistation_e2e.mjs"],
  );
  // C function definitions are skipped while calls are counted, and Win32 Sleep/SleepEx count as waits.
  assert.equal(waits("static int until(int (*fn)(void)) { return fn(); }\nint main(void) { return until(ok); }", "pion/app/native/a_test.c"), 1);
  assert.equal(waits("Sleep(1000);\nSleepEx(100, 0);\nx.Sleep(1);\n// Sleep(5)", "pion/app/native/b_test.c"), 2);
  // Editing scripts/check.sh alone still runs test/test-sleeps.test.ts, and check.sh disables path quoting.
  const selfTestMatch = checkSh.match(/if \[ \$tests_ran = 0 \] && touches '([^']+)'; then\s+parsed "the tests' real waits check's own test"/);
  assert.ok(selfTestMatch, "scripts/check.sh must trigger test/test-sleeps.test.ts");
  assert.equal(new RegExp(selfTestMatch[1]!).test("scripts/check.sh"), true);
  assert.match(checkSh, /git -c core\.quotePath=false diff --name-only "\$range"/);
  assert.match(checkSh, /git -c core\.quotePath=false ls-files/);
  // An unregistered setTimeout/sleep in cloud/test/ is rejected by both allowlist and --base checks.
  const file = "cloud/test/new-wait.test.ts";
  assert.ok(SCOPE.test(file) && sleepsMain.test(file));
  const after = new Map([[file, waits("await new Promise((r) => setTimeout(r, 10));\nawait sleep(5);", file)]]);
  const res = judge(after, {}, baseCounts([file], () => ""));
  assert.deepEqual(res.off, [{ file, now: 2, allowed: undefined }]);
  assert.deepEqual(res.raised, [{ file, now: 2, was: 0 }]);
});
