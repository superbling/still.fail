// Real-binary Pion subprocess contract suite for `stillfail-pion`:
// - reader-contract-builders.test.ts (empty stdin exit 0, missing DB non-zero exit, archive-marks first-batch done:false, >16 MiB lines)
// - reader-contract-packed.test.ts (empty stdin exit 0, live pipe pipelining, exact seek table bytes, workspace.pack + workspace.file found:true, >16 MiB framing)
// - reader-contract-stdio.test.ts (ready numeric loadedMs, checkpoint binary body, true mid-UTF-8 & >128 KiB pipelining, exact SIGTERM, strict parser;
//   one process that goes on: a checkpoint of a database it cannot open answered 500 and the next ones done once it can, and malformed asks answered as such)
// - builders-stateful.test.ts (live OS SIGKILL mid-batch restart 0-diff including sqlite_master type/name/sql, exact table set & meta/epoch/token)
// - builders-requested.test.ts (exact exit code 1 on startup failure, cc-index top-level dispatch error, live twin-run 0-diff parity)
// - builders-permit.test.ts (live --builder turn-counts & said Permit interleaving, empty Permit reply != EOF, cancel, zero extra/trailing frames)
// - reader-contract-footprint.test.ts (live --builder footprint exact SIGTERM, --keep-open EOF exit 0)
// - reader-contract-memory.test.ts (live --builder memory empty stdin exit 0 with zero stdout)

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { installArchiveMarkIndex } from "../../../../station/test/support/store/archive-mark-index.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

function hostTarget(): string {
  if (process.platform === "darwin" && process.arch === "arm64") return "darwin-arm64";
  if (process.platform === "linux" && process.arch === "x64") return "linux-x64";
  if (process.platform === "linux" && process.arch === "arm64") return "linux-arm64";
  if (process.platform === "win32" && process.arch === "x64") return "win32-x64";
  if (process.platform === "win32" && process.arch === "arm64") return "win32-arm64";
  return `${process.platform}-${process.arch}`;
}

function resolvePionReader(): string {
  const envBin = process.env.STILLFAIL_PION_READER;
  if (envBin && existsSync(envBin)) return envBin;
  const target = hostTarget();
  const ext = process.platform === "win32" ? ".exe" : "";
  const localBuild = join(REPO, "pion/station/_build", `stillfail-pion-${target}${ext}`);
  if (existsSync(localBuild)) return localBuild;
  const res = spawnSync(process.execPath, [join(REPO, "scripts/native.ts"), "path", "pion-reader", target], {
    cwd: REPO,
    encoding: "utf8",
  });
  if (res.status === 0) {
    const dir = res.stdout.trim();
    const cand = join(dir, `stillfail-pion${ext}`);
    if (existsSync(cand)) return cand;
  }
  throw new Error(`stillfail-pion binary not found for ${target} (set STILLFAIL_PION_READER or run scripts/native.ts ensure pion-reader:${target})`);
}

interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  trailing: string;
  extraLines: string[];
  stderr: string;
}

function assertNoExtraOutput(ex: ChildExit, label: string): void {
  assert.equal(ex.trailing, "", `${label}: unexpected partial trailing stdout bytes`);
  assert.deepEqual(ex.extraLines, [], `${label}: unexpected unread complete stdout lines`);
}

type PendingRead =
  | { kind: "line"; resolve: (v: string | null) => void; timer: ReturnType<typeof setTimeout> }
  | { kind: "bytes"; count: number; resolve: (v: Buffer | null) => void; timer: ReturnType<typeof setTimeout> };

class LineChild {
  readonly child: ReturnType<typeof spawn>;
  private buf = Buffer.alloc(0);
  private waiters: PendingRead[] = [];
  private closed = false;
  private exitPromise: Promise<ChildExit>;
  private stderrChunks: Buffer[] = [];

  constructor(bin: string, args: string[]) {
    this.child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
    this.child.stderr!.on("data", (c: Buffer) => this.stderrChunks.push(c));
    this.child.stdout!.on("data", (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      this.pump();
    });
    this.exitPromise = new Promise((resolveExit) => {
      this.child.on("close", (code, signal) => {
        this.closed = true;
        this.pump();
        while (this.waiters.length > 0) {
          const w = this.waiters.shift()!;
          clearTimeout(w.timer);
          w.resolve(null);
        }
        const extraLines: string[] = [];
        while (true) {
          const idx = this.buf.indexOf(0x0a);
          if (idx < 0) break;
          extraLines.push(this.buf.subarray(0, idx).toString("utf8"));
          this.buf = this.buf.subarray(idx + 1);
        }
        const trailing = this.buf.toString("utf8");
        this.buf = Buffer.alloc(0);
        resolveExit({ code, signal, trailing, extraLines, stderr: Buffer.concat(this.stderrChunks).toString("utf8") });
      });
    });
  }

  private pump(): void {
    while (this.waiters.length > 0) {
      const head = this.waiters[0];
      if (head.kind === "line") {
        const idx = this.buf.indexOf(0x0a);
        if (idx < 0) break;
        const line = this.buf.subarray(0, idx).toString("utf8");
        this.buf = this.buf.subarray(idx + 1);
        this.waiters.shift();
        clearTimeout(head.timer);
        head.resolve(line);
      } else {
        if (this.buf.length < head.count) break;
        const slice = Buffer.from(this.buf.subarray(0, head.count));
        this.buf = this.buf.subarray(head.count);
        this.waiters.shift();
        clearTimeout(head.timer);
        head.resolve(slice);
      }
    }
  }

  writeRaw(s: string | Buffer): void {
    this.child.stdin!.write(s);
  }

  nextLine(timeoutMs = 10_000): Promise<string | null> {
    if (this.waiters.length === 0) {
      const idx = this.buf.indexOf(0x0a);
      if (idx >= 0) {
        const line = this.buf.subarray(0, idx).toString("utf8");
        this.buf = this.buf.subarray(idx + 1);
        return Promise.resolve(line);
      }
      if (this.closed) return Promise.resolve(null);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for stdout line")), timeoutMs);
      this.waiters.push({ kind: "line", resolve, timer });
      this.pump();
    });
  }

  nextBytes(count: number, timeoutMs = 10_000): Promise<Buffer | null> {
    if (this.waiters.length === 0) {
      if (this.buf.length >= count) {
        const slice = Buffer.from(this.buf.subarray(0, count));
        this.buf = this.buf.subarray(count);
        return Promise.resolve(slice);
      }
      if (this.closed) return Promise.resolve(null);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${count} stdout bytes`)), timeoutMs);
      this.waiters.push({ kind: "bytes", count, resolve, timer });
      this.pump();
    });
  }

  async askJson(obj: unknown): Promise<any> {
    this.writeRaw(`${JSON.stringify(obj)}\n`);
    const line = await this.nextLine();
    assert.notEqual(line, null, "expected JSON line from child");
    return JSON.parse(line!);
  }

  async finish(): Promise<ChildExit> {
    this.child.stdin!.end();
    return this.exitPromise;
  }

  async kill(sig: NodeJS.Signals = "SIGKILL"): Promise<ChildExit> {
    if (!this.closed) this.child.kill(sig);
    return this.exitPromise;
  }
}

function freshDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

const BASE_SEED_TABLES = [
  "entries",
  "kept_chats",
  "pins",
  "remote_run_progress",
  "said_state_guard",
  "session_turns",
  "session_turns_guard",
  "sessions",
  "thread_sessions",
  "thread_state",
  "threads",
  "turns",
  "usage_chat_dirty_scope",
];

function seedMinimalStationDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS threads(id INTEGER PRIMARY KEY, surface TEXT NOT NULL, channel TEXT NOT NULL, thread_ts TEXT NOT NULL, title TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS entries(thread INTEGER NOT NULL, n INTEGER NOT NULL, kind TEXT NOT NULL, target INTEGER, ts TEXT, letter TEXT, author_kind TEXT NOT NULL, author TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(thread, n));
    CREATE INDEX IF NOT EXISTS entries_letters ON entries(thread, n) WHERE letter IS NOT NULL;
    CREATE INDEX IF NOT EXISTS entries_said ON entries(thread, n) WHERE kind = 'message' AND letter IS NULL;
    CREATE TABLE IF NOT EXISTS thread_state(thread INTEGER PRIMARY KEY, said_n INTEGER, said_other_n INTEGER, said_other_known INTEGER);
    CREATE TABLE IF NOT EXISTS said_state_guard(thread INTEGER PRIMARY KEY, token TEXT NOT NULL, author TEXT, other_n INTEGER, ready INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(key TEXT PRIMARY KEY, connect TEXT NOT NULL, scope TEXT NOT NULL, runtime TEXT NOT NULL, profile TEXT NOT NULL, workspace TEXT NOT NULL, token TEXT NOT NULL, created_at INTEGER NOT NULL, last_active_at INTEGER NOT NULL, ws TEXT);
    CREATE TABLE IF NOT EXISTS thread_sessions(thread INTEGER NOT NULL, session TEXT NOT NULL, connect TEXT NOT NULL, joined_at INTEGER NOT NULL, PRIMARY KEY(thread, session));
    CREATE TABLE IF NOT EXISTS pins(viewer TEXT NOT NULL, session TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(viewer, session));
    CREATE TABLE IF NOT EXISTS kept_chats(viewer TEXT NOT NULL, thread INTEGER NOT NULL, PRIMARY KEY(viewer, thread));
    CREATE TABLE IF NOT EXISTS session_turns(session TEXT PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS session_turns_guard(session TEXT PRIMARY KEY, token TEXT NOT NULL, boundary_at INTEGER NOT NULL, boundary_rowid INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS turns(session_key TEXT NOT NULL, id INTEGER NOT NULL, state TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, PRIMARY KEY(session_key, id));
    CREATE INDEX IF NOT EXISTS turns_by_session ON turns(session_key, started_at);
    CREATE TABLE IF NOT EXISTS remote_run_progress(id INTEGER PRIMARY KEY CHECK(id=1), done INTEGER NOT NULL);
    INSERT OR IGNORE INTO remote_run_progress(id, done) VALUES(1, 1);
    CREATE TABLE IF NOT EXISTS usage_chat_dirty_scope(session TEXT NOT NULL, kind INTEGER NOT NULL, ws TEXT NOT NULL);
  `);
  return db;
}

function assertExactSeekTableBytes(hex: string, expectedFrames: Array<[number, number]>): void {
  assert.match(hex, /^[0-9a-f]+$/, "seek table must be lowercase hex");
  const buf = Buffer.from(hex, "hex");
  const expectedLen = 8 + expectedFrames.length * 8 + 9;
  assert.equal(buf.length, expectedLen, `seek table byte length mismatch: got ${buf.length}, expected ${expectedLen}`);
  assert.equal(buf.readUInt32LE(0), 0x184d2a5e, "zstd skippable frame magic");
  assert.equal(buf.readUInt32LE(4), expectedLen - 8, "zstd skippable frame payload length");
  for (let i = 0; i < expectedFrames.length; i++) {
    const [packed, size] = expectedFrames[i];
    assert.equal(buf.readUInt32LE(8 + i * 8), packed, `frame[${i}] compressed size`);
    assert.equal(buf.readUInt32LE(12 + i * 8), size, `frame[${i}] decompressed size`);
  }
  const footer = 8 + expectedFrames.length * 8;
  assert.equal(buf.readUInt32LE(footer), expectedFrames.length, "seek table frame count");
  assert.equal(buf.readUInt8(footer + 4), 0, "seek table descriptor byte");
  assert.equal(buf.readUInt32LE(footer + 5), 0x8f92eab1, "seek table footer magic");
}

function snapshotFullDb(db: DatabaseSync): {
  schema: Array<{ type: string; name: string; sql: string | null }>;
  tables: Record<string, unknown[]>;
} {
  const schema = db
    .prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
    .all()
    .map((r: any) => ({
      type: String(r.type),
      name: String(r.name),
      sql: r.sql === null ? null : String(r.sql),
    }));
  const tables: Record<string, unknown[]> = {};
  for (const obj of schema) {
    if (obj.type !== "table") continue;
    const cols = db
      .prepare(`PRAGMA table_info("${obj.name}")`)
      .all()
      .map((c: any) => `"${String(c.name)}"`);
    const orderBy = cols.length > 0 ? ` ORDER BY ${cols.join(", ")}` : "";
    tables[obj.name] = db.prepare(`SELECT * FROM "${obj.name}"${orderBy}`).all().map((r: any) => ({ ...r }));
  }
  const metaEpochs = new Map<string, string>();
  const scopeTokens = new Map<string, Map<number, string>>();
  for (const [name, rows] of Object.entries(tables)) {
    if (name.endsWith("_meta") && rows.length === 1 && typeof (rows[0] as any).epoch === "string") {
      const ep = (rows[0] as any).epoch as string;
      assert.match(ep, /^[0-9a-f]{16,64}$/, `${name}.epoch must be hex`);
      metaEpochs.set(name.slice(0, -5), ep);
      (rows[0] as any).epoch = "<epoch>";
    }
    if (name.endsWith("_scopes")) {
      const byThread = new Map<number, string>();
      for (const row of rows as any[]) {
        if (typeof row.token === "string" && typeof row.thread === "number") {
          assert.match(row.token, /^[0-9a-f]{16,64}$/, `${name}.token must be hex`);
          byThread.set(row.thread, row.token);
          row.token = "<token>";
        }
      }
      if (byThread.size > 0) scopeTokens.set(name.slice(0, -7), byThread);
    }
  }
  for (const [name, rows] of Object.entries(tables)) {
    for (const [prefix, ep] of metaEpochs) {
      if (name !== prefix + "_meta" && name.startsWith(prefix + "_")) {
        for (const row of rows as any[]) {
          if (typeof row.epoch === "string") {
            assert.equal(row.epoch, ep, `${name}.epoch must match ${prefix}_meta.epoch`);
            row.epoch = "<epoch>";
          }
        }
      }
    }
    for (const [prefix, byThread] of scopeTokens) {
      if (name !== prefix + "_scopes" && name.startsWith(prefix + "_")) {
        for (const row of rows as any[]) {
          if (typeof row.token === "string" && typeof row.thread === "number") {
            assert.equal(row.token, byThread.get(row.thread), `${name}.token must match ${prefix}_scopes.token`);
            row.token = "<token>";
          }
        }
      }
    }
  }
  return { schema, tables };
}

test("subprocess(reader-contract-builders): empty stdin exit 0, missing DB non-zero exit, archive-marks first-batch done:false, and >16 MiB line framing", async () => {
  const bin = resolvePionReader();
  const dir = freshDir("sf-sub-builders-");
  try {
    const dbPath = join(dir, "stillfail.db");
    const db = seedMinimalStationDb(dbPath);
    db.exec("BEGIN");
    for (let i = 1; i <= 600; i++) {
      db.exec(`INSERT INTO pins(viewer,session,at) VALUES('v${i}','s${i}',${i})`);
    }
    db.exec("COMMIT");
    installArchiveMarkIndex(db);
    db.close();

    // 1. Empty stdin -> exit 0, zero stdout
    const pEmpty = new LineChild(bin, ["--builder", "archive-marks", "--db", dbPath]);
    const exEmpty = await pEmpty.finish();
    assert.equal(exEmpty.code, 0, "empty stdin must exit 0");
    assertNoExtraOutput(exEmpty, "empty stdin");

    // 2. Missing DB -> non-zero exit, zero stdout, file NOT created
    const missing = join(dir, "no-such.db");
    const pMiss = new LineChild(bin, ["--builder", "archive-marks", "--db", missing]);
    const exMiss = await pMiss.finish();
    assert.notEqual(exMiss.code, 0, "missing DB must exit non-zero");
    assertNoExtraOutput(exMiss, "missing DB");
    assert.equal(existsSync(missing), false, "missing DB file must not be created");

    // 3. >16 MiB valid line + real archive-marks CLI dispatch: first batch MUST return exact {done:false}, then drain to {done:true}
    const pBig = new LineChild(bin, ["--builder", "archive-marks", "--db", dbPath]);
    try {
      const bigPad = "a".repeat((16 << 20) + 1024);
      pBig.writeRaw(`{"pad":"${bigPad}"}\n`);
      const bigAns = await pBig.nextLine(20_000);
      assert.notEqual(bigAns, null, ">16 MiB line must be answered");
      assert.deepEqual(
        JSON.parse(bigAns!),
        { done: false, error: "invalid archive mark preparation request" },
        ">16 MiB line must be framed whole and reach archive-marks parser",
      );
      // Real archive-marks CLI dispatch on 600 pins: first batch MUST return exact {done:false}, then drain to {done:true}
      assert.deepEqual(await pBig.askJson({ scope: "all" }), { done: false }, "archive-marks first batch on 600 pins must return exact {done:false}");
      let reachedDone = false;
      for (let i = 0; i < 30; i++) {
        const step = await pBig.askJson({ scope: "all" });
        if (step.done === true) { reachedDone = true; break; }
      }
      assert.equal(reachedDone, true, "archive-marks must drain to {done:true}");
      const exBig = await pBig.finish();
      assert.equal(exBig.code, 0, ">16 MiB process exits 0 cleanly");
      assertNoExtraOutput(exBig, ">16 MiB archive-marks");
    } finally {
      await pBig.kill();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("subprocess(reader-contract-packed): --builder packed empty stdin exit 0, live pipe pipelining, exact seek table bytes, workspace.file found:true, and >16 MiB framing", async () => {
  const bin = resolvePionReader();
  const dir = freshDir("sf-sub-packed-");
  try {
    // 1. Empty stdin -> exit 0, nothing emitted
    const pEmpty = new LineChild(bin, ["--builder", "packed", "--shell-dir", join(dir, "s1")]);
    const exEmpty = await pEmpty.finish();
    assert.equal(exEmpty.code, 0, "packed empty stdin must exit 0");
    assertNoExtraOutput(exEmpty, "packed empty stdin");

    // 2. Live pipe pipelining + split mid-UTF-8 + exact seek table bytes + workspace.pack/workspace.file found:true + >16 MiB valid request line
    const wsDir = join(dir, "ws");
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, "hello.txt"), "hello-packed-workspace");
    const archivePath = join(dir, "ws.tar.zst");
    const outFound = join(dir, "found.out");
    const outMissing = join(dir, "missing.out");

    const p = new LineChild(bin, ["--builder", "packed", "--shell-dir", join(dir, "s2")]);
    try {
      const chunk = Buffer.from(
        '{"id":1,"op":"table","frames":[[10,20]]}\r\n' +
        '{"id":"utf8-🚀","op":"table","frames":[[30,40],[50,60]]}\n' +
        '{bad-json\n',
        "utf8",
      );
      const rocketIdx = chunk.indexOf(Buffer.from("🚀", "utf8"));
      assert.ok(rocketIdx > 0);
      p.writeRaw(chunk.subarray(0, rocketIdx + 2));
      p.writeRaw(chunk.subarray(rocketIdx + 2));
      const a1 = JSON.parse((await p.nextLine())!);
      const a2 = JSON.parse((await p.nextLine())!);
      const a3 = JSON.parse((await p.nextLine())!);
      assert.equal(a1.id, 1);
      assertExactSeekTableBytes(a1.table, [[10, 20]]);
      assert.equal(a2.id, "utf8-🚀");
      assertExactSeekTableBytes(a2.table, [[30, 40], [50, 60]]);
      assert.equal(a3.id, null);
      assert.equal(typeof a3.error, "string");

      // Top-level workspace.pack + workspace.file verifying exact found:true and extracted content
      const packedWs = await p.askJson({ id: "wp1", op: "workspace.pack", dir: wsDir, out: archivePath });
      assert.equal(packedWs.id, "wp1");
      assert.equal(packedWs.error, undefined, `workspace.pack failed: ${JSON.stringify(packedWs)}`);

      const wfHit = await p.askJson({ id: "wf1", op: "workspace.file", path: archivePath, wanted: ["hello.txt"], out: outFound });
      assert.deepEqual(wfHit, { id: "wf1", found: true }, "workspace.file on existing file must return found:true");
      assert.equal(readFileSync(outFound, "utf8"), "hello-packed-workspace");

      const wfMiss = await p.askJson({ id: "wf2", op: "workspace.file", path: archivePath, wanted: ["nope.txt"], out: outMissing });
      assert.deepEqual(wfMiss, { id: "wf2", found: false }, "workspace.file on missing file must return found:false");

      const bigPad = "x".repeat((16 << 20) + 1024);
      p.writeRaw(`{"id":"big16m","op":"table","frames":[],"pad":"${bigPad}"}\n`);
      const aBig = JSON.parse((await p.nextLine(20_000))!);
      assert.equal(aBig.id, "big16m");
      assertExactSeekTableBytes(aBig.table, []);
      const ex = await p.finish();
      assert.equal(ex.code, 0, "packed exits 0 cleanly on EOF");
      assertNoExtraOutput(ex, "packed pipelining");
    } finally {
      await p.kill();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function assertReadyMessage(msg: any): void {
  const ready = msg?.ready;
  assert.ok(ready !== null && ready !== undefined && typeof ready === "object", `expected ready object, got ${JSON.stringify(msg)}`);
  assert.ok(
    typeof ready.loadedMs === "number" && Number.isFinite(ready.loadedMs) && ready.loadedMs >= 0,
    `ready.loadedMs must be finite non-negative number, got ${typeof ready.loadedMs}: ${ready.loadedMs}`,
  );
  assert.ok(
    typeof ready.openedMs === "number" && Number.isFinite(ready.openedMs) && ready.openedMs >= 0,
    `ready.openedMs must be finite non-negative number, got ${typeof ready.openedMs}: ${ready.openedMs}`,
  );
}

test("subprocess(reader-contract-stdio): ready numeric loadedMs/openedMs, checkpoint binary body, true mid-UTF-8 & >128 KiB pipelining, exact SIGTERM, and strict parser", async () => {
  const bin = resolvePionReader();
  const dir = freshDir("sf-sub-stdio-");
  try {
    const db = seedMinimalStationDb(join(dir, "stillfail.db"));
    db.close();

    // 1. Ready handshake with numeric loadedMs/openedMs, checkpoint bytes-framed binary body, true mid-UTF-8 & >128 KiB, malformed JSON, clean EOF
    const p = new LineChild(bin, ["--data", dir]);
    try {
      const ready = JSON.parse((await p.nextLine())!);
      assertReadyMessage(ready);

      // Checkpoint over bytes-framed binary body response
      p.writeRaw(`${JSON.stringify({ id: 102, op: "checkpoint", args: {}, lang: "en", names: [], processes: [], clientKeys: [] })}\n`);
      const cpHdr = JSON.parse((await p.nextLine())!);
      assert.equal(cpHdr.id, 102);
      assert.ok(typeof cpHdr.bytes === "number" && cpHdr.bytes > 0, `checkpoint must return bytes-framed header, got ${JSON.stringify(cpHdr)}`);
      const cpBody = await p.nextBytes(cpHdr.bytes);
      assert.notEqual(cpBody, null, "checkpoint binary body must be complete");
      const cpParsed = JSON.parse(cpBody!.toString("utf8"));
      assert.equal(typeof cpParsed.checkpointed, "number", `checkpoint body must have numeric checkpointed, got ${JSON.stringify(cpParsed)}`);

      p.writeRaw("\n\n");
      const bigStr = "中".repeat(50_000); // 150,000 bytes UTF-8 (>128 KiB)
      const req1 = Buffer.from(JSON.stringify({ id: "u1-中", op: "unknownOp", pad: bigStr }) + "\n", "utf8");
      const zhIdx = req1.indexOf(Buffer.from("中", "utf8"));
      assert.ok(zhIdx > 0, "must locate multi-byte UTF-8 sequence");
      p.writeRaw(req1.subarray(0, zhIdx + 1));
      p.writeRaw(req1.subarray(zhIdx + 1));
      p.writeRaw("{malformed-json\n");
      const r1 = JSON.parse((await p.nextLine())!);
      const r2 = JSON.parse((await p.nextLine())!);
      assert.equal(r1.id, "u1-中");
      assert.equal(typeof r1.error, "string");
      assert.equal(typeof r2.error, "string");
      const ex1 = await p.finish();
      assert.equal(ex1.code, 0, "data reader exits 0 on EOF");
      assertNoExtraOutput(ex1, "data reader EOF");
    } finally {
      await p.kill();
    }

    // 2. SIGTERM after ready handshake MUST terminate with exact signal SIGTERM
    if (process.platform !== "win32") {
      const pTerm = new LineChild(bin, ["--data", dir]);
      try {
        const ready2 = JSON.parse((await pTerm.nextLine())!);
        assertReadyMessage(ready2);
        const exTerm = await pTerm.kill("SIGTERM");
        assert.equal(exTerm.signal, "SIGTERM", `expected exact signal SIGTERM, got code=${exTerm.code} sig=${exTerm.signal}`);
        assertNoExtraOutput(exTerm, "data reader SIGTERM");
      } finally {
        await pTerm.kill();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/// An error's frame, a line alone (no bytes after it): what it says, but for the times a slow reader may put beside it.
function assertErrorFrame(frame: any, expected: Record<string, unknown>): void {
  const { readerUs, readerCpuUs, ...error } = frame;
  if (readerUs !== undefined) assert.ok(Number.isSafeInteger(readerUs) && readerUs >= 200_000, `readerUs is said of a slow answer alone, got ${readerUs}`);
  if (readerCpuUs !== undefined) assert.ok(readerUs !== undefined && Number.isSafeInteger(readerCpuUs) && readerCpuUs >= 0, `readerCpuUs beside readerUs, got ${readerCpuUs}`);
  assert.deepEqual(error, expected);
}

/// A checkpoint asked of `p` and done: its answer's bytes, the three counts SQLite gives.
async function assertCheckpointed(p: LineChild, id: number): Promise<void> {
  const head = await p.askJson({ id, op: "checkpoint", args: {}, lang: "en", names: [], processes: [], clientKeys: [] });
  assert.equal(head.id, id);
  assert.ok(typeof head.bytes === "number" && head.bytes > 0, `checkpoint must return bytes-framed header, got ${JSON.stringify(head)}`);
  const body = await p.nextBytes(head.bytes);
  assert.notEqual(body, null, "checkpoint binary body must be complete");
  assert.deepEqual(Object.keys(JSON.parse(body!.toString("utf8"))).sort(), ["busy", "checkpointed", "log"]);
}

test("subprocess(reader-contract-stdio): a checkpoint of a database that cannot be opened is a 500, and the same process does the next ones once it can", async () => {
  const bin = resolvePionReader();
  const dir = freshDir("sf-sub-reopen-");
  try {
    const path = join(dir, "stillfail.db");
    const saved = join(dir, "saved.db");
    seedMinimalStationDb(path).close();
    renameSync(path, saved);
    mkdirSync(path); // (a directory in its place: SQLite cannot open it)
    const p = new LineChild(bin, ["--data", dir]);
    try {
      assertReadyMessage(JSON.parse((await p.nextLine())!));
      const refused = await p.askJson({ id: 1, op: "checkpoint", args: {} });
      assert.equal(refused.id, 1);
      assert.equal(refused.status, 500);
      assert.equal(typeof refused.error, "string");
      assert.equal(refused.bytes, undefined, "an error's frame has no bytes after it");
      rmSync(path, { recursive: true });
      renameSync(saved, path);
      for (const id of [2, 3]) await assertCheckpointed(p, id);
      const ex = await p.finish();
      assert.equal(ex.code, 0, "data reader exits 0 on EOF");
      assertNoExtraOutput(ex, "data reader reopened");
    } finally {
      await p.kill();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("subprocess(reader-contract-stdio): invalid JSON and malformed asks are answered as such, and the same process goes on", async () => {
  const bin = resolvePionReader();
  const dir = freshDir("sf-sub-malformed-");
  try {
    seedMinimalStationDb(join(dir, "stillfail.db")).close();
    const p = new LineChild(bin, ["--data", dir]);
    const said = async (line: string) => {
      p.writeRaw(`${line}\n`);
      return JSON.parse((await p.nextLine())!);
    };
    try {
      assertReadyMessage(JSON.parse((await p.nextLine())!));
      const broken = await said("{broken json");
      assert.match(String(broken.error), /^not JSON:/);
      assertErrorFrame(broken, { id: null, status: 400, error: broken.error });
      assertErrorFrame(await said('{"id": 301, "args": {}}'), { id: 301, status: 400, error: "no op" });
      assertErrorFrame(await said("[1, 2, 3]"), { id: null, status: 400, error: "no op" });
      assertErrorFrame(await said('{"id": 302, "op": "doesNotExist", "args": {}}'), { id: 302, status: 500, error: "no read doesNotExist" });
      await assertCheckpointed(p, 303);
      const ex = await p.finish();
      assert.equal(ex.code, 0, "data reader exits 0 on EOF");
      assertNoExtraOutput(ex, "data reader malformed asks");
    } finally {
      await p.kill();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("subprocess(builders-stateful): live OS SIGKILL mid-batch restart resumes cleanly with sqlite_master type/name/sql, exact table set & meta/epoch/token 0-diff", async () => {
  const bin = resolvePionReader();
  const dir = freshDir("sf-sub-stateful-");
  try {
    // 1. archive-last: 260 edits -> SIGKILL after 2 batches -> restart -> exact table set & full DB 0-diff
    const seedAl = join(dir, "seed-al.db");
    const dbSeed = seedMinimalStationDb(seedAl);
    dbSeed.exec("INSERT INTO threads(id,surface,channel,thread_ts,title,created_at) VALUES(1,'chat','CHAT','t1','T1',1)");
    dbSeed.exec("BEGIN");
    dbSeed.exec("INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at) VALUES(1,1,'message','m1','person','p','hi',1)");
    for (let n = 2; n <= 261; n++) {
      dbSeed.exec(`INSERT INTO entries(thread,n,kind,target,author_kind,author,text,at) VALUES(1,${n},'edit',1,'person','p','e',${n})`);
    }
    dbSeed.exec("COMMIT");
    dbSeed.close();

    const contDb = join(dir, "al-cont.db");
    const killDb = join(dir, "al-kill.db");
    copyFileSync(seedAl, contDb);
    copyFileSync(seedAl, killDb);

    const pCont = new LineChild(bin, ["--builder", "archive-last", "--db", contDb]);
    let doneC = false;
    for (let i = 0; i < 30; i++) {
      const ans = await pCont.askJson({ thread: 1 });
      if (ans.done === true) { doneC = true; break; }
    }
    assert.equal(doneC, true);
    const exCont = await pCont.finish();
    assert.equal(exCont.code, 0);
    assertNoExtraOutput(exCont, "archive-last continuous");

    const pK1 = new LineChild(bin, ["--builder", "archive-last", "--db", killDb]);
    assert.deepEqual(await pK1.askJson({ thread: 1 }), { done: false });
    assert.deepEqual(await pK1.askJson({ thread: 1 }), { done: false });
    await pK1.kill("SIGKILL");

    const pK2 = new LineChild(bin, ["--builder", "archive-last", "--db", killDb]);
    let doneK = false;
    for (let i = 0; i < 30; i++) {
      const ans = await pK2.askJson({ thread: 1 });
      if (ans.done === true) { doneK = true; break; }
    }
    assert.equal(doneK, true);
    const exK2 = await pK2.finish();
    assert.equal(exK2.code, 0);
    assertNoExtraOutput(exK2, "archive-last restarted");

    const rC = new DatabaseSync(contDb);
    const rK = new DatabaseSync(killDb);
    const snapAlC = snapshotFullDb(rC);
    const snapAlK = snapshotFullDb(rK);
    const expectedAlTables = [...BASE_SEED_TABLES, "archive_last_guard", "archive_last_meta"].sort();
    const expectedAlIndexes = ["entries_letters", "entries_said", "turns_by_session"];
    const expectedAlTriggers = [
      "archive_last_delete",
      "archive_last_insert",
      "archive_last_thread_delete",
      "archive_last_update",
    ];
    assert.deepEqual(Object.keys(snapAlC.tables).sort(), expectedAlTables, "archive-last must create exact table set (no stray tables)");
    assert.deepEqual(
      snapAlC.schema.filter((o) => o.type === "index").map((o) => o.name),
      expectedAlIndexes,
      "archive-last must create exact index set (no stray indexes)",
    );
    assert.deepEqual(
      snapAlC.schema.filter((o) => o.type === "trigger").map((o) => o.name),
      expectedAlTriggers,
      "archive-last must create exact trigger set (no stray triggers)",
    );
    assert.deepEqual(snapAlK, snapAlC, "archive-last post-SIGKILL full sqlite_master(type/name/sql) & table 0-diff");
    rC.close();
    rK.close();

    // 2. page-letters (with & without entries_letters index): SIGKILL after 2 batches -> restart -> exact table set & full DB 0-diff
    const expectedPlTables = [
      ...BASE_SEED_TABLES,
      "page_letter_dirty",
      "page_letter_garbage",
      "page_letter_meta",
      "page_letter_rows",
      "page_letter_scopes",
    ].sort();
    for (const dropIndex of [false, true]) {
      const tag = dropIndex ? "noindex" : "idx";
      const seedPl = join(dir, `seed-pl-${tag}.db`);
      const d = seedMinimalStationDb(seedPl);
      if (dropIndex) d.exec("DROP INDEX IF EXISTS entries_letters");
      d.exec("INSERT INTO threads(id,surface,channel,thread_ts,title,created_at) VALUES(1,'chat','CHAT','t1','T1',1)");
      d.exec("BEGIN");
      for (let n = 1; n <= 260; n++) {
        d.exec(`INSERT INTO entries(thread,n,kind,letter,author_kind,author,text,at) VALUES(1,${n},'message','L','agent','w','body',${n})`);
      }
      d.exec("COMMIT");
      d.close();

      const cDb = join(dir, `pl-${tag}-c.db`);
      const kDb = join(dir, `pl-${tag}-k.db`);
      copyFileSync(seedPl, cDb);
      copyFileSync(seedPl, kDb);

      const pc = new LineChild(bin, ["--builder", "page-letters", "--db", cDb]);
      let dc = false;
      for (let i = 0; i < 30; i++) {
        if ((await pc.askJson({ thread: 1 })).done === true) { dc = true; break; }
      }
      assert.equal(dc, true);
      const exPc = await pc.finish();
      assert.equal(exPc.code, 0);
      assertNoExtraOutput(exPc, `page-letters (${tag}) continuous`);

      const pk1 = new LineChild(bin, ["--builder", "page-letters", "--db", kDb]);
      assert.deepEqual(await pk1.askJson({ thread: 1 }), { done: false });
      assert.deepEqual(await pk1.askJson({ thread: 1 }), { done: false });
      await pk1.kill("SIGKILL");

      const pk2 = new LineChild(bin, ["--builder", "page-letters", "--db", kDb]);
      let dk = false;
      for (let i = 0; i < 30; i++) {
        if ((await pk2.askJson({ thread: 1 })).done === true) { dk = true; break; }
      }
      assert.equal(dk, true);
      const exPk2 = await pk2.finish();
      assert.equal(exPk2.code, 0);
      assertNoExtraOutput(exPk2, `page-letters (${tag}) restarted`);

      const dbC = new DatabaseSync(cDb);
      const dbK = new DatabaseSync(kDb);
      const snapPlC = snapshotFullDb(dbC);
      const snapPlK = snapshotFullDb(dbK);
      const expectedPlIndexes = dropIndex
        ? ["entries_said", "page_letter_scope_epoch", "turns_by_session"]
        : ["entries_letters", "entries_said", "page_letter_scope_epoch", "turns_by_session"];
      assert.deepEqual(Object.keys(snapPlC.tables).sort(), expectedPlTables, `page-letters (${tag}) must create exact table set`);
      assert.deepEqual(
        snapPlC.schema.filter((o) => o.type === "index").map((o) => o.name),
        expectedPlIndexes,
        `page-letters (${tag}) must create exact index set (no stray indexes)`,
      );
      assert.deepEqual(snapPlK, snapPlC, `page-letters (${tag}) post-SIGKILL full sqlite_master(type/name/sql) & table 0-diff`);
      dbC.close();
      dbK.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("subprocess(builders-requested): exact exit code 1 on startup failure, cc-index CLI dispatch error, and live twin-run 0-diff parity", async () => {
  const bin = resolvePionReader();
  const dir = freshDir("sf-sub-req-");
  try {
    // 1. Startup complete() failure on corrupt remote_run_progress -> exact exit code 1 & zero stdout
    const badDbPath = join(dir, "bad.db");
    const badDb = seedMinimalStationDb(badDbPath);
    badDb.exec("DROP TABLE remote_run_progress; CREATE TABLE remote_run_progress(id INTEGER PRIMARY KEY);");
    badDb.close();
    const pBad = new LineChild(bin, ["--builder", "usage-check", "--db", badDbPath]);
    assert.equal(await pBad.nextLine(), null, "startup failure must emit zero stdout lines");
    const exBad = await pBad.finish();
    assert.equal(exBad.code, 1, `startup failure must exit with exact code 1, got ${exBad.code}`);
    assertNoExtraOutput(exBad, "usage-check startup failure");

    // 2. Fresh DB -> {"complete":true} banner + exact numeric id repr
    const okDbPath = join(dir, "ok.db");
    const okDb = seedMinimalStationDb(okDbPath);
    okDb.close();
    const pOk = new LineChild(bin, ["--builder", "usage-check", "--db", okDbPath]);
    assert.equal(await pOk.nextLine(), '{"complete":true}');
    pOk.writeRaw('{"id":9007199254740993,"remote":true}\n');
    assert.equal(await pOk.nextLine(), '{"id":9007199254740993}');
    const exOk = await pOk.finish();
    assert.equal(exOk.code, 0);
    assertNoExtraOutput(exOk, "usage-check fresh DB");

    // 3. Top-level CLI dispatch for --builder cc-index: {"session":false} MUST return exact invalid-request error
    const pCc = new LineChild(bin, ["--builder", "cc-index", "--db", okDbPath]);
    try {
      const ccAns = await pCc.askJson({ session: false });
      assert.equal(
        ccAns.error,
        "invalid session conversation preparation request",
        `cc-index must reject {"session":false} with exact error, got ${JSON.stringify(ccAns)}`,
      );
      const exCc = await pCc.finish();
      assert.equal(exCc.code, 0);
      assertNoExtraOutput(exCc, "cc-index invalid request");
    } finally {
      await pCc.kill();
    }

    // 4. True twin-run parity on identical incomplete DB copies: pipelined vs line-by-line produce 0-diff raw lines & DB state
    const dirtySeed = join(dir, "dirty-seed.db");
    const dirtyDb = seedMinimalStationDb(dirtySeed);
    dirtyDb.exec("UPDATE remote_run_progress SET done = 0; INSERT INTO usage_chat_dirty_scope(session, kind, ws) VALUES('h', 1, '');");
    dirtyDb.close();
    const twinA = join(dir, "dirty-twin-a.db");
    const twinB = join(dir, "dirty-twin-b.db");
    copyFileSync(dirtySeed, twinA);
    copyFileSync(dirtySeed, twinB);

    const requests = [
      '{"id":9223372036854775808,"remote":true}',
      '{"id":"str-id","remote":true}',
      '{"remote":true}',
      '{not-json',
    ];
    const expectedLines = [
      '{"id":9223372036854775808,"error":"historical remote task statistics are unavailable"}',
      '{"id":"str-id","error":"historical remote task statistics are unavailable"}',
      '{"id":null,"error":"historical remote task statistics are unavailable"}',
      '{"id":null,"error":"historical remote task statistics are unavailable"}',
    ];

    const pA = new LineChild(bin, ["--builder", "usage-check", "--db", twinA]);
    const outA: string[] = [];
    try {
      pA.writeRaw(`\n${requests.join("\n")}\n`);
      for (let i = 0; i < requests.length; i++) outA.push((await pA.nextLine())!);
      const exA = await pA.finish();
      assert.equal(exA.code, 0);
      assertNoExtraOutput(exA, "usage-check twin A");
    } finally {
      await pA.kill();
    }

    const pB = new LineChild(bin, ["--builder", "usage-check", "--db", twinB]);
    const outB: string[] = [];
    try {
      for (const req of requests) {
        pB.writeRaw(`${req}\n`);
        outB.push((await pB.nextLine())!);
      }
      const exB = await pB.finish();
      assert.equal(exB.code, 0);
      assertNoExtraOutput(exB, "usage-check twin B");
    } finally {
      await pB.kill();
    }

    assert.deepEqual(outA, expectedLines, "twin A exact raw JSON responses");
    assert.deepEqual(outB, outA, "twin B 0-diff vs twin A");
    const dbA = new DatabaseSync(twinA);
    const dbB = new DatabaseSync(twinB);
    assert.deepEqual(snapshotFullDb(dbB), snapshotFullDb(dbA), "twin-run DB 0-diff");
    dbA.close();
    dbB.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("subprocess(builders-permit): live --builder turn-counts & said Permit interleaving, empty Permit reply != EOF, cancel, zero extra/trailing frames", async () => {
  const bin = resolvePionReader();
  const dir = freshDir("sf-sub-permit-");
  try {
    const dbPath = join(dir, "permit.db");
    const db = seedMinimalStationDb(dbPath);
    db.exec("INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,ws) VALUES('A','ember','A','claude','cc','/w','A',1,1,'w'),('B','ember','B','claude','cc','/w','B',1,1,'w'),('C','ember','C','claude','cc','/w','C',1,1,'w'),('empty','ember','empty','claude','cc','/w','empty',1,1,'w')");
    db.exec("INSERT INTO threads(id,surface,channel,thread_ts,title,created_at) VALUES(1,'chat','CHAT','t1','T1',1),(2,'chat','CHAT','t2','T2',2),(3,'chat','CHAT','t3','T3',3),(999,'chat','CHAT','t999','T999',4)");
    db.exec("BEGIN");
    for (let i = 1; i <= 150; i++) {
      db.exec(`INSERT INTO turns(session_key,id,state,started_at,ended_at) VALUES('A',${i},'completed',${i},${i})`);
      db.exec(`INSERT INTO turns(session_key,id,state,started_at,ended_at) VALUES('B',${i},'completed',${i},${i})`);
      db.exec(`INSERT INTO turns(session_key,id,state,started_at,ended_at) VALUES('C',${i},'completed',${i},${i})`);
      db.exec(`INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at) VALUES(1,${i},'message','m1-${i}','person','p','body',${i})`);
      db.exec(`INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at) VALUES(2,${i},'message','m2-${i}','person','p','body',${i})`);
      db.exec(`INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at) VALUES(3,${i},'message','m3-${i}','person','p','body',${i})`);
    }
    db.exec("COMMIT");
    db.close();

    // 1. --builder turn-counts: cross-chunk stdin + cancel(A) + ask(B) + empty Permit reply != EOF
    const p = new LineChild(bin, ["--builder", "turn-counts", "--db", dbPath]);
    try {
      const reqA = Buffer.from('{"session":"A"}\n', "utf8");
      p.writeRaw(reqA.subarray(0, 7));
      p.writeRaw(reqA.subarray(7));
      assert.deepEqual(JSON.parse((await p.nextLine())!), { take: true });
      p.writeRaw('{"permit":true}\n');
      assert.deepEqual(JSON.parse((await p.nextLine())!), { done: false });

      p.writeRaw('{"session":"A","cancel":true}\n{"session":"B"}\n');
      assert.deepEqual(JSON.parse((await p.nextLine())!), { take: true });
      p.writeRaw('{"permit":true}\n');
      assert.deepEqual(JSON.parse((await p.nextLine())!), { give: true });
      assert.deepEqual(JSON.parse((await p.nextLine())!), { take: true });
      p.writeRaw('{"permit":true}\n');
      assert.deepEqual(JSON.parse((await p.nextLine())!), { done: false });

      // Empty Permit reply line MUST NOT be treated as EOF: fresh session C asks permit, empty line rejects once, next request answers
      p.writeRaw('{"session":"C"}\n');
      assert.deepEqual(JSON.parse((await p.nextLine())!), { take: true });
      p.writeRaw('\n{"session":"empty"}\n');
      assert.deepEqual(JSON.parse((await p.nextLine())!), { done: false }, "empty permit reply must reject once without EOF");
      const afterEmpty = await p.nextLine();
      assert.notEqual(afterEmpty, null, "turn-counts must stay alive after empty permit reply and answer next request");
      assert.deepEqual(JSON.parse(afterEmpty!), { done: true }, "turn-counts must answer subsequent empty session with {done:true}");

      const ex = await p.finish();
      assert.equal(ex.code, 0, "turn-counts exits 0 cleanly");
      assertNoExtraOutput(ex, "turn-counts");
    } finally {
      await p.kill();
    }

    // 2. --builder said: full Permit interleaving + empty Permit reply != EOF
    const pSaid = new LineChild(bin, ["--builder", "said", "--db", dbPath]);
    try {
      const reqT1 = Buffer.from('{"thread":1}\n', "utf8");
      pSaid.writeRaw(reqT1.subarray(0, 6));
      pSaid.writeRaw(reqT1.subarray(6));
      assert.deepEqual(JSON.parse((await pSaid.nextLine())!), { take: true });
      pSaid.writeRaw('{"permit":true}\n');
      assert.deepEqual(JSON.parse((await pSaid.nextLine())!), { done: false });

      pSaid.writeRaw('{"thread":1,"cancel":true}\n{"thread":2}\n');
      assert.deepEqual(JSON.parse((await pSaid.nextLine())!), { take: true });
      pSaid.writeRaw('{"permit":true}\n');
      assert.deepEqual(JSON.parse((await pSaid.nextLine())!), { give: true });
      assert.deepEqual(JSON.parse((await pSaid.nextLine())!), { take: true });
      pSaid.writeRaw('{"permit":true}\n');
      assert.deepEqual(JSON.parse((await pSaid.nextLine())!), { done: false });

      // Empty Permit reply line MUST NOT be treated as EOF for --builder said either (fresh thread 3)
      pSaid.writeRaw('{"thread":3}\n');
      assert.deepEqual(JSON.parse((await pSaid.nextLine())!), { take: true });
      pSaid.writeRaw('\n{"thread":999}\n');
      assert.deepEqual(JSON.parse((await pSaid.nextLine())!), { done: false }, "said empty permit reply must reject once without EOF");
      const saidAfterEmpty = await pSaid.nextLine();
      assert.notEqual(saidAfterEmpty, null, "said must stay alive after empty permit reply and answer next request");
      assert.deepEqual(JSON.parse(saidAfterEmpty!), { done: true }, "said must answer subsequent empty thread with {done:true}");

      const exSaid = await pSaid.finish();
      assert.equal(exSaid.code, 0, "said exits 0 cleanly");
      assertNoExtraOutput(exSaid, "said");
    } finally {
      await pSaid.kill();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("subprocess(reader-contract-footprint & reader-contract-memory): live --builder footprint exact SIGTERM/keep-open and --builder memory empty-stdin exit 0", async () => {
  const bin = resolvePionReader();
  const dir = freshDir("sf-sub-fpmem-");
  try {
    // 1. --builder footprint --keep-open sequential requests + EOF exit 0
    const sample = join(dir, "sample");
    mkdirSync(sample, { recursive: true });
    writeFileSync(join(sample, "a.txt"), "hello-footprint");
    const pFp = new LineChild(bin, ["--builder", "footprint", "--keep-open"]);
    const ans1 = await pFp.askJson({ path: sample });
    const ans2 = await pFp.askJson({ path: sample });
    assert.equal(ans1.complete, true);
    assert.equal(ans2.complete, true);
    const exFp = await pFp.finish();
    assert.equal(exFp.code, 0, "footprint --keep-open exits 0 on EOF");
    assertNoExtraOutput(exFp, "footprint --keep-open");

    // 2. --builder footprint idle SIGTERM exits with exact signal SIGTERM
    if (process.platform !== "win32") {
      const pTerm = new LineChild(bin, ["--builder", "footprint", "--keep-open"]);
      const exTerm = await pTerm.kill("SIGTERM");
      assert.equal(exTerm.signal, "SIGTERM", `footprint SIGTERM must exit with signal SIGTERM, got code=${exTerm.code} sig=${exTerm.signal}`);
      assertNoExtraOutput(exTerm, "footprint SIGTERM");
    }

    // 3. --builder memory empty stdin -> exit 0, zero stdout
    const pMem = new LineChild(bin, ["--builder", "memory", "--shell-dir", join(dir, "mem")]);
    const exMem = await pMem.finish();
    assert.equal(exMem.code, 0, "memory empty stdin exits 0");
    assertNoExtraOutput(exMem, "memory empty stdin");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
