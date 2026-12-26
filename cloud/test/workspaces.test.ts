import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { importJWK, jwtVerify } from "jose";
import { initSchema } from "../src/directory/schema.ts";
import { directoryDb } from "./_directory-db.ts";
import { harness } from "./harness.ts";

const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

/** An iroh-style identity: an Ed25519 key whose public half, in hex, is the endpoint id. */
async function key() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}

test("accounts own workspaces, invite each other, enroll stations and get credentials for them", async () => {
  const h = await harness();
  try {
    const alice = h.as(await h.login("alice"));
    const bob = h.as(await h.login("bob"));

    // Each account sees only its own workspaces; one account may create several.
    const home = await (await alice("POST", "/v1/workspaces", { name: "  Home  " })).json() as any;
    assert.equal(home.name, "Home");
    assert.equal(home.role, "owner");
    await alice("POST", "/v1/workspaces", { name: "Lab" });
    const aliceMe = await (await alice("GET", "/v1/me")).json() as any;
    assert.deepEqual(aliceMe.workspaces.map((w: any) => w.name), ["Home", "Lab"]);
    assert.equal(aliceMe.user.name, "Name of alice");
    assert.equal((await bob("GET", `/v1/workspaces/${home.id}`)).status, 404);
    assert.equal((await bob("GET", "/v1/workspaces/%ZZ")).status, 404);
    assert.equal((await bob("GET", `/v1/workspaces/${home.id}/members/%E0%A4%A`)).status, 404);

    // An invitation bound to bob's email; bob previews and accepts it.
    const invite = await (await alice("POST", `/v1/workspaces/${home.id}/invitations`, { role: "member", email: "bob@example.test" })).json() as any;
    assert.match(invite.url, /\/invite#/);
    const preview = await (await bob("POST", "/v1/invitations/preview", { token: invite.token })).json() as any;
    assert.deepEqual([preview.name, preview.role, preview.inviter], ["Home", "member", "Name of alice"]);
    const carol = h.as(await h.login("carol"));
    assert.equal((await carol("POST", "/v1/invitations/accept", { token: invite.token })).status, 403, "bound to another email");
    assert.equal((await bob("POST", "/v1/invitations/accept", { token: invite.token })).status, 200);
    assert.equal((await bob("POST", "/v1/invitations/accept", { token: invite.token })).status, 404, "one use");
    assert.deepEqual(((await (await bob("GET", "/v1/me")).json()) as any).workspaces.map((w: any) => [w.name, w.role]), [["Home", "member"]]);

    // Members cannot manage; owners decide roles; the last owner stays.
    assert.equal((await bob("POST", `/v1/workspaces/${home.id}/invitations`, {})).status, 403);
    const view = await (await alice("GET", `/v1/workspaces/${home.id}`)).json() as any;
    const bobSub = view.members.find((m: any) => m.email === "bob@example.test").sub;
    const aliceSub = view.members.find((m: any) => m.role === "owner").sub;
    assert.equal((await alice("DELETE", `/v1/workspaces/${home.id}/members/${aliceSub}`)).status, 409);
    assert.equal((await alice("PATCH", `/v1/workspaces/${home.id}/members/${bobSub}`, { role: "admin" })).status, 200);

    // A station enrolls with a one-time token and proves it holds its key.
    const enrollment = await (await bob("POST", `/v1/workspaces/${home.id}/enrollments`, { name: "willow" })).json() as any;
    assert.match(enrollment.command, /^stillfail station enroll https:\/\/relay\.example [A-Za-z0-9_-]{43}$/);
    const station = await key();
    const forged = await key();
    const enroll = (token: string, id: string, signature: string) =>
      h.fetch("/v1/stations/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, station: id, signature, version: "0.1.0" }) });
    const message = (id: string) => `stillfail-station-enroll-v1:${h.origin}:${enrollment.token}:${id}`;
    assert.equal((await enroll(enrollment.token, station.id, await forged.sign(message(station.id)))).status, 401, "must hold the key");
    const enrolled = await (await enroll(enrollment.token, station.id, await station.sign(message(station.id)))).json() as any;
    assert.deepEqual([enrolled.workspace, enrolled.name, enrolled.relay_url], [home.id, "willow", h.origin]);
    assert.deepEqual(enrolled.relay_urls, [h.origin], "every relay, still.fail's first");
    assert.equal((await enroll(enrollment.token, forged.id, await forged.sign(message(forged.id)))).status, 404, "one use");

    const ts = h.now();
    const connect = async () => h.fetch("/v1/stations/connect", {
      headers: { upgrade: "websocket", "x-stillfail-station": station.id, "x-stillfail-ts": String(ts), "x-stillfail-signature": await station.sign(`stillfail-station-connect-v1:${h.origin}:${station.id}:${ts}`) },
    });
    // A station's socket and what it was told (h.heard: all of it has arrived).
    const listen = (socket: NonNullable<Awaited<ReturnType<typeof h.fetch>>["webSocket"]>) => {
      const frames: any[] = [];
      socket.addEventListener("message", (event) => void (event.data === "pong" || frames.push(JSON.parse(event.data as string))));
      socket.accept();
      const told = async () => {
        await h.heard(socket);
        return frames;
      };
      return told;
    };
    const presence = await connect();
    assert.equal(presence.status, 101);
    const told = listen(presence.webSocket!);

    // A mstill.fail's credential names who, where, with what role, from which device and session; stations verify it
    // offline, for 30 days, whichever of the workspace's stations it is shown to.
    const device = await key();
    const issued = await (await bob("POST", `/v1/workspaces/${home.id}/credential`, { device: device.id })).json() as any;
    const keys = await (await h.fetch("/.well-known/stillfail-grant-keys")).json() as any;
    assert.equal(keys.keys[0].d, undefined, "no private half");
    const { payload, protectedHeader } = await jwtVerify(issued.credential, await importJWK(keys.keys[0], "EdDSA"), { issuer: "stillfail-cloud", currentDate: new Date(h.now() * 1000) });
    assert.deepEqual([payload.ws, payload.role, payload.device, payload.email, payload.name], [home.id, "admin", device.id, "bob@example.test", "Name of bob"]);
    assert.deepEqual([protectedHeader.typ, payload.exp! - payload.iat!, typeof payload.sid, issued.expires_at - issued.issued_at], ["stillfail-member+jwt", 30 * 86400, "string", 30 * 86400]);
    assert.equal((await carol("POST", `/v1/workspaces/${home.id}/credential`, { device: device.id })).status, 404);
    // With it, the device's relay token: for that device's endpoint alone, of its own type (never a credential), whose
    // account it names, renewed with the credential.
    const relay = await jwtVerify(issued.relay_token, await importJWK(keys.keys[0], "EdDSA"), { issuer: "stillfail-cloud", typ: "stillfail-relay+jwt", currentDate: new Date(h.now() * 1000) });
    assert.deepEqual([relay.payload.sub, relay.payload.acc, relay.payload.st, relay.payload.exp! - relay.payload.iat!, issued.relay_token_expires_at], [device.id, bobSub, undefined, 30 * 86400, relay.payload.exp]);
    assert.equal(relay.payload.ws, undefined, "nothing of a credential");
    // A station is given its own on its presence socket.
    const stationToken = (await told()).find((frame) => frame.type === "relay_token");
    const given = await jwtVerify(stationToken.token, await importJWK(keys.keys[0], "EdDSA"), { issuer: "stillfail-cloud", typ: "stillfail-relay+jwt", currentDate: new Date(h.now() * 1000) });
    assert.deepEqual([given.payload.sub, given.payload.st, given.payload.acc, stationToken.expires_at], [station.id, station.id, undefined, given.payload.exp]);

    // Removing a member: no new credential, and the stations are told to refuse the ones it holds.
    assert.equal((await alice("DELETE", `/v1/workspaces/${home.id}/members/${bobSub}`)).status, 200);
    assert.equal((await bob("POST", `/v1/workspaces/${home.id}/credential`, { device: device.id })).status, 404);
    const revoke = (await told()).find((frame) => frame.type === "revoke");
    assert.deepEqual([revoke?.kind, revoke?.id, typeof revoke?.at], ["sub", bobSub, "number"]);
    // A station connecting later hears it with its state.
    const later = listen((await connect()).webSocket!);
    assert.deepEqual((await later()).find((frame) => frame.type === "state")?.revocations.map((r: any) => [r.kind, r.id]), [["sub", bobSub]]);
    assert.equal((await alice("DELETE", `/v1/workspaces/${home.id}/stations/${station.id}`)).status, 200);
    assert.equal((await connect()).status, 404);
  } finally {
    await h.close();
  }
});

test("an invitation waits for its email: signing in with it shows the invitation, which joins without a link", async () => {
  const h = await harness();
  try {
    const alice = h.as(await h.login("alice"));
    const bob = h.as(await h.login("bob"));
    const home = await (await alice("POST", "/v1/workspaces", { name: "Home" })).json() as any;
    assert.equal((await alice("POST", `/v1/workspaces/${home.id}/invitations`, { role: "owner" })).status, 400, "an owner's needs an email (a link to anyone is a member's or an admin's: open-invitations.test.ts)");
    assert.equal((await alice("POST", `/v1/workspaces/${home.id}/invitations`, { role: "member", email: "alice@example.test" })).status, 409, "already a member");
    await alice("POST", `/v1/workspaces/${home.id}/invitations`, { role: "member", email: "Bob@Example.test" });
    const me = await (await bob("GET", "/v1/me")).json() as any;
    assert.deepEqual(me.invitations.map((i: any) => [i.name, i.role, i.inviter]), [["Home", "member", "Name of alice"]]);
    const carol = h.as(await h.login("carol"));
    assert.equal((await carol("POST", `/v1/invitations/${me.invitations[0].id}/accept`)).status, 403);
    assert.equal((await bob("POST", `/v1/invitations/${me.invitations[0].id}/accept`)).status, 200);
    const after = await (await bob("GET", "/v1/me")).json() as any;
    assert.deepEqual([after.invitations.length, after.workspaces.map((w: any) => w.name)], [0, ["Home"]]);
  } finally {
    await h.close();
  }
});

for (const via of ["id", "token"] as const) {
  for (const [addedRole, invitedRole, expectedRole] of [["member", "admin", "admin"], ["member", "owner", "owner"], ["owner", "member", "owner"]] as const) {
    test(`accepting an invitation by ${via} after first sign-in joins as ${addedRole} applies ${invitedRole} without losing a stronger role`, async () => {
      const h = await harness();
      try {
        const alice = h.as(await h.login("alice"));
        const home = await (await alice("POST", "/v1/workspaces", { name: "Home" })).json() as { id: string };
        assert.equal((await alice("POST", `/v1/workspaces/${home.id}/members`, { role: addedRole, emails: ["bob@example.test"] })).status, 200);
        const response = await alice("POST", `/v1/workspaces/${home.id}/invitations`, { role: invitedRole, email: "bob@example.test" });
        assert.equal(response.status, 200);
        const invitation = await response.json() as { id: string; token: string };

        // Signing in claims the pending membership first, leaving the invitation to accept in the app or by link.
        const bob = h.as(await h.login("bob"));
        const before = await (await bob("GET", "/v1/me")).json() as any;
        assert.equal(before.workspaces[0].role, addedRole);
        assert.equal(before.invitations[0].role, invitedRole);
        const accepted = await bob("POST", via === "id" ? `/v1/invitations/${invitation.id}/accept` : "/v1/invitations/accept", via === "id" ? undefined : { token: invitation.token });
        assert.equal(accepted.status, 200);
        assert.equal((await accepted.json() as any).role, expectedRole, "both acceptance routes honor the invitation without lowering an existing role");
        const after = await (await bob("GET", "/v1/me")).json() as any;
        assert.equal(after.workspaces[0].role, expectedRole);
        assert.deepEqual(after.invitations, [], "the accepted invitation is consumed");
      } finally {
        await h.close();
      }
    });
  }
}

test("the web app may use this origin's /auth/callback; other redirects are refused", async () => {
  const h = await harness();
  try {
    const start = (redirect: string) => h.fetch("/v1/auth/google/start?" + new URLSearchParams({
      state: "s".repeat(43), code_challenge: "c".repeat(43), code_challenge_method: "S256", redirect_uri: redirect,
    }), { redirect: "manual" });
    assert.equal((await start(`${h.origin}/auth/callback`)).status, 302);
    assert.equal((await start("https://evil.example/auth/callback")).status, 400);
  } finally {
    await h.close();
  }
});

test("the Android app signs in through stillfail://auth/callback", async () => {
  const h = await harness();
  try {
    const flow = await h.begin("google-android-user", undefined, "stillfail://auth/callback");
    const { redirect, code } = await h.complete(flow);
    assert.equal(`${redirect.protocol}//${redirect.host}${redirect.pathname}`, "stillfail://auth/callback");
    assert.equal(redirect.searchParams.get("state"), flow.state);
    const tokens = await h.exchange(flow, code);
    assert.equal(tokens.status, 200);
    assert.equal(((await tokens.json()) as { subject: string }).subject, "google-android-user");
  } finally {
    await h.close();
  }
});

test("people are added by email: members at once with an account, else from their first sign-in; no invitation to accept", async () => {
  const h = await harness();
  try {
    const alice = h.as(await h.login("alice"));
    const bob = h.as(await h.login("bob"));
    const home = await (await alice("POST", "/v1/workspaces", { name: "Home" })).json() as any;
    await alice("POST", `/v1/workspaces/${home.id}/invitations`, { role: "member", email: "dave@example.test" });
    const made = await (await alice("POST", `/v1/workspaces/${home.id}/members`, { role: "member", emails: ["Bob@example.test", "dave@example.test", " alice@example.test "] })).json() as any;
    assert.deepEqual([made.joined, made.added, made.already], [["bob@example.test"], ["dave@example.test"], ["alice@example.test"]]);
    assert.deepEqual(made.view.added.map((a: any) => a.email), ["dave@example.test"]);
    assert.deepEqual(made.view.invitations, [], "being added replaces the invitation");
    assert.equal((await bob("GET", `/v1/workspaces/${home.id}`)).status, 200, "an account is a member at once");
    assert.equal((await bob("POST", `/v1/workspaces/${home.id}/members`, { emails: ["x@example.test"] })).status, 403, "only managers add");
    assert.equal((await alice("POST", `/v1/workspaces/${home.id}/members`, { emails: ["not an email"] })).status, 400);
    // dave signs in for the first time: a member already.
    const dave = h.as(await h.login("dave"));
    const me = await (await dave("GET", "/v1/me")).json() as any;
    assert.deepEqual(me.workspaces.map((w: any) => [w.name, w.role]), [["Home", "member"]]);
    const view = await (await alice("GET", `/v1/workspaces/${home.id}`)).json() as any;
    assert.deepEqual([view.members.length, view.added], [3, []]);
    // One added and taken back before signing in never joins.
    await alice("POST", `/v1/workspaces/${home.id}/members`, { emails: ["erin@example.test"] });
    await alice("DELETE", `/v1/workspaces/${home.id}/added/erin@example.test`);
    const erin = h.as(await h.login("erin"));
    assert.deepEqual((await (await erin("GET", "/v1/me")).json() as any).workspaces, []);
  } finally {
    await h.close();
  }
});

test("an account over its requests a minute is told to wait (429), not that it is signed out", async () => {
  const h = await harness();
  try {
    const alice = h.as(await h.login("alice"));
    let last = await alice("GET", "/v1/me");
    for (let i = 0; i < 130 && last.status === 200; i++) last = await alice("GET", "/v1/me");
    assert.equal(last.status, 429);
    assert.deepEqual(await last.json(), { error: "rate_limited" });
  } finally {
    await h.close();
  }
});

test("an account over its requests a minute is told to wait until the minute ends, as its devices retry by it", async () => {
  // (2026-12-10: every refusal said 60 s while the minute's window ended sooner, and the devices, reading none of it,
  // asked again every 10 s, 41 workspaces' views a time, until the minute turned)
  const h = await harness();
  try {
    const alice = h.as(await h.login("alice"));
    const ws = (await (await alice("POST", "/v1/workspaces", { name: "Home" })).json() as any).id as string;
    const later = (seconds: number) => h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds }) });
    // NOW_MS is 30 s into its minute.
    let n = 0;
    let last = await alice("GET", `/v1/workspaces/${ws}`);
    while (last.status === 200 && n++ < 130) last = await alice("GET", `/v1/workspaces/${ws}`);
    assert.deepEqual([n, last.status, last.headers.get("retry-after")], [119, 429, "30"], "the 121st of the minute (the workspace made took one)");
    assert.equal((await alice("GET", "/v1/me")).headers.get("retry-after"), "30", "the account's own object says the same");
    assert.equal((await later(29)).status, 200);
    const end = await alice("GET", `/v1/workspaces/${ws}`);
    assert.deepEqual([end.status, end.headers.get("retry-after")], [429, "1"], "the minute's last second");
    assert.equal((await later(1)).status, 200);
    assert.deepEqual([(await alice("GET", `/v1/workspaces/${ws}`)).status, (await alice("GET", "/v1/me")).status], [200, 200], "the next minute");
  } finally {
    await h.close();
  }
});

test("the locks have a minute of their own, as wide as the credentials': their asks use up none of the account's requests, and the account's used up keep none of them", async () => {
  // (the locks' end to end. 2026-11-10: 44 lock requests of the account's 123 that minute had the owner's next change,
  // a member added, refused. 2026-12-26: past 120 on their own, 155 within a minute, each device reading each lock
  // again after each change, had the removal of a device refused)
  const h = await harness();
  try {
    const alice = h.as(await h.login("alice"));
    const ws = (await (await alice("POST", "/v1/workspaces", { name: "Home" })).json() as any).id as string;
    const asks = [`/v1/workspaces/${ws}/lock`, `/v1/workspaces/${ws}/lock/requests`, "/v1/me/personal-lock"];
    const statuses: number[] = [];
    for (let i = 0; i < 361; i++) statuses.push((await alice("GET", asks[i % asks.length]!)).status);
    assert.deepEqual([statuses.slice(0, 360).every((s) => s === 200), statuses[360]], [true, 429], "360 of the three together");
    assert.deepEqual([(await alice("GET", `/v1/workspaces/${ws}/lock`)).status, (await alice("GET", `/v1/workspaces/${ws}/devices`)).status], [429, 429], "the workspace's lock and its devices in the same minute");
    assert.equal((await alice("GET", "/v1/me")).status, 200);
    assert.equal((await alice("POST", `/v1/workspaces/${ws}/members`, { emails: ["bob@example.test"] })).status, 200);
    // (and the account's own used up keeps no lock from being read)
    const bob = h.as(await h.login("bob"));
    let last = await bob("GET", "/v1/me");
    for (let i = 0; i < 130 && last.status === 200; i++) last = await bob("GET", "/v1/me");
    assert.equal(last.status, 429);
    assert.equal((await bob("GET", "/v1/me/personal-lock")).status, 200);
  } finally {
    await h.close();
  }
});

test("members' credentials have a minute of their own: asking them uses up none of the account's requests, and the account's used up keeps none from being asked", async () => {
  // (2026-11-23: a person's devices asking one for each endpoint of each workspace's stations were refused 379 times in
  // 4 minutes, and with them `GET /v1/workspaces/:id`, its feedback and the sessions, sharing the account's 120)
  const h = await harness();
  try {
    const alice = h.as(await h.login("alice"));
    const ws = (await (await alice("POST", "/v1/workspaces", { name: "Home" })).json() as any).id as string;
    const device = await key();
    const ask = () => alice("POST", `/v1/workspaces/${ws}/credential`, { device: device.id });
    const statuses: number[] = [];
    for (let i = 0; i < 361; i++) statuses.push((await ask()).status);
    assert.deepEqual([statuses.slice(0, 360).every((s) => s === 200), statuses[360]], [true, 429]);
    const over = await ask();
    assert.deepEqual([over.status, await over.json()], [429, { error: "rate_limited" }]);
    assert.deepEqual([(await alice("GET", "/v1/me")).status, (await alice("GET", `/v1/workspaces/${ws}`)).status], [200, 200]);

    const bob = h.as(await h.login("bob"));
    const home = (await (await bob("POST", "/v1/workspaces", { name: "Bob's" })).json() as any).id as string;
    let last = await bob("GET", "/v1/me");
    for (let i = 0; i < 130 && last.status === 200; i++) last = await bob("GET", "/v1/me");
    assert.equal(last.status, 429);
    assert.equal((await bob("POST", `/v1/workspaces/${home}/credential`, { device: device.id })).status, 200);
  } finally {
    await h.close();
  }
});

test("the minutes' counts are kept in memory, never stored, and start again the next minute", async () => {
  // (2026-11-24: storing them on every request held each answer of the account's object behind its output gate, a burst
  // of a person's devices asking for credentials together answered seconds late)
  const h = await harness();
  try {
    const tokens = await h.login("alice");
    const alice = h.as(tokens);
    const ws = (await (await alice("POST", "/v1/workspaces", { name: "Home" })).json() as any).id as string;
    const device = await key();
    const account = await h.object("ACCOUNTS", tokens.subject);
    const later = (seconds: number) => h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds }) });
    const until429 = async (ask: () => Promise<{ status: number }>, most: number) => {
      let n = 0;
      while (n <= most && (await ask()).status === 200) n++;
      return n;
    };
    const me = () => alice("GET", "/v1/me");
    const credential = () => alice("POST", `/v1/workspaces/${ws}/credential`, { device: device.id });
    // (the workspace made took one of the account's 120)
    assert.deepEqual([await until429(me, 130), await until429(credential, 370)], [119, 360]);
    const used = await account.statistics();
    assert.deepEqual([used.quota?.requests, used.credentialQuota?.requests, used.stored], [120, 360, { quota: undefined, lock: undefined, credential: undefined }]);

    assert.equal((await later(60)).status, 200);
    assert.deepEqual([await until429(me, 130), await until429(credential, 370)], [120, 360], "a new minute");
    assert.deepEqual((await account.statistics()).stored, { quota: undefined, lock: undefined, credential: undefined });
  } finally {
    await h.close();
  }
});

test("an account over its requests a minute still signs in a new device: its other devices' asking keeps no one out", async () => {
  // (the locks' end to end, 2026-11-10: a person's devices reading their workspaces again as they changed used up the
  // minute, and the next device's sign-in was refused, 429)
  const h = await harness();
  try {
    const alice = h.as(await h.login("alice"));
    let last = await alice("GET", "/v1/me");
    for (let i = 0; i < 130 && last.status === 200; i++) last = await alice("GET", "/v1/me");
    assert.equal(last.status, 429);
    const another = await h.login("alice");
    assert.ok(another.access_token);
  } finally {
    await h.close();
  }
});


test("replacing an invitation at the open-invitation limit keeps its seat and invalidates its old link", async () => {
  const h = await harness();
  try {
    const alice = h.as(await h.login("alice"));
    const bob = h.as(await h.login("bob"));
    const home = await (await alice("POST", "/v1/workspaces", { name: "Home" })).json() as { id: string };
    const invite = (email: string, role = "member") => alice("POST", `/v1/workspaces/${home.id}/invitations`, { role, email });
    const first = await (await invite("bob@example.test")).json() as { id: string; token: string };
    for (let i = 1; i < 50; i++) assert.equal((await invite(`person${i}@example.test`)).status, 200);
    const extra = await invite("extra@example.test");
    assert.equal(extra.status, 429);
    assert.equal((await extra.json() as any).error, "too_many_invitations");

    const response = await invite("Bob@Example.test", "admin");
    assert.equal(response.status, 200, "replacing one of the fifty invitations adds no invitation");
    const replacement = await response.json() as { id: string; token: string };
    assert.notEqual(replacement.id, first.id);
    assert.notEqual(replacement.token, first.token);
    const view = await (await alice("GET", `/v1/workspaces/${home.id}`)).json() as any;
    assert.equal(view.invitations.length, 50);
    assert.deepEqual(view.invitations.filter((i: any) => i.email === "bob@example.test").map((i: any) => [i.id, i.role]), [[replacement.id, "admin"]]);
    assert.equal((await bob("POST", "/v1/invitations/preview", { token: first.token })).status, 404);
    assert.equal((await bob("POST", `/v1/invitations/${first.id}/accept`)).status, 404);
    assert.equal((await invite("another@example.test")).status, 429, "replacement never raises the cap");
    const accepted = await bob("POST", "/v1/invitations/accept", { token: replacement.token });
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json() as any).role, "admin");
  } finally {
    await h.close();
  }
});

test("a credential is one call of the Directory, and one asked by a non-member keeps nothing of its device", async () => {
  const h = await harness();
  try {
    const alice = h.as(await h.login("alice"));
    const carol = h.as(await h.login("carol"));
    const ws = ((await (await alice("POST", "/v1/workspaces", { name: "Home" })).json()) as any).id as string;
    const directory = await h.object("DIRECTORY", "primary");
    await h.settled();
    // (adminLoad counts itself as "admin", not here)
    const workspaces = async () => ((await directory.adminLoad()).calls.families.workspaces ?? []).reduce((a: number, b: number) => a + b, 0);
    const device = await key();
    const before = await workspaces();
    const issued = (await (await alice("POST", `/v1/workspaces/${ws}/credential`, { device: device.id, kind: "app", label: "alice's Mac" })).json()) as any;
    assert.equal(typeof issued.credential, "string");
    assert.ok(Array.isArray(issued.relay_urls));
    assert.equal((await workspaces()) - before, 1, "the role and the device in one call");

    // Not a member: refused, its device not kept, not even once it joins later.
    const stranger = await key();
    assert.equal((await carol("POST", `/v1/workspaces/${ws}/credential`, { device: stranger.id })).status, 404);
    const invite = (await (await alice("POST", `/v1/workspaces/${ws}/invitations`, { role: "member", email: "carol@example.test" })).json()) as any;
    assert.equal((await carol("POST", "/v1/invitations/accept", { token: invite.token })).status, 200);
    const devices = ((await (await alice("GET", `/v1/workspaces/${ws}/devices`)).json()) as any).devices;
    assert.deepEqual(devices.map((d: any) => [d.email, d.device, d.kind, d.label]), [["alice@example.test", device.id, "app", "alice's Mac"]]);
  } finally {
    await h.close();
  }
});

test("mutators return WorkspaceView matching GET /v1/workspaces/:id without changing call accounting", async () => {
  const h = await harness();
  try {
    const alice = h.as(await h.login("alice"));
    const bob = h.as(await h.login("bob"));
    const ws = ((await (await alice("POST", "/v1/workspaces", { name: "Home" })).json()) as any).id as string;
    const directory = await h.object("DIRECTORY", "primary");
    const countCalls = async () => ((await directory.adminLoad()).calls.families.workspaces ?? []).reduce((a: number, b: number) => a + b, 0);

    const withoutMemberships = (v: unknown) => {
      const { station_memberships: _, ...rest } = v as Record<string, unknown>;
      return rest;
    };
    const expectSameView = async (mutated: { status: number; json(): Promise<unknown> }, callDelta: number, before: number) => {
      assert.equal(mutated.status, 200);
      const returned = (await mutated.json()) as Record<string, unknown>;
      assert.equal(returned.station_memberships, undefined, "mutation response must omit station_memberships");
      const fetched = (await (await alice("GET", `/v1/workspaces/${ws}`)).json()) as Record<string, unknown>;
      assert.deepEqual(returned, withoutMemberships(fetched));
      assert.equal((await countCalls()) - before, callDelta + 1);
    };

    const beforeRename = await countCalls();
    await expectSameView(await alice("PATCH", `/v1/workspaces/${ws}`, { name: "Studio", emoji: "🏠" }), 1, beforeRename);

    const beforeRelays = await countCalls();
    await expectSameView(await alice("PUT", `/v1/workspaces/${ws}/relays`, { relays: ["https://relay-one.example"] }), 1, beforeRelays);

    const beforeWay = await countCalls();
    await expectSameView(await alice("PUT", `/v1/workspaces/${ws}/ways`, { way: "https://relay-one.example", on: false }), 1, beforeWay);

    const beforeAdd = await countCalls();
    const added = await alice("POST", `/v1/workspaces/${ws}/members`, { role: "member", emails: ["pending@example.test"] });
    assert.equal(added.status, 200);
    const addedBody = (await added.json()) as any;
    assert.equal(addedBody.view.station_memberships, undefined, "addMembers response must omit station_memberships");
    assert.deepEqual(addedBody.view, withoutMemberships(await (await alice("GET", `/v1/workspaces/${ws}`)).json()));
    assert.equal((await countCalls()) - beforeAdd, 2);

    const beforeRemoveAdded = await countCalls();
    await expectSameView(await alice("DELETE", `/v1/workspaces/${ws}/added/${encodeURIComponent("pending@example.test")}`), 1, beforeRemoveAdded);

    const invite = (await (await alice("POST", `/v1/workspaces/${ws}/invitations`, { role: "member", email: "bob@example.test" })).json()) as any;
    const accepted = await bob("POST", `/v1/invitations/${invite.id}/accept`);
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), await (await bob("GET", `/v1/workspaces/${ws}`)).json());

    const bobMe = (await (await bob("GET", "/v1/me")).json()) as any;
    const beforeRole = await countCalls();
    await expectSameView(await alice("PATCH", `/v1/workspaces/${ws}/members/${bobMe.user.sub}`, { role: "admin" }), 1, beforeRole);
  } finally {
    await h.close();
  }
});

test("station and rig views seek one workspace and keep enrollment order across workspaces for admin", (t) => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const db = directoryDb(sqlite);
    initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });
    // z joined home first by rowid. An earlier rig does not make a's first full membership a join.
    sqlite.exec(`INSERT INTO users (sub, email, name, created_at) VALUES ('bob', 'bob@example.test', 'Bob', 1);
      INSERT INTO stations (id, last_seen, version) VALUES ('r2', 30, 'v2');
      INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig) VALUES
        ('home', 'z', 'shared', 20, 'bob', NULL),
        ('home', 'a', 'old rig', 5, 'bob', 1),
        ('lab', 'z', 'shared', 20, 'bob', NULL),
        ('lab', 'a', 'shared', 20, 'bob', NULL),
        ('lab', 'b', 'early', 10, 'bob', NULL),
        ('', 'b', 'first', 5, 'bob', NULL),
        ('lab', 'r2', 'build', 10, 'bob', 1),
        ('lab', 'r1', 'build', 10, 'gone', 1)`);

    const reads = t.mock.method(db, "rows");
    const stations = db.stationViews("lab");
    const rigs = db.rigViews("lab");
    assert.equal(reads.mock.callCount(), 2);
    for (const call of reads.mock.calls) {
      const [query, workspace] = call.arguments;
      assert.equal(workspace, "lab");
      const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(workspace).map((r) => r.detail).join(" | ");
      assert.match(plan, /SEARCH m USING .*\(workspace=\?\)/);
      assert.doesNotMatch(plan, /SCAN m\b/);
    }

    assert.deepEqual(stations.map(({ id, name, joined }) => [id, name, joined]), [
      ["b", "early", true], ["z", "shared", true], ["a", "shared", undefined],
    ]);
    assert.deepEqual(rigs, [
      { id: "r2", name: "build", enrolled_at: 10, owner: "bob", owner_email: "bob@example.test", owner_name: "Bob", last_seen: 30, version: "v2" },
      { id: "r1", name: "build", enrolled_at: 10, owner: "gone", owner_email: "", owner_name: "", last_seen: null, version: null },
    ]);
    assert.deepEqual(db.stationViews("").map((s) => s.id), ["b"]);
    assert.deepEqual(db.rigViews(""), []);
    assert.deepEqual(db.rigsTold(""), {});
    assert.deepEqual(db.stationViews(null).map(({ workspace, id, joined }) => [workspace, id, joined]), [
      ["", "b", undefined], ["lab", "b", true], ["home", "z", undefined], ["lab", "z", true], ["lab", "a", undefined],
    ]);
    assert.deepEqual(db.rigViews(null).map((r) => ({ ...r })), [
      { workspace: "home", id: "a", name: "old rig", enrolled_at: 5, owner: "bob", owner_email: "bob@example.test", owner_name: "Bob", last_seen: null, version: null },
      ...rigs.map((rig) => ({ workspace: "lab", ...rig })),
    ]);
  } finally {
    sqlite.close();
  }
});

test("a Directory from before rigs finds the first remaining whole membership after reopening", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "station-home-"));
  const sqlite = new DatabaseSync(join(dir, "directory.sqlite"));
  try {
    sqlite.exec(`CREATE TABLE station_members (workspace TEXT NOT NULL, station TEXT NOT NULL, name TEXT NOT NULL,
      emoji TEXT, icon TEXT, enrolled_at INTEGER NOT NULL, enrolled_by TEXT NOT NULL, PRIMARY KEY (workspace, station));
      INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES
        ('z', 's', 'one', 20, 'bob'), ('a', 's', 'two', 20, 'bob'), ('last', 's', 'three', 20, 'bob')`);
    const migrations = { freePlan() {}, stationMembers() {}, stationCapFloor() {} };
    initSchema(directoryDb(sqlite), migrations);
    sqlite.exec(`INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig)
      VALUES ('rig', 's', 'build', 10, 'bob', 1)`);
    sqlite.close();
    sqlite.open();
    const db = directoryDb(sqlite);
    initSchema(db, migrations);
    const reads = t.mock.method(db, "rows");
    assert.equal(db.stationViews("last")[0].joined, true);
    const [query, workspace] = reads.mock.calls[0].arguments;
    assert.equal(workspace, "last");
    const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(workspace).map((r) => r.detail).join(" | ");
    assert.match(plan, /SEARCH o USING (?:COVERING )?INDEX station_members_whole_by_station \(station=\?\)/);

    const all = () => db.stationViews(null).map(({ workspace, joined }) => [workspace, joined]);
    assert.deepEqual(all(), [["z", undefined], ["a", true], ["last", true]]);
    sqlite.exec("DELETE FROM station_members WHERE workspace = 'z'");
    assert.deepEqual(all(), [["a", undefined], ["last", true]]);
    sqlite.exec("UPDATE station_members SET rig = 1 WHERE workspace = 'a'");
    assert.deepEqual(all(), [["last", undefined]]);
    assert.ok(!("joined" in db.stationViews("last")[0]));
    sqlite.exec("UPDATE station_members SET rig = NULL WHERE workspace = 'a'");
    assert.deepEqual(all(), [["a", undefined], ["last", true]]);
  } finally {
    if (sqlite.isOpen) sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("initSchema creates indexes for hot Directory lookups and stays idempotent", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const db = directoryDb(sqlite);
    const migrations = { freePlan() {}, stationMembers() {}, stationCapFloor() {} };
    initSchema(db, migrations);
    initSchema(db, migrations);

    const indexes = new Set(
      (sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map((r) => r.name),
    );
    for (const name of [
      "workspaces_by_creator",
      "invitations_by_email",
      "invitations_by_workspace",
      "feedback_by_station",
      "feedback_by_chat_workspace",
    ]) {
      assert.ok(indexes.has(name), `missing index ${name}`);
    }

    const plans = [
      ["workspaces_by_creator", "SELECT COUNT(*) AS n FROM workspaces WHERE created_by = 'u1' AND max_members IS NULL"],
      ["invitations_by_email", "SELECT id FROM invitations WHERE email = 'a@b.c' AND expires_at > 100 ORDER BY expires_at"],
      ["invitations_by_workspace", "SELECT COUNT(*) AS n FROM invitations WHERE workspace = 'w1' AND expires_at > 100"],
      ["feedback_by_station", "SELECT id FROM feedback WHERE station = 's1' AND fixed_in IS NOT NULL AND told_at IS NULL AND status = 'fixed' ORDER BY number"],
      ["feedback_by_chat_workspace", "SELECT f.id FROM feedback f JOIN station_members s ON s.station = f.station AND s.workspace = f.chat_workspace WHERE f.chat_workspace = 'w1' AND EXISTS (SELECT 1 FROM feedback_replies r WHERE r.feedback = f.id AND r.author = 'team') ORDER BY f.number DESC LIMIT 200"],
    ] as const;
    for (const [index, query] of plans) {
      const detail = (sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all() as { detail: string }[]).map((r) => r.detail).join(" | ");
      assert.match(detail, new RegExp(`USING (?:COVERING )?INDEX ${index}`), `${query}: ${detail}`);
    }
  } finally {
    sqlite.close();
  }
});

test("deleteAccount's email sweeps and createInviteCode's read of its one code search by index", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const db = directoryDb(sqlite);
    initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });
    const plan = (query: string, ...args: SQLInputValue[]) =>
      (sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...args) as { detail: string }[]).map((r) => r.detail).join(" | ");
    for (const [table, index] of [
      ["pending", "pending_by_lower_email"],
      ["added", "added_by_lower_email"],
      ["invitations", "invitations_by_lower_email"],
      ["added_mail_retries", "added_mail_retries_by_lower_email"],
    ] as const) {
      const detail = plan(`DELETE FROM ${table} WHERE lower(email) IN (?, lower(?))`, "ö@b.c", "Ö@B.c");
      assert.match(detail, new RegExp(`SEARCH ${table} USING (?:COVERING )?INDEX ${index}`), `${table}: ${detail}`);
    }
    const otherUser = plan("SELECT 1 AS x FROM users WHERE email_lower = ? AND sub != ? LIMIT 1", "ö@b.c", "sub-1");
    assert.match(otherUser, /SEARCH users USING (?:COVERING )?INDEX users_by_email_lower/, otherUser);
    const one = plan("SELECT c.code FROM invite_codes c WHERE c.code IN (SELECT value FROM json_each(?))", JSON.stringify(["abc"]));
    assert.match(one, /SEARCH c USING (?:COVERING )?INDEX sqlite_autoindex_invite_codes_1/, one);
    assert.doesNotMatch(one, /SCAN c\b/, one);
  } finally {
    sqlite.close();
  }
});

test("initSchema notes the station identities and whole-station beginnings from before referrals, once", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    // A Directory from before referrals: a whole station of bob's (in two workspaces) and a rig of carol's.
    sqlite.exec(`CREATE TABLE users (sub TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', picture TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, last_seen INTEGER, admitted TEXT, beta INTEGER);
      CREATE TABLE station_members (workspace TEXT NOT NULL, station TEXT NOT NULL, name TEXT NOT NULL, emoji TEXT, icon TEXT, enrolled_at INTEGER NOT NULL, enrolled_by TEXT NOT NULL, rig INTEGER, PRIMARY KEY (workspace, station));
      INSERT INTO users (sub, email, created_at) VALUES ('bob', 'bob@example.test', 1), ('carol', 'carol@example.test', 1), ('dave', 'dave@example.test', 1);
      INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig) VALUES ('w1', 's1', 'a', 20, 'bob', NULL), ('w2', 's1', 'a', 10, 'bob', NULL), ('w1', 'r1', 'b', 30, 'carol', 1);`);
    const db = directoryDb(sqlite);
    const migrations = { freePlan() {}, stationMembers() {}, stationCapFloor() {} };
    initSchema(db, migrations);
    sqlite.exec("UPDATE users SET first_station_at = 99 WHERE sub = 'bob'");
    initSchema(db, migrations);
    assert.deepEqual(sqlite.prepare("SELECT station, at FROM enrolled_stations ORDER BY station").all().map((r: any) => [r.station, r.at]), [["r1", 30], ["s1", 10]]);
    assert.deepEqual(sqlite.prepare("SELECT sub, first_station_at FROM users ORDER BY sub").all().map((r: any) => [r.sub, r.first_station_at]), [["bob", 99], ["carol", null], ["dave", null]], "noted once; a rig is no beginning");
  } finally {
    sqlite.close();
  }
});

test("initSchema adds and backfills feedback.chat_workspace once on legacy feedback tables", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const ws1 = "01J9AAAAAAAAAAAAAAAAAAAAAA";
    const ws2 = "01J9BBBBBBBBBBBBBBBBBBBBBB";
    // Legacy feedback table without chat_workspace column.
    sqlite.exec(`
      CREATE TABLE feedback (id TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE, key TEXT NOT NULL, channel TEXT NOT NULL, sender TEXT NOT NULL, station TEXT, workspace TEXT, account TEXT, title TEXT NOT NULL, body TEXT NOT NULL, area TEXT NOT NULL, reporter TEXT NOT NULL DEFAULT '', context TEXT, logs TEXT, status TEXT NOT NULL DEFAULT 'new', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO feedback (id, number, key, channel, sender, station, workspace, account, title, body, area, reporter, context, logs, status, created_at, updated_at) VALUES
        ('f1', 1, 'k1', 'stable', 's1', 's1', '${ws1}', NULL, 't1', 'b1', 'station', '', '${JSON.stringify({ session: "c1", workspace: ws1 })}', NULL, 'new', 1, 1),
        ('f2', 2, 'k2', 'stable', 's1', 's1', '${ws1}', NULL, 't2', 'b2', 'station', '', '${JSON.stringify({ session: "c2", link: `https://app.still.fail/o/${ws2}/s1/c2` })}', NULL, 'new', 2, 2),
        ('f3', 3, 'k3', 'stable', 's1', 's1', '${ws1}', NULL, 't3', 'b3', 'station', '', '{"session":"c3","workspace":"truncated', NULL, 'new', 3, 3),
        ('f4', 4, 'k4', 'stable', 's1', 's1', '${ws1}', NULL, 't4', 'b4', 'station', '', '{"session":"c4","workspace":""}', NULL, 'new', 4, 4),
        ('f5', 5, 'k5', 'stable', 'u1', NULL, NULL, 'u1', 't5', 'b5', 'web', '', NULL, NULL, 'new', 5, 5);
    `);
    const db = directoryDb(sqlite);
    const migrations = { freePlan() {}, stationMembers() {}, stationCapFloor() {} };
    initSchema(db, migrations);
    // Running initSchema again is a no-op once recorded in migrations.
    sqlite.exec("UPDATE feedback SET chat_workspace = 'manual-override' WHERE id = 'f1'");
    initSchema(db, migrations);

    assert.deepEqual(
      sqlite.prepare("SELECT id, chat_workspace FROM feedback ORDER BY number").all().map((r: any) => [r.id, r.chat_workspace]),
      [["f1", "manual-override"], ["f2", ws2], ["f3", null], ["f4", null], ["f5", null]],
    );
  } finally {
    sqlite.close();
  }
});
