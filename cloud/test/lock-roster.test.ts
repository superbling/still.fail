// A linear lock on keeps the roster (directory/members.ts, directory/stations.ts): the cloud's roles, members, added
// emails and whole stations follow what it signs, never the other way, so the cloud's roster never parts from the
// stations'. A member leaving, a rig, a lock turned off, and a moved chain (whose members the cloud never reads) are
// not held by it; an invitation raises no member's role while any lock is on.
import assert from "node:assert/strict";
import test from "node:test";
import type { LockEntry } from "../src/lock.ts";
import { harness } from "./harness.ts";
import { signer } from "./lock-signer.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
type As = ReturnType<Harness["as"]>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");
const said = async (response: { ok: boolean; status: number; json(): Promise<unknown> }) => (response.ok ? response.status : [response.status, ((await response.json()) as any).error]);

async function key() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}

async function enroll(h: Harness, token: string, rig = false) {
  const station = await key();
  const signature = await station.sign(`stillfail-station-enroll-v1:${h.origin}:${token}:${station.id}`);
  const response = await h.fetch("/v1/stations/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, station: station.id, signature, version: "0.5.0", ...(rig ? { rig: true } : {}) }) });
  assert.equal(response.status, 200);
  return station.id;
}

/** A workspace of `alice`'s, with `others` as members (by email), and two whole stations and a rig of the first other's. */
async function team(h: Harness, others: string[]) {
  const aliceTokens = await h.login("alice");
  const alice = h.as(aliceTokens);
  const ws = ((await (await alice("POST", "/v1/workspaces", { name: "Team" })).json()) as any).id as string;
  const people: Record<string, { as: As; sub: string }> = {};
  for (const name of others) {
    const tokens = await h.login(name);
    people[name] = { as: h.as(tokens), sub: tokens.subject };
    assert.equal((await alice("POST", `/v1/workspaces/${ws}/members`, { role: "member", emails: [`${name}@example.test`] })).status, 200);
  }
  const station = async (name: string) => enroll(h, ((await (await alice("POST", `/v1/workspaces/${ws}/enrollments`, { name })).json()) as any).token);
  const first = people[others[0]!]!;
  const rig = await enroll(h, ((await (await first.as("POST", `/v1/workspaces/${ws}/rigs/enrollments`, { name: "box" })).json()) as any).token, true);
  return { alice, aliceSub: aliceTokens.subject, ws, people, st1: await station("willow"), st2: await station("oak"), rig };
}

/** The lock's chain as alice's app signs it, each entry posted as it is made. */
function chain(alice: As, aliceSub: string, ws: string) {
  const owner = signer(aliceSub);
  let last: LockEntry | null = null;
  return {
    async begin(more: Record<string, unknown>) {
      last = await owner.genesis(ws, more);
      assert.equal((await alice("POST", `/v1/workspaces/${ws}/lock`, { entries: [last] })).status, 200);
    },
    async add(kind: string, body: unknown) {
      last = await owner.entry(ws, last, kind, body);
      assert.equal((await alice("POST", `/v1/workspaces/${ws}/lock`, { entries: [last] })).status, 200, kind);
    },
  };
}

const roleOf = async (who: As, ws: string, sub: string) => ((await (await who("GET", `/v1/workspaces/${ws}`)).json()) as any).members.find((m: any) => m.sub === sub)?.role;

test("a linear lock on: a role, a member, an added email and a whole station change in the cloud only as it signs them", async () => {
  const h = await harness();
  try {
    const { alice, aliceSub, ws, people, st1, st2, rig } = await team(h, ["bob", "carol", "erin"]);
    const { bob, carol, erin } = { bob: people.bob!, carol: people.carol!, erin: people.erin! };
    assert.equal((await alice("POST", `/v1/workspaces/${ws}/members`, { role: "member", emails: ["dan@example.test"] })).status, 200);
    const lock = chain(alice, aliceSub, ws);
    // (the rig's key put in too: a rig is no station of the lock, and is let go whatever it holds)
    await lock.begin({ stations: [{ key: st1, name: "willow" }, { key: rig, name: "box" }] });
    for (const [p, name] of [[bob, "bob"], [erin, "erin"]] as const) await lock.add("member", { sub: p.sub, email: `${name}@example.test`, role: "member" });
    await lock.add("member", { sub: "pending:dan@example.test", email: "", role: "member" });

    // A role the lock does not sign is refused, the cloud's left as it was; signed, it is given; asked again, done.
    assert.deepEqual(await said(await alice("PATCH", `/v1/workspaces/${ws}/members/${bob.sub}`, { role: "admin" })), [409, "lock_role_required"]);
    assert.equal(await roleOf(alice, ws, bob.sub), "member");
    await lock.add("member", { sub: bob.sub, email: "bob@example.test", role: "admin" });
    assert.equal((await alice("PATCH", `/v1/workspaces/${ws}/members/${bob.sub}`, { role: "admin" })).status, 200);
    assert.equal(await roleOf(alice, ws, bob.sub), "admin");
    assert.equal((await alice("PATCH", `/v1/workspaces/${ws}/members/${bob.sub}`, { role: "admin" })).status, 200, "the same role asked again");
    // (an admin is no owner: setting a role stays an owner's, whatever the lock says)
    assert.deepEqual(await said(await bob.as("PATCH", `/v1/workspaces/${ws}/members/${erin.sub}`, { role: "member" })), [403, "forbidden"]);
    // One the lock does not hold has no role signed there to follow.
    assert.deepEqual(await said(await alice("PATCH", `/v1/workspaces/${ws}/members/${carol.sub}`, { role: "admin" })), [409, "lock_role_required"]);

    // A member the lock holds goes out of the cloud once it lets them go; one it does not hold, at once.
    assert.deepEqual(await said(await bob.as("DELETE", `/v1/workspaces/${ws}/members/${erin.sub}`)), [409, "lock_member_required"]);
    assert.equal(await roleOf(alice, ws, erin.sub), "member");
    assert.equal((await alice("DELETE", `/v1/workspaces/${ws}/members/${carol.sub}`)).status, 200);
    await lock.add("member.remove", { sub: erin.sub });
    assert.equal((await bob.as("DELETE", `/v1/workspaces/${ws}/members/${erin.sub}`)).status, 200);
    // Anyone leaves by themselves at once, held by the lock or not.
    assert.equal((await bob.as("DELETE", `/v1/workspaces/${ws}/members/${bob.sub}`)).status, 200);
    assert.equal(await roleOf(alice, ws, bob.sub), undefined);

    // An added email the lock holds under its name, the same.
    assert.deepEqual(await said(await alice("DELETE", `/v1/workspaces/${ws}/added/${encodeURIComponent(" Dan@Example.test")}`)), [409, "lock_member_required"]);
    await lock.add("member.remove", { sub: "pending:dan@example.test" });
    assert.equal((await alice("DELETE", `/v1/workspaces/${ws}/added/dan@example.test`)).status, 200);

    // A whole station the lock holds, the same; one it does not, and a rig (its person's), at once.
    assert.deepEqual(await said(await alice("DELETE", `/v1/workspaces/${ws}/stations/${st1}`)), [409, "lock_station_required"]);
    assert.equal((await alice("DELETE", `/v1/workspaces/${ws}/stations/${st2}`)).status, 200);
    assert.equal((await alice("DELETE", `/v1/workspaces/${ws}/stations/${rig}`)).status, 200);
    await lock.add("station.remove", { key: st1 });
    assert.equal((await alice("DELETE", `/v1/workspaces/${ws}/stations/${st1}`)).status, 200);
    const left = ((await (await alice("GET", `/v1/workspaces/${ws}`)).json()) as any);
    assert.deepEqual([left.stations.length, (left.rigs ?? []).length], [0, 0]);
  } finally {
    await h.close();
  }
});

test("an invitation raises no member's role while a lock is on, and is left for later; one joining, or one not raising, goes as before", async () => {
  const h = await harness();
  try {
    const { alice, aliceSub, ws, people } = await team(h, ["bob", "carol"]);
    const lock = chain(alice, aliceSub, ws);
    await lock.begin({});
    await lock.add("member", { sub: people.bob!.sub, email: "bob@example.test", role: "member" });
    const preview = async (token: string) => (await people.carol!.as("POST", "/v1/invitations/preview", { token })).status;

    // A link to anyone, as an admin's: refused to a member it would raise, and left for whom it was meant.
    const link = (await (await alice("POST", `/v1/workspaces/${ws}/invitations`, { role: "admin" })).json()) as any;
    assert.deepEqual(await said(await people.bob!.as("POST", "/v1/invitations/accept", { token: link.token })), [409, "lock_role_required"]);
    assert.equal(await roleOf(alice, ws, people.bob!.sub), "member");
    assert.equal(await preview(link.token), 200, "the link is still there");
    // One to their own email, made before they joined by a link, by id or by its own link: the same, the invitation kept.
    const frank = h.as(await h.login("frank"));
    const mine = (await (await alice("POST", `/v1/workspaces/${ws}/invitations`, { role: "admin", email: "frank@example.test" })).json()) as any;
    const join = (await (await alice("POST", `/v1/workspaces/${ws}/invitations`, { role: "member" })).json()) as any;
    assert.equal((await frank("POST", "/v1/invitations/accept", { token: join.token })).status, 200);
    const frankSub = ((await (await frank("GET", "/v1/me")).json()) as any).user.sub as string;
    assert.deepEqual(await said(await frank("POST", `/v1/invitations/${mine.id}/accept`)), [409, "lock_role_required"]);
    assert.deepEqual(await said(await frank("POST", "/v1/invitations/accept", { token: mine.token })), [409, "lock_role_required"]);
    assert.equal(await roleOf(alice, ws, frankSub), "member");
    assert.equal(await preview(mine.token), 200);

    // One not raising (a link to anyone, a member's): left as it was, the role kept.
    const lower = (await (await alice("POST", `/v1/workspaces/${ws}/invitations`, { role: "member" })).json()) as any;
    assert.equal((await people.bob!.as("POST", "/v1/invitations/accept", { token: lower.token })).status, 200);
    assert.equal(await preview(lower.token), 200);
    assert.equal(await roleOf(alice, ws, people.bob!.sub), "member");
    // Someone not yet in joins by it as before (the lock takes their first device as an owner's or admin's lets it in).
    const dave = h.as(await h.login("dave"));
    assert.equal((await dave("POST", "/v1/invitations/accept", { token: link.token })).status, 200);
  } finally {
    await h.close();
  }
});

test("a lock turned off holds nothing; a moved chain's members the cloud never reads hold nothing, but an invitation still raises no one", async () => {
  const h = await harness({ allowMoved: true });
  try {
    const off = await team(h, ["bob"]);
    const offLock = chain(off.alice, off.aliceSub, off.ws);
    await offLock.begin({ stations: [{ key: off.st1, name: "willow" }] });
    await offLock.add("disable", {});
    assert.equal((await off.alice("PATCH", `/v1/workspaces/${off.ws}/members/${off.people.bob!.sub}`, { role: "admin" })).status, 200);
    assert.equal((await off.alice("DELETE", `/v1/workspaces/${off.ws}/stations/${off.st1}`)).status, 200);
    assert.equal((await off.alice("DELETE", `/v1/workspaces/${off.ws}/members/${off.people.bob!.sub}`)).status, 200);

    const moved = await team(h, ["carol", "erin"]);
    const movedLock = chain(moved.alice, moved.aliceSub, moved.ws);
    await movedLock.begin({ stations: [{ key: moved.st1, name: "willow" }] });
    await movedLock.add("member", { sub: moved.people.carol!.sub, email: "carol@example.test", role: "member" });
    await movedLock.add("moved", { root: "22".repeat(32) });
    assert.equal((await moved.alice("PATCH", `/v1/workspaces/${moved.ws}/members/${moved.people.carol!.sub}`, { role: "admin" })).status, 200);
    assert.equal((await moved.alice("DELETE", `/v1/workspaces/${moved.ws}/members/${moved.people.carol!.sub}`)).status, 200);
    const link = (await (await moved.alice("POST", `/v1/workspaces/${moved.ws}/invitations`, { role: "admin" })).json()) as any;
    assert.deepEqual(await said(await moved.people.erin!.as("POST", "/v1/invitations/accept", { token: link.token })), [409, "lock_role_required"]);
    assert.equal(await roleOf(moved.alice, moved.ws, moved.people.erin!.sub), "member");
  } finally {
    await h.close();
  }
});

test("a linear lock on: addMembers and invitation acceptance refuse conflicting roles for locked pending or returning members", async () => {
  const h = await harness();
  try {
    const { alice, aliceSub, ws, people } = await team(h, ["bob"]);
    const bob = people.bob!;
    assert.equal((await alice("POST", `/v1/workspaces/${ws}/members`, { role: "member", emails: ["dan@example.test"] })).status, 200);

    const lock = chain(alice, aliceSub, ws);
    await lock.begin({});
    await lock.add("member", { sub: bob.sub, email: "bob@example.test", role: "member" });
    await lock.add("member", { sub: "pending:dan@example.test", email: "", role: "member" });

    const addedRoleOf = async (email: string) =>
      ((await (await alice("GET", `/v1/workspaces/${ws}`)).json()) as any).added.find((a: any) => a.email === email)?.role;

    // Re-adding a locked pending email with a different role fails atomically without adding other batch entries.
    assert.deepEqual(
      await said(await alice("POST", `/v1/workspaces/${ws}/members`, { role: "admin", emails: ["fresh@example.test", "dan@example.test"] })),
      [409, "lock_role_required"],
    );
    assert.equal(await addedRoleOf("dan@example.test"), "member");
    assert.equal(await addedRoleOf("fresh@example.test"), undefined);

    // Matching the signed lock role still succeeds; signing the new role first then permits updating added.role.
    assert.equal((await alice("POST", `/v1/workspaces/${ws}/members`, { role: "member", emails: ["dan@example.test"] })).status, 200);
    await lock.add("member", { sub: "pending:dan@example.test", email: "", role: "admin" });
    assert.equal((await alice("POST", `/v1/workspaces/${ws}/members`, { role: "admin", emails: ["dan@example.test"] })).status, 200);
    assert.equal(await addedRoleOf("dan@example.test"), "admin");

    // Brand-new emails absent from the lock can still be added as admin so the client can sign them next.
    assert.equal((await alice("POST", `/v1/workspaces/${ws}/members`, { role: "admin", emails: ["newcomer@example.test"] })).status, 200);
    assert.equal(await addedRoleOf("newcomer@example.test"), "admin");

    // Bob leaves by himself while still held in the linear lock as a member.
    assert.equal((await bob.as("DELETE", `/v1/workspaces/${ws}/members/${bob.sub}`)).status, 200);
    assert.equal(await roleOf(alice, ws, bob.sub), undefined);

    // Re-adding Bob or letting Bob accept an invitation at a role the lock does not sign is refused.
    assert.deepEqual(
      await said(await alice("POST", `/v1/workspaces/${ws}/members`, { role: "admin", emails: ["bob@example.test"] })),
      [409, "lock_role_required"],
    );
    assert.equal(await roleOf(alice, ws, bob.sub), undefined);

    const adminLink = (await (await alice("POST", `/v1/workspaces/${ws}/invitations`, { role: "admin" })).json()) as any;
    const adminDirect = (await (await alice("POST", `/v1/workspaces/${ws}/invitations`, { role: "admin", email: "bob@example.test" })).json()) as any;
    assert.deepEqual(await said(await bob.as("POST", "/v1/invitations/accept", { token: adminLink.token })), [409, "lock_role_required"]);
    assert.deepEqual(await said(await bob.as("POST", `/v1/invitations/${adminDirect.id}/accept`)), [409, "lock_role_required"]);
    assert.equal(await roleOf(alice, ws, bob.sub), undefined);
    assert.equal((await bob.as("POST", "/v1/invitations/preview", { token: adminLink.token })).status, 200);
    assert.equal((await bob.as("POST", "/v1/invitations/preview", { token: adminDirect.token })).status, 200);

    // Accepting or re-adding at the signed lock role succeeds; signing admin first also allows rejoining as admin.
    assert.equal((await alice("POST", `/v1/workspaces/${ws}/members`, { role: "member", emails: ["bob@example.test"] })).status, 200);
    assert.equal(await roleOf(alice, ws, bob.sub), "member");
    assert.equal((await bob.as("DELETE", `/v1/workspaces/${ws}/members/${bob.sub}`)).status, 200);
    await lock.add("member", { sub: bob.sub, email: "bob@example.test", role: "admin" });
    assert.equal((await bob.as("POST", "/v1/invitations/accept", { token: adminLink.token })).status, 200);
    assert.equal(await roleOf(alice, ws, bob.sub), "admin");
  } finally {
    await h.close();
  }
});
