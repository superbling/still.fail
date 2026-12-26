// `pnpm test`: the cloud's tests, with the Workers bundled once for all of them (test/bundles.ts) rather than by
// each file's process. Arguments go to `node --test`; any not starting with "-" are the files to run instead of all.
// The tests stay on tsx: the sources import each other without extensions (some 250 imports), which Node's own
// TypeScript does not resolve. This file and test/bundles.ts import none, so Node runs them itself.
import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { BUNDLES_ENV, writeBundles } from "./bundles.ts";

// Slowest files' weights (ms) for longest-processing-time (LPT) shard packing across worker processes
// (reflecting post-warmSlot reuse timings so shell/oracle/timer-bound files balance evenly against harness files).
const FILE_WEIGHT_MS: Record<string, number> = {
  "test/install-rollback.test.ts": 25000,
  "test/org-oracle.test.ts": 19500,
  "test/lifecycle.test.ts": 19000,
  "test/install.test.ts": 16000,
  "test/install-move.test.ts": 12500,
  "test/events.test.ts": 12500,
  "test/workspaces.test.ts": 10000,
  "test/memberships.test.ts": 10000,
  "test/lock-coordination.test.ts": 10000,
  "test/org-rbac.test.ts": 9500,
  "test/sockets.test.ts": 9000,
  "test/feedback.test.ts": 9000,
  "test/relay-rollup.test.ts": 8500,
  "test/admin-scale-last-seen.test.ts": 8500,
  "test/revoked-events.test.ts": 8000,
  "test/admin.test.ts": 7500,
  "test/admin-scale-cursors.test.ts": 7500,
  "test/org-security.test.ts": 7500,
  "test/org-ui-config.test.ts": 7000,
  "test/admin-hardening.test.ts": 6500,
  "test/push.test.ts": 6000,
  "test/provision-keys.test.ts": 6000,
  "test/rigs.test.ts": 6000,
  "test/admin-scale.test.ts": 6000,
  "test/telemetry.test.ts": 5500,
  "test/key-revocation.test.ts": 5000,
  "test/org-hardening.test.ts": 5000,
  "test/hub-load.test.ts": 5000,
  "test/afk-login.test.ts": 4500,
  "test/org-pbt.test.ts": 3000,
};
const DEFAULT_WEIGHT_MS = 1000;

const args = process.argv.slice(2);
const flags = args.filter((a) => a.startsWith("-"));
const named = args.filter((a) => !a.startsWith("-"));
// Each file by name, never a glob.
const files = (() => {
  if (named.length > 0) return named;
  const all = readdirSync("test").filter((f) => f.endsWith(".test.ts")).sort().map((f) => `test/${f}`);
  return all.sort((a, b) => (FILE_WEIGHT_MS[b] ?? DEFAULT_WEIGHT_MS) - (FILE_WEIGHT_MS[a] ?? DEFAULT_WEIGHT_MS));
})();

// Each harness's Miniflare keeps its Durable Objects' SQLite in a directory of its own under the temporary directory,
// and SQLite syncs every write it commits: on a Linux disk (CI's, a btrfs one) that was half of a test's time
// (revoked-events.test.ts: 25 s, 12 s on tmpfs). On Linux the run's temporary directory is in memory, where a sync
// costs nothing; what is written and read is the same. (A Mac's sync does not wait for the disk.)
const memory = (() => {
  if (process.platform !== "linux") return null;
  try {
    accessSync("/dev/shm", constants.W_OK);
    return "/dev/shm";
  } catch {
    return null;
  }
})();
const dir = mkdtempSync(join(memory ?? tmpdir(), "stillfail-cloud-tests-"));
const bundles = join(dir, "bundles"), temporary = join(dir, "tmp");
let code = 1;
try {
  mkdirSync(bundles);
  mkdirSync(temporary);
  await writeBundles(bundles);
  process.env.NODE_COMPILE_CACHE ??= join(dir, "compile-cache");
  process.env.CLOUDFLARE_CF_FETCH_ENABLED ??= "false";
  // Strip host station-targeting variables so installer tests never act on the station running this suite.
  // Runner-owned settings (STILLFAIL_CLOUD_POOL_WORKER, STILLFAIL_NODE_TEST_JOBS, STILLFAIL_BROTLI_CACHE_DIR) stay intact.
  const sanitizedEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    "STILLFAIL_DATA",
    "STILLFAIL_ENROLL_TOKEN",
    "STILLFAIL_ENROLL_TOKEN_FILE",
    "STILLFAIL_ORIGIN",
    "STILLFAIL_CHANNEL",
    "STILLFAIL_RELEASE_SHA256",
    "STILLFAIL_NODE_SHA256",
    "STILLFAIL_RELEASE_BUILD",
    "STILLFAIL_ARCHIVE",
    "STILLFAIL_INSTALLER_HANDED",
    "STILLFAIL_INSTALL_LANG",
    "STILLFAIL_CONTAINER",
    "STILLFAIL_NO_RESCUE",
    "STILLFAIL_NO_DRAIN",
  ]) {
    delete sanitizedEnv[key];
  }
  if (flags.length === 0) {
    // LPT-sharded persistent workers (`--test-isolation=none`): each shard boots Node+tsx and one warm
    // Miniflare/workerd slot (`test/harness.ts`) once and reuses them across all files in that shard, eliminating
    // ~89 Node+tsx and ~68 workerd cold boots while keeping every test's DO/R2/env state isolated per harness gen.
    const workerEnv = {
      ...sanitizedEnv,
      [BUNDLES_ENV]: bundles,
      ...(memory ? { TMPDIR: temporary } : {}),
      STILLFAIL_CLOUD_POOL_WORKER: "1",
    };
    const parsedJobs = Number(process.env.STILLFAIL_NODE_TEST_JOBS);
    const concurrency = Math.max(1, Math.min(files.length, Number.isInteger(parsedJobs) && parsedJobs > 0 ? parsedJobs : availableParallelism()));
    const packLpt = (list: string[], count: number): { files: string[]; weight: number }[] => {
      const buckets = Array.from({ length: Math.max(1, Math.min(count, list.length)) }, () => ({ files: [] as string[], weight: 0 }));
      for (const file of list) {
        let best = buckets[0]!;
        for (let i = 1; i < buckets.length; i++) {
          if (buckets[i]!.weight < best.weight) best = buckets[i]!;
        }
        best.files.push(file);
        best.weight += FILE_WEIGHT_MS[file] ?? DEFAULT_WEIGHT_MS;
      }
      return buckets;
    };
    // Separate Miniflare/workerd harness files from pure Node/shell files so the I/O-bound shell tests
    // (install-rollback, install, install-move) run in lightweight ~50 MB shards without spawning extra workerd
    // processes, keeping peak RAM bounded while saturating all 4 vCPUs.
    const harnessFiles: string[] = [];
    const lightFiles: string[] = [];
    for (const file of files) {
      let usesHarness = false;
      try {
        usesHarness = readFileSync(file, "utf8").includes("./harness");
      } catch {
        usesHarness = true;
      }
      if (usesHarness) harnessFiles.push(file);
      else lightFiles.push(file);
    }
    const shards: { files: string[]; weight: number }[] =
      concurrency >= 4 && harnessFiles.length > 0 && lightFiles.length > 0
        ? (() => {
            const lightCount = Math.min(lightFiles.length, Math.min(2, Math.max(1, Math.floor(concurrency / 3))));
            const harnessCount = Math.max(1, concurrency - lightCount);
            return [...packLpt(harnessFiles, harnessCount), ...packLpt(lightFiles, lightCount)];
          })()
        : packLpt(files, concurrency);

    const startWall = performance.now();
    const workers = new Map<number, { child: ChildProcess; files: string[]; startedAt: number; lastLine: string }>();
    const totals = { tests: 0, suites: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
    let completedShards = 0;
    let failed = false;
    let signalled = false;

    const killWorker = (child: ChildProcess, signal: NodeJS.Signals) => {
      const pid = child.pid;
      if (pid === undefined || pid <= 0) return;
      if (process.platform !== "win32") {
        try {
          process.kill(-pid, signal);
          return;
        } catch {
          // Process group may already have exited; fall back to direct child kill.
        }
      }
      try {
        child.kill(signal);
      } catch {
        // Already exited.
      }
    };
    const recordLast = (worker: { lastLine: string }, line: string) => {
      const trimmed = line.trim();
      if (trimmed) worker.lastLine = trimmed.slice(0, 160);
    };

    const onSignal = (signal: NodeJS.Signals) => {
      if (signalled) {
        for (const w of workers.values()) killWorker(w.child, "SIGKILL");
        return;
      }
      signalled = true;
      const now = performance.now();
      const running = Array.from(
        workers.entries(),
        ([id, w]) => `shard#${id + 1}(${w.files.length} files, ${((now - w.startedAt) / 1000).toFixed(1)}s, last: ${w.lastLine || "none"})`,
      );
      console.error(`Cloud tests: ${completedShards}/${shards.length} shards complete, running: ${running.join(", ") || "none"}`);
      for (const w of workers.values()) killWorker(w.child, signal);
    };
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, onSignal);

    const SUMMARY_RE = /^ℹ (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)$/;
    const DURATION_RE = /^ℹ duration_ms /;

    try {
      await Promise.all(
        shards.map(
          (shard, id) =>
            new Promise<void>((resolve) => {
              if (shard.files.length === 0) {
                completedShards++;
                resolve();
                return;
              }
              const shardTimeout = Math.max(60000, Math.min(240000, shard.files.length * 30000));
              const child = spawn(
                process.execPath,
                [
                  "--import", "tsx",
                  "--test",
                  "--test-isolation=none",
                  "--test-concurrency=1",
                  `--test-timeout=${shardTimeout}`,
                  ...shard.files,
                ],
                { stdio: ["ignore", "pipe", "pipe"], env: workerEnv, detached: process.platform !== "win32" },
              );
              const worker = { child, files: shard.files, startedAt: performance.now(), lastLine: "" };
              workers.set(id, worker);
              let buf = "";
              let errBuf = "";
              child.stdout.setEncoding("utf8");
              child.stdout.on("data", (chunk: string) => {
                buf += chunk;
                let nl: number;
                while ((nl = buf.indexOf("\n")) !== -1) {
                  const line = buf.slice(0, nl);
                  buf = buf.slice(nl + 1);
                  recordLast(worker, line);
                  const m = SUMMARY_RE.exec(line);
                  if (m) {
                    totals[m[1] as keyof typeof totals] += Number(m[2]);
                  } else if (!DURATION_RE.test(line)) {
                    process.stdout.write(line + "\n");
                  }
                }
              });
              child.stderr.on("data", (chunk: Buffer) => {
                errBuf += chunk.toString("utf8");
                let nl: number;
                while ((nl = errBuf.indexOf("\n")) !== -1) {
                  const line = errBuf.slice(0, nl);
                  errBuf = errBuf.slice(nl + 1);
                  recordLast(worker, line);
                }
                process.stderr.write(chunk);
              });
              child.on("close", (exitCode, signal) => {
                if (buf) {
                  recordLast(worker, buf);
                  const m = SUMMARY_RE.exec(buf);
                  if (m) totals[m[1] as keyof typeof totals] += Number(m[2]);
                  else if (!DURATION_RE.test(buf)) process.stdout.write(buf + "\n");
                }
                if (errBuf) recordLast(worker, errBuf);
                workers.delete(id);
                completedShards++;
                if (!signalled && (exitCode !== 0 || signal !== null)) {
                  failed = true;
                  console.error(`✖ shard#${id + 1} exited with code=${exitCode ?? "null"} signal=${signal ?? "null"}`);
                }
                resolve();
              });
            }),
        ),
      );
      if (!signalled) {
        const durationMs = performance.now() - startWall;
        process.stdout.write(
          `ℹ tests ${totals.tests}\n` +
          `ℹ suites ${totals.suites}\n` +
          `ℹ pass ${totals.pass}\n` +
          `ℹ fail ${totals.fail}\n` +
          `ℹ cancelled ${totals.cancelled}\n` +
          `ℹ skipped ${totals.skipped}\n` +
          `ℹ todo ${totals.todo}\n` +
          `ℹ duration_ms ${durationMs}\n`,
        );
      }
    } finally {
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(signal, onSignal);
    }
    code = signalled ? 128 : failed || totals.fail > 0 ? 1 : 0;
  } else {
    const child = spawn(process.execPath, ["--import", "tsx", "--test", "--test-timeout=60000", ...flags, ...files], {
      stdio: "inherit",
      env: { ...sanitizedEnv, [BUNDLES_ENV]: bundles, ...(memory ? { TMPDIR: temporary } : {}) },
    });
    // ^C and a runner's stop reach the tests too (one process group); this waits for them to end before cleaning up.
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
    code = await new Promise<number>((resolve) => child.on("exit", (exit, signal) => resolve(exit ?? (signal ? 128 : 1))));
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exitCode = code;
