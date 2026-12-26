import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { initSchema } from "../src/directory/schema.ts";
import { DirectorySockets } from "../src/directory/sockets.ts";
import { NO_ENTERPRISE } from "../src/enterprise.ts";
import type { Env } from "../src/env.ts";
import { MeshRelayEvents } from "../src/mesh-relay-events.ts";

const migrations = { freePlan() {}, stationMembers() {}, stationCapFloor() {} };

function makeEnv(): Env {
  return {
    PUBLIC_ORIGIN: "https://cloud.example.test",
    RELAY_URL: "https://relay.example.test",
  } as unknown as Env;
}

function setupDirectory(sqlite: DatabaseSync, hasOrgSchema: boolean) {
  const sql = {
    exec(query: string, ...args: SQLInputValue[]) {
      if (/^\s*(SELECT|PRAGMA)\b/i.test(query)) {
        const rows = sqlite.prepare(query).all(...args);
        return { toArray: () => rows };
      }
      if (args.length === 0) sqlite.exec(query);
      else sqlite.prepare(query).run(...args);
      return { toArray: () => [] };
    },
  };
  const ctx = {
    storage: { sql, transactionSync: <T>(f: () => T) => f() },
    getWebSockets: () => [],
  } as unknown as DurableObjectState;
  const db = new DirectoryDb(ctx, makeEnv());
  initSchema(db, migrations);
  if (hasOrgSchema) {
    sqlite.exec("ALTER TABLE station_members ADD COLUMN access TEXT");
    db.enterprise = { ...NO_ENTERPRISE, hasOrgSchema: true };
  }

  const changedCalls: Array<{ workspace: string; stations: boolean }> = [];
  const host = {
    meshRelays: () => [],
    changed: (workspace: string, stations = false) => {
      changedCalls.push({ workspace, stations });
    },
  } as unknown as DirectoryHost;

  const sockets = new DirectorySockets(db, host, new MeshRelayEvents());
  return { sockets, changedCalls };
}

function waysRow(sqlite: DatabaseSync, workspace: string) {
  const row = sqlite
    .prepare("SELECT relays, ways_off, ways_at, ways_station FROM workspaces WHERE id = ?")
    .get(workspace) as {
    relays: string | null;
    ways_off: string | null;
    ways_at: number | null;
    ways_station: string | null;
  };
  return { ...row };
}

test("ways.put rejects non-members, normal one-way (rig=1), defensive legacy/anomalous one-way (rig=NULL), and rigs while accepting full stations", async () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const { sockets, changedCalls } = setupDirectory(sqlite, true);
    const full = "a".repeat(64);
    const onewayNullRig = "b".repeat(64);
    const onewayRig = "f".repeat(64);
    const rig = "c".repeat(64);
    const nonMember = "9".repeat(64);
    sqlite.exec(`
      INSERT INTO users (sub, email, name, created_at) VALUES ('u1', 'u1@example.test', 'U1', 1);
      INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'OrgWS', 'u1', 1);
      INSERT INTO stations (id, last_seen, version) VALUES ('${full}', 1, '1.0.0'), ('${onewayNullRig}', 1, '1.0.0'), ('${onewayRig}', 1, '1.0.0'), ('${rig}', 1, '1.0.0'), ('${nonMember}', 1, '1.0.0');
      INSERT INTO station_members (workspace, station, name, enrolled_by, enrolled_at, rig, access) VALUES
        ('w1', '${full}', 'full-st', 'u1', 1, NULL, NULL),
        ('w1', '${onewayRig}', 'oneway-normal', 'u1', 2, 1, 'oneway'),
        ('w1', '${onewayNullRig}', 'oneway-legacy-null-rig', 'u1', 2, NULL, 'oneway'),
        ('w1', '${rig}', 'rig-st', 'u1', 3, 1, NULL);
    `);

    const sent: string[] = [];
    // A station with no station_members row for the workspace must not write workspace ways.
    await sockets.said(
      nonMember,
      JSON.stringify({
        type: "ways.put",
        workspace: "w1",
        relays: ["https://nonmember.example"],
        off: ["lan"],
        at: 900,
        station: nonMember,
      }),
      (frame) => sent.push(frame),
    );
    assert.deepEqual(waysRow(sqlite, "w1"), { relays: null, ways_off: null, ways_at: null, ways_station: null });
    assert.deepEqual(changedCalls, []);

    // Normal production one-way binding (rig = 1, access = 'oneway') must be ignored.
    await sockets.said(
      onewayRig,
      JSON.stringify({
        type: "ways.put",
        workspace: "w1",
        relays: ["https://oneway-rig.example"],
        off: ["ours"],
        at: 950,
        station: onewayRig,
      }),
      (frame) => sent.push(frame),
    );
    assert.deepEqual(waysRow(sqlite, "w1"), { relays: null, ways_off: null, ways_at: null, ways_station: null });
    assert.deepEqual(changedCalls, []);

    // Defense-in-depth parity: legacy/invariant-violating (rig = NULL, access = 'oneway') row must also be ignored.
    await sockets.said(
      onewayNullRig,
      JSON.stringify({
        type: "ways.put",
        workspace: "w1",
        relays: ["https://rogue.example"],
        off: ["ours", "lan"],
        at: 1_000,
        station: onewayNullRig,
      }),
      (frame) => sent.push(frame),
    );
    assert.deepEqual(waysRow(sqlite, "w1"), {
      relays: null,
      ways_off: null,
      ways_at: null,
      ways_station: null,
    });
    assert.deepEqual(changedCalls, []);

    // Rig must remain ignored.
    await sockets.said(
      rig,
      JSON.stringify({
        type: "ways.put",
        workspace: "w1",
        relays: ["https://rig.example"],
        off: ["lan"],
        at: 1_500,
        station: rig,
      }),
      (frame) => sent.push(frame),
    );
    assert.deepEqual(waysRow(sqlite, "w1"), {
      relays: null,
      ways_off: null,
      ways_at: null,
      ways_station: null,
    });
    assert.deepEqual(changedCalls, []);

    // Full station updates workspace ways and notifies workspace members/stations.
    await sockets.said(
      full,
      JSON.stringify({
        type: "ways.put",
        workspace: "w1",
        relays: ["https://team-relay.example"],
        off: ["lan"],
        at: 2_000,
        station: full,
      }),
      (frame) => sent.push(frame),
    );
    assert.deepEqual(waysRow(sqlite, "w1"), {
      relays: JSON.stringify(["https://team-relay.example"]),
      ways_off: JSON.stringify(["lan"]),
      ways_at: 2_000,
      ways_station: full,
    });
    assert.deepEqual(changedCalls, [{ workspace: "w1", stations: true }]);

    // A newer timestamp from either normal (rig=1) or defensive (rig=NULL) one-way rows must still be ignored.
    for (const [station, at] of [
      [onewayRig, 8_500],
      [onewayNullRig, 9_000],
    ] as const) {
      await sockets.said(
        station,
        JSON.stringify({
          type: "ways.put",
          workspace: "w1",
          relays: [],
          off: ["tailnet"],
          at,
          station,
        }),
        (frame) => sent.push(frame),
      );
    }
    assert.deepEqual(waysRow(sqlite, "w1"), {
      relays: JSON.stringify(["https://team-relay.example"]),
      ways_off: JSON.stringify(["lan"]),
      ways_at: 2_000,
      ways_station: full,
    });
    assert.deepEqual(changedCalls, [{ workspace: "w1", stations: true }]);
    assert.deepEqual(sent, []);
  } finally {
    sqlite.close();
  }
});

test("ways.put works on open-core schema without an access column", async () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const { sockets, changedCalls } = setupDirectory(sqlite, false);
    const full = "d".repeat(64);
    const rig = "e".repeat(64);
    sqlite.exec(`
      INSERT INTO users (sub, email, name, created_at) VALUES ('u1', 'u1@example.test', 'U1', 1);
      INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'Home', 'u1', 1);
      INSERT INTO stations (id, last_seen, version) VALUES ('${full}', 1, '1.0.0'), ('${rig}', 1, '1.0.0');
      INSERT INTO station_members (workspace, station, name, enrolled_by, enrolled_at, rig) VALUES
        ('w1', '${full}', 'full-st', 'u1', 1, NULL),
        ('w1', '${rig}', 'rig-st', 'u1', 2, 1);
    `);

    await sockets.said(
      rig,
      JSON.stringify({ type: "ways.put", workspace: "w1", relays: ["https://rig.example"], off: [], at: 1_000, station: rig }),
      () => {},
    );
    assert.deepEqual(waysRow(sqlite, "w1"), { relays: null, ways_off: null, ways_at: null, ways_station: null });

    await sockets.said(
      full,
      JSON.stringify({ type: "ways.put", workspace: "w1", relays: ["https://home-relay.example"], off: ["lan"], at: 2_000, station: full }),
      () => {},
    );
    assert.deepEqual(waysRow(sqlite, "w1"), {
      relays: JSON.stringify(["https://home-relay.example"]),
      ways_off: JSON.stringify(["lan"]),
      ways_at: 2_000,
      ways_station: full,
    });
    assert.deepEqual(changedCalls, [{ workspace: "w1", stations: true }]);
  } finally {
    sqlite.close();
  }
});
