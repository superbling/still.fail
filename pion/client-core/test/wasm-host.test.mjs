// PION_CORE_WASM_DIR=<dir> node --test pion/client-core/test/wasm-host.test.mjs
// Put the pinned toolchain's share/pion/pion_wasm_rt.mjs in <dir> along with two builds of
// pion/client-core/packages/core_runtime (pionc build --release --target wasm32 -o ...):
// core.wasm with PION_NO_WASM_OPT=1 and core.opt.wasm with PION_WASM_OPT set to Binaryen's wasm-opt.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { SqlMeter } from "../../../web/src/core/sql-meter.ts";
import { shellAsk, shellAskRaw, heavyRead } from "./wasm-budget.mjs";
import { pionShell } from "../../../web/src/core/pion-shell.ts";
import { loadPionCore, PendingStorage } from "../../../web/src/core/pion-host.ts";

const dir = process.env.PION_CORE_WASM_DIR;
assert.ok(dir, "Set PION_CORE_WASM_DIR to the two core_runtime builds and their matching runtime");
const { createPionRuntime } = await import(pathToFileURL(join(dir, "pion_wasm_rt.mjs")));

// No automatic stand-ins for new imports. Every unimplemented call, including test hooks, aborts
// the calling instance, and the first nonempty startup has an instance of its own.
const pending = [
  "bsh_ask", "bsh_call", "bsh_free", "bsh_now", "bsh_random", "bsh_set_waiting", "bsh_start", "bsh_stop",
  "bsh_wait", "mb_core_queued", "pion_core_accounts_data", "pion_core_accounts_len",
  "pion_core_accounts_read", "pion_core_accounts_remove_atomic", "pion_core_accounts_sync_dir",
  "pion_core_accounts_write_atomic", "pion_core_dir_owner_lock_acquire",
  "pion_core_dir_owner_lock_release", "pion_core_e2e_device_mode", "pion_core_former_file",
  "pion_core_kept_read", "pion_core_kept_stage", "pion_core_listen_close", "pion_core_listen_next",
  "pion_core_listen_open", "pion_core_listen_respond", "pion_core_picked_hash", "pion_core_picked_read",
  "pion_core_picked_release", "pion_core_secure_ask", "pion_core_secure_ask_strict", "pion_core_secure_check_user", "pion_core_secure_close", "pion_core_secure_delete",
  "pion_core_secure_get", "pion_core_secure_get_many", "pion_core_secure_kek_backend",
  "pion_core_secure_kek_get", "pion_core_secure_kek_set", "pion_core_secure_legacy_allow",
  "pion_core_secure_legacy_dir", "pion_core_secure_open", "pion_core_secure_past", "pion_core_secure_set",
  "pion_core_secure_take", "pion_core_secure_strict_can", "pion_core_secure_v2_canon", "pion_core_secure_v2_dir_nonempty",
  "pion_core_secure_v2_mode", "pion_core_secure_v2_read", "pion_core_secure_v2_remove",
  "pion_core_secure_v2_same_file", "pion_core_secure_v2_secure_scan", "pion_core_secure_v2_write",
];

async function owner(module, observe) {
  const rt = createPionRuntime();
  const frames = [], calls = [];
  let memory, mem;
  const bind = rt.bindExports;
  rt.bindExports = exp => {
    bind(exp);
    memory = exp.memory;
  };
  const core = await loadPionCore(module, () => rt, frame => {
    frames.push(frame);
    observe?.(core);
  }, (view, access) => {
    mem = access;
    assert.throws(() => view(0n, 0n), /not bound/);
    return Object.fromEntries(pending.map(name => [name, (...args) => {
      calls.push(name);
      if (name === "pion_core_dir_owner_lock_acquire") {
        assert.equal(new TextDecoder().decode(view(...args)), "probe-π");
      }
      throw new Error("Unimplemented: " + name);
    }]));
  });
  return { core, frames, calls, memory, mem, api: rt.imports.pion_rt };
}

test("shutdown retains a failure during flush and waits for later work", async () => {
  const storage = new PendingStorage();
  const history = Promise.reject(new Error("already returned"));
  storage.issued(history);
  await assert.rejects(history, /already returned/);
  storage.delivered(history);
  const first = Promise.withResolvers(), last = Promise.withResolvers();
  const cause = new Error("aborted write");
  const delivered = first.promise.catch(() => storage.delivered(first.promise));
  storage.issued(first.promise);
  const events = [];
  const stopped = storage.stop(fn => Promise.resolve().then(fn), async () => {
    await delivered;
    storage.issued(last.promise);
    events.push("flush");
  });
  first.reject(cause);
  const failed = stopped.catch(error => { events.push("stop"); return error });
  await new Promise(setImmediate);
  assert.deepEqual(events, ["flush"]);
  last.resolve();
  assert.equal(await failed, cause);
  assert.deepEqual(events, ["flush", "stop"]);
  await storage.stop(fn => fn(), async () => {});
});

for (const file of ["core.wasm", "core.opt.wasm"]) {
  const module = await WebAssembly.compile(await readFile(join(dir, file)));

  test(file + " web capabilities use non-test defaults and wipe collation replies", async t => {
    const { api, memory, mem } = await owner(module);
    assert.equal(api.pion_core_thread_cpu_us(), -1n);
    assert.equal(api.pion_core_thread_csw(), -1n);
    assert.equal(api.pion_core_thread_faults(), -1n);
    assert.equal(api.pion_core_thread_sched_wait_us(), -1n);
    assert.equal(api.pion_core_open_sample(), 0n);
    assert.equal(api.pion_core_thread_nice(), 1000);
    assert.equal(api.pion_core_process_cpu_us(), -1n);
    assert.equal(api.pion_core_asleep_us(), -1n);
    assert.equal(api.pion_core_turn_begin(), undefined);
    assert.equal(api.pion_core_turn_end(), undefined);
    assert.equal(api.pion_core_turn_seen(0n, 512n), 0n);
    for (const name of ["dscp_supported", "perf_on", "e2e_handover_auto", "e2e_handover_by_tests",
      "e2e_trace_requests", "e2e_use_mesh", "e2e_trace_export_ms", "secure_test_asked", "listen_can"]) {
      assert.equal(api["pion_core_" + name](), 0, name);
    }
    for (const which of [0, 1, 2]) assert.equal(api.pion_core_e2e_hub_timeout_ms(which), 0);
    assert.equal(api.pion_core_listen_close_all(), undefined);
    assert.equal(api.pion_core_log_open(0n, 0n), 0);
    assert.equal(api.pion_core_log_close(), undefined);
    const warnings = [];
    t.mock.method(console, "warn", line => warnings.push(line));
    const raw = new TextEncoder().encode('{"names":["a10","a2","A2","café","cafe","café"]}');
    const len = BigInt(raw.length);
    const ptr = mem.alloc(len), out = mem.alloc(8n);
    mem.view(ptr, len).set(raw);
    memory.grow(1);
    assert.equal(api.pion_core_log_open(ptr, len), 0);
    api.pion_core_log_warn(ptr, len);
    api.pion_core_log_warn(0n, 0n);
    assert.equal(api.pion_core_perf_note(ptr, len), undefined);
    assert.equal(api.pion_core_e2e_emit_trace_line(ptr, len), undefined);
    assert.deepEqual(warnings, ["[pion-core] " + new TextDecoder().decode(raw)]);
    const answer = api.pion_core_collate_names(ptr, len, out);
    const size = () => new DataView(memory.buffer, Number(out), 8).getBigInt64(0, true);
    const n = size();
    assert.deepEqual(JSON.parse(new TextDecoder().decode(mem.view(answer, n))), {value:[2,0,0,3,3,3]});
    memory.grow(1);
    const free = api.pion_ptr_free;
    const release = t.mock.method(api, "pion_ptr_free", p => {
      assert.equal(p, answer);
      assert.ok(mem.view(p, n).every(byte => byte === 0));
      free(p);
    });
    api.pion_core_secure_free(0n, 0n);
    api.pion_core_secure_free(answer, n);
    assert.equal(release.mock.callCount(), 1);
    release.mock.restore();
    assert.equal(api.pion_core_collate_names(ptr, 1n, out), 0n);
    assert.equal(size(), 0n);
    assert.throws(() => api.pion_core_collate_names(ptr, -1n, out), RangeError);
    mem.free(out);
    mem.free(ptr);
  });

  test(file + " asynchronous shell replies keep their id and generation across waits", async () => {
    const { mem, memory } = await owner(module);
    const first = Promise.withResolvers(), second = Promise.withResolvers(), late = Promise.withResolvers();
    const gets = [first, second, late];
    const write = Promise.withResolvers();
    let saved, wakes = 0;
    const storage = {
      get: () => gets.shift().promise,
      set(key, bytes) { saved = bytes; return write.promise },
      delete: () => Promise.reject(new Error("aborted")),
    };
    const sh = pionShell(mem, "x", storage, () => { throw new Error("unexpected database") },
      new SqlMeter(), () => wakes++, new PendingStorage()).imports;
    const base = mem.alloc(64n), out = base + 48n;
    const start = () => {
      mem.view(base, 2n).set([120,0]);
      assert.equal(sh.bsh_start(base), 1);
    };
    function call(id, op) {
      mem.view(base, 48n).fill(0);
      mem.view(base, 24n).set(new TextEncoder().encode("storage." + op));
      mem.view(base + 24n, 11n).set(new TextEncoder().encode('{"key":"x"}'));
      mem.view(base + 40n, 2n).set([9,8]);
      sh.bsh_call(id, base, base + 24n, 11n, base + 40n, 2n, 1);
      mem.view(base, 48n).fill(0);
    }
    function take(ptr) {
      const view = mem.view(out, 8n);
      const n = new DataView(view.buffer,view.byteOffset,8).getBigInt64(0,true);
      const bytes = mem.view(ptr, n).slice();
      sh.bsh_free(ptr);
      return [new DataView(bytes.buffer).getBigUint64(0,true),bytes[8],new TextDecoder().decode(bytes.subarray(13))];
    }
    start();
    const id = 2n ** 60n;
    call(id, "get");
    const pending = sh.bsh_wait(1000n, out);
    assert.ok(pending instanceof Promise);
    assert.throws(() => sh.bsh_wait(10n, out), /Concurrent/);
    call(id + 1n, "get");
    memory.grow(1);
    second.resolve(new Uint8Array());
    assert.deepEqual(take(await pending), [id+1n, 1, "{}"]);
    assert.equal(sh.bsh_wait(0n, out), 0n);
    assert.equal(await sh.bsh_wait(1n, out), 0n);
    first.resolve(undefined);
    await new Promise(setImmediate);
    assert.deepEqual(take(sh.bsh_wait(10n, out)), [id, 0, '{"none":true}']);
    call(3n, "set");
    assert.deepEqual([...saved], [9,8]);
    assert.equal(sh.bsh_wait(0n, out), 0n);
    write.resolve();
    assert.deepEqual(take(await sh.bsh_wait(1000n, out)), [3n, 0, "{}"]);
    call(4n, "delete");
    assert.deepEqual(take(await sh.bsh_wait(1000n, out)), [4n, 2, "aborted"]);
    call(id, "get");
    const cancelled = sh.bsh_wait(1000n, out);
    sh.bsh_stop();
    start();
    const prior = wakes;
    late.resolve(new Uint8Array([1]));
    assert.equal(await cancelled, 0n);
    await new Promise(setImmediate);
    assert.equal(sh.bsh_wait(0n, out), 0n);
    assert.equal(wakes, prior);
    sh.bsh_stop();
    mem.free(base);
  });

  test(file + " waits for persistent sql.open and keeps all other asks synchronous", async () => {
    const { mem, memory } = await owner(module);
    const pending = Promise.withResolvers();
    let opens = 0, closed = 0;
    const db = { close() { closed++ }, inTransaction() { return false } };
    const open = name => {
      opens++;
      assert.equal(name, "account-u_5f1");
      return pending.promise;
    };
    const sh = pionShell({...mem, suspending:true}, "x", new Map(), open, new SqlMeter(), () => {}).imports;
    const ptr = mem.alloc(2n);
    mem.view(ptr, 2n).set([120, 0]);
    assert.equal(sh.bsh_start(ptr), 1);
    mem.free(ptr);
    const ask = shellAsk(mem, sh);
    const key = { name:"account-u_5f1" };
    assert.deepEqual(ask("sql.delete", key), {error:"no operation sql.delete"});
    const result = ask("sql.open", key);
    assert.ok(result instanceof Promise, "returned handle before reserve completed");
    memory.grow(1);
    pending.resolve(db);
    const {value} = await result;
    assert.deepEqual(ask("sql.inTransaction", value), {value:false});
    assert.match(ask("sql.open", key).error, /already open/);
    assert.equal(opens, 1);
    assert.deepEqual(ask("sql.close", value), {value:null});
    assert.match(ask("sql.close", value).error, /Invalid database handle/);
    sh.bsh_stop();
    assert.equal(closed, 1);
  });

  test(file + " late opens close without publishing into another generation", async () => {
    const { mem } = await owner(module);
    for (const suspending of [false, true]) {
      const first = Promise.withResolvers(), second = Promise.withResolvers();
      let opens = 0, replies = 0;
      const closed = [];
      const sh = pionShell({
        ...mem, suspending,
        answer(data, out) { replies++; return mem.answer(data, out) },
      }, "x", new Map(), () => (++opens === 1 ? first : second).promise, new SqlMeter(), () => {}).imports;
      const ask = shellAsk(mem, sh);
      const ptr = mem.alloc(2n);
      mem.view(ptr, 2n).set([120, 0]);
      assert.equal(sh.bsh_start(ptr), 1);
      const key = { name:"drive-kept" };
      const initial = ask("sql.open", key);
      if (!suspending) {
        assert.match(initial.error, /require JSPI/);
        first.resolve({ close: () => closed.push(1) });
        await first.promise;
      } else {
        assert.match(ask("sql.open", key).error, /in progress/);
        sh.bsh_stop();
        assert.equal(sh.bsh_start(ptr), 1);
        const current = ask("sql.open", key);
        first.resolve({ close: () => closed.push(1) });
        assert.equal(await initial, undefined);
        assert.equal(replies, 1);
        assert.match(ask("sql.open", key).error, /in progress/);
        second.resolve({ close: () => closed.push(2) });
        assert.equal((await current).value.id, 1);
        assert.equal(opens, 2);
      }
      assert.deepEqual(closed, [1]);
      sh.bsh_stop();
      assert.deepEqual(closed, suspending ? [1,2] : [1]);
      mem.free(ptr);
    }
  });

  test(file + " pairs budget steps across shell asks", async t => {
    const { mem } = await owner(module);
    const { default: init } = await import("@sqlite.org/sqlite-wasm");
    const { memoryDatabase } = await import("./wasm-db.mjs");
    const meter = new SqlMeter();
    const open = memoryDatabase(await init(), meter);
    const sh = pionShell(mem, "x", new Map(), open, meter, () => {}).imports;
    const ptr = mem.alloc(2n);
    mem.view(ptr, 2n).set([120, 0]);
    assert.equal(sh.bsh_start(ptr), 1);
    mem.free(ptr);
    t.after(() => sh.bsh_stop());
    const realNow = performance.now.bind(performance);
    let fakeNow = 1000;
    let fakeStep = 1;
    performance.now = () => (fakeNow += fakeStep);
    t.after(() => { performance.now = realNow; });
    const ask = shellAsk(mem, sh);
    const db = ask("sql.open", {name:":memory:"}).value;
    const other = ask("sql.open", {name:":memory:"}).value;
    const budget = {steps: 200000};
    const begin = (b = budget) => ask("sql.begin", {...db, budget:b});
    const end = commit => ask("sql.end", {...db, commit});
    const inTx = () => ask("sql.inTransaction", db).value;
    const exec = sql => ask("sql.exec", {...db, sql});
    const rows = () => ask("sql.all", {...db, sql:"SELECT k FROM t ORDER BY k"});
    const insert = { ...db, sql:"INSERT INTO t VALUES (1)" };
    const ok = {value:null};
    assert.deepEqual(begin(), ok);
    assert.equal(inTx(), true);
    assert.deepEqual(begin(), {refused:"step_open"});
    assert.deepEqual(end(false), {value:{steps:0}});
    assert.equal(inTx(), false);
    assert.match(end(true).error, /no step open/);
    for (const by of ["steps", "ms"]) {
      assert.deepEqual(begin({[by]:0}), {preempted:{by, steps:0, ms:0, fp:""}});
      assert.equal(inTx(), false);
    }
    assert.deepEqual(exec("CREATE TABLE t(k INTEGER PRIMARY KEY); BEGIN"), ok);
    assert.deepEqual(begin(), {refused:"in_transaction"});
    assert.deepEqual(ask("sql.exec", {...insert, budget}), {refused:"in_transaction"});
    assert.deepEqual(exec("COMMIT"), ok);
    assert.deepEqual(ask("sql.exec", {...db, sql:"DELETE FROM t; DROP TABLE t", budget}), {refused:"multiple_statements"});
    assert.deepEqual(begin(), ok);
    assert.deepEqual(ask("sql.run", insert), {value:1});
    assert.match(ask("sql.run", insert).error, /unique/i);
    assert.ok(end(false).value.steps >= 0);
    assert.deepEqual(rows(), {value:[]});
    assert.deepEqual(begin({steps:3000}), ok);
    assert.deepEqual(ask("sql.run", insert), {value:1});
    for (const op of ["sql.all", "sql.run", "sql.exec"]) {
      assert.deepEqual(ask(op, {...insert, budget}), {refused:"step_open"});
    }
    fakeStep = 50;
    let out;
    try {
      out = ask("sql.all", {...db, sql:heavyRead});
    } finally {
      fakeStep = 1;
    }
    assert.equal(out.preempted.by, "steps");
    assert.equal(out.preempted.steps, 4000);
    assert.ok(out.preempted.fp);
    assert.deepEqual(ask("sql.inTransaction", db), {value:false});
    assert.deepEqual(ask("sql.run", insert), out);
    assert.deepEqual(ask("sql.all", {...db, sql:"SELECT * FROM absent", budget}), out);
    assert.deepEqual(exec("DROP TABLE t"), out);
    assert.deepEqual(begin(), {refused:"step_open"});
    assert.deepEqual(ask("sql.begin", {...other, budget}), ok);
    assert.deepEqual(ask("sql.all", {...other, sql:"SELECT 7"}), {value:[[7]]});
    assert.ok(ask("sql.end", {...other, commit:true}).value.steps >= 0);
    assert.deepEqual(end(true), {value:out});
    assert.deepEqual(rows(), {value:[]});
    assert.deepEqual(begin(), ok);
    assert.deepEqual(ask("sql.run", insert), {value:1});
    fakeStep = 50;
    try {
      assert.equal(ask("sql.all", {...db, sql:heavyRead}).value[0][0], 12502500);
    } finally {
      fakeStep = 1;
    }
    const steps = end(true).value.steps;
    assert.ok(steps > 0 && steps <= budget.steps);
    assert.deepEqual(rows(), {value:[[1]]});
    assert.deepEqual(ask("sql.exec", {...db, sql:"UPDATE t SET k=2", budget}), ok);
    const write = "INSERT INTO t WITH RECURSIVE n(x) AS (VALUES(3) UNION ALL SELECT x+1 FROM n WHERE x<5000) SELECT x FROM n";
    assert.equal(ask("sql.exec", {...db, sql:write, budget:{steps:1000}}).preempted.by, "steps");
    assert.deepEqual(rows(), {value:[[2]]});
    assert.deepEqual(exec("PRAGMA foreign_keys=ON; CREATE TABLE child(k REFERENCES t(k) DEFERRABLE INITIALLY DEFERRED)"), ok);
    assert.deepEqual(begin(), ok);
    assert.deepEqual(exec("INSERT INTO child VALUES(99)"), ok);
    assert.match(end(true).error, /foreign key/i);
    assert.equal(inTx(), false);
    assert.deepEqual(begin(), ok);
    assert.deepEqual(ask("sql.all", {...db, sql:"SELECT * FROM child"}), {value:[]});
    const total = ask("sql.total", {}).value;
    const top = ask("sql.turn", {ms:60000}).value.top;
    const table = ask("sql.meter", {take:true}).value;
    assert.ok(total.calls > 0 && total.us >= 0);
    const measured = table.entries.find(e => e.fp === out.preempted.fp);
    assert.ok(measured.steps >= steps && measured.preempted === 1);
    assert.ok(top.length > 0 && top.length <= 3);
    for (let i = 1; i < top.length; i++) {
      assert.ok(top[i - 1].us > top[i].us || (top[i - 1].us === top[i].us && top[i - 1].steps >= top[i].steps));
    }
    assert.equal(top[0].fp, measured.fp);
    assert.equal(top[0].steps, measured.steps);
    assert.deepEqual(ask("sql.meter", {}).value.entries, []);
    assert.deepEqual(ask("sql.total", {}).value, total);
    assert.ok(end(false).value.steps >= 0);
    // Each read fits alone. Only a budget shared by both calls stops the second read.
    assert.deepEqual(begin({steps:100000}), ok);
    assert.equal(ask("sql.all", {...db, sql:heavyRead}).value[0][0], 12502500);
    const cumulative = ask("sql.all", {...db, sql:heavyRead});
    assert.equal(cumulative.preempted.steps, 101000);
    assert.deepEqual(end(false), {value:cumulative});
    assert.deepEqual(begin(), ok);
    t.diagnostic(JSON.stringify({steps, out, total, measured, cumulative}));
    sh.bsh_stop();
  });

  test(file + " shell frames, storage errors, random and SQL across memory growth", async t => {
    const { mem, memory } = await owner(module);
    const { default: init } = await import("@sqlite.org/sqlite-wasm");
    const { memoryDatabase } = await import("./wasm-db.mjs");
    const meter = new SqlMeter();
    const open = memoryDatabase(await init(), meter);
    const store = new Map();
    const wakes = [];
    const shell = pionShell(mem, "π", store, open, meter, () => {
      wakes.push("wake");
      if (wakes.length === 1) shell.reject(10n, "offline");
    });
    const sh = shell.imports;
    function write(str) {
      const bytes = new TextEncoder().encode(str);
      const ptr = mem.alloc(BigInt(bytes.length + 1));
      mem.view(ptr, BigInt(bytes.length + 1)).set([...bytes, 0]);
      return ptr;
    }
    const out = mem.alloc(8n);
    function take(ptr) {
      const v = mem.view(out, 8n);
      const len = new DataView(v.buffer, v.byteOffset, 8).getBigInt64(0, true);
      const answer = mem.view(ptr, len).slice();
      if (ptr) sh.bsh_free(ptr);
      return answer;
    }
    const decode = b => new TextDecoder().decode(b);
    const ask = shellAsk(mem, sh);
    const path = write("π");
    assert.match(ask("sql.open", {name: ":memory:"}).error, /not started/);
    assert.equal(sh.bsh_start(path), 1);
    assert.equal(sh.bsh_start(path), 0);
    const word = mem.alloc(8n);
    sh.bsh_set_waiting(word);
    mem.view(word, 8n)[0] = 7;
    const id = 2n ** 53n + 9n;
    function call(op, payload) {
      const json = '{"key":"test"}';
      sh.bsh_call(id, write(op), write(json), BigInt(json.length), payload ?? 0n, payload ? 3n : 0n, Number(!!payload));
    }
    const bytes = write("abc");
    call("storage.get");
    call("storage.set", bytes);
    mem.view(bytes, 3n).fill(0);
    call("storage.get");
    store.get = () => { throw new Error("unreadable") };
    call("storage.get");
    const sent = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected network request"));
    sh.bsh_call(id, write("unknown.op"), write("{}"), 2n, 0n, 0n, 0);
    sh.bsh_call(id, write("fetch"), write("{}"), 2n, 0n, 0n, 0);
    memory.grow(1);
    assert.equal(sh.mb_core_queued(), 7n);
    for (const [kind, text, body] of [[0, '{"none":true}', ""], [0, "{}", ""], [1, "{}", "abc"], [2, "unreadable", ""],
      [2, "no operation unknown.op", ""], [2, "missing method", ""]]) {
      const reply = take(sh.bsh_wait(0n, out));
      const header = new DataView(reply.buffer);
      assert.equal(header.getBigUint64(0, true), id);
      assert.equal(header.getUint8(8), kind);
      assert.equal(header.getUint32(9, true), text.length);
      assert.equal(decode(reply.subarray(13)), text + body);
    }
    assert.equal(sent.mock.callCount(), 0);
    assert.equal(take(sh.bsh_wait(0n, out)).length, 0);
    assert.throws(() => sh.bsh_wait(25n, out), /cannot block/);
    assert.throws(() => sh.bsh_ask(path, -1n, 3n, out), RangeError);
    const random = sh.bsh_random(65568);
    assert.ok(mem.view(random, 65568n).subarray(65536).some(Boolean));
    sh.bsh_free(random);
    const db = ask("sql.open", { name: ":memory:" }).value;
    assert.deepEqual(ask("sql.exec", {...db, sql: "CREATE TABLE item (k TEXT PRIMARY KEY, v BLOB); BEGIN"}), {value:null});
    assert.deepEqual(ask("sql.inTransaction", db), {value:true});
    const insert = {...db, sql:"INSERT INTO item VALUES(?, ?)", params:["π", [0, 255]]};
    assert.deepEqual(ask("sql.run", {...insert, budget:{steps:10000}}), {refused:"in_transaction"});
    assert.deepEqual(ask("sql.run", insert), {value:1});
    assert.match(ask("sql.run", insert).error, /unique/i);
    const read = {...db, sql:"SELECT * FROM item"};
    // (the frame alone, as the native shell answers it: one row of TEXT "π" and BLOB 00 ff)
    const bin = shellAskRaw(mem, sh)("sql.all.bin", read);
    assert.deepEqual([...bin], [0, 1, 0, 0, 0, 2, 0, 0, 0, 3, 2, 0, 0, 0, 0xcf, 0x80, 4, 2, 0, 0, 0, 0, 255]);
    assert.deepEqual(ask("sql.all", read), {value:[["π", [0, 255]]]});
    assert.match(ask("sql.all", {...db, sql:"SELECT * FROM missing"}).error, /no such table/i);
    assert.deepEqual(ask("sql.exec", {...db, sql:"ROLLBACK"}), {value:null});
    assert.deepEqual(ask("sql.all", read), {value:[]});
    assert.deepEqual(ask("sql.run", {...insert, budget:{steps:10000}}), {value:1});
    assert.deepEqual(ask("sql.all", {...read, budget:{steps:10000}}), {value:[["π", [0, 255]]]});
    const heavy = "WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM n WHERE x<100000) SELECT sum(x) FROM n";
    assert.equal(ask("sql.all", {...db, sql:heavy, budget:{steps:1}}).preempted.by, "steps");
    assert.deepEqual(ask("sql.close", db), {value:null});
    assert.match(ask("sql.all", read).error, /handle/);
    // A queued notification from the old start cannot consume a new start's ticket.
    assert.deepEqual(wakes, []);
    sh.bsh_stop();
    assert.equal(sh.bsh_start(path), 1);
    shell.reject(9n, "offline");
    shell.notify();
    assert.deepEqual(wakes, []);
    await Promise.resolve();
    assert.deepEqual(wakes, ["wake"]);
    await Promise.resolve();
    assert.deepEqual(wakes, ["wake", "wake"]);
    for (const id of [9n, 10n]) {
      const reply = take(sh.bsh_wait(0n, out));
      assert.equal(new DataView(reply.buffer).getBigUint64(0, true), id);
      assert.equal(reply[8], 2);
    }
    shell.notify();
    sh.bsh_stop();
    assert.equal(sh.bsh_start(path), 1);
    await Promise.resolve();
    assert.equal(wakes.length, 2);
    sh.bsh_stop();
  });

  test(file + " refuses incomplete and conflicting bindings", async () => {
    await assert.rejects(loadPionCore(module, createPionRuntime, assert.fail, () => ({})), error => {
      assert.match(error.message, /Missing Pion core imports/);
      assert.deepEqual(error.message.split(": ")[1].split(", ").sort(), pending.map(n => "pion_rt." + n).sort());
      return true;
    });
    await assert.rejects(loadPionCore(module, createPionRuntime, assert.fail, () => ({ mb_core_emit: assert.fail })),
      /Duplicate Pion core import: mb_core_emit/);
    await assert.rejects(loadPionCore(module, createPionRuntime, assert.fail, () => ({ pion_core_listen_can: assert.fail })),
      /Duplicate Pion core import: pion_core_listen_can/);
  });

  test(file + " synchronous emits reject reentry without leaving a pending send", async () => {
    const {core, api, frames, memory} = await owner(module, current => {
      assert.throws(() => current.start("", "", false), /Reentrant/);
      assert.throws(() => current.send("{}"), /Reentrant/);
      assert.throws(() => current.onWake(), /Reentrant/);
      assert.throws(() => current.stop(), /Reentrant/);
    });
    const word = api.mb_core_queued_word();
    core.send("{}");
    assert.deepEqual(frames, [{fatal:"core runtime not started"}]);
    assert.equal(new DataView(memory.buffer, Number(word), 8).getBigInt64(0, true), 0n);
    assert.equal(core.onWake(), -1n);
    core.stop();
  });

  test(file + " repeated entry before a session, two separate owners", async () => {
    const owners = [await owner(module), await owner(module)];
    for (const o of owners) o.word = o.api.mb_core_queued_word();
    for (let round = 0; round < 3; ++round) {
      for (const {core, frames, calls, memory, api, word} of owners) {
        assert.equal(core.start("", "https://example.com", false), 0);
        assert.deepEqual(frames.splice(0), [{ fatal: "missing data_dir" }]);
        memory.grow(1);
        core.send('{"id":1}', Uint8Array.of(7, 8));
        assert.deepEqual(frames.splice(0), [{ fatal: "core runtime not started" }]);
        assert.equal(core.onWake(), -1n);
        core.stop();
        core.stop();
        assert.deepEqual(frames, []);
        assert.deepEqual(calls, []);
        assert.ok(word && word === api.mb_core_queued_word());
        assert.equal(new DataView(memory.buffer, Number(word), 8).getBigInt64(0, true), 0n);
        assert.equal(api.mb_core_taken_wait_ms(), 0n);
      }
    }
  });

  test(file + " nonempty start initializes sync globals and reaches the directory lock", async () => {
    // startup.pion sets cloud_channel_beta[0] and pushes into host_failed_log before taking the
    // lock. Reaching that import on a fresh instance exercises package initialization without main.
    const {core, frames, calls} = await owner(module);
    assert.throws(() => core.start("probe-π", "https://example.com", true),
      /^Error: Unimplemented: pion_core_dir_owner_lock_acquire$/);
    assert.deepEqual(calls, ["pion_core_dir_owner_lock_acquire"]);
    assert.deepEqual(frames, []);
  });

  test(file + " emit copies a UTF-8 frame and its binary payload, checks ranges after growth", async () => {
    const {api, frames, memory, calls} = await owner(module);
    const text = new TextEncoder().encode('{"id":2,"value":"π"}');
    const data = Uint8Array.of(0, 255, 17);
    const p = api.pion_ptr_alloc(BigInt(text.length + data.length));
    const n = BigInt(text.length);
    for (let round = 0; round < 2; ++round) {
      const buf = new Uint8Array(memory.buffer);
      buf.set(text, Number(p));
      buf.set(data, Number(p + n));
      assert.equal(api.mb_core_emit(p, n, p + n, 3n), 1);
      buf.fill(0, Number(p), Number(p + n) + data.length);
      memory.grow(1);
      assert.deepEqual(frames.splice(0), [{ id: 2, value: "π", bytes: data }]);
    }
    new Uint8Array(memory.buffer).set(text, Number(p));
    const end = BigInt(memory.buffer.byteLength);
    for (const [ptr, len] of [[-1n, 1n], [0n, 1n], [p, -1n], [end - 1n, 2n], [1n << 60n, 0n], [p, 1n << 60n], [1, 1n]]) {
      assert.throws(() => api.mb_core_emit(p, n, ptr, len), RangeError);
      assert.throws(() => api.mb_core_emit(ptr, len, 0n, 0n), RangeError);
    }
    api.pion_ptr_free(p);
    assert.deepEqual(frames, []);
    assert.deepEqual(calls, []);
  });

  test(file + " worker slot retains exactly one reference and releases a replaced placeholder", async () => {
    const {api, memory, calls} = await owner(module);
    const other = await owner(module);
    const slot = api.pion_ptr_alloc(8n);
    const a = api.pion_bytes_new(1n), b = api.pion_bytes_new(1n);
    // Two live Pion objects stand in for an array element and its replacement. Keep one
    // extra reference to b to inspect its local count after read_into drops the slot's b.
    const refs = obj => new DataView(memory.buffer).getUint32(Number(obj) - 20, true);
    api.pion_ptr_write_ptr(slot, 0, a);
    assert.equal(api.pion_core_worker_root_read_into(slot), 0);
    api.pion_core_worker_root_set_from(slot);
    api.pion_core_worker_root_set_from(slot);
    assert.equal(api.pion_core_worker_root_has(), 1);
    assert.equal(other.api.pion_core_worker_root_has(), 0);
    assert.equal(api.pion_core_worker_root_read_into(0n), 0);
    assert.equal(api.pion_core_worker_root_read_into(slot), 1);
    assert.equal(refs(a), 2);
    api.pion_rc_inc(b);
    api.pion_ptr_write_ptr(slot, 0, b);
    api.pion_rc_dec(a);
    memory.grow(1);
    assert.equal(api.pion_core_worker_root_read_into(slot), 1);
    assert.equal(api.pion_ptr_read_ptr(slot, 0), a);
    assert.equal(refs(b), 1);
    assert.equal(refs(a), 2);
    api.pion_core_worker_root_clear();
    api.pion_core_worker_root_set_from(0n);
    assert.equal(api.pion_core_worker_root_has(), 0);
    assert.equal(refs(a), 1);
    api.pion_rc_dec(a);
    api.pion_rc_dec(b);
    api.pion_ptr_free(slot);
    assert.deepEqual(calls, []);
    assert.deepEqual(other.calls, []);
  });
}

test("the host reports epoch milliseconds, monotonic microseconds and local minutes east of UTC", async t => {
  const module = await WebAssembly.compile(await readFile(join(dir, "core.opt.wasm")));
  const {api, calls} = await owner(module);
  t.mock.method(Date, "now", () => 1717200000123);
  t.mock.method(performance, "now", () => 1234.125);
  assert.equal(api.pion_core_wall_now_ms(), 1717200000123n);
  assert.equal(api.pion_core_mono_us(), 1234125n);
  for (const ms of [1704067200000, 1717200000000]) {
    assert.equal(api.pion_core_utc_offset_min(BigInt(ms)), -new Date(ms).getTimezoneOffset() || 0);
  }
  assert.deepEqual(calls, []);
});
