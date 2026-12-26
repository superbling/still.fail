// What a test file left running, found by its mark (setup-env.mjs): on Linux read from /proc, here a /proc of the
// test's own, so it is the same on every machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { finishLeft, leftRunning, macEnvironment, macMatches, procFile, requireTestFile, type Processes, type ProcessRow, unix } from "./left-running.ts";
import { finishGroups, runnerPath, waitUnix } from "./kill-groups.ts";

function proc(entries: Record<string, { environ?: string; cmdline?: string }>): string {
  const root = mkdtempSync(join(process.env.STILLFAIL_TEST_TMP ?? "/tmp", "proc-"));
  // (what /proc has besides the processes, passed over)
  mkdirSync(join(root, "self"));
  writeFileSync(join(root, "uptime"), "1.0 1.0\n");
  for (const [pid, e] of Object.entries(entries)) {
    mkdirSync(join(root, pid));
    writeFileSync(join(root, pid, "stat"), pid + " (a ) b) S 7 12 " + "0 ".repeat(16) + "99 0");
    if (e.environ !== undefined) writeFileSync(join(root, pid, "environ"), e.environ);
    if (e.cmdline !== undefined) writeFileSync(join(root, pid, "cmdline"), e.cmdline);
  }
  return root;
}

test("Linux: the processes carrying the file's mark, each with its identity, from /proc", () => {
  const root = proc({
    // first in its environment
    "101": { environ: "STILLFAIL_TEST_FILE=7-1\0PATH=/bin\0", cmdline: "tail\0-f\0/tmp/x\0" },
    // among the rest
    "102": { environ: "HOME=/h\0STILLFAIL_TEST_FILE=7-1\0", cmdline: "node\0far.mjs\0" },
    // another file's mark, one that only begins with this one's, none at all
    "103": { environ: "STILLFAIL_TEST_FILE=8-1\0", cmdline: "node\0" },
    "104": { environ: "STILLFAIL_TEST_FILE=7-10\0", cmdline: "node\0" },
    "105": { environ: "PATH=/bin\0", cmdline: "sh\0" },
    // gone meanwhile (or another user's: unreadable)
    "106": {},
    "107": { environ: "PATH=/bin\0", cmdline: "echo\0STILLFAIL_TEST_FILE=7-1\0" },
    // a kernel thread: no environment, no command
    "2": { environ: "", cmdline: "" },
    // this process itself
    "7": { environ: "STILLFAIL_TEST_FILE=7-1\0", cmdline: "node\0--test\0" },
  });
  assert.deepEqual(leftRunning("7-1", { platform: "linux", proc: root, self: 7 }).sort((a, b) => a.pid - b.pid), [
    { pid: 101, ppid: 7, pgid: 12, start: "99" }, { pid: 102, ppid: 7, pgid: 12, start: "99" },
  ]);
  assert.deepEqual(leftRunning("9-9", { platform: "linux", proc: root, self: 7 }), []);
});

test("Linux: no /proc to read is nothing found", () => {
  assert.deepEqual(leftRunning("7-1", { platform: "linux", proc: "/nonexistent/proc", self: 7 }), []);
});

test("zombies are never signal targets", () => {
  const root = proc({ "101": { environ: "STILLFAIL_TEST_FILE=7-1\0" } });
  writeFileSync(join(root, "101", "stat"), "101 (a ) b) Z 7 12 " + "0 ".repeat(16) + "99 0");
  const io = unix("7-1", root, true);
  assert.deepEqual(io.list(), []);
  assert.equal(io.read(101), undefined);
  assert.deepEqual(leftRunning("7-1", { platform: "linux", proc: root, self: 7 }), []);
});

test("Linux: exiting/reaped tasks with pgid -1 in /proc/<pid>/stat are skipped while malformed stat still fails", () => {
  // Linux fs/proc/array.c do_task_stat() emits ppid=0 pgid=-1 sid=-1 when !pid_alive(task) during release_task().
  const root = proc({
    "101": { environ: "STILLFAIL_TEST_FILE=7-1\0" },
    "102": { environ: "STILLFAIL_TEST_FILE=7-1\0" },
    "103": { environ: "STILLFAIL_TEST_FILE=7-1\0" },
    "104": { environ: "STILLFAIL_TEST_FILE=7-1\0" },
  });
  writeFileSync(join(root, "101", "stat"), "101 (true) X 0 -1 -1 " + "0 ".repeat(15) + "63931 0\n");
  writeFileSync(join(root, "102", "stat"), "102 (sh) Z 0 -1 -1 " + "0 ".repeat(15) + "63932 0\n");
  // State can be read before release_task() unhashes the task, leaving a non-Z/X state with pgid -1.
  writeFileSync(join(root, "103", "stat"), "103 (sh) S 0 -1 -1 " + "0 ".repeat(15) + "63933 0\n");
  const io = unix("7-1", root, true);
  assert.deepEqual(io.list(), [{ pid: 104, ppid: 7, pgid: 12, start: "99" }]);
  assert.equal(io.read(101), undefined);
  assert.equal(io.read(102), undefined);
  assert.equal(io.read(103), undefined);
  assert.deepEqual(leftRunning("7-1", { platform: "linux", proc: root, self: 7 }), [{ pid: 104, ppid: 7, pgid: 12, start: "99" }]);

  const bad = proc({ "201": { environ: "STILLFAIL_TEST_FILE=7-1\0" } });
  writeFileSync(join(bad, "201", "stat"), "201 (sh) S 7 -2 -1 " + "0 ".repeat(15) + "99 0\n");
  assert.throws(() => unix("7-1", bad, true).read(201), /bad stat for pid 201/);
});

test("Linux: exit_mm() empty environ waits briefly and skips once gone, while a live foreign env -i process still fails closed", () => {
  // 1. Scan-phase exit_mm(): member has empty environ and non-Z stat, then completes exit_notify during short wait.
  {
    const root = proc({
      "42": { environ: "" },
      "43": { environ: "STILLFAIL_TEST_FILE=7-1\0" },
    });
    const base = unix("7-1", root, true);
    const sent: number[] = [];
    const waited: [number[], number][] = [];
    const errors: string[] = [];
    const io: Processes = {
      ...base, self: 10, parent: 9, unfinished: new Map(),
      kill: (pid) => {
        sent.push(pid);
        writeFileSync(join(root, String(pid), "stat"), `${pid} (sh) Z 7 12 ` + "0 ".repeat(16) + "99 0\n");
      },
    };
    finishGroups([12], 5000, () => io, (e) => errors.push(String(e)), (pids, ms) => {
      waited.push([pids, ms]);
      for (const pid of pids) {
        writeFileSync(join(root, String(pid), "stat"), `${pid} (sh) Z 7 12 ` + "0 ".repeat(16) + "99 0\n");
      }
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(sent, [43]);
    assert.equal(waited.length, 1);
    assert.deepEqual(waited[0]![0], [42]);
    assert.ok(waited[0]![1] > 0 && waited[0]![1] <= 50);
  }

  // 2. Send-phase exit_mm(): child loses mm (environ="") after its parent is killed, then exits during short wait.
  {
    const root = proc({
      "41": { environ: "STILLFAIL_TEST_FILE=7-1\0" },
      "42": { environ: "STILLFAIL_TEST_FILE=7-1\0" },
    });
    writeFileSync(join(root, "41", "stat"), "41 (sh) S 10 41 " + "0 ".repeat(16) + "99 0\n");
    writeFileSync(join(root, "42", "stat"), "42 (tail) S 41 41 " + "0 ".repeat(16) + "99 0\n");
    const base = unix("7-1", root, true);
    const sent: number[] = [];
    const waited: number[][] = [];
    const errors: string[] = [];
    const io: Processes = {
      ...base, self: 10, parent: 9, unfinished: new Map(),
      kill: (pid) => {
        sent.push(pid);
        writeFileSync(join(root, String(pid), "stat"), `${pid} (sh) Z 10 41 ` + "0 ".repeat(16) + "99 0\n");
        if (pid === 41) writeFileSync(join(root, "42", "environ"), "");
      },
    };
    finishGroups([41], 5000, () => io, (e) => errors.push(String(e)), (pids) => {
      waited.push(pids);
      for (const pid of pids) {
        writeFileSync(join(root, String(pid), "stat"), `${pid} (tail) Z 1 41 ` + "0 ".repeat(16) + "99 0\n");
      }
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(sent, [41]);
    assert.deepEqual(waited, [[42]]);
  }

  // 3. Live foreign env -i process (empty environ, still alive after short wait times out) must fail closed with Error: prefix.
  {
    const root = proc({ "45": { environ: "" } });
    const base = unix("7-1", root, true);
    const sent: number[] = [];
    const io: Processes = {
      ...base, self: 10, parent: 9, unfinished: new Map(),
      kill: (pid) => void sent.push(pid),
    };
    const prevCode = process.exitCode;
    const origWrite = process.stderr.write.bind(process.stderr);
    let stderr = "";
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stderr.write;
    try {
      finishGroups([12], 5000, () => io, undefined, () => {
        throw new Error("could not confirm exit of 45 (1)");
      });
      assert.equal(process.exitCode, 1);
    } finally {
      process.stderr.write = origWrite;
      process.exitCode = prevCode;
    }
    assert.deepEqual(sent, []);
    assert.match(stderr, /^Error: test process cleanup failed: unverified pid 45 why=empty stage=scan\n$/);
  }

  // 4. Mid-execve() race (e.g. WRAPPER's mv): environ is temporarily "" on first owns(), populated before exiting() runs.
  {
    const root = proc({ "46": { environ: "" } });
    const base = unix("7-1", root, true);
    const sent: number[] = [];
    const errors: string[] = [];
    let ownsCalls = 0;
    const io: Processes = {
      ...base, self: 10, parent: 9, unfinished: new Map(),
      owns: (pid) => {
        const res = base.owns(pid);
        if (pid === 46 && ++ownsCalls === 1) {
          writeFileSync(join(root, "46", "environ"), "STILLFAIL_TEST_FILE=7-1\0");
        }
        return res;
      },
      kill: (pid) => {
        sent.push(pid);
        writeFileSync(join(root, String(pid), "stat"), `${pid} (mv) Z 1 12 ` + "0 ".repeat(16) + "99 0\n");
      },
    };
    finishGroups([12], 5000, () => io, (e) => errors.push(String(e)), () => assert.fail("unexpected wait"));
    assert.deepEqual(errors, []);
    assert.deepEqual(sent, [46]);
  }
});

test("Linux: unverified pid reports sanitized comm, safe reason enum and stage without leaking env or cmdline", () => {
  const root = proc({
    "51": { environ: "SECRET=super-secret-value\0", cmdline: "node\0--token=leak\0" },
    "52": { environ: "STILLFAIL_TEST_FILE=7-1\0STILLFAIL_TEST_FILE=other\0" },
    "53": { environ: "STILLFAIL_TEST_FILE=other-file\0" },
    "54": {},
  });
  writeFileSync(join(root, "51", "comm"), "/private/path/sh\nname\n");
  writeFileSync(join(root, "52", "comm"), "tail\n");
  writeFileSync(join(root, "53", "comm"), "mv\n");
  writeFileSync(join(root, "54", "comm"), "sh\n");
  const base = unix("7-1", root, true);

  for (const [pid, expected] of [
    [51, "Error: unverified pid 51 comm=sh?name why=no-mark stage=scan"],
    [52, "Error: unverified pid 52 comm=tail why=multi-mark stage=scan"],
    [53, "Error: unverified pid 53 comm=mv why=other-mark stage=scan"],
    [54, "Error: unverified pid 54 comm=sh why=enoent stage=scan"],
  ] as const) {
    const errors: string[] = [];
    const io: Processes = {
      ...base, self: 10, parent: 9, unfinished: new Map(),
      list: () => [base.read(pid)!],
      kill: () => assert.fail("must not kill unverified pid"),
    };
    finishGroups([12], 5000, () => io, (e) => errors.push(String(e)),
      pid === 54 ? () => { throw new Error("timeout"); } : () => assert.fail("unexpected wait"));
    assert.deepEqual(errors, [expected]);
    assert.ok(!errors[0]!.includes("super-secret-value"));
    assert.ok(!errors[0]!.includes("other-file"));
    assert.ok(!errors[0]!.includes("leak"));
  }

  // Signal-stage unverified pid (e.g. eacces) includes stage=signal and safe why enum.
  const errors: string[] = [];
  let checks = 0;
  const io: Processes = {
    ...base, self: 10, parent: 9, unfinished: new Map(),
    list: () => [base.read(52)!],
    owns: () => ++checks === 1,
    whyUnowned: () => "eacces",
    kill: () => assert.fail("must not kill unverified pid"),
  };
  finishGroups([12], 5000, () => io, (e) => errors.push(String(e)), () => assert.fail("unexpected wait"));
  assert.deepEqual(errors, ["Error: unverified pid 52 comm=tail why=eacces stage=signal"]);
});

test("Linux: non-root task_dump_owner() EACCES during exit_mm() waits and skips once gone, while persistent EACCES fails closed", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  // 1. Exiting rm whose /proc/<pid>/environ returns EACCES (root-owned after exit_mm) disappears during short wait.
  {
    const root = proc({ "61": { environ: "" } });
    writeFileSync(join(root, "61", "comm"), "rm\n");
    chmodSync(join(root, "61", "environ"), 0o000);
    const base = unix("7-1", root, true);
    const sent: number[] = [];
    const waited: number[][] = [];
    const errors: string[] = [];
    const io: Processes = {
      ...base, self: 10, parent: 9, unfinished: new Map(),
      kill: (pid) => void sent.push(pid),
    };
    try {
      finishGroups([12], 5000, () => io, (e) => errors.push(String(e)), (pids) => {
        waited.push(pids);
        for (const pid of pids) {
          writeFileSync(join(root, String(pid), "stat"), `${pid} (rm) Z 1 12 ` + "0 ".repeat(16) + "99 0\n");
        }
      });
    } finally {
      chmodSync(join(root, "61", "environ"), 0o600);
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(sent, []);
    assert.deepEqual(waited, [[61]]);
  }

  // 2. Persistent foreign root/setuid process (EACCES still alive after short wait times out) must fail closed with why=eacces.
  {
    const root = proc({ "62": { environ: "" } });
    writeFileSync(join(root, "62", "comm"), "sudo\n");
    chmodSync(join(root, "62", "environ"), 0o000);
    const base = unix("7-1", root, true);
    const sent: number[] = [];
    const errors: string[] = [];
    const io: Processes = {
      ...base, self: 10, parent: 9, unfinished: new Map(),
      kill: (pid) => void sent.push(pid),
    };
    try {
      finishGroups([12], 5000, () => io, (e) => errors.push(String(e)), () => {
        throw new Error("could not confirm exit of 62 (1)");
      });
    } finally {
      chmodSync(join(root, "62", "environ"), 0o600);
    }
    assert.deepEqual(sent, []);
    assert.deepEqual(errors, ["Error: unverified pid 62 comm=sudo why=eacces stage=scan"]);
  }
});

test("macOS: only complete environment entries count, even with spaces or a fake argument", { skip: process.platform === "win32" }, () => {
  // Exercise the same parser on synthetic KERN_PROCARGS2 buffers. No live process lookup.
  const result = spawnSync("/usr/bin/python3", ["-I", "-c", String.raw`
${macEnvironment}
head = (2).to_bytes(4, sys.byteorder) + b"/bin/echo\0\0echo\0STILLFAIL_TEST_FILE=7-1\0"
def check(env, cut=0):
    buf = head + env
    return marked(buf, len(buf) - cut, "7-1")
assert not check(b"PATH=/bin\0")
assert not check(b"STILLFAIL_TEST_FILE=7-10\0")
assert not check(b"OTHER=x STILLFAIL_TEST_FILE=7-1 text\0")
assert check(b"STILLFAIL_TEST_FILE=7-1\0PATH=/bin\0")
assert not check(b"STILLFAIL_TEST_FILE=7-1\0STILLFAIL_TEST_FILE=other\0")
assert not check(b"STILLFAIL_TEST_FILE=7-1\0", cut=1)
assert not check(b"STILLFAIL_TEST_FILE=7-1\0OTHER=value\0", cut=1)
def denied(*args):
    ctypes.set_errno(errno.EPERM)
    return -1
assert matches(71, "7-1", denied) is False
def failing(at):
    def query(mib, n, dest, size, new, count):
        if (dest is None) == (at == "size"):
            ctypes.set_errno(errno.EIO)
            return -1
        ctypes.cast(size, ctypes.POINTER(ctypes.c_size_t))[0] = 64
        return 0
    return query
assert matches(71, "7-1", failing("size")) is None
assert matches(71, "7-1", failing("data")) is None
def broken(*args):
    ctypes.set_errno(errno.EFAULT)
    return -1
try:
    matches(71, "7-1", broken)
    assert False
except OSError as error:
    assert error.errno == errno.EFAULT
assert declare(denied).restype is ctypes.c_int
assert denied.argtypes == [ctypes.POINTER(ctypes.c_int), ctypes.c_uint, ctypes.c_void_p,
                           ctypes.POINTER(ctypes.c_size_t), ctypes.c_void_p, ctypes.c_size_t]
blob = head + b"STILLFAIL_TEST_FILE=7-1\0"
def growing(failures):
    calls = []
    def query(mib, n, dest, size, new, count):
        length = ctypes.cast(size, ctypes.POINTER(ctypes.c_size_t))
        if dest is None:
            length[0] = len(blob) + len(calls)
            return 0
        calls.append(len(dest))
        if len(calls) <= failures:
            ctypes.set_errno(errno.ENOMEM)
            return -1
        ctypes.memmove(dest, blob, len(blob))
        length[0] = len(blob)
        return 0
    return matches(71, "7-1", query), calls
sizes = [len(blob) + i for i in range(3)]
assert growing(2) == (True, sizes)
assert growing(3) == (False, sizes)
`], { encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
});

test("macOS: a process that gave EIO is read once more, passed over once gone, and never taken as read", () => {
  const run = (answers: { found: number[]; unread: number[] }[], gone: number[] = []) => {
    const asked: number[][] = [];
    const look = (_: string, pids: number[]) => {
      asked.push(pids);
      return answers[asked.length - 1]!;
    };
    let found: number[] | string;
    try {
      found = [...macMatches("7-1", [71, 72, 73], { look, there: (pid) => !gone.includes(pid) })];
    } catch (error) {
      found = String(error);
    }
    return { asked, found };
  };
  // read the second time: one carries the mark, one does not
  assert.deepEqual(run([{ found: [71], unread: [72, 73] }, { found: [72], unread: [] }]), { asked: [[71, 72, 73], [72, 73]], found: [71, 72] });
  // gone after the first look, or after the second
  assert.deepEqual(run([{ found: [71], unread: [72] }], [72]), { asked: [[71, 72, 73]], found: [71] });
  let looks = 0;
  const look = () => (looks++, { found: [], unread: [72] });
  assert.deepEqual([...macMatches("7-1", [72], { look, there: () => looks < 2 })], []);
  assert.equal(looks, 2);
  // still there and still not readable
  assert.deepEqual(run([{ found: [71], unread: [72] }, { found: [], unread: [72] }]), {
    asked: [[71, 72, 73], [72]],
    found: "Error: could not verify test processes on macOS: no answer (EIO) for pid 72",
  });
});

test("exit reports even an orphan, a protected process, lost ownership and a reused PID", () => {
  const make = (pid: number, ppid: number): ProcessRow => ({ pid, ppid, pgid: 55, start: "92" });
  const left = [make(11, 10), make(12, 11), make(13, 1), make(14, 10), make(15, 10), make(9, 10), make(10, 10)];
  const sent: number[] = [];
  const report = finishLeft(left, {
    self: 10, parent: 9,
    list: () => left,
    read: (pid) => pid === 14 ? { ...make(pid, 10), start: "93" } : left.find((row) => row.pid === pid),
    owns: (pid) => pid !== 15,
    kill: (pid) => void sent.push(pid),
  });
  assert.deepEqual(sent, [12, 11]);
  assert.deepEqual(report.sort(), ["10 not signalled", "11 signalled", "12 signalled", "13 unverified", "14 not signalled", "15 not signalled", "9 not signalled"]);
});

function member(pid: number, pgid = 41, ppid = 1): ProcessRow {
  return { pid, pgid, ppid, start: "8" };
}

function table(...rows: ProcessRow[]) {
  const live = new Map(rows.map((row) => [row.pid, row]));
  const sent: number[] = [];
  const errors: string[] = [];
  const io: Processes = {
    self: 10, parent: 9, unfinished: new Map(),
    list: () => [...live.values()], read: (pid) => live.get(pid), owns: () => true,
    kill: (pid, signal) => {
      assert.equal(signal, "SIGKILL");
      sent.push(pid);
      live.delete(pid);
    },
  };
  const clean = (wait: (pids: number[], ms: number) => void = (_pids: number[], _ms: number) => assert.fail("unexpected wait")) =>
    finishGroups([41, 61], 5000, () => io, (error) => errors.push(String(error)), wait);
  return { io, live, sent, errors, clean };
}

test("a shared or mixed group is refused before any send, the next group still closes", () => {
  for (const other of [9, 10, 45]) {
    const { io, sent, errors, clean } = table(member(42), member(other), member(62, 61));
    io.owns = (pid) => pid !== 45;
    clean();
    assert.deepEqual(sent, [62]);
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /shared group|unverified pid/);
    assert.equal(io.unfinished!.size, 0);
  }
});

test("group cleanup verifies each member and never signals a group number", () => {
  const sent: [number, string][] = [];
  const row = { pid: 4323, ppid: 1, pgid: 4321, start: "123" };
  let live = true;
  const get = () => ({
    self: 30, parent: 29, owns: () => true, list: () => live ? [row] : [],
    read: () => live ? row : undefined,
    kill: (pid: number, signal: NodeJS.Signals) => { sent.push([pid, signal]); live = false; },
  });
  const fail = (e: unknown) => assert.fail(String(e));
  finishGroups([null, undefined, 0, 1, -1, -4321, 1.5, Number.NaN, 2 ** 31, "4321" as never], 5000,
    () => assert.fail("invalid group"), fail);
  assert.deepEqual(sent, []);
  finishGroups([4321, 4321], 5000, (id) => { assert.equal(id, 4321); return get(); }, fail);
  assert.deepEqual(sent, [[4323, "SIGKILL"]]);
  live = true;
  finishGroups([4321], 5000, () => ({ ...get(), kill() {
    live = false;
    throw Object.assign(new Error("gone"), { code: "ESRCH" });
  } }), fail);
});

test("cleanup rechecks start, group and mark immediately before sending", () => {
  for (const changed of [{ start: "9" }, { pgid: 99 }, {}]) {
    const { io, sent, errors, clean } = table(member(42));
    let checks = 0;
    io.owns = () => ++checks === 1 || Object.keys(changed).length > 0;
    io.read = () => ({ ...member(42), ...changed });
    clean();
    assert.deepEqual(sent, []);
    assert.equal(errors.length, 1);
    assert.equal(io.unfinished!.get(42)?.refused, true);
  }
});

test("cleanup waits, finds a late fork and leaves a descendant in a different group alone", () => {
  const { io, live, sent, errors, clean } = table(member(41), member(42, 41, 41), member(43, 99, 41));
  io.kill = (pid) => void sent.push(pid);
  clean((pids: number[]) => {
    for (const pid of pids) live.delete(pid);
    if (pids.includes(41)) live.set(44, member(44));
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(sent, [41, 42, 44]);
  assert.deepEqual([...live.keys()], [43]);
  assert.equal(io.unfinished!.size, 0);
});

test("Linux: a process reaped as its exit is waited for is gone, while a live thread or process still fails", { skip: process.platform !== "linux" }, () => {
  const wait = (pid: number, before = "") =>
    spawnSync("/usr/bin/python3", ["-I", "-c", before + waitUnix, "0", String(pid)], { encoding: "utf8" });
  // What the kernel answers between the two steps of reaping a process, which no test can time.
  const reaping = "import errno, os\ndef asked(pid): raise OSError(errno.EINVAL, 'reaping')\nos.pidfd_open = asked\n";
  const gone = spawnSync("/bin/true").pid;
  assert.equal(wait(gone).status, 0);
  const reaped = wait(gone, reaping);
  assert.equal(reaped.status, 0, reaped.stderr);
  assert.equal(wait(process.pid, reaping).status, 1);
  const thread = readdirSync("/proc/self/task").map(Number).find((id) => id !== process.pid);
  assert.ok(thread);
  assert.equal(wait(thread).status, 1);
});

test("exit does not repeat a send or retry a denied PID and can still release a verified orphan", () => {
  const { io, sent, errors, clean } = table(member(42), member(43), member(44), member(62, 61));
  io.kill = (pid) => {
    sent.push(pid);
    if (pid === 43) throw Object.assign(new Error("denied"), { code: "EPERM" });
  };
  clean(() => { throw new Error("wait failed"); });
  assert.deepEqual(errors, ["Error: denied", "Error: wait failed"]);
  assert.deepEqual(sent, [42, 43, 62]);
  finishLeft(io.list(), io);
  assert.deepEqual(sent, [42, 43, 62, 44]);
});

test("a marked member adopted after the scan keeps its identity, a changed ancestor breaks the exit chain", () => {
  for (const ppid of [1, 55]) {
    const { io, live, sent, errors, clean } = table(member(42, 41, 41));
    io.read = (pid) => live.has(pid) ? member(pid, 41, ppid) : undefined;
    clean();
    assert.deepEqual(sent, [42]);
    assert.deepEqual(errors, []);
  }
  const { io, live, sent } = table(member(41, 41, 10), member(42, 41, 41));
  io.read = (pid) => pid === 41 ? member(41, 41, 1) : live.get(pid);
  assert.ok(finishLeft(io.list(), io).includes("42 not signalled"));
  assert.deepEqual(sent, [41]);
});

test("Windows runner paths agree across separators and one refused runner cannot block the next", () => {
  assert.equal(runnerPath("C:/Station/bin/../stillfail-runner.exe"), String.raw`C:\Station\stillfail-runner.exe`);
  const { io, sent, errors } = table(member(61, 61, 10));
  const queried: number[] = [];
  finishGroups([41, 61], 5000, (pid) => {
    queried.push(pid);
    if (pid === 41) return { ...io, list() { throw new Error("reused runner"); } };
    return io;
  }, (error) => errors.push(String(error)));
  assert.deepEqual(queried, [41, 61]);
  assert.deepEqual(sent, [61]);
  assert.deepEqual(errors, ["Error: reused runner"]);
});

test("a deadline only fails cleanup if a process still needs a wait", () => {
  for (const live of [false, true]) {
    const { io, errors } = table(member(42));
    if (live) io.kill = () => {};
    finishGroups([41], 0, () => io, (error) => errors.push(String(error)), () => assert.fail("unexpected wait"));
    assert.deepEqual(errors, live ? ["Error: test process cleanup timed out"] : []);
  }
});

test("Linux hidepid can deny individual proc files without hiding other IO errors", () => {
  const denied = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
  for (const file of ["stat", "environ", "comm"]) {
    for (const code of ["EACCES", "EPERM"]) assert.equal(procFile("/unused", 42, file, denied(code)), null);
    assert.throws(() => procFile("/unused", 42, file, denied("EIO")), { code: "EIO" });
  }
});

test("the leak report uses comm alone and a missing name never blocks cleanup", () => {
  const root = proc({ "42": { environ: "STILLFAIL_TEST_FILE=private\0", cmdline: "node\0private-argument\0" } });
  writeFileSync(join(root, "42", "comm"), "node\n");
  const { io, sent } = table(member(42, 41, 10), member(43, 41, 10), member(44, 41, 10));
  const linux = unix("private", root, true);
  io.comm = (pid) => {
    if (pid === 43) throw new Error("private error");
    if (pid === 44) return "/private/path/child\nname";
    return linux.comm!(pid);
  };
  assert.deepEqual(finishLeft(io.list(), io), ["42 (node) signalled", "43 signalled", "44 (child?name) signalled"]);
  assert.deepEqual(sent, [42, 43, 44]);
});

test("the missing mark diagnostic names the preload and the test runner", () => {
  const previous = process.env.STILLFAIL_TEST_FILE;
  try {
    delete process.env.STILLFAIL_TEST_FILE;
    assert.throws(() => requireTestFile(), /--import \.\/test\/setup-env\.mjs --test /);
  } finally {
    if (previous !== undefined) process.env.STILLFAIL_TEST_FILE = previous;
  }
});
