import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { signer } from "./lock-signer.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

async function key() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}
type Station = Awaited<ReturnType<typeof key>>;

async function enroll(h: Harness, station: Station, token: string, join = false): Promise<{ status: number; body: any }> {
  const signature = await station.sign(`stillfail-station-enroll-v1:${h.origin}:${token}:${station.id}`);
  const response = await h.fetch(join ? "/v1/stations/join" : "/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, station: station.id, signature, version: "0.5.0" }),
  });
  return { status: response.status, body: await response.json() };
}

async function connect(h: Harness, station: Station) {
  const ts = h.now();
  const response = await h.fetch("/v1/stations/connect", {
    headers: {
      upgrade: "websocket",
      "x-stillfail-station": station.id,
      "x-stillfail-ts": String(ts),
      "x-stillfail-signature": await station.sign(`stillfail-station-connect-v1:${h.origin}:${station.id}:${ts}`),
    },
  });
  assert.equal(response.status, 101);
  const ws = response.webSocket!;
  const frames: any[] = [];
  ws.addEventListener("message", (event) => void (event.data === "pong" || frames.push(JSON.parse(event.data as string))));
  ws.accept();
  const state = async () => {
    await h.heard(ws);
    return frames.splice(0).filter((f) => f.type === "state").at(-1);
  };
  return { state };
}

test("setStationMode refuses promoting an earlier unlocked rig to full when it would displace a locked full home", async (t) => {
  const h = await harness();
  t.after(async () => {
    await h.close();
  });

  const alice = h.as(await h.login("alice"));
  const wsA = ((await (await alice("POST", "/v1/workspaces", { name: "EarlyUnlocked" })).json()) as any).id as string;
  const wsB = ((await (await alice("POST", "/v1/workspaces", { name: "LaterLocked" })).json()) as any).id as string;

  const keeperA = await key();
  const multi = await key();
  for (const [ws, st, name] of [[wsA, keeperA, "keeper-a"], [wsA, multi, "multi-a"]] as const) {
    const tok = ((await (await alice("POST", `/v1/workspaces/${ws}/enrollments`, { name })).json()) as any).token as string;
    assert.equal((await enroll(h, st, tok)).status, 200);
  }
  const joinTok = ((await (await alice("POST", `/v1/workspaces/${wsB}/enrollments`, { name: "multi-b" })).json()) as any).token as string;
  assert.equal((await enroll(h, multi, joinTok, true)).status, 200);

  // Lock wsB, then demote wsA to tasks so locked wsB becomes multi's home workspace.
  assert.equal((await alice("POST", `/v1/workspaces/${wsB}/lock`, { entries: [await signer("alice").genesis(wsB)] })).status, 200);
  assert.equal((await alice("PATCH", `/v1/workspaces/${wsA}/stations/${multi.id}`, { mode: "tasks" })).status, 200);
  const conn = await connect(h, multi);
  assert.equal((await conn.state()).workspace, wsB);

  // Promoting unlocked wsA back to full would displace locked home wsB (wsA has earlier enrolled_at/rowid) -> refused.
  const refused = await alice("PATCH", `/v1/workspaces/${wsA}/stations/${multi.id}`, { mode: "full" });
  assert.deepEqual([refused.status, await refused.json()], [409, { error: "locked_workspace" }]);
  assert.equal((await (await connect(h, multi)).state()).workspace, wsB);

  // Once wsA is also locked, promoting wsA to full succeeds and hands home over to locked wsA.
  assert.equal((await alice("POST", `/v1/workspaces/${wsA}/lock`, { entries: [await signer("alice").genesis(wsA)] })).status, 200);
  assert.equal((await alice("PATCH", `/v1/workspaces/${wsA}/stations/${multi.id}`, { mode: "full" })).status, 200);
  assert.equal((await (await connect(h, multi)).state()).workspace, wsA);
});

test("setStationMode refuses demoting a locked home when an earlier unlocked rig would become the rig-only home", async (t) => {
  const h = await harness();
  t.after(async () => {
    await h.close();
  });

  const alice = h.as(await h.login("alice"));
  const wsA = ((await (await alice("POST", "/v1/workspaces", { name: "EarlyRig" })).json()) as any).id as string;
  const wsB = ((await (await alice("POST", "/v1/workspaces", { name: "LockedHome" })).json()) as any).id as string;

  const keeperA = await key();
  const keeperB = await key();
  const multi = await key();
  for (const [ws, st, name] of [
    [wsA, keeperA, "keeper-a"],
    [wsA, multi, "multi-a"],
    [wsB, keeperB, "keeper-b"],
  ] as const) {
    const tok = ((await (await alice("POST", `/v1/workspaces/${ws}/enrollments`, { name })).json()) as any).token as string;
    assert.equal((await enroll(h, st, tok)).status, 200);
  }
  const joinTok = ((await (await alice("POST", `/v1/workspaces/${wsB}/enrollments`, { name: "multi-b" })).json()) as any).token as string;
  assert.equal((await enroll(h, multi, joinTok, true)).status, 200);

  // Lock wsB and demote wsA to tasks: wsB is locked home, wsA is an earlier-enrolled unlocked rig.
  assert.equal((await alice("POST", `/v1/workspaces/${wsB}/lock`, { entries: [await signer("alice").genesis(wsB)] })).status, 200);
  assert.equal((await alice("PATCH", `/v1/workspaces/${wsA}/stations/${multi.id}`, { mode: "tasks" })).status, 200);
  assert.equal((await (await connect(h, multi)).state()).workspace, wsB);

  // Demoting locked home wsB to tasks would leave both as rigs and make earlier unlocked wsA the new home -> refused.
  const refused = await alice("PATCH", `/v1/workspaces/${wsB}/stations/${multi.id}`, { mode: "tasks" });
  assert.deepEqual([refused.status, await refused.json()], [409, { error: "locked_workspace" }]);
  assert.equal((await (await connect(h, multi)).state()).workspace, wsB);

  // Once wsA is also locked, demoting wsB succeeds and hands home over to locked wsA.
  assert.equal((await alice("POST", `/v1/workspaces/${wsA}/lock`, { entries: [await signer("alice").genesis(wsA)] })).status, 200);
  assert.equal((await alice("PATCH", `/v1/workspaces/${wsB}/stations/${multi.id}`, { mode: "tasks" })).status, 200);
  assert.equal((await (await connect(h, multi)).state()).workspace, wsA);
});

test("setStationMode refuses promoting a later unlocked rig to full when it would displace a locked rig home", async (t) => {
  const h = await harness();
  t.after(async () => {
    await h.close();
  });

  const alice = h.as(await h.login("alice"));
  const wsA = ((await (await alice("POST", "/v1/workspaces", { name: "LockedRigHome" })).json()) as any).id as string;
  const wsB = ((await (await alice("POST", "/v1/workspaces", { name: "LaterUnlockedRig" })).json()) as any).id as string;

  const keeperA = await key();
  const keeperB = await key();
  const multi = await key();
  for (const [ws, st, name] of [
    [wsA, keeperA, "keeper-a"],
    [wsA, multi, "multi-a"],
    [wsB, keeperB, "keeper-b"],
  ] as const) {
    const tok = ((await (await alice("POST", `/v1/workspaces/${ws}/enrollments`, { name })).json()) as any).token as string;
    assert.equal((await enroll(h, st, tok)).status, 200);
  }
  const joinTok = ((await (await alice("POST", `/v1/workspaces/${wsB}/enrollments`, { name: "multi-b" })).json()) as any).token as string;
  assert.equal((await enroll(h, multi, joinTok, true)).status, 200);

  // Lock wsA, then demote wsB and wsA to tasks: wsA stays locked home because it has earlier (enrolled_at, rowid).
  assert.equal((await alice("POST", `/v1/workspaces/${wsA}/lock`, { entries: [await signer("alice").genesis(wsA)] })).status, 200);
  assert.equal((await alice("PATCH", `/v1/workspaces/${wsB}/stations/${multi.id}`, { mode: "tasks" })).status, 200);
  assert.equal((await alice("PATCH", `/v1/workspaces/${wsA}/stations/${multi.id}`, { mode: "tasks" })).status, 200);
  assert.equal((await (await connect(h, multi)).state()).workspace, wsA);

  // Promoting unlocked wsB to full would overtake locked rig home wsA -> refused.
  const refused = await alice("PATCH", `/v1/workspaces/${wsB}/stations/${multi.id}`, { mode: "full" });
  assert.deepEqual([refused.status, await refused.json()], [409, { error: "locked_workspace" }]);
  assert.equal((await (await connect(h, multi)).state()).workspace, wsA);

  // Locking wsB allows promoting wsB to full as the new locked home.
  assert.equal((await alice("POST", `/v1/workspaces/${wsB}/lock`, { entries: [await signer("alice").genesis(wsB)] })).status, 200);
  assert.equal((await alice("PATCH", `/v1/workspaces/${wsB}/stations/${multi.id}`, { mode: "full" })).status, 200);
  assert.equal((await (await connect(h, multi)).state()).workspace, wsB);
});
