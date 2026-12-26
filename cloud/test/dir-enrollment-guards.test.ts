import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { digest, nowSeconds } from "../src/auth.ts";
import type { DirectoryHost } from "../src/directory/db.ts";
import { initSchema } from "../src/directory/schema.ts";
import { DirectoryStations } from "../src/directory/stations.ts";
import { DirectoryError } from "../src/directory/types.ts";
import type { Env } from "../src/env.ts";
import { directoryDb } from "./_directory-db.ts";
import { harness } from "./harness.ts";

const migrations = {
  freePlan() {},
  stationMembers() {},
  stationCapFloor() {},
};

function makeUnitHarness(caps = { stationCap: 2, rigCap: 2 }) {
  const sqlite = new DatabaseSync(":memory:");
  const env = {
    PUBLIC_ORIGIN: "https://cloud.example.test",
    RELAY_URL: "https://relay.example.test",
  } as unknown as Env;
  const db = directoryDb(sqlite, env);
  initSchema(db, migrations);

  const host = {
    stationCap: () => caps.stationCap,
    rigCap: () => caps.rigCap,
    locked: () => false,
    moved: () => false,
    managedEnrolled: () => {},
    activateReferral: () => [],
    tell: () => {},
    adminChanged: () => {},
    sendState: () => {},
    wakePersonLocks: () => {},
    delivered: async () => {},
    changed: () => null,
    disconnect: () => {},
    frame: () => null,
    opened: () => 1,
    said: async () => {},
    authorizePersonLockAsks: () => [],
    deliver: () => {},
    presence: () => [],
    recordAuditRow: () => ({ at: nowSeconds(), target: "", detail: "" }),
    emitAudit: () => {},
  } as unknown as DirectoryHost;

  const stations = new DirectoryStations(db, host);
  return { sqlite, db, stations };
}

/**
 * Deterministically intercepts the next `crypto.subtle.digest` call and runs `interleave()`
 * while the async hash is suspended (modeling a concurrent Durable Object RPC turn).
 */
async function duringDigest<T>(t: TestContext, interleave: () => void, run: () => Promise<T>): Promise<T> {
  const realDigest = crypto.subtle.digest.bind(crypto.subtle);
  let armed = true;
  const mock = t.mock.method(crypto.subtle, "digest", async (...args: Parameters<typeof crypto.subtle.digest>) => {
    const out = await realDigest(...args);
    if (armed) {
      armed = false;
      interleave();
    }
    return out;
  });
  try {
    return await run();
  } finally {
    mock.mock.restore();
  }
}

async function assertDirectoryError(promise: Promise<unknown>, status: number, code: string): Promise<void> {
  await assert.rejects(
    promise,
    (error: unknown) => error instanceof DirectoryError && error.status === status && error.code === code,
    `expected DirectoryError(${status}, ${code})`,
  );
}

test("createEnrollment refuses and writes no row when workspace is deleted during digest", async (t) => {
  const { sqlite, db, stations } = makeUnitHarness();
  try {
    db.run("INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', 1000)");
    db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'Alpha', 'u1', 1000)");
    db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES ('w1', 'u1', 'owner', 1000)");

    await assertDirectoryError(
      duringDigest(
        t,
        () => {
          db.run("DELETE FROM members WHERE workspace = 'w1'");
          db.run("DELETE FROM enrollments WHERE workspace = 'w1'");
          db.run("DELETE FROM workspaces WHERE id = 'w1'");
        },
        () => stations.createEnrollment("u1", "w1", "willow"),
      ),
      404,
      "workspace_not_found",
    );
    assert.equal(db.one("SELECT COUNT(*) AS n FROM enrollments")?.n, 0);
  } finally {
    sqlite.close();
  }
});

test("createEnrollment refuses when manager is demoted or removed during digest", async (t) => {
  const { sqlite, db, stations } = makeUnitHarness();
  try {
    db.run("INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', 1000), ('u2', 'u2@example.test', 'u2@example.test', 'U2', 1000)");
    db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'Alpha', 'u1', 1000)");
    db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES ('w1', 'u1', 'owner', 1000), ('w1', 'u2', 'admin', 1000)");

    await assertDirectoryError(
      duringDigest(
        t,
        () => {
          db.run("UPDATE members SET role = 'member' WHERE workspace = 'w1' AND sub = 'u2'");
        },
        () => stations.createEnrollment("u2", "w1", "box-a"),
      ),
      403,
      "forbidden",
    );
    assert.equal(db.one("SELECT COUNT(*) AS n FROM enrollments")?.n, 0);

    db.run("UPDATE members SET role = 'admin' WHERE workspace = 'w1' AND sub = 'u2'");
    await assertDirectoryError(
      duringDigest(
        t,
        () => {
          db.run("DELETE FROM members WHERE workspace = 'w1' AND sub = 'u2'");
        },
        () => stations.createEnrollment("u2", "w1", "box-b"),
      ),
      404,
      "workspace_not_found",
    );
    assert.equal(db.one("SELECT COUNT(*) AS n FROM enrollments")?.n, 0);
  } finally {
    sqlite.close();
  }
});

test("createEnrollment(alone=true) refuses with not_alone when workspace stops being solo during digest", async (t) => {
  const { sqlite, db, stations } = makeUnitHarness();
  try {
    db.run("INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', 1000), ('u2', 'u2@example.test', 'u2@example.test', 'U2', 1000)");
    db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'Solo', 'u1', 1000)");
    db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES ('w1', 'u1', 'owner', 1000)");

    await assertDirectoryError(
      duringDigest(
        t,
        () => {
          db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES ('w1', 'u2', 'member', 1001)");
        },
        () => stations.createEnrollment("u1", "w1", "laptop", true, "st-1"),
      ),
      409,
      "not_alone",
    );
    assert.equal(db.one("SELECT COUNT(*) AS n FROM enrollments")?.n, 0);
  } finally {
    sqlite.close();
  }
});

test("createEnrollment and createRigEnrollment refuse when cap fills during digest", async (t) => {
  const { sqlite, db, stations } = makeUnitHarness({ stationCap: 1, rigCap: 1 });
  try {
    db.run("INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', 1000)");
    db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'Capped', 'u1', 1000)");
    db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES ('w1', 'u1', 'owner', 1000)");

    await assertDirectoryError(
      duringDigest(
        t,
        () => {
          db.run("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig) VALUES ('w1', 'st-1', 'S1', 1001, 'u1', NULL)");
        },
        () => stations.createEnrollment("u1", "w1", "S2"),
      ),
      429,
      "too_many_stations",
    );
    assert.equal(db.one("SELECT COUNT(*) AS n FROM enrollments")?.n, 0);

    await assertDirectoryError(
      duringDigest(
        t,
        () => {
          db.run("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig) VALUES ('w1', 'rig-1', 'R1', 1001, 'u1', 1)");
        },
        () => stations.createRigEnrollment("u1", "w1", "R2"),
      ),
      429,
      "too_many_rigs",
    );
    assert.equal(db.one("SELECT COUNT(*) AS n FROM enrollments")?.n, 0);
  } finally {
    sqlite.close();
  }
});

test("createProvisionedEnrollment returns null when key is revoked or workspace is deleted during digest, and enforces station cap", async (t) => {
  const { sqlite, db, stations } = makeUnitHarness({ stationCap: 1, rigCap: 1 });
  try {
    const now = nowSeconds();
    const keyHash1 = await digest("sfpk_test_key_one");
    const keyHash2 = await digest("sfpk_test_key_two");
    db.run("INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', ?)", now);
    db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'Fleet1', 'u1', ?), ('w2', 'Fleet2', 'u1', ?)", now, now);
    db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES ('w1', 'u1', 'owner', ?), ('w2', 'u1', 'owner', ?)", now, now);
    db.run(
      "INSERT INTO provision_keys (id, workspace, name, prefix, key_hash, created_by, created_at, expires_at, last_used_at, revoked_at) VALUES ('pk_1', 'w1', 'K1', 'sfpk_test_ke', ?, 'u1', ?, NULL, NULL, NULL), ('pk_2', 'w2', 'K2', 'sfpk_test_ke', ?, 'u1', ?, NULL, NULL, NULL)",
      keyHash1, now, keyHash2, now,
    );

    const revokedResult = await duringDigest(
      t,
      () => {
        db.run("UPDATE provision_keys SET revoked_at = ? WHERE id = 'pk_1'", now);
      },
      () => stations.createProvisionedEnrollment(keyHash1, "m-001"),
    );
    assert.equal(revokedResult, null);
    assert.equal(db.one("SELECT COUNT(*) AS n FROM enrollments")?.n, 0);
    assert.equal(db.one("SELECT last_used_at FROM provision_keys WHERE id = 'pk_1'")?.last_used_at, null);

    // Unrevoke pk_1 and test station cap filling during digest.
    db.run("UPDATE provision_keys SET revoked_at = NULL WHERE id = 'pk_1'");
    await assertDirectoryError(
      duringDigest(
        t,
        () => {
          db.run("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig) VALUES ('w1', 'st-1', 'S1', ?, 'u1', NULL)", now);
        },
        () => stations.createProvisionedEnrollment(keyHash1, "m-002"),
      ),
      429,
      "too_many_stations",
    );
    assert.equal(db.one("SELECT COUNT(*) AS n FROM enrollments")?.n, 0);

    // Workspace deleted during digest returns null (never inserts an orphan enrollment).
    const deletedResult = await duringDigest(
      t,
      () => {
        db.run("DELETE FROM provision_keys WHERE workspace = 'w2'");
        db.run("DELETE FROM workspaces WHERE id = 'w2'");
      },
      () => stations.createProvisionedEnrollment(keyHash2, "m-003"),
    );
    assert.equal(deletedResult, null);
    assert.equal(db.one("SELECT COUNT(*) AS n FROM enrollments")?.n, 0);
  } finally {
    sqlite.close();
  }
});

test("enrollment base path refuses when workspace is deleted during digest", async (t) => {
  const { sqlite, db, stations } = makeUnitHarness();
  try {
    db.run("INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', 1000)");
    db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'Managed', 'u1', 1000)");

    await assertDirectoryError(
      duringDigest(
        t,
        () => {
          db.run("DELETE FROM workspaces WHERE id = 'w1'");
        },
        () => stations.enrollment("u1", "w1", "Serverless 1234"),
      ),
      404,
      "workspace_not_found",
    );
    assert.equal(db.one("SELECT COUNT(*) AS n FROM enrollments")?.n, 0);
  } finally {
    sqlite.close();
  }
});

test("enroll rejects an orphaned enrollment for a deleted workspace without committing station rows", async () => {
  const { sqlite, db, stations } = makeUnitHarness();
  try {
    const token = "orphan_token_for_deleted_workspace";
    const hash = await digest(token);
    const expires = nowSeconds() + 3600;
    db.run(
      "INSERT INTO enrollments (token_hash, workspace, name, created_by, expires_at, rig, alone) VALUES (?, 'deleted-ws', 'Ghost', 'u1', ?, NULL, NULL)",
      hash, expires,
    );

    await assertDirectoryError(
      stations.enroll(token, "aa".repeat(32), "0.5.0"),
      404,
      "enrollment_not_found",
    );
    assert.equal(db.one("SELECT COUNT(*) AS n FROM enrollments")?.n, 0, "stale orphan enrollment row is cleaned up");
    assert.equal(db.one("SELECT COUNT(*) AS n FROM station_members")?.n, 0, "no orphan station_members row committed");
    assert.equal(db.one("SELECT COUNT(*) AS n FROM stations")?.n, 0, "no orphan stations row committed");
    assert.equal(db.one("SELECT COUNT(*) AS n FROM enrolled_stations")?.n, 0, "no orphan enrolled_stations row committed");
  } finally {
    sqlite.close();
  }
});

test("Miniflare end-to-end: manager, rig, and provisioned enrollments succeed and update last_used_at", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const alice = h.as(aliceTokens);
    const ws = ((await (await alice("POST", "/v1/workspaces", { name: "Live" })).json()) as { id: string }).id;

    // Provisioning key enrollment succeeds and records last_used_at.
    const pk = (await (await alice("POST", `/v1/workspaces/${ws}/provision-keys`, { name: "Fleet" })).json()) as { id: string; key: string };
    const provRes = await h.fetch("/v1/provision/enrollments", {
      method: "POST",
      headers: { authorization: `Bearer ${pk.key}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "node-a" }),
    });
    assert.equal(provRes.status, 200);
    const provBody = (await provRes.json()) as { workspace: string; token: string };
    assert.equal(provBody.workspace, ws);
    const listed = (await (await alice("GET", `/v1/workspaces/${ws}/provision-keys`)).json()) as { keys: Array<{ id: string; last_used_at: number | null }> };
    assert.equal(listed.keys.find((k) => k.id === pk.id)?.last_used_at, h.now());

    // Manager and rig enrollments succeed normally.
    assert.equal((await alice("POST", `/v1/workspaces/${ws}/enrollments`, { name: "box-1" })).status, 200);
    assert.equal((await alice("POST", `/v1/workspaces/${ws}/rigs/enrollments`, { name: "rig-1" })).status, 200);
  } finally {
    await h.close();
  }
});
