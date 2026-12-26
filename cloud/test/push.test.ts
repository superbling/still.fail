import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { exportPKCS8, generateKeyPair, jwtVerify } from "jose";
import { encodeTime } from "ulid";
import { pushSampling } from "../src/push-sampling.ts";
import { harness, type OutboundRequest } from "./harness.ts";
import { signer } from "./lock-signer.ts";
import { readFileSync } from "node:fs";
import { pushNoticeCode } from "../src/pushCode.ts";
import { APNS_MAX_BYTES, apnsAlertJson } from "../src/apns.ts";
import { workerScripts } from "./bundles.ts";
import { appProduct, supersededBy } from "../src/pushProduct.ts";
import { line, noticeBody, noticeBodyFor, shown, showsOf } from "../src/noticeText.ts";
import { encrypt, fromB64url, senderKeys, toB64url, vapidAuthorization } from "../src/webpush.ts";

let fcmKeys: ReturnType<typeof generateKeyPair> | undefined;

type Harness = Awaited<ReturnType<typeof harness>>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");
const encoder = new TextEncoder();

// ── Web Push encryption (RFC 8291) ────────────────────────────────────────

/** RFC 8291's example (section 5 and appendix A). */
const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  result: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

/** A browser's subscription keys: the private key it decrypts with, and what it gives the application. */
async function browser() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  return { privateKey: pair.privateKey, p256dh: toB64url(new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer)), auth: toB64url(crypto.getRandomValues(new Uint8Array(16))) };
}

async function hkdf(salt: Uint8Array, ikm: BufferSource, info: string | Uint8Array, bytes: number) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: typeof info === "string" ? encoder.encode(info) : info }, key, bytes * 8));
}

/** What a browser does with a push's body (RFC 8291 and RFC 8188, one record). */
async function decrypt(body: Uint8Array, ua: { privateKey: CryptoKey; p256dh: string; auth: string }): Promise<string> {
  const salt = body.slice(0, 16);
  assert.equal(new DataView(body.buffer, body.byteOffset).getUint32(16), 4096);
  const idLength = body[20]!;
  const asPublic = body.slice(21, 21 + idLength);
  const sealed = body.slice(21 + idLength);
  const asKey = await crypto.subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = { name: "ECDH", public: asKey };
  const secret = await crypto.subtle.deriveBits(ecdh, ua.privateKey, 256);
  const info = new Uint8Array([...encoder.encode("WebPush: info\0"), ...fromB64url(ua.p256dh), ...asPublic]);
  const ikm = await hkdf(fromB64url(ua.auth), secret, info, 32);
  const cek = await crypto.subtle.importKey("raw", await hkdf(salt, ikm, "Content-Encoding: aes128gcm\0", 16), "AES-GCM", false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: await hkdf(salt, ikm, "Content-Encoding: nonce\0", 12) }, cek, sealed));
  let end = plain.length - 1;
  while (end >= 0 && plain[end] === 0) end--;
  assert.equal(plain[end], 2, "the last record's delimiter");
  return new TextDecoder().decode(plain.slice(0, end));
}

test("Web Push encryption gives RFC 8291's example, byte for byte", async () => {
  const keys = await senderKeys(RFC.asPublic, RFC.asPrivate);
  const body = await encrypt(encoder.encode(RFC.plaintext), RFC.uaPublic, RFC.auth, { keys, salt: fromB64url(RFC.salt) });
  assert.equal(toB64url(body), RFC.result);
  // And the RFC's user agent reads it.
  const point = fromB64url(RFC.uaPublic);
  const privateKey = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: toB64url(point.slice(1, 33)), y: toB64url(point.slice(33)), d: RFC.uaPrivate }, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  assert.equal(await decrypt(body, { privateKey, p256dh: RFC.uaPublic, auth: RFC.auth }), RFC.plaintext);
});

test("a pushed message decrypts with the subscription's keys, and not with another's", async () => {
  const ua = await browser();
  const message = JSON.stringify({ type: "notice", body: "需要你处理 · 看一下 🔥" });
  const body = await encrypt(encoder.encode(message), ua.p256dh, ua.auth);
  assert.equal(await decrypt(body, ua), message);
  assert.notEqual(toB64url(await encrypt(encoder.encode(message), ua.p256dh, ua.auth)), toB64url(body), "a fresh key and salt each time");
  const other = await browser();
  await assert.rejects(decrypt(body, { ...other, p256dh: ua.p256dh }));
});

/** A VAPID key pair as the secrets hold it. */
async function vapidKeys() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  return { publicKey: toB64url(new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer)), privateKey: jwk.d! };
}

/** Checks a push's `Authorization: vapid t=…, k=…` (RFC 8292) and gives its claims. */
async function vapidClaims(authorization: string, publicKey: string) {
  const match = /^vapid t=([^,]+), k=([A-Za-z0-9_-]+)$/.exec(authorization);
  assert.ok(match, authorization);
  assert.equal(match[2], publicKey);
  const [header, claims, signature] = match[1]!.split(".");
  assert.deepEqual(JSON.parse(new TextDecoder().decode(fromB64url(header!))), { typ: "JWT", alg: "ES256" });
  const key = await crypto.subtle.importKey("raw", fromB64url(publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, fromB64url(signature!), encoder.encode(`${header}.${claims}`)), "signed with the VAPID key");
  return JSON.parse(new TextDecoder().decode(fromB64url(claims!))) as { aud: string; exp: number; sub: string };
}

test("the VAPID token is ES256 for the endpoint's origin, for at most 12 hours", async () => {
  const keys = await vapidKeys();
  const now = 1_790_000_000;
  const claims = await vapidClaims(await vapidAuthorization({ ...keys, subject: "mailto:ops@example.test" }, "https://push.example:8443/send/abc?x=1", now), keys.publicKey);
  assert.equal(claims.aud, "https://push.example:8443");
  assert.equal(claims.sub, "mailto:ops@example.test");
  assert.ok(claims.exp > now && claims.exp <= now + 12 * 3600);
});

test("a notification's text is one line of at most 140 characters, made by its kind", () => {
  assert.equal(noticeBody("done", "修好了\n\n  部署  完成", "Claude"), "Claude: 修好了 部署 完成");
  assert.equal(noticeBody("message", "hi", "Bob"), "Bob: hi");
  assert.equal(noticeBody("block", "要你确认", "Claude"), "需要你处理 · 要你确认");
  assert.equal(noticeBody("failed", "token runs out"), "出错 · token runs out");
  assert.equal(noticeBody("done", "no one said it"), "no one said it");
  // In the language of the device it goes to.
  assert.equal(noticeBody("block", "confirm this", "Claude", "en"), "Needs you · confirm this");
  const long = line("字".repeat(200));
  assert.equal(Array.from(long).length, 140);
  assert.ok(long.endsWith("…"));
  assert.equal(Array.from(line("🔥".repeat(141))).length, 140, "cut by character, not UTF-16 unit");
  assert.equal(line("x".repeat(140)), "x".repeat(140));
});

test("a message notice keeps a flag whole at the 140-code-point limit", () => {
  const lead = "a".repeat(133);
  const text = lead + "🇯🇵!";
  assert.equal(noticeBody("message", text, undefined, "en"), text);
  assert.equal(noticeBody("message", text, "Lee", "en"), "Lee: " + lead + "…");
  const fits = "a".repeat(138) + "🇯🇵";
  assert.equal(line(fits), fits);
  assert.equal(line("a".repeat(137) + "🇯🇵!!"), "a".repeat(137) + "🇯🇵…");
  assert.equal(line("a".repeat(138) + "e\u0301!"), "a".repeat(138) + "…");
});

test("a notification says what was said as plain words, Markdown's marks out, as a chat's row shows it", () => {
  assert.equal(noticeBody("done", "## 结论\n- 改成 `tsgo` 了，**快**很多\n- 看 [PR #12](https://github.com/a/b/pull/12)", "Claude"), "Claude: 结论 改成 tsgo 了，快很多 看 PR #12");
  assert.equal(noticeBody("message", "![](shot.png) https://x.dev/a", "Bob"), "Bob: [图片] [链接]");
  assert.equal(noticeBody("message", "see https://x.dev/a", "Bob", "en"), "Bob: see [link]");
  assert.equal(noticeBody("block", "选 **A** 还是 *B*", "Claude"), "需要你处理 · 选 A 还是 B");
});

test("a link, picture or Slack link the text was cut off in the middle of shows as its words, as a chat's row shows it", () => {
  const cut = "[排查退组失效原因](https://app.example.test/o/01EXAMPLE00000000000000000/" + "a".repeat(64) + "/bot%40hub.01EXAMPLE";
  assert.equal(noticeBody("done", cut, "Claude"), "Claude: 排查退组失效原因");
  assert.equal(noticeBody("message", "见 [](https://example.com/very/long", "Bob"), "Bob: 见 [链接]");
  assert.equal(noticeBody("message", "See [](https://example.com/very/long", "Bob", "en"), "Bob: See [link]");
  assert.equal(noticeBody("message", "![shot](https://example.com/a/very/long", "Bob"), "Bob: [图片]");
  assert.equal(noticeBody("message", "[说明](<https://example.com/long", "Bob"), "Bob: 说明");
  assert.equal(noticeBody("message", "<https://example.com/long|标题", "Bob"), "Bob: 标题");
  assert.equal(noticeBody("message", "<https://example.com/long", "Bob"), "Bob: [链接]");
  assert.equal(noticeBody("message", "<https://example.com/long|", "Bob"), "Bob: [链接]");
  // What is not a cut link stays as it was.
  assert.equal(noticeBody("message", "[备注](待补充", "Bob"), "Bob: [备注](待补充");
  assert.equal(noticeBody("message", "第一行 [a](https://unclosed\n第二行", "Bob"), "Bob: 第一行 [a]([链接] 第二行");
  assert.equal(noticeBody("message", "[a](https://x.y/z) 和 [b](https://x.y/w)", "Bob"), "Bob: a 和 b");
});

test("a device that says what it shows gets only those kinds, and with its preview off only what happened", () => {
  const shows = showsOf({ kinds: { wait: true, failed: true, done: "off", message: false }, preview: false });
  assert.deepEqual([shown(shows, "block"), shown(shows, "failed"), shown(shows, "done"), shown(shows, "message"), shown(shows, "new_kind")], [true, true, false, false, false]);
  assert.equal(noticeBodyFor(shows, "block", "要你确认", "Claude"), "待你决定");
  assert.equal(noticeBodyFor(shows, "failed", "token runs out", undefined, "en"), "Something went wrong");
  // A done turn's while away or always: a push comes with no page in front.
  assert.ok(shown(showsOf({ kinds: { done: "away" }, preview: true }), "done"));
  assert.equal(noticeBodyFor(showsOf({ kinds: {}, preview: true }), "message", "hi", "Bob"), "Bob: hi");
  // An older app says nothing: every kind, in full.
  assert.equal(showsOf({ kind: "fcm", token: "t" }), null);
  assert.ok(shown(null, "message"));
  assert.equal(noticeBodyFor(null, "message", "hi", "Bob"), "Bob: hi");
});

test("a device that turned a workspace off gets nothing of it", () => {
  const shows = showsOf({ kinds: {}, preview: true, muted: ["01HZWORKSPACEOFF0000000000"] });
  assert.ok(!shown(shows, "block", "01HZWORKSPACEOFF0000000000"));
  assert.ok(shown(shows, "block", "01HZWORKSPACEON00000000000"));
  // An app from before says none: every workspace.
  assert.ok(shown(showsOf({ kinds: {}, preview: true }), "block", "01HZWORKSPACEOFF0000000000"));
});

// ── still.fail cloud ──────────────────────────────────────────────────────

async function key() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}
type Station = Awaited<ReturnType<typeof key>>;

/** Alice's workspace with a station in it, and Bob a member of it. */
async function workspace(h: Harness) {
  const aliceTokens = await h.login("alice");
  const bobTokens = await h.login("bob");
  const alice = h.as(aliceTokens);
  const id = ((await (await alice("POST", "/v1/workspaces", { name: "Home" })).json()) as any).id as string;
  assert.equal((await alice("POST", `/v1/workspaces/${id}/members`, { role: "member", emails: ["bob@example.test"] })).status, 200);
  const station = await enrollStation(h, aliceTokens, id, "willow");
  return { id, station, aliceTokens, bobTokens };
}

async function enrollStation(h: Harness, owner: Awaited<ReturnType<Harness["login"]>>, id: string, name: string) {
  const enrollment = (await (await h.as(owner)("POST", `/v1/workspaces/${id}/enrollments`, { name })).json()) as any;
  const station = await key();
  const response = await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: enrollment.token, station: station.id, signature: await station.sign(`stillfail-station-enroll-v1:${h.origin}:${enrollment.token}:${station.id}`) }),
  });
  assert.equal(response.status, 200);
  return station;
}

/** Sends notices as the station, signed (with another tag or prefix, or over another body, when a test says). */
async function notify(h: Harness, station: Station, notices: unknown[], sign: { tag?: string; body?: string } = {}) {
  const body = JSON.stringify({ notices });
  const ts = h.now();
  const digest = createHash("sha256").update(sign.body ?? body).digest("hex");
  const headers = { "content-type": "application/json", "x-stillfail-station": station.id, "x-stillfail-ts": String(ts), "x-stillfail-signature": await station.sign(`${sign.tag ?? "stillfail-station-notify-v1"}:${h.origin}:${station.id}:${ts}:${digest}`) };
  return h.fetch("/v1/stations/notify", { method: "POST", headers, body });
}

const notice = (to: string[], extra: Record<string, unknown> = {}) => ({ to, kind: "done", session: "chat:c-1/x y", thread: 7, title: "部署挂了", by: "Claude", text: "修好了", at: 1790000000000, ...extra });

/** Push services as the tests see them: what each endpoint got; an endpoint listed in `gone` answers 410. */
function pushServices() {
  const got: OutboundRequest[] = [];
  const gone = new Set<string>();
  const answer = (request: OutboundRequest) => {
    got.push(request);
    return { status: gone.has(request.url) ? 410 : 201 };
  };
  return { got, gone, answer, to: (endpoint: string) => got.filter((r) => r.url === endpoint) };
}

const register = (h: Harness, tokens: { access_token: string }, method: "POST" | "DELETE", value: unknown) =>
  h.fetch("/v1/push", { method, headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json" }, body: JSON.stringify(value) });

test("without a VAPID key there is no key to subscribe with, and browsers are not registered", async () => {
  const h = await harness();
  try {
    assert.equal((await h.fetch("/v1/push/key")).status, 404);
    const tokens = await h.login("alice");
    const ua = await browser();
    assert.equal((await register(h, tokens, "POST", { kind: "web", endpoint: "https://push.example/a", keys: { p256dh: ua.p256dh, auth: ua.auth } })).status, 503);
    // FCM tokens are kept all the same (sent once the service account is there).
    assert.equal((await register(h, tokens, "POST", { kind: "fcm", token: "device-token-1" })).status, 204);
  } finally {
    await h.close();
  }
});

test("a browser registers, gets its notices encrypted and signed for, and unregisters", async () => {
  const vapid = await vapidKeys();
  const services = pushServices();
  const h = await harness({ vapid, push: services.answer });
  try {
    assert.deepEqual(await (await h.fetch("/v1/push/key")).json(), { vapid: vapid.publicKey });
    const { id, station, aliceTokens } = await workspace(h);
    const ua = await browser();
    const endpoint = "https://push.example/send/alice-1";
    // Not signed in, or not a subscription: refused.
    assert.equal((await h.fetch("/v1/push", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
    for (const bad of [{ kind: "web", endpoint: "http://push.example/x", keys: ua }, { kind: "web", endpoint, keys: { p256dh: "abc", auth: ua.auth } }, { kind: "web", endpoint, keys: { p256dh: ua.p256dh } }, { kind: "fcm", token: "" }, { kind: "apns", token: "x" }]) {
      assert.equal((await register(h, aliceTokens, "POST", bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await register(h, aliceTokens, "POST", { kind: "web", endpoint, keys: { p256dh: ua.p256dh, auth: ua.auth + "==" } })).status, 204);

    const response = await notify(h, station, [notice(["Alice@Example.test"])]);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { sent: 1 });
    const [push] = services.to(endpoint);
    assert.ok(push);
    assert.equal(push.method, "POST");
    assert.equal(push.headers["content-encoding"], "aes128gcm");
    assert.equal(push.headers.ttl, "86400");
    assert.equal(push.headers.urgency, "high");
    assert.match(push.headers.topic!, /^[A-Za-z0-9_-]{32}$/);
    const claims = await vapidClaims(push.headers.authorization!, vapid.publicKey);
    assert.equal(claims.aud, "https://push.example");
    assert.equal(claims.sub, "mailto:ops@example.test");
    assert.deepEqual(JSON.parse(await decrypt(push.body, ua)), {
      type: "notice", kind: "done", title: "部署挂了", body: "Claude: 修好了",
      tag: `${id}/${station.id}/chat:c-1/x y`, groupTag: `${id}/${station.id}/chat:c-1/x y`, url: `/o/${id}/${station.id}/${encodeURIComponent("chat:c-1/x y")}`,
      workspace: id, station: station.id, session: "chat:c-1/x y", at: "1790000000000",
    });

    // Registered again: still one registration, one push.
    assert.equal((await register(h, aliceTokens, "POST", { kind: "web", endpoint, keys: { p256dh: ua.p256dh, auth: ua.auth } })).status, 204);
    assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test"])])).json(), { sent: 1 });
    assert.equal(services.to(endpoint).length, 2);

    assert.equal((await register(h, aliceTokens, "DELETE", { endpoint })).status, 204);
    assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test"])])).json(), { sent: 0 });
    assert.equal(services.to(endpoint).length, 2);
  } finally {
    await h.close();
  }
});

test("a station's notices reach only members of its workspace, those they name", async () => {
  const vapid = await vapidKeys();
  const services = pushServices();
  const h = await harness({ vapid, push: services.answer });
  try {
    const { station, aliceTokens, bobTokens } = await workspace(h);
    // Carol is signed in, but not in Alice's workspace.
    const carolTokens = await h.login("carol");
    const endpoints = { alice: "https://push.example/alice", bob: "https://push.example/bob", carol: "https://push.example/carol" };
    for (const [who, tokens] of [["alice", aliceTokens], ["bob", bobTokens], ["carol", carolTokens]] as const) {
      const ua = await browser();
      assert.equal((await register(h, tokens, "POST", { kind: "web", endpoint: endpoints[who], keys: { p256dh: ua.p256dh, auth: ua.auth } })).status, 204);
    }
    const response = await notify(h, station, [
      notice(["bob@example.test", "carol@example.test", "nobody@example.test"]),
      notice(["alice@example.test", "bob@example.test"], { kind: "block", session: "s2" }),
      { to: ["alice@example.test"], kind: "done" }, // not a notice: skipped
    ]);
    assert.deepEqual(await response.json(), { sent: 3 });
    assert.equal(services.to(endpoints.alice).length, 1);
    assert.equal(services.to(endpoints.bob).length, 2);
    assert.equal(services.to(endpoints.carol).length, 0, "not a member of the station's workspace");
  } finally {
    await h.close();
  }
});

test("a device signed in with several accounts is registered with each, and gets a notice for both once", async () => {
  const vapid = await vapidKeys();
  const services = pushServices();
  const h = await harness({ vapid, push: services.answer });
  try {
    const { station, aliceTokens, bobTokens } = await workspace(h);
    const ua = await browser();
    const shared = "https://push.example/shared";
    for (const tokens of [aliceTokens, bobTokens]) assert.equal((await register(h, tokens, "POST", { kind: "web", endpoint: shared, keys: { p256dh: ua.p256dh, auth: ua.auth } })).status, 204);
    assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test", "bob@example.test"])])).json(), { sent: 1 });
    assert.deepEqual(await (await notify(h, station, [notice(["bob@example.test"])])).json(), { sent: 1 }, "bob's registration is still there");
    // Bob takes his off; Alice's stays.
    assert.equal((await register(h, bobTokens, "DELETE", { endpoint: shared })).status, 204);
    assert.deepEqual(await (await notify(h, station, [notice(["bob@example.test"])])).json(), { sent: 0 });
    assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test"])])).json(), { sent: 1 });
    // Registered with both again: once its push service says it is gone, it is gone for both.
    assert.equal((await register(h, bobTokens, "POST", { kind: "web", endpoint: shared, keys: { p256dh: ua.p256dh, auth: ua.auth } })).status, 204);
    services.gone.add(shared);
    assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test"])])).json(), { sent: 0 });
    assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test"]), notice(["bob@example.test"])])).json(), { sent: 0 });
    assert.equal(services.to(shared).length, 4, "not pushed to again once gone");
  } finally {
    await h.close();
  }
});

test("notices signed wrong, or by a station not enrolled, are refused", async () => {
  const vapid = await vapidKeys();
  const services = pushServices();
  const h = await harness({ vapid, push: services.answer });
  try {
    const { station, aliceTokens } = await workspace(h);
    const ua = await browser();
    await register(h, aliceTokens, "POST", { kind: "web", endpoint: "https://push.example/a", keys: { p256dh: ua.p256dh, auth: ua.auth } });
    const to = [notice(["alice@example.test"])];
    assert.equal((await notify(h, station, to, { body: "{}" })).status, 401, "another body");
    assert.equal((await notify(h, station, to, { tag: "stillfail-station-telemetry-v1" })).status, 401, "a trace's signature");
    assert.equal((await notify(h, await key(), to)).status, 401, "not enrolled");
    assert.equal((await h.fetch("/v1/stations/notify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ notices: to }) })).status, 401, "not signed");
    assert.equal((await notify(h, station, to, { tag: "ember-station-notify-v1" })).status, 401, "the old name's tag");
    assert.equal(services.got.length, 0);
    assert.equal((await notify(h, station, [], {})).status, 200);
  } finally {
    await h.close();
  }
});

test("a registration its push service says is gone is dropped; other failures are not", async () => {
  const vapid = await vapidKeys();
  const services = pushServices();
  const h = await harness({ vapid, push: (request) => (request.url.endsWith("/broken") ? (services.got.push(request), { status: 500 }) : services.answer(request)) });
  try {
    const { station, aliceTokens } = await workspace(h);
    const live = "https://push.example/live", gone = "https://push.example/gone", broken = "https://push.example/broken";
    for (const endpoint of [live, gone, broken]) {
      const ua = await browser();
      await register(h, aliceTokens, "POST", { kind: "web", endpoint, keys: { p256dh: ua.p256dh, auth: ua.auth } });
    }
    services.gone.add(gone);
    assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test"])])).json(), { sent: 1 });
    assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test"])])).json(), { sent: 1 });
    assert.equal(services.to(live).length, 2);
    assert.equal(services.to(gone).length, 1, "dropped after its 410");
    assert.equal(services.to(broken).length, 2, "kept after its 500");
  } finally {
    await h.close();
  }
});

test("signing a session out takes its registrations; the account's other sessions keep theirs", async () => {
  const vapid = await vapidKeys();
  const services = pushServices();
  const h = await harness({ vapid, push: services.answer });
  try {
    const { station, bobTokens } = await workspace(h);
    const laptop = await h.login("bob");
    const phone = "https://push.example/bob-phone", desk = "https://push.example/bob-laptop";
    for (const [endpoint, tokens] of [[phone, bobTokens], [desk, laptop]] as const) {
      const ua = await browser();
      await register(h, tokens, "POST", { kind: "web", endpoint, keys: { p256dh: ua.p256dh, auth: ua.auth } });
    }
    const out = await h.fetch("/v1/auth/logout", { method: "POST", headers: { authorization: `Bearer ${bobTokens.refresh_token}`, "content-type": "application/json" }, body: '{"all":false}' });
    assert.equal(out.status, 200);
    assert.deepEqual(await (await notify(h, station, [notice(["bob@example.test"])])).json(), { sent: 1 });
    assert.deepEqual([services.to(phone).length, services.to(desk).length], [0, 1]);
    // All of them.
    await h.fetch("/v1/auth/logout", { method: "POST", headers: { authorization: `Bearer ${laptop.refresh_token}`, "content-type": "application/json" }, body: '{"all":true}' });
    assert.deepEqual(await (await notify(h, station, [notice(["bob@example.test"])])).json(), { sent: 0 });
  } finally {
    await h.close();
  }
});

test("a pruned idle session no longer receives push notifications", async () => {
  const vapid = await vapidKeys();
  const services = pushServices();
  const h = await harness({ vapid, push: services.answer });
  try {
    const { station, bobTokens } = await workspace(h);
    const phone = "https://push.example/expired-phone";
    const ua = await browser();
    assert.equal((await register(h, bobTokens, "POST", { kind: "web", endpoint: phone, keys: { p256dh: ua.p256dh, auth: ua.auth } })).status, 204);
    const account = await h.object("ACCOUNTS", bobTokens.subject);
    await account.expire(bobTokens.session_id, "idle");
    // Signing in another device runs the production prune path, with no push registration from that new device.
    await h.login("bob");
    assert.equal((await h.as(bobTokens)("GET", "/v1/me")).status, 401);
    assert.ok(!(await account.statistics()).account.some((s: { id: string }) => s.id === bobTokens.session_id));
    assert.deepEqual(await (await notify(h, station, [notice(["bob@example.test"])])).json(), { sent: 0 });
    assert.equal(services.to(phone).length, 0);
  } finally {
    await h.close();
  }
});

test("iOS devices get an APNs alert signed with the team's key, a chat's replacing the last; a token APNs no longer has is dropped", async () => {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const key = { keyId: "KEY1234567", teamId: "TEAM123456", key: await exportPKCS8(privateKey) };
  const alice = "a1".repeat(32), gone = "b2".repeat(32), sandboxed = "c3".repeat(32);
  const got: OutboundRequest[] = [];
  const h = await harness({
    apns: JSON.stringify(key),
    push: (request) => {
      got.push(request);
      if (request.url.endsWith(gone)) return { status: 410, body: JSON.stringify({ reason: "Unregistered", timestamp: 1 }) };
      return { status: 200, body: "" };
    },
  });
  try {
    const { id, station, aliceTokens, bobTokens } = await workspace(h);
    for (const bad of [{ kind: "apns", token: "zz".repeat(32) }, { kind: "apns", token: alice, sandbox: "yes" }]) assert.equal((await register(h, aliceTokens, "POST", bad)).status, 400);
    assert.equal((await register(h, aliceTokens, "POST", { kind: "apns", token: alice.toUpperCase() })).status, 204);
    assert.equal((await register(h, bobTokens, "POST", { kind: "apns", token: gone })).status, 204);
    assert.equal((await register(h, bobTokens, "POST", { kind: "apns", token: sandboxed, sandbox: true })).status, 204);
    assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test", "bob@example.test"], { kind: "failed", text: "token runs out", seq: 12 })])).json(), { sent: 2 });

    const toAlice = got.find((r) => r.url === `https://api.push.apple.com/3/device/${alice}`)!;
    assert.ok(got.some((r) => r.url === `https://api.sandbox.push.apple.com/3/device/${sandboxed}`), "a development build's token, to the sandbox");
    const [head, claims] = toAlice.headers.authorization!.replace(/^bearer /, "").split(".").slice(0, 2).map((p) => JSON.parse(Buffer.from(p, "base64url").toString()));
    assert.deepEqual([head.alg, head.kid, claims.iss], ["ES256", key.keyId, key.teamId]);
    assert.ok(await jwtVerify(toAlice.headers.authorization!.replace(/^bearer /, ""), publicKey), "signed with the key");
    assert.equal(toAlice.headers["apns-topic"], "fail.still.iphone");
    assert.equal(toAlice.headers["apns-push-type"], "alert");
    const tag = `${id}/${station.id}/chat:c-1/x y`;
    assert.match(toAlice.headers["apns-collapse-id"]!, /^[0-9a-f]{48}$/, "the chat's, within APNs' 64 bytes");
    const body = JSON.parse(new TextDecoder().decode(toAlice.body));
    assert.deepEqual(body.aps, { alert: { title: "部署挂了", body: "出错 · token runs out" }, sound: "default", "content-available": 1, "thread-id": tag });
    assert.equal(body.url, `/o/${id}/${station.id}/${encodeURIComponent("chat:c-1/x y")}?message=12`, "what a tap opens");
    assert.equal(body.seq, "12");

    assert.equal(body.tag, `${tag}#urgent`, "a failure keeps a slot of its own");
    assert.equal(body.groupTag, tag);
    assert.equal(toAlice.headers["apns-collapse-id"], createHash("sha256").update(`${tag}#urgent`).digest("hex").slice(0, 48), "the hash of its slot, as the app's dismissal makes it");

    // The gone token is dropped; the same chat's next failure has the same collapse id; the provider token is kept.
    assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test", "bob@example.test"], { kind: "failed", text: "again" })])).json(), { sent: 2 });
    const again = got.filter((r) => r.url.endsWith(alice));
    assert.equal(again.length, 2);
    assert.equal(again[1]!.headers["apns-collapse-id"], toAlice.headers["apns-collapse-id"]);
    assert.equal(again[1]!.headers.authorization, toAlice.headers.authorization);
    assert.equal(got.filter((r) => r.url.endsWith(gone)).length, 1);

    // Its done after it takes the chat's other slot: the failure shown stays; both in the chat's one thread.
    assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test"])])).json(), { sent: 1 });
    const done = got.filter((r) => r.url.endsWith(alice)).at(-1)!;
    assert.equal(done.headers["apns-collapse-id"], createHash("sha256").update(tag).digest("hex").slice(0, 48));
    assert.equal(JSON.parse(new TextDecoder().decode(done.body)).aps["thread-id"], tag);

    // Taken off by its token, as the app's core says it.
    assert.equal((await register(h, aliceTokens, "DELETE", { token: alice })).status, 204);
    assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test"])])).json(), { sent: 0 });
  } finally {
    await h.close();
  }
});

test("one cloud pushes to both products' Android apps: a token goes by its own project's account, kept for next time", async () => {
  const keyOf = async (project: string) => ({ type: "service_account", project_id: project, client_email: `push@${project}.iam.gserviceaccount.com`, private_key: await exportPKCS8((await generateKeyPair("RS256", { extractable: true })).privateKey), token_uri: "https://oauth.example/token" });
  const stillfail = await keyOf("stillfail-test"), monoid = await keyOf("monoid-test");
  // Each project's app's tokens: another project's account is answered as FCM does.
  const own: Record<string, string> = { "alice-token": "stillfail-test", "bob-token": "monoid-test" };
  const got: OutboundRequest[] = [];
  const h = await harness({
    fcm: JSON.stringify(stillfail),
    fcmMore: JSON.stringify([monoid]),
    push: (request) => {
      got.push(request);
      if (request.url === stillfail.token_uri) return { status: 200, body: JSON.stringify({ access_token: "access", expires_in: 3600, token_type: "Bearer" }) };
      const project = /projects\/([^/]+)\/messages:send/.exec(request.url)![1]!;
      const message = JSON.parse(new TextDecoder().decode(request.body)).message;
      if (own[message.token] !== project) return { status: 403, body: JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED", details: [{ errorCode: "SENDER_ID_MISMATCH" }] } }) };
      return { status: 200, body: JSON.stringify({ name: `projects/${project}/messages/1` }) };
    },
  });
  try {
    const { station, aliceTokens, bobTokens } = await workspace(h);
    assert.equal((await register(h, aliceTokens, "POST", { kind: "fcm", token: "alice-token" })).status, 204);
    assert.equal((await register(h, bobTokens, "POST", { kind: "fcm", token: "bob-token" })).status, 204);
    const sends = () => got.filter((r) => r.url.endsWith("messages:send")).map((r) => `${/projects\/([^/]+)\//.exec(r.url)![1]} ${JSON.parse(new TextDecoder().decode(r.body)).message.token}`);
    const to = ["alice@example.test", "bob@example.test"];
    assert.deepEqual(await (await notify(h, station, [notice(to)])).json(), { sent: 2 });
    assert.deepEqual(sends().sort(), ["monoid-test bob-token", "stillfail-test alice-token", "stillfail-test bob-token"], "bob's tried with still.fail's first, then monoid's");
    assert.equal(got.filter((r) => r.url === stillfail.token_uri).length, 2, "an access token for each account");

    // Next time each goes straight to its own project, and neither is dropped.
    got.length = 0;
    assert.deepEqual(await (await notify(h, station, [notice(to)])).json(), { sent: 2 });
    assert.deepEqual(sends().sort(), ["monoid-test bob-token", "stillfail-test alice-token"]);
  } finally {
    await h.close();
  }
});

test("Android devices get a high-priority FCM data message; an unregistered token is dropped", async () => {
  const { privateKey } = await (fcmKeys ??= generateKeyPair("RS256", { extractable: true }));
  const account = { type: "service_account", project_id: "stillfail-test", client_email: "push@stillfail-test.iam.gserviceaccount.com", private_key: await exportPKCS8(privateKey), token_uri: "https://oauth.example/token" };
  const got: OutboundRequest[] = [];
  const h = await harness({
    fcm: JSON.stringify(account),
    push: (request) => {
      got.push(request);
      if (request.url === account.token_uri) return { status: 200, body: JSON.stringify({ access_token: "fcm-access", expires_in: 3600, token_type: "Bearer" }) };
      const message = JSON.parse(new TextDecoder().decode(request.body)).message;
      if (message.token === "gone-token") return { status: 404, body: JSON.stringify({ error: { code: 404, status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }) };
      return { status: 200, body: JSON.stringify({ name: "projects/stillfail-test/messages/1" }) };
    },
  });
  try {
    const { id, station, aliceTokens, bobTokens } = await workspace(h);
    assert.equal((await register(h, aliceTokens, "POST", { kind: "fcm", token: "alice-token" })).status, 204);
    assert.equal((await register(h, bobTokens, "POST", { kind: "fcm", token: "gone-token" })).status, 204);
    assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test", "bob@example.test"], { kind: "failed", text: "token runs out", seq: 12 })])).json(), { sent: 1 });

    const token = got.filter((r) => r.url === account.token_uri);
    assert.equal(token.length, 1, "one access token for all the pushes");
    const form = new URLSearchParams(new TextDecoder().decode(token[0]!.body));
    assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
    const assertion = JSON.parse(Buffer.from(form.get("assertion")!.split(".")[1]!, "base64url").toString());
    assert.equal(assertion.scope, "https://www.googleapis.com/auth/firebase.messaging");
    assert.equal(assertion.iss, account.client_email);

    const sends = got.filter((r) => r.url === "https://fcm.googleapis.com/v1/projects/stillfail-test/messages:send");
    assert.equal(sends.length, 2);
    const toAlice = sends.map((r) => ({ headers: r.headers, message: JSON.parse(new TextDecoder().decode(r.body)).message })).find((r) => r.message.token === "alice-token")!;
    assert.equal(toAlice.headers.authorization, "Bearer fcm-access");
    const tag = `${id}/${station.id}/chat:c-1/x y`;
    assert.deepEqual(toAlice.message.android, { priority: "HIGH" }, "no collapse key: the app replaces a chat's notification by its tag");
    assert.equal(toAlice.message.data.body, "出错 · token runs out");
    assert.equal(toAlice.message.data.tag, `${tag}#urgent`, "a failure keeps a slot of its own");
    assert.equal(toAlice.message.data.groupTag, tag, "the chat's notifications grouped by its base tag");
    assert.equal(toAlice.message.data.seq, "12", "the message it is about (none from an older station: above)");
    assert.equal(toAlice.message.data.url, `/o/${id}/${station.id}/${encodeURIComponent("chat:c-1/x y")}?message=12`, "opened at that message");
    assert.ok(Object.values(toAlice.message.data).every((v) => typeof v === "string"), "every value a string");

    // The unregistered token is gone; the access token is kept.
    assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test", "bob@example.test"])])).json(), { sent: 1 });
    assert.equal(got.filter((r) => r.url === account.token_uri).length, 1);
    assert.equal(got.filter((r) => r.url.endsWith("messages:send")).length, 3);

    // Alice's phone registered again, its preview off and people's messages off: only what happened, none of those.
    const hidden = { kind: "fcm", token: "alice-token", kinds: { wait: true, failed: true, done: "away", message: false }, preview: false };
    assert.equal((await register(h, aliceTokens, "POST", hidden)).status, 204);
    assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test"], { kind: "failed", text: "token runs out" }), notice(["alice@example.test"], { kind: "message", by: "Bob", text: "hi" })])).json(), { sent: 1 });
    const last = JSON.parse(new TextDecoder().decode(got.filter((r) => r.url.endsWith("messages:send")).at(-1)!.body)).message;
    assert.equal(last.data.body, "出错", "what was said not sent");
    assert.equal(last.data.title, "部署挂了");
  } finally {
    await h.close();
  }
});

test("billed-fallback notices default off, reach only workspace managers who opted in, and open profiles without session", async () => {
  // Unit checks for noticeText billed kind.
  assert.equal(shown(null, "billed"), false, "older registrations with shows=null never get billed notices");
  assert.equal(shown(showsOf({ kinds: {}, preview: true }), "billed"), false, "billed defaults off when omitted");
  assert.equal(shown(showsOf({ kinds: { billed: true }, preview: true }), "billed"), true);
  assert.equal(noticeBody("billed", "OpenRouter", "Claude Code", "zh"), "Claude Code 订阅已用完，已切到按量付费（OpenRouter）");
  assert.equal(noticeBody("billed", "OpenRouter", "Claude Code", "en"), "Claude Code subscriptions ran out; fell back to pay-as-you-go (OpenRouter)");
  assert.equal(noticeBodyFor(showsOf({ kinds: { billed: true }, preview: false }), "billed", "OpenRouter", "Claude Code", "zh"), "已切到按量付费");
  assert.equal(noticeBodyFor(showsOf({ kinds: { billed: true }, preview: false }), "billed", "OpenRouter", "Claude Code", "en"), "Pay-as-you-go fallback");

  const vapid = await vapidKeys();
  const services = pushServices();
  const h = await harness({ vapid, push: services.answer });
  try {
    const { id, station, aliceTokens, bobTokens } = await workspace(h);
    const aliceUa = await browser();
    const bobUa = await browser();
    const aliceEp = "https://push.example/alice-manager";
    const bobEp = "https://push.example/bob-member";
    // Both opt into billed, but only Alice is a manager (owner); Bob is a regular member.
    assert.equal((await register(h, aliceTokens, "POST", { kind: "web", endpoint: aliceEp, keys: { p256dh: aliceUa.p256dh, auth: aliceUa.auth }, kinds: { billed: false }, preview: true })).status, 204);
    assert.equal((await register(h, bobTokens, "POST", { kind: "web", endpoint: bobEp, keys: { p256dh: bobUa.p256dh, auth: bobUa.auth }, kinds: { billed: true }, preview: true })).status, 204);

    const billedNotice = { to: [], audience: "managers", kind: "billed", session: "billed:claude", thread: 0, title: "willow", by: "Claude Code", text: "OpenRouter", at: 1790000000000 };
    // With Alice's billed off, nobody gets it (Bob is not a manager).
    assert.deepEqual(await (await notify(h, station, [billedNotice])).json(), { sent: 0 });
    assert.equal(services.to(bobEp).length, 0);

    // Alice opts in to billed.
    assert.equal((await register(h, aliceTokens, "POST", { kind: "web", endpoint: aliceEp, keys: { p256dh: aliceUa.p256dh, auth: aliceUa.auth }, kinds: { billed: true }, preview: true, lang: "zh" })).status, 204);
    assert.deepEqual(await (await notify(h, station, [billedNotice])).json(), { sent: 1 });
    assert.equal(services.to(bobEp).length, 0);
    const [push] = services.to(aliceEp);
    assert.ok(push);
    const payload = JSON.parse(await decrypt(push.body, aliceUa));
    assert.deepEqual(payload, {
      type: "notice",
      kind: "billed",
      title: "willow",
      body: "Claude Code 订阅已用完，已切到按量付费（OpenRouter）",
      tag: `${id}/${station.id}/billed:claude`,
      url: `/w/${id}/s/${station.id}/profiles`,
      workspace: id,
      station: station.id,
      at: "1790000000000",
    });
    assert.equal("session" in payload, false, "billed push omits session so Android skips notice.bring");
  } finally {
    await h.close();
  }
});

test("profile login failure notices reach only workspace managers and open profiles without session", async () => {
  const vapid = await vapidKeys();
  const services = pushServices();
  const h = await harness({ vapid, push: services.answer });
  try {
    const { id, station, aliceTokens, bobTokens } = await workspace(h);
    const aliceUa = await browser();
    const bobUa = await browser();
    const aliceEp = "https://push.example/alice-manager-profile";
    const bobEp = "https://push.example/bob-member-profile";
    assert.equal((await register(h, aliceTokens, "POST", { kind: "web", endpoint: aliceEp, keys: { p256dh: aliceUa.p256dh, auth: aliceUa.auth }, kinds: { failed: true }, preview: true, lang: "zh" })).status, 204);
    assert.equal((await register(h, bobTokens, "POST", { kind: "web", endpoint: bobEp, keys: { p256dh: bobUa.p256dh, auth: bobUa.auth }, kinds: { failed: true }, preview: true, lang: "zh" })).status, 204);

    const profileNotice = { to: [], audience: "managers", kind: "failed", session: "profile:sh-1", thread: 0, title: "willow", by: "Claude Code", text: "登录已失效", at: 1790000000001 };
    assert.deepEqual(await (await notify(h, station, [profileNotice])).json(), { sent: 1 });
    assert.equal(services.to(bobEp).length, 0);
    const [push] = services.to(aliceEp);
    assert.ok(push);
    const payload = JSON.parse(await decrypt(push.body, aliceUa));
    assert.equal(payload.type, "notice");
    assert.equal(payload.kind, "failed");
    assert.equal(payload.tag, `${id}/${station.id}/profile:sh-1`);
    assert.equal(payload.url, `/w/${id}/s/${station.id}/profiles`);
    assert.equal(payload.workspace, id);
    assert.equal(payload.station, station.id);
    assert.equal(payload.at, "1790000000001");
    assert.equal("session" in payload, false, "profile push omits session so Android skips notice.bring");
  } finally {
    await h.close();
  }
});

test("a safe-mode newcomer's request to be let in reaches the workspace's owners and admins at most every ten minutes a person, and an owner's word that they are there reaches the newcomer", async () => {
  assert.equal(shown(showsOf({ kinds: { wait: false }, preview: true }), "approve"), false, "approvals go with what waits on the person");
  assert.equal(noticeBodyFor(showsOf({ kinds: {}, preview: false }), "approve", "Bob", undefined, "en", "cloud.notice.approveAsk"), "Waiting for you", "with its preview off, the name not said");
  const vapid = await vapidKeys();
  const services = pushServices();
  const h = await harness({ vapid, push: services.answer });
  try {
    const { id, aliceTokens, bobTokens } = await workspace(h);
    const [aliceUa, bobUa] = [await browser(), await browser()];
    const [aliceEp, bobEp] = ["https://push.example/alice-owner", "https://push.example/bob-newcomer"];
    assert.equal((await register(h, aliceTokens, "POST", { kind: "web", endpoint: aliceEp, keys: { p256dh: aliceUa.p256dh, auth: aliceUa.auth }, preview: true, kinds: {}, lang: "zh" })).status, 204);
    assert.equal((await register(h, bobTokens, "POST", { kind: "web", endpoint: bobEp, keys: { p256dh: bobUa.p256dh, auth: bobUa.auth }, preview: true, kinds: {}, lang: "en" })).status, 204);
    const bob = h.as(bobTokens);
    const alice = h.as(aliceTokens);
    const base = "ab".repeat(32);
    const ask = (b: string, label: string) => bob("POST", `/v1/workspaces/${id}/lock/requests`, { base: b, kind: "app", label });
    // Not in safe mode: listed, nobody pushed to.
    assert.equal(((await (await ask(base, "Bob's Mac")).json()) as any).notified, 0);
    assert.equal(services.to(aliceEp).length, 0);
    const owner = signer("alice");
    const genesis = await owner.genesis(id);
    assert.equal((await alice("POST", `/v1/workspaces/${id}/lock`, { entries: [genesis] })).status, 200);
    const asked = (await (await ask(base, "Bob's Mac")).json()) as any;
    // (what the answer says is what it said before, and how many were told: never anyone's push registration)
    assert.deepEqual(Object.keys(asked).sort(), ["base", "code", "created_at", "email", "endpoints", "kind", "label", "notified", "sign_key", "sub"]);
    assert.equal(asked.notified, 1);
    assert.equal(services.to(bobEp).length, 0, "the asker is not pushed to");
    const [push] = services.to(aliceEp);
    assert.ok(push);
    const payload = JSON.parse(await decrypt(push.body, aliceUa));
    assert.equal(payload.kind, "approve");
    assert.equal(payload.title, "Home");
    assert.match(payload.body, /^Name of bob 正在等待批准新设备/);
    assert.equal(payload.url, `/w/${id}/security`);
    // Asked again soon, of this device or one made up: listed anew, nobody pushed to again (by person, never by device).
    for (const again of [await (await ask(base, "Bob's Mac")).json(), await (await ask("ef".repeat(32), "Another")).json()] as any[]) {
      assert.equal(again.notified, 0);
      assert.equal(again.cooled, true, "told a moment ago, said so");
      assert.deepEqual(Object.keys(again).sort(), ["base", "code", "cooled", "created_at", "email", "endpoints", "kind", "label", "notified", "sign_key", "sub"]);
    }
    assert.equal(services.to(aliceEp).length, 1);
    // Bob, a member, cannot say he is there to let someone in; Alice can, and Bob hears it, and reads it of the list.
    assert.equal((await bob("POST", `/v1/workspaces/${id}/lock/requests/${base}/ready`)).status, 403);
    assert.equal((await alice("POST", `/v1/workspaces/${id}/lock/requests/${"cd".repeat(32)}/ready`)).status, 404);
    assert.deepEqual(await (await alice("POST", `/v1/workspaces/${id}/lock/requests/${base}/ready`)).json(), { sent: 1, noted: true });
    const ready = JSON.parse(await decrypt(services.to(bobEp)[0]!.body, bobUa));
    assert.equal(ready.kind, "approve");
    assert.match(ready.body, /is online now/);
    assert.equal(ready.url, `/w/${id}/security`);
    const own = ((await (await bob("GET", `/v1/workspaces/${id}/lock/requests`)).json()) as any).requests.find((r: any) => r.base === base);
    assert.equal(own.ready_by, "Name of alice");
    assert.equal(typeof own.ready_at, "number");
    // Said again within the minute: noted and told its page again, pushed nobody.
    assert.deepEqual(await (await alice("POST", `/v1/workspaces/${id}/lock/requests/${base}/ready`)).json(), { sent: 0, noted: true, cooled: true }, "pushed once a minute at most");
    assert.equal(services.to(bobEp).length, 1);
    // Bob's same device asks again: Alex's word kept for him; never for another person's device.
    await ask(base, "Bob's Mac");
    const kept = ((await (await bob("GET", `/v1/workspaces/${id}/lock/requests`)).json()) as any).requests.find((r: any) => r.base === base);
    assert.equal(kept.ready_by, "Name of alice", "a person asking again keeps the word they were given");
    // Taken out of the list as before.
    assert.equal((await alice("DELETE", `/v1/workspaces/${id}/lock/requests/${base}`)).status, 200);
    // Safe mode turned off: nothing told either way.
    assert.equal((await alice("POST", `/v1/workspaces/${id}/lock`, { entries: [genesis, await owner.entry(id, genesis, "disable", {})] })).status, 200);
    const late = (await (await ask("12".repeat(32), "Late")).json()) as any;
    assert.equal(late.notified, 0);
    assert.equal(late.cooled, undefined, "nothing told, not a wait");
    assert.deepEqual(await (await alice("POST", `/v1/workspaces/${id}/lock/requests/${"12".repeat(32)}/ready`)).json(), { sent: 0, noted: false });
  } finally {
    await h.close();
  }
});

/** Sends a whole notify body as the station, signed (`dismiss` beside `notices`). */
async function notifyWhole(h: Harness, station: Station, value: Record<string, unknown>) {
  const body = JSON.stringify(value);
  const ts = h.now();
  const digest = createHash("sha256").update(body).digest("hex");
  const headers = { "content-type": "application/json", "x-stillfail-station": station.id, "x-stillfail-ts": String(ts), "x-stillfail-signature": await station.sign(`stillfail-station-notify-v1:${h.origin}:${station.id}:${ts}:${digest}`) };
  return h.fetch("/v1/stations/notify", { method: "POST", headers, body });
}

async function fcmHarness() {
  const { privateKey } = await (fcmKeys ??= generateKeyPair("RS256", { extractable: true }));
  const account = { type: "service_account", project_id: "stillfail-test", client_email: "push@stillfail-test.iam.gserviceaccount.com", private_key: await exportPKCS8(privateKey), token_uri: "https://oauth.example/token" };
  const got: OutboundRequest[] = [];
  const h = await harness({
    fcm: JSON.stringify(account),
    push: (request) => {
      got.push(request);
      if (request.url === account.token_uri) return { status: 200, body: JSON.stringify({ access_token: "fcm-access", expires_in: 3600, token_type: "Bearer" }) };
      return { status: 200, body: JSON.stringify({ name: "projects/stillfail-test/messages/1" }) };
    },
  });
  const sent = () => got.filter((r) => r.url.endsWith("messages:send")).map((r) => JSON.parse(new TextDecoder().decode(r.body)).message);
  return { h, sent };
}

const presence = (h: Harness, tokens: { access_token: string }, value: unknown) =>
  h.fetch("/v1/presence", { method: "POST", headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json" }, body: JSON.stringify(value) });

test("a late opt-out leaves the same phone registered after re-enabling push", async () => {
  const { h, sent } = await fcmHarness();
  try {
    const { station, aliceTokens } = await workspace(h);
    const phone = { kind: "fcm", token: "phone_keep_1" };
    const run = "111122223333444455556666";
    const post = async (off: number, preview: boolean) => {
      const r = await register(h, aliceTokens, "POST", { ...phone, pushOrder: { run, off }, preview });
      assert.equal(r.status, 204);
    };
    const remove = async (off: number) => {
      const r = await register(h, aliceTokens, "DELETE", { ...phone, pushOrder: { run, off } });
      assert.equal(r.status, 204);
    };
    const check = async (n: number, hidden = false) => {
      const start = sent().length;
      const r = await notify(h, station, [notice(["alice@example.test"], { kind: "failed", text: "private detail" })]);
      assert.deepEqual(await r.json(), { sent: n });
      await h.settled();
      const messages = sent().slice(start);
      assert.deepEqual(messages.map(x => x.token), n ? [phone.token] : []);
      assert.ok(!JSON.stringify(messages).includes(run));
      if (n) assert.equal(messages[0].data.body.includes("private detail"), !hidden);
    };
    assert.equal((await register(h, aliceTokens, "POST", phone)).status, 204);
    await post(1, true);
    await remove(1);
    await check(1);
    // Updating the preview registers a new row. The next off still applies.
    await post(1, false);
    await remove(1);
    await check(1, true);
    await remove(2);
    await check(0);
    await post(3, true);
    await remove(1);
    await check(1);
    assert.equal((await register(h, aliceTokens, "DELETE", phone)).status, 204);
    await check(0);
  } finally {
    await h.close();
  }
});

test("a person at a desktop hears there, not on their phone: of the chat in front nothing, elsewhere all but a safe-mode request", async () => {
  const { h, sent } = await fcmHarness();
  try {
    const { id, station, bobTokens } = await workspace(h);
    const phone = await h.login("bob");
    assert.equal((await register(h, phone, "POST", { kind: "fcm", token: "bob-phone" })).status, 204);
    const chat = `${id}/${station.id}/chat:c-1/x y`;
    const kinds = ["done", "message", "wait", "failed", "approve"];
    const notices = kinds.map((kind) => notice(["bob@example.test"], { kind }));

    // Nothing in front: every kind reaches the phone.
    assert.deepEqual(await (await notify(h, station, notices)).json(), { sent: 5 });

    // Refused: no credential, a bad shape.
    assert.equal((await h.fetch("/v1/presence", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
    assert.equal((await presence(h, bobTokens, { focused: true, app: "tv" })).status, 400);

    // At the desktop in this chat: nothing of it reaches the phone, a safe-mode request neither.
    assert.equal((await presence(h, bobTokens, { focused: true, app: "desktop", workspace: id, chat })).status, 204);
    assert.deepEqual(await (await notify(h, station, notices)).json(), { sent: 0 });

    // At the desktop on another page: only the safe-mode request.
    assert.equal((await presence(h, bobTokens, { focused: true, app: "desktop", workspace: id, chat: null })).status, 204);
    assert.deepEqual(await (await notify(h, station, notices)).json(), { sent: 1 });
    assert.equal(sent().at(-1).data.kind, "approve");

    // The phone's own word that it is in front never quiets it.
    assert.equal((await presence(h, bobTokens, { focused: false, app: "desktop" })).status, 204);
    assert.equal((await presence(h, phone, { focused: true, app: "android", workspace: id, chat })).status, 204);
    assert.deepEqual(await (await notify(h, station, notices)).json(), { sent: 5 });

    // The desktop in front again, but the phone asked to hear anyway.
    assert.equal((await presence(h, bobTokens, { focused: true, app: "web", workspace: id, chat })).status, 204);
    assert.equal((await register(h, phone, "POST", { kind: "fcm", token: "bob-phone", kinds: {}, preview: true, suppressWhenActive: false })).status, 204);
    assert.deepEqual(await (await notify(h, station, notices)).json(), { sent: 5 });

    // The desktop signing out lets the phone hear again.
    assert.equal((await register(h, phone, "POST", { kind: "fcm", token: "bob-phone", kinds: {}, preview: true })).status, 204);
    assert.deepEqual(await (await notify(h, station, notices)).json(), { sent: 0 });
    assert.equal((await h.fetch("/v1/auth/logout", { method: "POST", headers: { authorization: `Bearer ${bobTokens.refresh_token}`, "content-type": "application/json" }, body: '{"all":false}' })).status, 200);
    assert.deepEqual(await (await notify(h, station, notices)).json(), { sent: 5 });
  } finally {
    await h.close();
  }
});

test("临时免打扰 pushes nothing till it ends; a station's dismissal takes a chat's notifications off phones silently, never a browser's", async () => {
  const { h, sent } = await fcmHarness();
  try {
    const { id, station, aliceTokens } = await workspace(h);
    const now = h.now() * 1000;
    const shows = { kinds: {}, preview: true };
    assert.equal((await register(h, aliceTokens, "POST", { kind: "fcm", token: "alice-phone", ...shows, dndUntil: now + 3_600_000 })).status, 204);
    assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test"], { kind: "failed" })])).json(), { sent: 0 });
    assert.equal((await register(h, aliceTokens, "POST", { kind: "fcm", token: "alice-phone", ...shows, dndUntil: now - 1 })).status, 204);
    assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test"], { kind: "failed" })])).json(), { sent: 1 });

    // Read on another device: a normal-priority data message naming both of the chat's slots, nothing to show.
    const before = sent().length;
    const answer = await notifyWhole(h, station, { workspace: id, notices: [], dismiss: [{ to: ["alice@example.test"], session: "chat:c-1/x y", at: 1790000000001 }, { to: [], session: "x" }] });
    assert.equal(answer.status, 200);
    const told = sent().slice(before);
    assert.equal(told.length, 1);
    const tag = `${id}/${station.id}/chat:c-1/x y`;
    assert.deepEqual(told[0].android, { priority: "NORMAL" });
    assert.deepEqual(told[0].data, { type: "dismiss", tag, urgentTag: `${tag}#urgent` });

    // Even under 免打扰 a dismissal goes (it shows nothing).
    assert.equal((await register(h, aliceTokens, "POST", { kind: "fcm", token: "alice-phone", ...shows, dndUntil: now + 3_600_000 })).status, 204);
    await notifyWhole(h, station, { notices: [], dismiss: [{ to: ["alice@example.test"], session: "chat:c-1/x y", at: 1 }] });
    assert.equal(sent().length, before + 2);
  } finally {
    await h.close();
  }
});

test("a dismissal reaches an iPhone as a background push naming the chat; a browser gets none", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const key = { keyId: "KEY1234567", teamId: "TEAM123456", key: await exportPKCS8(privateKey) };
  const phone = "a1".repeat(32);
  const got: OutboundRequest[] = [];
  const vapid = await vapidKeys();
  const h = await harness({ apns: JSON.stringify(key), vapid, push: (request) => (got.push(request), { status: 201, body: "" }) });
  try {
    const { id, station, aliceTokens } = await workspace(h);
    const ua = await browser();
    assert.equal((await register(h, aliceTokens, "POST", { kind: "apns", token: phone })).status, 204);
    assert.equal((await register(h, aliceTokens, "POST", { kind: "web", endpoint: "https://push.example/sub/1", keys: { p256dh: ua.p256dh, auth: ua.auth } })).status, 204);
    await notifyWhole(h, station, { notices: [], dismiss: [{ to: ["alice@example.test"], session: "chat:c-1/x y", at: 1 }] });
    assert.equal(got.filter((r) => r.url.startsWith("https://push.example")).length, 0, "no silent Web Push");
    const toPhone = got.filter((r) => r.url.endsWith(phone));
    assert.equal(toPhone.length, 1);
    assert.equal(toPhone[0]!.headers["apns-push-type"], "background");
    assert.equal(toPhone[0]!.headers["apns-priority"], "5");
    assert.equal(toPhone[0]!.headers["apns-collapse-id"], undefined);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(toPhone[0]!.body)), { aps: { "content-available": 1 }, type: "notice", workspace: id, station: station.id, session: "chat:c-1/x y", seq: "dismiss" });
  } finally {
    await h.close();
  }
});

test("Live Activity: the signed Station batch updates a private snapshot, desktop answers clear waits, and the last event ends it", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const topic = "build.monoid.iphone";
  const services = pushServices();
  const h = await harness({ apns: JSON.stringify({ topic, keyId: "LA12345678", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }), push: services.answer });
  try {
    const { id, station, aliceTokens, bobTokens } = await workspace(h);
    const now = h.now() * 1000;
    const a = "chat:c-" + "a".repeat(32), b = "local-id";
    const tag = (path: string) => createHash("sha256").update(path).digest("hex");
    const rows = [
      { id: crypto.randomUUID(), number: 1, phase: "running", since: now - 1000, tag: tag(id + "/" + a), title: "discard" },
      { id: crypto.randomUUID(), number: 2, phase: "running", since: now - 3000, tag: tag(id + "/" + station.id + "/" + b) },
    ];
    const device = "de".repeat(32), old = "aa".repeat(32), token = "bb".repeat(32), group = crypto.randomUUID();
    const give = (token: string, revision: number, selection = rows) => ({
      kind: "liveactivity", revision, workspace: id, registration: { group, app: topic, token, expires: now + 600_000, rows: selection },
    });
    assert.equal((await register(h, aliceTokens, "POST", give(old, now, [...rows, rows[0]!]))).status, 400, "a chat only once");
    assert.equal((await register(h, aliceTokens, "POST", give(old, now))).status, 204);
    assert.equal((await register(h, aliceTokens, "POST", give(token, now + 1))).status, 204);
    assert.equal((await register(h, bobTokens, "POST", give(token, now + 2))).status, 403, "another session cannot take it");
    assert.equal((await register(h, aliceTokens, "POST", give(old, now))).status, 204, "late rotation ignored");
    assert.equal((await register(h, aliceTokens, "POST", { kind: "apns", token: device })).status, 204);
    const to = ["alice@example.test"];
    const pushes = () => services.got.filter((r) => r.headers["apns-push-type"] === "liveactivity");
    const snapshots = () => pushes().map((r) => JSON.parse(new TextDecoder().decode(r.body)).aps);
    const block = notice(to, { session: a, kind: "block", requestKind: "reply", at: now + 10, text: "never send this" });
    assert.equal((await notify(h, station, [block], { body: "altered" })).status, 401);
    await notify(h, station, [notice(["bob@example.test"], { session: a, at: now + 4 }), notice(to, { session: "other", at: now + 5 })]);
    assert.equal(pushes().length, 0);
    await notify(h, station, [block, block]);
    assert.equal(pushes().length, 1, "one snapshot per batch");
    const first = pushes()[0]!;
    assert.ok(first.url.endsWith(token));
    assert.equal(first.headers["apns-topic"], topic + ".push-type.liveactivity");
    assert.equal(first.headers["apns-priority"], "10");
    assert.equal(snapshots()[0]["content-state"].version, now + 1);
    assert.equal(snapshots()[0]["stale-date"], snapshots()[0].timestamp + 900);
    assert.deepEqual(snapshots()[0]["content-state"].rows, [
      { id: rows[0]!.id, number: 1, phase: "reply", since: now + 10 },
      { id: rows[1]!.id, number: 2, phase: "running", since: now - 3000 },
    ]);
    assert.doesNotMatch(new TextDecoder().decode(first.body), /discard|never send|部署|title|chat:c-|tag|command|token/);
    await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: a, at: now + 11 }] });
    assert.equal(pushes().length, 1, "read is not an answer");
    const dismissals = () => services.got.filter((r) => r.headers["apns-push-type"] === "background").length;
    assert.equal(dismissals(), 1, "reading dismisses the ordinary alert");
    await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: a, at: now + 12, resumed: true }] });
    assert.equal(snapshots()[1]["content-state"].rows[0].phase, "running");
    assert.equal(dismissals(), 1, "a new turn must not clear another ordinary alert");
    assert.ok(snapshots()[1].timestamp > snapshots()[0].timestamp, "updates in the same second are ordered");
    await notify(h, station, [block]);
    assert.equal(pushes().length, 2, "late wait ignored");
    await notify(h, station, [notice(to, { session: a, kind: "failed", at: now + 16 })]);
    assert.equal(snapshots()[2].event, "update", "failure stays alongside other work");
    await notify(h, station, [notice(to, { session: b, kind: "done", at: now + 17 })]);
    const final = snapshots()[3];
    assert.equal(final.event, "end");
    assert.ok(final["dismissal-date"] <= final.timestamp + 60);
    await register(h, aliceTokens, "POST", give(token, now + 30));
    await notify(h, station, [notice(to, { session: b, kind: "approve", at: now + 32 })]);
    assert.equal(pushes().length, 4, "finished groups cannot be restarted by delayed events");
    assert.ok(services.got.some((r) => r.url.endsWith(device) && r.headers["apns-push-type"] === "alert"));
  } finally {
    await h.close();
  }
});

test("Live Activity: cancellation, 410 and sign-out clear only the right session", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const h = await harness({ apns: JSON.stringify({ keyId: "LA12345679", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }), push: services.answer });
  try {
    const { id, station, aliceTokens } = await workspace(h);
    const now = h.now() * 1000, session = "a";
    const token = "cd".repeat(32);
    const rows = [{ id: crypto.randomUUID(), number: 1, phase: "running", since: now, tag: createHash("sha256").update(id + "/" + station.id + "/a").digest("hex") }];
    const put = async (group: string, revision: number, clear = false) => {
      const registration = { app: "fail.still.iphone", token, group, rows: clear ? [] : rows, expires: now + 60_000 };
      assert.equal((await register(h, aliceTokens, "POST", { kind: "liveactivity", workspace: id, revision, registration })).status, 204);
    };
    const tell = (at: number, kind = "approve") => notify(h, station, [notice(["alice@example.test"], { session, kind, at })]);
    const group = crypto.randomUUID();
    await put(group, now);
    await put(group, now + 1, true);
    await put(group, now);
    await tell(now + 2);
    assert.equal(services.got.length, 0);
    const gone = crypto.randomUUID();
    await put(gone, now + 3);
    services.gone.add("https://api.push.apple.com/3/device/" + token);
    await tell(now + 4);
    await put(gone, now + 5);
    await tell(now + 5, "done");
    assert.equal(services.got.length, 1);
    await put(crypto.randomUUID(), now + 6);
    const out = await h.fetch("/v1/auth/logout", { method: "POST", headers: { authorization: "Bearer " + aliceTokens.refresh_token, "content-type": "application/json" }, body: '{"all":false}' });
    assert.equal(out.status, 200);
    await tell(now + 7);
    assert.equal(services.got.length, 1);
  } finally {
    await h.close();
  }
});

test("Live Activity: a handoff keeps the same chat, local keys stay local and revoking access stops updates", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const h = await harness({ apns: JSON.stringify({ keyId: "LA12345680", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }), push: services.answer });
  try {
    const { id, station, aliceTokens, bobTokens } = await workspace(h);
    const next = await enrollStation(h, aliceTokens, id, "maple");
    const now = h.now() * 1000;
    const globalKey = "chat:c-" + "e".repeat(32);
    const rows = [globalKey, station.id + "/shared"].map((path, i) => ({
      id: crypto.randomUUID(), number: i + 1, phase: "running", since: now - 2000,
      tag: createHash("sha256").update(id + "/" + path).digest("hex"),
    }));
    const registration = { rows, app: "fail.still.iphone", group: crypto.randomUUID(), token: "fe".repeat(32), sandbox: true, expires: now + 100_000 };
    const put = (revision: number, changes: Record<string, unknown> = {}) => register(h, bobTokens, "POST", {
      kind: "liveactivity", workspace: id, revision, registration: { ...registration, ...changes },
    });
    assert.equal((await put(now, { sandbox: "true" })).status, 400);
    assert.equal((await put(now, { app: "another.app" })).status, 503);
    assert.equal((await put(now, { expires: now })).status, 400);
    assert.equal((await put(now, { expires: now + 9 * 3600_000 })).status, 400);
    assert.equal((await put(now)).status, 204);
    const to = ["bob@example.test"];
    const tell = (sender: Station, session: string, kind: string, at: number) =>
      notify(h, sender, [notice(to, { kind, session, at: now + at })]);
    const snapshot = (i: number) => JSON.parse(new TextDecoder().decode(services.got[i]!.body)).aps["content-state"];
    await tell(next, "shared", "done", 1);
    assert.equal(services.got.length, 0, "another Station cannot finish a local chat with the same key");
    await tell(next, globalKey, "approve", 2);
    assert.deepEqual(snapshot(0).rows.map((r: any) => r.phase), ["approval", "running"]);
    assert.ok(services.got[0]!.url.startsWith("https://api.sandbox.push.apple.com/"));
    await tell(station, "shared", "done", 3);
    assert.equal(snapshot(1).rows.length, 1);
    assert.equal((await put(now + 4, { token: "fa".repeat(32) })).status, 204);
    await tell(station, "shared", "block", 5);
    assert.equal(services.got.length, 2, "a stale registration cannot bring back a finished row");
    await tell(next, globalKey, "block", 6);
    assert.equal(snapshot(2).rows[0].phase, "attention", "do not guess the kind of an untyped card");
    assert.equal(snapshot(2).rows[0].id, rows[0]!.id);
    assert.equal((await h.as(aliceTokens)("DELETE", `/v1/workspaces/${id}/members/${bobTokens.subject}`)).status, 200);
    await tell(next, globalKey, "done", 7);
    assert.equal(services.got.length, 3);
    assert.equal((await put(now + 8)).status, 403);
  } finally {
    await h.close();
  }
});

test("Live Activity: several agents share one row and the first agent to finish does not end it", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const h = await harness({ apns: JSON.stringify({ keyId: "LA12345681", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }), push: services.answer });
  try {
    const { id, station, aliceTokens } = await workspace(h);
    const now = h.now() * 1000;
    const tag = (agent: string) => createHash("sha256").update(id + "/" + station.id + "/" + agent).digest("hex");
    const row = { id: crypto.randomUUID(), number: 1, phase: "running", since: now, tag: tag("first"),
      agents: { [tag("first")]: "running", [tag("second")]: "running" } };
    const registration = { app: "fail.still.iphone", token: "ad".repeat(32), group: crypto.randomUUID(), expires: now + 600_000, rows: [row] };
    assert.equal((await register(h, aliceTokens, "POST", { kind: "liveactivity", workspace: id, revision: now, registration })).status, 204);
    const tell = (session: string, kind: string, at: number) =>
      notify(h, station, [notice(["alice@example.test"], { session, kind, at: now + at, requestKind: "reply" })]);
    await tell("second", "block", 10);
    // Two signed batches may arrive in reverse order. A newer request on one agent
    // must not hide the other agent's earlier completion, or the chat never ends.
    await tell("first", "done", 9);
    await tell("second", "done", 8);
    assert.equal(services.got.length, 1, "ignore the older outcome only for the same agent");
    const snapshot = (i: number) => JSON.parse(new TextDecoder().decode(services.got[i]!.body)).aps;
    assert.deepEqual(snapshot(0)["content-state"].rows, [{ id: row.id, number: 1, phase: "reply", since: now + 10 }]);
    await tell("second", "done", 11);
    assert.equal(snapshot(1).event, "end");
    assert.equal(snapshot(1)["content-state"].rows[0].phase, "done");

    // Completing the first agent leaves the row running. The phone gets no new snapshot
    // and still knows both agents as running when ActivityKit rotates the token.
    const group = crypto.randomUUID();
    const rotate = async (token: string, at: number) => {
      const reply = await register(h, aliceTokens, "POST", {
        kind: "liveactivity", workspace: id, revision: now + at,
        registration: { ...registration, group, token, rows: [{ ...row, since: now + 12 }] },
      });
      assert.equal(reply.status, 204);
    };
    await rotate("ae".repeat(32), 12);
    await tell("first", "done", 13);
    assert.equal(services.got.length, 2, "no change to the overall phase");
    const rotated = "af".repeat(32);
    await rotate(rotated, 14);
    await tell("second", "done", 15);
    assert.equal(services.got.length, 3, "rotation must not restart a completed agent");
    assert.ok(services.got[2]!.url.endsWith(rotated));
    assert.equal(snapshot(2).event, "end");
  } finally {
    await h.close();
  }
});

test("Live Activity: retrying a failed chat can resume, ask again and finish beside another chat", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const h = await harness({ apns: JSON.stringify({ keyId: "LA12345682", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }), push: services.answer });
  try {
    const { id, station, aliceTokens } = await workspace(h);
    const now = h.now() * 1000;
    const rows = ["retry", "other"].map((name, i) => ({
      id: crypto.randomUUID(), number: i + 1, phase: "running", since: now,
      tag: createHash("sha256").update(id + "/" + station.id + "/" + name).digest("hex"),
    }));
    const registration = { app: "fail.still.iphone", token: "ae".repeat(32), group: crypto.randomUUID(), expires: now + 600_000, rows };
    assert.equal((await register(h, aliceTokens, "POST", { kind: "liveactivity", workspace: id, revision: now, registration })).status, 204);
    const to = ["alice@example.test"], session = "retry";
    const tell = (kind: string, at: number) => notify(h, station, [notice(to, { session, kind, at: now + at })]);
    await tell("failed", 3);
    await tell("approve", 2);
    assert.equal(services.got.length, 1, "older requests cannot undo a failure");
    await notifyWhole(h, station, { notices: [], dismiss: [{ to, session, at: now + 4, resumed: true }] });
    await tell("failed", 5);
    await tell("approve", 6);
    await tell("failed", 7);
    await tell("done", 8);
    await tell("approve", 9);
    const updates = services.got.map((r) => JSON.parse(new TextDecoder().decode(r.body)).aps);
    assert.deepEqual(updates.map((u) => u["content-state"].rows[0].phase),
      ["failed", "running", "failed", "approval", "failed", "running"]);
    assert.ok(updates.every((u) => u.event === "update"));
    assert.deepEqual(updates.at(-1)["content-state"].rows.map((r: { id: string }) => r.id), [rows[1]!.id]);
  } finally {
    await h.close();
  }
});

test("Live Activity: account and workspace deletion remove orphaned tokens and tombstones", async () => {
  const h = await harness();
  try {
    const { id, aliceTokens, bobTokens } = await workspace(h);
    const db = await h.object("DIRECTORY", "primary");
    // No matching member remains for either row. The member deletion trigger cannot remove them.
    const orphan = async (sub: string, workspace: string, token: string | null) =>
      db.sqlRun("INSERT INTO activity_push (sub, sid, workspace, expires, token, snapshot) VALUES (?, ?, ?, ?, ?, ?)",
        sub, crypto.randomUUID(), workspace, h.now() * 1000 + 60_000, token, "{}");
    await orphan(bobTokens.subject, "former", "ef".repeat(32));
    await orphan(bobTokens.subject, "former", null);
    await orphan("former", id, "fe".repeat(32));
    await orphan("former", id, null);
    const count = async () => (await db.sqlRows("SELECT COUNT(*) AS n FROM activity_push"))[0].n;
    assert.equal(await count(), 4);
    assert.equal((await h.as(bobTokens)("DELETE", "/v1/me")).status, 200);
    assert.equal(await count(), 2);
    assert.equal((await h.as(aliceTokens)("DELETE", "/v1/workspaces/" + id)).status, 200);
    assert.equal(await count(), 0);
  } finally {
    await h.close();
  }
});

test("stationNotify emits a non-PII cloud.push.notify span with stage timings and provider counts", async () => {
  const vapid = await vapidKeys();
  const services = pushServices();
  const traces: { url: string; body: any }[] = [];
  const waiting = new Set<() => void>();
  const telemetry = async (request: Request) => {
    traces.push({ url: request.url, body: JSON.parse(await request.text()) });
    for (const wake of waiting) wake();
    return new Response("{}", { status: 200 });
  };
  let h!: Harness;
  h = await harness({
    vapid,
    push: async (req) => {
      // Advance cloud clock by 2s (>= SLOW_NOTIFY_MS) so cloud.push.notify is deterministically recorded as "slow"
      // and observe() suppresses any duplicate slow cloud.http span.
      await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 2 }) });
      return services.answer(req);
    },
    telemetry,
  });
  try {
    const { id, station, aliceTokens } = await workspace(h);
    const ua = await browser();
    const endpoint = "https://push.example/send/telemetry-1";
    assert.equal((await register(h, aliceTokens, "POST", { kind: "web", endpoint, keys: { p256dh: ua.p256dh, auth: ua.auth } })).status, 204);
    const sentAt = h.now() * 1000 - 1200;
    const response = await notify(h, station, [notice(["alice@example.test"], { title: "Secret Chat Title", text: "Private body text", at: sentAt })]);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { sent: 1 });
    let pushSpan: any;
    const allSpans: any[] = [];
    for (let i = 0; i < 20 && !pushSpan; i++) {
      allSpans.length = 0;
      for (const t of traces) {
        for (const rs of t.body.resourceSpans ?? []) {
          for (const ss of rs.scopeSpans ?? []) {
            for (const s of ss.spans ?? []) {
              allSpans.push(s);
              if (s.name === "cloud.push.notify") pushSpan = s;
            }
          }
        }
      }
      if (!pushSpan) await new Promise<void>((r) => { const w = () => { waiting.delete(w); r(); }; waiting.add(w); });
    }
    assert.ok(pushSpan, "cloud.push.notify span emitted");
    assert.equal(pushSpan.kind, 2);
    assert.equal(pushSpan.status.code, 1);
    const byKey = new Map<string, any>((pushSpan.attributes ?? []).map((a: any) => [a.key, a.value]));
    assert.equal(byKey.get("stillfail.sampled_reason")?.stringValue, "slow");
    assert.equal(byKey.get("stillfail.sample_rate")?.intValue, "1");
    assert.equal(byKey.get("stillfail.push.notices")?.intValue, "1");
    assert.equal(byKey.get("stillfail.push.dismiss")?.intValue, "0");
    assert.equal(byKey.get("stillfail.push.sent")?.intValue, "1");
    assert.equal(byKey.get("stillfail.push.failed")?.intValue, "0");
    assert.equal(byKey.get("stillfail.push.web_sent")?.intValue, "1");
    assert.equal(byKey.get("stillfail.push.apns_sent")?.intValue, "0");
    assert.equal(byKey.get("stillfail.push.fcm_sent")?.intValue, "0");
    assert.equal(byKey.get("stillfail.push.presence_timed_out")?.boolValue, false);
    assert.ok(Number(byKey.get("stillfail.push.station_lag_ms")?.intValue) >= 1200);
    assert.ok(Number(byKey.get("stillfail.push.targets_ms")?.intValue) >= 0);
    assert.ok(Number(byKey.get("stillfail.push.presence_ms")?.intValue) >= 0);
    assert.ok(Number(byKey.get("stillfail.push.deliver_ms")?.intValue) >= 0);
    assert.equal(allSpans.filter((s) => s.name === "cloud.http").length, 0, "slow push notify must not emit duplicate cloud.http span");
    // ZERO PII in span payload.
    const serialized = JSON.stringify(pushSpan);
    for (const secret of ["alice@example.test", endpoint, station.id, id, "Secret Chat Title", "Private body text"]) {
      assert.equal(serialized.includes(secret), false, `span must not contain ${secret}`);
    }
  } finally {
    await h.close();
  }
});

test("stationNotify sampling: sampled hit emits span, healthy miss emits 0 spans, and failed always records", async () => {
  const vapid = await vapidKeys();
  const services = pushServices();
  let failPush = false;
  const traces: { url: string; body: any }[] = [];
  const waiting = new Set<() => void>();
  const telemetry = async (request: Request) => {
    traces.push({ url: request.url, body: JSON.parse(await request.text()) });
    for (const wake of waiting) wake();
    return new Response("{}", { status: 200 });
  };
  const h = await harness({
    vapid,
    push: (req) => (failPush ? { status: 500, body: "boom" } : services.answer(req)),
    telemetry,
  });
  const setSample = (sample: boolean | null) =>
    h.fetch("/__test/push-sample", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sample }) });
  const pushSpans = () => {
    const out: any[] = [];
    for (const t of traces) {
      for (const rs of t.body.resourceSpans ?? []) {
        for (const ss of rs.scopeSpans ?? []) {
          for (const s of ss.spans ?? []) {
            if (s.name === "cloud.push.notify") out.push(s);
          }
        }
      }
    }
    return out;
  };
  const waitSpanCount = async (n: number) => {
    for (let i = 0; i < 20 && pushSpans().length < n; i++) {
      await new Promise<void>((r) => { const w = () => { waiting.delete(w); r(); }; waiting.add(w); });
    }
  };
  try {
    const { station, aliceTokens } = await workspace(h);
    const ua = await browser();
    const endpoint = "https://push.example/send/sample-1";
    assert.equal((await register(h, aliceTokens, "POST", { kind: "web", endpoint, keys: { p256dh: ua.p256dh, auth: ua.auth } })).status, 204);

    // 1) Sampled hit -> emits cloud.push.notify with stillfail.sampled_reason = "sampled".
    await setSample(true);
    failPush = false;
    traces.length = 0;
    assert.equal((await notify(h, station, [notice(["alice@example.test"])])).status, 200);
    await waitSpanCount(1);
    assert.equal(pushSpans().length, 1);
    const m1 = new Map<string, any>((pushSpans()[0].attributes ?? []).map((a: any) => [a.key, a.value]));
    assert.equal(m1.get("stillfail.sampled_reason")?.stringValue, "sampled");
    assert.equal(m1.get("stillfail.sample_rate")?.doubleValue, 0.1);

    // 2) Healthy fast request with sample miss -> 0 spans emitted (waitUntil settled by next request).
    await setSample(false);
    failPush = false;
    traces.length = 0;
    assert.equal((await notify(h, station, [notice(["alice@example.test"])])).status, 200);
    await h.settled();
    assert.equal(pushSpans().length, 0);

    // 3) Sample miss + push failure -> always recorded with stillfail.sampled_reason = "failed".
    await setSample(false);
    failPush = true;
    traces.length = 0;
    assert.equal((await notify(h, station, [notice(["alice@example.test"])])).status, 200);
    await waitSpanCount(1);
    assert.equal(pushSpans().length, 1);
    const m3 = new Map<string, any>((pushSpans()[0].attributes ?? []).map((a: any) => [a.key, a.value]));
    assert.equal(m3.get("stillfail.sampled_reason")?.stringValue, "failed");
    assert.equal(m3.get("stillfail.sample_rate")?.intValue, "1");
  } finally {
    await setSample(null);
    await h.close();
  }
});

// ── A station's notice code, passed on as it is (src/pushCode.ts, withCode) ──

const SESSION_CHARS = 150;
const CODE = { key: "station.notice.failedWhy", args: { why: "upstream 500" } };
const CODE_JSON = JSON.stringify(CODE);
const golden: { cases: { name: string; input: unknown; output: string | null }[]; rawCases: { name: string; raw: string; output: string | null }[] } = JSON.parse(
  readFileSync(new URL("../../station/test/notice-for-push-golden.json", import.meta.url), "utf8"),
);

test("every code a station's forPush gives is taken by the cloud and written as it is; what forPush does not give is not taken", () => {
  let taken = 0;
  for (const c of [...golden.cases.map((c) => ({ name: c.name, value: c.input, output: c.output })), ...golden.rawCases.map((c) => ({ name: c.name, value: JSON.parse(c.raw), output: c.output }))]) {
    if (c.output === null) continue;
    assert.equal(pushNoticeCode(JSON.parse(c.output)), c.output, c.name);
    taken++;
  }
  assert.ok(taken >= 20, `${taken} vectors`);
});

test("a code beyond what a push carries is none, and the check never throws", () => {
  const why = (v: unknown) => ({ key: "station.notice.failedWhy", args: { why: v } });
  assert.equal(pushNoticeCode(CODE), CODE_JSON);
  assert.equal(pushNoticeCode({ key: "station.context.busy" }), '{"key":"station.context.busy"}');
  // (nested to 4 deep, a list of 20, a string of 280)
  const deep = (n: number): unknown => (n === 1 ? { key: "station.a.b" } : { key: "station.a.b", args: { why: deep(n - 1) } });
  assert.notEqual(pushNoticeCode(deep(4)), undefined);
  assert.notEqual(pushNoticeCode(why({ list: Array.from({ length: 20 }, () => "a") })), undefined);
  assert.notEqual(pushNoticeCode(why("s".repeat(280))), undefined);
  const nan = why(NaN);
  const loop: Record<string, unknown> = { key: "station.a.b" };
  loop.args = { why: loop };
  const proto = JSON.parse('{"key":"station.notice.failedWhy","args":{"__proto__":"x"}}');
  for (const bad of [
    { ...CODE, extra: 1 }, { ...CODE, failed: true }, { ...CODE, restAt: 3 }, proto, deep(5), why("s".repeat(281)), why({ list: Array.from({ length: 21 }, () => "a") }),
    nan, why(Infinity), why("\ud800"), why("s".repeat(300)), { key: "cloud.notice.failed" }, { key: "station.x" }, { key: "station.a.b", args: {} }, { key: "station.a.b", args: { "1": "x" } },
    { key: "station.a.b", args: { why: { list: ["a"], more: 1 } } }, { key: "station.a.b", args: { why: ["a"] } }, { key: "station.a.b", args: { why: null } }, { key: "station.a.b", args: { why: true } },
    { key: "station.a.b", args: "x" }, { key: "station.a.b", args: [1] }, loop, null, undefined, 3, "x", [], [CODE],
    { key: "station.notice.profileLogin", args: { a: "账".repeat(280), b: "账".repeat(280), c: "账".repeat(280) } },
  ]) assert.equal(pushNoticeCode(bad), undefined, bad === loop ? "a loop" : JSON.stringify(bad)?.slice(0, 80));
  // Rebuilt, never passed on: the members' order is key, args whatever order it came in.
  assert.equal(pushNoticeCode({ args: { why: "x" }, key: "station.a.b" }), '{"key":"station.a.b","args":{"why":"x"}}');
});

test("the cloud has no catalog of a station's words: pushCode.ts imports nothing, and the API Worker carries no station key", async () => {
  const source = readFileSync(new URL("../src/pushCode.ts", import.meta.url), "utf8");
  assert.equal(/^\s*import\b/m.test(source), false, "no import at all");
  assert.equal(/catalog/.test(source.replace(/^\/\/.*$/gm, "")), false);
  const { api } = await workerScripts(null);
  for (const key of ["station.notice.loginWithin", "station.notice.profileLogin", "station.notice.failedWhy"]) assert.equal(api.includes(key), false, key);
});

test("a code reaches only what shows what was said, as the station sent it trimmed: FCM, APNs and Web Push get it with the device's language, the hidden none", async () => {
  const vapid = await vapidKeys();
  const { privateKey } = await (fcmKeys ??= generateKeyPair("RS256", { extractable: true }));
  const account = { type: "service_account", project_id: "stillfail-test", client_email: "push@stillfail-test.iam.gserviceaccount.com", private_key: await exportPKCS8(privateKey), token_uri: "https://oauth.example/token" };
  const apns = await generateKeyPair("ES256", { extractable: true });
  const apnsKey = { keyId: "KEY1234567", teamId: "TEAM123456", key: await exportPKCS8(apns.privateKey) };
  const got: OutboundRequest[] = [];
  const h = await harness({
    vapid,
    fcm: JSON.stringify(account),
    apns: JSON.stringify(apnsKey),
    push: (request) => {
      got.push(request);
      if (request.url === account.token_uri) return { status: 200, body: JSON.stringify({ access_token: "fcm-access", expires_in: 3600, token_type: "Bearer" }) };
      if (request.url.includes("fcm.googleapis.com")) return { status: 200, body: JSON.stringify({ name: "projects/stillfail-test/messages/1" }) };
      if (request.url.includes("push.apple.com")) return { status: 200, body: "" };
      return { status: 201 };
    },
  });
  try {
    const { station, aliceTokens, bobTokens } = await workspace(h);
    const ua = await browser();
    const endpoint = "https://push.example/send/alice-code";
    assert.equal((await register(h, aliceTokens, "POST", { kind: "web", endpoint, keys: { p256dh: ua.p256dh, auth: ua.auth }, lang: "en" })).status, 204);
    assert.equal((await register(h, aliceTokens, "POST", { kind: "fcm", token: "alice-fcm", lang: "ja" })).status, 204);
    assert.equal((await register(h, bobTokens, "POST", { kind: "apns", token: "a1".repeat(32), lang: "ko" })).status, 204);
    assert.equal((await register(h, bobTokens, "POST", { kind: "fcm", token: "bob-hidden", lang: "en", kinds: { wait: true, failed: true, done: "away", message: true }, preview: false })).status, 204);
    // A device that says its preview is off and nothing of its kinds (an app that sent only that): hidden all the same.
    assert.equal((await register(h, bobTokens, "POST", { kind: "fcm", token: "bob-bare", lang: "en", preview: false })).status, 204);
    const sentFcm = () => got.filter((r) => r.url.endsWith("messages:send")).map((r) => JSON.parse(new TextDecoder().decode(r.body)).message);
    const both = ["alice@example.test", "bob@example.test"];
    // A trimmed code is sent beside its text; the cloud writes it as the canonical JSON.
    const sent = { ...CODE, args: { why: "upstream 500" } };
    assert.deepEqual(await (await notify(h, station, [notice(both, { kind: "failed", text: "upstream 500", noticeCode: sent })])).json(), { sent: 5 });
    const fcm = sentFcm();
    const alice = fcm.find((m) => m.token === "alice-fcm")!;
    assert.equal(alice.data.noticeCode, CODE_JSON);
    assert.equal(alice.data.lang, "ja");
    assert.equal(alice.data.body, "エラー · upstream 500", "the text the cloud made, in the device's language, the fallback, kept as it was");
    assert.ok(Object.values(alice.data).every((v) => typeof v === "string"));
    const hidden = fcm.find((m) => m.token === "bob-hidden")!;
    assert.equal("noticeCode" in hidden.data || "lang" in hidden.data, false, "a device that shows no text gets no code");
    const bare = fcm.find((m) => m.token === "bob-bare")!;
    assert.equal("noticeCode" in bare.data || "lang" in bare.data, false, "a preview turned off with no kinds said: no code");
    assert.equal(JSON.stringify(bare.data).includes("upstream 500"), false, "and none of the station's text");
    const apple = got.find((r) => r.url.includes("push.apple.com"))!;
    const wire = JSON.parse(new TextDecoder().decode(apple.body));
    assert.equal(wire.noticeCode, CODE_JSON);
    assert.equal(wire.lang, "ko");
    assert.equal(wire.aps["mutable-content"], 1, "wakes the notification service extension");
    assert.equal(wire.aps.alert.body, "오류 · upstream 500", "the cloud's own text, which the extension replaces only where it can say the code");
    assert.ok(apple.body.length <= APNS_MAX_BYTES);
    const web = JSON.parse(await decrypt(got.find((r) => r.url === endpoint)!.body, ua));
    assert.equal(web.noticeCode, CODE_JSON);
    assert.equal(web.lang, "en");
    // A kind the station says no code for (a person's word, a turn's end, a bill), or a code of its own making: ignored.
    for (const kind of ["message", "done", "billed"]) {
      got.length = 0;
      const response = await notify(h, station, [notice(["alice@example.test"], { kind, text: "x", noticeCode: CODE })]);
      assert.equal(response.status, 200);
      for (const m of sentFcm()) assert.equal("noticeCode" in m.data, false, kind);
    }
    // A code that is not of the shape: the push goes on, with no code, never refused.
    for (const bad of [{ ...CODE, failed: true }, { ...CODE, restAt: 1 }, "x", [CODE], { key: "station.a.b", args: { why: "s".repeat(281) } }, { key: "station.a.b", args: { why: "账".repeat(280), b: "账".repeat(280), c: "账".repeat(280) } }]) {
      got.length = 0;
      const response = await notify(h, station, [notice(["alice@example.test"], { kind: "failed", text: "x", noticeCode: bad })]);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { sent: 2 });
      for (const m of sentFcm()) assert.equal("noticeCode" in m.data, false, JSON.stringify(bad).slice(0, 60));
    }
    // Over a channel's bytes: a session name whose repeats in the push's tag and url leave the text alone well under both
    // budgets (the encrypted Web Push body under 4096 bytes), but not with a code of 1.7 KB beside it. The push goes
    // without the code, its text not cut, to the FCM device and the Web Push one both.
    got.length = 0;
    const session = "账".repeat(SESSION_CHARS);
    const big = { key: "station.notice.profileLogin", args: { profile: "账".repeat(280), runtime: "账".repeat(280) } };
    const bigCode = pushNoticeCode(big);
    assert.notEqual(bigCode, undefined);
    assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test"], { kind: "failed", text: "x", session, noticeCode: big })])).json(), { sent: 2 });
    const long = sentFcm().find((m) => m.token === "alice-fcm")!;
    const longWeb = JSON.parse(await decrypt(got.find((r) => r.url === endpoint)!.body, ua));
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
    for (const [said, room] of [[long.data, 3800], [longWeb, 3900]] as const) {
      assert.equal("noticeCode" in said || "lang" in said, false);
      assert.ok(bytes(said) < room, `the text alone fits: ${bytes(said)}`);
      assert.ok(bytes({ ...said, noticeCode: bigCode, lang: "en" }) > room, "with its code it would not");
    }
    assert.equal(long.data.body, "エラー · x");
  } finally {
    await h.close();
  }
});

/** A harness with an APNs key where every push is answered 200 and kept. */
async function apnsHarness() {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const got: OutboundRequest[] = [];
  const h = await harness({ apns: JSON.stringify({ keyId: "KEY1234567", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }), push: (request) => (got.push(request), { status: 200, body: "" }) });
  const sent = () => got.filter((r) => r.url.includes("push.apple.com")).map((r) => ({ headers: r.headers, size: r.body.length, body: JSON.parse(new TextDecoder().decode(r.body)) }));
  return { h, got, sent };
}

test("APNs: mutable-content goes with a code and with nothing else", async () => {
  const { h, got, sent } = await apnsHarness();
  try {
    const { station, aliceTokens, bobTokens } = await workspace(h);
    assert.equal((await register(h, aliceTokens, "POST", { kind: "apns", token: "a1".repeat(32), lang: "ja" })).status, 204);
    assert.equal((await register(h, bobTokens, "POST", { kind: "apns", token: "b2".repeat(32), lang: "en", kinds: { wait: true, failed: true, done: "away", message: true }, preview: false })).status, 204);
    const both = ["alice@example.test", "bob@example.test"];
    const toAlice = () => sent().filter((r) => r.headers["apns-push-type"] === "alert");
    // A failure and a block (what a station gives a code for): the device that shows previews gets the code and its language, the other nothing.
    for (const kind of ["failed", "block"]) {
      got.length = 0;
      assert.deepEqual(await (await notify(h, station, [notice(both, { kind, text: "x", noticeCode: CODE })])).json(), { sent: 2 }, kind);
      const [shown, hidden] = [toAlice().find((r) => r.body.noticeCode !== undefined), toAlice().find((r) => r.body.noticeCode === undefined)];
      assert.ok(shown && hidden, kind);
      assert.equal(shown.body.noticeCode, CODE_JSON);
      assert.equal(shown.body.lang, "ja");
      assert.equal(shown.body.aps["mutable-content"], 1);
      // (the extension says only the body: the title is the chat's, the thread and what a tap opens stay)
      assert.equal(shown.body.aps.alert.title, "部署挂了");
      assert.equal(shown.body.aps["thread-id"], shown.body.groupTag ?? shown.body.tag);
      const { aps: _aps, ...wireData } = shown.body;
      assert.equal(JSON.stringify(shown.body), apnsAlertJson(wireData), "the body is what apnsAlertJson makes, key for key");
      // A device that shows no text: no code, no language, no wake-up; the text only says what happened.
      assert.equal("noticeCode" in hidden.body || "lang" in hidden.body || "mutable-content" in hidden.body.aps, false, `${kind} preview off`);
      assert.equal(hidden.body.aps.alert.body.includes("x"), false, "no text of the station's");
    }
    // A person's word or a turn's end: no code, so no wake-up.
    for (const kind of ["message", "done"]) {
      got.length = 0;
      assert.equal((await notify(h, station, [notice(["alice@example.test"], { kind, text: "x", noticeCode: CODE })])).status, 200, kind);
      assert.ok(toAlice().length > 0, kind);
      for (const r of toAlice()) assert.equal("noticeCode" in r.body || "lang" in r.body || "mutable-content" in r.body.aps, false, kind);
    }
    // A bill (to the workspace's managers who opted in) and an approval are not given a code either, whatever the notice carries.
    assert.equal((await register(h, aliceTokens, "POST", { kind: "apns", token: "a1".repeat(32), lang: "ja", kinds: { billed: true, wait: true, failed: true, done: true, message: true }, preview: true })).status, 204);
    got.length = 0;
    const billed = { to: [], audience: "managers", kind: "billed", session: "billed:claude", thread: 0, title: "willow", by: "Claude Code", text: "OpenRouter", at: 1790000000000, noticeCode: CODE };
    assert.deepEqual(await (await notify(h, station, [billed])).json(), { sent: 1 });
    assert.equal(toAlice().length, 1, "billed");
    for (const r of toAlice()) assert.equal("noticeCode" in r.body || "lang" in r.body || "mutable-content" in r.body.aps, false, "billed");
    got.length = 0;
    assert.equal((await notify(h, station, [notice(["alice@example.test"], { kind: "approve", text: "x", requestKind: "approval", noticeCode: CODE })])).status, 200);
    assert.ok(toAlice().length > 0, "approve");
    for (const r of toAlice()) assert.equal("noticeCode" in r.body || "lang" in r.body || "mutable-content" in r.body.aps, false, "approve");
    // A code not of the shape is none.
    got.length = 0;
    assert.equal((await notify(h, station, [notice(["alice@example.test"], { kind: "failed", text: "x", noticeCode: { ...CODE, failed: true } })])).status, 200);
    for (const r of toAlice()) assert.equal("mutable-content" in r.body.aps, false);
  } finally {
    await h.close();
  }
});

test("a preview turned off holds without kinds, and kinds that are no object are refused with it", async () => {
  const { h, got, sent } = await apnsHarness();
  try {
    const { station, aliceTokens, bobTokens } = await workspace(h);
    assert.equal((await register(h, aliceTokens, "POST", { kind: "apns", token: "a1".repeat(32), lang: "ja" })).status, 204);
    // (an app that sent `preview: false` and no kinds: its preview is off, whatever the kinds it did not say)
    assert.equal((await register(h, bobTokens, "POST", { kind: "apns", token: "b2".repeat(32), lang: "en", preview: false })).status, 204);
    const both = ["alice@example.test", "bob@example.test"];
    for (const kind of ["failed", "block"]) {
      got.length = 0;
      assert.deepEqual(await (await notify(h, station, [notice(both, { kind, text: "secret x", noticeCode: CODE })])).json(), { sent: 2 }, kind);
      const bodies = sent().filter((r) => r.headers["apns-push-type"] === "alert");
      const bob = bodies.find((r) => r.body.noticeCode === undefined)!;
      assert.ok(bob && bodies.length === 2, kind);
      assert.equal("lang" in bob.body || "mutable-content" in bob.body.aps, false, `${kind}: no language, no wake-up`);
      assert.equal(JSON.stringify(bob.body).includes("secret x"), false, `${kind}: none of the station's text`);
    }
    // (an older app, saying neither: in full, as it was)
    assert.equal((await register(h, bobTokens, "POST", { kind: "apns", token: "b2".repeat(32), lang: "en" })).status, 204);
    got.length = 0;
    assert.deepEqual(await (await notify(h, station, [notice(["bob@example.test"], { kind: "failed", text: "secret x", noticeCode: CODE })])).json(), { sent: 1 });
    assert.equal(sent().some((r) => r.body.noticeCode === CODE_JSON), true, "an older app still gets its code");
    // A preview turned off with kinds that cannot be read: refused, never taken for an older app's (which shows it all).
    for (const kinds of [null, [], [true], "all", 7, true]) {
      const refused = await register(h, bobTokens, "POST", { kind: "apns", token: "b3".repeat(32), lang: "en", kinds, preview: false });
      assert.equal(refused.status, 400, JSON.stringify(kinds));
      assert.deepEqual(await refused.json(), { error: "invalid_request" });
    }
    got.length = 0;
    assert.deepEqual(await (await notify(h, station, [notice(["bob@example.test"], { kind: "failed", text: "x", noticeCode: CODE })])).json(), { sent: 1 }, "the refused device was never registered");
    // (a preview left on is no concern of kinds' shape: as before, taken for an older app's)
    assert.equal((await register(h, bobTokens, "POST", { kind: "apns", token: "b4".repeat(32), lang: "en", kinds: null, preview: true })).status, 204);
  } finally {
    await h.close();
  }
});

test("APNs: the alert body measured is the body sent, and a code is kept only to 4096 bytes of it", async () => {
  const { h, got, sent } = await apnsHarness();
  try {
    const { station, aliceTokens } = await workspace(h);
    assert.equal((await register(h, aliceTokens, "POST", { kind: "apns", token: "a1".repeat(32), lang: "ko" })).status, 204);
    // A title of 140 characters (the most a push keeps) shows twice, and a session name up to 512 characters in the tag, the group tag, the thread and the url: they size the body, and the code's text finishes it.
    const push = async (session: number, why: number) => {
      got.length = 0;
      const noticeCode = { key: "station.notice.failedWhy", args: { why: "w".repeat(why) } };
      assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test"], { kind: "failed", text: "x", title: "账".repeat(140), session: "s".repeat(session), noticeCode })])).json(), { sent: 1 });
      const [one] = sent();
      assert.equal(sent().length, 1);
      return one!;
    };
    const small = await push(10, 10), bigger = await push(110, 10);
    assert.ok("noticeCode" in small.body && "noticeCode" in bigger.body);
    const perChar = (bigger.size - small.size) / 100;
    assert.ok(Number.isInteger(perChar) && perChar > 0, `${perChar} bytes a character`);
    // The session sizes the body up to a few bytes under the cap; the code's text (one byte a character) makes up the rest.
    const session = 10 + Math.floor((APNS_MAX_BYTES - small.size - 200) / perChar);
    const probe = await push(session, 10);
    const why = 10 + (APNS_MAX_BYTES - probe.size);
    assert.ok(why > 10 && why <= 280, `finishing text of ${why}`);
    const exact = await push(session, why);
    assert.equal(exact.size, APNS_MAX_BYTES, "a body of exactly 4096 bytes keeps its code");
    assert.equal(exact.body.aps["mutable-content"], 1);
    const { aps: _exactAps, ...exactData } = exact.body;
    assert.equal(JSON.stringify(exact.body), apnsAlertJson(exactData), "measured is sent");
    const over = await push(session, why + 1);
    assert.equal("noticeCode" in over.body || "lang" in over.body || "mutable-content" in over.body.aps, false, "one byte more and it goes without the code");
    assert.ok(over.size < APNS_MAX_BYTES, `the text alone: ${over.size}`);
    assert.equal(over.body.aps.alert.body, "오류 · x", "the cloud's own text, never cut");
  } finally {
    await h.close();
  }
});

test("apnsAlertJson: the body of an alert as APNs takes it", () => {
  const base = { title: "t", body: "b", tag: "w/s/c", groupTag: "w/s/c#g" };
  const plain = JSON.parse(apnsAlertJson(base));
  assert.deepEqual(plain.aps, { alert: { title: "t", body: "b" }, sound: "default", "content-available": 1, "thread-id": "w/s/c#g" });
  assert.deepEqual(JSON.parse(apnsAlertJson({ title: "t", body: "b", tag: "k" })).aps["thread-id"], "k", "the tag when there is no group");
  assert.equal("mutable-content" in JSON.parse(apnsAlertJson({ title: "t", body: "b" })).aps, false);
  assert.equal("thread-id" in JSON.parse(apnsAlertJson({ title: "t", body: "b" })).aps, false);
  assert.equal(JSON.parse(apnsAlertJson({ ...base, noticeCode: CODE_JSON, lang: "ja" })).aps["mutable-content"], 1);
  assert.equal("mutable-content" in JSON.parse(apnsAlertJson({ ...base, noticeCode: "" })).aps, false);
  assert.equal(APNS_MAX_BYTES, 4096);
});

test("only slow push spans suppress slow cloud.http, including when presence times out", () => {
  const fast = pushSampling(0, false, 999, () => true);
  assert.ok(fast);
  assert.equal(fast.notes, undefined);
  for (const ms of [999, 1000]) {
    const timeout = pushSampling(0, true, ms, () => false);
    assert.deepEqual(timeout?.attributes, { "stillfail.sampled_reason": "presence_timeout", "stillfail.sample_rate": 1 });
    assert.equal(timeout?.notes?.["stillfail.push.traced"], ms >= 1000 ? 1 : undefined);
  }
});

test("a code is kept nowhere: not logged, not in what activities, events or dismissals are made of", async () => {
  const { h, sent } = await fcmHarness();
  try {
    const { station, aliceTokens } = await workspace(h);
    assert.equal((await register(h, aliceTokens, "POST", { kind: "fcm", token: "alice-token" })).status, 204);
    await h.takeLogs();
    const secret = { key: "station.notice.failedWhy", args: { why: "SECRET-WORDS-7f3a" } };
    assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test"], { kind: "failed", text: "x", noticeCode: secret })])).json(), { sent: 1 });
    assert.equal(sent().at(-1)!.data.noticeCode, JSON.stringify(secret));
    assert.equal(JSON.stringify(await h.takeLogs()).includes("SECRET-WORDS-7f3a"), false, "nothing logged of it");
    // The code lives in the request: the parts that keep or tell anything read none of it.
    const source = readFileSync(new URL("../src/push.ts", import.meta.url), "utf8");
    const between = (from: string, to: string) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
    assert.equal(between("async function updateActivities", "\n}\n").includes("noticeCode"), false, "not in Live Activities");
    assert.equal(/noticeCode/.test(between("interface Dismiss", "\n}\n")), false, "not in dismissals");
    assert.equal((source.match(/console\.(log|warn|error)[^\n]*noticeCode/g) ?? []).length, 0);
  } finally {
    await h.close();
  }
});

// ── still.fail's app beside monoid's ──────────────────────────────────────

const GUEST = "https://app.still.fail";
const FORWARD = "s".repeat(40);
/** A made-up iPhone's token of each product's app: `sf` still.fail's, `mo` monoid's. */
const IPHONE = { sf: "a1".repeat(32), mo: "b2".repeat(32) };

/**
 * monoid's cloud answering as still.fail too, pushing to both products' apps as the services do: a token starting `sf-`
 * is still.fail's Firebase project's and `mo-` monoid's (IPHONE for APNs), another's credential refused. `heard`: the
 * alerts taken since it was last asked, by token; `cleared`: the dismissals; a token in `gone` is one no longer there.
 */
async function bothProducts(more: { telemetry?: (request: Request) => Promise<Response>; slow?: true; beforePush?: (request: OutboundRequest) => Promise<void> | void } = {}) {
  const pem = await exportPKCS8((await (fcmKeys ??= generateKeyPair("RS256", { extractable: true }))).privateKey);
  const account = (project: string) => JSON.stringify({ type: "service_account", project_id: project, client_email: `push@${project}.iam.gserviceaccount.com`, private_key: pem, token_uri: "https://oauth.example/token" });
  const p8 = await exportPKCS8((await generateKeyPair("ES256", { extractable: true })).privateKey);
  const apnsKey = (topic: string, keyId: string) => JSON.stringify({ keyId, teamId: "TEAM123456", key: p8, topic });
  const vapid = await vapidKeys();
  const gone = new Set<string>();
  let alerts: string[] = [], dismissals: string[] = [];
  let h!: Harness;
  h = await harness({
    origin: "https://app.monoid.build",
    guests: [{ origin: GUEST, beta: "https://app.youdid.wtf" }],
    forwardSecret: FORWARD,
    vapid,
    fcm: account("monoid-build"),
    fcmMore: account("stillfail"),
    apns: apnsKey("build.monoid.iphone", "KEYMONOID1"),
    apnsMore: apnsKey("fail.still.iphone", "KEYSTILLF1"),
    telemetry: more.telemetry,
    push: async (request) => {
      if (more.beforePush) await more.beforePush(request);
      if (more.slow) await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 2 }) });
      if (request.url === "https://oauth.example/token") return { status: 200, body: JSON.stringify({ access_token: "access", expires_in: 3600, token_type: "Bearer" }) };
      const text = () => JSON.parse(new TextDecoder().decode(request.body));
      if (request.url.endsWith("messages:send")) {
        const { token, data } = text().message;
        if (request.url.includes("/monoid-build/") !== token.startsWith("mo-")) return { status: 403, body: JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED", details: [{ errorCode: "SENDER_ID_MISMATCH" }] } }) };
        if (gone.has(token)) return { status: 404, body: JSON.stringify({ error: { code: 404, status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }) };
        (data.type === "dismiss" ? dismissals : alerts).push(token);
        return { status: 200, body: "{}" };
      }
      if (request.url.includes("push.apple.com")) {
        const token = request.url.split("/").at(-1)!;
        if ((request.headers["apns-topic"] === "build.monoid.iphone") !== (token === IPHONE.mo)) return { status: 400, body: JSON.stringify({ reason: "DeviceTokenNotForTopic" }) };
        if (gone.has(token)) return { status: 410, body: JSON.stringify({ reason: "Unregistered" }) };
        (request.headers["apns-push-type"] === "background" ? dismissals : alerts).push(token);
        return { status: 200, body: "" };
      }
      alerts.push(request.url);
      return { status: 201 };
    },
  });
  const heard = () => { const was = alerts.sort(); alerts = []; return was; };
  const cleared = () => { const was = dismissals.sort(); dismissals = []; return was; };
  /** Registers as each product's app does: monoid's on this cloud's origin, still.fail's forwarded from its own. */
  const on = (product: "sf" | "mo", tokens: { access_token: string }, value: Record<string, unknown>) =>
    h.fetch("/v1/push", {
      method: "POST",
      headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json", ...(product === "sf" ? { "x-stillfail-forwarded-origin": GUEST, "x-stillfail-forward-secret": FORWARD } : {}) },
      body: JSON.stringify(value),
    }).then((r) => assert.equal(r.status, 204));
  const directory: any = await h.object("DIRECTORY", "primary");
  const rows = async () => Object.fromEntries((await directory.sqlRows("SELECT token, endpoint, product, app FROM push")).map((r: any) => [r.token ?? r.endpoint, [r.product, r.app]]));
  return { h, gone, heard, cleared, on, directory, rows };
}

const ALICE = ["alice@example.test"], BOB = ["bob@example.test"];

test("a registration keeps the product whose origin it came on, and the credential that took it when registered again", async () => {
  const { h, heard, on, rows } = await bothProducts();
  try {
    const { station, aliceTokens, bobTokens } = await workspace(h);
    const ua = await browser();
    await on("sf", aliceTokens, { kind: "fcm", token: "sf-alice" });
    await on("sf", aliceTokens, { kind: "web", endpoint: "https://push.example/alice", keys: { p256dh: ua.p256dh, auth: ua.auth } });
    await on("mo", bobTokens, { kind: "fcm", token: "mo-bob" });
    await on("mo", bobTokens, { kind: "apns", token: IPHONE.mo });
    assert.deepEqual(await rows(), { "sf-alice": ["stillfail", null], "https://push.example/alice": ["stillfail", null], "mo-bob": ["monoid", null], [IPHONE.mo]: ["monoid", null] });
    await notify(h, station, [notice([...ALICE, ...BOB])]);
    assert.equal(heard().length, 4);
    // Registered again (its settings changed): the credential that took each is still known.
    await on("sf", aliceTokens, { kind: "fcm", token: "sf-alice", kinds: {}, preview: false });
    await on("mo", bobTokens, { kind: "apns", token: IPHONE.mo, kinds: {}, preview: false });
    const kept = await rows();
    assert.deepEqual([kept["sf-alice"], kept[IPHONE.mo]], [["stillfail", "stillfail"], ["monoid", "build.monoid.iphone"]]);
  } finally {
    await h.close();
  }
});

test("still.fail's app is silent where the same account has monoid's on the same platform: never another platform's, a browser, or another account's", async () => {
  const { h, heard, on } = await bothProducts();
  try {
    const { station, aliceTokens, bobTokens } = await workspace(h);
    const ua = await browser();
    const web = "https://push.example/alice";
    await on("sf", aliceTokens, { kind: "fcm", token: "sf-alice" });
    await on("sf", aliceTokens, { kind: "apns", token: IPHONE.sf });
    await on("sf", aliceTokens, { kind: "web", endpoint: web, keys: { p256dh: ua.p256dh, auth: ua.auth } });
    await on("sf", bobTokens, { kind: "fcm", token: "sf-bob" });
    await notify(h, station, [notice([...ALICE, ...BOB])]);
    assert.deepEqual(heard(), [IPHONE.sf, web, "sf-alice", "sf-bob"].sort(), "no monoid yet: all of them");

    await on("mo", aliceTokens, { kind: "fcm", token: "mo-alice" });
    await notify(h, station, [notice([...ALICE, ...BOB])]);
    assert.deepEqual(heard(), [IPHONE.sf, web, "mo-alice", "sf-bob"].sort(), "Android moved: the iPhone, the browser and Bob hear as before");

    await on("mo", aliceTokens, { kind: "apns", token: IPHONE.mo });
    await notify(h, station, [notice(ALICE)]);
    assert.deepEqual(heard(), [IPHONE.mo, web, "mo-alice"].sort());
    // What goes to the workspace's managers (Alice) by their role, no one named: the same.
    await notify(h, station, [{ ...notice([]), audience: "managers", kind: "failed", session: "profile:claude" }]);
    assert.deepEqual(heard(), [IPHONE.mo, web, "mo-alice"].sort());

    // A phone signed in as both: Bob, named too, has no monoid, so his still.fail is told, whichever row comes last.
    await on("sf", bobTokens, { kind: "fcm", token: "sf-alice" });
    for (const to of [[...ALICE, ...BOB], [...BOB, ...ALICE]]) {
      await notify(h, station, [notice(to)]);
      assert.deepEqual(heard(), [IPHONE.mo, web, "mo-alice", "sf-alice", "sf-bob"].sort());
    }
  } finally {
    await h.close();
  }
});

test("a safe-mode request and a dismissal reach still.fail's app beside monoid's", async () => {
  const { h, heard, cleared, on } = await bothProducts();
  try {
    const { id, station, aliceTokens, bobTokens } = await workspace(h);
    for (const [product, fcm] of [["sf", "sf-alice"], ["mo", "mo-alice"]] as const) {
      await on(product, aliceTokens, { kind: "fcm", token: fcm });
      await on(product, aliceTokens, { kind: "apns", token: IPHONE[product] });
    }
    const all = [IPHONE.sf, IPHONE.mo, "sf-alice", "mo-alice"].sort();
    await notify(h, station, [notice(ALICE, { kind: "approve" })]);
    assert.deepEqual(heard(), all, "a station's safe-mode request");
    await notify(h, station, [notice(ALICE, { kind: "wait" })]);
    assert.deepEqual(heard(), [IPHONE.mo, "mo-alice"].sort(), "any other that waits on them: monoid alone");
    await notifyWhole(h, station, { workspace: id, notices: [], dismiss: [{ to: ALICE, session: "chat:c-1/x y", at: 1 }] });
    assert.deepEqual([heard(), cleared()], [[], all], "what still.fail showed before the move is taken off");
    // A newcomer's device waiting to be let in (`lockRequestPush`).
    const genesis = await signer("alice").genesis(id);
    assert.equal((await h.as(aliceTokens)("POST", `/v1/workspaces/${id}/lock`, { entries: [genesis] })).status, 200);
    const asked = (await (await h.as(bobTokens)("POST", `/v1/workspaces/${id}/lock/requests`, { base: "ab".repeat(32), kind: "app", label: "Bob's Mac" })).json()) as any;
    assert.equal(asked.notified, 4);
    assert.deepEqual(heard(), all);
  } finally {
    await h.close();
  }
});

test("monoid resting, muted or not showing a kind keeps it quiet: still.fail's app never says it instead", async () => {
  const { h, heard, on } = await bothProducts();
  try {
    const { id, station, aliceTokens } = await workspace(h);
    await on("sf", aliceTokens, { kind: "fcm", token: "sf-alice" });
    const quiet = [{ kinds: {}, preview: true, dndUntil: h.now() * 1000 + 3_600_000 }, { kinds: {}, preview: true, muted: [id] }, { kinds: { done: "off" }, preview: true }];
    for (const shows of quiet) {
      await on("mo", aliceTokens, { kind: "fcm", token: "mo-alice", ...shows });
      assert.deepEqual(await (await notify(h, station, [notice(ALICE)])).json(), { sent: 0 }, JSON.stringify(shows));
      assert.deepEqual(heard(), []);
    }
    // At a desktop: neither.
    await on("mo", aliceTokens, { kind: "fcm", token: "mo-alice", kinds: {}, preview: true });
    const desktop = await h.login("alice");
    assert.equal((await presence(h, desktop, { focused: true, app: "desktop", workspace: id, chat: null })).status, 204);
    await notify(h, station, [notice(ALICE)]);
    assert.deepEqual(heard(), []);
  } finally {
    await h.close();
  }
});

test("still.fail's app hears again once monoid is signed out, lets its registration go, or is uninstalled", async () => {
  const { h, gone, heard, on } = await bothProducts();
  try {
    const { station, aliceTokens } = await workspace(h);
    await on("sf", aliceTokens, { kind: "fcm", token: "sf-alice" });
    await on("sf", aliceTokens, { kind: "apns", token: IPHONE.sf });
    const says = async () => (await notify(h, station, [notice(ALICE)]), heard());

    const monoid = await h.login("alice");
    await on("mo", monoid, { kind: "fcm", token: "mo-alice" });
    assert.deepEqual(await says(), [IPHONE.sf, "mo-alice"].sort());
    assert.equal((await h.fetch("/v1/auth/logout", { method: "POST", headers: { authorization: `Bearer ${monoid.refresh_token}`, "content-type": "application/json" }, body: '{"all":false}' })).status, 200);
    assert.deepEqual(await says(), [IPHONE.sf, "sf-alice"].sort(), "signed out");

    await on("mo", aliceTokens, { kind: "fcm", token: "mo-alice" });
    assert.deepEqual(await says(), [IPHONE.sf, "mo-alice"].sort());
    assert.equal((await register(h, aliceTokens, "DELETE", { token: "mo-alice" })).status, 204);
    assert.deepEqual(await says(), [IPHONE.sf, "sf-alice"].sort(), "unregistered");

    await on("mo", aliceTokens, { kind: "fcm", token: "mo-alice" });
    await on("mo", aliceTokens, { kind: "apns", token: IPHONE.mo });
    assert.deepEqual(await says(), [IPHONE.mo, "mo-alice"].sort());
    gone.add("mo-alice").add(IPHONE.mo);
    assert.deepEqual(await says(), [], "the push that finds monoid gone");
    assert.deepEqual(await says(), [IPHONE.sf, "sf-alice"].sort(), "the next one");
  } finally {
    await h.close();
  }
});

test("a registration from before products were kept goes by the credential that took it, and one nothing tells of is never silenced", async () => {
  const { h, heard, on, directory } = await bothProducts();
  try {
    const { station, aliceTokens } = await workspace(h);
    await on("sf", aliceTokens, { kind: "fcm", token: "sf-alice" });
    await on("mo", aliceTokens, { kind: "fcm", token: "mo-alice" });
    const says = async () => (await notify(h, station, [notice(ALICE)]), heard());
    await directory.sqlRun("UPDATE push SET product = NULL, app = NULL");
    assert.deepEqual(await says(), ["mo-alice", "sf-alice"], "neither known: both told");
    assert.deepEqual(await says(), ["mo-alice"], "what took each says whose it is");
    // still.fail's not known, monoid's is: told.
    await directory.sqlRun("UPDATE push SET app = NULL WHERE token = 'sf-alice'");
    assert.deepEqual(await says(), ["mo-alice", "sf-alice"]);
    // The other way round: monoid's not known, still.fail's told.
    await directory.sqlRun("UPDATE push SET app = NULL WHERE token = 'mo-alice'");
    assert.deepEqual(await says(), ["mo-alice", "sf-alice"]);
  } finally {
    await h.close();
  }
});

test("whose app a registration is: what took its token, then the origin it registered on, else not known", () => {
  const phone = (kind: "fcm" | "apns", more: { app?: string; product?: string; sub?: string }) => ({ id: "1", lang: "zh" as const, shows: null, token: "t", sub: "alice", ...(kind === "apns" ? { kind, sandbox: false } : { kind }), ...more });
  assert.equal(appProduct(phone("fcm", { app: "stillfail" })), "stillfail");
  assert.equal(appProduct(phone("fcm", { app: "monoid-build" })), "monoid");
  assert.equal(appProduct(phone("apns", { app: "fail.still.iphone" })), "stillfail");
  assert.equal(appProduct(phone("apns", { app: "build.monoid.iphone" })), "monoid");
  assert.equal(appProduct(phone("fcm", { app: "stillfail", product: "monoid" })), "stillfail", "the token's own app over the origin said");
  assert.equal(appProduct(phone("fcm", { app: "someone-elses", product: "monoid" })), "monoid");
  for (const kind of ["fcm", "apns"] as const) for (const app of ["someone-elses", "monoid", "build.monoidish.iphone", ""]) assert.equal(appProduct(phone(kind, { app })), null, `${kind} ${app}`);
  assert.equal(appProduct(phone("fcm", {})), null);
  assert.equal(appProduct({ id: "1", lang: "zh", shows: null, kind: "web", endpoint: "https://push.example/a", p256dh: "", auth: "", product: "stillfail" }), null);
  // No account said, no account's.
  const nobody = [phone("fcm", { product: "monoid", sub: undefined }), phone("fcm", { product: "stillfail", sub: undefined })];
  assert.equal(supersededBy(nobody)(nobody[1]!), false);
});

test("the notices still.fail's app is not told are counted on the cloud.push.notify span", async () => {
  let told!: (span: any) => void;
  const span = new Promise<any>((done) => (told = done));
  const { h, on } = await bothProducts({
    slow: true,
    telemetry: async (request) => {
      const body = JSON.parse(await request.text());
      for (const rs of body.resourceSpans ?? []) for (const ss of rs.scopeSpans ?? []) for (const s of ss.spans ?? []) if (s.name === "cloud.push.notify") told(s);
      return new Response("{}", { status: 200 });
    },
  });
  try {
    const { station, aliceTokens } = await workspace(h);
    await on("sf", aliceTokens, { kind: "fcm", token: "sf-alice" });
    await on("mo", aliceTokens, { kind: "fcm", token: "mo-alice" });
    assert.deepEqual(await (await notify(h, station, [notice(ALICE), notice(ALICE, { kind: "approve" })])).json(), { sent: 3 });
    const said = new Map<string, any>((await span).attributes.map((a: any) => [a.key, a.value.intValue]));
    assert.equal(said.get("stillfail.push.skipped_superseded"), "1");
    assert.equal(said.get("stillfail.push.skipped_muted"), "0");
  } finally {
    await h.close();
  }
});

test("a shared device still gets a notice when one signed-in account suppresses it and another wants it", async () => {
  const vapid = await vapidKeys();
  const services = pushServices();
  const h = await harness({ vapid, push: services.answer });
  try {
    const { id, station, aliceTokens, bobTokens } = await workspace(h);
    const ua = await browser();
    const shared = "https://push.example/shared-suppressed";
    const sub = (tokens: { access_token: string }, extra: Record<string, unknown> = {}) =>
      register(h, tokens, "POST", { kind: "web", endpoint: shared, keys: { p256dh: ua.p256dh, auth: ua.auth }, preview: true, kinds: {}, ...extra });

    // Alice hears notices in English; Bob mutes the workspace on the same device.
    assert.equal((await sub(aliceTokens, { lang: "en" })).status, 204);
    assert.equal((await sub(bobTokens, { lang: "zh", muted: [id] })).status, 204);
    for (const to of [[...ALICE, ...BOB], [...BOB, ...ALICE]]) {
      const before = services.to(shared).length;
      assert.deepEqual(await (await notify(h, station, [notice(to, { kind: "block", text: "confirm" })])).json(), { sent: 1 }, `muted: ${to.join(",")}`);
      const payload = JSON.parse(await decrypt(services.to(shared)[before]!.body, ua));
      assert.equal(payload.body, "Needs you · confirm", "delivered using the eligible account's registration");
    }

    // Bob disables the notice kind instead of muting the workspace.
    assert.equal((await sub(bobTokens, { kinds: { done: "off" } })).status, 204);
    for (const to of [[...ALICE, ...BOB], [...BOB, ...ALICE]]) {
      assert.deepEqual(await (await notify(h, station, [notice(to)])).json(), { sent: 1 }, `kind off: ${to.join(",")}`);
    }

    // Bob turns on temporary DND (`resting`).
    assert.equal((await sub(bobTokens, { dndUntil: h.now() * 1000 + 3_600_000 })).status, 204);
    for (const to of [[...ALICE, ...BOB], [...BOB, ...ALICE]]) {
      assert.deepEqual(await (await notify(h, station, [notice(to)])).json(), { sent: 1 }, `resting: ${to.join(",")}`);
    }

    // Bob is active at a desktop (`quieted`), while Alice is away.
    assert.equal((await sub(bobTokens)).status, 204);
    const bobDesktop = await h.login("bob");
    assert.equal((await presence(h, bobDesktop, { focused: true, app: "desktop", workspace: id, chat: null })).status, 204);
    assert.deepEqual(await (await notify(h, station, [notice(BOB)])).json(), { sent: 0 }, "bob alone is quieted");
    for (const to of [[...ALICE, ...BOB], [...BOB, ...ALICE]]) {
      assert.deepEqual(await (await notify(h, station, [notice(to)])).json(), { sent: 1 }, `quieted: ${to.join(",")}`);
    }

    // Managers audience: both Alice and Bob are managers; Bob registers later (higher id) with muted workspace.
    assert.equal((await h.as(aliceTokens)("PATCH", `/v1/workspaces/${id}/members/${bobTokens.subject}`, { role: "admin" })).status, 200);
    assert.equal((await sub(bobTokens, { muted: [id] })).status, 204);
    assert.deepEqual(
      await (await notify(h, station, [{ ...notice([]), audience: "managers", kind: "failed", session: "profile:claude" }])).json(),
      { sent: 1 },
      "managers notice still reaches the shared device for Alice",
    );

    // When both accounts on the shared device suppress the notice, nothing is sent.
    assert.equal((await sub(aliceTokens, { muted: [id] })).status, 204);
    assert.deepEqual(await (await notify(h, station, [notice([...ALICE, ...BOB])])).json(), { sent: 0 });
  } finally {
    await h.close();
  }
});

test("muted monoid past the 32-row email cap or 200-row manager cap still suppresses still.fail while preserving approve, dismiss, and revoke", async () => {
  const { h, heard, cleared, on, directory } = await bothProducts();
  try {
    const { id, station, aliceTokens } = await workspace(h);
    const ua = await browser();

    // Register Alice's muted Monoid FCM first so its ID is older than every filler row, then push it past the 32-row
    // shared-email cap while Alice's newer still.fail FCM stays inside the cap.
    await on("mo", aliceTokens, { kind: "fcm", token: "mo-alice", kinds: {}, preview: true, muted: [id] });
    const baseMs = h.now() * 1000;
    const filler: [string, ...unknown[]][] = [
      ["INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('alice_dup', 'Alice@Example.test', 'alice@example.test', 'Alice Dup', ?)", h.now()],
      ["INSERT INTO members (workspace, sub, role, added_at) VALUES (?, 'alice_dup', 'member', ?)", id, h.now()],
    ];
    for (let i = 0; i < 31; i++) {
      const pushId = encodeTime(baseMs + 10_000 + i * 10, 10) + "0000000000000000";
      filler.push([
        "INSERT INTO push (id, sub, sid, kind, endpoint, p256dh, auth, created, lang, product) VALUES (?, 'alice_dup', ?, 'web', ?, ?, ?, ?, 'en', 'monoid')",
        pushId, `dup_${i}`, `https://push.example/dup/${i}`, ua.p256dh, ua.auth, h.now(),
      ]);
    }
    await directory.sqlBatch(filler);
    await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 60 }) });
    await on("sf", aliceTokens, { kind: "fcm", token: "sf-alice" });

    // Confirm mo-alice falls outside the newest 32 rows for alice@example.test while sf-alice is inside.
    const top32 = await directory.sqlRows(
      "SELECT p.token FROM push p JOIN users u ON u.sub = p.sub JOIN members m ON m.sub = p.sub AND m.workspace = ? WHERE u.email_lower = 'alice@example.test' ORDER BY p.id DESC LIMIT 32",
      id,
    );
    assert.equal(top32.some((r: any) => r.token === "sf-alice"), true);
    assert.equal(top32.some((r: any) => r.token === "mo-alice"), false);

    // Normal notice must NOT wake Alice's still.fail app while her muted Monoid registration exists.
    await notify(h, station, [notice(ALICE)]);
    assert.equal(heard().includes("sf-alice"), false, "muted monoid past 32-row email cap must still suppress still.fail");

    // Safe-mode approval reaches still.fail; dismissal clears both still.fail and backfilled monoid.
    await notify(h, station, [notice(ALICE, { kind: "approve" })]);
    assert.equal(heard().includes("sf-alice"), true, "approve must still reach still.fail");
    await notifyWhole(h, station, { workspace: id, notices: [], dismiss: [{ to: ALICE, session: "chat:c-1/x y", at: 1 }] });
    assert.deepEqual([heard(), cleared().sort()], [[], ["mo-alice", "sf-alice"]], "dismiss must clear both still.fail and backfilled monoid");

    // Push Alice's muted Monoid registration past the 200-row managers cap while keeping sf-alice inside.
    const mgrFiller: [string, ...unknown[]][] = [];
    for (let m = 0; m < 7; m++) {
      const sub = `mgr_cap_${m}`;
      mgrFiller.push(["INSERT INTO users (sub, email, email_lower, name, created_at) VALUES (?, ?, ?, ?, ?)", sub, `${sub}@example.test`, `${sub}@example.test`, sub, h.now()]);
      mgrFiller.push(["INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, 'admin', ?)", id, sub, h.now()]);
      const count = m < 6 ? 30 : 19; // 6*30 + 19 = 199 newer manager rows
      for (let d = 0; d < count; d++) {
        const pushId = encodeTime(baseMs + 20_000 + (m * 30 + d) * 10, 10) + "0000000000000000";
        mgrFiller.push([
          "INSERT INTO push (id, sub, sid, kind, endpoint, p256dh, auth, created, lang, product) VALUES (?, ?, ?, 'web', ?, ?, ?, ?, 'en', 'monoid')",
          pushId, sub, `msid_${m}_${d}`, `https://push.example/mgr/${m}/${d}`, ua.p256dh, ua.auth, h.now(),
        ]);
      }
    }
    await directory.sqlBatch(mgrFiller);
    await notify(h, station, [{ ...notice([]), audience: "managers", kind: "failed", session: "profile:claude" }]);
    assert.equal(heard().includes("sf-alice"), false, "muted monoid past 200-row manager cap must still suppress still.fail");

    // Once Alice revokes/unregisters her Monoid registration, still.fail hears notices again.
    assert.equal((await register(h, aliceTokens, "DELETE", { token: "mo-alice" })).status, 204);
    await notify(h, station, [notice(ALICE)]);
    assert.equal(heard().includes("sf-alice"), true, "still.fail must hear again after monoid is unregistered");
  } finally {
    await h.close();
  }
});

test("a late APNs send receipt does not overwrite app on a newer sandbox re-registration of the same token", async () => {
  let reregister: (() => Promise<void>) | null = null;
  const { h, heard, on, directory } = await bothProducts({
    beforePush: async (request) => {
      if (request.url.includes("api.push.apple.com") && reregister) {
        const fn = reregister;
        reregister = null;
        await fn();
      }
    },
  });
  try {
    const { station, aliceTokens } = await workspace(h);
    await on("mo", aliceTokens, { kind: "apns", token: IPHONE.mo, sandbox: false });
    reregister = () => on("mo", aliceTokens, { kind: "apns", token: IPHONE.mo, sandbox: true });

    await notify(h, station, [notice(ALICE)]);
    assert.deepEqual(heard(), [IPHONE.mo]);

    const kept = await directory.sqlRows("SELECT sandbox, app FROM push WHERE token = ?", IPHONE.mo);
    assert.deepEqual(kept, [{ sandbox: 1, app: null }]);
  } finally {
    await h.close();
  }
});

test("shared FCM token across multiple accounts prefers unsuppressed entries and newest ID settings for managers and shared-email targets", async () => {
  const fcmBodies: Array<{ token: string; body: string }> = [];
  const { h, heard, on, directory } = await bothProducts({
    beforePush: (request) => {
      if (request.url.includes("fcm.googleapis.com") && request.body) {
        const raw = typeof request.body === "string" ? request.body : new TextDecoder().decode(request.body);
        const msg = JSON.parse(raw).message;
        if (msg?.token && msg?.data?.body !== undefined) fcmBodies.push({ token: msg.token, body: msg.data.body });
      }
    },
  });
  try {
    const { id, station, aliceTokens, bobTokens } = await workspace(h);
    const alice = h.as(aliceTokens);
    assert.equal((await alice("PATCH", `/v1/workspaces/${id}/members/${bobTokens.subject}`, { role: "admin" })).status, 200);

    // 1. Admin-target list: Alice registers earlier (preview on, unmuted); Bob registers later on the same FCM token
    //    (preview off, workspace muted). Alice's eligible registration still receives the notice (per #16932).
    await on("mo", aliceTokens, { kind: "fcm", token: "shared-mgr-fcm", lang: "en", kinds: {}, preview: true, muted: [] });
    await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 5 }) });
    await on("mo", bobTokens, { kind: "fcm", token: "shared-mgr-fcm", lang: "en", kinds: {}, preview: false, muted: [id] });

    await notify(h, station, [{ ...notice([], { text: "SECRET-MGR-TEXT" }), audience: "managers", kind: "failed", session: "profile:claude" }]);
    assert.deepEqual(heard(), ["shared-mgr-fcm"], "eligible manager registration on shared token still receives delivery");

    // Unmute Bob while keeping preview=false: both are eligible, so Bob's newer preview=false wins over Alice's older preview=true.
    await on("mo", bobTokens, { kind: "fcm", token: "shared-mgr-fcm", lang: "en", kinds: {}, preview: false, muted: [] });
    fcmBodies.length = 0;
    await notify(h, station, [{ ...notice([], { text: "SECRET-MGR-TEXT" }), audience: "managers", kind: "failed", session: "profile:claude" }]);
    assert.deepEqual(heard(), ["shared-mgr-fcm"]);
    assert.equal(fcmBodies.some((b) => b.token === "shared-mgr-fcm" && b.body.includes("SECRET-MGR-TEXT")), false, "newer manager preview=false must not leak preview text");

    // 2. Shared-email-target list: Alice registers earlier (preview on, unmuted); second account on alice@example.test
    //    registers later on the same FCM token (preview off, workspace muted). Eligible Alice still receives the notice.
    await on("mo", aliceTokens, { kind: "fcm", token: "shared-email-fcm", lang: "en", kinds: {}, preview: true, muted: [] });
    const newerId = encodeTime((h.now() + 60) * 1000, 10) + "0000000000000000";
    await directory.sqlBatch([
      ["INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('alice_newer', 'Alice@Example.test', 'alice@example.test', 'Alice Newer', ?)", h.now()],
      ["INSERT INTO members (workspace, sub, role, added_at) VALUES (?, 'alice_newer', 'member', ?)", id, h.now()],
      [
        "INSERT INTO push (id, sub, sid, kind, token, created, lang, shows, product) VALUES (?, 'alice_newer', 's_newer', 'fcm', 'shared-email-fcm', ?, 'en', ?, 'monoid')",
        newerId, h.now() + 60, JSON.stringify({ kinds: {}, preview: false, muted: [id] }),
      ],
    ]);

    await notify(h, station, [notice(ALICE, { text: "SECRET-EMAIL-TEXT" })]);
    assert.equal(heard().includes("shared-email-fcm"), true, "eligible shared-email registration on shared token still receives delivery");

    // Unmute alice_newer while keeping preview=false: both are eligible, so newer preview=false wins without leaking preview text.
    await directory.sqlBatch([
      ["UPDATE push SET shows = ? WHERE id = ?", JSON.stringify({ kinds: {}, preview: false, muted: [] }), newerId],
    ]);
    fcmBodies.length = 0;
    await notify(h, station, [notice(ALICE, { text: "SECRET-EMAIL-TEXT" })]);
    assert.equal(heard().includes("shared-email-fcm"), true);
    assert.equal(fcmBodies.some((b) => b.token === "shared-email-fcm" && b.body.includes("SECRET-EMAIL-TEXT")), false, "newer shared-email preview=false must not leak preview text");

    // 3. Unsuppressed still.fail registration on a shared token still beats a newer superseded registration.
    await on("sf", bobTokens, { kind: "fcm", token: "shared-sf-coexist", lang: "en", kinds: {}, preview: true });
    await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 5 }) });
    await on("sf", aliceTokens, { kind: "fcm", token: "shared-sf-coexist", lang: "en", kinds: {}, preview: true });
    // Remove Bob's monoid registration so Bob is unsuppressed on still.fail while Alice is superseded by her monoid registration.
    assert.equal((await register(h, bobTokens, "DELETE", { token: "shared-mgr-fcm" })).status, 204);
    await notify(h, station, [notice([...ALICE, ...BOB])]);
    assert.equal(heard().includes("shared-sf-coexist"), true, "unsuppressed account on shared still.fail token must still receive notice");
  } finally {
    await h.close();
  }
});

test("unmuted monoid still receives normal notices when superseded still.fail + filler rows exceed the 32-row email or 200-row manager cap", async () => {
  const { h, heard, cleared, on, directory } = await bothProducts();
  try {
    const { id, station, aliceTokens } = await workspace(h);
    const ua = await browser();

    // Register Alice's UNMUTED Monoid FCM oldest, 31 newer filler rows on alice@example.test, then Alice's still.fail FCM newest.
    await on("mo", aliceTokens, { kind: "fcm", token: "mo-alice", kinds: {}, preview: true, muted: [] });
    const baseMs = h.now() * 1000;
    const filler: [string, ...unknown[]][] = [
      ["INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('alice_dup', 'Alice@Example.test', 'alice@example.test', 'Alice Dup', ?)", h.now()],
      ["INSERT INTO members (workspace, sub, role, added_at) VALUES (?, 'alice_dup', 'member', ?)", id, h.now()],
    ];
    for (let i = 0; i < 31; i++) {
      const pushId = encodeTime(baseMs + 10_000 + i * 10, 10) + "0000000000000000";
      filler.push([
        "INSERT INTO push (id, sub, sid, kind, endpoint, p256dh, auth, created, lang, product) VALUES (?, 'alice_dup', ?, 'web', ?, ?, ?, ?, 'en', 'monoid')",
        pushId, `dup_${i}`, `https://push.example/unmuted-dup/${i}`, ua.p256dh, ua.auth, h.now(),
      ]);
    }
    await directory.sqlBatch(filler);
    await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 60 }) });
    await on("sf", aliceTokens, { kind: "fcm", token: "sf-alice" });

    // Confirm raw top-32 excludes mo-alice and includes sf-alice.
    const top32 = await directory.sqlRows(
      "SELECT p.token FROM push p JOIN users u ON u.sub = p.sub JOIN members m ON m.sub = p.sub AND m.workspace = ? WHERE u.email_lower = 'alice@example.test' ORDER BY p.id DESC LIMIT 32",
      id,
    );
    assert.equal(top32.some((r: any) => r.token === "sf-alice"), true);
    assert.equal(top32.some((r: any) => r.token === "mo-alice"), false);

    // Normal notice must filter superseded sf-alice before the 32-row cap so unmuted mo-alice IS delivered!
    await notify(h, station, [notice(ALICE)]);
    const emailDelivered = heard();
    assert.equal(emailDelivered.includes("mo-alice"), true, "unmuted monoid must receive normal notice past raw 32-row email cap");
    assert.equal(emailDelivered.includes("sf-alice"), false, "superseded still.fail must not receive normal notice");

    // Approvals still use the original candidate set; dismissals clear both sf-alice and backfilled mo-alice.
    await notify(h, station, [notice(ALICE, { kind: "approve" })]);
    assert.equal(heard().includes("sf-alice"), true, "approve must still reach sf-alice");
    await notifyWhole(h, station, { workspace: id, notices: [], dismiss: [{ to: ALICE, session: "chat:c-1/x y", at: 1 }] });
    assert.deepEqual([heard(), cleared().sort()], [[], ["mo-alice", "sf-alice"]], "dismiss must clear both sf-alice and backfilled mo-alice");

    // Same for the 200-row managers cap: 199 newer manager rows + sf-alice push mo-alice past raw top 200.
    const mgrFiller: [string, ...unknown[]][] = [];
    for (let m = 0; m < 7; m++) {
      const sub = `mgr_unmuted_${m}`;
      mgrFiller.push(["INSERT INTO users (sub, email, email_lower, name, created_at) VALUES (?, ?, ?, ?, ?)", sub, `${sub}@example.test`, `${sub}@example.test`, sub, h.now()]);
      mgrFiller.push(["INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, 'admin', ?)", id, sub, h.now()]);
      const count = m < 6 ? 30 : 19; // 6*30 + 19 = 199 newer manager rows
      for (let d = 0; d < count; d++) {
        const pushId = encodeTime(baseMs + 20_000 + (m * 30 + d) * 10, 10) + "0000000000000000";
        mgrFiller.push([
          "INSERT INTO push (id, sub, sid, kind, endpoint, p256dh, auth, created, lang, product) VALUES (?, ?, ?, 'web', ?, ?, ?, ?, 'en', 'monoid')",
          pushId, sub, `umsid_${m}_${d}`, `https://push.example/unmuted-mgr/${m}/${d}`, ua.p256dh, ua.auth, h.now(),
        ]);
      }
    }
    await directory.sqlBatch(mgrFiller);
    await notify(h, station, [{ ...notice([]), audience: "managers", kind: "failed", session: "profile:claude" }]);
    const mgrDelivered = heard();
    assert.equal(mgrDelivered.includes("mo-alice"), true, "unmuted monoid must receive manager notice past raw 200-row manager cap");
    assert.equal(mgrDelivered.includes("sf-alice"), false, "superseded still.fail must not receive manager notice");
  } finally {
    await h.close();
  }
});

test("provider-confirmed app updates all accounts sharing (token, channel, apns_env) at send time without polluting re-registered rows", async () => {
  let reregister: (() => Promise<void>) | null = null;
  const { h, heard, on, directory } = await bothProducts({
    beforePush: async (request) => {
      if (request.url.includes("api.push.apple.com") && reregister) {
        const fn = reregister;
        reregister = null;
        await fn();
      }
    },
  });
  try {
    const { id, station, aliceTokens, bobTokens } = await workspace(h);

    // 1. Cross-account mute coexistence on a shared legacy Monoid FCM token:
    //    Alice has a legacy muted row (empty product/app) + unmuted still.fail device; Bob shares the same token.
    await on("mo", aliceTokens, { kind: "fcm", token: "mo-shared-legacy", kinds: {}, preview: true, muted: [id] });
    await on("sf", aliceTokens, { kind: "fcm", token: "sf-alice-legacy", kinds: {}, preview: true, muted: [] });
    await on("mo", bobTokens, { kind: "fcm", token: "mo-shared-legacy", kinds: {}, preview: true, muted: [] });
    // Clear product and app on Alice's shared row to simulate a pre-product legacy registration.
    await directory.sqlBatch([
      ["UPDATE push SET product = NULL, app = NULL WHERE sub = ? AND token = 'mo-shared-legacy'", aliceTokens.subject],
      ["UPDATE push SET app = NULL WHERE sub = ? AND token = 'mo-shared-legacy'", bobTokens.subject],
    ]);

    // Sending first to Bob confirms monoid-build on the shared token and must update Alice's legacy row too.
    await notify(h, station, [notice(BOB)]);
    assert.deepEqual(heard(), ["mo-shared-legacy"]);

    const rowsAfterBob = await directory.sqlRows(
      "SELECT sub, app FROM push WHERE token = 'mo-shared-legacy' ORDER BY sub",
    );
    assert.deepEqual(
      rowsAfterBob.map((r: any) => r.app),
      ["monoid-build", "monoid-build"],
      "confirming monoid-build on Bob must also update Alice's matching legacy row",
    );

    // Notifying Alice next must see Alice has Monoid (muted) and suppress sf-alice-legacy.
    await notify(h, station, [notice(ALICE)]);
    assert.deepEqual(heard(), [], "Alice's muted legacy Monoid row must suppress sf-alice-legacy after Bob confirmed app");

    // 2. Preserving send-time ID checks: if Alice re-registers the shared APNs token to sandbox while Bob's prod send
    //    is in flight, Bob's prod row gets build.monoid.iphone while Alice's newer sandbox row is not polluted.
    await on("mo", aliceTokens, { kind: "apns", token: IPHONE.mo, sandbox: false });
    await on("mo", bobTokens, { kind: "apns", token: IPHONE.mo, sandbox: false });
    reregister = () => on("mo", aliceTokens, { kind: "apns", token: IPHONE.mo, sandbox: true });

    await notify(h, station, [notice(BOB)]);
    assert.equal(heard().includes(IPHONE.mo), true);

    const apnsRows = await directory.sqlRows(
      "SELECT sub, sandbox, app FROM push WHERE token = ? ORDER BY sub",
      IPHONE.mo,
    );
    const bySub = new Map(apnsRows.map((r: any) => [r.sub as string, { sandbox: r.sandbox, app: r.app }]));
    assert.deepEqual(bySub.get(bobTokens.subject), { sandbox: 0, app: "build.monoid.iphone" });
    assert.deepEqual(bySub.get(aliceTokens.subject), { sandbox: 1, app: null }, "mid-flight re-registered sandbox row must not be polluted by prod receipt");
  } finally {
    await h.close();
  }
});

test("a language change only updates the current session's existing push registration", async () => {
  const services = pushServices();
  const h = await harness({ vapid: await vapidKeys(), push: services.answer });
  try {
    const { station, aliceTokens, bobTokens } = await workspace(h);
    const other = await h.login("alice");
    const ua = await browser();
    const endpoint = "https://push.example/send/language";
    const web = { kind: "web", endpoint, keys: { p256dh: ua.p256dh, auth: ua.auth } };
    const lookup = { kind: "language", channel: "web", endpoint };
    const read = async (tokens = aliceTokens) => {
      const result = await register(h, tokens, "POST", lookup);
      assert.equal(result.status, 200);
      return await result.json() as { id: string, ticket: string, lang: string } | null;
    };
    const deliver = async () => {
      const count = services.to(endpoint).length;
      await notify(h, station, [notice(["alice@example.test"], { kind: "failed", text: "upstream 500", noticeCode: CODE })]);
      const sent = services.to(endpoint).slice(count);
      assert.equal(sent.length, 1);
      return JSON.parse(await decrypt(sent[0]!.body, ua));
    };
    assert.equal(await read(), null);
    assert.equal((await register(h, aliceTokens, "POST", { ...web, lang: "en" })).status, 204);
    const first = await read();
    assert.ok(first?.id);
    assert.equal(await read(other), null);
    assert.equal(await read(bobTokens), null);
    const update = { ...lookup, id: first.id, ticket: first.ticket, from: first.lang, lang: "ja" };
    assert.equal((await register(h, other, "POST", update)).status, 409);
    assert.equal((await deliver()).lang, "en");
    assert.equal((await register(h, aliceTokens, "POST", update)).status, 204);
    assert.equal((await deliver()).lang, "ja");
    // A lookup abandoned at a proxy reaches the Directory after the English lookup.
    const english = await read();
    const lateRead = await read();
    assert.ok(english && lateRead && english.ticket !== lateRead.ticket);
    const backToEnglish = { ...update, ticket: english.ticket, from: "ja", lang: "en" };
    const conflict = await register(h, aliceTokens, "POST", backToEnglish);
    assert.equal(conflict.status, 409);
    assert.deepEqual(await conflict.json(), { error: "push_ticket_changed" });
    assert.equal((await deliver()).lang, "ja");
    const fresh = await read();
    assert.equal(fresh?.id, first.id);
    assert.equal(fresh.lang, "ja");
    assert.equal((await register(h, aliceTokens, "POST", { ...backToEnglish, ticket: fresh.ticket })).status, 204);
    assert.equal((await deliver()).lang, "en");
    const reset = await read();
    assert.ok(reset);
    assert.equal((await register(h, aliceTokens, "POST", { ...update, ticket: reset.ticket })).status, 204);
    // With no outstanding ticket the Directory may ask for confirmation, but must not write.
    const lost = { ...update, from: "ja", lang: "en" };
    const again = await register(h, aliceTokens, "POST", lost);
    assert.equal(again.status, 200);
    const replacement = await again.json() as { id: string, ticket: string, lang: string };
    assert.equal(replacement.id, first.id);
    assert.equal(replacement.lang, "ja");
    assert.ok(replacement.ticket && replacement.ticket !== first.ticket);
    // Another delayed request arriving first cannot reserve confirmation for itself.
    const waiting = await register(h, aliceTokens, "POST", { ...lost, ticket: "also-lost" });
    assert.equal(waiting.status, 200);
    assert.deepEqual(await waiting.json(), replacement);
    assert.equal((await deliver()).lang, "ja");
    // The latest choice arrives first. The delayed update still names the previous language.
    const japanese = await read();
    assert.ok(japanese);
    assert.equal((await register(h, aliceTokens, "POST", { ...lost, ticket: replacement.ticket })).status, 409);
    const late = { ...update, ticket: japanese.ticket, from: "ja", lang: "ko" };
    assert.equal((await register(h, aliceTokens, "POST", { ...late, lang: "en" })).status, 204);
    assert.equal((await register(h, aliceTokens, "POST", late)).status, 409);
    assert.equal((await deliver()).lang, "en");
    // English again before the Japanese write reaches the Directory. The second read finds English
    // and needs no write of its own, but the timed-out request must no longer apply.
    const pending = await read();
    assert.ok(pending);
    const back = await read();
    assert.equal(back?.id, pending.id);
    assert.equal(back?.lang, "en");
    assert.equal((await register(h, aliceTokens, "POST", { ...update, ticket: pending.ticket })).status, 409);
    assert.equal((await deliver()).lang, "en");
    const stale = { ...update, ticket: back?.ticket };
    assert.equal((await register(h, aliceTokens, "DELETE", { endpoint })).status, 204);
    assert.equal((await register(h, aliceTokens, "POST", stale)).status, 409);
    assert.equal(await read(), null);
    assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test"])])).json(), { sent: 0 });
    await register(h, aliceTokens, "POST", { ...web, lang: "en", preview: false });
    const next = await read();
    assert.ok(next?.id && next.id !== first.id);
    assert.equal((await register(h, aliceTokens, "POST", { ...stale, preview: true })).status, 409);
    const unchanged = await read();
    assert.equal(unchanged?.id, next.id);
    assert.equal(unchanged?.lang, next.lang);
    assert.equal(next.lang, "en");
    assert.equal("noticeCode" in await deliver(), false);
    assert.equal((await register(h, aliceTokens, "POST", { ...update, id: next.id, ticket: unchanged?.ticket })).status, 204);
    assert.equal((await read())?.lang, "ja");
    assert.equal("noticeCode" in await deliver(), false);
  } finally {
    await h.close();
  }
});
