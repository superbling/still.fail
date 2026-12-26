import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { exportPKCS8, generateKeyPair } from "jose";

import { activityPushes, completeActivityEnd, liveRegistration, saveActivity } from "../src/liveActivity.ts";
import { directoryDb } from "./_directory-db.ts";
import { harness, type OutboundRequest } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

const WS = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const SUB = "sub-1";
const SID = "sid-1";
const EMAIL = "alice@example.test";
const APP = "fail.still.iphone";
const GROUP = "11111111-1111-4111-8111-111111111111";
const ROW1_ID = "22222222-2222-4222-8222-222222222222";
const TOKEN1 = "aa".repeat(32);
const TOKEN2 = "bb".repeat(32);
const hex64 = (ch: string, n: number) => (ch + n.toString(16).padStart(4, "0")).padEnd(64, "0");
const ROW1_TAG = hex64("a", 1);
const TAG_B = hex64("b", 1);
const TAG_C = hex64("c", 1);

async function makeStationKey() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}
type Station = Awaited<ReturnType<typeof makeStationKey>>;

async function enrollStation(h: Harness, owner: Awaited<ReturnType<Harness["login"]>>, wsId: string, name: string): Promise<Station> {
  const enrollment = (await (await h.as(owner)("POST", `/v1/workspaces/${wsId}/enrollments`, { name })).json()) as { token: string };
  const station = await makeStationKey();
  const response = await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      token: enrollment.token,
      station: station.id,
      signature: await station.sign(`stillfail-station-enroll-v1:${h.origin}:${enrollment.token}:${station.id}`),
    }),
  });
  assert.equal(response.status, 200);
  return station;
}

async function notifyWhole(h: Harness, station: Station, payload: Record<string, unknown>) {
  const body = JSON.stringify(payload);
  const ts = h.now();
  const digest = createHash("sha256").update(body).digest("hex");
  const headers = {
    "content-type": "application/json",
    "x-stillfail-station": station.id,
    "x-stillfail-ts": String(ts),
    "x-stillfail-signature": await station.sign(`stillfail-station-notify-v1:${h.origin}:${station.id}:${ts}:${digest}`),
  };
  return h.fetch("/v1/stations/notify", { method: "POST", headers, body });
}

function makeSqliteDirDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE users (sub TEXT PRIMARY KEY, email TEXT NOT NULL, email_lower TEXT NOT NULL);
    CREATE TABLE members (workspace TEXT NOT NULL, sub TEXT NOT NULL, PRIMARY KEY (workspace, sub));
    CREATE TABLE stations (id TEXT PRIMARY KEY);
    CREATE TABLE station_workspaces (station TEXT NOT NULL, workspace TEXT NOT NULL, PRIMARY KEY (station, workspace));
    CREATE TABLE activity_push (
      sub TEXT NOT NULL,
      sid TEXT NOT NULL,
      workspace TEXT NOT NULL,
      expires INTEGER NOT NULL,
      token TEXT,
      snapshot TEXT NOT NULL,
      PRIMARY KEY (sub, sid)
    );
  `);
  sqlite.prepare("INSERT INTO users (sub, email, email_lower) VALUES (?, ?, ?)").run(SUB, EMAIL, EMAIL.toLowerCase());
  sqlite.prepare("INSERT INTO members (workspace, sub) VALUES (?, ?)").run(WS, SUB);
  for (const st of ["st-a", "st-b", "st-old", "st-c"]) {
    sqlite.prepare("INSERT INTO stations (id) VALUES (?)").run(st);
    sqlite.prepare("INSERT INTO station_workspaces (station, workspace) VALUES (?, ?)").run(st, WS);
  }
  const db = directoryDb(sqlite);
  const stub = db as unknown as { memberships: (s: string) => string[]; lowerEmails: () => void };
  stub.memberships = () => [WS];
  stub.lowerEmails = () => {};
  const stored = () => {
    const row = sqlite.prepare("SELECT snapshot FROM activity_push WHERE sub = ? AND sid = ?").get(SUB, SID) as { snapshot: string } | undefined;
    return row ? JSON.parse(row.snapshot) : null;
  };
  return { db, stored };
}

function makeReg(opts: {
  revision: number;
  now: number;
  since: number;
  token?: string;
  b: { phase: string; order?: number | null };
  c: { phase: string; order?: number | null };
  omitTurns?: boolean;
}) {
  const agents: Record<string, string> = { [TAG_B]: opts.b.phase, [TAG_C]: opts.c.phase };
  const sorted = Object.keys(agents).sort();
  const orders: Record<string, number | null | undefined> = { [TAG_B]: opts.b.order, [TAG_C]: opts.c.order };
  const row: Record<string, unknown> = {
    id: ROW1_ID,
    number: 1,
    phase: opts.b.phase === "running" || opts.c.phase === "running" ? "running" : opts.b.phase === "failed" || opts.c.phase === "failed" ? "failed" : "done",
    since: opts.since,
    tag: ROW1_TAG,
    agents,
  };
  if (!opts.omitTurns && (opts.b.order !== undefined || opts.c.order !== undefined)) {
    row.turns = sorted.map((t) => orders[t] ?? null);
  }
  return {
    kind: "liveactivity",
    workspace: WS,
    revision: opts.revision,
    registration: {
      kind: "liveactivity",
      group: GROUP,
      app: APP,
      sandbox: false,
      token: opts.token ?? TOKEN1,
      expires: opts.now + 3600_000,
      rows: [row],
    },
  };
}

test("liveRegistration validates optional row.turns (sorted-tag aligned) and row.turn", () => {
  const now = 1_766_700_000_000;
  // Valid multi-agent with sorted-tag `turns` and a null gap
  const ok = liveRegistration(makeReg({ revision: now, now, since: now, b: { phase: "running", order: now * 2 }, c: { phase: "done", order: null } }), now);
  assert.ok(ok);
  assert.equal((ok.rows[0]!.agents![TAG_B] as { order?: number }).order, now * 2);
  assert.equal((ok.rows[0]!.agents![TAG_C] as { order?: number }).order, undefined);

  // Wrong `turns` length -> rejected
  const badLen = makeReg({ revision: now, now, since: now, b: { phase: "running", order: 2 }, c: { phase: "done", order: 4 } });
  (badLen.registration.rows[0] as Record<string, unknown>).turns = [2];
  assert.equal(liveRegistration(badLen, now), null);

  // Non-positive or non-integer `turns` element -> rejected
  for (const bad of [0, -2, 1.5, "2", Number.MAX_SAFE_INTEGER + 1]) {
    const badEl = makeReg({ revision: now, now, since: now, b: { phase: "running", order: 2 }, c: { phase: "done", order: 4 } });
    (badEl.registration.rows[0] as Record<string, unknown>).turns = [bad, 4];
    assert.equal(liveRegistration(badEl, now), null);
  }

  // Valid single-agent `row.turn` and invalid `row.turn`
  const single = {
    kind: "liveactivity",
    workspace: WS,
    revision: now,
    registration: {
      kind: "liveactivity",
      group: GROUP,
      app: APP,
      token: TOKEN1,
      expires: now + 600_000,
      rows: [{ id: ROW1_ID, number: 1, phase: "running", since: now, tag: ROW1_TAG, turn: now * 2 }],
    },
  };
  const parsedSingle = liveRegistration(single, now);
  assert.ok(parsedSingle);
  assert.equal((parsedSingle.rows[0] as { order?: number }).order, now * 2);

  const badSingle = structuredClone(single);
  (badSingle.registration.rows[0] as Record<string, unknown>).turn = 0;
  assert.equal(liveRegistration(badSingle, now), null);
});

test("saveActivity + activityPushes: monotonic per-agent activity_seq handles cancel (with rotation), Path A/B retries, same-ms, stale running, and Old Station move", () => {
  const T0 = 1_766_700_000_000;

  // 1. Monotonic cancel-queued (0/1/2 cancels, both with & without token rotation) + new turn across move
  for (const drops of [0, 1, 2]) {
    const { db, stored } = makeSqliteDirDb();
    let seqC = T0;
    saveActivity(db, SUB, SID, liveRegistration(makeReg({ revision: T0 + 2, now: T0 + 2, since: T0, b: { phase: "running", order: T0 }, c: { phase: "done", order: seqC } }), T0 + 2)!);
    for (let i = 0; i < drops; i++) {
      const queuedSeq = ++seqC;
      saveActivity(
        db,
        SUB,
        SID,
        liveRegistration(makeReg({ revision: T0 + 3 + i * 2, now: T0 + 3 + i * 2, since: T0, token: i % 2 === 0 ? TOKEN1 : TOKEN2, b: { phase: "running", order: T0 }, c: { phase: "running", order: queuedSeq } }), T0 + 3 + i * 2)!,
      );
      // Delayed Station push from old turn C@T0 MUST be rejected while queued at queuedSeq
      assert.equal(activityPushes(db, "st-a", WS, [{ to: [EMAIL], tag: TAG_C, phase: "done", at: T0 + 50_000, order: T0 }], T0 + 50_000).length, 0);
      assert.equal(stored().rows[0].agents[TAG_C].phase, "running");
      // Cancel queued bumps activity_seq monotonically (`++seqC`) WITH token rotation -> accepted!
      const cancelSeq = ++seqC;
      saveActivity(
        db,
        SUB,
        SID,
        liveRegistration(makeReg({ revision: T0 + 4 + i * 2, now: T0 + 4 + i * 2, since: T0, token: i % 2 === 0 ? TOKEN2 : TOKEN1, b: { phase: "running", order: T0 }, c: { phase: "done", order: cancelSeq } }), T0 + 4 + i * 2)!,
      );
      assert.equal(stored().rows[0].agents[TAG_C].phase, "done");
      assert.equal(stored().rows[0].agents[TAG_C].order, cancelSeq);
    }
    // After move, new turn starts at `++seqC` with unchanged row.since & token rotation -> accepted!
    const nextTurnSeq = ++seqC;
    saveActivity(
      db,
      SUB,
      SID,
      liveRegistration(makeReg({ revision: T0 + 100, now: T0 + 100, since: T0, token: TOKEN1, b: { phase: "running", order: T0 }, c: { phase: "running", order: nextTurnSeq } }), T0 + 100)!,
    );
    assert.equal(stored().rows[0].agents[TAG_C].phase, "running");
    assert.equal(stored().rows[0].agents[TAG_C].order, nextTurnSeq);
    // Delayed T1 done (F-05 future `at`) -> rejected; B finishing -> no `end`; C finishing T2 -> `end`
    assert.equal(activityPushes(db, "st-a", WS, [{ to: [EMAIL], tag: TAG_C, phase: "done", at: T0 + 50_000, order: T0 }], T0 + 50_000).length, 0);
    assert.equal(activityPushes(db, "st-a", WS, [{ to: [EMAIL], tag: TAG_B, phase: "done", at: T0 + 101, order: T0 }], T0 + 101).length, 0);
    const end = activityPushes(db, "st-c", WS, [{ to: [EMAIL], tag: TAG_C, phase: "done", at: T0 + 102, order: nextTurnSeq + 1 }], T0 + 102);
    assert.equal(end.length === 1 && end[0]!.aps.event === "end", true);
  }

  // 2. Locked-phone non-turn failure (compact_chat / rollback) AND Path A persisted failure
  //    bump activity_seq monotonically (`T0+2 > T0+1`), ending locked phones cleanly, while
  //    subsequent re-queue bumps to `T0+3` (defeating both early and delayed `failed` even with F-05 future `at`)!
  for (const locked of [true, false]) {
    const { db: dbLk, stored: storedLk } = makeSqliteDirDb();
    saveActivity(dbLk, SUB, SID, liveRegistration(makeReg({ revision: T0 + 1, now: T0 + 1, since: T0, b: { phase: "running", order: T0 }, c: { phase: "running", order: T0 + 1 } }), T0 + 1)!);
    if (!locked) {
      saveActivity(dbLk, SUB, SID, liveRegistration(makeReg({ revision: T0 + 2, now: T0 + 2, since: T0, b: { phase: "running", order: T0 }, c: { phase: "done", order: T0 + 2 } }), T0 + 2)!);
    }
    const pFail = activityPushes(dbLk, "st-a", WS, [{ to: [EMAIL], tag: TAG_C, phase: "failed", at: T0 + 3, order: T0 + 2 }], T0 + 3);
    assert.equal(storedLk().rows[0].agents[TAG_C].phase, "failed");
    const pB = activityPushes(dbLk, "st-a", WS, [{ to: [EMAIL], tag: TAG_B, phase: "done", at: T0 + 4, order: T0 }], T0 + 4);
    assert.deepEqual([...pFail, ...pB].map((p) => p.aps.event), ["end"]);
  }

  for (const mode of ["before", "delayed_f05"] as const) {
    const { db: dbA, stored: storedA } = makeSqliteDirDb();
    saveActivity(dbA, SUB, SID, liveRegistration(makeReg({ revision: T0 + 1, now: T0 + 1, since: T0, b: { phase: "running", order: T0 }, c: { phase: "running", order: T0 + 1 } }), T0 + 1)!);
    if (mode === "before") {
      activityPushes(dbA, "st-a", WS, [{ to: [EMAIL], tag: TAG_C, phase: "failed", at: T0 + 2, order: T0 + 2 }], T0 + 2);
      assert.equal(storedA().rows[0].agents[TAG_C].phase, "failed");
    }
    saveActivity(dbA, SUB, SID, liveRegistration(makeReg({ revision: T0 + 3, now: T0 + 3, since: T0, token: TOKEN2, b: { phase: "running", order: T0 }, c: { phase: "running", order: T0 + 3 } }), T0 + 3)!);
    if (mode === "delayed_f05") {
      activityPushes(dbA, "st-a", WS, [{ to: [EMAIL], tag: TAG_C, phase: "failed", at: T0 + 35_000, order: T0 + 2 }], T0 + 35_000);
    }
    assert.equal(storedA().rows[0].agents[TAG_C].phase, "running");
    assert.equal(activityPushes(dbA, "st-a", WS, [{ to: [EMAIL], tag: TAG_B, phase: "done", at: T0 + 40_000, order: T0 }], T0 + 40_000).length, 0);
  }

  // 3. Un-ordered Old Station push clears stale order so delayed pre-move notice cannot kill Old Station turn,
  //    AND a stale same-token phone registration cannot overwrite Old Station's newer push (`oldAgent.at > revision`).
  const { db: dbOld, stored: storedOld } = makeSqliteDirDb();
  saveActivity(dbOld, SUB, SID, liveRegistration(makeReg({ revision: T0 + 11, now: T0 + 11, since: T0, b: { phase: "running", order: T0 }, c: { phase: "done", order: T0 + 2 } }), T0 + 11)!);
  activityPushes(dbOld, "st-old", WS, [{ to: [EMAIL], tag: TAG_C, phase: "running", at: T0 + 51 }], T0 + 51);
  assert.equal(storedOld().rows[0].agents[TAG_C].phase, "running");
  assert.equal(storedOld().rows[0].agents[TAG_C].order, undefined);
  activityPushes(dbOld, "st-a", WS, [{ to: [EMAIL], tag: TAG_C, phase: "done", at: T0 + 10, order: T0 + 2 }], T0 + 52);
  assert.equal(storedOld().rows[0].agents[TAG_C].phase, "running");
  // Stale phone reading with revision < Old Station push `at` MUST NOT revert C back to `done`!
  saveActivity(dbOld, SUB, SID, liveRegistration(makeReg({ revision: T0 + 20, now: T0 + 52, since: T0, b: { phase: "running", order: T0 }, c: { phase: "done", order: T0 + 2 } }), T0 + 52)!);
  assert.equal(storedOld().rows[0].agents[TAG_C].phase, "running");
  assert.equal(storedOld().rows[0].agents[TAG_C].order, undefined);

  // 4. Pre-first-turn cancel (queue=1 -> cancel=2 with token rotation) + single-agent row.turn
  const { db: dbZero, stored: storedZero } = makeSqliteDirDb();
  saveActivity(dbZero, SUB, SID, liveRegistration(makeReg({ revision: T0 + 2, now: T0 + 2, since: T0, b: { phase: "running", order: T0 }, c: { phase: "running", order: 1 } }), T0 + 2)!);
  saveActivity(dbZero, SUB, SID, liveRegistration(makeReg({ revision: T0 + 3, now: T0 + 3, since: T0, token: TOKEN2, b: { phase: "running", order: T0 }, c: { phase: "done", order: 2 } }), T0 + 3)!);
  assert.equal(storedZero().rows[0].agents[TAG_C].phase, "done");

  const { db: dbSingle, stored: storedSingle } = makeSqliteDirDb();
  saveActivity(
    dbSingle,
    SUB,
    SID,
    liveRegistration(
      {
        kind: "liveactivity",
        workspace: WS,
        revision: T0 + 1,
        registration: { kind: "liveactivity", group: GROUP, app: APP, token: TOKEN1, expires: T0 + 600_000, rows: [{ id: ROW1_ID, number: 1, phase: "running", since: T0, tag: ROW1_TAG, turn: 1 }] },
      },
      T0 + 1,
    )!,
  );
  saveActivity(
    dbSingle,
    SUB,
    SID,
    liveRegistration(
      {
        kind: "liveactivity",
        workspace: WS,
        revision: T0 + 2,
        registration: { kind: "liveactivity", group: GROUP, app: APP, token: TOKEN2, expires: T0 + 600_000, rows: [{ id: ROW1_ID, number: 1, phase: "done", since: T0, tag: ROW1_TAG, turn: 2 }] },
      },
      T0 + 2,
    )!,
  );
  assert.equal(storedSingle().rows[0].phase, "done");

  // 5. Same-ms stale running resurrection blocked on both activityPushes and saveActivity
  const { db: dbRes, stored: storedRes } = makeSqliteDirDb();
  saveActivity(dbRes, SUB, SID, liveRegistration(makeReg({ revision: T0 + 1, now: T0 + 1, since: T0, b: { phase: "running", order: T0 }, c: { phase: "running", order: T0 } }), T0 + 1)!);
  activityPushes(dbRes, "st-a", WS, [{ to: [EMAIL], tag: TAG_C, phase: "done", at: T0 + 2, order: T0 }], T0 + 2);
  assert.equal(storedRes().rows[0].agents[TAG_C].phase, "done");
  activityPushes(dbRes, "st-a", WS, [{ to: [EMAIL], tag: TAG_C, phase: "running", at: T0 + 10, order: T0 }], T0 + 10);
  assert.equal(storedRes().rows[0].agents[TAG_C].phase, "done");
  saveActivity(dbRes, SUB, SID, liveRegistration(makeReg({ revision: T0 + 12, now: T0 + 12, since: T0, b: { phase: "running", order: T0 }, c: { phase: "running", order: T0 } }), T0 + 12)!);
  assert.equal(storedRes().rows[0].agents[TAG_C].phase, "done");
});

test("Live Activity E2E (Miniflare): /v1/push turns + /v1/stations/notify turnOrder defeat late F-05 notice, token rotation, cancel+move, and preserve legacy compat", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const topic = "fail.still.iphone";
  const got: OutboundRequest[] = [];
  const h = await harness({
    apns: JSON.stringify({ topic, keyId: "LA99999999", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }),
    push: (req) => {
      got.push(req);
      return { status: 201 };
    },
  });
  try {
    const aliceTokens = await h.login("alice");
    const wsId = ((await (await h.as(aliceTokens)("POST", "/v1/workspaces", { name: "Home" })).json()) as { id: string }).id;
    const station = await enrollStation(h, aliceTokens, wsId, "station-a");
    const nextStation = await enrollStation(h, aliceTokens, wsId, "station-c");
    const now = h.now() * 1000;
    const keyB = "chat:c-" + "1".repeat(32);
    const keyC = "chat:c-" + "2".repeat(32);
    const tagOf = (session: string) => createHash("sha256").update(wsId + "/" + session).digest("hex");
    const tagB = tagOf(keyB);
    const tagC = tagOf(keyC);
    const sorted = [tagB, tagC].sort();
    const rowId = crypto.randomUUID();
    const group = crypto.randomUUID();

    const postReg = async (revision: number, token: string, cPhase: string, cOrder: number) => {
      const orders: Record<string, number> = { [tagB]: now, [tagC]: cOrder };
      const res = await h.fetch("/v1/push", {
        method: "POST",
        headers: { authorization: `Bearer ${aliceTokens.access_token}`, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "liveactivity",
          workspace: wsId,
          revision,
          registration: {
            group,
            app: topic,
            token,
            expires: now + 600_000,
            rows: [
              {
                id: rowId,
                number: 1,
                phase: "running",
                since: now,
                tag: tagB,
                agents: { [tagB]: "running", [tagC]: cPhase },
                turns: sorted.map((t) => orders[t]),
              },
            ],
          },
        }),
      });
      assert.equal(res.status, 204);
    };

    const livePushes = () => got.filter((r) => r.headers["apns-push-type"] === "liveactivity").map((r) => JSON.parse(new TextDecoder().decode(r.body)).aps);

    // 1. Register B running@now, C done@now; queue C@(now+1); cancel C@(now+2) WITH token rotation
    await postReg(now + 1, "aa".repeat(32), "done", now);
    await postReg(now + 2, "aa".repeat(32), "running", now + 1);
    await postReg(now + 3, "bb".repeat(32), "done", now + 2);

    // 2. C moves to nextStation and starts T2 at (now+3) with unchanged row.since & token rotation
    await postReg(now + 4, "cc".repeat(32), "running", now + 3);

    // 3. Delayed T1 `done` from old station carrying F-05 `at = now + 30_000` (30s ahead!) & `turnOrder = now` -> REJECTED!
    //    Also verify ordinary notice delivery preserves `at` untouched (`F-05`).
    assert.equal(
      (
        await notifyWhole(h, station, {
          notices: [{ to: ["alice@example.test"], kind: "done", session: keyC, title: "Chat", text: "Done T1", at: now + 30_000, turnOrder: now }],
        })
      ).status,
      200,
    );
    // 4. B finishes on old station -> C is STILL running T2 -> MUST NOT end!
    assert.equal(
      (
        await notifyWhole(h, station, {
          notices: [{ to: ["alice@example.test"], kind: "done", session: keyB, title: "Chat", text: "Done B", at: now + 5, turnOrder: now }],
        })
      ).status,
      200,
    );
    assert.equal(livePushes().length, 0, "activity stays alive while C runs T2 on nextStation");

    // 5. Dismiss resumed with `turnOrder` works over wire, and C finishing T2 on nextStation ends cleanly!
    assert.equal(
      (
        await notifyWhole(h, nextStation, {
          notices: [],
          dismiss: [{ to: ["alice@example.test"], session: keyC, at: now + 6, resumed: true, turnOrder: now + 3 }],
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await notifyWhole(h, nextStation, {
          notices: [{ to: ["alice@example.test"], kind: "done", session: keyC, title: "Chat", text: "Done T2", at: now + 7, turnOrder: now + 4 }],
        })
      ).status,
      200,
    );
    const pushes = livePushes();
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].event, "end");
  } finally {
    await h.close();
  }
});

test("POST /v1/stations/notify activities settles locked phone (compact-ok, rollback-local) with zero alert pushes", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const topic = "fail.still.iphone";
  const got: OutboundRequest[] = [];
  const h = await harness({
    apns: JSON.stringify({ topic, keyId: "LA99999999", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }),
    push: (req) => {
      got.push(req);
      return { status: 201 };
    },
  });
  try {
    const aliceTokens = await h.login("alice");
    const wsId = ((await (await h.as(aliceTokens)("POST", "/v1/workspaces", { name: "Home" })).json()) as { id: string }).id;
    const station = await enrollStation(h, aliceTokens, wsId, "station-a");
    const now = h.now() * 1000;

    // Register a normal APNs alert device for alice too so we prove `activities` sends ZERO alerts or dismissals!
    const apnsReg = await h.fetch("/v1/push", {
      method: "POST",
      headers: { authorization: `Bearer ${aliceTokens.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ kind: "apns", token: "ee".repeat(32), sandbox: false }),
    });
    assert.equal(apnsReg.status, 204);

    const keyB = "chat:c-" + "1".repeat(32);
    const keyC = "chat:c-" + "2".repeat(32);
    const tagOf = (session: string) => createHash("sha256").update(wsId + "/" + session).digest("hex");
    const tagB = tagOf(keyB);
    const tagC = tagOf(keyC);
    const sorted = [tagB, tagC].sort();

    for (const scenario of [
      { label: "compact-ok", phase: "done" as const, rowId: "33333333-3333-4333-8333-333333333331", group: "44444444-4444-4444-8444-444444444441", token: "11".repeat(32), base: now + 10 },
      { label: "rollback-local", phase: "failed" as const, rowId: "33333333-3333-4333-8333-333333333332", group: "44444444-4444-4444-8444-444444444442", token: "22".repeat(32), base: now + 100 },
    ]) {
      got.length = 0;
      const orders: Record<string, number> = { [tagB]: scenario.base * 2, [tagC]: scenario.base * 2 + 1 };
      const reg = await h.fetch("/v1/push", {
        method: "POST",
        headers: { authorization: `Bearer ${aliceTokens.access_token}`, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "liveactivity",
          workspace: wsId,
          revision: scenario.base + 1,
          registration: {
            group: scenario.group,
            app: topic,
            token: scenario.token,
            expires: now + 600_000,
            rows: [
              {
                id: scenario.rowId,
                number: 1,
                phase: "running",
                since: now,
                tag: tagB,
                agents: { [tagB]: "running", [tagC]: "running" },
                turns: sorted.map((t) => orders[t]),
              },
            ],
          },
        }),
      });
      assert.equal(reg.status, 204);

      // Station sends silent Live-Activity-only settlement (`notices: []`, `activities: [...]`) — phone stays locked!
      const res = await notifyWhole(h, station, {
        notices: [],
        activities: [
          { to: ["alice@example.test"], session: keyC, phase: scenario.phase, at: scenario.base + 5, turnOrder: (scenario.base + 1) * 2 },
          // Malformed entry should be ignored without rejecting valid items
          { to: ["alice@example.test"], session: keyC, phase: "invalid", at: scenario.base + 5, turnOrder: (scenario.base + 1) * 2 },
        ],
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { sent: 0 }, `${scenario.label}: zero alert/dismissal pushes`);
      assert.equal(
        got.filter((r) => r.headers["apns-push-type"] !== "liveactivity").length,
        0,
        `${scenario.label}: zero normal APNs alert or background pushes`,
      );

      // B finishes -> Live Activity ends cleanly because C was silently settled!
      const bRes = await notifyWhole(h, station, {
        notices: [{ to: ["alice@example.test"], kind: "done", session: keyB, title: "Chat", text: "Done B", at: scenario.base + 8, turnOrder: scenario.base * 2 }],
      });
      assert.equal(bRes.status, 200);
      const livePushes = got
        .filter((r) => r.headers["apns-push-type"] === "liveactivity")
        .map((r) => JSON.parse(new TextDecoder().decode(r.body)).aps);
      assert.equal(livePushes.at(-1)?.event, "end", `${scenario.label}: B finish ends locked-phone Live Activity`);
    }
  } finally {
    await h.close();
  }
});

test("POST /v1/stations/notify delayed silent activities never kills re-queued turn", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const topic = "fail.still.iphone";
  const got: OutboundRequest[] = [];
  const h = await harness({
    apns: JSON.stringify({ topic, keyId: "LA99999999", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }),
    push: (req) => {
      got.push(req);
      return { status: 201 };
    },
  });
  try {
    const aliceTokens = await h.login("alice");
    const wsId = ((await (await h.as(aliceTokens)("POST", "/v1/workspaces", { name: "Home" })).json()) as { id: string }).id;
    const station = await enrollStation(h, aliceTokens, wsId, "station-a");
    const now = h.now() * 1000;
    const keyB = "chat:c-" + "3".repeat(32);
    const keyC = "chat:c-" + "4".repeat(32);
    const tagOf = (session: string) => createHash("sha256").update(wsId + "/" + session).digest("hex");
    const tagB = tagOf(keyB);
    const tagC = tagOf(keyC);
    const sorted = [tagB, tagC].sort();

    // Phone observes C queued (`2 * (now + 1) + 1`) AFTER compact-ok/rollback (`now + 1`)!
    const orders: Record<string, number> = { [tagB]: now * 2, [tagC]: (now + 1) * 2 + 1 };
    const reg = await h.fetch("/v1/push", {
      method: "POST",
      headers: { authorization: `Bearer ${aliceTokens.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "liveactivity",
        workspace: wsId,
        revision: now + 10,
        registration: {
          group: "55555555-5555-4555-8555-555555555555",
          app: topic,
          token: "33".repeat(32),
          expires: now + 600_000,
          rows: [
            {
              id: "66666666-6666-4666-8666-666666666666",
              number: 1,
              phase: "running",
              since: now,
              tag: tagB,
              agents: { [tagB]: "running", [tagC]: "running" },
              turns: sorted.map((t) => orders[t]),
            },
          ],
        },
      }),
    });
    assert.equal(reg.status, 204);

    // Delayed silent settlement at `2 * (now + 1)` arrives LATE -> rejected (`2*(now+1) < 2*(now+1)+1`)!
    const late = await notifyWhole(h, station, {
      notices: [],
      activities: [{ to: ["alice@example.test"], session: keyC, phase: "failed", at: now + 50, turnOrder: (now + 1) * 2 }],
    });
    assert.equal(late.status, 200);
    assert.deepEqual(await late.json(), { sent: 0 });

    // B finishes -> C is still queued -> MUST NOT end Live Activity!
    const bRes = await notifyWhole(h, station, {
      notices: [{ to: ["alice@example.test"], kind: "done", session: keyB, title: "Chat", text: "Done B", at: now + 60, turnOrder: now * 2 }],
    });
    assert.equal(bRes.status, 200);
    const livePushes = got
      .filter((r) => r.headers["apns-push-type"] === "liveactivity")
      .map((r) => JSON.parse(new TextDecoder().decode(r.body)).aps);
    assert.equal(livePushes.length, 0, "delayed silent failure must not prematurely end Live Activity");
  } finally {
    await h.close();
  }
});

test("saveActivity: interleaved phone + Station finishes emit end once and clear rows, and multi-agent restart with earlier sibling rejects late previous-turn done", () => {
  const T0 = 1_766_700_000_000;

  // 1. Interleaved phone + Station finishes: Station finishes B, then phone reports A done / B running.
  //    saveActivity merges both finishes, emits `end` once, and clears rows so delayed Station A done emits 0 extra pushes.
  {
    const { db, stored } = makeSqliteDirDb();
    assert.deepEqual(
      saveActivity(db, SUB, SID, liveRegistration(makeReg({ revision: T0 + 1, now: T0 + 1, since: T0, b: { phase: "running", order: T0 }, c: { phase: "running", order: T0 } }), T0 + 1)!, T0 + 1),
      [],
    );
    assert.equal(activityPushes(db, "st-a", WS, [{ to: [EMAIL], tag: TAG_B, phase: "done", at: T0 + 20, order: T0 }], T0 + 20).length, 0);
    assert.equal(stored().rows[0].agents[TAG_B].phase, "done");

    const regPushes = saveActivity(
      db,
      SUB,
      SID,
      liveRegistration(makeReg({ revision: T0 + 15, now: T0 + 25, since: T0, b: { phase: "running", order: T0 }, c: { phase: "done", order: T0 } }), T0 + 25)!,
      T0 + 25,
    );
    assert.equal(regPushes?.length, 1);
    assert.equal(regPushes?.[0]?.aps.event, "end");
    assert.equal(stored().pendingEnd, true);
    assert.equal(stored().rows.length, 1);
    completeActivityEnd(db, SUB, SID, GROUP, regPushes![0]!.aps.timestamp);
    assert.equal(stored().rows.length, 0);

    // Delayed Station C done arrives after APNs end was confirmed and row tombstoned -> 0 duplicate pushes.
    assert.equal(activityPushes(db, "st-a", WS, [{ to: [EMAIL], tag: TAG_C, phase: "done", at: T0 + 10, order: T0 }], T0 + 26).length, 0);
  }

  // 2. Multi-agent restart with an earlier running sibling (row.since stays at B's earlier start):
  //    C finishes turn 1 at T0+10 and restarts turn 2 at T0+18; B started earlier at T0+4 (row.since = T0+4).
  //    Late C done from turn 1 (`order: T0+10`) is rejected; B finishing does not end; C finishing turn 2 ends once.
  {
    const { db, stored } = makeSqliteDirDb();
    saveActivity(
      db,
      SUB,
      SID,
      liveRegistration(
        makeReg({ revision: T0 + 20, now: T0 + 20, since: T0 + 4, b: { phase: "running", order: T0 + 4 }, c: { phase: "running", order: T0 + 18 } }),
        T0 + 20,
      )!,
      T0 + 20,
    );
    // Late C done from turn 1 (`T0+10 < T0+18`) is rejected even with a newer timestamp.
    assert.equal(activityPushes(db, "st-a", WS, [{ to: [EMAIL], tag: TAG_C, phase: "done", at: T0 + 25, order: T0 + 10 }], T0 + 25).length, 0);
    assert.equal(stored().rows[0].agents[TAG_C].phase, "running");
    // B finishes -> C is still running on turn 2 -> no `end`.
    assert.equal(activityPushes(db, "st-a", WS, [{ to: [EMAIL], tag: TAG_B, phase: "done", at: T0 + 30, order: T0 + 4 }], T0 + 30).length, 0);
    // C finishes turn 2 -> `end` sent once; pendingEnd clears only upon APNs confirmation (`completeActivityEnd`).
    const end = activityPushes(db, "st-a", WS, [{ to: [EMAIL], tag: TAG_C, phase: "done", at: T0 + 40, order: T0 + 19 }], T0 + 40);
    assert.equal(end.length === 1 && end[0]!.aps.event === "end", true);
    assert.equal(stored().pendingEnd, true);
    completeActivityEnd(db, SUB, SID, GROUP, end[0]!.aps.timestamp);
    assert.equal(stored().rows.length, 0);
  }

  // 3. Stale `completeActivityEnd` cannot tombstone a group that resumed a newer turn before the old `end` ack arrived.
  {
    const { db, stored } = makeSqliteDirDb();
    saveActivity(db, SUB, SID, liveRegistration(makeReg({ revision: T0 + 1, now: T0 + 1, since: T0, b: { phase: "done", order: T0 }, c: { phase: "running", order: T0 } }), T0 + 1)!, T0 + 1);
    const end = activityPushes(db, "st-a", WS, [{ to: [EMAIL], tag: TAG_C, phase: "failed", at: T0 + 10, order: T0 + 1 }], T0 + 10);
    assert.equal(end.length === 1 && end[0]!.aps.event === "end", true);
    // Before old `end` ack arrives, C starts a newer turn at T0+2 -> clears pendingEnd and sends `update`!
    const revive = activityPushes(db, "st-a", WS, [{ to: [EMAIL], tag: TAG_C, phase: "running", at: T0 + 12, order: T0 + 2 }], T0 + 12);
    assert.equal(revive.length === 1 && revive[0]!.aps.event === "update", true);
    // Late ack of old `end` timestamp MUST be ignored.
    completeActivityEnd(db, SUB, SID, GROUP, end[0]!.aps.timestamp);
    assert.equal(stored().rows.length, 1);
    assert.equal(stored().rows[0].agents[TAG_C].phase, "running");
  }
});

test("R1 P1-2a: token rotation after un-ordered Old Station done never synthesizes hybrid done@X+4", () => {
  const T0 = 1_766_800_000_000;
  const { db, stored } = makeSqliteDirDb();
  // Initial registration: A (TAG_B) and B (TAG_C) both running at order X = T0.
  assert.deepEqual(
    saveActivity(
      db,
      SUB,
      SID,
      liveRegistration(makeReg({ revision: T0 + 1, now: T0 + 1, since: T0, b: { phase: "running", order: T0 }, c: { phase: "running", order: T0 } }), T0 + 1)!,
      T0 + 1,
    ),
    [],
  );
  // Old Station sends un-ordered `done` for B (TAG_C) while A (TAG_B) is still running.
  assert.equal(activityPushes(db, "st-old", WS, [{ to: [EMAIL], tag: TAG_C, phase: "done", at: T0 + 10 }], T0 + 10).length, 0);
  assert.equal(stored().rows[0].agents[TAG_C].phase, "done");
  assert.equal(stored().rows[0].agents[TAG_C].order, undefined);

  // Token rotation reports B in a new turn running@(T0+4) while A still has the same row.since.
  assert.deepEqual(
    saveActivity(
      db,
      SUB,
      SID,
      liveRegistration(
        makeReg({
          token: TOKEN2,
          revision: T0 + 20,
          now: T0 + 20,
          since: T0,
          b: { phase: "running", order: T0 },
          c: { phase: "running", order: T0 + 4 },
        }),
        T0 + 20,
      )!,
      T0 + 20,
    ),
    [],
  );
  // Must NEVER synthesize `{ phase: "done", order: T0 + 4 }`!
  const storedC = stored().rows[0].agents[TAG_C];
  assert.ok(!(storedC.phase === "done" && storedC.order === T0 + 4), `must not synthesize hybrid done@(T0+4), got ${JSON.stringify(storedC)}`);

  // Subsequent Station running@(T0+4) update for B must be accepted, so A finishing does NOT prematurely send `end`.
  assert.equal(activityPushes(db, "st-a", WS, [{ to: [EMAIL], tag: TAG_C, phase: "running", at: T0 + 25, order: T0 + 4 }], T0 + 25).length, 0);
  assert.equal(stored().rows[0].agents[TAG_C].phase, "running");
  assert.equal(stored().rows[0].agents[TAG_C].order, T0 + 4);
  assert.equal(activityPushes(db, "st-a", WS, [{ to: [EMAIL], tag: TAG_B, phase: "done", at: T0 + 30, order: T0 }], T0 + 30).length, 0, "A finishing must not prematurely end while B is running@(T0+4)");
});

test("R1 P1-2b: compaction recovery running@X+1 is never ended by stale token rotation cached failed@X", () => {
  const T0 = 1_766_810_000_000;
  const X = T0 * 2; // even X so X+1 is odd (triggers old parity cancel heuristic!)
  const { db, stored } = makeSqliteDirDb();
  // Initial registration: single agent B failed at X.
  assert.deepEqual(
    saveActivity(
      db,
      SUB,
      SID,
      liveRegistration(makeReg({ revision: T0 + 1, now: T0 + 1, since: T0, b: { phase: "running", order: X - 1 }, c: { phase: "failed", order: X } }), T0 + 1)!,
      T0 + 1,
    ),
    [],
  );
  // Station sends compaction recovery running@(X+1) for C, and B finishes done@(X-1).
  assert.equal(activityPushes(db, "st-a", WS, [{ to: [EMAIL], tag: TAG_C, phase: "running", at: T0 + 10, order: X + 1 }], T0 + 10).length, 0);
  assert.equal(activityPushes(db, "st-a", WS, [{ to: [EMAIL], tag: TAG_B, phase: "done", at: T0 + 11, order: X - 1 }], T0 + 11).length, 0);
  assert.equal(stored().rows[0].agents[TAG_C].phase, "running");
  assert.equal(stored().rows[0].agents[TAG_C].order, X + 1);

  // Stale token rotation resends cached failed@X for C (and done@(X-1) for B).
  const pushes = saveActivity(
    db,
    SUB,
    SID,
    liveRegistration(
      makeReg({
        token: TOKEN2,
        revision: T0 + 20,
        now: T0 + 20,
        since: T0,
        b: { phase: "done", order: X - 1 },
        c: { phase: "failed", order: X },
      }),
      T0 + 20,
    )!,
    T0 + 20,
  );
  assert.deepEqual(pushes, [], "stale cached failed@X must not end compaction running@(X+1)");
  assert.equal(stored().rows.length, 1);
  assert.equal(stored().rows[0].agents[TAG_C].phase, "running");
  assert.equal(stored().rows[0].agents[TAG_C].order, X + 1);
});

test("R1 P1-4b: transient APNs end failure preserves pendingEnd for retry on rotation/update until APNs succeeds", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const topic = "fail.still.iphone";
  let apnsStatus = 503;
  const got: Array<{ url: string; aps: Record<string, unknown>; status: number }> = [];
  const h = await harness({
    apns: JSON.stringify({ topic, keyId: "LA44444444", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }),
    push: (req) => {
      const aps = JSON.parse(new TextDecoder().decode(req.body)).aps as Record<string, unknown>;
      const status = apnsStatus;
      got.push({ url: req.url, aps, status });
      return { status };
    },
  });
  try {
    const aliceTokens = await h.login("alice");
    const wsId = ((await (await h.as(aliceTokens)("POST", "/v1/workspaces", { name: "Home" })).json()) as { id: string }).id;
    const station = await enrollStation(h, aliceTokens, wsId, "station-a");
    const now = h.now() * 1000;
    const keyB = "chat:c-" + "7".repeat(32);
    const keyC = "chat:c-" + "8".repeat(32);
    const tagOf = (session: string) => createHash("sha256").update(wsId + "/" + session).digest("hex");
    const tagB = tagOf(keyB);
    const tagC = tagOf(keyC);
    const sorted = [tagB, tagC].sort();
    const postReg = (token: string, revision: number, phaseB: string, orderB: number, phaseC: string, orderC: number, group: string) => {
      const orders: Record<string, number> = { [tagB]: orderB, [tagC]: orderC };
      return h.fetch("/v1/push", {
        method: "POST",
        headers: { authorization: `Bearer ${aliceTokens.access_token}`, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "liveactivity",
          workspace: wsId,
          revision,
          registration: {
            group,
            app: topic,
            token,
            expires: now + 600_000,
            rows: [
              {
                id: "77777777-7777-4777-8777-777777777777",
                number: 1,
                phase: phaseB === "running" || phaseC === "running" ? "running" : "done",
                since: now,
                tag: tagB,
                agents: { [tagB]: phaseB, [tagC]: phaseC },
                turns: sorted.map((t) => orders[t]),
              },
            ],
          },
        }),
      });
    };

    // Case 1: Station-triggered `end` hits APNs 503 -> must NOT tombstone; token rotation retries `end` and succeeds on 200.
    const group1 = "88888888-8888-4888-8888-888888888881";
    assert.equal((await postReg("44".repeat(32), now + 1, "running", now, "running", now, group1)).status, 204);
    apnsStatus = 503;
    const endRes = await notifyWhole(h, station, {
      notices: [
        { to: ["alice@example.test"], kind: "done", session: keyB, title: "Chat", text: "Done B", at: now + 10, turnOrder: now + 1 },
        { to: ["alice@example.test"], kind: "done", session: keyC, title: "Chat", text: "Done C", at: now + 11, turnOrder: now + 1 },
      ],
    });
    assert.equal(endRes.status, 200);
    assert.equal(got.length, 1);
    assert.equal(got[0]!.aps.event, "end");
    assert.equal(got[0]!.status, 503);

    // APNs recovers to 200; phone token rotation arrives -> Cloud MUST retry `end` to the new token!
    apnsStatus = 200;
    assert.equal((await postReg("55".repeat(32), now + 20, "running", now, "running", now, group1)).status, 204);
    assert.equal(got.length, 2, "transient APNs 503 end must be retried on subsequent registration/rotation");
    assert.equal(got[1]!.aps.event, "end");
    assert.ok(got[1]!.url.endsWith("55".repeat(32)));

    // Once APNs returned 200, group1 IS tombstoned -> further late rotation produces 0 pushes.
    assert.equal((await postReg("66".repeat(32), now + 30, "running", now, "running", now, group1)).status, 204);
    assert.equal(got.length, 2, "tombstoned after successful APNs end");

    // Case 2: Registration-triggered `end` (interleaved finish) hits APNs 503 -> retry on next rotation succeeds on 200.
    const group2 = "88888888-8888-4888-8888-888888888882";
    assert.equal((await postReg("77".repeat(32), now + 40, "running", now + 40, "running", now + 40, group2)).status, 204);
    assert.equal(
      (await notifyWhole(h, station, {
        notices: [{ to: ["alice@example.test"], kind: "done", session: keyB, title: "Chat", text: "Done B2", at: now + 45, turnOrder: now + 41 }],
      })).status,
      200,
    );
    apnsStatus = 503;
    assert.equal((await postReg("77".repeat(32), now + 50, "running", now + 40, "done", now + 41, group2)).status, 204);
    assert.equal(got.length, 3);
    assert.equal(got[2]!.aps.event, "end");
    assert.equal(got[2]!.status, 503);

    apnsStatus = 200;
    assert.equal((await postReg("88".repeat(32), now + 60, "done", now + 41, "done", now + 41, group2)).status, 204);
    assert.equal(got.length, 4, "registration-triggered APNs 503 end must also be retried");
    assert.equal(got[3]!.aps.event, "end");
    assert.ok(got[3]!.url.endsWith("88".repeat(32)));
  } finally {
    await h.close();
  }
});
