// A chat's leader on another station is told how the chat's turn ended though both machines lose power on the way:
// before the leader's station answered, and after it had taken the notice, its answer lost and the leader still busy.
import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { createHandoverLiveHarness, given, http, idle, linesOf, readDb, skip, writeDb } from "./chat-handover-live-harness.ts";

const h = createHandoverLiveHarness();
after(() => h.cleanup());

test("a leader on another station is told of an end though both machines lose power on the way", { skip, timeout: 180_000 }, async () => {
  const names = ["alpha", "beta"];
  const c = await h.startCluster(names);
  const [a, b] = c.dirs as [typeof c.dirs[0], typeof c.dirs[0]];
  const start = async (i: number) => {
    c.launched[i] = await h.launch(c.dirs[i]!.data, c.dirs[i]!.app, {
      PATH: c.path, FAKE_OUT: c.out, FAKE_STATION: names[i]!, STILLFAIL_MESH_BIND_ADDR: c.peers[i]!.ips[0]!,
    });
  };
  const cut = (i: number) => h.cutPower(c.dirs[i]!.data, c.launched[i]!);

  const leader = await c.chatOn(0, "leader init");
  const led = await c.chatOn(1, "led init");
  writeDb(b.data, (db) => db.prepare("INSERT OR REPLACE INTO opened_chats(child_station,child,parent_station,parent,key,title,link,led,created_at) VALUES('',?,?,?,'drill','Drill',NULL,1,100)").run(led.key, a.id, leader.key));
  writeDb(a.data, (db) => db.prepare("INSERT OR REPLACE INTO opened_chats(child_station,child,parent_station,parent,key,title,link,led,created_at) VALUES(?,?,'',?,'drill','Drill',NULL,1,100)").run(b.id, led.key, leader.key));

  const owedOn = (data: string, station: string): { id: string }[] =>
    readDb(data, (db) => JSON.parse((db.prepare("SELECT owed FROM opened_chats WHERE child_station = ? AND child = ?").get(station, led.key) as { owed: string | null }).owed ?? "[]"));
  const told = () => linesOf(join(c.out, "prompts.log")).filter((l) => l.startsWith("alpha ") && /The chat you lead, .+?ended its turn all_done/s.test(l));
  const number = (line: string) => /\(Notice ([0-9a-f]{6})\.\)/.exec(line)?.[1];
  const settled = async (times: number) => {
    await given("the leader told", () => told().length >= times, c.logs);
    await given("nothing owed on either station", () => owedOn(a.data, b.id).length === 0 && owedOn(b.data, "").length === 0, c.logs);
    await idle(a.data, leader.key);
    assert.equal(told().length, times);
  };
  const endTurn = async (text: string) => {
    const r = await http(c.launched[1]!.door, `/admin-api/threads/${led.thread}/messages`, { body: { text } });
    assert.ok(r.status < 300, r.text);
    await given(`the turn of ${text} ended`, () => readDb(b.data, (db) => (db.prepare("SELECT COUNT(*) AS n FROM turns WHERE session_key = ? AND ended_at IS NOT NULL").get(led.key) as { n: number }).n) > ends, c.logs);
    ends += 1;
  };
  let ends = readDb(b.data, (db) => (db.prepare("SELECT COUNT(*) AS n FROM turns WHERE session_key = ? AND ended_at IS NOT NULL").get(led.key) as { n: number }).n);

  // Before the answer: the leader's machine is off as the turn ends, then the other goes off too.
  await cut(0);
  await endTurn("first end");
  assert.equal(owedOn(b.data, "").length, 1, "the end is owed where the chat is");
  await cut(1);
  await start(1);
  await start(0);
  await settled(1);

  // After it: the leader's station took the notice, and its leader, busy, has not read it as both go off.
  const hold = join(c.out, "hold");
  writeFileSync(hold, "");
  const busy = await http(c.launched[0]!.door, `/admin-api/threads/${leader.thread}/messages`, { body: { text: "hold-this-turn" } });
  assert.ok(busy.status < 300, busy.text);
  await given("the leader busy", () => linesOf(join(c.out, "prompts.log")).some((l) => l.startsWith("alpha ") && l.includes("hold-this-turn")), c.logs);
  await endTurn("second end");
  await given("the leader's station owes it now", () => owedOn(a.data, b.id).length === 1 && owedOn(b.data, "").length === 0, c.logs);
  // (as it was here before that station took it over: `over` counts those that had it)
  const owed = JSON.stringify(owedOn(a.data, b.id).map((o) => ({ ...o, over: undefined })));
  await cut(0);
  await cut(1);
  // (as the other machine's disk has it where the answer never reached it)
  writeDb(b.data, (db) => db.prepare("UPDATE opened_chats SET owed = ? WHERE child_station = '' AND child = ?").run(owed, led.key));
  rmSync(hold);
  assert.ok(!existsSync(hold));
  await start(0);
  await start(1);
  await settled(2);
  const numbers = told().map(number);
  assert.ok(numbers.every((n) => n !== undefined), JSON.stringify(numbers));
  assert.equal(new Set(numbers).size, 2, "each end has a number of its own");

  for (const l of c.launched) await l.stop();
});
