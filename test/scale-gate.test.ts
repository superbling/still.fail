// The scale gate's judging (scripts/scale-gate.ts) on counts made up to be each way a journey can come to grow with the
// data: what must fail it does, by the measure that says so, and what grows as its output does passes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Run, type Sums, type Violation, G_EDGE, dropOneFails, held, judge, keyOf, likely } from "../scripts/scale-gate.ts";

const s = (calls: number, steps: number, more: Partial<{ fullscan: number; sorts: number; autoindex: number; max: number }> = {}): Sums =>
  [calls, steps, more.fullscan ?? 0, more.sorts ?? 0, more.autoindex ?? 0, more.max ?? Math.ceil(steps / Math.max(1, calls))];
const run = (sql: Record<string, Sums>, out = 1000): Run => ({ sql, out });
const kinds = (r: ReturnType<typeof judge>) => r.map((v) => `${v.fp ?? "*"}:${v.kind}`).sort();

test("the same counts at both sizes pass", () => {
  const a = run({ q: s(3, 900), r: s(1, 40) });
  assert.deepEqual(judge("j", "chats", a, a), []);
});

test("a statement whose steps a run grow with the data, its output the same, fails on its steps", () => {
  const r = judge("chats", "chats", run({ count: s(5, 5 * 2107) }), run({ count: s(5, 5 * 6270) }));
  assert.deepEqual(kinds(r), ["*:totalSteps", "count:steps", "count:stepsMax"]);
  assert.match(likely(r[0]!), /total steps grow/);
  assert.match(likely(r[1]!), /range read grows/);
});

test("an N+1 (as many steps a run, run once a row more) fails on its calls", () => {
  const r = judge("list", "stations", run({ one: s(5, 5 * 13) }), run({ one: s(15, 15 * 13) }));
  assert.deepEqual(kinds(r), ["*:totalSteps", "one:calls"]);
  assert.match(likely(r.find((v) => v.kind === "calls")!), /N\+1/);
});

test("a constant-output journey whose total steps exceed Slack+StepFree fails totalSteps even if each statement stays flat", () => {
  const small = run({ a: s(1, 100), b: s(1, 100), c: s(1, 100) });
  // Each individual statement adds 50 steps (<= ceil(100*1.1)+64 = 174), but total grows 300 -> 450 (> ceil(300*1.1)+64 = 394).
  const big = run({ a: s(1, 150), b: s(1, 150), c: s(1, 150) });
  const r = judge("j", "chats", small, big);
  assert.deepEqual(kinds(r), ["*:totalSteps"]);
  assert.equal(r[0]!.fp, null);
  assert.equal(r[0]!.small, 300);
  assert.equal(r[0]!.big, 450);
  assert.equal(r[0]!.most, 394);
  assert.match(likely(r[0]!), /total steps grow/);
});

test("a table read whole or an automatic index fails wherever it is, its output grown or not", () => {
  const scan = run({ q: s(1, 50_000, { fullscan: 49_000 }), idx: s(1, 900, { autoindex: 1 }) }, 3000);
  const r = judge("search", "messages", run({ q: s(1, 20_000, { fullscan: 19_000 }), idx: s(1, 300, { autoindex: 1 }) }), scan);
  assert.ok(kinds(r).includes("q:fullscan") && kinds(r).includes("idx:autoindex"));
});

test("a statement run only at the larger size, its output the same, fails", () => {
  assert.deepEqual(kinds(judge("card", "stations", run({ a: s(1, 10) }), run({ a: s(1, 10), b: s(1, 1655) }))), ["*:totalSteps", "b:new"]);
});

test("a list read whole once again after a change (as many runs, steps with the window) fails what the journey runs, the change's output the same", () => {
  // (a message sent: what is written and told the same, the window of chats read again three times as wide)
  const r = judge("a message, propagated", "chats", run({ window: s(3, 3 * 39_170), write: s(4, 400) }, 2100), run({ window: s(3, 3 * 117_510), write: s(4, 400) }, 2100));
  assert.deepEqual(kinds(r), ["*:totalSteps", "window:steps", "window:stepsMax"]);
});

test("a journey whose output grows is held to each unit of it: as much for each passes, more for each fails", () => {
  const small = run({ rows: s(1, 1000), names: s(10, 200) }, 1000);
  assert.deepEqual(judge("list whole", "chats", small, run({ rows: s(1, 3000), names: s(30, 600) }, 3000)), [], "three times the rows for three times the output");
  const worse = judge("list whole", "chats", small, run({ rows: s(1, 9000), names: s(30, 600) }, 3000));
  assert.ok(kinds(worse).includes("*:perOutSteps") && kinds(worse).includes("rows:stepsPerG"), kinds(worse).join(", "));
  assert.equal(judge("list whole", "chats", small, run({ rows: s(1, 3000), names: s(90, 1800) }, 3000)).some((v) => v.kind === "perOutCalls"), true);
});

test("a failure says the journey's steps at the larger size and the statement's share of them", () => {
  const vs = judge("j", "chats", run({ a: s(1, 100), b: s(1, 1000) }), run({ a: s(1, 300), b: s(1, 1000) }));
  const v = vs.find((x) => x.fp === "a")!;
  assert.equal(v.journeySteps, 1300);
  assert.equal(Math.round(v.share! * 100), 23);
});

test("held: one in no table fails, one within its entry passes, one over it fails, an entry no longer over and a why of nothing fail", () => {
  const found = judge("chats", "chats", run({ count: s(5, 5 * 2107) }), run({ count: s(5, 5 * 6270) }));
  const measured = new Set(["chats", "gone"]);
  const keys = found.map(keyOf);
  const within = Object.fromEntries(found.map((v) => [keyOf(v), v.big]));
  const why = { count: "the chat list's counts, read over every chat", "*": "the whole journey" };
  assert.equal(held(found, {}, {}, measured, () => undefined).length, 3, "in no table");
  assert.deepEqual(held(found, { KNOWN: within }, why, measured, () => undefined), []);
  assert.equal(held(found, { KNOWN: Object.fromEntries(keys.map((k) => [k, 6000])) }, why, measured, () => undefined).length, 3, "over its entry");
  assert.match(held([], { KNOWN: within }, why, measured, () => undefined).join("\n"), /no longer over/);
  assert.match(held(found, { KNOWN: within }, {}, measured, () => undefined).join("\n"), /no why of count/);
  assert.match(held(found, { KNOWN: within }, { ...why, other: "x" }, measured, () => undefined).join("\n"), /no table names/);
  assert.match(held([], { KNOWN: { "nowhere | chats | x | steps": 1 } }, { x: "y" }, measured, () => undefined).join("\n"), /measured nowhere/);
});

test("dropOneFails: a table less its first entry fails on that entry's violation; a table naming nothing found does not prove it", () => {
  const found = judge("chats", "chats", run({ count: s(5, 5 * 2107) }), run({ count: s(5, 5 * 6270) }));
  const measured = new Set(["chats"]);
  const why = { count: "the chat list's counts", "*": "the whole journey" };
  const known = Object.fromEntries(found.map((v) => [keyOf(v), v.big]));
  assert.equal(dropOneFails(found, { KNOWN: known, GROWS: {} }, why, measured), true);
  assert.equal(dropOneFails(found, { KNOWN: { "chats | chats | other | steps": 1, ...known } }, { ...why, other: "x" }, measured), false);
});

// (one journey's counts at one, three and ten times: its output grown by under `G_EDGE` at three, by more at ten)
const edge = (tenSql: Record<string, Sums> = { q: s(5, 5 * 9000), r: s(1, 40) }) => {
  const one = run({ q: s(5, 5 * 900), r: s(1, 40) }, 1000);
  const three = run({ q: s(5, 5 * 2700), r: s(1, 40) }, 1030);
  return { at3: judge("chats", "stations", one, three), at10: judge("chats", "stations", one, run(tenSql, 1200)) };
};
const known = (vs: Violation[]) => Object.fromEntries(vs.map((v) => [keyOf(v), v.big]));
const MENDS = "Mender: the database performance line.";
const whyQ = { q: `the chats' counts. ${MENDS}`, "*": `the whole journey. ${MENDS}` };
const none = () => undefined;

test("held at ten times: a journey judged on the other side of G_EDGE is held to KNOWN_TEN alone, never to the entries kept at three", () => {
  const { at3, at10 } = edge();
  assert.ok(at3[0]!.g <= G_EDGE && at10[0]!.g > G_EDGE);
  assert.deepEqual(kinds(at3), ["*:totalSteps", "q:steps", "q:stepsMax"]);
  assert.deepEqual(kinds(at10), ["*:perOutSteps", "q:stepsPerG"]);
  const measured = new Set(["chats"]);
  const three = { KNOWN_RUN: known(at3) };
  assert.equal(held(at10, { KNOWN_TEN: {} }, whyQ, measured, none, three).length, 2, "the entries kept at three name other kinds: both fail");
  assert.deepEqual(held(at10, { KNOWN_TEN: known(at10) }, whyQ, measured, none, three), [], "named at ten times, at their numbers");
  assert.equal(dropOneFails(at10, { KNOWN_TEN: known(at10) }, whyQ, measured, three), true);
  // The same statements and metrics on another journey need their own entries.
  const other = at10.map((v) => ({ ...v, journey: "other" }));
  const faults = held([...at10, ...other], { KNOWN_TEN: known(at10) }, whyQ, new Set(["chats", "other"]), none, three);
  assert.equal(faults.length, other.length);
  assert.ok(faults.every((f) => f.startsWith("other [stations × N]")), faults.join("\n"));
  // (and the run at three is held to its own: KNOWN_TEN's entries there only to their whys)
  assert.deepEqual(held(at3, three, whyQ, measured, none, { KNOWN_TEN: known(at10) }), []);
});

test("held at ten times, judge to held: a statement only ten times runs, a thousand times, fails", () => {
  const { at10 } = edge();
  const fresh = edge({ q: s(5, 5 * 9000), r: s(1, 40), fresh: s(1000, 1000 * 40) }).at10;
  assert.ok(fresh.some((v) => v.fp === "fresh" && v.kind === "new"), kinds(fresh).join(", "));
  const faults = held(fresh, { KNOWN_TEN: known(at10) }, { ...whyQ, fresh: `x. ${MENDS}` }, new Set(["chats"]), none);
  assert.ok(faults.some((f) => /fresh new: 0 → 40000/.test(f)), faults.join("\n"));
  assert.ok(faults.some((f) => /perOutSteps[\s\S]*more than KNOWN_TEN says/.test(f)), faults.join("\n"));
});

test("held at ten times, judge to held: an entry gone from steps to stepsPerG and grown fails, its old entry kept or taken out", () => {
  const one = run({ q: s(5, 5 * 900) }, 1000);
  const was = judge("chats", "stations", one, run({ q: s(5, 5 * 9000) }, 1010));
  assert.deepEqual(kinds(was), ["*:totalSteps", "q:steps", "q:stepsMax"]);
  const now = judge("chats", "stations", one, run({ q: s(5, 5 * 90_000) }, 1200));
  assert.deepEqual(kinds(now), ["*:perOutSteps", "q:stepsPerG"]);
  const measured = new Set(["chats"]);
  for (const ten of [known(was), {}]) {
    const faults = held(now, { KNOWN_TEN: ten }, whyQ, measured, none);
    assert.ok(faults.some((f) => /q stepsPerG/.test(f)) && faults.some((f) => /\(whole journey\) perOutSteps/.test(f)), faults.join("\n"));
  }
});

test("held at ten times: chatSearch's keys at three name nothing at ten, whatever is taken out of KNOWN_TEN", () => {
  // (at three: its output past G_EDGE, the walk held to its growth; at ten, under it, judged on its steps)
  const one = run({ c595c55fcde04775: s(1, 3000), bdbc83913b3f6e8d: s(1, 20) }, 100);
  const at3 = judge("chatSearch", "stations", one, run({ c595c55fcde04775: s(1, 10_527), bdbc83913b3f6e8d: s(1, 34) }, 120));
  assert.ok(kinds(at3).includes("*:perOutSteps") && kinds(at3).includes("c595c55fcde04775:stepsPerG"), kinds(at3).join(", "));
  const at10 = judge("chatSearch", "stations", one, run({ c595c55fcde04775: s(1, 105_162), bdbc83913b3f6e8d: s(1, 169) }, 103));
  assert.ok(kinds(at10).includes("c595c55fcde04775:steps"), kinds(at10).join(", "));
  // (ten times later: its output past G_EDGE again and the walk ten times as long)
  const later = judge("chatSearch", "stations", one, run({ c595c55fcde04775: s(1, 1_051_620), bdbc83913b3f6e8d: s(1, 169) }, 120));
  assert.ok(kinds(later).includes("*:perOutSteps") && kinds(later).includes("c595c55fcde04775:stepsPerG"), kinds(later).join(", "));
  const why = { c595c55fcde04775: `the chat_find walk. ${MENDS}`, bdbc83913b3f6e8d: `whether any has a row. ${MENDS}`, "*": `the whole journey. ${MENDS}` };
  const measured = new Set(["chatSearch"]);
  const three = { KNOWN_RUN: known(at3) };
  const ten = known(at10);
  for (const kept of [ten, Object.fromEntries(Object.entries(ten).filter(([k]) => !/ \| (steps|stepsMax)$/.test(k)))]) {
    const faults = held(later, { KNOWN_TEN: kept }, why, measured, none, three);
    assert.ok(faults.some((f) => /^chatSearch \[stations × N\] c595c55fcde04775 stepsPerG/.test(f)), faults.join("\n"));
    assert.ok(faults.some((f) => /^chatSearch \[stations × N\] \(whole journey\) perOutSteps/.test(f)), faults.join("\n"));
  }
});

test("held: a why is words, and one of a statement KNOWN_TEN names says who mends it at either size", () => {
  const found = judge("tags", "chats", run({ count: s(1, 87) }), run({ count: s(1, 344) }));
  const measured = new Set(["tags"]);
  const ten = { KNOWN_TEN: known(found) };
  for (const bad of [{}, { count: "" }, { count: "   " }, { count: 7 as unknown as string }]) assert.match(held(found, ten, bad, measured, none).join("\n"), /says no why of count/);
  for (const bad of ["read over every chat", "read over every chat. Mender: none", "read over every chat. Mender: none yet"]) {
    assert.match(held(found, ten, { count: bad, "*": `whole. ${MENDS}` }, measured, none).join("\n"), /names no mender/, bad);
    assert.match(held(found, { KNOWN_RUN: known(found) }, { count: bad, "*": `whole. ${MENDS}` }, measured, none, ten).join("\n"), /names no mender/, `at three: ${bad}`);
  }
  assert.deepEqual(held(found, ten, { count: `read over every chat. Mender: none yet. ${MENDS}`, "*": `whole. ${MENDS}` }, measured, none), []);
  // (one only the tables kept at three name needs words alone)
  assert.deepEqual(held(found, { KNOWN_RUN: known(found) }, { count: "read over every chat", "*": "whole" }, measured, none), []);
});

test("held at ten times: KNOWN_TEN holds each entry to its number and takes out what no longer fails", () => {
  const found = judge("tags", "chats", run({ count: s(1, 87) }), run({ count: s(1, 344) }));
  assert.deepEqual(kinds(found), ["*:totalSteps", "count:steps", "count:stepsMax"]);
  const measured = new Set(["tags"]);
  const why = { count: `the tags' counts, read over every chat of the station. ${MENDS}`, "*": `the whole journey. ${MENDS}` };
  const ten = { KNOWN_TEN: Object.fromEntries(found.map((v) => [keyOf(v), 344])) };
  assert.deepEqual(held(found, ten, why, measured, none), [], "within its entry");
  const over = held(found, { KNOWN_TEN: Object.fromEntries(found.map((v) => [keyOf(v), 300])) }, why, measured, none);
  assert.equal(over.length, 3);
  assert.match(over[0]!, /more than KNOWN_TEN says \(300\)/);
  assert.match(held([], ten, why, measured, none).join("\n"), /KNOWN_TEN: tags \| chats \| \* \| totalSteps: no longer over: take it out/, "mended: take it out");
  // (the same key kept at three, at its number there, is no matter at ten)
  assert.deepEqual(held(found, ten, why, measured, none, { KNOWN_RUN: { "tags | chats | count | steps": 87 } }), []);
  // (at three: KNOWN_TEN's entries held to nothing found, only to a journey measured and a why)
  assert.deepEqual(held([], {}, why, measured, none, ten), []);
  assert.match(held([], {}, {}, new Set(), none, ten).join("\n"), /measured nowhere[\s\S]*no why/);
  assert.equal(dropOneFails(found, ten, why, measured), true);
  assert.equal(dropOneFails(found, { KNOWN_TEN: { "tags | chats | other | steps": 1, ...ten.KNOWN_TEN } }, { ...why, other: `x. ${MENDS}` }, measured), false);
});
