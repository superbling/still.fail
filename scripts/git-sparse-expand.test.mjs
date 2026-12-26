// scripts/git-sparse-expand.sh against a stand-in git that fails as GitHub's resets do: what it passes to git, how
// often it tries, and the exit status it returns. No network, no waits (retry delays of 0 s).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./git-sparse-expand.sh", import.meta.url));

// Runs the script with a fake git that fails (exit 128, curl 56 on stderr) for its first `failures` calls.
function run(t, args, failures, envExtra = {}, bodyOverride = null) {
  const dir = mkdtempSync(join(tmpdir(), "git-sparse-expand-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "calls"), count = join(dir, "count"), git = join(dir, "git");
  writeFileSync(count, "0");
  const body = bodyOverride ?? `if [ "$n" -le ${failures} ]; then
  echo "error: RPC failed; curl 56 GnuTLS recv error (-110): The TLS connection was non-properly terminated." >&2
  exit 128
fi`;
  writeFileSync(git, `#!/bin/sh
n=$(($(cat "${count}") + 1)); echo "$n" > "${count}"
printf '%s\\n' "$*" >> "${log}"
${body}
`);
  chmodSync(git, 0o755);
  const r = spawnSync("bash", [script, ...args], {
    encoding: "utf8", env: { ...process.env, GIT_BIN: git, GIT_SPARSE_RETRY_DELAYS: "0 0", ...envExtra },
  });
  let calls = [];
  try { calls = readFileSync(log, "utf8").trim().split("\n").filter(Boolean); } catch {}
  return { status: r.status, stderr: r.stderr, calls };
}

const paths = ["set", ".github", "scripts", "pion/station", "pion/app/native"];
const expected = "-c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 sparse-checkout " + paths.join(" ");

test("a reset on the first try is retried, passing every argument and the low-speed limits again", (t) => {
  const r = run(t, paths, 1);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls, [expected, expected]);
  assert.match(r.stderr, /sparse-checkout set failed \(exit 128\), attempt 1; retrying in 0s/);
});

test("a clean first try runs git once and says nothing", (t) => {
  const r = run(t, ["add", "/station/assets/", "/package.json"], 0);
  assert.equal(r.status, 0);
  assert.deepEqual(r.calls, ["-c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 sparse-checkout add /station/assets/ /package.json"]);
  assert.equal(r.stderr, "");
});

test("three failed tries return git's own exit status", (t) => {
  const r = run(t, ["disable"], 3);
  assert.equal(r.status, 128);
  assert.equal(r.calls.length, 3);
  assert.match(r.stderr, /sparse-checkout disable failed \(exit 128\) after 3 attempts/);
});

test("a missing or unknown subcommand fails at once without calling git", (t) => {
  for (const args of [[], ["list"], ["init", "--cone"], ["--set"]]) {
    const r = run(t, args, 0);
    assert.equal(r.status, 2, args.join(" "));
    assert.deepEqual(r.calls, [], args.join(" "));
    assert.match(r.stderr, /usage: git-sparse-expand\.sh set\|add\|disable/);
  }
});

test("first-try hang is killed by timeout (exit 124) and succeeds on retry", (t) => {
  const r = run(t, paths, 0, { GIT_SPARSE_TIMEOUT_SEC: "1" }, `if [ "$n" -le 1 ]; then
  sleep 10
fi`);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls, [expected, expected]);
  assert.match(r.stderr, /sparse-checkout set failed \(exit 124\), attempt 1; retrying in 0s/);
});
