import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { harness } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

const traceBatch = (name = "chat.open") => JSON.stringify({
  resourceSpans: [{
    resource: { attributes: [{ key: "service.name", value: { stringValue: "ember-web" } }] },
    scopeSpans: [{
      scope: { name: "stillfail-core" },
      spans: [{ traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7", name, kind: 1, startTimeUnixNano: "1", endTimeUnixNano: "2" }],
    }],
  }],
});

const logBatch = (text = "ready") => JSON.stringify({
  resourceLogs: [{
    resource: { attributes: [{ key: "service.name", value: { stringValue: "stillfail-station" } }] },
    scopeLogs: [{
      scope: { name: "stillfail-station" },
      logRecords: [{ timeUnixNano: "1", severityText: "INFO", body: { stringValue: text } }],
    }],
  }],
});

const postTraces = (h: Harness, accessToken: string, body = traceBatch()) =>
  h.fetch("/v1/telemetry/traces", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
    body,
  });

async function enrollStation(h: Harness) {
  const alice = h.as(await h.login("alice"));
  const workspace = ((await (await alice("POST", "/v1/workspaces", { name: "Home" })).json()) as { id: string }).id;
  const enrollment = (await (await alice("POST", `/v1/workspaces/${workspace}/enrollments`, { name: "willow" })).json()) as { token: string };
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  const response = await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: enrollment.token, station: id, signature: await sign(`stillfail-station-enroll-v1:${h.origin}:${enrollment.token}:${id}`) }),
  });
  assert.equal(response.status, 200);
  const signedHeaders = async (body: string) => {
    const ts = h.now();
    const digest = createHash("sha256").update(body).digest("hex");
    return {
      "x-stillfail-station": id,
      "x-stillfail-ts": String(ts),
      "x-stillfail-signature": await sign(`stillfail-station-telemetry-v1:${h.origin}:${id}:${ts}:${digest}`),
    };
  };
  return { signedHeaders };
}

test("receiveTraces refreshes the Google OAuth token and retries once on HTTP 401 with the same payload", async (t) => {
  let oauthCalls = 0;
  let staleController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const sent: { auth: string; body: string }[] = [];
  const h = await harness({
    telemetryToken: () => {
      oauthCalls++;
      return Response.json({ access_token: oauthCalls === 1 ? "tok-stale" : "tok-fresh", expires_in: 3600 });
    },
    telemetry: async (request) => {
      const auth = request.headers.get("authorization") ?? "";
      const body = await request.text();
      sent.push({ auth, body });
      if (auth === "Bearer tok-stale") {
        // Streaming 401 body stays open until canceled; attempt 0 must evict and cancel instead of reading to EOF.
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            staleController = controller;
            controller.enqueue(new TextEncoder().encode("unauthenticated"));
          },
        });
        return new Response(stream, { status: 401 });
      }
      return new Response("{}", { status: 200 });
    },
  });
  t.after(() => h.close());
  t.after(() => {
    try {
      staleController?.close();
    } catch {
      // Already closed or canceled.
    }
  });

  const tokens = await h.login("alice");
  const first = await postTraces(h, tokens.access_token, traceBatch("retry.trace"));
  assert.equal(first.status, 202);
  assert.equal(oauthCalls, 2);
  assert.deepEqual(sent.map((s) => s.auth), ["Bearer tok-stale", "Bearer tok-fresh"]);
  assert.ok(sent[0]!.body.length > 0);
  assert.equal(sent[1]!.body, sent[0]!.body);
  assert.equal(JSON.parse(sent[1]!.body).resourceSpans[0].scopeSpans[0].spans[0].name, "retry.trace");

  // A subsequent batch reuses the refreshed token without another OAuth exchange.
  const second = await postTraces(h, tokens.access_token, traceBatch("cached.trace"));
  assert.equal(second.status, 202);
  assert.equal(oauthCalls, 2);
  assert.equal(sent[2]!.auth, "Bearer tok-fresh");
});

test("receiveLogs refreshes the Google OAuth token and retries once on HTTP 401 with the same payload", async (t) => {
  let oauthCalls = 0;
  const sent: { auth: string; body: string }[] = [];
  const h = await harness({
    telemetryToken: () => {
      oauthCalls++;
      return Response.json({ access_token: `tok-logs-${oauthCalls}`, expires_in: 3600 });
    },
    telemetry: async (request) => {
      const auth = request.headers.get("authorization") ?? "";
      const body = await request.text();
      sent.push({ auth, body });
      return auth === "Bearer tok-logs-1"
        ? new Response("expired", { status: 401 })
        : new Response("{}", { status: 200 });
    },
  });
  t.after(() => h.close());

  const station = await enrollStation(h);
  const body = logBatch("station-retry");
  const response = await h.fetch("/v1/telemetry/logs", {
    method: "POST",
    headers: { "content-type": "application/json", ...(await station.signedHeaders(body)) },
    body,
  });
  assert.equal(response.status, 202);
  assert.equal(oauthCalls, 2);
  assert.deepEqual(sent.map((s) => s.auth), ["Bearer tok-logs-1", "Bearer tok-logs-2"]);
  assert.ok(sent[0]!.body.length > 0);
  assert.equal(sent[1]!.body, sent[0]!.body);
  assert.equal(JSON.parse(sent[1]!.body).resourceLogs[0].scopeLogs[0].logRecords[0].body.stringValue, "station-retry");
});

test("a late 401 from a concurrent telemetry call does not evict an already-refreshed token", async (t) => {
  let oauthCalls = 0;
  let staleCalls = 0;
  let markSecondArrived!: () => void;
  const secondArrived = new Promise<void>((resolve) => { markSecondArrived = resolve; });
  let markBothInFlight!: () => void;
  const bothInFlight = new Promise<void>((resolve) => { markBothInFlight = resolve; });
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
  const sent: { auth: string; body: string }[] = [];

  const h = await harness({
    telemetryToken: () => {
      oauthCalls++;
      return Response.json({ access_token: oauthCalls === 1 ? "tok-old" : "tok-new", expires_in: 3600 });
    },
    telemetry: async (request) => {
      const auth = request.headers.get("authorization") ?? "";
      const body = await request.text();
      sent.push({ auth, body });
      if (auth === "Bearer tok-old") {
        const isFirst = body.includes("concurrent.a");
        if (!isFirst) markSecondArrived();
        if (++staleCalls === 2) markBothInFlight();
        await (isFirst ? firstGate : secondGate);
        return new Response("stale", { status: 401 });
      }
      return new Response("{}", { status: 200 });
    },
  });
  t.after(() => h.close());

  const tokens = await h.login("alice");
  // Deliberately send concurrent.b before concurrent.a so arrival order is reversed and gate keying by span name is proven deadlock-free.
  const secondPromise = postTraces(h, tokens.access_token, traceBatch("concurrent.b"));
  await secondArrived;
  const firstPromise = postTraces(h, tokens.access_token, traceBatch("concurrent.a"));
  await bothInFlight;

  // Let the first call receive 401, refresh to tok-new, and finish 202.
  releaseFirst();
  assert.equal((await firstPromise).status, 202);
  assert.equal(oauthCalls, 2);

  // Let the second call's stale 401 finish; it must keep tok-new cached and retry with it.
  releaseSecond();
  assert.equal((await secondPromise).status, 202);
  assert.equal(oauthCalls, 2);

  // A third call still reuses tok-new with no extra OAuth exchange.
  assert.equal((await postTraces(h, tokens.access_token, traceBatch("concurrent.c"))).status, 202);
  assert.equal(oauthCalls, 2);
  assert.deepEqual(sent.map((s) => s.auth), [
    "Bearer tok-old", "Bearer tok-old", "Bearer tok-new", "Bearer tok-new", "Bearer tok-new",
  ]);
  for (const s of sent) assert.ok(s.body.length > 0);
});

test("repeated 401 evicts both rejected tokens after one retry and non-401 keeps the cached token", async (t) => {
  // 1. Two consecutive 401s stop after 1 retry (502), and also evict the second rejected token.
  let authOauthCalls = 0;
  const authSent: { auth: string; body: string }[] = [];
  const h1 = await harness({
    telemetryToken: () => {
      authOauthCalls++;
      return Response.json({ access_token: `tok-${authOauthCalls}`, expires_in: 3600 });
    },
    telemetry: async (request) => {
      const auth = request.headers.get("authorization") ?? "";
      const body = await request.text();
      authSent.push({ auth, body });
      return auth === "Bearer tok-3"
        ? new Response("{}", { status: 200 })
        : new Response("denied", { status: 401 });
    },
  });
  t.after(() => h1.close());

  const tokens1 = await h1.login("alice");
  assert.equal((await postTraces(h1, tokens1.access_token, traceBatch("double-401"))).status, 502);
  assert.equal(authOauthCalls, 2);
  assert.deepEqual(authSent.map((s) => s.auth), ["Bearer tok-1", "Bearer tok-2"]);
  assert.ok(authSent[0]!.body.length > 0);
  assert.equal(authSent[1]!.body, authSent[0]!.body);

  // Because the second 401 evicted tok-2, the next batch fetches tok-3 immediately and succeeds.
  assert.equal((await postTraces(h1, tokens1.access_token, traceBatch("after-double-401"))).status, 202);
  assert.equal(authOauthCalls, 3);
  assert.equal(authSent[2]!.auth, "Bearer tok-3");

  // 2. Non-401 500 does not retry and does not evict the cached token.
  let errOauthCalls = 0;
  let errTelCalls = 0;
  const h2 = await harness({
    telemetryToken: () => {
      errOauthCalls++;
      return Response.json({ access_token: "tok-keep", expires_in: 3600 });
    },
    telemetry: async (request) => {
      await request.text();
      errTelCalls++;
      return errTelCalls === 1 ? new Response("oops", { status: 500 }) : new Response("{}", { status: 200 });
    },
  });
  t.after(() => h2.close());

  const tokens2 = await h2.login("alice");
  assert.equal((await postTraces(h2, tokens2.access_token, traceBatch("server-500"))).status, 502);
  assert.equal(errOauthCalls, 1);
  assert.equal(errTelCalls, 1);
  assert.equal((await postTraces(h2, tokens2.access_token, traceBatch("after-500"))).status, 202);
  assert.equal(errOauthCalls, 1);
  assert.equal(errTelCalls, 2);
});
