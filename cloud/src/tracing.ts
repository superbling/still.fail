// Traces. Clients and stations send their spans here, to
// POST /v1/telemetry/traces, and still.fail cloud passes them on to Google Cloud (Cloud Trace; logs to Cloud Logging)
// through its Telemetry API, as its own service account (GCP_TELEMETRY), whose key never leaves the Worker. It records
// spans of its own for the /v1/* calls that carry a recorded W3C traceparent, sent straight there once the answer is out,
// and, as traces of their own (`recordRootSpan`), its scheduled tasks and the calls nobody traced that were slow, refused
// for their rate or failed, and the sockets' openings refused or slow (index.ts).
import { DurableObject } from "cloudflare:workers";
import { adminRouteTemplate } from "./admin";
import { clock, nowSeconds, readText, reply } from "./auth";
import { extractClientMetrics, isErrorStatus } from "./client-metrics";
import { header, publicOrigins, signedMessages } from "./compat";
import { sockets } from "./directory";
import type { Env } from "./env";
import { accessToken, dropToken, serviceAccount } from "./google";
import { validKeyHex, verifyAnySignature } from "./grants";
import { TELEMETRY_BATCHES_PER_MINUTE } from "./limits";

/** Google Cloud's OTLP endpoint (the Telemetry API): `/v1/traces` into Cloud Trace, `/v1/logs` into Cloud Logging. */
const TELEMETRY = "https://telemetry.googleapis.com/v1";
const SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const MAX_BYTES = 512 * 1024;
const MAX_SPANS = 1000;

export interface TraceParent {
  trace: string;
  span: string;
  sampled: boolean;
}

/** `00-<trace>-<span>-<flags>`; anything else is no context. */
export function parseTraceparent(header: string | null): TraceParent | null {
  const match = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(header?.trim() ?? "");
  if (!match || match[1] === "ff" || /^0+$/.test(match[2]!) || /^0+$/.test(match[3]!)) return null;
  return { trace: match[2]!, span: match[3]!, sampled: (parseInt(match[4]!, 16) & 1) === 1 };
}

/**
 * What a handler adds to the span still.fail cloud records of its call (why a refresh was refused, say): it rides on
 * the answer in this header, which the Worker takes off before the answer leaves (index.ts).
 */
export const NOTES_HEADER = "x-stillfail-span";
export type SpanNotes = Record<string, string | number>;

/**
 * The answer with `notes` for its span. One whose headers may not change (what a Durable Object's or any `fetch`
 * answered) is answered anew with them, its body and socket the same.
 */
export function noted(response: Response, notes: SpanNotes): Response {
  try {
    response.headers.set(NOTES_HEADER, JSON.stringify(notes));
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.set(NOTES_HEADER, JSON.stringify(notes));
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers, webSocket: response.webSocket });
  }
}

/** The answer without its notes, and the notes (none if it has none or they do not read). */
export function takeNotes(response: Response): { response: Response; notes: SpanNotes } {
  const raw = response.headers.get(NOTES_HEADER);
  if (raw === null) return { response, notes: {} };
  const headers = new Headers(response.headers);
  headers.delete(NOTES_HEADER);
  const stripped = new Response(response.body, { status: response.status, statusText: response.statusText, headers, webSocket: response.webSocket });
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return { response: stripped, notes: {} };
    const notes = Object.fromEntries(Object.entries(value).filter((e): e is [string, string | number] => typeof e[1] === "string" || typeof e[1] === "number"));
    return { response: stripped, notes };
  } catch {
    return { response: stripped, notes: {} };
  }
}

/**
 * Whose a refresh credential that did not verify says it is (its payload read without checking the signature): for
 * the span only, never to act on.
 */
export function unverifiedNotes(token: string | null): SpanNotes {
  try {
    const payload = JSON.parse(atob(token!.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))) as Record<string, unknown>;
    const notes: SpanNotes = {};
    if (typeof payload.sub === "string") notes["stillfail.account"] = payload.sub.slice(0, 128);
    if (typeof payload.sid === "string") notes["stillfail.session"] = payload.sid.slice(0, 32);
    if (Number.isSafeInteger(payload.gen)) notes["stillfail.auth.presented_generation"] = payload.gen as number;
    if (Number.isSafeInteger(payload.exp)) notes["stillfail.auth.expired_ago"] = nowSeconds() - (payload.exp as number);
    return notes;
  } catch {
    return {};
  }
}

/** Collections whose next path segment is an id, whatever it looks like (as the client core has it). */
const COLLECTIONS = new Set(["sessions", "threads", "connects", "profiles", "logins", "workspaces", "stations", "members", "enrollments", "accounts"]);

/** A request path as a span shows it: no query, ids as `:id` (`/v1/admin/*` shares `adminRouteTemplate`). */
export function route(path: string): string {
  const clean = path.split(/[?#]/)[0]!;
  if (clean.startsWith("/v1/admin/")) return adminRouteTemplate(clean);
  let afterCollection = false;
  return clean.split("/").map((segment) => {
    const word = segment.length > 0 && segment.length <= 24 && /^[a-z0-9._-]+$/.test(segment) && /[a-z]/.test(segment);
    const id = segment.length > 0 && (afterCollection || !word);
    afterCollection = !id && COLLECTIONS.has(segment);
    return id ? ":id" : segment;
  }).join("/");
}

/** Counts each sender's batches per minute, in memory: losing the count when evicted only forgives a little. */
export class TelemetryLimiter extends DurableObject<Env> {
  #minute = 0;
  #count = 0;
  consume(): boolean {
    const minute = Math.floor(clock.now() / 60_000);
    if (minute !== this.#minute) {
      this.#minute = minute;
      this.#count = 0;
    }
    if (this.#count >= TELEMETRY_BATCHES_PER_MINUTE) return false;
    this.#count++;
    return true;
  }
}

/** Whether Cloudflare said an object is overloaded: asking it again only adds to that. */
const isOverloaded = (error: unknown) => Boolean((error as { overloaded?: unknown } | null | undefined)?.overloaded);

/** Whether an error is a transient Cloudflare Durable Object transport/reset failure safe to ask once more. */
const RETRYABLE_DO_ERROR = /network connection lost|durable object reset|durable object's code has been updated|internal error/i;
export function isRetryableDoError(error: unknown): boolean {
  if (isOverloaded(error)) return false;
  if (Boolean((error as { retryable?: unknown } | null | undefined)?.retryable)) return true;
  if (!(error instanceof Error) || error.name !== "Error") return false;
  return RETRYABLE_DO_ERROR.test(error.message);
}

/**
 * A call to a Durable Object that changes nothing it may not change twice, made once more when Cloudflare reports a
 * transient object transport/reset failure (never on overload, deterministic program errors like `TypeError`, or an
 * application refusal matched by `skip`). `call` gets its stub itself: one whose call failed stays broken.
 */
export async function onceMore<T>(call: () => Promise<T>, skip?: (error: unknown) => boolean): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (!isRetryableDoError(error) || skip?.(error)) throw error;
    return call();
  }
}

/** The answer where who sends a batch could not be checked: not refused (a 401 says it is signed out), not let through. */
export function telemetryUnreached(what: string, error: unknown): Response {
  console.warn(`telemetry ${what}: ${errorMessage(error)}`);
  return reply({ error: "telemetry_unavailable" }, 503, { "retry-after": "5" });
}

/**
 * Whether `key`'s sender may send another batch this minute. Let through when its object could not be asked: the count
 * it loses is one an eviction forgives as well. An answer of `false` is final.
 */
async function consumeTelemetryLimit(env: Env, key: string): Promise<boolean> {
  try {
    return await onceMore(() => env.TELEMETRY_LIMITS.getByName(key).consume());
  } catch (error) {
    console.warn(`telemetry limiter: ${errorMessage(error)}`);
    return true;
  }
}

type Resources = { resource?: { attributes?: unknown[] }; scopeSpans?: { spans?: unknown[] }[] }[];
const isPlainObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Validates an OTLP resource list (`resourceSpans` or `resourceLogs`) and counts its leaf items, throwing on bad shape. */
function countOtlpItems(list: unknown, scopesKey: "scopeSpans" | "scopeLogs", itemsKey: "spans" | "logRecords"): number {
  if (!Array.isArray(list)) throw new Error("shape");
  let count = 0;
  for (const resource of list) {
    if (!isPlainObject(resource)) throw new Error("shape");
    if (resource.resource != null && !isPlainObject(resource.resource)) throw new Error("shape");
    const scopes = resource[scopesKey];
    if (scopes != null && !Array.isArray(scopes)) throw new Error("shape");
    for (const scope of scopes ?? []) {
      if (!isPlainObject(scope)) throw new Error("shape");
      const items = scope[itemsKey];
      if (items != null && !Array.isArray(items)) throw new Error("shape");
      count += items?.length ?? 0;
    }
  }
  return count;
}

/** Cloud Trace v1 exposes span labels but omits the OTLP status. Keep the sender's error type when it has one. */
function addErrorType(value: unknown): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const span = value as Record<string, unknown>;
  if (!isErrorStatus(span)) return;
  const attributes = span.attributes ??= [];
  if (!Array.isArray(attributes)) return;
  let index = attributes.length;
  for (const [i, attr] of attributes.entries()) {
    if (attr?.key !== "error.type") continue;
    const type = attr.value?.stringValue;
    if (typeof type === "string" && type.length > 0) return;
    index = i;
  }
  attributes[index] = otlpAttribute("error.type", "_OTHER");
}

/**
 * A batch (OTLP JSON: `resourceSpans` or `resourceLogs`) sent to Google Cloud as GCP_TELEMETRY's service account, each
 * resource named with its project (`gcp.project_id`, which the Telemetry API files it under). False when there is no
 * account, or Google did not take it or could not be reached: it never throws for the network's sake.
 */
async function toGoogle(env: Env, kind: "traces" | "logs", value: { resourceSpans?: Resources; resourceLogs?: Resources }): Promise<boolean> {
  const account = serviceAccount(env.GCP_TELEMETRY);
  if (!account) return false;
  for (const resource of (kind === "traces" ? value.resourceSpans : value.resourceLogs) ?? []) {
    resource.resource ??= {};
    const kept = (Array.isArray(resource.resource.attributes) ? resource.resource.attributes : []).filter((a) => (a as { key?: string })?.key !== "gcp.project_id");
    resource.resource.attributes = [...kept, { key: "gcp.project_id", value: { stringValue: account.project_id } }];
    if (kind === "traces") {
      for (const scope of resource.scopeSpans ?? []) {
        for (const span of scope.spans ?? []) addErrorType(span);
      }
    }
  }
  try {
    const body = JSON.stringify(value);
    for (let attempt = 0; attempt < 2; attempt++) {
      const tokenPromise = accessToken(account, SCOPE);
      const token = await tokenPromise;
      if (!token) return false;
      const response = await fetch(`${TELEMETRY}/${kind}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body,
      });
      if (response.ok) {
        await response.body?.cancel().catch(() => {});
        return true;
      }
      if (response.status === 401) {
        dropToken(account, SCOPE, tokenPromise);
        if (attempt === 0) {
          await response.body?.cancel().catch(() => {});
          continue;
        }
      }
      console.warn(`telemetry ${kind}: ${response.status} ${(await response.text().catch(() => "")).slice(0, 200)}`);
      return false;
    }
    return false;
  } catch (error) {
    console.warn(`telemetry ${kind}: ${errorMessage(error)}`);
    return false;
  }
}

const hex = (bytes: ArrayBuffer | Uint8Array) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * Who sends a batch: an account (`sub`, checked by the caller from its access token), or a station signing
 * "stillfail-station-telemetry-v1:<origin>:<station>:<ts>:<sha256 of the body, hex>" with its key, like its presence
 * socket (x-stillfail-station, x-stillfail-ts within 5 minutes, x-stillfail-signature), that is still enrolled.
 * (The origin is any of the cloud's.) Its notices (push.ts) are signed the same way, tagged "station-notify-v1".
 * Throws when its object could not be asked whether it is enrolled.
 */
export async function stationSender(request: Request, env: Env, body: string, tag = "station-telemetry-v1", former: readonly string[] = []): Promise<string | null> {
  const station = header(request, "station");
  const ts = Number(header(request, "ts"));
  if (!validKeyHex(station) || !Number.isSafeInteger(ts) || Math.abs(ts - clock.now() / 1000) > 300) return null;
  const digest = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)));
  const messages = signedMessages(tag, publicOrigins(env), `${station}:${ts}:${digest}`, former);
  if (!(await verifyAnySignature(station, header(request, "signature") ?? "", messages))) return null;
  // Its own object says (station.ts), off the Directory, which every one of its requests went through before.
  const enrolled = await onceMore<boolean>(() => (sockets.where(env) === "primary" ? env.DIRECTORY.getByName("primary").isStation(station) : env.STATIONS.getByName(station).isStation(station)));
  return enrolled ? station : null;
}

/** POST /v1/telemetry/traces: a batch of spans (OTLP JSON), passed on to Google Cloud. `account` is the signed-in sender, if any. */
export async function receiveTraces(request: Request, env: Env, account: string | null, ctx?: Pick<ExecutionContext, "waitUntil">): Promise<Response> {
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return reply({ error: "invalid_request" }, 400);
  let body: string;
  try {
    body = await readText(request, MAX_BYTES);
  } catch {
    return reply({ error: "too_large" }, 413);
  }
  let sender: string | null;
  try {
    sender = account ? `account:${account}` : await stationSender(request, env, body).then((s) => (s ? `station:${s}` : null));
  } catch (error) {
    return telemetryUnreached("station", error);
  }
  if (!sender) return reply({ error: "invalid_session" }, 401);
  if (!(await consumeTelemetryLimit(env, sender))) return reply({ error: "rate_limited" }, 429, { "retry-after": "60" });
  let spans = 0;
  let value: { resourceSpans?: Resources };
  try {
    const parsed: unknown = JSON.parse(body);
    if (!isPlainObject(parsed)) throw new Error("shape");
    spans = countOtlpItems(parsed.resourceSpans, "scopeSpans", "spans");
    value = parsed as { resourceSpans?: Resources };
  } catch {
    return reply({ error: "invalid_request" }, 400);
  }
  if (spans > MAX_SPANS) return reply({ error: "too_large" }, 413);
  withNetwork(request, value.resourceSpans!);
  stripStationCloud(value.resourceSpans!);
  if (account !== null) await withStationCloud(env, value.resourceSpans!);
  if (env.GCP_TELEMETRY) {
    if (!(await toGoogle(env, "traces", value))) return reply({ error: "telemetry_unavailable" }, 502);
  } else if (account === null) {
    return reply({ error: "telemetry_not_configured" }, 503);
  }
  // Clients retry non-2xx batches. Only an accepted batch contributes to the dashboard.
  if (account !== null) {
    const delta = extractClientMetrics(value.resourceSpans!, request.cf);
    if (delta !== null) {
      const recorded = env.RELAY_LOAD.getByName("primary").recordClientMetrics(delta).catch(() => undefined);
      if (ctx) ctx.waitUntil(recorded);
      else await recorded;
    }
  }
  return reply({ ok: true }, 202);
}

/** Puts the network the batch came from (`networkOf`) on each of its resources; none if Cloudflare said nothing of where it came from. */
function withNetwork(request: Request, resources: Resources): void {
  const network = networkOf((request as { cf?: unknown }).cf);
  if (network.length === 0) return;
  for (const resource of resources) {
    resource.resource ??= {};
    const kept = (Array.isArray(resource.resource.attributes) ? resource.resource.attributes : []).filter((a) => !NETWORK_KEYS.has((a as { key?: string })?.key ?? ""));
    resource.resource.attributes = [...kept, ...network];
  }
}

const NETWORK_KEYS = new Set(["stillfail.net.asn", "stillfail.net.org", "stillfail.net.country", "stillfail.net.region", "stillfail.net.city"]);
const STATION_CLOUD_KEY = "stillfail.station_cloud";
const STATION_CLOUD_MAX_LOOKUPS = 8;
const STATION_CLOUD_MAX_AGE_MS = 60_000;
const STATION_CLOUD_MAX_FUTURE_MS = 60_000;
const STATION_CLOUD_TIMEOUT_MS = 1_000;

type OtlpAttr = { key?: string; value?: { stringValue?: string } };
type OtlpSpan = { name?: string; endTimeUnixNano?: unknown; attributes?: OtlpAttr[] };

function parseUnixNanoMs(raw: unknown): number | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return null;
  try {
    const ms = Number(BigInt(text) / 1_000_000n);
    return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
  } catch {
    return null;
  }
}

/** Strips any sender-supplied `stillfail.station_cloud` attribute on resource, scope, and span levels (for all senders). */
function stripStationCloud(resources: Resources): void {
  for (const r of resources) {
    if (Array.isArray(r?.resource?.attributes)) {
      r.resource!.attributes = r.resource!.attributes.filter((a) => (a as OtlpAttr)?.key !== STATION_CLOUD_KEY);
    }
    const scopeSpans = (r as { scopeSpans?: { scope?: { attributes?: OtlpAttr[] }; spans?: OtlpSpan[] }[] }).scopeSpans;
    if (!Array.isArray(scopeSpans)) continue;
    for (const ss of scopeSpans) {
      if (Array.isArray(ss?.scope?.attributes)) {
        ss.scope!.attributes = ss.scope!.attributes.filter((a) => a?.key !== STATION_CLOUD_KEY);
      }
      if (!Array.isArray(ss?.spans)) continue;
      for (const sp of ss.spans) {
        if (!Array.isArray(sp?.attributes)) continue;
        sp.attributes = sp.attributes.filter((a) => a?.key !== STATION_CLOUD_KEY);
      }
    }
  }
}

/**
 * Enriches fresh client `mesh.connect` spans (ended within 60 s of cloud receive time, neither stale nor
 * future-skewed) with whether the target station currently holds an open cloud presence socket
 * (`stillfail.station_cloud`: `"online"` | `"offline"`). Queries only the sharded per-station DO (or Directory
 * when `DIRECTORY_SOCKETS=primary`), capped at 8 stations and a 1 s batch deadline, failing open on errors or
 * timeout so trace ingest never stalls or fails.
 */
async function withStationCloud(env: Env, resources: Resources): Promise<void> {
  const now = clock.now();
  const targets: { span: OtlpSpan; station: string }[] = [];
  const unique = new Set<string>();
  for (const r of resources) {
    const scopeSpans = (r as { scopeSpans?: { spans?: OtlpSpan[] }[] }).scopeSpans;
    if (!Array.isArray(scopeSpans)) continue;
    for (const ss of scopeSpans) {
      if (!Array.isArray(ss?.spans)) continue;
      for (const sp of ss.spans) {
        if (sp?.name !== "mesh.connect" || !Array.isArray(sp.attributes)) continue;
        const endMs = parseUnixNanoMs(sp.endTimeUnixNano);
        if (endMs === null || now - endMs > STATION_CLOUD_MAX_AGE_MS || endMs - now > STATION_CLOUD_MAX_FUTURE_MS) continue;
        const sid = sp.attributes.find((a) => a?.key === "stillfail.station")?.value?.stringValue ?? "";
        if (!validKeyHex(sid)) continue;
        if (!unique.has(sid) && unique.size >= STATION_CLOUD_MAX_LOOKUPS) continue;
        unique.add(sid);
        targets.push({ span: sp, station: sid });
      }
    }
  }
  if (unique.size === 0) return;
  const primary = sockets.where(env) === "primary";
  const states = new Map<string, "online" | "offline">();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const lookup = Promise.all(
    [...unique].map(async (sid) => {
      try {
        const up = primary
          ? await env.DIRECTORY.getByName("primary").isStationOnline(sid)
          : await env.STATIONS.getByName(sid).isOnline();
        states.set(sid, up ? "online" : "offline");
      } catch {
        // fail-open: omit `stillfail.station_cloud` rather than failing trace ingest
      }
    }),
  );
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, STATION_CLOUD_TIMEOUT_MS); // timer: cap server-side station_cloud DO lookups for one trace batch at 1 s
  });
  try {
    await Promise.race([lookup, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  for (const { span, station } of targets) {
    const state = states.get(station);
    if (state !== undefined) {
      span.attributes!.push({ key: STATION_CLOUD_KEY, value: { stringValue: state } });
    }
  }
}

/**
 * The network a batch was sent from, as Cloudflare saw it (its `cf`): the carrier (its AS number and name) and where,
 * to the province and city, never the address. Put on every resource of a batch of spans, so a device's ways through
 * the relays (`mesh.speed`, `mesh.connect`, `mesh.route`) are compared network by network: 湖南移动 through Shenzhen and
 * through Hong Kong. What the sender said of these itself is not kept. A device behind a VPN shows
 * the VPN's network: its spans say the network its telemetry left by, which its ways to stations need not have taken.
 */
export function networkOf(cf: unknown): { key: string; value: { stringValue: string } | { intValue: string } }[] {
  if (!cf || typeof cf !== "object") return [];
  const c = cf as Record<string, unknown>;
  const text = (key: string, v: unknown) => (typeof v === "string" && v.length > 0 ? [{ key, value: { stringValue: v.slice(0, 120) } }] : []);
  return [
    ...(Number.isSafeInteger(c.asn) ? [{ key: "stillfail.net.asn", value: { intValue: String(c.asn) } }] : []),
    ...text("stillfail.net.org", c.asOrganization),
    ...text("stillfail.net.country", c.country),
    ...text("stillfail.net.region", c.region),
    ...text("stillfail.net.city", c.city),
  ];
}

/**
 * POST /v1/telemetry/logs: a batch of a station's log lines (OTLP JSON logs, scrubbed by the station:
 * station/src/ops/log-export.ts), signed by the station as its spans are, passed on to Google Cloud.
 */
export async function receiveLogs(request: Request, env: Env): Promise<Response> {
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return reply({ error: "invalid_request" }, 400);
  let body: string;
  try {
    body = await readText(request, MAX_BYTES);
  } catch {
    return reply({ error: "too_large" }, 413);
  }
  let station: string | null;
  try {
    station = await stationSender(request, env, body);
  } catch (error) {
    return telemetryUnreached("station", error);
  }
  if (!station) return reply({ error: "invalid_session" }, 401);
  if (!(await consumeTelemetryLimit(env, `station:${station}`))) return reply({ error: "rate_limited" }, 429, { "retry-after": "60" });
  let records = 0;
  let value: { resourceLogs?: { resource?: { attributes?: unknown[] }; scopeLogs?: { logRecords?: unknown[] }[] }[] };
  try {
    const parsed: unknown = JSON.parse(body);
    if (!isPlainObject(parsed)) throw new Error("shape");
    records = countOtlpItems(parsed.resourceLogs, "scopeLogs", "logRecords");
    value = parsed as { resourceLogs?: { resource?: { attributes?: unknown[] }; scopeLogs?: { logRecords?: unknown[] }[] }[] };
  } catch {
    return reply({ error: "invalid_request" }, 400);
  }
  if (records > MAX_SPANS) return reply({ error: "too_large" }, 413);
  if (!env.GCP_TELEMETRY) return reply({ error: "telemetry_not_configured" }, 503);
  // The station's network too: which carrier and province a station is reached through decides how its ways do.
  withNetwork(request, value.resourceLogs!);
  return (await toGoogle(env, "logs", value)) ? reply({ ok: true }, 202) : reply({ error: "telemetry_unavailable" }, 502);
}

/**
 * What a relay did in a minute (relay-load.ts), as a log line of `stillfail-relay` in Cloud Logging, its fields `log.<name>` as a
 * station's lines' are: so a device's slow way through a relay is seen beside the relay's own count of that minute (how
 * many it held, what it passed on and dropped). Dropped if that fails, as spans are.
 */
export async function relayToTelemetry(env: Env, url: string, minute: object | null, lines: { what: string; fields: object }[] = []): Promise<void> {
  if (!env.GCP_TELEMETRY || (minute === null && lines.length === 0)) return;
  const attribute = (key: string, value: unknown) => ({ key, value: typeof value === "number" && Number.isSafeInteger(value) ? { intValue: String(value) } : typeof value === "number" ? { doubleValue: value } : typeof value === "boolean" ? { boolValue: value } : { stringValue: String(value) } });
  const host = new URL(url).host;
  const at = (BigInt(clock.now()) * 1_000_000n).toString();
  const record = (what: string, fields: object) => ({
    timeUnixNano: at,
    severityNumber: 9,
    severityText: "info",
    body: { stringValue: what },
    attributes: [attribute("log.target", "relay"), ...Object.entries(fields).map(([k, v]) => attribute(`log.${k}`, v))],
  });
  // Lines beside the minute: each client connection that sent in it (`relay conn`, relay-metrics.ts relayConns), what
  // probes in China's networks found of it (`relay probe`, probes.ts).
  const records = [...(minute !== null ? [record("relay minute", minute)] : []), ...lines.map((l) => record(l.what, l.fields))];
  const value = { resourceLogs: [{ resource: { attributes: [attribute("service.name", "stillfail-relay"), attribute("stillfail.relay", host)] }, scopeLogs: [{ scope: { name: "stillfail-cloud" }, logRecords: records }] }] };
  await toGoogle(env, "logs", value).catch(() => false);
}

const SEVERITY = { INFO: 9, WARN: 13, ERROR: 17 } as const;

/**
 * A line of still.fail cloud's own (`stillfail-cloud` in Cloud Logging, its fields `log.<name>` as a station's lines'
 * are): a call it failed (5xx, or a throw), a scheduled task that failed, a push service refusing, how a station's
 * install gets on (`src/pairing.ts`: its workspace's id with it). Else only what is about the Worker (a route with its ids
 * as `:id`, a status, an error's text); never a person's token, device or address.
 * Dropped if that fails, as spans are: it never throws.
 */
export async function cloudLogToTelemetry(env: Env, level: keyof typeof SEVERITY, target: string, message: string, fields: Record<string, string | number | boolean | undefined> = {}): Promise<void> {
  if (!env.GCP_TELEMETRY) return;
  const attribute = (key: string, value: string | number | boolean) => ({ key, value: typeof value === "number" && Number.isSafeInteger(value) ? { intValue: String(value) } : typeof value === "number" ? { doubleValue: value } : typeof value === "boolean" ? { boolValue: value } : { stringValue: value.slice(0, 500) } });
  const record = {
    timeUnixNano: (BigInt(clock.now()) * 1_000_000n).toString(),
    severityNumber: SEVERITY[level],
    severityText: level,
    body: { stringValue: message.slice(0, 500) },
    attributes: [attribute("log.target", target), ...Object.entries(fields).flatMap(([k, v]) => (v === undefined ? [] : [attribute(`log.${k}`, v)]))],
  };
  const value = { resourceLogs: [{ resource: { attributes: [attribute("service.name", "stillfail-cloud")] }, scopeLogs: [{ scope: { name: "stillfail-cloud" }, logRecords: [record] }] }] };
  await toGoogle(env, "logs", value).catch(() => false);
}

/** An error's text for a log line: its message (no stack), short. */
export const errorMessage = (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 300);

type AttributeValue = string | number | boolean;
const otlpAttribute = (key: string, value: AttributeValue) => ({ key, value: typeof value === "number" && Number.isSafeInteger(value) ? { intValue: String(value) } : typeof value === "number" ? { doubleValue: value } : typeof value === "boolean" ? { boolValue: value } : { stringValue: value } });
const nanos = (ms: number) => (BigInt(Math.round(ms)) * 1_000_000n).toString();

/** A span of still.fail cloud's own sent to Google Cloud, named after the Worker (stillfail-cloud) as the queries know it; dropped if that fails. */
async function sendSpan(env: Env, span: object): Promise<void> {
  const value = { resourceSpans: [{ resource: { attributes: [otlpAttribute("service.name", "stillfail-cloud")] }, scopeSpans: [{ scope: { name: "stillfail-cloud" }, spans: [span] }] }] };
  await toGoogle(env, "traces", value).catch(() => false);
}

/**
 * The span of a /v1/* call made in a recorded trace, sent to Google Cloud (dropped if that fails). `response` is null
 * for a call that threw before it was answered: failed, with no status or size.
 */
export async function recordCall(env: Env, parent: TraceParent, request: Request, response: Response | null, startMs: number, endMs: number, notes: SpanNotes = {}): Promise<void> {
  if (!env.GCP_TELEMETRY) return;
  const path = route(new URL(request.url).pathname);
  const size = Number(response?.headers.get("content-length") ?? NaN);
  await sendSpan(env, {
    traceId: parent.trace,
    spanId: hex(crypto.getRandomValues(new Uint8Array(8))),
    parentSpanId: parent.span,
    name: `${request.method} ${path}`,
    kind: 2,
    startTimeUnixNano: nanos(startMs),
    endTimeUnixNano: nanos(endMs),
    attributes: [
      otlpAttribute("http.request.method", request.method),
      otlpAttribute("url.path", path),
      ...(response ? [otlpAttribute("http.response.status_code", response.status)] : []),
      ...(Number.isFinite(size) ? [otlpAttribute("http.response.body.size", size)] : []),
      ...Object.entries(notes).map(([key, value]) => otlpAttribute(key, value)),
    ],
    status: { code: !response || response.status >= 500 ? 2 : 1 },
  });
}

/**
 * A span of still.fail cloud's that starts a trace of its own (no parent: Cloud Trace lists it as `root:<name>`): a
 * scheduled task, or a call nobody traced that was slow, refused for its rate or failed (index.ts). `kind` is OTLP's
 * (1 internal, 2 server). Only what is about the Worker goes in `attributes`, as in its log lines.
 */
export async function recordRootSpan(env: Env, name: string, startMs: number, endMs: number, attributes: Record<string, AttributeValue>, failed: boolean, kind: 1 | 2 = 1): Promise<void> {
  if (!env.GCP_TELEMETRY) return;
  await sendSpan(env, {
    traceId: hex(crypto.getRandomValues(new Uint8Array(16))),
    spanId: hex(crypto.getRandomValues(new Uint8Array(8))),
    name,
    kind,
    startTimeUnixNano: nanos(startMs),
    endTimeUnixNano: nanos(endMs),
    attributes: Object.entries(attributes).map(([key, value]) => otlpAttribute(key, value)),
    status: { code: failed ? 2 : 1 },
  });
}
