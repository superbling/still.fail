import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { DirectoryHub } from "../src/directory/hub.ts";
import { initSchema } from "../src/directory/schema.ts";
import { NO_ENTERPRISE, type DirectoryEnterprise } from "../src/enterprise.ts";
import type { Env } from "../src/env.ts";
import { hubIdentityPayload, makeHubIdentityKey, signHubServiceJwt } from "./hub-identity-fixture.ts";

const NOW = 1_900_000_000;
const HUB_URL = "wss://hub.example.test";
const PUBLIC_ORIGIN = "https://app.example.test";
const WS_FULL = "01J00000000000000000000001";
const WS_ONEWAY = "01J00000000000000000000002";
const OWNER = "sub-owner";
const STATION_ONEWAY_ONLY = "a".repeat(64);
const STATION_ONEWAY_RIG = "c".repeat(64);
const STATION_MIXED = "b".repeat(64);

function setup(t: TestContext, hasOrgSchema: boolean) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW * 1000 });
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const storage = {
    sql: {
      exec(query: string, ...args: SQLInputValue[]) {
        if (!args.length && !/^\s*(SELECT|PRAGMA)\b/i.test(query)) {
          sqlite.exec(query);
          return { toArray: () => [], rowsWritten: 0 };
        }
        if (/^\s*(SELECT|PRAGMA)\b/i.test(query)) {
          const rows = sqlite.prepare(query).all(...args);
          return { toArray: () => rows, rowsWritten: 0 };
        }
        const info = sqlite.prepare(query).run(...args);
        return { toArray: () => [], rowsWritten: Number(info.changes) };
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

  const enterprise: DirectoryEnterprise = {
    ...NO_ENTERPRISE,
    hasOrgSchema,
  };
  const db = new DirectoryDb({ storage } as unknown as DurableObjectState, {} as Env);
  db.enterprise = enterprise;
  initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });
  if (hasOrgSchema) {
    db.run("ALTER TABLE station_members ADD COLUMN access TEXT");
  }
  db.run("INSERT INTO workspaces (id, name, created_by, created_at, hub_enabled) VALUES (?, 'Full', ?, ?, 1)", WS_FULL, OWNER, NOW);
  db.run("INSERT INTO workspaces (id, name, created_by, created_at, hub_enabled) VALUES (?, 'Oneway', ?, ?, 1)", WS_ONEWAY, OWNER, NOW);

  const wakeCalls: Array<{ workspace: string; station: string }> = [];
  const host: Pick<DirectoryHost, "sendState" | "tell" | "adminChanged" | "changed" | "managedWakeTarget" | "scheduleAlarm"> = {
    sendState() {},
    tell() {},
    adminChanged() {},
    changed() { return null; },
    async managedWakeTarget(workspace, station) {
      wakeCalls.push({ workspace, station });
      return { error: "station_not_managed" as const };
    },
    async scheduleAlarm() {},
  };
  const hub = new DirectoryHub(db, host as DirectoryHost);
  hub.setConfig("admin", { url: HUB_URL, mode: "allowlist" }, false, PUBLIC_ORIGIN);
  return { db, hub, wakeCalls };
}

test("tokenMaterialForStation excludes normal (rig=1) and defensive legacy/anomalous (rig=NULL) one-way memberships on org schema", (t) => {
  const { db, hub } = setup(t, true);
  // Real production one-way memberships are written with rig = 1, access = 'oneway'.
  db.run(
    "INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig, access) VALUES (?, ?, 'OnewayRig', ?, ?, 1, 'oneway')",
    WS_ONEWAY, STATION_ONEWAY_RIG, NOW, OWNER,
  );
  // Defense-in-depth parity with hub.ts:153 / sockets.ts:700 / stations.ts:63 for legacy/invariant-violating rig = NULL, access = 'oneway' rows.
  db.run(
    "INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig, access) VALUES (?, ?, 'OnewayNullRig', ?, ?, NULL, 'oneway')",
    WS_ONEWAY, STATION_ONEWAY_ONLY, NOW, OWNER,
  );
  db.run(
    "INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig, access) VALUES (?, ?, 'FullWs', ?, ?, NULL, NULL)",
    WS_FULL, STATION_MIXED, NOW, OWNER,
  );
  db.run(
    "INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig, access) VALUES (?, ?, 'OnewayWs', ?, ?, NULL, 'oneway')",
    WS_ONEWAY, STATION_MIXED, NOW + 1, OWNER,
  );

  // Normal one-way (rig = 1) and defensive (rig = NULL, access = 'oneway') memberships both receive no Hub workspace access.
  assert.throws(() => hub.tokenMaterialForStation(STATION_ONEWAY_RIG), /hub_not_enabled/);
  assert.throws(() => hub.tokenMaterialForStation(STATION_ONEWAY_ONLY), /hub_not_enabled/);

  // Station with both a full workspace and a defensive rig = NULL one-way workspace gets Hub access to the full workspace only.
  const material = hub.tokenMaterialForStation(STATION_MIXED);
  assert.deepEqual(material.workspaces, [WS_FULL]);
});

test("wakeTarget rejects normal (rig=1) and defensive legacy/anomalous (rig=NULL) one-way memberships on org schema while allowing full memberships", async (t) => {
  const { db, hub, wakeCalls } = setup(t, true);
  db.run(
    "INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig, access) VALUES (?, ?, 'OnewayRig', ?, ?, 1, 'oneway')",
    WS_ONEWAY, STATION_ONEWAY_RIG, NOW, OWNER,
  );
  db.run(
    "INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig, access) VALUES (?, ?, 'OnewayNullRig', ?, ?, NULL, 'oneway')",
    WS_ONEWAY, STATION_ONEWAY_ONLY, NOW, OWNER,
  );
  db.run(
    "INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig, access) VALUES (?, ?, 'FullWs', ?, ?, NULL, NULL)",
    WS_FULL, STATION_MIXED, NOW, OWNER,
  );

  const hubKey = makeHubIdentityKey();
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = (async () =>
    new Response(hubIdentityPayload([hubKey]), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;

  const wake = (workspace: string, station: string) => {
    const body = JSON.stringify({ workspace, station });
    const bsh = createHash("sha256").update(body, "utf8").digest("base64url");
    const jwt = signHubServiceJwt(hubKey, { aud: PUBLIC_ORIGIN, htm: "POST", htu: "/v1/hub/wake", body, now: NOW });
    return hub.wakeTarget(jwt, bsh, workspace, station, PUBLIC_ORIGIN, false);
  };

  assert.deepEqual(await wake(WS_ONEWAY, STATION_ONEWAY_RIG), { error: "station_not_member" });
  assert.deepEqual(await wake(WS_ONEWAY, STATION_ONEWAY_ONLY), { error: "station_not_member" });
  assert.deepEqual(wakeCalls, [], "one-way memberships must not reach managedWakeTarget");

  assert.deepEqual(await wake(WS_FULL, STATION_MIXED), { error: "station_not_managed" });
  assert.deepEqual(wakeCalls, [{ workspace: WS_FULL, station: STATION_MIXED }]);
});

test("tokenMaterialForStation and wakeTarget work without access column when hasOrgSchema is false", async (t) => {
  const { db, hub, wakeCalls } = setup(t, false);
  db.run(
    "INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig) VALUES (?, ?, 'FullWs', ?, ?, NULL)",
    WS_FULL, STATION_MIXED, NOW, OWNER,
  );
  db.run(
    "INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig) VALUES (?, ?, 'RigWs', ?, ?, 1)",
    WS_ONEWAY, STATION_ONEWAY_RIG, NOW, OWNER,
  );

  const material = hub.tokenMaterialForStation(STATION_MIXED);
  assert.deepEqual(material.workspaces, [WS_FULL]);
  assert.throws(() => hub.tokenMaterialForStation(STATION_ONEWAY_RIG), /hub_not_enabled/);

  const hubKey = makeHubIdentityKey();
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = (async () =>
    new Response(hubIdentityPayload([hubKey]), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;

  const wake = (workspace: string, station: string) => {
    const body = JSON.stringify({ workspace, station });
    const bsh = createHash("sha256").update(body, "utf8").digest("base64url");
    const jwt = signHubServiceJwt(hubKey, { aud: PUBLIC_ORIGIN, htm: "POST", htu: "/v1/hub/wake", body, now: NOW });
    return hub.wakeTarget(jwt, bsh, workspace, station, PUBLIC_ORIGIN, false);
  };

  assert.deepEqual(await wake(WS_ONEWAY, STATION_ONEWAY_RIG), { error: "station_not_member" });
  assert.deepEqual(await wake(WS_FULL, STATION_MIXED), { error: "station_not_managed" });
  assert.deepEqual(wakeCalls, [{ workspace: WS_FULL, station: STATION_MIXED }]);
});
