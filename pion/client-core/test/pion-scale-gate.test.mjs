// What the Pion core runs of its database as each way the app asks a topic is first answered, held to what it sends as
// the workspace grows (scripts/scale-gate.ts), as topic-work.test.ts holds the TypeScript core's: the same workspace at
// the same sizes (1 and each knob three times), made by pion-scale-corpus.mjs (kept by what it is made of) and opened by this core (the two cores' databases are byte for byte the same schema), each statement counted
// by the statement kernel (its `sql.*` answered by SQLite's WASM build with the meter, wasm-sql-support.mjs).
//
// A run of the corpus is replayed once (its steps: what the stations and the cloud said, the app's calls), then each way
// it asks is subscribed and let go in turn, each counted from its subscribe to its first answer. What the gate finds
// over now is in pion-scale-known.mjs (`KNOWN_RUN`, `GROWS_RUN`, `FULLSCAN`, `WHY`), which only fall.
//
//   PIONC=<pionc> node --test pion/client-core/test/pion-scale-gate.test.mjs
//   PION_SCALE_PRINT=1 ... (every violation, the tables as they would be, and each step's time)

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";

import { dropOneFails, held, judge, said, wouldBe } from "../../../scripts/scale-gate.ts";
import { buildCoreGate, Pion, nodeSql } from "./scale-rpc-support.mjs";
import { FACTOR, KNOBS, SIZES, corpusDir, corpusFaults, corpusIn, firstFrameFault } from "./pion-scale-corpus.mjs";
import { FULLSCAN, GROWS_RUN, KNOWN_RUN, KNOWN_TEN, WHY } from "./pion-scale-known.mjs";
import { Replay, heldAfter, loadRealSize, seedOf } from "./real-size-replay.mjs";
import { countsTable, listCounts, projectCounts, refillCounts } from "../scripts/maint-sql.mjs";
import { countBuckets, byChatBuckets } from "./chat-counts-scale.ts";
import { wasmSql } from "./wasm-sql-support.mjs";

/// The daily run's ten times (`SCALE_FACTOR=10`): held to `KNOWN_TEN` alone, every entry to its number and taken out once
/// nothing fails it, the tables kept at three only to their whys.
const DAILY = FACTOR !== 3;
/// How many sizes are made and replayed at once: a runner's two cores.
const AT_ONCE = Number(process.env.PION_SCALE_AT_ONCE ?? "2");
const print = process.env.PION_SCALE_PRINT === "1";
/// The tables written before each way is first asked (`budget.written`): the chat list's.
const WRITTEN = ["chat"];

let dir;
let bin;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-scale-gate-"));
  bin = buildCoreGate();
});

after(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

/// The corpus of the workspace at `realSize`, copied to `to` from where corpora are kept (pion-scale-corpus.mjs), made
/// there first where none of the same is.
async function corpusAt(realSize, to) {
  const t0 = Date.now();
  fs.cpSync(await corpusIn(corpusDir(), realSize, bin), to, { recursive: true });
  if (print) console.log(`[timing] corpus ${JSON.stringify(realSize)}: ${Date.now() - t0} ms`);
}

const sumsOf = (table) => Object.fromEntries(table.entries.map((e) => [e.fp, [e.calls, e.steps, e.fullscan, e.sorts, e.autoindex, e.stepsMax]]));

/// Each way the corpus at `realSize` asks, first answered by this core: what it ran (by fingerprint) and sent (bytes);
/// and each fingerprint's text.
async function measured(name, realSize) {
  const at = path.join(dir, name);
  await corpusAt(realSize, at);
  const seeds = pathToFileURL(`${at}/`);
  const corpus = loadRealSize(seeds);
  // (what it is made to hold, its databases' too: a corpus that lost a way asked or the stations down is never measured)
  const dbs = Object.keys(corpus.runs).map((run) => new DatabaseSync(seedOf(run, at, seeds), { readOnly: true }));
  try {
    const rows = Object.fromEntries(Object.keys(corpus.runs).map((run, i) => [run, (sql, ...params) => dbs[i].prepare(sql).all(...params).map((r) => Object.values(r))]));
    assert.deepEqual(await corpusFaults(corpus, realSize, rows), [], `${name}: the corpus`);
  } finally {
    for (const db of dbs) db.close();
  }
  const runs = {};
  const text = {};
  for (const [run, r] of Object.entries(corpus.runs)) {
    const begun = Date.now();
    const pion = new Pion(bin);
    let meter, buckets;
    const rp = new Replay(pion, seedOf(run, at, seeds), (file) => {
      const db = wasmSql(file);
      meter = db.meter;
      const all = db.all;
      db.all = (statement, args = []) => {
        const rows = all(statement, args);
        if (buckets) countBuckets(buckets, statement, args[0], db.raw.selectValue);
        return rows;
      };
      return db;
    });
    try {
      await rp.steps(r.steps.map(({ op, args, ref }) => ({ op, args: args ?? corpus.said[ref] })));
      await rp.advanceTo(r.at);
      // (the chat list's rows written as the restart's events would write rows that differ from what the device kept: what
      // the restart's own pages read of them is read again, so a database already as its events write it hides none of
      // the statements a first answer of the lists, their groups, projects and tags runs)
      await rp.step({ op: "budget.written", args: { tables: WRITTEN } });
      if (print) console.log(`[timing] ${name} ${run}: replayed in ${Date.now() - begun} ms`);
      for (const { name: way, id, subscribe } of r.asked) {
        buckets = {};
        meter.table(true);
        const frame = await rp.wire({ id: 3000 + id, subscribe, keyed: true });
        const t = meter.table(true);
        assert.equal(t.other.calls, 0, `${way}: the meter spilled statements into other`);
        for (const e of t.entries) text[e.fp] = e.text;
        // (each way is first answered with its own value, of its shape: none, a refusal or another's, counted all the same,
        // would hide it shrinking to nothing)
        const fault = firstFrameFault(frame, 3000 + id, way);
        assert.equal(fault, null, `${name} ${run} ${fault}`);
        runs[way] = { sql: sumsOf(t), buckets, out: Buffer.byteLength(JSON.stringify(frame.value)) };
        buckets = undefined;
        await rp.wire({ id: 3000 + id, unsubscribe: true });
      }
      if (run === "first-page") {
        // Measure user-initiated calls and the refresh:chats / refresh:chat frames they trigger synchronously.
        const chatsAsked = r.asked.find(({ name: way }) => way === "chats");
        const chatAsked = r.asked.find(({ name: way }) => way === "chat");
        const chatLetters = r.asked.find(({ name: way }) => way === "chatLetters");
        assert.ok(chatsAsked && chatAsked && chatLetters, `${name} ${run}: missing chats/chat/chatLetters subscribe params`);
        const { station, session } = chatAsked.subscribe;
        const { thread } = chatLetters.subscribe;
        const chatsSubId = 4100;
        const chatSubId = 4101;
        const chatSearchSubId = 4102;
        const winSetup = await rp.wire({ id: 4001, call: "chats.window", params: { scope: "ws", mine: false, rows: 40 } });
        assert.ok(!winSetup?.err, `${name} ${run}: setup chats.window failed: ${JSON.stringify(winSetup)}`);
        const initChatsFrame = await rp.wire({ id: chatsSubId, subscribe: chatsAsked.subscribe, keyed: true });
        assert.equal(firstFrameFault(initChatsFrame, chatsSubId, "chats"), null, `${name} ${run}: setup chats sub`);
        assert.equal(firstFrameFault(await rp.wire({ id: chatSubId, subscribe: chatAsked.subscribe, keyed: true }), chatSubId, "chat"), null, `${name} ${run}: setup chat sub`);
        const initSearchFrame = await rp.wire({ id: chatSearchSubId, subscribe: { topic: "chatSearch", scope: "ws", query: "", limit: 8 }, keyed: true });
        assert.ok(initSearchFrame && !initSearchFrame.err, `${name} ${run}: setup chatSearch sub failed: ${JSON.stringify(initSearchFrame)}`);
        await rp.drained();
        const listedItemsOf = (f) => (f?.value?.days ?? []).flatMap((d) => d.items ?? []);
        const listedIdsOf = (f) => listedItemsOf(f).map((it) => `${it.station}/${it.id}`);
        let lastListedItems = listedItemsOf(initChatsFrame);
        let lastListedTarget = lastListedItems.some((it) => `${it.station}/${it.id}` === `${station}/${session}`);
        const searchIds = new Set((initSearchFrame?.value?.items ?? []).map((it) => it.session ?? it.id));
        const otherChat = listedItemsOf(initChatsFrame).find((it) => it.station === station && it.id !== session && it.thread != null && searchIds.has(it.session ?? it.id))
          ?? listedItemsOf(initChatsFrame).find((it) => it.station === station && it.id !== session && it.thread != null)
          ?? listedItemsOf(initChatsFrame).find((it) => `${it.station}/${it.id}` !== `${station}/${session}` && it.thread != null);
        assert.ok(otherChat, `${name} ${run}: expected a second listed chat for focus switch`);
        // Place client.focus last so its hidden chat.send probe never warms caches or leaves outbox state for other calls.
        const userCalls = [
          { name: "chats.window", id: 4202, params: { scope: "ws", mine: false, rows: 60 }, expectRefresh: chatsSubId },
          { name: "chat.older", id: 4203, params: { station, thread }, expectRefresh: chatSubId },
          { name: "chat.pin", id: 4204, params: { station, session, thread, pinned: true }, expectRefresh: chatsSubId },
          { name: "chat.send", id: 4205, params: { station, thread, text: "scale gate probe", idem: "scale-gate-send-1" }, expectRefresh: chatSubId },
          { name: "chat.archive", id: 4206, params: { station, session, thread, archived: true }, expectRefresh: chatsSubId },
          {
            name: "client.focus",
            id: 4201,
            params: { visible: true, focused: true, workspace: "ws", chat: { station, session, thread, end: true } },
            before: [
              { id: 4198, call: "client.focus", params: { visible: true, focused: true, workspace: "ws", chat: { station: otherChat.station, session: otherChat.session ?? otherChat.id, thread: otherChat.thread, end: true } } },
              { id: 4199, call: "client.focus", params: { visible: false, focused: false } },
              { id: 4200, call: "chat.send", params: { station, thread, text: "scale gate focus probe", idem: "scale-gate-focus-before-1" } },
            ],
            expectRefresh: chatSubId,
            expectAlsoRefresh: chatSearchSubId,
          },
        ];
        for (const uc of userCalls) {
          if (uc.before) {
            const befores = Array.isArray(uc.before) ? uc.before : [uc.before];
            for (const step of befores) {
              await rp.wire(step);
              await rp.drained();
            }
          }
          buckets = {};
          meter.table(true);
          const reply = await rp.wire({ id: uc.id, call: uc.name, params: uc.params });
          const frames = await rp.drained();
          const t = meter.table(true);
          assert.equal(t.other.calls, 0, `call:${uc.name}: the meter spilled statements into other`);
          for (const e of t.entries) text[e.fp] = e.text;
          const ok = reply && typeof reply === "object" && "ok" in reply && !("err" in reply);
          const refreshed = frames.filter((f) => f.id === chatsSubId || f.id === chatSubId);
          const outBytes = (ok ? Buffer.byteLength(JSON.stringify(reply.ok)) : 0) + refreshed.reduce((n, f) => n + Buffer.byteLength(JSON.stringify(f)), 0);
          if (print) {
            const calls = t.entries.reduce((n, e) => n + e.calls, 0);
            const steps = t.entries.reduce((n, e) => n + e.steps, 0);
            const rNames = refreshed.map((f) => f.id === chatsSubId ? "chats" : "chat").join(",") || "none";
            console.log(`[user-call] ${name} call:${uc.name}: reply=${JSON.stringify(reply)} calls=${calls} steps=${steps} outBytes=${outBytes} refreshed=${rNames} allFrames=${frames.map((f) => f.id).join(",") || "none"}`);
          }
          assert.ok(ok || (uc.expectRefresh && frames.some((f) => f.id === uc.expectRefresh)), `${name} ${run} call:${uc.name}: neither ok reply nor refresh frame (reply=${JSON.stringify(reply)} frames=${JSON.stringify(frames.map((f) => f.id))})`);
          if (uc.expectRefresh) {
            assert.ok(frames.some((f) => f.id === uc.expectRefresh), `${name} ${run} call:${uc.name}: expected refresh frame for sub ${uc.expectRefresh} (got ${frames.map((f) => f.id).join(",") || "none"})`);
          }
          if (uc.expectAlsoRefresh) {
            assert.ok(frames.some((f) => f.id === uc.expectAlsoRefresh), `${name} ${run} call:${uc.name}: expected refresh frame for sub ${uc.expectAlsoRefresh} (got ${frames.map((f) => f.id).join(",") || "none"})`);
          }
          if (uc.name === "chat.pin") {
            const chatFrames = refreshed.filter((f) => f.id === chatSubId);
            const chatsFrames = refreshed.filter((f) => f.id === chatsSubId);
            assert.ok(chatFrames.length >= 2, `${name} ${run} call:chat.pin: expected optimistic + rollback chat frames (got ${chatFrames.length})`);
            assert.equal(chatFrames[0].value?.pinned, true, `${name} ${run} call:chat.pin: optimistic first chat frame must set pinned=true`);
            assert.equal(chatFrames[chatFrames.length - 1].value?.pinned, false, `${name} ${run} call:chat.pin: rollback terminal chat frame must restore pinned=false`);
            assert.ok(chatsFrames.length >= 2, `${name} ${run} call:chat.pin: expected optimistic + rollback chats frames (got ${chatsFrames.length})`);
            assert.ok(Array.isArray(chatsFrames[0]?.value?.days), `${name} ${run} call:chat.pin: optimistic chats frame must carry full days array`);
            assert.ok(Array.isArray(chatsFrames[chatsFrames.length - 1]?.value?.days), `${name} ${run} call:chat.pin: rollback chats frame must carry full days array`);
            const pinnedIds = (f) => f.value.days.filter((d) => d.daysAgo === -1).flatMap((d) => (d.items ?? []).map((it) => `${it.station}/${it.id}`));
            assert.ok(pinnedIds(chatsFrames[0]).includes(`${station}/${session}`), `${name} ${run} call:chat.pin: optimistic chats frame must place target in pinned group`);
            assert.ok(!pinnedIds(chatsFrames[chatsFrames.length - 1]).includes(`${station}/${session}`), `${name} ${run} call:chat.pin: rollback chats frame must remove target from pinned group`);
          } else if (uc.name === "chat.send") {
            assert.equal(reply?.ok?.queued, true, `${name} ${run} call:chat.send: reply must report queued=true`);
            assert.equal(reply?.ok?.id, uc.params.idem, `${name} ${run} call:chat.send: reply id must match idem`);
            const chatFrame = refreshed.find((f) => f.id === chatSubId);
            const outboxPut = (chatFrame?.delta ?? []).find((op) => Array.isArray(op.path) && op.path[0] === "outbox" && op.put?.id === uc.params.idem);
            assert.equal(outboxPut?.put?.text, uc.params.text, `${name} ${run} call:chat.send: optimistic chat frame must carry local outbox message`);
          } else if (uc.name === "chats.window") {
            const wChats = refreshed.findLast((f) => f.id === chatsSubId && f.value?.days);
            if (wChats) {
              lastListedItems = listedItemsOf(wChats);
              lastListedTarget = lastListedItems.some((it) => `${it.station}/${it.id}` === `${station}/${session}`);
            }
          } else if (uc.name === "chat.archive") {
            const chatFrames = refreshed.filter((f) => f.id === chatSubId);
            const chatsFrames = refreshed.filter((f) => f.id === chatsSubId);
            assert.ok(chatFrames.length >= 2, `${name} ${run} call:chat.archive: expected optimistic + rollback chat frames (got ${chatFrames.length})`);
            assert.equal(chatFrames[0].value?.archived, true, `${name} ${run} call:chat.archive: optimistic first chat frame must set archived=true`);
            assert.equal(chatFrames[chatFrames.length - 1].value?.archived, false, `${name} ${run} call:chat.archive: rollback terminal chat frame must restore archived=false`);
            assert.ok(chatsFrames.length >= 2, `${name} ${run} call:chat.archive: expected optimistic + rollback chats frames (got ${chatsFrames.length})`);
            assert.ok(Array.isArray(chatsFrames[0]?.value?.days), `${name} ${run} call:chat.archive: optimistic chats frame must carry full days array`);
            assert.ok(Array.isArray(chatsFrames[chatsFrames.length - 1]?.value?.days), `${name} ${run} call:chat.archive: rollback chats frame must carry full days array`);
            if (!DAILY || (name !== "chats" && name !== "stations")) {
              assert.equal(lastListedTarget, true, `${name} ${run} call:chat.archive: target must be listed before archive so removal/rollback assertions are non-vacuous`);
            }
            if (lastListedTarget) {
              assert.ok(!listedIdsOf(chatsFrames[0]).includes(`${station}/${session}`), `${name} ${run} call:chat.archive: optimistic chats frame must remove archived target`);
              assert.equal(listedIdsOf(chatsFrames[chatsFrames.length - 1]).includes(`${station}/${session}`), true, `${name} ${run} call:chat.archive: rollback chats frame must restore prior target visibility`);
            } else {
              // At 10x chats/stations, >60 pinned rows push unpinned k-maple-0 out of the 60-row window,
              // and only k-maple-0 has a seeded thread for chatSubId; verify listed-window removal/rollback
              // non-vacuously with an unmetered archive probe on a listed row from the current window.
              const alt = lastListedItems.find((it) => it.station === station && it.thread != null)
                ?? lastListedItems.find((it) => it.thread != null);
              assert.ok(alt, `${name} ${run} call:chat.archive: expected a listed chat with a thread in current window`);
              const altKey = `${alt.station}/${alt.session ?? alt.id}`;
              assert.ok(lastListedItems.some((it) => `${it.station}/${it.id}` === altKey), `${name} ${run} call:chat.archive: listed probe target must be in current window`);
              await rp.wire({ id: 4299, call: "chat.archive", params: { station: alt.station, session: alt.session ?? alt.id, thread: alt.thread, archived: true } });
              const altFrames = (await rp.drained()).filter((f) => f.id === chatsSubId && Array.isArray(f.value?.days));
              assert.ok(altFrames.length >= 2, `${name} ${run} call:chat.archive: listed probe expected optimistic + rollback chats frames (got ${altFrames.length})`);
              assert.ok(!listedIdsOf(altFrames[0]).includes(altKey), `${name} ${run} call:chat.archive: listed probe optimistic chats frame must remove target`);
              assert.ok(listedIdsOf(altFrames[altFrames.length - 1]).includes(altKey), `${name} ${run} call:chat.archive: listed probe rollback chats frame must restore target`);
            }
          }
          // These six user actions operate on a fixed window, so pin out to 1 to force judge()'s strict constant branch.
          runs[`call:${uc.name}`] = { sql: sumsOf(t), buckets, out: 1 };
          buckets = undefined;
        }
        await rp.wire({ id: chatsSubId, unsubscribe: true });
        await rp.wire({ id: chatSubId, unsubscribe: true });
        await rp.wire({ id: chatSearchSubId, unsubscribe: true });
      }
    } finally {
      rp.close();
      pion.close();
    }
  }
  return { runs, text };
}

test("what the Pion core runs answering each way the app asks follows what it sends, not how much the device holds", async () => {
  // (`AT_ONCE` sizes at a time, the costliest first: each makes or copies its corpus and replays it on a Pion core of
  // its own)
  const sizes = {};
  const queue = [...SIZES].reverse();
  const next = async () => {
    for (let s; (s = queue.shift()); ) sizes[s[0]] = await measured(s[0].replace(/\W/g, ""), s[1]);
  };
  await Promise.all(Array.from({ length: AT_ONCE }, next));
  const text = Object.assign({}, ...Object.values(sizes).map((s) => s.text));
  const one = sizes["k = 1"].runs;
  for (const knob of Object.keys(KNOBS)) {
    assert.deepEqual(Object.keys(sizes[knob].runs).sort(), Object.keys(one).sort(), `${knob}: not the ways asked at k = 1`);
  }
  const violations = [];
  for (const knob of Object.keys(KNOBS)) {
    for (const [way, a] of Object.entries(one)) {
      const b = sizes[knob].runs[way];
      // (every way asked at one is asked at each size: one missing would never be judged)
      assert.ok(b !== undefined, `${way}: asked at k = 1, not at ${knob}`);
      const judgedBig = byChatBuckets(way, a, b, a.buckets, b.buckets);
      violations.push(...judge(way, knob, a, judgedBig));
    }
  }
  const [tables, others] = DAILY ? [{ KNOWN_TEN }, { KNOWN_RUN, GROWS_RUN, FULLSCAN }] : [{ KNOWN_RUN, GROWS_RUN, FULLSCAN }, { KNOWN_TEN }];
  const faults = held(violations, tables, WHY, new Set(Object.keys(one)), (fp) => text[fp], others);
  if (print) console.log(`${violations.map((v) => said(v, (fp) => text[fp])).join("\n")}\nThe tables as they would be:\n${JSON.stringify(wouldBe(violations), null, 1)}\nEND TABLES`);
  assert.deepEqual(faults, []);
  // (what each table lists would fail it: each less its first entry, judged again on these counts)
  assert.ok(dropOneFails(violations, tables, WHY, new Set(Object.keys(one)), others), "a table less one entry passes: the gate would let it in");
});

test("wasmSql external writes invalidate warm hot-table row_caches and list_caches", async () => {
  const sql = wasmSql("");
  const pion = new Pion(bin);
  try {
    const ws = "ws-wasm";
    const st = "ws-wasm/maple";
    // A path alone must never bypass the host's WASM meter.
    const dbPath = path.join(dir, "unused.sqlite");
    await pion.call(sql, "budget.open", { workspace: ws, station: st, email: "lin@example.com", sub: "s1", openAccount: true, dbPath });
    assert.equal(fs.existsSync(dbPath), false);
    sql.run("INSERT OR REPLACE INTO workspace(id,json) VALUES (?,?)", [
      ws, JSON.stringify({ id: ws, name: "W-Wasm-V1", role: "owner", stations: [{ id: "maple", name: "Wasm-V1", online: true }] }),
    ]);
    const first = (await pion.call(sql, "core.wire", { msg: { id: 920, subscribe: { topic: "stations", scope: ws } } })).ok.value;
    assert.equal(first.find((r) => r.id === "maple")?.name, "Wasm-V1");
    const list1 = (await pion.call(sql, "core.wire", { msg: { id: 922, call: "workspaces.list", params: {} } })).ok.ok.workspaces;
    assert.equal(list1.find((w) => w.id === ws)?.doc?.name, "W-Wasm-V1");

    sql.run("UPDATE workspace SET json=? WHERE id=?", [
      JSON.stringify({ id: ws, name: "W-Wasm-V2", role: "owner", stations: [{ id: "maple", name: "Wasm-V2", online: true }] }),
      ws,
    ]);
    const second = (await pion.call(sql, "core.wire", { msg: { id: 921, subscribe: { topic: "stations", scope: ws } } })).ok.value;
    assert.equal(second.find((r) => r.id === "maple")?.name, "Wasm-V2");
    const list2 = (await pion.call(sql, "core.wire", { msg: { id: 923, call: "workspaces.list", params: {} } })).ok.ok.workspaces;
    assert.equal(list2.find((w) => w.id === ws)?.doc?.name, "W-Wasm-V2");
  } finally {
    await pion.finished();
    sql.close();
  }
});

test("shallow-cloned nodeSql wrapper shares extState dirty flag across external writes", async () => {
  const sql = nodeSql(path.join(dir, "shallow-clone-extstate.sqlite"));
  const wrapped = { ...sql, all: (q, p) => sql.all(q, p) };
  const pion = new Pion(bin);
  const workspace = "ws-clone";
  const station = "ws-clone/maple";
  const email = "lin@example.com";
  try {
    await pion.call(wrapped, "budget.open", { workspace, station, email, sub: "s1", openAccount: true });
    sql.run("INSERT OR REPLACE INTO workspace(id,json) VALUES (?,?)", [
      workspace, JSON.stringify({ id: workspace, name: "Clone-V1", role: "owner", stations: [{ id: "maple", name: "Maple-V1", online: true }] }),
    ]);
    const list1 = (await pion.call(wrapped, "core.wire", { msg: { id: 914, call: "workspaces.list", params: {} } })).ok.ok.workspaces;
    assert.equal(list1.find((w) => w.id === workspace)?.doc?.name, "Clone-V1");

    // Mutate via original `sql` handle while reading through shallow-cloned `wrapped` handle.
    sql.run("UPDATE workspace SET json=? WHERE id=?", [
      JSON.stringify({ id: workspace, name: "Clone-V2", role: "owner", stations: [{ id: "maple", name: "Maple-V2", online: true }] }),
      workspace,
    ]);
    const list2 = (await pion.call(wrapped, "core.wire", { msg: { id: 915, call: "workspaces.list", params: {} } })).ok.ok.workspaces;
    assert.equal(list2.find((w) => w.id === workspace)?.doc?.name, "Clone-V2");
  } finally {
    await pion.finished();
    sql.close();
  }
});

test("the Pion core's count statements stay flat at 200 and 2,000 chats in the same 64 buckets", async () => {
  const sql = wasmSql("");
  const pion = new Pion(bin);
  try {
    // (the account's database as the Pion core makes it: its tables, indexes and the counts' triggers)
    await pion.call(sql, "budget.open", { workspace: "ws-counts", station: "ws-counts/s", email: "lin@example.com", sub: "s1", openAccount: true });
    const ids = JSON.stringify(["s"]);
    const baseline = new Map();
    for (const size of [200, 2000]) {
      sql.exec("DELETE FROM chat");
      sql.exec(`WITH RECURSIVE x(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM x WHERE i<${size - 1})
        INSERT INTO chat(station,id,archived,ord,last_active,project,mine,hidden,watched,unread,state,waiting,led,asks,tone,json,made)
        SELECT 's','c'||i,0,i,i,CASE i%4 WHEN 0 THEN NULL WHEN 1 THEN '' WHEN 2 THEN 'Red' ELSE 'Blue' END,
          (i/4)%2,(i/8)%2,(i/16)%2,(i/32)%2,CASE i%3 WHEN 0 THEN 'run' ELSE 'idle' END,
          i%2,0,i%2,CASE i%3 WHEN 0 THEN 'done' ELSE 'alert' END,'{}',5 FROM x`);
      assert.deepEqual(sql.all("SELECT count(*),sum(n) FROM chat_counts"), [[64, size]]);
      const args = [ids, 0, 0, 0, 0, "", 0];
      // (the list's counts, its groups' with each group's latest, and the projects': what `store`'s chat_filter.pion and
      // chat_tag.pion run, maint_gen.pion's `CHAT_COUNTS_LIST`, `CHAT_COUNTS_GROUPS`, `CHAT_COUNTS_PROJECTS`)
      for (const [q, params] of [[listCounts(true, false, false), args], [listCounts(true, true, true), args], [projectCounts(true), [ids]]]) {
        const plan = sql.all("EXPLAIN QUERY PLAN " + q, params).map((row) => row[3]).join("\n");
        assert.match(plan, /SEARCH (b|chat_counts) USING PRIMARY KEY/);
        if (q.includes("SELECT l.last_active")) {
          assert.match(plan, /SCAN b\nCORRELATED SCALAR SUBQUERY \d+\nSEARCH l USING COVERING INDEX chat_group/);
        }
        sql.meter.table(true);
        assert.ok(sql.all(q, params).length > 0);
        const [e] = sql.meter.table(true).entries;
        assert.equal(e.calls, 1);
        assert.equal(e.fullscan, 0);
        assert.equal(e.autoindex, 0);
        if (size === 200) baseline.set(e.fp, e.steps);
        else assert.ok(e.steps <= baseline.get(e.fp) * 1.05, `${e.fp} grew from ${baseline.get(e.fp)} to ${e.steps}`);
      }
    }
    assert.equal(baseline.size, 3);
  } finally {
    await pion.finished();
    sql.close();
  }
});

test("a fresh search reads no messages until the turns after its first frame", async () => {
  // (the workspace at its first size, the first page's run: its seed opened alone, so no earlier answer is reused)
  const at = path.join(dir, "search");
  await corpusAt({}, at);
  const seeds = pathToFileURL(`${at}/`);
  const run = loadRealSize(seeds).runs["first-page"];
  const client = new Pion(bin);
  const replay = new Replay(client, seedOf("first-page", at, seeds), nodeSql);
  try {
    await replay.step(run.steps.find(({ op }) => op === "budget.open"));
    const { id, subscribe } = run.asked.find(({ name }) => name === "search");
    client.log = [];
    const reads = () => client.log.filter(({ sql }) => /\b(?:FROM|JOIN)\s+said\b/i.test(sql));
    const first = await replay.wire({ id, subscribe, keyed: true });
    assert.deepEqual(reads(), []);
    assert.deepEqual(first.value.messages, []);
    assert.equal(first.value.wait.reading, true);
    const frames = (await replay.drained()).filter((frame) => frame.id === id);
    const settled = await heldAfter(client, first.value, frames);
    assert.ok(reads().length > 1);
    assert.ok(settled.messages.length > 0);
  } finally {
    replay.close();
    client.close();
  }
});
