// An account's database in SQLite's official WASM build (the web's worker and tests in Node): statements prepared once
// and kept, each measured by its fingerprint (sql-meter.ts), and run under a budget when asked, as the native apps'
// sql_native driver runs them.
import { type Sql, type SqlBudget, type SqlCost, type SqlPreempted, type SqlRow, type SqlValue, type SqlWithin, SqlError, SqlOutOfBudget, sqlError } from "../../../client/host-sql.ts";
import { type Print, printOf, SqlMeter } from "./sql-meter.ts";

let onSqlCounted: (ms: number, write: boolean) => void = () => {};

/// Optional hook for the legacy TS core's turn-time accounting (`spent.ts`).
export function setSqlCounted(fn: (ms: number, write: boolean) => void): void {
  onSqlCounted = fn;
}

/// What the core uses of SQLite's WASM build (`@sqlite.org/sqlite-wasm`, its oo1 API), as worker.ts loads it: a
/// database on the pool of OPFS files (`opfs-sahpool`), and one in memory.
export type WasmDb = { exec(sql: string): unknown; prepare(sql: string): WasmStmt; changes(): number; close(): void; readonly pointer?: number };
export type WasmStmt = { bind(params: readonly SqlValue[]): WasmStmt; step(): boolean; get(into: unknown[]): unknown[]; reset(clearBindings?: boolean): WasmStmt; finalize(): void; readonly pointer?: number };
/// What a budget and the meter take of the WASM build's C API (its `capi`), by the handles' `pointer`s: none in a
/// build that does not export them (then statements are timed alone, and a budget is refused).
export type WasmCapi = {
  progressHandler(db: number, every: number, look: (() => number) | null): void;
  stmtStatus(stmt: number, op: number, reset: boolean): number;
  /// SQLITE_DBSTATUS_CACHE_MISS so far.
  cacheMisses(db: number): number;
  stmtReadonly(stmt: number): boolean;
  autocommit(db: number): boolean;
  /// SQLITE_DBSTATUS_CACHE_WRITE so far: pages the database wrote out of its cache (absent where not exported).
  cacheWrites?(db: number): number;
  /// Enable `SQLITE_DBCONFIG_ENABLE_QPSG` so `reset(true)` / `clear_bindings` does not force SQLite 3.54+ to
  /// reprepare cached statements on every bind (absent where not exported).
  enableQpsg?(db: number): void;
  /// A statement's current row read cell by cell straight off the module (absent where not exported): what `sql.all.bin`
  /// frames without making a JS value of each text or blob.
  cells?: WasmCells | undefined;
};
/// SQLite's column readers by statement pointer, and the module's memory as it is now (it grows: taken again after
/// every call that can allocate).
export type WasmCells = {
  count(stmt: number): number;
  /// SQLITE_INTEGER 1, SQLITE_FLOAT 2, SQLITE_TEXT 3, SQLITE_BLOB 4, SQLITE_NULL 5.
  type(stmt: number, col: number): number;
  int64(stmt: number, col: number): bigint;
  double(stmt: number, col: number): number;
  /// The cell's UTF-8 (or blob) bytes' address; read `bytes` after it, as SQLite asks.
  text(stmt: number, col: number): number;
  blob(stmt: number, col: number): number;
  bytes(stmt: number, col: number): number;
  heap(): Uint8Array;
};
/// How a database on the pool keeps what a commit has not yet put in place (sqlite.ts `journalFor` chooses).
export type WasmJournal = "wal" | "truncate";
/// What every database of the pool is opened with. One worker holds the pool's files (worker.ts): EXCLUSIVE locking
/// first, before anything reads the file, so WAL keeps its index in the heap (opfs-sahpool has no shared memory) and a
/// file left in WAL by another run opens. A 16 MiB page cache: a large sync rereads fewer pages, and WASM linear memory
/// stays bounded. The journal or log left between transactions is cut back to 4 MiB. TRUNCATE measured faster than
/// PERSIST on OPFS. Temporary tables and a `VACUUM`'s copy in memory (the build's default, `TEMP_STORE=2`, said
/// here): what a rewrite may take is bounded by what it uses (maintenance.json `vacuumWorth.againWebMost`, schema.ts
/// `vacuumAgainWorth`). WAL checkpoints every 1000 pages (~4 MiB): at 2000 a commit paid for one half as often but twice
/// as long (the slowest 115-150 ms against 33-72 ms, test/browser/opfs-wal-bench.mjs), and the log grew past 4 MiB.
/// `auto_vacuum` INCREMENTAL before the journal: a new file is made keeping its free pages at its end (schema.ts
/// `roomRewritten`), never needing `room.vacuum`'s first rewrite; one made before keeps what it was made with.
export const WASM_PRAGMAS: Readonly<Record<WasmJournal, string>> = {
  truncate: "PRAGMA locking_mode = EXCLUSIVE; PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = TRUNCATE; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -16384; PRAGMA journal_size_limit = 4194304; PRAGMA temp_store = MEMORY;",
  wal: "PRAGMA locking_mode = EXCLUSIVE; PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -16384; PRAGMA wal_autocheckpoint = 1000; PRAGMA journal_size_limit = 4194304; PRAGMA temp_store = MEMORY;",
};
export type WasmSqlite = {
  /// The journal its databases are opened in (TRUNCATE where absent).
  journal?: WasmJournal;
  /// The pool's files a database takes: itself, its journal and in WAL its log (2 where absent).
  slots?: number;
  /// Open the database with room for its journal in the pool.
  open(path: string): Promise<WasmDb>;
  /// Open the database synchronously when the pool already has free slots for it and its journal.
  openSync?(path: string): WasmDb;
  memory(): WasmDb;
  /// A file of the pool gone (false: it was not there).
  unlink(path: string): boolean;
  /// Room in the pool for this many files more than it holds (optional: used to top up sync headroom).
  reserve?(files: number): Promise<void>;
  /// Available unused capacity in the pool, when known (allows synchronous open without calling reserve).
  freeCapacity?(): number;
  capi?: WasmCapi | undefined;
};

/// The journal `db` is in now.
function journalOf(db: WasmDb): string {
  const stmt = db.prepare("PRAGMA journal_mode");
  try {
    return stmt.step() ? String(stmt.get([])[0]) : "";
  } finally {
    stmt.finalize();
  }
}

function configureWasmDb(db: WasmDb, capi: WasmCapi | undefined, journal: WasmJournal = "truncate"): WasmSql {
  try {
    db.exec(WASM_PRAGMAS[journal]);
    // (a database SQLite would not put in WAL keeps its rollback journal, as every database did before)
    if (journal === "wal" && journalOf(db) !== "wal") db.exec(WASM_PRAGMAS.truncate);
    return new WasmSql(db, capi);
  } catch (error) {
    try { db.close() } catch {}
    throw error;
  }
}

/// Configure a newly opened OPFS SAH pool database handle synchronously.
export function openWasmDbSync(sqlite: WasmSqlite, name: string): WasmSql {
  if (!sqlite.openSync) throw new Error("Synchronous SQLite open is unavailable");
  return configureWasmDb(sqlite.openSync(`/${name}.sqlite3`), sqlite.capi, sqlite.journal);
}

/// The owner holds the pool lock. Open with room for the database, its journal and its log (`WASM_PRAGMAS`).
export async function openWasmDb(sqlite: WasmSqlite, name: string): Promise<WasmSql> {
  return configureWasmDb(await sqlite.open(`/${name}.sqlite3`), sqlite.capi, sqlite.journal);
}

export function memoryWasmDb(sqlite: WasmSqlite): WasmSql {
  return new WasmSql(sqlite.memory(), sqlite.capi);
}

/// The C API a budget and the meter take, from the WASM build's module (`sqlite3`, as `@sqlite.org/sqlite-wasm`'s
/// `init` gives it): undefined where the build exports none of it.
export function wasmCapiOf(sqlite3: unknown): WasmCapi | undefined {
  type Fn = (...a: number[]) => number;
  type M = {
    capi: Record<string, ((...a: unknown[]) => number) | undefined> & { SQLITE_DBSTATUS_CACHE_MISS?: number; SQLITE_DBSTATUS_CACHE_WRITE?: number };
    wasm: { alloc(n: number): number; heap32(): Int32Array; heap8u?(): Uint8Array; bigIntEnabled?: boolean; exports: Record<string, Fn | undefined> };
  };
  const { capi, wasm } = sqlite3 as M;
  // (the progress handler through the module's binding, which makes a JS function one SQLite calls; the rest straight
  // to the WASM exports: the binding's conversions cost a statement more than the counters they read)
  const progress = capi.sqlite3_progress_handler;
  const status = wasm.exports.sqlite3_stmt_status;
  const dbStatus = wasm.exports.sqlite3_db_status;
  const readonly = wasm.exports.sqlite3_stmt_readonly;
  const autocommit = wasm.exports.sqlite3_get_autocommit;
  if (!progress || !status || !dbStatus || !readonly || !autocommit) return undefined;
  const miss = capi.SQLITE_DBSTATUS_CACHE_MISS ?? 8;
  const write = capi.SQLITE_DBSTATUS_CACHE_WRITE ?? 9;
  const dbConfig = capi.sqlite3_db_config;
  const qpsg = (capi as Record<string, unknown>).SQLITE_DBCONFIG_ENABLE_QPSG as number | undefined ?? 1007;
  let out = 0;
  const status32 = (db: number, op: number) => {
    // (two words of the module's own, taken once and kept)
    if (out === 0) out = wasm.alloc(8);
    dbStatus(db, op, out, out + 4, 0);
    // (read off the module's memory as it is now, which grows: its view taken again each time, as `peek32` does)
    return wasm.heap32()[out >> 2]!;
  };
  const e = wasm.exports;
  const [count, type, int64, double, text, blob, bytes] = [e.sqlite3_column_count, e.sqlite3_column_type, e.sqlite3_column_int64,
    e.sqlite3_column_double, e.sqlite3_column_text, e.sqlite3_column_blob, e.sqlite3_column_bytes];
  const heap = wasm.heap8u?.bind(wasm);
  // (an Int64 crosses as a BigInt only in a WASM_BIGINT build: elsewhere its column reader takes another ABI)
  const cells: WasmCells | undefined = count && type && int64 && double && text && blob && bytes && heap && wasm.bigIntEnabled
    ? {
      count, type, double, text, blob, bytes, heap,
      int64: int64 as unknown as (stmt: number, col: number) => bigint,
    }
    : undefined;
  return {
    progressHandler: (db, every, look) => void progress(db, every, look ?? 0, 0),
    stmtStatus: (stmt, op, reset) => status(stmt, op, reset ? 1 : 0),
    cacheMisses: (db) => status32(db, miss),
    cacheWrites: (db) => status32(db, write),
    ...(dbConfig ? { enableQpsg: (db: number) => void dbConfig(db, qpsg, 1, 0) } : {}),
    cells,
    stmtReadonly: (stmt) => readonly(stmt) !== 0,
    autocommit: (db) => autocommit(db) !== 0,
  };
}

/// SQLite's error in the browser: a write OPFS refused (SQLITE_IOERR: the origin's quota is used up, as a rule) is
/// taken for no room left.
export function webSqlError(e: unknown): SqlError {
  const err = sqlError(e);
  const code = (e as { resultCode?: unknown } | null)?.resultCode;
  if (err.kind === "other" && typeof code === "number" && (code & 0xff) === 10) return new SqlError(err.message, "full");
  return err;
}

/// Most prepared statements kept per database (LRU; oldest finalized when exceeded).
const MAX_STATEMENTS = 256;

type Kept = { stmt: WasmStmt | null; readonly print: Print; readonly entry: boolean };

/// The most a `sql.all.bin` frame holds: what fits in one Pion Bytes.
const MAX_FRAME = 0x7fffffff - 16;
const utf8 = new TextDecoder("utf-8");
const toUtf8 = new TextEncoder();

/// Whether `b[from, end)` is well-formed UTF-8 (Unicode Table 3-7): no overlong forms, surrogates or code points past
/// U+10FFFF.
export function wellFormedUtf8(b: Uint8Array, from: number, end: number): boolean {
  let i = from;
  while (i < end) {
    const c = b[i]!;
    if (c < 0x80) {
      i++;
      continue;
    }
    let need: number;
    let lo = 0x80;
    let hi = 0xbf;
    if (c >= 0xc2 && c <= 0xdf) need = 1;
    else if (c >= 0xe0 && c <= 0xef) {
      need = 2;
      if (c === 0xe0) lo = 0xa0;
      else if (c === 0xed) hi = 0x9f;
    } else if (c >= 0xf0 && c <= 0xf4) {
      need = 3;
      if (c === 0xf0) lo = 0x90;
      else if (c === 0xf4) hi = 0x8f;
    } else return false;
    if (end - i <= need) return false;
    const c1 = b[i + 1]!;
    if (c1 < lo || c1 > hi) return false;
    for (let j = 2; j <= need; j++) {
      const cj = b[i + j]!;
      if (cj < 0x80 || cj > 0xbf) return false;
    }
    i += need + 1;
  }
  return true;
}

/// A `sql.all.bin` frame being written (pion/base/packages/sql/src/binary.pion):
/// a zero byte, u32 rows, u32 columns, then each cell in row order as a tag (0 null or a non-finite float, 1 i64, 2 f64,
/// 3 UTF-8 text, 4 blob, the last two after a u32 length), all little-endian.
class BinFrame {
  bytes = new Uint8Array(4096);
  view = new DataView(this.bytes.buffer);
  pos = 9;

  /// Room for `n` bytes more, failing as SQLite's own too big does past what the frame may hold.
  room(n: number): void {
    if (n > MAX_FRAME - this.pos) throw new SqlError("string or blob too big", "other");
    const want = this.pos + n;
    if (want <= this.bytes.length) return;
    let size = this.bytes.length * 2;
    while (size < want) size *= 2;
    const grown = new Uint8Array(size);
    grown.set(this.bytes.subarray(0, this.pos));
    this.bytes = grown;
    this.view = new DataView(grown.buffer);
  }

  tag(tag: number): void {
    this.room(1);
    this.bytes[this.pos++] = tag;
  }

  sized(tag: number, from: Uint8Array, at: number, len: number): void {
    this.room(5 + len);
    this.bytes[this.pos] = tag;
    this.view.setUint32(this.pos + 1, len, true);
    this.bytes.set(from.subarray(at, at + len), this.pos + 5);
    this.pos += 5 + len;
  }

  /// Column `col` of the row `stmt` stands on.
  cell(cells: WasmCells, stmt: number, col: number): void {
    switch (cells.type(stmt, col)) {
      case 1: {
        this.room(9);
        this.bytes[this.pos] = 1;
        this.view.setBigInt64(this.pos + 1, cells.int64(stmt, col), true);
        this.pos += 9;
        return;
      }
      case 2: {
        const x = cells.double(stmt, col);
        if (!Number.isFinite(x)) return this.tag(0);
        this.room(9);
        this.bytes[this.pos] = 2;
        this.view.setFloat64(this.pos + 1, x, true);
        this.pos += 9;
        return;
      }
      case 3: {
        const ptr = cells.text(stmt, col);
        const len = cells.bytes(stmt, col);
        const heap = cells.heap();
        if (ptr === 0 || len === 0) return this.sized(3, heap, 0, 0);
        if (wellFormedUtf8(heap, ptr, ptr + len)) return this.sized(3, heap, ptr, len);
        // (as the shell replaces it: Rust's from_utf8_lossy and the Encoding Standard both put one U+FFFD for each
        // maximal ill-formed part)
        const lossy = toUtf8.encode(utf8.decode(heap.subarray(ptr, ptr + len)));
        return this.sized(3, lossy, 0, lossy.length);
      }
      case 4: {
        const ptr = cells.blob(stmt, col);
        const len = cells.bytes(stmt, col);
        return this.sized(4, cells.heap(), ptr === 0 ? 0 : ptr, ptr === 0 ? 0 : len);
      }
      default:
        return this.tag(0);
    }
  }

  finish(rows: number, cols: number): Uint8Array {
    this.bytes[0] = 0;
    this.view.setUint32(1, rows, true);
    this.view.setUint32(5, cols, true);
    return this.bytes.subarray(0, this.pos);
  }
}

/// A test's ceiling on every statement's steps outside a step (`WebHost.sqlStrict`, as the shell's `sql.meter
/// {strict}`): one run over it fails, naming its fingerprint. 0: none.
let strictSteps = 0;

/// The test's ceiling set (0 lets it go).
export function setWebSqlStrict(steps: number): void {
  strictSteps = steps > 0 ? steps : 0;
}

/// The web's statements, by fingerprint (sql-meter.ts): one meter for the worker's databases, as the shell keeps one.
export const WEB_METER = new SqlMeter();

const STMTSTATUS_FULLSCAN = 1;
const STMTSTATUS_SORT = 2;
const STMTSTATUS_AUTOINDEX = 3;
const STMTSTATUS_VM_STEP = 4;
/// The VM steps between two looks at a budget (as the shell's EVERY).
const EVERY = 1000;

/// A budget armed on a database, as its progress handler reads it. The web's worker cannot see the page's messages
/// while SQLite runs (no shared memory between them), so a budget that gives way (`yield`) runs to its steps or time.
class Armed {
  readonly every: number;
  /// A test's ceiling (`setWebSqlStrict`), not a budget asked: running out of it fails the statement.
  readonly strict: boolean;
  looks = 0;
  by: SqlPreempted["by"] | null = null;
  readonly #steps: number | undefined;
  readonly #ms: number | undefined;
  #deadline: number | undefined;
  constructor(budget: SqlBudget, strict = false) {
    this.strict = strict;
    this.#steps = budget.steps;
    this.#ms = budget.ms;
    // (one handler a database, installed once and looked at every EVERY steps: a step budget holds to within EVERY)
    this.every = EVERY;
  }
  /// Its time counted from `now` (ms), the clock its statement or step was begun by.
  start(now: number): void {
    this.#deadline = this.#ms === undefined ? undefined : now + this.#ms;
  }
  look(): number {
    this.looks++;
    if (this.#steps !== undefined && this.looks * this.every > this.#steps) this.by = "steps";
    else if (this.#deadline !== undefined && performance.now() >= this.#deadline) this.by = "ms";
    else return 0;
    return 1;
  }
  get steps(): number {
    return this.looks * this.every;
  }
}

/// An account's database in SQLite's WASM build: statements prepared once and kept (LRU-bounded), each measured
/// (`WEB_METER`), and run under a budget when asked (`*Within`, `step`), as in sql_native.
export class WasmSql implements Sql {
  entryGeneration = 0;
  readonly #db: WasmDb;
  /// Each statement asked by its text (LRU-bounded): its prepared handle (none for an `exec`, or till first run), its
  /// fingerprint and whether it names `entry`, all worked out once as it is first asked.
  readonly #kept = new Map<string, Kept>();
  readonly #capi: WasmCapi | undefined;
  readonly #meter: SqlMeter;
  #closed = false;
  /// The step open (`step`), or what it ran out of.
  #step: Armed | null = null;
  #stepOut: SqlPreempted | null = null;

  constructor(db: WasmDb, capi?: WasmCapi, meter: SqlMeter = WEB_METER) {
    this.#db = db;
    this.#capi = db.pointer !== undefined ? capi : undefined;
    this.#meter = meter;
    if (db.pointer !== undefined) this.#capi?.enableQpsg?.(db.pointer);
  }

  /// What is kept of `sql`, made the most recent; `prepare`: with its statement prepared (reading the schema, so a damaged
  /// file fails here first), failing as SqlError.
  #keep(sql: string, prepare: boolean): Kept {
    const kept = this.#kept;
    let k = kept.get(sql);
    if (k !== undefined) {
      kept.delete(sql);
      kept.set(sql, k);
    } else {
      k = { stmt: null, print: printOf(sql), entry: /\bentry\b/i.test(sql) };
      while (kept.size >= MAX_STATEMENTS) {
        const oldestKey = kept.keys().next().value as string;
        const oldest = kept.get(oldestKey)!;
        kept.delete(oldestKey);
        try {
          oldest.stmt?.finalize();
        } catch {
          // An errored statement can report its prior error on finalize; eviction must still finish.
        }
      }
      kept.set(sql, k);
    }
    if (prepare && k.stmt === null) {
      try {
        k.stmt = this.#db.prepare(sql);
      } catch (e) {
        throw webSqlError(e);
      }
    }
    return k;
  }

  /// The budget armed now; the progress handler, installed the first time one is (installing it again each time cost
  /// a statement several times what it ran), looks at it.
  #armed: Armed | null = null;
  #handler = false;
  /// The database's cache misses as last read (`SQLITE_DBSTATUS_CACHE_MISS` counts from its open).
  #misses = -1;

  #arm(armed: Armed): void {
    if (!this.#handler) {
      this.#handler = true;
      this.#capi!.progressHandler(this.#db.pointer!, EVERY, () => this.#armed?.look() ?? 0);
    }
    this.#armed = armed;
  }

  #disarm(): void {
    this.#armed = null;
  }

  /// The statement measured now: whether it armed its own budget, and when it began (ms). A statement runs to its end
  /// before another begins (nothing it calls runs one), so one of each is kept rather than made for every statement.
  #own = false;
  #t0 = 0;
  /// Whether the statement under way writes (`exec`, `run`), as it is counted (`onSqlCounted`).
  #writes = false;
  /// What the statement measured last cost, given to the meter (which keeps none of it) and written over by the next.
  readonly #cost: SqlCost = { steps: 0, fullscan: 0, sorts: 0, autoindex: 0, misses: 0, us: 0 };

  /// A statement begins: refused once its step ran out, the database's cache misses read the first time, `armed`
  /// armed when it is the statement's own (a step's is armed already). `#end` or `#fail` measures it.
  #begin(armed: Armed | null): void {
    if (this.#stepOut !== null) throw new SqlOutOfBudget(this.#stepOut);
    const capi = this.#capi;
    if (capi && this.#misses < 0) this.#misses = capi.cacheMisses(this.#db.pointer!);
    const t0 = performance.now();
    this.#t0 = t0;
    this.#own = capi !== undefined && armed !== null && armed !== this.#step;
    if (this.#own) {
      armed!.start(t0);
      this.#arm(armed!);
    }
  }

  /// The statement begun ended: its cost counted (the statement's own counters, read and reset, so a statement kept
  /// and run again counts only this run). Where it failed (`failed`), what it threw is thrown, or, when it ran out of
  /// `armed`, that it did.
  #end(print: Print, armed: Armed | null, stmt: WasmStmt | null, failed = false, error: unknown = null): void {
    const t1 = performance.now();
    onSqlCounted(t1 - this.#t0, this.#writes);
    const us = Math.round((t1 - this.#t0) * 1000);
    if (this.#own) {
      this.#own = false;
      this.#disarm();
    }
    const capi = this.#capi;
    const cost = this.#cost;
    cost.steps = armed?.steps ?? 0;
    cost.fullscan = 0;
    cost.sorts = 0;
    cost.autoindex = 0;
    cost.misses = 0;
    cost.us = us;
    if (capi) {
      const p = stmt?.pointer;
      if (p !== undefined) {
        cost.steps = capi.stmtStatus(p, STMTSTATUS_VM_STEP, true);
        cost.fullscan = capi.stmtStatus(p, STMTSTATUS_FULLSCAN, true);
        cost.sorts = capi.stmtStatus(p, STMTSTATUS_SORT, true);
        cost.autoindex = capi.stmtStatus(p, STMTSTATUS_AUTOINDEX, true);
      }
      const now = capi.cacheMisses(this.#db.pointer!);
      cost.misses = now - this.#misses;
      this.#misses = now;
    }
    const ranOut = failed && armed?.by != null ? armed : null;
    this.#meter.add(print, cost, ranOut !== null, t1);
    if (ranOut?.strict) throw new SqlError(`over the test budget of ${strictSteps} steps: ${print.fp} ${print.text}`, "other");
    if (ranOut !== null) {
      const preempted: SqlPreempted = { by: ranOut.by!, steps: ranOut.steps, ms: Math.floor(us / 1000), fp: print.fp };
      if (ranOut === this.#step) {
        // the step's transaction rolled back whole, and every statement after it refused till `step` returns
        this.#disarm();
        this.#rollbackIfOpen();
        this.#step = null;
        this.#stepOut = preempted;
      }
      throw new SqlOutOfBudget(preempted);
    }
    if (failed) throw webSqlError(error);
  }

  /// The statement begun failed with `error`: `#end`'s, thrown.
  #fail(print: Print, armed: Armed | null, stmt: WasmStmt | null, error: unknown): never {
    this.#end(print, armed, stmt, true, error);
    throw webSqlError(error);
  }

  #rollbackIfOpen(): void {
    if (this.#capi && !this.#capi.autocommit(this.#db.pointer!)) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {}
    }
  }

  /// What a statement asked with no budget of its own runs under: the step's, or the test's ceiling, or nothing.
  #ambient(): Armed | null {
    if (this.#step !== null) return this.#step;
    return strictSteps > 0 && this.#capi !== undefined ? new Armed({ steps: strictSteps }, true) : null;
  }

  exec(sql: string): void {
    this.#exec(this.#ambient(), sql);
  }

  #exec(armed: Armed | null, sql: string): void {
    const { print, entry } = this.#keep(sql, false);
    if (entry) this.entryGeneration++;
    this.#writes = true;
    this.#begin(armed);
    try {
      this.#db.exec(sql);
    } catch (e) {
      this.#fail(print, armed, null, e);
    }
    this.#end(print, armed, null);
  }

  run(sql: string, params: readonly SqlValue[] = []): number {
    return this.#run(this.#ambient(), sql, params);
  }

  all(sql: string, params: readonly SqlValue[] = []): SqlRow[] {
    return this.#all(this.#ambient(), sql, params);
  }

  /// `run` under `armed` (the step's, a call's own, or none), measured.
  #run(armed: Armed | null, sql: string, params: readonly SqlValue[]): number {
    const k = this.#keep(sql, true);
    if (k.entry) this.entryGeneration++;
    this.#writes = true;
    const s = k.stmt!;
    const print = k.print;
    this.#begin(armed);
    let changes = 0;
    try {
      if (params.length > 0) s.bind(params);
      s.step();
      changes = this.#db.changes();
    } catch (e) {
      try {
        s.reset(true);
      } catch {}
      this.#fail(print, armed, s, e);
    }
    try {
      s.reset(true);
    } catch (e) {
      this.#fail(print, armed, s, e);
    }
    this.#end(print, armed, s);
    return changes;
  }

  /// `all` under `armed` (the step's, a call's own, or none), measured.
  #all(armed: Armed | null, sql: string, params: readonly SqlValue[]): SqlRow[] {
    this.#writes = false;
    const { stmt, print } = this.#keep(sql, true);
    const s = stmt!;
    this.#begin(armed);
    const rows: SqlRow[] = [];
    try {
      if (params.length > 0) s.bind(params);
      while (s.step()) {
        const row = s.get([]);
        // Honor `SqlValue` (host-of.ts: no BigInt): sqlite-wasm returns BigInt for INTEGER values outside ±(2^53-1).
        for (let i = 0; i < row.length; i++) {
          if (typeof row[i] === "bigint") row[i] = Number(row[i]);
        }
        rows.push(row as SqlRow);
      }
    } catch (e) {
      try {
        s.reset(true);
      } catch {}
      this.#fail(print, armed, s, e);
    }
    try {
      s.reset(true);
    } catch (e) {
      this.#fail(print, armed, s, e);
    }
    this.#end(print, armed, s);
    return rows;
  }

  /// Whether `allBin` can frame rows here: the C API's column readers are exported.
  get binRows(): boolean {
    return this.#capi?.cells !== undefined;
  }

  /// `all`'s rows as a `sql.all.bin` frame (`BinFrame`), each text and blob copied straight from SQLite's memory.
  allBin(sql: string, params: readonly SqlValue[] = []): Uint8Array {
    return this.#allBin(this.#ambient(), sql, params);
  }

  allBinWithin(budget: SqlBudget, sql: string, params: readonly SqlValue[] = []): SqlWithin<Uint8Array> {
    return this.#within(budget, sql, false, (armed) => this.#allBin(armed, sql, params));
  }

  #allBin(armed: Armed | null, sql: string, params: readonly SqlValue[]): Uint8Array {
    const cells = this.#capi?.cells;
    if (cells === undefined) throw new SqlError("no operation sql.all.bin", "other");
    this.#writes = false;
    const { stmt, print } = this.#keep(sql, true);
    const s = stmt!;
    const p = s.pointer!;
    this.#begin(armed);
    const frame = new BinFrame();
    let rows = 0;
    let cols = 0;
    try {
      if (params.length > 0) s.bind(params);
      cols = cells.count(p);
      while (s.step()) {
        if (rows === 0xffffffff) throw new SqlError("string or blob too big", "other");
        rows++;
        for (let i = 0; i < cols; i++) frame.cell(cells, p, i);
      }
    } catch (e) {
      try {
        s.reset(true);
      } catch {}
      this.#fail(print, armed, s, e);
    }
    try {
      s.reset(true);
    } catch (e) {
      this.#fail(print, armed, s, e);
    }
    this.#end(print, armed, s);
    return frame.finish(rows, cols);
  }

  /// The database's page cache since it was opened: pages read from the file (misses) and written to it (each a
  /// dirty page a commit or a spill wrote). Undefined where the C API is not exported.
  pageStats(): { misses: number; writes: number } | undefined {
    const capi = this.#capi;
    if (!capi?.cacheWrites) return undefined;
    return { misses: capi.cacheMisses(this.#db.pointer!), writes: capi.cacheWrites(this.#db.pointer!) };
  }

  /// Why a budget cannot run `sql` now: a host with no C API to arm it, a step open, more than one statement, or a
  /// transaction another opened that interrupting it would roll back (a read alone excepted).
  #refusal(sql: string, write: boolean): string | null {
    if (this.#capi === undefined) return "no_budgets";
    if (this.#step !== null || this.#stepOut !== null) return "step_open";
    const print = this.#keep(sql, false).print;
    if (print.multi) return "multiple_statements";
    if (!this.#capi.autocommit(this.#db.pointer!)) {
      if (write || !print.select) return "in_transaction";
      const p = this.#keep(sql, true).stmt!.pointer;
      if (p === undefined || !this.#capi.stmtReadonly(p)) return "in_transaction";
    }
    return null;
  }

  #within<T>(budget: SqlBudget, sql: string, write: boolean, run: (armed: Armed) => T): SqlWithin<T> {
    const refused = this.#refusal(sql, write);
    if (refused !== null) return { refused };
    try {
      return { done: run(new Armed(budget)) };
    } catch (e) {
      if (e instanceof SqlOutOfBudget) return { preempted: e.preempted };
      throw e;
    }
  }

  allWithin(budget: SqlBudget, sql: string, params: readonly SqlValue[] = []): SqlWithin<SqlRow[]> {
    return this.#within(budget, sql, false, (armed) => this.#all(armed, sql, params));
  }

  runWithin(budget: SqlBudget, sql: string, params: readonly SqlValue[] = []): SqlWithin<number> {
    return this.#within(budget, sql, true, (armed) => this.#run(armed, sql, params));
  }

  execWithin(budget: SqlBudget, sql: string): SqlWithin<void> {
    return this.#within(budget, sql, true, (armed) => this.#exec(armed, sql));
  }

  inTransaction(): boolean {
    if (!this.#capi) throw new SqlError("SQLite autocommit state unavailable", "other");
    return !this.#capi.autocommit(this.#db.pointer!);
  }

  // A shell caller must return the same interruption even for a new budget or an invalid
  // statement, before SQLite prepares it. Only endStep consumes the interruption.
  get stepPreempted(): SqlPreempted | null {
    return this.#stepOut;
  }

  /// Record a transaction-boundary statement (`BEGIN IMMEDIATE`, `COMMIT`, `ROLLBACK`) outside `#begin`/`#end`.
  /// On Web, `SqlMeter.add` folds `endStep` `COMMIT`/`ROLLBACK` into `sql.total` (`stillfail.sql.sqlite_ms`), while
  /// `stillfail.sql.ms` and `stillfail.sql.calls` count only shell-asked statements (`Shell::tally_asks`).
  #recordTx(print: Print, t0: number, t1: number, preempted: boolean, steps: number): void {
    onSqlCounted(t1 - t0, true);
    const capi = this.#capi;
    const cost = this.#cost;
    cost.steps = steps;
    cost.fullscan = 0;
    cost.sorts = 0;
    cost.autoindex = 0;
    cost.misses = 0;
    cost.us = Math.round((t1 - t0) * 1000);
    if (capi) {
      const now = capi.cacheMisses(this.#db.pointer!);
      cost.misses = now - this.#misses;
      this.#misses = now;
    }
    this.#meter.add(print, cost, preempted, t1);
  }

  /// Run a transaction-boundary statement in `endStep` without going through `#exec` (no `strictSteps` preemption).
  #execTx(sql: string): void {
    const { print } = this.#keep(sql, false);
    const capi = this.#capi;
    if (capi && this.#misses < 0) this.#misses = capi.cacheMisses(this.#db.pointer!);
    const t0 = performance.now();
    let failed = false;
    let error: unknown = null;
    try {
      this.#db.exec(sql);
    } catch (e) {
      failed = true;
      error = e;
    }
    this.#recordTx(print, t0, performance.now(), false, 0);
    if (failed) {
      this.#rollbackIfOpen();
      throw webSqlError(error);
    }
  }

  beginStep(budget: SqlBudget): SqlWithin<null> {
    if (this.#capi === undefined) return { refused: "no_budgets" };
    if (this.#step !== null || this.#stepOut !== null) return { refused: "step_open" };
    if (this.inTransaction()) return { refused: "in_transaction" };
    // A step whose budget is spent as it begins runs no BEGIN and is out at once, as on every host: spent is no steps
    // left or its time already out (`ms: 0`); giving way never is here, the worker seeing no message wait (`Armed`).
    if (budget.steps === 0 || (budget.ms !== undefined && budget.ms <= 0)) return { preempted: { by: budget.steps === 0 ? "steps" : "ms", steps: 0, ms: 0, fp: "" } };
    const { print } = this.#keep("BEGIN IMMEDIATE", false);
    const capi = this.#capi;
    if (this.#misses < 0) this.#misses = capi.cacheMisses(this.#db.pointer!);
    const armed = new Armed(budget);
    const t0 = performance.now();
    armed.start(t0);
    this.#arm(armed);
    let failed = false;
    let error: unknown = null;
    try {
      this.#db.exec("BEGIN IMMEDIATE");
    } catch (e) {
      failed = true;
      error = e;
    }
    const t1 = performance.now();
    const preempted = failed && armed.by !== null;
    this.#recordTx(print, t0, t1, preempted, armed.steps);
    if (failed) {
      this.#disarm();
      this.#rollbackIfOpen();
      // (its own budget stopping the BEGIN is the step out of it)
      if (preempted) return { preempted: { by: armed.by!, steps: armed.steps, ms: Math.floor(t1 - t0), fp: "" } };
      throw webSqlError(error);
    }
    this.#step = armed;
    return { done: null };
  }

  endStep(commit: boolean): { steps: number } | { preempted: SqlPreempted } {
    const ranOut = this.#stepOut;
    this.#stepOut = null;
    if (ranOut !== null) return { preempted: ranOut };
    const armed = this.#step;
    if (!armed) throw new SqlError("no step open", "other");
    this.#step = null;
    this.#disarm();
    if (this.inTransaction()) this.#execTx(commit ? "COMMIT" : "ROLLBACK");
    return { steps: armed.steps };
  }

  step<T>(budget: SqlBudget, fn: () => T): SqlWithin<T> {
    const begun = this.beginStep(budget);
    if (!("done" in begun)) return begun;
    let value: T;
    try {
      value = fn();
    } catch (e) {
      // Preserve the callback's error even if cleanup fails. An interrupted step wins, as
      // it also does when the callback catches the interruption and returns normally.
      try {
        const end = this.endStep(false);
        if ("preempted" in end) return end;
      } catch {}
      throw e;
    }
    const end = this.endStep(true);
    return "preempted" in end ? end : { done: value };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#step || this.#stepOut) {
      try {
        this.endStep(false);
      } catch {
        // Still finalize and close the connection if rollback failed.
      }
    }
    for (const k of this.#kept.values()) {
      try {
        k.stmt?.finalize();
      } catch {
        // Ignore finalize errors so remaining statements and the db handle are still closed.
      }
    }
    this.#kept.clear();
    try {
      this.#db.close();
    } catch {
      // Closing a damaged or already-closed handle must not leak a raw SQLite3Error.
    }
  }
}
