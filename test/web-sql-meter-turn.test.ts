// Web SQL step transaction metering (`WasmSql.beginStep` / `endStep`) and `SqlMeter.turn` duration ordering:
// 1. `SqlMeter.turn` ranks slow low-step statements (`COMMIT`, `PRAGMA wal_checkpoint`) ahead of faster high-step ones,
//    while `SqlMeter.table` keeps its step-descending order.
// 2. `WasmSql.beginStep` and `endStep` record `BEGIN IMMEDIATE`, `COMMIT`, and `ROLLBACK` in `SqlMeter` (including
//    `totalCalls` and `totalUs`), keeping a slow `endStep(true)` `COMMIT` at index 0 of `sql.turn`.
// 3. A failed `endStep(true)` `COMMIT` still records once before rollback, and a preempted `beginStep` preserves
//    `fp: ""` while recording `BEGIN IMMEDIATE` once with `preempted: 1`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SqlError } from "../client/host-sql.ts";
import { printOf, SqlMeter } from "../web/src/core/sql-meter.ts";
import { type WasmCapi, type WasmDb, WasmSql, wasmCapiOf } from "../web/src/core/wasm-sql.ts";

const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
const capi = wasmCapiOf(sqlite3)!;

test("SqlMeter.turn ranks by duration descending while table stays sorted by steps", () => {
  const meter = new SqlMeter();
  const cost = (steps: number, us: number) => ({ steps, fullscan: 0, sorts: 0, autoindex: 0, misses: 0, us });

  meter.add(printOf("PRAGMA incremental_vacuum(64)"), cost(5000, 600), false, 100);
  meter.add(printOf("SELECT k FROM a"), cost(4000, 500), false, 101);
  meter.add(printOf("SELECT k FROM b"), cost(3000, 400), false, 102);
  meter.add(printOf("PRAGMA wal_checkpoint(TRUNCATE)"), cost(1, 180_000), false, 103);
  meter.add(printOf("COMMIT"), cost(0, 350_000), false, 104);

  const turn = meter.turn(0, 3);
  assert.deepEqual(
    turn.top.map((e) => [e.text, e.steps, e.us]),
    [
      ["COMMIT", 0, 350_000],
      ["PRAGMA wal_checkpoint(TRUNCATE)", 1, 180_000],
      ["PRAGMA incremental_vacuum(?)", 5000, 600],
    ],
  );
  assert.equal(meter.table(false).entries[0]!.text, "PRAGMA incremental_vacuum(?)");
});

test("WasmSql meters beginStep and endStep and keeps a slow COMMIT at top of sql.turn", () => {
  const raw = new sqlite3.oo1.DB(":memory:") as unknown as WasmDb;
  let nowMs = 1000;
  const origNow = performance.now.bind(performance);
  performance.now = () => nowMs;
  const wrappedDb: WasmDb = {
    ...(raw.pointer !== undefined ? { pointer: raw.pointer } : {}),
    exec(sql: string) {
      if (sql === "COMMIT") nowMs += 350;
      else if (sql === "BEGIN IMMEDIATE") nowMs += 1;
      else if (sql === "ROLLBACK") nowMs += 2;
      else nowMs += 0.25;
      return raw.exec(sql);
    },
    prepare: (sql: string) => {
      const stmt = raw.prepare(sql);
      if (!sql.startsWith("WITH RECURSIVE")) return stmt;
      return {
        ...(stmt.pointer !== undefined ? { pointer: stmt.pointer } : {}),
        bind: (params) => stmt.bind(params),
        step() {
          nowMs += 0.001;
          return stmt.step();
        },
        get: (into) => stmt.get(into),
        reset: (clear) => stmt.reset(clear),
        finalize: () => stmt.finalize(),
      };
    },
    changes: () => raw.changes(),
    close: () => raw.close(),
  };
  const meter = new SqlMeter();
  const sql = new WasmSql(wrappedDb, capi, meter);
  try {
    sql.exec("CREATE TABLE t(k INTEGER PRIMARY KEY)");
    nowMs += 1;
    const tStart = nowMs;

    assert.deepEqual(sql.beginStep({ steps: 200_000 }), { done: null });
    assert.equal(sql.run("INSERT INTO t VALUES (1)"), 1);
    for (const limit of [200, 210, 220]) {
      const q = `WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM n WHERE x < ${limit}) SELECT sum(x) FROM n`;
      sql.all(q);
    }
    const afterQueriesCalls = meter.totalCalls;
    const afterQueriesUs = meter.totalUs;
    const end = sql.endStep(true);
    assert.ok("steps" in end);

    assert.equal(meter.totalCalls, afterQueriesCalls + 1);
    assert.equal(meter.totalUs - afterQueriesUs, 350_000);

    const top = meter.turn(tStart, 3).top;
    assert.equal(top[0]!.text, "COMMIT");
    assert.equal(top[0]!.calls, 1);
    assert.equal(top[0]!.steps, 0);
    assert.equal(top[0]!.us, 350_000);
    // `BEGIN IMMEDIATE` (1000 us, 0 steps) and the recursive SELECT (~633 us, >0 steps) sit below `COMMIT`.
    assert.equal(top[1]!.text, "BEGIN IMMEDIATE");
    assert.ok(top.length === 3 && top[2]!.steps > 0 && top[2]!.us > 0);

    assert.deepEqual(sql.beginStep({ steps: 200_000 }), { done: null });
    assert.equal(sql.run("INSERT INTO t VALUES (2)"), 1);
    assert.ok("steps" in sql.endStep(false));

    const entries = meter.table(false).entries;
    const beginEntry = entries.find((e) => e.text === "BEGIN IMMEDIATE");
    const commitEntry = entries.find((e) => e.text === "COMMIT");
    const rollbackEntry = entries.find((e) => e.text === "ROLLBACK");
    assert.ok(beginEntry && beginEntry.calls === 2 && beginEntry.us === 2000);
    assert.ok(commitEntry && commitEntry.calls === 1 && commitEntry.steps === 0 && commitEntry.us === 350_000);
    assert.ok(rollbackEntry && rollbackEntry.calls === 1 && rollbackEntry.steps === 0 && rollbackEntry.us === 2000);
  } finally {
    performance.now = origNow;
    sql.close();
  }
});

test("WasmSql records failed endStep COMMIT once and preserves beginStep preemption contract", () => {
  const raw = new sqlite3.oo1.DB(":memory:") as unknown as WasmDb;
  let hook: (() => number) | null = null;
  let failBegin = false;
  const wrappedCapi: WasmCapi = {
    ...capi,
    progressHandler(db, every, look) {
      hook = look;
      return capi.progressHandler(db, every, look);
    },
  };
  const wrappedDb: WasmDb = {
    ...(raw.pointer !== undefined ? { pointer: raw.pointer } : {}),
    exec(sql: string) {
      if (sql === "BEGIN IMMEDIATE" && failBegin) {
        hook?.();
        throw new Error("interrupted");
      }
      return raw.exec(sql);
    },
    prepare: (sql: string) => raw.prepare(sql),
    changes: () => raw.changes(),
    close: () => raw.close(),
  };
  const meter = new SqlMeter();
  const sql = new WasmSql(wrappedDb, wrappedCapi, meter);
  try {
    sql.exec("PRAGMA foreign_keys = ON; CREATE TABLE parent(k INTEGER PRIMARY KEY); CREATE TABLE child(k REFERENCES parent(k) DEFERRABLE INITIALLY DEFERRED);");

    // Pre-spent budget skips BEGIN IMMEDIATE and records nothing.
    for (const by of ["steps", "ms"] as const) {
      assert.deepEqual(sql.beginStep({ [by]: 0 }), { preempted: { by, steps: 0, ms: 0, fp: "" } });
    }
    assert.equal(meter.table(false).entries.find((e) => e.text === "BEGIN IMMEDIATE"), undefined);

    // Deferred FK failure during endStep(true): COMMIT recorded once, internal rollback not counted separately.
    assert.deepEqual(sql.beginStep({ steps: 200_000 }), { done: null });
    sql.exec("INSERT INTO child VALUES (99)");
    assert.throws(() => sql.endStep(true), SqlError);
    assert.equal(sql.inTransaction(), false);
    const afterFk = meter.table(false).entries;
    assert.equal(afterFk.find((e) => e.text === "COMMIT")?.calls, 1);
    assert.equal(afterFk.find((e) => e.text === "ROLLBACK"), undefined);

    // Preempted BEGIN IMMEDIATE preserves `fp: ""` and records one preempted BEGIN IMMEDIATE call.
    failBegin = true;
    const out = sql.beginStep({ steps: 1 });
    assert.ok("preempted" in out);
    assert.equal(out.preempted.by, "steps");
    assert.equal(out.preempted.fp, "");
    const beginEntry = meter.table(false).entries.find((e) => e.text === "BEGIN IMMEDIATE");
    assert.ok(beginEntry && beginEntry.calls === 2 && beginEntry.preempted === 1);
    assert.equal(meter.table(false).entries.find((e) => e.text === "ROLLBACK"), undefined);
  } finally {
    sql.close();
  }
});
