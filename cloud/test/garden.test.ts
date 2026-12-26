// A workspace's Monoid Garden binding against a stand-in Garden service: device auth start/finish,
// pending/denied/expired/initiator checks, disconnect with best-effort token revocation,
// member visibility without leaking secrets, full-station vs rig/oneway state frames, and workspace deletion.
import test from "node:test";
import assert from "node:assert/strict";
import { gardenOrigin, MONOID_REQUESTED_ACCESS } from "../src/garden.ts";
import { harness, type OutboundRequest } from "./harness.ts";
import { signer } from "./lock-signer.ts";
import { connect, enroll, stationKey } from "./fixture.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
const GARDEN = "https://monoid.garden";
const TOKEN_1 = "mg_tok_example_secret_1";
const TOKEN_2 = "mg_tok_example_secret_2";

type Call = { method: string; path: string; auth?: string; body: string };

function fakeGarden() {
  const calls: Call[] = [];
  const state = {
    startStatus: 200,
    startBody: {
      device_code: "dev_code_1",
      user_code: "ABCD-1234",
      verification_uri_complete: `${GARDEN}/device?user_code=ABCD-1234`,
      expires_in: 600,
      requested_access: MONOID_REQUESTED_ACCESS.map((g) => ({
        scope_kind: g.scope_kind,
        permissions: g.permissions.map((p) => (p.ref ? { action: p.action, ref: p.ref } : { action: p.action })),
        optional: Boolean(g.optional),
      })),
    } as Record<string, unknown>,
    tokenStatus: 200,
    tokenBody: {
      access_token: TOKEN_1,
      tenant_id: "ten_1",
      tenant_slug: "acme",
      principal_id: "prn_1",
      handle: "monoid-bot",
      token_id: "tok_id_1",
      granted_access: [
        {
          scope: { kind: "workspace" },
          permissions: [{ action: "chat.create" }],
        },
      ],
    } as Record<string, unknown>,
    revokeStatus: 204,
    onStart: null as ((request: OutboundRequest) => Promise<void> | void) | null,
    onToken: null as ((request: OutboundRequest) => Promise<void> | void) | null,
  };
  const respond = async (request: OutboundRequest) => {
    const url = new URL(request.url);
    const body = new TextDecoder().decode(request.body);
    calls.push({ method: request.method, path: url.pathname + url.search, auth: request.headers.authorization, body });
    const json = (status: number, value: unknown) => ({
      status,
      body: JSON.stringify(value),
      headers: { "content-type": "application/json" },
    });
    if (request.method === "POST" && url.pathname === "/api/v1/auth/device/start") {
      if (state.onStart) await state.onStart(request);
      if (state.startStatus >= 300 && state.startStatus < 400) {
        return { status: state.startStatus, headers: { location: "https://evil.example/redirect" } };
      }
      return json(state.startStatus, state.startBody);
    }
    if (request.method === "POST" && url.pathname === "/api/v1/auth/device/token") {
      if (state.onToken) await state.onToken(request);
      return json(state.tokenStatus, state.tokenBody);
    }
    if (request.method === "DELETE" && url.pathname.startsWith("/api/v1/tokens/")) {
      return { status: state.revokeStatus };
    }
    return json(404, { error: "not_found" });
  };
  return { calls, state, respond };
}

async function enrollAndConnectStation(h: Harness, owner: ReturnType<Harness["as"]>, ws: string, rig = false) {
  const enrollPath = rig ? `/v1/workspaces/${ws}/rigs/enrollments` : `/v1/workspaces/${ws}/enrollments`;
  const enrolled = await owner("POST", enrollPath, { name: rig ? "Rig 1" : "Station 1" });
  assert.equal(enrolled.status, 200);
  const { token } = (await enrolled.json()) as { token: string };
  const key = await stationKey();
  const r = await enroll(h, key, token, { rig });
  assert.equal(r.status, 200);
  const readState = await connect(h, key);
  return { id: key.id, readState };
}

test("gardenOrigin strictly normalizes https and loopback http origins", () => {
  assert.equal(gardenOrigin({}), "https://monoid.garden");
  assert.equal(gardenOrigin({ GARDEN_ORIGIN: "https://garden.example.test/" }), "https://garden.example.test");
  assert.equal(gardenOrigin({ GARDEN_ORIGIN: "http://127.0.0.1:8787" }), "http://127.0.0.1:8787");
  assert.equal(gardenOrigin({ GARDEN_ORIGIN: "http://localhost:9000/" }), "http://localhost:9000");
  assert.throws(() => gardenOrigin({ GARDEN_ORIGIN: "http://garden.example.test" }));
  assert.throws(() => gardenOrigin({ GARDEN_ORIGIN: "https://garden.example.test/subpath" }));
  assert.throws(() => gardenOrigin({ GARDEN_ORIGIN: "https://user:pass@garden.example.test" }));
  assert.throws(() => gardenOrigin({ GARDEN_ORIGIN: "https://garden.example.test?a=1" }));
  assert.throws(() => gardenOrigin({ GARDEN_ORIGIN: "https://garden.example.test#frag" }));
});

test("Garden connect, finish, pending/denied/expired/initiator checks, disconnect, and visibility", async (t) => {
  const garden = fakeGarden();
  const h = await harness({ garden: { respond: garden.respond } });
  t.after(() => h.close());

  const owner = h.as(await h.login("alice"));
  const admin = h.as(await h.login("carol"));
  const member = h.as(await h.login("bob"));
  const ws = ((await (await owner("POST", "/v1/workspaces", { name: "Example" })).json()) as { id: string }).id;
  assert.equal((await owner("POST", `/v1/workspaces/${ws}/members`, { emails: ["carol@example.test"], role: "admin" })).status, 200);
  assert.equal((await owner("POST", `/v1/workspaces/${ws}/members`, { emails: ["bob@example.test"], role: "member" })).status, 200);
  const root = `/v1/workspaces/${ws}`;

  // Regular member cannot connect, finish, or disconnect.
  assert.equal((await member("POST", `${root}/garden/connect`)).status, 403);
  assert.equal((await member("POST", `${root}/garden/finish`)).status, 403);
  assert.equal((await member("DELETE", `${root}/garden`)).status, 403);

  // Finish before connect fails 409 garden_not_started.
  const notStarted = await owner("POST", `${root}/garden/finish`);
  assert.equal(notStarted.status, 409);
  assert.equal(((await notStarted.json()) as { error: string }).error, "garden_not_started");

  // Redirect or mismatched verification_uri_complete origin is rejected with 502.
  garden.state.startStatus = 302;
  assert.equal((await owner("POST", `${root}/garden/connect`)).status, 502);
  garden.state.startStatus = 200;
  garden.state.startBody.verification_uri_complete = "https://phish.example/device?user_code=ABCD-1234";
  assert.equal((await owner("POST", `${root}/garden/connect`)).status, 502);
  garden.state.startBody.verification_uri_complete = `${GARDEN}/device?user_code=ABCD-1234`;

  // Start device auth.
  const started = await owner("POST", `${root}/garden/connect`);
  assert.equal(started.status, 200);
  const startedJson = (await started.json()) as { origin: string; user_code: string; verification_uri_complete: string; expires_at: number };
  assert.equal(startedJson.origin, GARDEN);
  assert.equal(startedJson.user_code, "ABCD-1234");
  assert.equal(startedJson.verification_uri_complete, `${GARDEN}/device?user_code=ABCD-1234`);
  assert.equal(startedJson.expires_at, h.now() + 600);
  const startCall = garden.calls.at(-1)!;
  assert.deepEqual(JSON.parse(startCall.body), {
    client_name: "Monoid · Example",
    runtime: "monoid",
    requested_access: MONOID_REQUESTED_ACCESS,
  });

  // Another manager cannot finish someone else's grant.
  assert.equal((await admin("POST", `${root}/garden/finish`)).status, 403);

  // authorization_pending & slow_down return 202 and preserve grant.
  garden.state.tokenStatus = 400;
  garden.state.tokenBody = { error: "authorization_pending" };
  const pend1 = await owner("POST", `${root}/garden/finish`);
  assert.equal(pend1.status, 202);
  assert.deepEqual(await pend1.json(), { status: "pending" });

  garden.state.tokenBody = { error: "slow_down" };
  const pend2 = await owner("POST", `${root}/garden/finish`);
  assert.equal(pend2.status, 202);
  assert.deepEqual(await pend2.json(), { status: "pending", reason: "slow_down" });

  // Upstream 5xx returns 502 garden_unavailable without dropping the grant.
  garden.state.tokenStatus = 500;
  garden.state.tokenBody = { error: "boom" };
  const unavail = await owner("POST", `${root}/garden/finish`);
  assert.equal(unavail.status, 502);
  assert.equal(((await unavail.json()) as { error: string }).error, "garden_unavailable");

  // access_denied clears the grant and returns 409 garden_denied.
  garden.state.tokenStatus = 400;
  garden.state.tokenBody = { error: "access_denied" };
  const denied = await owner("POST", `${root}/garden/finish`);
  assert.equal(denied.status, 409);
  assert.equal(((await denied.json()) as { error: string }).error, "garden_denied");
  assert.equal((await owner("POST", `${root}/garden/finish`)).status, 409);

  // expired_token returns 409 garden_expired without deleting an in-flight grant.
  assert.equal((await owner("POST", `${root}/garden/connect`)).status, 200);
  garden.state.tokenStatus = 400;
  garden.state.tokenBody = { error: "expired_token" };
  const expired = await owner("POST", `${root}/garden/finish`);
  assert.equal(expired.status, 409);
  assert.equal(((await expired.json()) as { error: string }).error, "garden_expired");

  // Full station & rig connect before approval so we verify live push.
  const full = await enrollAndConnectStation(h, owner, ws, false);
  const rig = await enrollAndConnectStation(h, owner, ws, true);
  const initialFull = await full.readState();
  const initialRig = await rig.readState();
  assert.equal(initialFull.garden, undefined);
  assert.equal(initialRig.garden, undefined);

  // Approve connect!
  assert.equal((await owner("POST", `${root}/garden/connect`)).status, 200);
  garden.state.tokenStatus = 200;
  garden.state.tokenBody = {
    access_token: TOKEN_1,
    tenant_id: "ten_1",
    tenant_slug: "acme",
    principal_id: "prn_1",
    handle: "monoid-bot",
    token_id: "tok_id_1",
    granted_access: [
      {
        scope: { kind: "workspace" },
        permissions: [{ action: "chat.create" }],
      },
    ],
  };
  const finished = await owner("POST", `${root}/garden/finish`);
  assert.equal(finished.status, 200);
  const summary = { origin: GARDEN, tenant_slug: "acme", handle: "monoid-bot", updated_at: h.now() };
  assert.deepEqual(await finished.json(), { garden: summary });

  // Full station receives state frame with decrypted garden token; rig never receives garden.
  const updatedFull = await full.readState();
  assert.deepEqual(updatedFull.garden, {
    origin: GARDEN,
    tenant_slug: "acme",
    handle: "monoid-bot",
    token: TOKEN_1,
  });
  assert.equal((await rig.readState()).garden, undefined);

  // Both owner and regular member see summary on /v1/me and GET /v1/workspaces/:id, with zero secrets leaked.
  for (const who of [owner, member]) {
    const meJson = (await (await who("GET", "/v1/me")).json()) as { workspaces: Array<{ id: string; garden?: Record<string, unknown> }> };
    const wsSummary = meJson.workspaces.find((w) => w.id === ws)!;
    assert.deepEqual(wsSummary.garden, summary);
    assert.ok(!JSON.stringify(meJson).includes(TOKEN_1));
    assert.ok(!JSON.stringify(meJson).includes("tok_id_1"));

    const viewJson = (await (await who("GET", root)).json()) as { garden?: Record<string, unknown> };
    assert.deepEqual(viewJson.garden, summary);
    assert.ok(!JSON.stringify(viewJson).includes(TOKEN_1));
  }

  // Re-connect a rig: still never receives garden!
  const rig2 = await enrollAndConnectStation(h, owner, ws, true);
  const rig2State = await rig2.readState();
  assert.equal(rig2State.garden, undefined);

  // Re-connect over an existing binding revokes the previous token (P1-1) while returning only `{ garden }`.
  garden.state.revokeStatus = 204;
  assert.equal((await owner("POST", `${root}/garden/connect`)).status, 200);
  garden.state.tokenBody = {
    access_token: TOKEN_2,
    tenant_id: "ten_1",
    tenant_slug: "acme",
    principal_id: "prn_1",
    handle: "monoid-bot-2",
    token_id: "tok_id_2",
    granted_access: [
      {
        scope: { kind: "workspace" },
        permissions: [{ action: "chat.create" }],
      },
    ],
  };
  const reconnectRes = await owner("POST", `${root}/garden/finish`);
  assert.equal(reconnectRes.status, 200);
  const reconnectJson = (await reconnectRes.json()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(reconnectJson), ["garden"]);
  const reconnectRevoke = garden.calls.at(-1)!;
  assert.equal(reconnectRevoke.method, "DELETE");
  assert.equal(reconnectRevoke.path, "/api/v1/tokens/tok_id_1");
  assert.equal(reconnectRevoke.auth, `Bearer ${TOKEN_1}`);

  // Disconnect with upstream revoke success (revokes TOKEN_2).
  garden.state.revokeStatus = 204;
  const disc1 = await owner("DELETE", `${root}/garden`);
  assert.equal(disc1.status, 200);
  assert.deepEqual(await disc1.json(), { garden: null, revoked: true });
  const revokeCall = garden.calls.at(-1)!;
  assert.equal(revokeCall.method, "DELETE");
  assert.equal(revokeCall.path, "/api/v1/tokens/tok_id_2");
  assert.equal(revokeCall.auth, `Bearer ${TOKEN_2}`);

  const afterDiscFull = await full.readState();
  assert.equal(afterDiscFull.garden, undefined);
  const viewAfterDisc = (await (await owner("GET", root)).json()) as { garden?: unknown };
  assert.equal(viewAfterDisc.garden, undefined);

  // Re-connect then disconnect with upstream revoke failure: still disconnects cleanly with revoked: false.
  assert.equal((await owner("POST", `${root}/garden/connect`)).status, 200);
  garden.state.tokenBody = {
    access_token: TOKEN_2,
    tenant_id: "ten_1",
    tenant_slug: "acme",
    principal_id: "prn_1",
    handle: "monoid-bot-2",
    token_id: "tok_id_2",
    granted_access: [
      {
        scope: { kind: "workspace" },
        permissions: [{ action: "chat.create" }],
      },
    ],
  };
  assert.equal((await owner("POST", `${root}/garden/finish`)).status, 200);
  garden.state.revokeStatus = 500;
  const disc2 = await owner("DELETE", `${root}/garden`);
  assert.equal(disc2.status, 200);
  assert.deepEqual(await disc2.json(), { garden: null, revoked: false });

  // Workspace deletion cleans up workspace_garden and garden_grants.
  assert.equal((await owner("POST", `${root}/garden/connect`)).status, 200);
  assert.equal((await owner("POST", `${root}/garden/finish`)).status, 200);
  assert.equal((await owner("DELETE", root)).status, 200);
  const gone = await owner("GET", root);
  assert.equal(gone.status, 404);
});

test("Safe-mode locked workspace omits garden for excluded stations and delivers once admitted, and truncates long CJK client_name to <=128 UTF-8 bytes", async () => {
  const garden = fakeGarden();
  const h = await harness({ garden: { origin: GARDEN, respond: garden.respond } });
  try {
    const ownerTok = await h.login("lockowner");
    const owner = h.as(ownerTok);
    const longCjk = "超长中文工作区名称".repeat(6); // 48 chars (<= 64 char workspace limit), 144 UTF-8 bytes (> 128 B cap)
    const wsRes = await owner("POST", "/v1/workspaces", { name: longCjk });
    assert.equal(wsRes.status, 200);
    const ws = ((await wsRes.json()) as { id: string }).id;

    // Enable workspace lock without admitting the station yet.
    const lockSigner = signer(ownerTok.subject);
    const g = await lockSigner.genesis(ws);
    assert.equal((await owner("POST", `/v1/workspaces/${ws}/lock`, { entries: [g], cas: true })).status, 200);

    const full = await enrollAndConnectStation(h, owner, ws, false);
    assert.equal((await owner("POST", `/v1/workspaces/${ws}/garden/connect`)).status, 200);
    const startPayload = JSON.parse(garden.calls.at(-1)!.body) as { client_name: string };
    assert.ok(startPayload.client_name.startsWith("Monoid · "));
    assert.ok(new TextEncoder().encode(startPayload.client_name).byteLength <= 128);
    assert.ok(!startPayload.client_name.includes("\uFFFD"));

    garden.state.tokenStatus = 200;
    garden.state.tokenBody = {
      access_token: TOKEN_1,
      tenant_id: "ten_lock",
      tenant_slug: "locked-ws",
      principal_id: "prn_lock",
      handle: "lock-bot",
      token_id: "tok_lock_1",
      granted_access: [
        {
          scope: { kind: "workspace" },
          permissions: [{ action: "chat.create" }],
        },
      ],
    };
    assert.equal((await owner("POST", `/v1/workspaces/${ws}/garden/finish`)).status, 200);

    // Excluded station must NOT receive garden token.
    const excludedFrame = await full.readState();
    assert.equal(excludedFrame.membership_excluded, true);
    assert.equal(excludedFrame.garden, undefined);
    assert.ok(!JSON.stringify(excludedFrame).includes(TOKEN_1));

    // Admit station onto the workspace lock chain -> now receives garden token.
    const admit = await lockSigner.entry(ws, g, "station", { key: full.id, name: "Station 1" });
    assert.equal((await owner("POST", `/v1/workspaces/${ws}/lock`, { entries: [admit], cas: true })).status, 200);
    const admittedFrame = await full.readState();
    assert.equal(admittedFrame.membership_excluded, undefined);
    assert.deepEqual(admittedFrame.garden, {
      origin: GARDEN,
      tenant_slug: "locked-ws",
      handle: "lock-bot",
      token: TOKEN_1,
    });
  } finally {
    await h.close();
  }
});

test("Garden device access: upgrade check, missing required grant revokes without overwriting, and stale begin/finish never clobber newer grants or bindings", async (t) => {
  const garden = fakeGarden();
  const h = await harness({ garden: { respond: garden.respond } });
  t.after(() => h.close());

  const owner = h.as(await h.login("alice"));
  const admin = h.as(await h.login("carol"));
  const ws = ((await (await owner("POST", "/v1/workspaces", { name: "AccessTest" })).json()) as { id: string }).id;
  assert.equal((await owner("POST", `/v1/workspaces/${ws}/members`, { emails: ["carol@example.test"], role: "admin" })).status, 200);
  const root = `/v1/workspaces/${ws}`;

  // 1. Legacy Garden server omitting requested_access -> 409 garden_upgrade_required, no grant stored.
  const savedEcho = garden.state.startBody.requested_access;
  delete garden.state.startBody.requested_access;
  const legacyRes = await owner("POST", `${root}/garden/connect`);
  assert.equal(legacyRes.status, 409);
  assert.equal(((await legacyRes.json()) as { error: string }).error, "garden_upgrade_required");
  assert.equal((await owner("POST", `${root}/garden/finish`)).status, 409);

  // Mismatched requested_access echo -> 409 garden_upgrade_required.
  garden.state.startBody.requested_access = [{ scope_kind: "workspace", permissions: [{ action: "chat.create" }] }];
  const mismatchRes = await owner("POST", `${root}/garden/connect`);
  assert.equal(mismatchRes.status, 409);
  assert.equal(((await mismatchRes.json()) as { error: string }).error, "garden_upgrade_required");

  // Echo omitting `optional: false` on required group is normalized and accepted.
  garden.state.startBody.requested_access = MONOID_REQUESTED_ACCESS.map((g) =>
    g.optional
      ? { scope_kind: g.scope_kind, permissions: g.permissions, optional: true }
      : { scope_kind: g.scope_kind, permissions: g.permissions },
  );
  assert.equal((await owner("POST", `${root}/garden/connect`)).status, 200);
  garden.state.startBody.requested_access = savedEcho;

  // Establish an initial valid binding (TOKEN_1).
  assert.equal((await owner("POST", `${root}/garden/finish`)).status, 200);
  const bound1 = (await (await owner("GET", root)).json()) as { garden?: { handle: string } };
  assert.equal(bound1.garden?.handle, "monoid-bot");

  // 2. Reconnect where Garden omits required workspace chat.create in granted_access -> 409 garden_access_missing,
  //    existing binding is preserved, and the newly issued unstored token is best-effort revoked.
  assert.equal((await owner("POST", `${root}/garden/connect`)).status, 200);
  garden.state.tokenBody = {
    access_token: TOKEN_2,
    tenant_id: "ten_1",
    tenant_slug: "acme",
    principal_id: "prn_2",
    handle: "wrong-bot",
    token_id: "tok_unscoped",
    granted_access: [
      { scope: { kind: "repo", repo_id: "r1" }, permissions: [{ action: "repo.read" }] },
    ],
  };
  const missingRes = await owner("POST", `${root}/garden/finish`);
  assert.equal(missingRes.status, 409);
  assert.equal(((await missingRes.json()) as { error: string }).error, "garden_access_missing");
  const revokedUnscoped = garden.calls.at(-1)!;
  assert.equal(revokedUnscoped.method, "DELETE");
  assert.equal(revokedUnscoped.path, "/api/v1/tokens/tok_unscoped");
  assert.equal(revokedUnscoped.auth, `Bearer ${TOKEN_2}`);
  // Original binding untouched.
  const stillBound1 = (await (await owner("GET", root)).json()) as { garden?: { handle: string } };
  assert.equal(stillBound1.garden?.handle, "monoid-bot");

  // 3. Stale finish race: owner starts grant A and calls finish; while Garden /token is in flight,
  //    admin starts a newer grant B. Owner's stale finish must NOT overwrite binding or delete grant B,
  //    and must revoke its own unstored token.
  garden.state.startBody.device_code = "dev_code_A";
  assert.equal((await owner("POST", `${root}/garden/connect`)).status, 200);
  garden.state.tokenBody = {
    access_token: "mg_tok_stale_A",
    tenant_id: "ten_1",
    tenant_slug: "acme",
    principal_id: "prn_A",
    handle: "stale-bot-A",
    token_id: "tok_stale_A",
    granted_access: [{ scope: { kind: "workspace" }, permissions: [{ action: "chat.create" }] }],
  };
  let superseded = false;
  garden.state.onToken = async () => {
    if (superseded) return;
    superseded = true;
    garden.state.startBody.device_code = "dev_code_B";
    garden.state.startBody.user_code = "BBBB-2222";
    assert.equal((await admin("POST", `${root}/garden/connect`)).status, 200);
  };
  const staleFinish = await owner("POST", `${root}/garden/finish`);
  garden.state.onToken = null;
  assert.equal(staleFinish.status, 409);
  assert.equal(((await staleFinish.json()) as { error: string }).error, "garden_not_started");
  // Stale token revoked.
  const revokedStale = garden.calls.at(-1)!;
  assert.equal(revokedStale.method, "DELETE");
  assert.equal(revokedStale.path, "/api/v1/tokens/tok_stale_A");
  assert.equal(revokedStale.auth, "Bearer mg_tok_stale_A");
  // Binding still TOKEN_1, and admin's newer grant B is intact and can finish!
  garden.state.tokenBody = {
    access_token: TOKEN_2,
    tenant_id: "ten_1",
    tenant_slug: "acme",
    principal_id: "prn_B",
    handle: "fresh-bot-B",
    token_id: "tok_id_2",
    granted_access: [{ scope: { kind: "workspace" }, permissions: [{ action: "chat.create" }] }],
  };
  const freshFinish = await admin("POST", `${root}/garden/finish`);
  assert.equal(freshFinish.status, 200);
  assert.equal(((await freshFinish.json()) as { garden: { handle: string } }).garden.handle, "fresh-bot-B");

  // 4. Stale terminal error (expired_token) must NOT delete a newer grant.
  garden.state.startBody.device_code = "dev_code_C";
  assert.equal((await owner("POST", `${root}/garden/connect`)).status, 200);
  garden.state.tokenStatus = 400;
  garden.state.tokenBody = { error: "expired_token" };
  let replacedDuringErr = false;
  garden.state.onToken = async () => {
    if (replacedDuringErr) return;
    replacedDuringErr = true;
    garden.state.startBody.device_code = "dev_code_D";
    assert.equal((await admin("POST", `${root}/garden/connect`)).status, 200);
  };
  const expiredStale = await owner("POST", `${root}/garden/finish`);
  garden.state.onToken = null;
  assert.equal(expiredStale.status, 409);
  assert.equal(((await expiredStale.json()) as { error: string }).error, "garden_expired");
  // Admin's grant D is still alive!
  garden.state.tokenStatus = 400;
  garden.state.tokenBody = { error: "authorization_pending" };
  assert.equal((await admin("POST", `${root}/garden/finish`)).status, 202);

  // 5. Stale begin race: slow begin A must NOT overwrite newer begin B.
  let racedBegin = false;
  garden.state.startBody.device_code = "dev_code_slow";
  garden.state.onStart = async () => {
    if (racedBegin) return;
    racedBegin = true;
    garden.state.onStart = null;
    garden.state.startBody.device_code = "dev_code_fast";
    assert.equal((await admin("POST", `${root}/garden/connect`)).status, 200);
  };
  const slowBegin = await owner("POST", `${root}/garden/connect`);
  assert.equal(slowBegin.status, 409);
  assert.equal(((await slowBegin.json()) as { error: string }).error, "garden_not_started");
  // Admin's fast grant is still the active one (admin can poll 202, owner gets 403).
  assert.equal((await admin("POST", `${root}/garden/finish`)).status, 202);
  assert.equal((await owner("POST", `${root}/garden/finish`)).status, 403);
});

test("Concurrent finish expiry race keeps in-flight grant consumable without revoking approved token, while disconnect still blocks", async (t) => {
  const garden = fakeGarden();
  const h = await harness({ garden: { respond: garden.respond } });
  t.after(() => h.close());

  const owner = h.as(await h.login("alice"));
  const ws = ((await (await owner("POST", "/v1/workspaces", { name: "RaceTest" })).json()) as { id: string }).id;
  const root = `/v1/workspaces/${ws}`;

  // 1. Two concurrent finish calls A and B read the same grant. B gets upstream expired_token first;
  //    A receives a newly minted token moments later and must still bind cleanly with zero revocations.
  garden.state.startBody.device_code = "dev_code_race";
  assert.equal((await owner("POST", `${root}/garden/connect`)).status, 200);

  let releaseA!: () => void;
  const gateA = new Promise<void>((resolve) => {
    releaseA = resolve;
  });
  let seenA!: () => void;
  const waitSeenA = new Promise<void>((resolve) => {
    seenA = resolve;
  });
  let tokenCalls = 0;
  garden.state.onToken = async () => {
    tokenCalls += 1;
    if (tokenCalls === 1) {
      seenA();
      await gateA;
      garden.state.tokenStatus = 200;
      garden.state.tokenBody = {
        access_token: TOKEN_1,
        tenant_id: "ten_race",
        tenant_slug: "race-org",
        principal_id: "prn_race",
        handle: "race-bot",
        token_id: "tok_race_1",
        granted_access: [{ scope: { kind: "workspace" }, permissions: [{ action: "chat.create" }] }],
      };
      return;
    }
    garden.state.tokenStatus = 400;
    garden.state.tokenBody = { error: "expired_token" };
  };

  const finishAPromise = owner("POST", `${root}/garden/finish`);
  await waitSeenA;

  const finishB = await owner("POST", `${root}/garden/finish`);
  assert.equal(finishB.status, 409);
  assert.equal(((await finishB.json()) as { error: string }).error, "garden_expired");

  releaseA();
  const finishA = await finishAPromise;
  garden.state.onToken = null;
  assert.equal(finishA.status, 200);
  assert.equal(((await finishA.json()) as { garden: { handle: string } }).garden.handle, "race-bot");

  const view = (await (await owner("GET", root)).json()) as { garden?: { handle: string } };
  assert.equal(view.garden?.handle, "race-bot");
  const revocations = garden.calls.filter((c) => c.method === "DELETE" && c.path.startsWith("/api/v1/tokens/"));
  assert.equal(revocations.length, 0);

  // 2. Explicit disconnect during an in-flight finish still cancels the grant and revokes the late token.
  garden.state.startBody.device_code = "dev_code_disc";
  assert.equal((await owner("POST", `${root}/garden/connect`)).status, 200);

  let releaseLate!: () => void;
  const gateLate = new Promise<void>((resolve) => {
    releaseLate = resolve;
  });
  let seenLate!: () => void;
  const waitSeenLate = new Promise<void>((resolve) => {
    seenLate = resolve;
  });
  garden.state.onToken = async () => {
    seenLate();
    await gateLate;
    garden.state.tokenStatus = 200;
    garden.state.tokenBody = {
      access_token: TOKEN_2,
      tenant_id: "ten_race",
      tenant_slug: "race-org",
      principal_id: "prn_late",
      handle: "late-bot",
      token_id: "tok_late_2",
      granted_access: [{ scope: { kind: "workspace" }, permissions: [{ action: "chat.create" }] }],
    };
  };

  const lateFinishPromise = owner("POST", `${root}/garden/finish`);
  await waitSeenLate;

  const disc = await owner("DELETE", `${root}/garden`);
  assert.equal(disc.status, 200);

  releaseLate();
  const lateFinish = await lateFinishPromise;
  garden.state.onToken = null;
  assert.equal(lateFinish.status, 409);
  assert.equal(((await lateFinish.json()) as { error: string }).error, "garden_not_started");

  const lateRevoke = garden.calls.at(-1)!;
  assert.equal(lateRevoke.method, "DELETE");
  assert.equal(lateRevoke.path, "/api/v1/tokens/tok_late_2");
  assert.equal(lateRevoke.auth, `Bearer ${TOKEN_2}`);

  const afterDisc = (await (await owner("GET", root)).json()) as { garden?: unknown };
  assert.equal(afterDisc.garden, undefined);
});

test("Attachments go to Garden only once a manager said so: unanswered none, asked again for another Garden workspace", async (t) => {
  const garden = fakeGarden();
  const h = await harness({ garden: { respond: garden.respond } });
  t.after(() => h.close());
  const owner = h.as(await h.login("alice"));
  const member = h.as(await h.login("bob"));
  const ws = ((await (await owner("POST", "/v1/workspaces", { name: "Example" })).json()) as { id: string }).id;
  assert.equal((await owner("POST", `/v1/workspaces/${ws}/members`, { emails: ["bob@example.test"], role: "member" })).status, 200);
  const root = `/v1/workspaces/${ws}`;
  const said = async (as: typeof owner) => ((await (await as("GET", root)).json()) as { garden?: { files?: boolean } }).garden;
  // (the list of an account's workspaces says the same as the workspace itself)
  const listed = async (as: typeof owner) => ((await (await as("GET", "/v1/me")).json()) as { workspaces: { id: string; garden?: { files?: boolean } }[] }).workspaces.find((w) => w.id === ws)!.garden;
  const put = (as: typeof owner, files: unknown) => as("PUT", `${root}/garden/files`, { files });
  const join = async () => {
    assert.equal((await owner("POST", `${root}/garden/connect`)).status, 200);
    assert.equal((await owner("POST", `${root}/garden/finish`)).status, 200);
  };

  // Nothing connected: nothing to answer.
  const none = await put(owner, true);
  assert.equal(none.status, 409);
  assert.equal(((await none.json()) as { error: string }).error, "garden_not_connected");

  const full = await enrollAndConnectStation(h, owner, ws);
  await full.readState();
  await join();
  const files = async () => ((await full.readState()).garden as { files?: boolean } | undefined)?.files;

  // Connected and unanswered: said as unanswered, and the station is not told to upload.
  assert.ok(!("files" in (await said(owner))!));
  assert.ok(!("files" in (await listed(owner))!));
  assert.equal(await files(), undefined);

  // Only a manager answers, with yes or no.
  assert.equal((await put(member, true)).status, 403);
  assert.equal((await put(owner, "yes")).status, 400);
  assert.ok(!("files" in (await said(owner))!));

  assert.equal((await put(owner, true)).status, 200);
  assert.equal(await files(), true);
  assert.equal((await said(member))!.files, true);
  assert.equal((await listed(member))!.files, true);

  // The same Garden workspace connected again keeps the answer.
  await join();
  assert.equal(await files(), true);

  assert.equal((await put(owner, false)).status, 200);
  assert.equal(await files(), undefined);
  assert.equal((await said(owner))!.files, false);
  assert.equal((await listed(owner))!.files, false);

  // Another one, read by other people, is asked about again.
  assert.equal((await put(owner, true)).status, 200);
  assert.equal(await files(), true);
  garden.state.tokenBody = { ...garden.state.tokenBody, tenant_id: "ten_2", tenant_slug: "other", token_id: "tok_id_2", access_token: TOKEN_2 };
  await join();
  assert.equal(await files(), undefined);
  assert.ok(!("files" in (await said(owner))!));
});
