// Schedule the longer checks first, including the two downloads for the tree test. The four compilers share the same
// slots as the other checks.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

type Check = readonly [name: string, script: string];
export const checks: Check[] = [
  ["Admin wrappers", String.raw`node scripts/native.ts run cli -- node --test test/stillfail-admin-wrapper.test.ts`],
  ["Installer diagnostics", String.raw`node --test --test-name-pattern='the Windows installer reports the new process|Extract-ZipMember and Expand-ZipFast|searches no modules|a home with other than ASCII' cloud/test/install-windows.test.ts`],
  ["Two installers at once", String.raw`node --test cloud/test/install-windows-waiting.test.ts`],
  ["Agent tree", String.raw`cc=gcc; command -v gcc > /dev/null || cc=clang
# (with std/proc's own spawn, of the revision the workspace links)
rev=$(sed -n 's/^proc = .*rev = "\([0-9a-f]\{40\}\)".*/\1/p' pion/station-host/pion.toml)
mkdir -p "$RUNNER_TEMP/std-proc"
curl -fsSL --retry 3 -o "$RUNNER_TEMP/std-proc/pion_ioerr.h" "https://raw.githubusercontent.com/AFK-surf/pion/$rev/std/ioerr/csrc/pion_ioerr.h" &
header=$!
curl -fsSL --retry 3 -o "$RUNNER_TEMP/std-proc/proc_win.c" "https://raw.githubusercontent.com/AFK-surf/pion/$rev/std/proc/csrc/proc_win.c" &
source_pid=$!
failed=0
wait "$header" || failed=1
wait "$source_pid" || failed=1
test "$failed" = 0
"$cc" -std=c11 -O1 -I"$RUNNER_TEMP/std-proc" -o "$RUNNER_TEMP/tree_win_test.exe" pion/station-host/host_runtime/native/tree_win_test.c -lws2_32 -ladvapi32
"$RUNNER_TEMP/tree_win_test.exe"`],
  ["Station lifecycle", String.raw`node pion/station-host/tests/windows_lifecycle.mjs "$(cygpath -w "$(node scripts/native.ts file station-pion win32-x64)")"`],
  ["Turns as the station goes", String.raw`node pion/station-host/tests/windows_turns.mjs "$(cygpath -w "$(node scripts/native.ts file station-pion win32-x64)")" "$(cygpath -w "$(node scripts/native.ts file runner win32-x64)")"`],
  ["Terminals", String.raw`node pion/station-host/tests/windows_terminal.mjs "$(cygpath -w "$(node scripts/native.ts file station-pion win32-x64)")" "$(cygpath -w "$(node scripts/native.ts file runner win32-x64)")" "$(cygpath -w "$(node scripts/native.ts file mesh win32-x64)")"`],
  ["Model server", String.raw`node pion/station-host/tests/windows_model_server.mjs "$(cygpath -w "$(node scripts/native.ts file station-pion win32-x64)")" "$(cygpath -w "$(node scripts/native.ts file runner win32-x64)")"`],
  ["Runner", String.raw`cd station && node ../scripts/native.ts run runner pion-reader -- node --import ./test/setup-env.mjs --test test/runner-windows.test.ts`],
  ["Identity", String.raw`cc=gcc; command -v gcc > /dev/null || cc=clang
"$cc" -std=c11 -O1 -o "$RUNNER_TEMP/identity_win_test.exe" pion/station-host/host_main/native/identity_win_test.c -lws2_32 -ladvapi32 -lbcrypt
"$RUNNER_TEMP/identity_win_test.exe"`],
  ["Job CLI", String.raw`cd station && node ../scripts/native.ts run cli -- node --import ./test/setup-env.mjs --test test/job-cli.test.ts`],
  ["Command lookup", String.raw`cc=gcc; command -v gcc > /dev/null || cc=clang
"$cc" -std=c11 -O1 -o "$RUNNER_TEMP/command_win_test.exe" pion/station-host/host_upkeep/native/command_win_test.c -lws2_32
"$RUNNER_TEMP/command_win_test.exe"`],
  ["Shared wake", String.raw`cc=gcc; command -v gcc > /dev/null || cc=clang
"$cc" -std=c11 -O1 -o "$RUNNER_TEMP/net_wake_win_test.exe" pion/station-host/host_native/native/net_wake_win_test.c -lws2_32 -lbcrypt
"$RUNNER_TEMP/net_wake_win_test.exe"`],
  ["Runner connection", String.raw`cc=gcc; command -v gcc > /dev/null || cc=clang
"$cc" -std=c11 -O1 -o "$RUNNER_TEMP/runner_socket_win_test.exe" pion/station-host/host_sessions/native/runner_socket_win_test.c -lws2_32 -ladvapi32
"$RUNNER_TEMP/runner_socket_win_test.exe"`],
  ["Memory watch", String.raw`cc=gcc; command -v gcc > /dev/null || cc=clang
# The shared memory's directories watched (ReadDirectoryChangesW told through a socket pair), under a Chinese name.
"$cc" -std=c11 -O1 -o "$RUNNER_TEMP/memory_watch_win_test.exe" pion/station-host/host_upkeep/native/memory_watch_win_test.c -lws2_32 -ladvapi32
"$RUNNER_TEMP/memory_watch_win_test.exe"`],
  ["Runner's pid", String.raw`cc=gcc; command -v gcc > /dev/null || cc=clang
"$cc" -std=c11 -O1 -o "$RUNNER_TEMP/runner_proc_win_test.exe" pion/station-host/host_upkeep/native/runner_proc_win_test.c
"$RUNNER_TEMP/runner_proc_win_test.exe"`],
  ["Private writes", String.raw`cc=gcc; command -v gcc > /dev/null || cc=clang
"$cc" -std=c11 -O1 -o "$RUNNER_TEMP/share_files_win_test.exe" pion/station-host/host_upkeep/native/share_files_win_test.c -lws2_32
"$RUNNER_TEMP/share_files_win_test.exe"`],
  ["Connects' own files", String.raw`cc=gcc; command -v gcc > /dev/null || cc=clang
"$cc" -std=c11 -O1 -o "$RUNNER_TEMP/drive_write_win_test.exe" pion/station-host/host_connects/native/drive_write_win_test.c -ladvapi32 -lbcrypt -lntdll
"$RUNNER_TEMP/drive_write_win_test.exe"`],
  ["Reader", String.raw`out=$("$(node scripts/native.ts file pion-reader win32-x64)" --version)
echo "$out"
echo "$out" | grep -q 'modes:'
echo "$out" | grep -q 'target=win32-x64'`],
];

// A file per process keeps stdout and stderr together and drains even a large failing test's log.
export async function runChecks(bash: string, root: string, jobs: Check[], timeout = 180_000, log = console.log) {
  const pending = jobs.values();
  const summary: string[] = [];
  let failed = false;
  async function worker() {
    for (const [name, script] of pending) {
      const dir = mkdtempSync(join(root, "w-"));
      const path = join(dir, "output.log");
      const fd = openSync(path, "w");
      const start = performance.now();
      const child = spawn(bash, ["-eo", "pipefail", "-c", script], {
        env: { ...process.env, TMP: dir, TEMP: dir, TMPDIR: dir, RUNNER_TEMP: dir },
        stdio: ["ignore", fd, fd],
      });
      closeSync(fd);
      let error = "";
      const timer = setTimeout(() => {
        error = "timed out";
        // Git Bash may be waiting for a compiler or a test with children of its own.
        if (process.platform === "win32" && child.pid) {
          const r = spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { timeout: 10_000 });
          if (r.status === 0) return;
          error += ": " + (r.error?.message ?? r.stderr);
        }
        child.kill("SIGKILL");
      }, timeout);
      child.on("error", e => { error = e.message; });
      const status = await new Promise<number | NodeJS.Signals | null>(resolve => {
        child.once("close", (code, signal) => resolve(signal ?? code));
      });
      clearTimeout(timer);
      failed ||= !!error || status !== 0;
      const result = error || (typeof status === "string" ? status : "exit " + status);
      const line = `${name} (${Math.round(performance.now() - start)} ms, ${result})`;
      summary.push(line);
      log(`::group::${line}\n${readFileSync(path, "utf8")}\n::endgroup::`);
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  log(summary.join("\n"));
  return failed ? 1 : 0;
}

if (import.meta.main) process.exitCode = await runChecks(process.argv[2]!, process.env.RUNNER_TEMP!, checks);
