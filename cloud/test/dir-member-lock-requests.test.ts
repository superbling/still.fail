import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { DirectoryLocks } from "../src/directory/locks.ts";
import { initSchema } from "../src/directory/schema.ts";
import type { Env } from "../src/env.ts";
import type { AccountEvent } from "../src/types.ts";
import { harness } from "./harness.ts";
import { signer } from "./lock-signer.ts";

type Harness = Awaited<ReturnType<typeof harness>>;

async function listen(h: Harness, token: string) {
  const response = await h.fetch("/v1/events", {
    headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${token}` },
  });
  assert.equal(response.status, 101);
  const ws = response.webSocket!;
  ws.accept();
  const got: AccountEvent[] = [];
  ws.addEventListener("message", (event) => {
    if (event.data !== "pong") got.push(JSON.parse(event.data as string) as AccountEvent);
  });
  return {
    async take(): Promise<AccountEvent[]> {
      await h.heard(ws);
      return got.splice(0);
    },
    close() {
      ws.close();
    },
  };
}

test("removeMember deletes pending lock requests, rejects readyLockRequest, and notifies open clients", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const bobTokens = await h.login("bob");
    const alice = h.as(aliceTokens);
    const bob = h.as(bobTokens);
    const w = ((await (await alice("POST", "/v1/workspaces", { name: "SafeTeam" })).json()) as { id: string }).id;
    assert.equal((await alice("POST", `/v1/workspaces/${w}/members`, { role: "member", emails: ["bob@example.test"] })).status, 200);

    // Enable safe mode with Alice as the lock owner while Bob is a newcomer requesting device confirmation.
    const genesis = await signer(aliceTokens.subject).genesis(w);
    assert.equal((await alice("POST", `/v1/workspaces/${w}/lock`, { entries: [genesis] })).status, 200);

    const base = "ab".repeat(32);
    assert.equal((await bob("POST", `/v1/workspaces/${w}/lock/requests`, { base, kind: "app", label: "Bob Mac" })).status, 200);
    assert.equal(((await (await alice("GET", `/v1/workspaces/${w}`)).json()) as { lock_requests: number }).lock_requests, 1);
    assert.deepEqual(
      (((await (await alice("GET", `/v1/workspaces/${w}/lock/requests`)).json()) as { requests: { base: string }[] }).requests).map((r) => r.base),
      [base],
    );

    const onAlice = await listen(h, aliceTokens.access_token);
    await onAlice.take();

    assert.equal((await alice("DELETE", `/v1/workspaces/${w}/members/${bobTokens.subject}`)).status, 200);
    const events = await onAlice.take();
    assert.ok(
      events.some((ev) => ev.type === "workspace" && ev.id === w && "requests" in ev && ev.requests === true),
      `expected requests refresh event, got ${JSON.stringify(events)}`,
    );
    assert.equal(((await (await alice("GET", `/v1/workspaces/${w}`)).json()) as { lock_requests: number }).lock_requests, 0);
    assert.deepEqual(
      ((await (await alice("GET", `/v1/workspaces/${w}/lock/requests`)).json()) as { requests: unknown[] }).requests,
      [],
    );
    const ready = await alice("POST", `/v1/workspaces/${w}/lock/requests/${base}/ready`);
    assert.equal(ready.status, 404);
    assert.equal(((await ready.json()) as { error: string }).error, "request_not_found");
    onAlice.close();
  } finally {
    await h.close();
  }
});

test("deleteAccount notifies workspaces whose pending lock requests or invitations are removed", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const bobTokens = await h.login("bob");
    const alice = h.as(aliceTokens);
    const bob = h.as(bobTokens);
    const w1 = ((await (await alice("POST", "/v1/workspaces", { name: "Shared" })).json()) as { id: string }).id;
    const w2 = ((await (await alice("POST", "/v1/workspaces", { name: "Invited" })).json()) as { id: string }).id;
    assert.equal((await alice("POST", `/v1/workspaces/${w1}/members`, { role: "member", emails: ["bob@example.test"] })).status, 200);
    assert.equal((await alice("POST", `/v1/workspaces/${w2}/invitations`, { role: "member", email: "bob@example.test" })).status, 200);

    const base = "cd".repeat(32);
    assert.equal((await bob("POST", `/v1/workspaces/${w1}/lock/requests`, { base, kind: "web", label: "Chrome" })).status, 200);

    const onAlice = await listen(h, aliceTokens.access_token);
    await onAlice.take();

    assert.equal((await bob("DELETE", "/v1/me")).status, 200);
    const events = await onAlice.take();
    assert.ok(
      events.some((ev) => ev.type === "workspace" && ev.id === w1 && "requests" in ev && ev.requests === true),
      `expected requests refresh event for ${w1}, got ${JSON.stringify(events)}`,
    );
    assert.ok(
      events.some((ev) => ev.type === "workspace" && ev.id === w2),
      `expected workspace update event for ${w2}, got ${JSON.stringify(events)}`,
    );
    assert.equal(((await (await alice("GET", `/v1/workspaces/${w1}`)).json()) as { lock_requests: number }).lock_requests, 0);
    assert.deepEqual(((await (await alice("GET", `/v1/workspaces/${w2}`)).json()) as { invitations: unknown[] }).invitations, []);
    onAlice.close();
  } finally {
    await h.close();
  }
});

test("deleteAccount sweeps pending, added, invitations, and mail retries for uppercase non-ASCII emails", async (t: TestContext) => {
  const h = await harness({ mail: () => false });
  t.after(() => h.close());
  const aliceTokens = await h.login("alice");
  const alice = h.as(aliceTokens);

  const flow = await h.begin("sub-omer");
  h.codes.get(flow.googleCode)!.claims = { email: "Ömer@example.test" };
  const exchanged = await h.exchange(flow, (await h.complete(flow)).code);
  assert.equal(exchanged.status, 200);
  const omerTokens = (await exchanged.json()) as typeof aliceTokens;
  assert.equal(omerTokens.email, "Ömer@example.test");
  const omer = h.as(omerTokens);

  const w1 = ((await (await alice("POST", "/v1/workspaces", { name: "Shared" })).json()) as { id: string }).id;
  const w2 = ((await (await alice("POST", "/v1/workspaces", { name: "Invited" })).json()) as { id: string }).id;
  const w3 = ((await (await alice("POST", "/v1/workspaces", { name: "Added" })).json()) as { id: string }).id;
  const wOther = ((await (await alice("POST", "/v1/workspaces", { name: "Unrelated" })).json()) as { id: string }).id;
  assert.equal((await alice("POST", `/v1/workspaces/${w1}/members`, { role: "member", emails: ["ömer@example.test"] })).status, 200);
  assert.equal((await alice("POST", `/v1/workspaces/${w2}/invitations`, { role: "member", email: "ömer@example.test" })).status, 200);
  assert.equal((await alice("POST", `/v1/workspaces/${wOther}/invitations`, { role: "member", email: "other@example.test" })).status, 200);

  const dir = await h.object("DIRECTORY", "primary");
  await dir.sqlRun("INSERT INTO pending (email, beta, may_create, added_by, added_at) VALUES (?, 1, 1, 'admin', ?)", "ömer@example.test", h.now());
  await dir.sqlRun("INSERT INTO added (workspace, email, role, added_by, added_at) VALUES (?, ?, 'member', ?, ?)", w3, "ömer@example.test", aliceTokens.subject, h.now());
  assert.equal((await dir.sqlRows("SELECT email FROM added_mail_retries WHERE workspace = ? AND email = ?", w1, "ömer@example.test")).length, 1);

  const onAlice = await listen(h, aliceTokens.access_token);
  t.after(() => onAlice.close());
  await onAlice.take();

  assert.equal((await omer("DELETE", "/v1/me")).status, 200);
  const events = await onAlice.take();
  const wsEventIds = [...new Set(events.filter((ev) => ev.type === "workspace").map((ev) => ev.id))].sort();

  assert.deepEqual(await dir.sqlRows("SELECT email FROM pending WHERE email = ?", "ömer@example.test"), []);
  assert.deepEqual(await dir.sqlRows("SELECT workspace FROM added WHERE email = ?", "ömer@example.test"), []);
  assert.deepEqual(await dir.sqlRows("SELECT workspace FROM invitations WHERE email = ?", "ömer@example.test"), []);
  assert.deepEqual(await dir.sqlRows("SELECT workspace FROM added_mail_retries WHERE email = ?", "ömer@example.test"), []);
  assert.deepEqual(((await (await alice("GET", `/v1/workspaces/${w2}`)).json()) as { invitations: unknown[] }).invitations, []);
  assert.deepEqual(((await (await alice("GET", `/v1/workspaces/${w3}`)).json()) as { added: unknown[] }).added, []);
  assert.equal(((await (await alice("GET", `/v1/workspaces/${wOther}`)).json()) as { invitations: unknown[] }).invitations.length, 1);
  assert.deepEqual(wsEventIds, [w1, w2, w3].sort(), `expected updates only for w1/w2/w3, got ${JSON.stringify(events)}`);
});

test("deleteAccount preserves surrounding whitespace semantics for OIDC emails", async (t: TestContext) => {
  const h = await harness();
  t.after(() => h.close());
  const aliceTokens = await h.login("alice");
  const alice = h.as(aliceTokens);

  const flowAlex = await h.begin("sub-alex-ws");
  h.codes.get(flowAlex.googleCode)!.claims = { email: " ALEX@sso.example.test " };
  const alexTokens = (await (await h.exchange(flowAlex, (await h.complete(flowAlex)).code)).json()) as typeof aliceTokens;
  assert.equal(alexTokens.email, " ALEX@sso.example.test ");

  const flowLinWs = await h.begin("sub-lin-ws");
  h.codes.get(flowLinWs.googleCode)!.claims = { email: " LIN@sso.example.test " };
  const linWsTokens = (await (await h.exchange(flowLinWs, (await h.complete(flowLinWs)).code)).json()) as typeof aliceTokens;

  const flowLinClean = await h.begin("sub-lin-clean");
  h.codes.get(flowLinClean.googleCode)!.claims = { email: "lin@sso.example.test" };
  const linCleanTokens = (await (await h.exchange(flowLinClean, (await h.complete(flowLinClean)).code)).json()) as typeof aliceTokens;

  const wAlex = ((await (await alice("POST", "/v1/workspaces", { name: "AlexSpace" })).json()) as { id: string }).id;
  const wLin = ((await (await alice("POST", "/v1/workspaces", { name: "LinSpace" })).json()) as { id: string }).id;
  assert.equal((await alice("POST", `/v1/workspaces/${wLin}/invitations`, { role: "member", email: "lin@sso.example.test" })).status, 200);

  const dir = await h.object("DIRECTORY", "primary");
  await dir.sqlRun("INSERT INTO added (workspace, email, role, added_by, added_at) VALUES (?, ?, 'member', ?, ?)", wAlex, " alex@sso.example.test ", aliceTokens.subject, h.now());

  const onAlice = await listen(h, aliceTokens.access_token);
  t.after(() => onAlice.close());
  await onAlice.take();

  // Case 1: deleting " ALEX@sso.example.test " removes its own whitespace-padded added row and notifies wAlex.
  assert.equal((await h.as(alexTokens)("DELETE", "/v1/me")).status, 200);
  const alexEvents = await onAlice.take();
  assert.deepEqual(await dir.sqlRows("SELECT workspace FROM added WHERE email = ?", " alex@sso.example.test "), []);
  assert.ok(alexEvents.some((ev) => ev.type === "workspace" && ev.id === wAlex), `expected wAlex update, got ${JSON.stringify(alexEvents)}`);

  // Case 2: deleting " LIN@sso.example.test " must NOT delete surviving "lin@sso.example.test"'s invitation.
  assert.equal((await h.as(linWsTokens)("DELETE", "/v1/me")).status, 200);
  assert.equal((await dir.sqlRows("SELECT workspace FROM invitations WHERE email = ?", "lin@sso.example.test")).length, 1);
  assert.equal(((await (await alice("GET", `/v1/workspaces/${wLin}`)).json()) as { invitations: unknown[] }).invitations.length, 1);
  const linMe = await h.as(linCleanTokens)("GET", "/v1/me");
  assert.equal(linMe.status, 200);
});

test("deleteAccount preserves shared email-keyed rows and mail retries when another account holds the same email_lower", async (t: TestContext) => {
  const h = await harness({ mail: () => false });
  t.after(() => h.close());
  const aliceTokens = await h.login("alice");
  const alice = h.as(aliceTokens);

  const flow1 = await h.begin("sub-omer-keep");
  h.codes.get(flow1.googleCode)!.claims = { email: "ömer@example.test" };
  const keepTokens = (await (await h.exchange(flow1, (await h.complete(flow1)).code)).json()) as typeof aliceTokens;

  // Sign in a distinct second OIDC account first, then update its email on re-login to share email_lower with keep.
  const flow2Init = await h.begin("sub-omer-drop");
  h.codes.get(flow2Init.googleCode)!.claims = { email: "drop-initial@example.test" };
  const dropInit = (await (await h.exchange(flow2Init, (await h.complete(flow2Init)).code)).json()) as typeof aliceTokens;
  const flow2 = await h.begin("sub-omer-drop");
  h.codes.get(flow2.googleCode)!.claims = { email: "Ömer@example.test" };
  const dropTokens = (await (await h.exchange(flow2, (await h.complete(flow2)).code)).json()) as typeof aliceTokens;
  assert.notEqual(keepTokens.subject, dropTokens.subject);
  assert.equal(dropTokens.subject, dropInit.subject);
  assert.equal(dropTokens.email, "Ömer@example.test");

  const wOnlyDrop = ((await (await alice("POST", "/v1/workspaces", { name: "OnlyDrop" })).json()) as { id: string }).id;
  const wKeepMember = ((await (await alice("POST", "/v1/workspaces", { name: "KeepMember" })).json()) as { id: string }).id;
  const wInvite = ((await (await alice("POST", "/v1/workspaces", { name: "InviteKeep" })).json()) as { id: string }).id;
  const wAdded = ((await (await alice("POST", "/v1/workspaces", { name: "AddedKeep" })).json()) as { id: string }).id;

  const dir = await h.object("DIRECTORY", "primary");
  // Place drop in wOnlyDrop and keep in wKeepMember so each has its own mail retry.
  await dir.sqlRun("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, 'member', ?)", wOnlyDrop, dropTokens.subject, h.now());
  await dir.sqlRun("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, 'member', ?)", wKeepMember, keepTokens.subject, h.now());
  await dir.sqlRun("INSERT INTO added_mail_retries (workspace, email) VALUES (?, ?)", wOnlyDrop, "ömer@example.test");
  await dir.sqlRun("INSERT INTO added_mail_retries (workspace, email) VALUES (?, ?)", wKeepMember, "ömer@example.test");
  await dir.sqlRun("INSERT INTO pending (email, beta, may_create, added_by, added_at) VALUES (?, 1, 1, 'admin', ?)", "ömer@example.test", h.now());
  await dir.sqlRun("INSERT INTO added (workspace, email, role, added_by, added_at) VALUES (?, ?, 'member', ?, ?)", wAdded, "ömer@example.test", aliceTokens.subject, h.now());
  assert.equal((await alice("POST", `/v1/workspaces/${wInvite}/invitations`, { role: "member", email: "ömer@example.test" })).status, 200);

  const onAlice = await listen(h, aliceTokens.access_token);
  t.after(() => onAlice.close());
  await onAlice.take();

  assert.equal((await h.as(dropTokens)("DELETE", "/v1/me")).status, 200);
  const events = await onAlice.take();
  const wsEventIds = [...new Set(events.filter((ev) => ev.type === "workspace").map((ev) => ev.id))].sort();

  // Surviving account's shared email-keyed rows and wKeepMember mail retry must stay intact.
  assert.equal((await dir.sqlRows("SELECT email FROM pending WHERE email = ?", "ömer@example.test")).length, 1);
  assert.equal((await dir.sqlRows("SELECT workspace FROM added WHERE workspace = ? AND email = ?", wAdded, "ömer@example.test")).length, 1);
  assert.equal((await dir.sqlRows("SELECT workspace FROM invitations WHERE workspace = ? AND email = ?", wInvite, "ömer@example.test")).length, 1);
  assert.equal((await dir.sqlRows("SELECT workspace FROM added_mail_retries WHERE workspace = ? AND email = ?", wKeepMember, "ömer@example.test")).length, 1);
  // wOnlyDrop had only the deleted account as recipient, so its mail retry is pruned.
  assert.deepEqual(await dir.sqlRows("SELECT workspace FROM added_mail_retries WHERE workspace = ? AND email = ?", wOnlyDrop, "ömer@example.test"), []);
  // Only wOnlyDrop (where drop was a member) should receive a workspace update; wInvite and wAdded stay untouched.
  assert.deepEqual(wsEventIds, [wOnlyDrop], `expected update only for wOnlyDrop, got ${JSON.stringify(events)}`);
});

test("DirectoryLocks ignores orphaned lock_requests rows belonging to non-members", async (t: TestContext) => {
  const now = 1_900_000_000;
  t.mock.timers.enable({ apis: ["Date"], now: now * 1000 });
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const storage = {
    sql: {
      exec(query: string, ...args: SQLInputValue[]) {
        if (!args.length && !/^\s*(SELECT|PRAGMA)\b/i.test(query)) {
          sqlite.exec(query);
          return { toArray: () => [] };
        }
        const rows = sqlite.prepare(query).all(...args);
        return { toArray: () => rows };
      },
    },
    transactionSync<T>(fn: () => T): T {
      sqlite.exec("BEGIN");
      try {
        const result = fn();
        sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const db = new DirectoryDb({ storage } as unknown as DurableObjectState, {} as Env);
  initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });
  const ws = "01J00000000000000000000002";
  const owner = "sub-owner";
  const member = "sub-member";
  const ghost = "sub-ghost";
  db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES (?, 'Team', ?, ?)", ws, owner, now);
  db.run("INSERT INTO users (sub, email, name, picture, created_at) VALUES (?, 'owner@example.test', 'Owner', '', ?)", owner, now);
  db.run("INSERT INTO users (sub, email, name, picture, created_at) VALUES (?, 'member@example.test', 'Member', '', ?)", member, now);
  db.run("INSERT INTO users (sub, email, name, picture, created_at) VALUES (?, 'ghost@example.test', 'Ghost', '', ?)", ghost, now);
  db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, 'owner', ?)", ws, owner, now);
  db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, 'member', ?)", ws, member, now);

  const memberBase = "11".repeat(32);
  const ghostBase = "22".repeat(32);
  const reqBody = JSON.stringify({ kind: "app", label: "Phone", sign_key: null, endpoints: [] });
  db.run("INSERT INTO lock_requests (workspace, base, sub, request, created_at) VALUES (?, ?, ?, ?, ?)", ws, memberBase, member, reqBody, now);
  db.run("INSERT INTO lock_requests (workspace, base, sub, request, created_at) VALUES (?, ?, ?, ?, ?)", ws, ghostBase, ghost, reqBody, now);

  const locks = new DirectoryLocks(db, { changed() { return null; } } as unknown as DirectoryHost, new Set());
  assert.equal(locks.lockRequestCount(ws, owner, "owner"), 1);
  const listed = await locks.lockRequests(owner, ws);
  assert.deepEqual(listed.requests.map((r) => r.base), [memberBase]);
  assert.throws(() => locks.readyLockRequest(owner, ws, ghostBase), /request_not_found/);
});
