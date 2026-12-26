// scripts/timers.ts: a line that sets a timer going says which it is with "timer:"; one that says so, or sets none, passes.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { addedLines, gitShowSpec, untold, untoldIn } from "../scripts/timers.ts";

const POLLS = [
  "const id = setInterval(() => look(), 5_000);",
  "await this.ctx.storage.setAlarm(Date.now() + POLL_MS);",
  "yield* Effect.sleep(Duration.seconds(5));",
  "Stream.tick(\"5 seconds\").pipe(Stream.mapEffect(() => look))",
  "Effect.repeat(look, Schedule.spaced(\"1 minute\"))",
  "Effect.schedule(look, Schedule.windowed(\"1 minute\"))",
  "Schedule.duration(\"5 minutes\")",
  "Schedule.cron(\"*/5 * * * *\")",
  "Effect.forever(look)",
  "const again = () => { look(); setTimeout(again, 60_000); };",
  "wall.every(MINUTE, look)",
  "this.every(this.timing.poll, look)",
];

test("each timer untold is refused", () => {
  for (const line of POLLS) assert.deepEqual(untold([line]), [`1:${line}`], line);
});

test("a timer that says which it is passes", () => {
  for (const line of POLLS) assert.deepEqual(untold([`${line} // timer: a heartbeat`]), [], line);
});

test("what sets no timer passes: a list's every, a word in a name", () => {
  assert.deepEqual(untold(["if (rows.every((r) => r.ok)) return;", "const sleepy = 1;", "type Schedule = string;", "alarmAt(x)"]), []);
});

test("each untold line is numbered from 1 among what was added", () => {
  assert.deepEqual(untold(["const a = 1;", "setInterval(f, 1);"]), ["2:setInterval(f, 1);"]);
});

test("read as code: a space before the arguments is a call, a call in a string or a comment is none", () => {
  for (const line of ["setTimeout (again, 60_000);", "const id = setInterval\t(look, 5_000);", "yield* Effect.sleep (\"5 seconds\");", "this.ctx.storage.setAlarm (at);", "wall.every (MINUTE, look)"]) {
    assert.deepEqual(untold([line]), [`1:${line}`], line);
  }
  for (const line of ['const help = "call setInterval(f, 1) to poll";', "// setTimeout(again, 1) would poll", "const s = `Schedule.spaced(\"1 minute\")`;", "/* Effect.repeat(look) */ const a = 1;"]) {
    assert.deepEqual(untold([line]), [], line);
  }
});

test("a whole file is read, and a timer whose lines a change touched is told: one written over lines too", () => {
  const file = "export async function f() {\n  await Effect\n    .sleep(12);\n  const id = setInterval(look, 5_000); // timer: a heartbeat\n}\n";
  // the change added the line `.sleep(12)` alone
  assert.deepEqual(untoldIn(file, new Set([3])), ["2:  await Effect"]);
  // one the change did not touch, or one that says which it is, passes
  assert.deepEqual(untoldIn(file, new Set([1])), []);
  assert.deepEqual(untoldIn(file, new Set([4])), []);
  assert.deepEqual(untoldIn("await Effect // timer: a deadline\n  .sleep(12);\n", new Set([2])), []);
});

test("the lines a unified diff adds, file by file", () => {
  const diff = "diff --git a/cloud/src/a.ts b/cloud/src/a.ts\n--- a/cloud/src/a.ts\n+++ b/cloud/src/a.ts\n@@ -3,0 +4,2 @@ x\n+a\n+b\n@@ -10 +12 @@\n-c\n+d\ndiff --git a/cloud/src/gone.ts b/cloud/src/gone.ts\n--- a/cloud/src/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-e\n";
  assert.deepEqual([...addedLines(diff)].map(([f, s]) => [f, [...s]]), [["cloud/src/a.ts", [4, 5, 12]]]);
});

test("gitShowSpec avoids double colon for the index", () => {
  assert.equal(gitShowSpec(":", "cloud/src/a.ts"), ":cloud/src/a.ts");
  assert.equal(gitShowSpec("HEAD", "cloud/src/a.ts"), "HEAD:cloud/src/a.ts");
});

test("CLI --at : reads staged files from the git index", () => {
  const tmp = mkdtempSync(join(tmpdir(), "timers-test-"));
  const script = fileURLToPath(new URL("../scripts/timers.ts", import.meta.url));
  const file = "cloud/src/a.ts";
  // Strip inherited GIT_* vars (e.g. GIT_INDEX_FILE / GIT_DIR during pre-commit hooks) so git operates only on `tmp`.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  try {
    mkdirSync(join(tmp, "cloud/src"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: tmp, env });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: tmp, env });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmp, env });

    writeFileSync(join(tmp, file), "export const a = 1;\n");
    execFileSync("git", ["add", file], { cwd: tmp, env });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: tmp, env });

    writeFileSync(join(tmp, file), "export const a = 1;\nsetInterval(() => {}, 5_000);\n");
    execFileSync("git", ["add", file], { cwd: tmp, env });
    const diffUntold = execFileSync("git", ["diff", "--cached", "-U0"], { cwd: tmp, env, encoding: "utf8" });
    const resUntold = spawnSync(process.execPath, [script, "--at", ":"], { cwd: tmp, env, input: diffUntold, encoding: "utf8" });
    assert.equal(resUntold.status, 1);
    assert.match(resUntold.stdout, /cloud\/src\/a\.ts:2:/);
    assert.doesNotMatch(resUntold.stderr, /fatal:/);

    writeFileSync(join(tmp, file), "export const a = 1;\nsetInterval(() => {}, 5_000); // timer: a heartbeat\n");
    execFileSync("git", ["add", file], { cwd: tmp, env });
    const diffTold = execFileSync("git", ["diff", "--cached", "-U0"], { cwd: tmp, env, encoding: "utf8" });
    const resTold = spawnSync(process.execPath, [script, "--at", ":"], { cwd: tmp, env, input: diffTold, encoding: "utf8" });
    assert.equal(resTold.status, 0);
    assert.equal(resTold.stdout, "");
    assert.doesNotMatch(resTold.stderr, /fatal:/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
