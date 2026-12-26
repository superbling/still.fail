import { afterEach, beforeEach } from "node:test";
import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMainThread } from "node:worker_threads";
import { finishLeft, leftRunning, markTestFile, unix } from "./left-running.ts";
import { UNPINNED_PION } from "./pion-pinned.ts";

// Keep test-created files independent of the host's umask: a 077 machine writes new memory/skill files as 0600,
// which memory sync intentionally treats as private and refuses to sync. Only set on the main thread because
// worker_threads inherit --import and forbid process.umask(mask) (umask is already process-wide).
if (isMainThread && process.platform !== "win32") process.umask(0o022);

// A test that needs a custom CA sets it itself. Host trust overrides must not leak into the fake agents' environments.
for (const key of ["SSL_CERT_FILE", "SSL_CERT_DIR", "CODEX_CA_CERTIFICATE"]) delete process.env[key];
// Nor a station's front: a test station that found the launcher's socket would bind its own key on the host's endpoint.
delete process.env.STILLFAIL_MESH_FRONT;
// Nor the deployment's skills (agent-home.ts `siteSkills`: a Monoid Machine's, set for the station that runs the
// tests there): a test's agent homes get the station's own skills alone.
delete process.env.STILLFAIL_SITE_SKILLS;
// Nor what else that machine sets for its own station: its instructions (instructions.ts `readSiteInstructions`), its
// data directory (ops/files.ts `dataDir`, the default of a test that names none: the live station's), and the DSCP its
// mesh marks packets with (mesh/native.ts `meshDscpOf`: a test's mesh then dials as only an addon with `dialTcpDscp`
// can, and without one stops and starts again until the test times out). A test of them gives its own.
for (const key of ["STILLFAIL_SITE_INSTRUCTIONS", "STILLFAIL_DATA", "STILLFAIL_MESH_DSCP"]) delete process.env[key];
// Nor a Pion reader it was not given (`native.ts run pion-reader` gives one): a path where nothing is, which
// mb-reader.ts `pionBinary()` takes as the only one, so a developer's `pion/station/_build/` build is never picked up
// (pion-pinned.ts); an empty one too, which mb-reader.ts reads as none set. A test that removes it looks for one as a
// release would.
if (!process.env.STILLFAIL_PION_READER?.trim()) process.env.STILLFAIL_PION_READER = UNPINNED_PION;

// A refusal's code a client would not take is a bug stopped on, not dropped as a release drops it (api/request.ts).
process.env.STILLFAIL_STRICT_CODES = "1";

// Each run its own temporary directory, named to every test file's process (they inherit it from the runner, which
// makes it) and removed when the run ends: leftover files in a shared directory slow tests that list its parent. Short,
// for the sockets made in it (104 bytes on macOS). On Linux ci-node-tmp.sh provides a short, executable tmpfs
// directory for SQLite. Give each run its own child there, leaving the parent for the job to remove.
function makeTestTmp() {
  if (process.platform === "win32") return mkdtempSync(join(tmpdir(), "sft-"));
  const base = process.env.TMPDIR;
  if (process.platform === "linux" && base?.startsWith("/") && Buffer.byteLength(base) <= 32) {
    try {
      return mkdtempSync(join(base, "sft-"));
    } catch {
      // A stale or unwritable TMPDIR must not keep the tests from starting.
    }
  }
  return mkdtempSync("/tmp/sft-");
}

function makeWritableTree(p) {
  let st;
  try { st = lstatSync(p); } catch { return; }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    try { chmodSync(p, (st.mode & 0o777) | 0o700); } catch {}
    let entries;
    try { entries = readdirSync(p); } catch { return; }
    for (const name of entries) makeWritableTree(join(p, name));
  } else if (process.platform === "win32" && st.nlink === 1) {
    try { chmodSync(p, (st.mode & 0o777) | 0o600); } catch {}
  }
}

if (!process.env.STILLFAIL_TEST_TMP) {
  const own = makeTestTmp();
  process.env.STILLFAIL_TEST_TMP = own;
  process.env.TMPDIR = process.env.TMP = process.env.TEMP = own;
  process.on("exit", () => {
    makeWritableTree(own);
    rmSync(own, { recursive: true, force: true, maxRetries: 3 });
  });
}

// What a test file started is gone when it ends. The runner waits for the end of each file's output, and a process
// that file started with its output (a far side in a sandbox, a fake's helper, a `tail -f`) holds it while it lives:
// the whole run waits on it, past CI's time, every test passed. Each such process carries the file's mark in its
// environment. Any leak fails the file. Only signal processes we can still verify.
const mark = (process.env.NODE_TEST_CONTEXT === "child-v8" || process.env.STILLFAIL_TEST_BATCH === "1") && process.platform !== "win32" ? markTestFile() : undefined;
if (mark) {
  process.on("exit", () => {
    const left = leftRunning(mark);
    if (left.length === 0) return;
    process.exitCode = 1;
    // Each line gives the PID, the process name when available and the cleanup outcome.
    const report = finishLeft(left, unix(mark));
    const file = process.argv.find((a) => /\.test\.(ts|mjs)$/.test(a)) ?? "?";
    process.stderr.write(`${file}: left running after its tests:\n${report.map((l) => `  ${l}`).join("\n")}\n`);
  });
}

// A test that hangs says where (scripts/check.sh, stopped at CI's time, sends SIGUSR2 to each test file still running):
// the tests running and since when, else what keeps the process open after its tests (a hook, a leftover process or
// server), to $STILLFAIL_TEST_HUNG/<pid> or stderr. Waits on real processes have no deadline here: without this a hang
// said nothing but its file (41597210040: test/sandbox.test.ts).

/// The tests begun and not over, by what tells each apart: its name in full, since when, the test it is part of.
const running = new Map();
beforeEach((t) => void running.set(t, { name: t.fullName, at: Date.now() }));
afterEach((t) => void running.delete(t));
/// The tests of a `run()` in this process (run-files.mjs `--batch`), whose root the hooks above are not on: heard of
/// from its stream.
export function hearTests(stream) {
  stream.on("test:dequeue", ({ testId, parentId, name }) => {
    const parent = running.get(parentId);
    running.set(testId, { name: parent ? `${parent.name} > ${name}` : name, at: Date.now(), parentId });
  });
  stream.on("test:complete", ({ testId }) => void running.delete(testId));
}
// Node writes a diagnostic report on this signal in a test file's process otherwise.
process.report.reportOnSignal = false;
process.on("SIGUSR2", () => {
  const now = Date.now();
  // (one with a test of its own running is not said beside it)
  const parents = new Set([...running.values()].map((t) => t.parentId));
  const lines = [...running].filter(([id]) => !parents.has(id)).map(([, t]) => `test "${t.name}" running ${Math.round((now - t.at) / 1000)} s`);
  if (lines.length === 0) lines.push("no test running: a hook, or what its tests left open");
  for (const h of process._getActiveHandles()) {
    if (h?.constructor?.name === "ChildProcess") lines.push(`  child process ${h.pid}`);
    else if (h?.constructor?.name === "Server" && h.address?.()) lines.push(`  server listening at ${JSON.stringify(h.address())}`);
  }
  lines.push(`  resources: ${process.getActiveResourcesInfo().join(", ")}`);
  const text = `${process.argv.find((a) => /\.test\.(ts|mjs)$/.test(a)) ?? "?"}\n${lines.map((l) => `  ${l}`).join("\n")}\n`;
  const dir = process.env.STILLFAIL_TEST_HUNG;
  if (dir) writeFileSync(`${dir}/${process.pid}`, text);
  else process.stderr.write(text);
});
