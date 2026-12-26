import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { digest } from "../src/auth.ts";
import type { DirectoryHost } from "../src/directory/db.ts";
import { DirectoryMembers } from "../src/directory/members.ts";
import { initSchema } from "../src/directory/schema.ts";
import type { Env } from "../src/env.ts";
import type { WorkspaceView } from "../src/types.ts";
import { directoryDb } from "./_directory-db.ts";
import { harness } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

async function key() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}
type Station = Awaited<ReturnType<typeof key>>;

async function enroll(h: Harness, station: Station, token: string): Promise<void> {
  const signature = await station.sign(`stillfail-station-enroll-v1:${h.origin}:${token}:${station.id}`);
  const response = await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, station: station.id, signature, version: "0.5.0" }),
  });
  assert.equal(response.status, 200);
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
  const drain = async () => {
    await h.heard(ws);
    return frames.splice(0);
  };
  return { ws, drain };
}

test("POST /v1/invitations/accept revokes old-role credentials when an open invite raises an existing member's role", async (t) => {
  const h = await harness();
  t.after(async () => {
    await h.close();
  });

  const aliceAdmin = h.as(await h.login("alice"), "admin");
  const bob = h.as(await h.login("bob"));
  const { code } = (await (await aliceAdmin("POST", "/v1/admin/invite-codes", {})).json()) as any;
  const alice = h.as(await h.login("alice"));
  const w = ((await (await alice("POST", "/v1/workspaces", { name: "PromoLink", invite_code: code })).json()) as any).id as string;
  const bobSub = ((await (await bob("GET", "/v1/me")).json()) as any).user.sub as string;

  const st = await key();
  const enrollTok = ((await (await alice("POST", `/v1/workspaces/${w}/enrollments`, { name: "box" })).json()) as any).token as string;
  await enroll(h, st, enrollTok);
  const conn = await connect(h, st);
  await conn.drain();

  // Bob joins as member via an open member link.
  const memberLink = (await (await alice("POST", `/v1/workspaces/${w}/invitations`, { role: "member" })).json()) as any;
  assert.equal((await bob("POST", "/v1/invitations/accept", { token: memberLink.token })).status, 200);
  const joinFrames = await conn.drain();
  assert.equal(joinFrames.some((f) => f.type === "revoke"), false, "initial join must not revoke");

  // Bob accepts an open admin invite link, raising his role from member to admin.
  const adminLink = (await (await alice("POST", `/v1/workspaces/${w}/invitations`, { role: "admin" })).json()) as any;
  const promoted = await bob("POST", "/v1/invitations/accept", { token: adminLink.token });
  assert.equal(promoted.status, 200);
  assert.equal(((await promoted.json()) as any).role, "admin");

  const promoFrames = await conn.drain();
  const revokeFrame = promoFrames.find((f) => f.type === "revoke" && f.kind === "sub" && f.id === bobSub && f.workspace === w);
  assert.ok(revokeFrame, `expected station to receive revoke frame for ${bobSub}, got: ${JSON.stringify(promoFrames)}`);

  // A freshly connected station also receives the persisted revocation in its initial state frame.
  const conn2 = await connect(h, st);
  const reconnectFrames = await conn2.drain();
  const state = reconnectFrames.find((f) => f.type === "state");
  assert.ok(state?.revocations?.some((r: any) => r.kind === "sub" && r.id === bobSub), "persisted revocation must appear in state frame");
});

test("POST /v1/invitations/:id/accept revokes old-role credentials when an email invite raises an existing member's role", async (t) => {
  const h = await harness();
  t.after(async () => {
    await h.close();
  });

  const aliceAdmin = h.as(await h.login("alice"), "admin");
  const bob = h.as(await h.login("bob"));
  const { code } = (await (await aliceAdmin("POST", "/v1/admin/invite-codes", {})).json()) as any;
  const alice = h.as(await h.login("alice"));
  const w = ((await (await alice("POST", "/v1/workspaces", { name: "PromoById", invite_code: code })).json()) as any).id as string;
  const bobSub = ((await (await bob("GET", "/v1/me")).json()) as any).user.sub as string;

  const st = await key();
  const enrollTok = ((await (await alice("POST", `/v1/workspaces/${w}/enrollments`, { name: "box" })).json()) as any).token as string;
  await enroll(h, st, enrollTok);
  const conn = await connect(h, st);
  await conn.drain();

  // Alice invites bob@example.test as owner while Bob is not yet a member.
  const ownerInvite = (await (await alice("POST", `/v1/workspaces/${w}/invitations`, { role: "owner", email: "bob@example.test" })).json()) as any;
  // Bob first joins as member via an open link.
  const memberLink = (await (await alice("POST", `/v1/workspaces/${w}/invitations`, { role: "member" })).json()) as any;
  assert.equal((await bob("POST", "/v1/invitations/accept", { token: memberLink.token })).status, 200);
  await conn.drain();

  // Bob then accepts his pending email-addressed owner invitation by ID.
  const promoted = await bob("POST", `/v1/invitations/${ownerInvite.id}/accept`);
  assert.equal(promoted.status, 200);
  assert.equal(((await promoted.json()) as any).role, "owner");

  const promoFrames = await conn.drain();
  const revokeFrame = promoFrames.find((f) => f.type === "revoke" && f.kind === "sub" && f.id === bobSub && f.workspace === w);
  assert.ok(revokeFrame, `expected station to receive revoke frame for ${bobSub}, got: ${JSON.stringify(promoFrames)}`);
});

test("DirectoryMembers acceptInvitation and acceptById enqueue Hub kicks, revoke old credentials, await delivery, and guard owner peer notifications", async (t) => {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const db = directoryDb(sqlite, {
    PUBLIC_ORIGIN: "https://app.still.fail",
    RELAY_URL: "https://relay.still.fail",
  } as unknown as Env);
  initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });

  const events: string[] = [];
  const kicks: Array<{ workspace: string; sub: string; cutoff: number }> = [];
  const revokes: Array<{ workspace: string; kind: string; id: string; opts: unknown }> = [];
  let deliveredCount = 0;
  let peerNotifies = 0;

  const host = {
    meshRelays: () => [],
    hubUrlFor: () => undefined,
    lockHead: () => null,
    locked: () => false,
    lockMembers: () => null,
    lockRequestCount: () => 0,
    memberCap: () => 20,
    seats: (workspace: string) =>
      (db.one("SELECT COUNT(*) AS n FROM members WHERE workspace = ?", workspace)!.n as number)
      + (db.one("SELECT COUNT(*) AS n FROM added WHERE workspace = ?", workspace)!.n as number),
    changed: () => null,
    view: (_sub: string, workspace: string) => ({ id: workspace }) as WorkspaceView,
    notifyStationPeers() {
      peerNotifies++;
    },
    wakePersonLocks() {},
    tell() {},
    sendState() {},
    adminChanged() {},
    enqueueHubKickTx(workspace: string, sub: string, cutoff: number) {
      kicks.push({ workspace, sub, cutoff });
      events.push(`kick:${sub}:${cutoff}`);
      return true;
    },
    revoke(workspace: string, kind: string, id: string, opts?: { kick?: boolean; at?: number }) {
      revokes.push({ workspace, kind, id, opts });
      events.push(`revoke:${id}:${opts?.at}`);
    },
    async delivered() {
      deliveredCount++;
      events.push("delivered");
    },
    forgetMailRetry() {},
    betaTold() {},
  } as unknown as DirectoryHost;

  const members = new DirectoryMembers(db, host);

  sqlite.exec(`INSERT INTO users (sub, email, email_lower, name, created_at) VALUES
    ('sub_owner', 'owner@example.test', 'owner@example.test', 'Owner', 1),
    ('sub_bob', 'bob@example.test', 'bob@example.test', 'Bob', 1),
    ('sub_carol', 'carol@example.test', 'carol@example.test', 'Carol', 1);
    INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('ws', 'Team', 'sub_owner', 1);
    INSERT INTO members (workspace, sub, role, added_at) VALUES ('ws', 'sub_owner', 'owner', 1);`);

  const exp = Math.floor(Date.now() / 1000) + 3600;
  const tokMember = "tok-member-open";
  const tokAdmin = "tok-admin-open";
  const tokOwnerRepeat = "tok-owner-repeat";
  db.run("INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES ('inv1', 'ws', ?, 'member', NULL, 'sub_owner', ?)", await digest(tokMember), exp);
  db.run("INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES ('inv2', 'ws', ?, 'admin', NULL, 'sub_owner', ?)", await digest(tokAdmin), exp);
  db.run("INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES ('inv3', 'ws', 'h3', 'owner', 'bob@example.test', 'sub_owner', ?)", exp);
  db.run("INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES ('inv4', 'ws', ?, 'owner', 'owner@example.test', 'sub_owner', ?)", await digest(tokOwnerRepeat), exp);
  db.run("INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES ('inv5', 'ws', 'h5', 'owner', 'owner@example.test', 'sub_owner', ?)", exp);

  // 1. Initial join via acceptInvitation: no kick, no revoke, no delivered barrier.
  await members.acceptInvitation("sub_bob", "bob@example.test", tokMember);
  assert.equal(kicks.length, 0);
  assert.equal(revokes.length, 0);
  assert.equal(deliveredCount, 0);

  // 2. Promotion via acceptInvitation (member -> admin): enqueues Hub kick, revokes with matching `at`, awaits delivered.
  await members.acceptInvitation("sub_bob", "bob@example.test", tokAdmin);
  assert.equal(kicks.length, 1);
  assert.equal(revokes.length, 1);
  assert.equal(deliveredCount, 1);
  assert.deepEqual(revokes[0], { workspace: "ws", kind: "sub", id: "sub_bob", opts: { kick: false, at: kicks[0]!.cutoff } });
  assert.equal(peerNotifies, 0);

  // 3. Promotion via acceptById (admin -> owner): enqueues Hub kick, revokes with matching `at`, awaits delivered, notifies peers.
  await members.acceptById("sub_bob", "bob@example.test", "inv3");
  assert.equal(kicks.length, 2);
  assert.equal(revokes.length, 2);
  assert.equal(deliveredCount, 2);
  assert.deepEqual(revokes[1], { workspace: "ws", kind: "sub", id: "sub_bob", opts: { kick: false, at: kicks[1]!.cutoff } });
  assert.equal(peerNotifies, 1);

  // 4. Existing owner accepting same-role owner invite (both paths): no kick, no revoke, no delivered barrier, no redundant peer notification.
  await members.acceptInvitation("sub_owner", "owner@example.test", tokOwnerRepeat);
  await members.acceptById("sub_owner", "owner@example.test", "inv5");
  assert.equal(kicks.length, 2);
  assert.equal(revokes.length, 2);
  assert.equal(deliveredCount, 2);
  assert.equal(peerNotifies, 1);
  assert.equal(events.filter((e) => e === "delivered").length, 2);
});
