import assert from "node:assert/strict";
import test from "node:test";
import { findGaps, problems } from "../scripts/pion-station-gaps.ts";

const LEDGER = "pion/station-host/e2e/blackbox-suites.json";
const HOST = "pion/station-host/host_main/src/main.pion";
const SESSIONS = "pion/station-host/host_sessions/src/actor.pion";
/// A station whose program calls all it has.
const whole = {
  [LEDGER]: JSON.stringify({ suites: [{ ts_file: "a.test.ts", status: "ported_new" }] }),
  [HOST]: 'import "host_sessions"\n\nfn main() -> Unit {\n  host_sessions::run()\n}\n',
  [SESSIONS]: [
    'let LATE : String = "station.notice.late"',
    "fn held(cfg : Json) -> Bool {",
    '  if json_get(cfg, "keep") is Some(_) { true } else { false }',
    "}",
    "pub fn run() -> Unit {",
    "  if held(config()) { say(LATE); }",
    "}",
  ].join("\n"),
};
const gapsOf = (changed: Record<string, string>) => findGaps(new Map(Object.entries({ ...whole, ...changed }))).map((g) => g.key);
const sessions = (from: string, to: string) => {
  assert.ok(whole[SESSIONS]!.includes(from), from);
  return { [SESSIONS]: whole[SESSIONS]!.replace(from, to) };
};

test("a station that calls all it has has no gap", () => assert.deepEqual(gapsOf({}), []));

test("a function or constant only tests use, the first of a chain alone", () => {
  const more = "pion/station-host/host_sessions/src/more.pion";
  const source = 'let AGAIN : String = "go on"\nfn wanted(x : Int) -> Bool { inner(x) }\nfn inner(x : Int) -> Bool { x > 1 }\n';
  assert.deepEqual(gapsOf({ [more]: source, "pion/station-host/host_sessions/src/more_test.pion": 'test "it" { assert(wanted(2)); say(AGAIN) }' }), ["uncalled host_sessions::AGAIN", "uncalled host_sessions::wanted"]);
  assert.deepEqual(gapsOf({ [more]: source, ...sessions("say(LATE);", 'say(LATE); say("\\{wanted(1)}"); say(AGAIN);') }), [], "one called in a string's interpolation is called");
  assert.deepEqual(gapsOf({ [more]: "// wanted(1) is called here\nfn wanted() -> Unit { () }\n", ...sessions("say(LATE);", 'say(LATE); say("wanted");') }), ["uncalled host_sessions::wanted"], "a comment or a string is no call");
});

test("a type nothing makes is one gap, and a method of a type in use is its own", () => {
  const more = "pion/station-host/host_sessions/src/more.pion";
  const source = "struct Box { n : Int }\nfn Box::new() -> Box { Box::{ n: 1 } }\nfn Box::size(self : Box) -> Int { self.n }\n";
  assert.deepEqual(gapsOf({ [more]: source }), ["uncalled host_sessions::Box"]);
  assert.deepEqual(gapsOf({ [more]: source, ...sessions("say(LATE);", "say(LATE); keep(Box::new());") }), ["uncalled host_sessions::Box::size"]);
  assert.deepEqual(gapsOf({ [more]: source, ...sessions("say(LATE);", "say(LATE); keep(Box::new().size());") }), []);
});

test("a message nothing makes, only taken", () => {
  const more = "pion/station-host/host_sessions/src/more.pion";
  const source = "enum Ask {\n  Stop\n  Say(String)\n}\nfn take(a : Ask) -> Unit {\n  match a {\n    Stop => ()\n    Say(t) => say(t)\n  }\n}\n";
  const asked = (what: string) => gapsOf({ [more]: source, ...sessions("say(LATE);", `say(LATE); ${what}`) });
  assert.deepEqual(asked('take(Say("x"));'), ["unmade host_sessions::Ask::Stop"], "a pattern makes none");
  assert.deepEqual(asked('take(Ask::Say("x")); take(Ask::Stop);'), []);
  assert.deepEqual(gapsOf({ [more]: source, ...sessions("say(LATE);", 'say(LATE); take(Say("x"));'), "pion/station-host/host_sessions/src/more_test.pion": 'test "it" { take(Stop) }' }), ["unmade host_sessions::Ask::Stop"], "nor does a test");
});

test("a partial suite says how many assertions it misses, so one more is a new gap", () => {
  const suites = (missing: string[]) => ({ [LEDGER]: JSON.stringify({ suites: [{ ts_file: "a.test.ts", status: "partial", missing_assertions: missing }] }) });
  assert.deepEqual(gapsOf(suites(["one"])), ["suite a.test.ts 1"]);
  assert.deepEqual(gapsOf(suites(["one", "two"])), ["suite a.test.ts 2"]);
});

test("the list names every gap, once, in order, with a date and a reason, and none that is over", () => {
  const gaps = [{ key: "suite a.test.ts 1", at: "a.json" }, { key: "uncalled p::f", at: "b.pion:2" }];
  const named = "# head\nsuite a.test.ts 1 | 2026-12-24 | the case needs a phone, which no runner has\n";
  const both = named + "uncalled p::f | 2026-12-24 | the clock a test gives\n";
  const wrong = (allowed: string) => problems(gaps, allowed).join("\n");
  assert.equal(wrong(both), "");
  assert.match(wrong(named), /^b\.pion:2: uncalled p::f: /);
  assert.match(wrong(both + "uncalled p::gone | 2026-12-24 | the clock a test gives\n"), /no gap any more.*p::gone$/);
  assert.match(wrong("suite a.test.ts 1\n"), /a line is `<gap> \| <date> \| <why it stands>`/);
  assert.match(wrong("suite a.test.ts 1 | 2026-12-24 | \n"), /a line is/);
  for (const why of ["not followed yet: said otherwise, or not at all", "a gap of the audit, being closed"]) assert.match(wrong(`suite a.test.ts 1 | 2026-12-24 | ${why}\n`), /no reason: mend the gap, or name the file and function/);
  assert.match(wrong(named + named.slice(7)), /named twice/);
  assert.match(problems([...gaps, { key: "unmade p::E::A", at: "c" }], "unmade p::E::A | 2026-12-24 | what an older release wrote\n" + both).join("\n"), /out of order: suite a\.test\.ts 1/);
});
