import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { digest } from "../src/auth.ts";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { DirectoryCompute, SEALED, type L4esSealer } from "../src/directory/l4es.ts";
import { initSchema } from "../src/directory/schema.ts";
import { fail } from "../src/directory/types.ts";
import { NO_ENTERPRISE, type DirectoryEnterprise } from "../src/enterprise.ts";
import type { Env } from "../src/env.ts";

const NOW = 1_900_000_000;
const WS = "01J00000000000000000000001";
const OWNER = "sub-owner";

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW * 1000 });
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

  const state = {
    writable: true,
    byod: true,
    unsealCalls: 0,
    onUnseal: null as null | (() => void),
    changedCalls: 0,
    removedStations: [] as string[],
    enrollmentSeq: 0,
  };
  const enterprise: DirectoryEnterprise = {
    ...NO_ENTERPRISE,
    checkWorkspaceWritable(workspace) {
      if (workspace === WS && !state.writable) fail(403, "workspace_suspended");
    },
    checkByod(workspace) {
      if (workspace === WS && !state.byod) fail(403, "byod_forbidden");
    },
  };
  const db = new DirectoryDb({ storage } as unknown as DurableObjectState, {} as Env);
  db.enterprise = enterprise;
  initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });
  db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES (?, 'Team', ?, ?)", WS, OWNER, NOW);
  db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, 'owner', ?)", WS, OWNER, NOW);

  const sealer: L4esSealer = {
    async seal(token) { return `${SEALED}${token}`; },
    async unseal(sealed) {
      state.unsealCalls++;
      state.onUnseal?.();
      return sealed.startsWith(SEALED) ? sealed.slice(SEALED.length) : null;
    },
  };
  const host: Pick<DirectoryHost, "hubUrlFor" | "enrollment" | "enableHub" | "changed"> = {
    hubUrlFor: () => "https://hub.example",
    async enrollment(sub, workspace, name) {
      const token = `tok-${++state.enrollmentSeq}`;
      const hash = await digest(token);
      db.run(
        "INSERT INTO enrollments (token_hash, workspace, name, created_by, expires_at) VALUES (?, ?, ?, ?, ?)",
        hash, workspace, String(name), sub, NOW + 3600,
      );
      return { token, expires_at: NOW + 3600 };
    },
    enableHub(workspace) {
      db.run("UPDATE workspaces SET hub_enabled = 1 WHERE id = ?", workspace);
    },
    changed() {
      state.changedCalls++;
      return null;
    },
  };
  const removeStation = async (_sub: string, workspace: string, station: string) => {
    state.removedStations.push(station);
    db.run("DELETE FROM station_members WHERE workspace = ? AND station = ?", workspace, station);
  };
  const compute = new DirectoryCompute(db, host as DirectoryHost, removeStation, sealer);
  return { db, compute, state };
}

test("deleting refuses non-writable workspaces before unsealing and re-checks preconditions after unseal", async (t) => {
  const { db, compute, state } = setup(t);
  await compute.connect(OWNER, WS, { url: "https://l4es.example", org_id: 21, org_name: "Org", token: "sbx_token_123456" });
  const { managed } = await compute.createManaged(OWNER, WS, "standard", "linux");
  state.unsealCalls = 0;

  // Suspended before deleting: refused without unsealing the L4ES token.
  state.writable = false;
  await assert.rejects(() => compute.deleting(OWNER, WS, managed.id), /workspace_suspended/);
  assert.equal(state.unsealCalls, 0);

  // Suspended while unsealing: refused after await.
  state.writable = true;
  state.onUnseal = () => { state.writable = false; };
  await assert.rejects(() => compute.deleting(OWNER, WS, managed.id), /workspace_suspended/);

  // Caller demoted while unsealing: refused after await.
  state.writable = true;
  state.onUnseal = () => { db.run("UPDATE members SET role = 'member' WHERE workspace = ? AND sub = ?", WS, OWNER); };
  await assert.rejects(() => compute.deleting(OWNER, WS, managed.id), /forbidden/);

  // Managed row deleted concurrently while unsealing: refused after await.
  db.run("UPDATE members SET role = 'owner' WHERE workspace = ? AND sub = ?", WS, OWNER);
  state.onUnseal = () => { db.run("DELETE FROM managed_stations WHERE workspace = ? AND id = ?", WS, managed.id); };
  await assert.rejects(() => compute.deleting(OWNER, WS, managed.id), /managed_not_found/);
});

test("deleted enforces workspace writability before removing managed records, enrollments, or station memberships", async (t) => {
  const { db, compute, state } = setup(t);
  await compute.connect(OWNER, WS, { url: "https://l4es.example", org_id: 21, org_name: "Org", token: "sbx_token_123456" });

  // Unenrolled station (with active enrollment) and enrolled station (with station_members row).
  const starting = await compute.createManaged(OWNER, WS, "standard", "linux");
  const enrolled = await compute.createManaged(OWNER, WS, "standard", "linux");
  const enrolledHash = await digest(enrolled.token);
  db.run("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES (?, 'st-1', 'Serverless', ?, ?)", WS, NOW, OWNER);
  compute.enrolled(enrolledHash, "st-1");
  state.changedCalls = 0;

  state.writable = false;
  await assert.rejects(() => compute.deleted(OWNER, WS, starting.managed.id), /workspace_suspended/);
  await assert.rejects(() => compute.deleted(OWNER, WS, enrolled.managed.id), /workspace_suspended/);
  await assert.rejects(() => compute.deleted(OWNER, WS, "missing-id"), /workspace_suspended/);

  // Nothing was deleted or notified.
  assert.ok(db.one("SELECT 1 AS x FROM managed_stations WHERE workspace = ? AND id = ?", WS, starting.managed.id));
  assert.ok(db.one("SELECT 1 AS x FROM enrollments WHERE token_hash = ?", await digest(starting.token)));
  assert.ok(db.one("SELECT 1 AS x FROM managed_stations WHERE workspace = ? AND id = ?", WS, enrolled.managed.id));
  assert.ok(db.one("SELECT 1 AS x FROM station_members WHERE workspace = ? AND station = 'st-1'", WS));
  assert.deepEqual(state.removedStations, []);
  assert.equal(state.changedCalls, 0);
});

test("takeGrant enforces manager role and BYOD before consuming the OAuth grant", (t) => {
  const { db, compute, state } = setup(t);
  compute.beginGrant(OWNER, WS, "https://l4es.example", "state-1", "verifier-1");

  // Demoted caller is refused and the grant stays intact.
  db.run("UPDATE members SET role = 'member' WHERE workspace = ? AND sub = ?", WS, OWNER);
  assert.throws(() => compute.takeGrant(OWNER, WS, "state-1"), /forbidden/);
  assert.ok(db.one("SELECT 1 AS x FROM l4es_grants WHERE state = 'state-1'"));

  // BYOD-blocked workspace is refused and the grant stays intact.
  db.run("UPDATE members SET role = 'owner' WHERE workspace = ? AND sub = ?", WS, OWNER);
  state.byod = false;
  assert.throws(() => compute.takeGrant(OWNER, WS, "state-1"), /byod_forbidden/);
  assert.ok(db.one("SELECT 1 AS x FROM l4es_grants WHERE state = 'state-1'"));

  // Once writable/BYOD and still a manager, the grant can be taken once.
  state.byod = true;
  assert.deepEqual(compute.takeGrant(OWNER, WS, "state-1"), { url: "https://l4es.example", verifier: "verifier-1" });
  assert.equal(db.one("SELECT 1 AS x FROM l4es_grants WHERE state = 'state-1'"), undefined);
});
