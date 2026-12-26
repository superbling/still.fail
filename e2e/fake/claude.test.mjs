// The runs' stand-in agent (claude.mjs) where a call of its goes on for a second as a message comes: the station answers
// such a call with a number alone, and gives its answer in a later message (pion/station-host host_sessions
// message_first.pion, whose words these are). What the agent does next needs that answer, whichever of the two it reads
// first.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, watch } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const moved = (n) => `Moved to the background as #${n}, as a new message came. It goes on there, and its answer comes to you by itself in a message from the station: do not call it again or wait for it.`;
const answered = (n, said, how = "ended") => `<message via="station" from="station" ts="1.${n}">\n#${n} (station_task), moved to the background before, ${how}:\n${said}\n</message>`;
const PREPARED = '{"prepared":true}';

/// The agent asked to prepare and start a task, on a station of these answers: to its `prepare`, to its `start`, and what
/// comes as it waits for the answer of its nth call moved to the background (`waits`). What it called, what it posted of
/// the two, its turn's result and its exit. It is ended with the test `t`, whose time may run out first.
async function rigtask(t, { prepare, start = () => "started", waits = () => {} }) {
  const dir = mkdtempSync(join(tmpdir(), "e2e-fake-"));
  const calls = [];
  let agent;
  const hands = {
    give: (text) => agent.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } }) + "\n"),
    // (it notes each message as it reads it)
    read: (words) => new Promise((done) => {
      const look = () => readFileSync(join(dir, "dump.turns"), "utf8").includes(words) && (notes.close(), done());
      const notes = watch(dir, look);
      look();
    }),
    end: () => agent.stdin.end(),
  };
  const answer = ({ name, arguments: { action, text } }) => {
    calls.push(text ?? action ?? name);
    return action === "prepare" ? prepare(hands) : action === "start" ? start(hands) : "Recorded.";
  };
  const station = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { id, method, params } = JSON.parse(body);
    const text = method === "tools/call" ? await answer(params) : "";
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } }));
  });
  try {
    await once(station.listen(0, "127.0.0.1"), "listening");
    const mcp = { mcpServers: { stillfail: { url: `http://127.0.0.1:${station.address().port}/mcp` } } };
    agent = spawn(process.execPath, [fileURLToPath(new URL("claude.mjs", import.meta.url)), "--session-id", "s", "--mcp-config", JSON.stringify(mcp)], {
      cwd: dir,
      env: { PATH: dirname(process.execPath), HOME: dir, STILLFAIL_MCP_TOKEN: "t", FAKE_DUMP: join(dir, "dump") },
      stdio: ["pipe", "pipe", "inherit"],
      signal: t.signal,
    });
    const exit = new Promise((done) => agent.on("exit", done).on("error", done));
    hands.give('<message via="web" thread="CHAT/1.1" from="lin@example.com" ts="1.2">\nrigtask:box|true\n</message>');
    // (it says each time that it reads what came: first this message, then what may have come as a call of its was moved)
    let reads = 0;
    let result;
    for await (const line of createInterface({ input: agent.stdout })) {
      const frame = JSON.parse(line);
      if (frame.status === "requesting" && reads++ > 0) waits(reads - 1, hands);
      if (frame.type === "result") hands.end((result = frame));
    }
    const code = await exit;
    const post = calls.find((c) => c.startsWith("rigtask "));
    return { calls: calls.map((c) => (c === post ? "post" : c)), posted: post?.replace(/^rigtask \S+: /, ""), result, code };
  } finally {
    agent?.kill("SIGKILL");
    station.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
const LIMIT = { timeout: 60_000 };

for (const [how, came] of [["ended", PREPARED], ["failed", "no station of that name\nhere"]]) {
  test(`a call moved to the background, whose answer says that it ${how}`, LIMIT, async (t) => {
    const ran = await rigtask(t, { prepare: () => moved(3), waits: (n, { give }) => n === 1 && give(answered(3, came, how)) });
    assert.equal(ran.posted, `${came} // started`);
    assert.deepEqual(ran.calls, ["prepare", "start", "post", "chat_state"], "and the message that said it is taken as read");
    assert.equal(ran.code, 0);
  });
}

test("an answer read before the reply that says its number", LIMIT, async (t) => {
  const prepare = async ({ give, read }) => {
    give(answered(3, PREPARED));
    await read("#3 (station_task)");
    return moved(3);
  };
  const ran = await rigtask(t, { prepare });
  assert.equal(ran.posted, `${PREPARED} // started`);
  assert.deepEqual(ran.calls, ["prepare", "start", "post", "chat_state"]);
  assert.equal(ran.code, 0);
});

test("an answer said twice is the one call's alone", LIMIT, async (t) => {
  const waits = (n, { give }) => {
    if (n === 1) give(answered(3, PREPARED));
    if (n === 2) (give(answered(3, "said again")), give(answered(4, "started then")));
  };
  const ran = await rigtask(t, { prepare: () => moved(3), start: () => moved(4), waits });
  assert.equal(ran.posted, `${PREPARED} // started then`);
  assert.deepEqual(ran.calls, ["prepare", "start", "post", "chat_state", "chat_state", "chat_state"]);
  assert.equal(ran.code, 0);
});

test("a call moved to the background that no message answers: the turn fails, and says so", LIMIT, async (t) => {
  const ran = await rigtask(t, { prepare: () => moved(3), waits: (_, { end }) => end() });
  assert.equal(ran.result?.is_error, true);
  assert.match(ran.result.result, /moved to the background as #3 was never answered/);
  assert.deepEqual(ran.calls, ["prepare"]);
  assert.equal(ran.code, 1);
});
