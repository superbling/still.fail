// A step's budget (`WasmSql.beginStep`) holds for everything run inside it, until `endStep`: over it, the statement is
// stopped, the step is rolled back whole and `endStep` says so. Real SQLite Wasm, a clock of the test's own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SqlMeter } from "../web/src/core/sql-meter.ts";
import { type WasmDb, WasmSql, wasmCapiOf } from "../web/src/core/wasm-sql.ts";

const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
const capi = wasmCapiOf(sqlite3)!;
const count = (to: number) => `WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM n WHERE x < ${to}) SELECT sum(x) FROM n`;

const opened = (): WasmSql => {
  const sql = new WasmSql(new sqlite3.oo1.DB(":memory:") as unknown as WasmDb, capi, new SqlMeter());
  sql.exec("CREATE TABLE t(k INTEGER PRIMARY KEY)");
  return sql;
};
const kept = (sql: WasmSql): unknown => sql.all("SELECT count(*) FROM t")[0]![0];

test("a step over its steps is stopped inside, rolled back whole and said out by endStep", () => {
  const sql = opened();
  try {
    assert.deepEqual(sql.beginStep({ steps: 3000 }), { done: null });
    assert.equal(sql.run("INSERT INTO t VALUES (1)"), 1);
    assert.throws(() => sql.all(count(5000)));
    const out = sql.endStep(true);
    assert.ok("preempted" in out);
    assert.equal(out.preempted.by, "steps");
    assert.equal(out.preempted.steps, 4000);
    assert.equal(kept(sql), 0);
  } finally {
    sql.close();
  }
});

test("a step over its time is stopped inside too", () => {
  const sql = opened();
  const now = performance.now.bind(performance);
  let ms = 1000;
  performance.now = () => (ms += 1);
  try {
    assert.deepEqual(sql.beginStep({ ms: 16 }), { done: null });
    assert.equal(sql.run("INSERT INTO t VALUES (1)"), 1);
    assert.throws(() => sql.all(count(50_000)));
    const out = sql.endStep(true);
    assert.ok("preempted" in out);
    assert.equal(out.preempted.by, "ms");
    assert.equal(kept(sql), 0);
  } finally {
    performance.now = now;
    sql.close();
  }
});

test("a step's steps add up over its statements, and a step within its budget says how many it took", () => {
  const sql = opened();
  try {
    assert.deepEqual(sql.beginStep({ steps: 100_000 }), { done: null });
    assert.equal(sql.all(count(5000)).length, 1);
    assert.throws(() => sql.all(count(5000)));
    const out = sql.endStep(true);
    assert.ok("preempted" in out && out.preempted.steps === 101_000);

    assert.deepEqual(sql.beginStep({ steps: 200_000 }), { done: null });
    assert.equal(sql.run("INSERT INTO t VALUES (1)"), 1);
    assert.equal(sql.all(count(5000)).length, 1);
    const end = sql.endStep(true);
    assert.ok("steps" in end && end.steps > 0 && end.steps <= 200_000);
    assert.equal(kept(sql), 1);
  } finally {
    sql.close();
  }
});
