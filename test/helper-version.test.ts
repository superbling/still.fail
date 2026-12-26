import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { agentDesktop, NATIVE, PLIST, refused, versionOf } from "../scripts/helper-version.ts";

test("a changed Helper goes in with a higher version alone", () => {
  assert.equal(versionOf(readFileSync(new URL(`../${PLIST}`, import.meta.url), "utf8")) > 1, true);
  assert.match(refused(["station/native/helper/Sources/StillfailHelper/Qcc.swift"], 2, 2)!, /raise CFBundleVersion .* to 3/);
  assert.match(refused(["vendor/PermissionFlow/Sources/PermissionFlow/PermissionFlow.swift"], 2, 2)!, /still 2/);
  assert.equal(refused(["station/native/helper/Sources/StillfailHelper/Qcc.swift", PLIST], 2, 3), null);
  assert.match(refused([PLIST], 3, 2)!, /only goes up/);
});

test("what does not reach the Helper asks nothing", () => {
  assert.equal(refused(["station/native/helper/Tests/StillfailHelperTests/QccTests.swift", "vendor/serve-sim/README.md", "pion/station-host/host_connects/src/helper_grants.pion"], 2, 2), null);
});

test("another agent-desktop in it is a change of the Helper", () => {
  const native = readFileSync(new URL(`../${NATIVE}`, import.meta.url), "utf8");
  const now = agentDesktop(native);
  assert.match(now!, /^\d+\.\d+\.\d+ \{ url: .*sha256: "[0-9a-f]{64}" \} \["agent-desktop", /);
  const other = (from: RegExp, to: string) => {
    const made = native.replace(from, to);
    assert.notEqual(made, native);
    return agentDesktop(made);
  };
  // Its release, the macOS build's checksum, a file more beside it: each asks a higher version, and is let in with one.
  for (const changed of [
    other(/(AGENT_DESKTOP_VERSION = ")[^"]+/, "$199.0.0"),
    other(/("darwin-arm64": \{ url: AGENT_DESKTOP_URL\("aarch64-apple-darwin"\), sha256: ")[0-9a-f]{64}/, `$1${"0".repeat(64)}`),
    other(/(AGENT_DESKTOP_FILES = \{ darwin: \[)/, '$1"another", '),
  ]) {
    assert.match(refused([NATIVE], 2, 2, [now, changed])!, /the agent-desktop in it.* still 2: raise CFBundleVersion/);
    assert.equal(refused([NATIVE, PLIST], 2, 3, [now, changed]), null);
  }
  // Windows', or anything else built there, is not in it.
  const windows = other(/("win32-x64": \{ url: AGENT_DESKTOP_URL\("x86_64-pc-windows-msvc"\), sha256: ")[0-9a-f]{64}/, `$1${"0".repeat(64)}`);
  assert.equal(refused([NATIVE], 2, 2, [now, windows]), null);
});
