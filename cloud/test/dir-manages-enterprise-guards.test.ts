import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Directory } from "../src/directory.ts";
import type { DirectoryHost } from "../src/directory/db.ts";
import { initSchema } from "../src/directory/schema.ts";
import { DirectoryError, fail } from "../src/directory/types.ts";
import { DirectoryWorkspaces } from "../src/directory/workspaces.ts";
import { NO_ENTERPRISE, type DirectoryEnterprise } from "../src/enterprise.ts";
import type { Env } from "../src/env.ts";
import { beginL4esConnect } from "../src/l4es.ts";
import type { WorkspaceView } from "../src/types.ts";
import { directoryDb } from "./_directory-db.ts";

function makeFixture(enterprise: Partial<DirectoryEnterprise>) {
  const sqlite = new DatabaseSync(":memory:");
  const db = directoryDb(sqlite, {
    PUBLIC_ORIGIN: "https://app.still.fail",
    RELAY_URL: "https://relay.still.fail",
  } as unknown as Env);
  initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });
  db.enterprise = { ...NO_ENTERPRISE, ...enterprise };

  const host = {
    meshRelays: () => [],
    hubUrlFor: () => undefined,
    lockHead: () => null,
    locked: () => false,
    lockMembers: () => null,
    lockRequestCount: () => 0,
    memberCap: () => 20,
    seats: () => 1,
    changed: () => null,
    view: (_sub: string, workspace: string) => ({ id: workspace }) as WorkspaceView,
    notifyStationPeers() {},
    wakePersonLocks() {},
    tell() {},
    sendState() {},
    adminChanged() {},
    revoke() {},
    delivered: async () => {},
    forgetMailRetry() {},
    betaTold() {},
  } as unknown as DirectoryHost;

  const workspaces = new DirectoryWorkspaces(db, host);
  sqlite.exec(`INSERT INTO users (sub, email, email_lower, name, created_at) VALUES
    ('sub_owner', 'owner@example.test', 'owner@example.test', 'Owner', 1),
    ('sub_member', 'member@example.test', 'member@example.test', 'Member', 1),
    ('sub_other', 'other@example.test', 'other@example.test', 'Other', 1);
    INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('ws', 'Org WS', 'sub_owner', 1);
    INSERT INTO members (workspace, sub, role, added_at) VALUES
      ('ws', 'sub_owner', 'owner', 1),
      ('ws', 'sub_member', 'member', 1),
      ('ws', 'sub_other', 'member', 1);
    INSERT INTO stations (id) VALUES ('st_full'), ('st_oneway'), ('st_rig');
    INSERT INTO station_members (station, workspace, name, enrolled_by, enrolled_at, rig) VALUES
      ('st_full', 'ws', 'Full', 'sub_owner', 1, NULL),
      ('st_oneway', 'ws', 'OneWay', 'sub_owner', 1, 1),
      ('st_rig', 'ws', 'MyRig', 'sub_member', 1, 1);`);
  return { sqlite, db, workspaces };
}

test("manages enforces checkWorkspaceWritable before workspace icon upload or L4ES discovery", async (t) => {
  const calls: string[] = [];
  let frozen = true;
  const f = makeFixture({
    checkWorkspaceWritable(workspace) {
      calls.push(workspace);
      if (frozen) fail(403, "org_suspended");
    },
  });
  t.after(() => f.sqlite.close());

  // Non-manager fails 403 forbidden before enterprise writability is consulted.
  assert.throws(
    () => f.workspaces.manages("sub_member", "ws"),
    (err: unknown) => err instanceof DirectoryError && err.status === 403 && err.code === "forbidden",
  );
  assert.deepEqual(calls, []);

  // Manager on a suspended workspace fails checkWorkspaceWritable instead of passing preflight.
  assert.throws(
    () => f.workspaces.manages("sub_owner", "ws"),
    (err: unknown) => err instanceof DirectoryError && err.status === 403 && err.code === "org_suspended",
  );
  assert.deepEqual(calls, ["ws"]);

  // beginL4esConnect stops at manages() and does not contact the external L4ES OAuth issuer.
  let fetchCalls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    fetchCalls++;
    throw new Error("unexpected external fetch");
  });
  const dirStub = {
    manages: async (sub: string, id: string, station?: string) => f.workspaces.manages(sub, id, station),
  } as unknown as DurableObjectStub<Directory>;
  const env = {
    PUBLIC_ORIGIN: "https://app.still.fail",
    L4ES_URL: "https://l4es.example.test",
    L4ES_CLIENT_ID: "cid",
    L4ES_CLIENT_SECRET: "csecret",
  } as unknown as Env;
  await assert.rejects(
    () => beginL4esConnect(dirStub, "sub_owner", "ws", env),
    (err: unknown) => err instanceof DirectoryError && err.status === 403 && err.code === "org_suspended",
  );
  assert.equal(fetchCalls, 0);

  // Writable workspace passes preflight cleanly.
  frozen = false;
  f.workspaces.manages("sub_owner", "ws");
  assert.deepEqual(calls, ["ws", "ws", "ws"]);
});

test("manages with station enforces checkWorkspaceWritable, station existence, and checkStationUpdate", (t) => {
  const events: string[] = [];
  let frozen = true;
  const f = makeFixture({
    checkWorkspaceWritable(workspace) {
      events.push(`writable:${workspace}`);
      if (frozen) fail(403, "org_suspended");
    },
    checkStationUpdate(workspace, station) {
      events.push(`stationUpdate:${workspace}:${station}`);
      if (station === "st_oneway") fail(403, "org_managed_stations_only");
    },
  });
  t.after(() => f.sqlite.close());

  // Non-manager who does not own the rig fails 403 forbidden before enterprise checks.
  assert.throws(
    () => f.workspaces.manages("sub_other", "ws", "st_rig"),
    (err: unknown) => err instanceof DirectoryError && err.status === 403 && err.code === "forbidden",
  );
  assert.deepEqual(events, []);

  // Frozen workspace fails checkWorkspaceWritable before station lookup (matching updateStation).
  assert.throws(
    () => f.workspaces.manages("sub_owner", "ws", "st_missing"),
    (err: unknown) => err instanceof DirectoryError && err.status === 403 && err.code === "org_suspended",
  );
  assert.deepEqual(events, ["writable:ws"]);

  // Rig owner on a frozen workspace also fails checkWorkspaceWritable.
  events.length = 0;
  assert.throws(
    () => f.workspaces.manages("sub_member", "ws", "st_rig"),
    (err: unknown) => err instanceof DirectoryError && err.status === 403 && err.code === "org_suspended",
  );
  assert.deepEqual(events, ["writable:ws"]);

  // Writable workspace + missing station fails 404 station_not_found without calling checkStationUpdate.
  frozen = false;
  events.length = 0;
  assert.throws(
    () => f.workspaces.manages("sub_owner", "ws", "st_missing"),
    (err: unknown) => err instanceof DirectoryError && err.status === 404 && err.code === "station_not_found",
  );
  assert.deepEqual(events, ["writable:ws"]);

  // Writable workspace + one-way org-managed station fails checkStationUpdate before icon upload.
  events.length = 0;
  assert.throws(
    () => f.workspaces.manages("sub_owner", "ws", "st_oneway"),
    (err: unknown) => err instanceof DirectoryError && err.status === 403 && err.code === "org_managed_stations_only",
  );
  assert.deepEqual(events, ["writable:ws", "stationUpdate:ws:st_oneway"]);

  // Writable workspace + normal full station or own personal rig succeeds.
  events.length = 0;
  f.workspaces.manages("sub_owner", "ws", "st_full");
  assert.deepEqual(events, ["writable:ws", "stationUpdate:ws:st_full"]);

  events.length = 0;
  f.workspaces.manages("sub_member", "ws", "st_rig");
  assert.deepEqual(events, ["writable:ws", "stationUpdate:ws:st_rig"]);
});
