import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Directory } from "../src/directory.ts";
import type { DirectoryHost } from "../src/directory/db.ts";
import { DirectoryGarden, type GardenSealer } from "../src/directory/garden.ts";
import { initSchema } from "../src/directory/schema.ts";
import { DirectoryError, fail } from "../src/directory/types.ts";
import { NO_ENTERPRISE } from "../src/enterprise.ts";
import type { Env } from "../src/env.ts";
import { finishGardenConnect } from "../src/garden.ts";
import { directoryDb } from "./_directory-db.ts";

function makeFixture(opts?: {
  sealGrant?: (code: string) => Promise<string>;
  sealToken?: (token: string) => Promise<string>;
  onChanged?: (workspace: string) => void;
}) {
  const sqlite = new DatabaseSync(":memory:");
  const db = directoryDb(sqlite, {
    PUBLIC_ORIGIN: "https://app.still.fail",
    RELAY_URL: "https://relay.still.fail",
  } as unknown as Env);
  initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });

  let writable = true;
  const writableChecks: string[] = [];
  db.enterprise = {
    ...NO_ENTERPRISE,
    checkWorkspaceWritable(workspace: string) {
      writableChecks.push(workspace);
      if (!writable) fail(403, "org_suspended");
    },
  };

  const changed: string[] = [];
  const host = {
    changed(workspace: string) {
      changed.push(workspace);
      opts?.onChanged?.(workspace);
      return null;
    },
  } as unknown as DirectoryHost;

  const sealer: GardenSealer = {
    sealToken: opts?.sealToken ?? (async (token) => `sealed1:tok:${token}`),
    unsealToken: async (sealed) => (sealed.startsWith("sealed1:tok:") ? sealed.slice("sealed1:tok:".length) : null),
    sealGrant: opts?.sealGrant ?? (async (code) => `sealed1:grant:${code}`),
    unsealGrant: async (sealed) => (sealed.startsWith("sealed1:grant:") ? sealed.slice("sealed1:grant:".length) : null),
  };

  const garden = new DirectoryGarden(db, host, sealer);
  db.run("INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('u_owner', 'owner@example.test', 'owner@example.test', 'Owner', 1)");
  db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('ws', 'Org WS', 'u_owner', 1)");
  db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES ('ws', 'u_owner', 'owner', 1)");

  return {
    sqlite,
    db,
    garden,
    changed,
    writableChecks,
    setWritable(next: boolean) {
      writable = next;
    },
  };
}

test("DirectoryGarden enforces enterprise.checkWorkspaceWritable across connect, finish, and disconnect", async (t) => {
  const f = makeFixture();
  t.after(() => f.sqlite.close());
  const future = Math.floor(Date.now() / 1000) + 3600;

  // Seed a pending grant and an active binding while writable.
  assert.deepEqual(
    await f.garden.beginGrant("u_owner", "ws", {
      origin: "https://garden.example.test",
      device_code: "dev-1",
      user_code: "ABCD-1234",
      expires_at: future,
      expected_grant: null,
      expected_token_id: null,
    }),
    { saved: true },
  );
  const read1 = await f.garden.readGrant("u_owner", "ws");
  const bound = await f.garden.connect("u_owner", "ws", {
    origin: "https://garden.example.test",
    tenant_id: "ten-1",
    tenant_slug: "acme",
    principal_id: "pr-1",
    handle: "acme",
    token_id: "tok-1",
    token: "secret-1",
    expected_sealed: read1.sealed,
  });
  assert.equal(bound.saved, true);
  assert.deepEqual(
    await f.garden.beginGrant("u_owner", "ws", {
      origin: "https://garden.example.test",
      device_code: "dev-2",
      user_code: "EFGH-5678",
      expires_at: future,
      expected_grant: null,
      expected_token_id: "tok-1",
    }),
    { saved: true },
  );
  f.changed.length = 0;

  // Suspend workspace: every mutating DirectoryGarden RPC must throw 403 org_suspended without modifying DB or mirror.
  f.setWritable(false);
  assert.throws(
    () => f.garden.workspaceName("u_owner", "ws"),
    (err: unknown) => err instanceof DirectoryError && err.status === 403 && err.code === "org_suspended",
  );
  await assert.rejects(
    () =>
      f.garden.beginGrant("u_owner", "ws", {
        origin: "https://garden.example.test",
        device_code: "dev-3",
        user_code: "IJKL-9012",
        expires_at: future,
        expected_grant: "sealed1:grant:dev-2",
        expected_token_id: "tok-1",
      }),
    (err: unknown) => err instanceof DirectoryError && err.status === 403 && err.code === "org_suspended",
  );
  await assert.rejects(
    () => f.garden.readGrant("u_owner", "ws"),
    (err: unknown) => err instanceof DirectoryError && err.status === 403 && err.code === "org_suspended",
  );
  assert.deepEqual(
    await f.garden.connect("u_owner", "ws", {
      origin: "https://garden.example.test",
      tenant_id: "ten-2",
      tenant_slug: "acme2",
      principal_id: "pr-2",
      handle: "acme2",
      token_id: "tok-2",
      token: "secret-2",
      expected_sealed: "sealed1:grant:dev-2",
    }),
    { saved: false, error: "org_suspended", status: 403 },
  );
  await assert.rejects(
    () => f.garden.disconnect("u_owner", "ws"),
    (err: unknown) => err instanceof DirectoryError && err.status === 403 && err.code === "org_suspended",
  );

  // Original binding, pending grant, and station mirror are completely untouched.
  assert.equal(f.db.one("SELECT token_id FROM workspace_garden WHERE workspace = 'ws'")?.token_id, "tok-1");
  assert.equal(f.db.one("SELECT device_code FROM garden_grants WHERE workspace = 'ws'")?.device_code, "sealed1:grant:dev-2");
  assert.equal(f.garden.stationGarden("ws")?.token, "secret-1");
  assert.deepEqual(f.changed, []);
});

test("DirectoryGarden re-checks checkWorkspaceWritable after async sealing in beginGrant and connect", async (t) => {
  let suspendDuringSeal: (() => void) | null = null;
  const f = makeFixture({
    async sealGrant(code) {
      suspendDuringSeal?.();
      return `sealed1:grant:${code}`;
    },
    async sealToken(token) {
      suspendDuringSeal?.();
      return `sealed1:tok:${token}`;
    },
  });
  t.after(() => f.sqlite.close());
  const future = Math.floor(Date.now() / 1000) + 3600;

  // Workspace becomes non-writable while sealGrant is awaiting: grant must not be written.
  suspendDuringSeal = () => f.setWritable(false);
  await assert.rejects(
    () =>
      f.garden.beginGrant("u_owner", "ws", {
        origin: "https://garden.example.test",
        device_code: "dev-race",
        user_code: "RACE-0001",
        expires_at: future,
        expected_grant: null,
        expected_token_id: null,
      }),
    (err: unknown) => err instanceof DirectoryError && err.status === 403 && err.code === "org_suspended",
  );
  assert.equal(f.db.one("SELECT device_code FROM garden_grants WHERE workspace = 'ws'"), undefined);

  // Re-enable to seed grant, then suspend while sealToken is awaiting inside connect.
  suspendDuringSeal = null;
  f.setWritable(true);
  assert.deepEqual(
    await f.garden.beginGrant("u_owner", "ws", {
      origin: "https://garden.example.test",
      device_code: "dev-ok",
      user_code: "OKAY-0002",
      expires_at: future,
      expected_grant: null,
      expected_token_id: null,
    }),
    { saved: true },
  );
  suspendDuringSeal = () => f.setWritable(false);
  assert.deepEqual(
    await f.garden.connect("u_owner", "ws", {
      origin: "https://garden.example.test",
      tenant_id: "ten-r",
      tenant_slug: "race",
      principal_id: "pr-r",
      handle: "race",
      token_id: "tok-r",
      token: "secret-r",
      expected_sealed: "sealed1:grant:dev-ok",
    }),
    { saved: false, error: "org_suspended", status: 403 },
  );
  assert.equal(f.db.one("SELECT token_id FROM workspace_garden WHERE workspace = 'ws'"), undefined);
  assert.equal(f.db.one("SELECT device_code FROM garden_grants WHERE workspace = 'ws'")?.device_code, "sealed1:grant:dev-ok");
  assert.equal(f.garden.stationGarden("ws"), null);
  assert.deepEqual(f.changed, []);
});

test("finishGardenConnect revokes newly minted Garden token on confirmed pre-commit writability refusal", async (t) => {
  const f = makeFixture();
  t.after(() => f.sqlite.close());
  const future = Math.floor(Date.now() / 1000) + 3600;
  assert.deepEqual(
    await f.garden.beginGrant("u_owner", "ws", {
      origin: "https://garden.example.test",
      device_code: "dev-1",
      user_code: "PRE-0001",
      expires_at: future,
      expected_grant: null,
      expected_token_id: null,
    }),
    { saved: true },
  );

  const originalFetch = globalThis.fetch;
  const revokes: Array<{ url: string; auth: string | null }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "https://garden.example.test/api/v1/auth/device/token" && init?.method === "POST") {
      // Workspace becomes non-writable while Garden token exchange is in flight.
      f.setWritable(false);
      return Response.json({
        access_token: "minted-garden-token",
        token_id: "tok-minted",
        tenant_id: "ten-1",
        tenant_slug: "acme",
        principal_id: "pr-1",
        handle: "acme",
        granted_access: [
          {
            scope: { kind: "workspace" },
            permissions: [{ action: "chat.create" }],
          },
        ],
      });
    }
    if (url === "https://garden.example.test/api/v1/tokens/tok-minted" && init?.method === "DELETE") {
      const headers = new Headers(init.headers);
      revokes.push({ url, auth: headers.get("authorization") });
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected fetch: ${init?.method ?? "GET"} ${url}`);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const dir = {
    gardenReadGrant: (sub: string, ws: string) => f.garden.readGrant(sub, ws),
    gardenConnect: (sub: string, ws: string, granted: Parameters<DirectoryGarden["connect"]>[2]) =>
      f.garden.connect(sub, ws, granted),
  } as unknown as DurableObjectStub<Directory>;

  const res = await finishGardenConnect(dir, "u_owner", "ws");
  assert.ok(res instanceof Response);
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "org_suspended" });
  assert.equal(f.db.one("SELECT token_id FROM workspace_garden WHERE workspace = 'ws'"), undefined);
  assert.equal(f.db.one("SELECT device_code FROM garden_grants WHERE workspace = 'ws'")?.device_code, "sealed1:grant:dev-1");
  assert.equal(f.garden.stationGarden("ws"), null);
  assert.deepEqual(revokes, [
    {
      url: "https://garden.example.test/api/v1/tokens/tok-minted",
      auth: "Bearer minted-garden-token",
    },
  ]);
});

test("finishGardenConnect does not revoke committed token when post-commit notification throws", async (t) => {
  const f = makeFixture({
    onChanged() {
      throw new Error("outbox_write_failed");
    },
  });
  t.after(() => f.sqlite.close());
  const future = Math.floor(Date.now() / 1000) + 3600;
  assert.deepEqual(
    await f.garden.beginGrant("u_owner", "ws", {
      origin: "https://garden.example.test",
      device_code: "dev-post-notify",
      user_code: "POST-0001",
      expires_at: future,
      expected_grant: null,
      expected_token_id: null,
    }),
    { saved: true },
  );

  const originalFetch = globalThis.fetch;
  const revokes: Array<{ url: string; auth: string | null }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "https://garden.example.test/api/v1/auth/device/token" && init?.method === "POST") {
      return Response.json({
        access_token: "committed-notify-token",
        token_id: "tok-notify",
        tenant_id: "ten-1",
        tenant_slug: "acme",
        principal_id: "pr-1",
        handle: "acme",
        granted_access: [{ scope: { kind: "workspace" }, permissions: [{ action: "chat.create" }] }],
      });
    }
    if (url === "https://garden.example.test/api/v1/tokens/tok-notify" && init?.method === "DELETE") {
      const headers = new Headers(init.headers);
      revokes.push({ url, auth: headers.get("authorization") });
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected fetch: ${init?.method ?? "GET"} ${url}`);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const dir = {
    gardenReadGrant: (sub: string, ws: string) => f.garden.readGrant(sub, ws),
    gardenConnect: (sub: string, ws: string, granted: Parameters<DirectoryGarden["connect"]>[2]) =>
      f.garden.connect(sub, ws, granted),
  } as unknown as DurableObjectStub<Directory>;

  await assert.rejects(() => finishGardenConnect(dir, "u_owner", "ws"), /outbox_write_failed/);
  assert.equal(f.db.one("SELECT token_id FROM workspace_garden WHERE workspace = 'ws'")?.token_id, "tok-notify");
  assert.equal(f.garden.stationGarden("ws")?.token, "committed-notify-token");
  assert.equal(f.db.one("SELECT device_code FROM garden_grants WHERE workspace = 'ws'"), undefined);
  assert.deepEqual(revokes, []);
});

test("finishGardenConnect does not revoke committed token when DO RPC reply is lost after commit", async (t) => {
  const f = makeFixture();
  t.after(() => f.sqlite.close());
  const future = Math.floor(Date.now() / 1000) + 3600;
  assert.deepEqual(
    await f.garden.beginGrant("u_owner", "ws", {
      origin: "https://garden.example.test",
      device_code: "dev-rpc-loss",
      user_code: "LOST-0002",
      expires_at: future,
      expected_grant: null,
      expected_token_id: null,
    }),
    { saved: true },
  );

  const originalFetch = globalThis.fetch;
  const revokes: Array<{ url: string; auth: string | null }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "https://garden.example.test/api/v1/auth/device/token" && init?.method === "POST") {
      return Response.json({
        access_token: "committed-rpc-token",
        token_id: "tok-rpc",
        tenant_id: "ten-1",
        tenant_slug: "acme",
        principal_id: "pr-1",
        handle: "acme",
        granted_access: [{ scope: { kind: "workspace" }, permissions: [{ action: "chat.create" }] }],
      });
    }
    if (url === "https://garden.example.test/api/v1/tokens/tok-rpc" && init?.method === "DELETE") {
      const headers = new Headers(init.headers);
      revokes.push({ url, auth: headers.get("authorization") });
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected fetch: ${init?.method ?? "GET"} ${url}`);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const dir = {
    gardenReadGrant: (sub: string, ws: string) => f.garden.readGrant(sub, ws),
    async gardenConnect(sub: string, ws: string, granted: Parameters<DirectoryGarden["connect"]>[2]) {
      const saved = await f.garden.connect(sub, ws, granted);
      assert.equal(saved.saved, true);
      throw new Error("rpc_reply_lost");
    },
  } as unknown as DurableObjectStub<Directory>;

  await assert.rejects(() => finishGardenConnect(dir, "u_owner", "ws"), /rpc_reply_lost/);
  assert.equal(f.db.one("SELECT token_id FROM workspace_garden WHERE workspace = 'ws'")?.token_id, "tok-rpc");
  assert.equal(f.garden.stationGarden("ws")?.token, "committed-rpc-token");
  assert.equal(f.db.one("SELECT device_code FROM garden_grants WHERE workspace = 'ws'"), undefined);
  assert.deepEqual(revokes, []);
});
