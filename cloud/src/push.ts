// Push notifications: devices register where they can be pushed to (a browser's Web Push
// subscription, the Android app's FCM token, the iOS app's APNs token) with the signed-in account and session; a station sends the notices of
// its chats, signed with its key, naming who they are for by email; still.fail cloud makes each one's text and pushes it
// to the devices of those people who are members of the station's workspace (the one the notices say, for a station in
// several), each device once. A device its push
// service says is gone is dropped (with every account); any other failure is logged and forgotten (the person hears of
// it the next time a client runs).
import { HEALTHY_SAMPLE_RATE, pushSampling } from "./push-sampling.ts";
import { clock, readJson, readText, reply } from "./auth";
import type { PushDevice, PushRegistration } from "./directory";
import type { Env } from "./env";
import { APNS_MAX_BYTES, apnsActivity, apnsAlertJson, apnsKeys, apnsPushAny } from "./apns";
import { activityTag, liveRegistration, type LiveChange, type LivePush } from "./liveActivity";
import { fcmPushAny, serviceAccounts } from "./fcm";
import { isLang, langOf, requestLang, type Lang } from "./i18n.ts";
import { productOf } from "../../client/i18n/brand.ts";
import { pushNoticeCode } from "./pushCode.ts";
import { supersededBy } from "./pushProduct.ts";
import { chatTag, kindsOk, line, noticeBodyFor, shown, showsOf, type Shows } from "./noticeText";
import type { ActivePresence } from "./account";
import { cloudLogToTelemetry, noted, recordRootSpan, stationSender } from "./tracing";
import { errorText, validAuthSecret, validPoint, webPush, type Outcome, type PushFailure, type Vapid } from "./webpush";

const MAX_BYTES = 256 * 1024;
/** Notices one request may carry, people one notice may name, and pushes one request may make in all. */
const MAX_NOTICES = 50;
const MAX_TO = 20;
const MAX_PUSHES = 200;
/** Chats a station may say were read on another device in one request (`dismiss`). */
const MAX_DISMISS = 50;
/** How long a notify waits for each person's devices in use (`activePresence`) before pushing as if none were. */
const PRESENCE_WAIT_MS = 800;

export const pushTrace = { sample: () => Math.random() < HEALTHY_SAMPLE_RATE };

function vapid(env: Env): Vapid | null {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return null;
  return { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject: env.VAPID_SUBJECT || env.PUBLIC_ORIGIN };
}

/** GET /v1/push/key: the VAPID public key a browser subscribes with; 404 without one. */
export function pushKey(env: Env): Response {
  const keys = vapid(env);
  return keys ? reply({ vapid: keys.publicKey }) : reply({ error: "push_not_configured" }, 404);
}

/** A push subscription's endpoint: an https URL of its push service. */
function validEndpoint(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}
const validToken = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_:.-]{1,4096}$/.test(value);
/** An APNs device token: hex (32 bytes today; Apple says it may grow). */
const validApnsToken = (value: unknown): value is string => typeof value === "string" && /^[0-9a-fA-F]{64,200}$/.test(value);
/** Browsers give base64url keys, some with padding. */
const unpadded = (value: unknown) => (typeof value === "string" ? value.replace(/=+$/, "") : value);

function pushOrder(value: unknown) {
  if (!value || typeof value !== "object") return null;
  const { run, off } = value as Record<string, unknown>;
  return typeof run === "string" && /^[a-f0-9]{24}$/.test(run) && typeof off === "number" && Number.isSafeInteger(off) && off > 0
    ? { run, off } : null;
}

/** POST /v1/push and DELETE /v1/push, for a signed-in account's session. */
export async function registration(request: Request, env: Env, sub: string, sid: string): Promise<Response> {
  let input: Record<string, unknown>;
  try {
    // Up to eight followed chats can each have 32 hashed agent keys.
    input = await readJson(request, 32 * 1024);
  } catch {
    return reply({ error: "invalid_request" }, 400);
  }
  const dir = env.DIRECTORY.getByName("primary");
  const order = pushOrder(input.pushOrder);
  if (request.method === "DELETE") {
    if (validEndpoint(input.endpoint)) await dir.unregisterPush(sub, { endpoint: input.endpoint }, order);
    else if (input.kind !== "fcm" && validApnsToken(input.token)) await dir.unregisterPush(sub, { token: input.token.toLowerCase() }, order);
    else if (validToken(input.token)) await dir.unregisterPush(sub, { token: input.token }, order);
    else return reply({ error: "invalid_request" }, 400);
    return new Response(null, { status: 204 });
  }
  if (input.kind === "language") {
    const kind = input.channel;
    let address: string;
    if (kind === "web" && validEndpoint(input.endpoint)) address = input.endpoint;
    else if (kind === "fcm" && validToken(input.token)) address = input.token;
    else if (kind === "apns" && validApnsToken(input.token)) address = input.token.toLowerCase();
    else return reply({ error: "invalid_request" }, 400);
    const { id, ticket, from, lang } = input;
    try {
      if (id === undefined && ticket === undefined && lang === undefined && from === undefined) {
        return reply(await dir.pushLanguage(sub, sid, kind, address));
      }
      if (typeof id !== "string" || typeof ticket !== "string" || !ticket || typeof from !== "string" || !isLang(lang)) {
        return reply({ error: "invalid_request" }, 400);
      }
      const updated = await dir.pushLanguage(sub, sid, kind, address, { id, ticket, from, lang });
      if (!updated) return reply({ error: "push_changed" }, 409);
      if (updated === "ticket_changed") return reply({ error: "push_ticket_changed" }, 409);
      return "ticket" in updated ? reply(updated) : new Response(null, { status: 204 });
    } catch (error) {
      // The previous Directory can still be serving requests while the Worker rolls out.
      if (error instanceof Error && (error instanceof TypeError || error.name === "TypeError") &&
          (error.message.includes('does not implement the method "pushLanguage"') || error.message.includes("pushLanguage is not a function"))) {
        return reply({ error: "push_unavailable" }, 503);
      }
      throw error;
    }
  }
  if (input.kind === "liveactivity") {
    const now = clock.now();
    const reg = liveRegistration(input, now);
    if (!reg) return reply({ error: "invalid_request" }, 400);
    const keys = apnsKeys(env.APNS_KEY, env.APNS_KEY_MORE);
    if (!keys.some((k) => k.topic === reg.app)) {
      return reply({ error: "push_not_configured" }, 503);
    }
    const pushes = await dir.registerActivity(sub, sid, reg, now);
    if (!pushes) return reply({ error: "forbidden" }, 403);
    await sendActivityPushes(keys, dir, pushes);
    return new Response(null, { status: 204 });
  }
  let device: PushDevice;
  if (input.kind === "web") {
    const keys = (input.keys ?? {}) as Record<string, unknown>;
    const p256dh = unpadded(keys.p256dh), auth = unpadded(keys.auth);
    if (!validEndpoint(input.endpoint) || !validPoint(p256dh) || !validAuthSecret(auth)) return reply({ error: "invalid_request" }, 400);
    if (!vapid(env)) return reply({ error: "push_not_configured" }, 503);
    device = { kind: "web", endpoint: input.endpoint, p256dh, auth };
  } else if (input.kind === "fcm") {
    if (!validToken(input.token)) return reply({ error: "invalid_request" }, 400);
    device = { kind: "fcm", token: input.token };
  } else if (input.kind === "apns") {
    if (!validApnsToken(input.token) || (input.sandbox !== undefined && typeof input.sandbox !== "boolean")) return reply({ error: "invalid_request" }, 400);
    device = { kind: "apns", token: input.token.toLowerCase(), sandbox: input.sandbox === true };
  } else {
    return reply({ error: "invalid_request" }, 400);
  }
  // A device that turned its preview off and sends kinds that are no object: refused, not taken for an older app's (which
  // shows what was said in full).
  if (input.preview === false && input.kinds !== undefined && !kindsOk(input.kinds)) return reply({ error: "invalid_request" }, 400);
  // The language its notifications are said in: the one the client says, else its request's.
  const lang = typeof input.lang === "string" && input.lang ? langOf(input.lang) : requestLang(request);
  // What it shows of notices (its kinds, whether what was said), as its settings say: none said, all in full.
  // Which product's app it is: the one whose origin it asked on (a guest's: guests.ts `asOrigin`).
  await dir.registerPush(sub, sid, device, lang, showsOf(input), productOf(env.PUBLIC_ORIGIN).id, order);
  return new Response(null, { status: 204 });
}

interface Notice {
  to: string[];
  audience?: "managers";
  requestKind?: "approval" | "reply";
  kind: string;
  session: string;
  title: string;
  by?: string;
  text: string;
  /**
   * The station's own words as a code (`failed`/`block` kinds only), canonical JSON, forwarded as it is to the devices that
   * show what was said (`withCode`). Lives within the request: never stored in an object, sent on an event or logged.
   */
  noticeCode?: string;
  at: number;
  /** The message it is about (its number in the chat), which a notification opens the chat at; older stations give none. */
  seq?: number;
  /** Optional per-session monotonic turn order for Live Activity ordering; older stations omit it. */
  turnOrder?: number;
}

/**
 * The most bytes of a push's data FCM (4096) and Web Push (4096 less its encryption) take, with room to spare. APNs has
 * none: what it takes is measured on the body itself (`apnsAlertJson`), which is all that is sent.
 */
const CODE_BUDGET = { fcm: 3800, web: 3900 } as const;

/**
 * What a device is sent besides `said`: the notice's code and the device's language, for it to say the station's words in
 * it. Only to a device that shows what was said, and only where it all fits (APNs: its whole alert body within 4096 bytes):
 * else `said` as it is, the text the cloud made of it (never cut).
 */
function withCode(said: Record<string, string>, n: Notice, device: PushRegistration): Record<string, string> {
  if (n.noticeCode === undefined || (device.shows && !device.shows.preview)) return said;
  const out = { ...said, noticeCode: n.noticeCode, lang: device.lang };
  const bytes = (text: string) => new TextEncoder().encode(text).length;
  if (device.kind === "apns") return bytes(apnsAlertJson(out)) <= APNS_MAX_BYTES ? out : said;
  return bytes(JSON.stringify(out)) <= CODE_BUDGET[device.kind] ? out : said;
}

/** A notice as a station sends it, or null for one that is not (it is skipped). Kinds it does not know read as `done`. */
function notice(value: unknown): Notice | null {
  if (!value || typeof value !== "object") return null;
  const n = value as Record<string, unknown>;
  const to = Array.isArray(n.to) ? n.to.filter((e): e is string => typeof e === "string" && e.includes("@") && e.length <= 320).slice(0, MAX_TO) : [];
  const audience = n.audience === "managers" ? "managers" : undefined;
  if ((!to.length && audience !== "managers") || typeof n.kind !== "string" || !/^[a-z_]{1,32}$/.test(n.kind)) return null;
  const allowEmptySession = audience === "managers" && n.kind === "billed";
  if (typeof n.session !== "string" || (!allowEmptySession && !n.session) || n.session.length > 512) return null;
  if (typeof n.text !== "string" || (n.title !== undefined && typeof n.title !== "string") || (n.by !== undefined && n.by !== null && typeof n.by !== "string")) return null;
  const at = typeof n.at === "number" && Number.isFinite(n.at) ? Math.floor(n.at) : clock.now();
  const seq = typeof n.seq === "number" && Number.isSafeInteger(n.seq) && n.seq >= 0 ? n.seq : undefined;
  const turnOrder = typeof n.turnOrder === "number" && Number.isSafeInteger(n.turnOrder) && n.turnOrder > 0 ? n.turnOrder : undefined;
  const requestKind = n.requestKind === "approval" || n.requestKind === "reply" ? n.requestKind : undefined;
  // (a code not of the shape a push carries is none: the notice goes on with its text, as one from before codes did)
  const noticeCode = n.kind === "block" || n.kind === "failed" ? pushNoticeCode(n.noticeCode) : undefined;
  return { to, ...(audience ? { audience } : {}), requestKind, kind: n.kind, session: n.session, title: (n.title as string | undefined) ?? "", by: (n.by as string | null | undefined) || undefined, text: n.text, ...(noticeCode === undefined ? {} : { noticeCode }), at, seq, ...(turnOrder === undefined ? {} : { turnOrder }) };
}

/** A chat read, archived or put aside on one device: its notifications taken off the others (`dismiss`). */
interface Dismiss {
  resumed?: boolean;
  to: string[];
  session: string;
  at: number;
  turnOrder?: number;
}

function dismissal(value: unknown): Dismiss | null {
  if (!value || typeof value !== "object") return null;
  const d = value as Record<string, unknown>;
  const to = Array.isArray(d.to) ? d.to.filter((e): e is string => typeof e === "string" && e.includes("@") && e.length <= 320).slice(0, MAX_TO) : [];
  if (!to.length || typeof d.session !== "string" || !d.session || d.session.length > 512) return null;
  const at = typeof d.at === "number" && Number.isFinite(d.at) ? Math.floor(d.at) : clock.now();
  const turnOrder = typeof d.turnOrder === "number" && Number.isSafeInteger(d.turnOrder) && d.turnOrder > 0 ? d.turnOrder : undefined;
  return { to, session: d.session, at, resumed: d.resumed === true, ...(turnOrder === undefined ? {} : { turnOrder }) };
}

/** A silent Live Activity phase update that sends no alert notification or alert dismissal (`activities`). */
interface ActivityUpdate {
  to: string[];
  session: string;
  phase: "done" | "failed" | "running";
  at: number;
  turnOrder?: number;
}

function activityUpdate(value: unknown): ActivityUpdate | null {
  if (!value || typeof value !== "object") return null;
  const a = value as Record<string, unknown>;
  const to = Array.isArray(a.to) ? a.to.filter((e): e is string => typeof e === "string" && e.includes("@") && e.length <= 320).slice(0, MAX_TO) : [];
  if (!to.length || typeof a.session !== "string" || !a.session || a.session.length > 512) return null;
  if (a.phase !== "done" && a.phase !== "failed" && a.phase !== "running") return null;
  const at = typeof a.at === "number" && Number.isFinite(a.at) ? Math.floor(a.at) : clock.now();
  const turnOrder = typeof a.turnOrder === "number" && Number.isSafeInteger(a.turnOrder) && a.turnOrder > 0 ? a.turnOrder : undefined;
  return { to, session: a.session, phase: a.phase, at, ...(turnOrder === undefined ? {} : { turnOrder }) };
}

/**
 * Whether a push to `device` waits because its person is at another of their devices (`active`, what each account's
 * `Account` says of its desktop and web apps in front): in the chat it is about, every kind; anywhere else in the app,
 * all but `approve` (a safe-mode request still reaches the phone). A device's own presence never quiets it, and a
 * device that turned it off (`suppressWhenActive: false`) always hears.
 */
export function quieted(shows: Shows | null, kind: string, chat: string, active: readonly ActivePresence[] | undefined, own: string | undefined): boolean {
  if (shows && shows.suppressWhenActive === false) return false;
  if (!active?.length) return false;
  for (const a of active) {
    if (a.sid === own || (a.app !== "desktop" && a.app !== "web")) continue;
    if (a.chat === chat) return true;
    if (kind !== "approve") return true;
  }
  return false;
}

/** Whether `shows` asks for nothing pushed now (临时免打扰). */
export function resting(shows: Shows | null, now: number): boolean {
  return !!shows && shows.dndUntil > 0 && now < shows.dndUntil;
}

/** Each of `subs`' devices in use, asked of their accounts at once; one not answering within PRESENCE_WAIT_MS, or failing, as none (fail-open). */
async function presenceOf(env: Env, subs: Iterable<string>): Promise<{ map: Map<string, ActivePresence[]>; timedOut: boolean }> {
  const out = new Map<string, ActivePresence[]>();
  const asked = [...new Set(subs)].slice(0, MAX_TO * MAX_NOTICES);
  if (!asked.length) return { map: out, timedOut: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const deadline = new Promise<void>((done) => (timer = setTimeout(() => { // timer: a deadline, so an account object slow to answer never holds a notification back
    timedOut = true;
    done();
  }, PRESENCE_WAIT_MS)));
  const each = asked.map((sub) =>
    Promise.resolve()
      .then(() => env.ACCOUNTS.getByName(sub).activePresence())
      .then((list) => void out.set(sub, list as ActivePresence[]), () => undefined),
  );
  await Promise.race([Promise.all(each), deadline]);
  if (timer !== undefined) clearTimeout(timer);
  return { map: new Map(out), timedOut };
}

/** POST /v1/stations/notify `{ notices, workspace?, dismiss? }`: a station's notices, pushed to the members they name → `{ sent }`. */
export async function stationNotify(request: Request, env: Env, ctx?: Pick<ExecutionContext, "waitUntil">): Promise<Response> {
  const notifyStarted = clock.now();
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return reply({ error: "invalid_request" }, 400);
  let body: string;
  try {
    body = await readText(request, MAX_BYTES);
  } catch (error) {
    return error instanceof Error && error.message === "body_too_large"
      ? reply({ error: "too_large" }, 413)
      : reply({ error: "invalid_request" }, 400);
  }
  const station = await stationSender(request, env, body, "station-notify-v1");
  if (!station) return reply({ error: "invalid_signature" }, 401);
  let notices: Notice[];
  let dismiss: Dismiss[] = [];
  let activityUpdates: ActivityUpdate[] = [];
  let workspace: string | null = null;
  try {
    const value = JSON.parse(body) as { notices?: unknown; workspace?: unknown; dismiss?: unknown; activities?: unknown };
    if (!Array.isArray(value.notices)) throw new Error("shape");
    notices = value.notices.slice(0, MAX_NOTICES).map(notice).filter((n): n is Notice => n !== null);
    // (apart from `notices`, so a cloud or Comma from before reads none of it as a notice to show)
    if (Array.isArray(value.dismiss)) dismiss = value.dismiss.slice(0, MAX_DISMISS).map(dismissal).filter((d): d is Dismiss => d !== null);
    if (Array.isArray(value.activities)) activityUpdates = value.activities.slice(0, MAX_DISMISS).map(activityUpdate).filter((a): a is ActivityUpdate => a !== null);
    // The workspace whose chats they are (a station in several says; its home if it says none).
    if (value.workspace !== undefined && value.workspace !== null) {
      if (typeof value.workspace !== "string" || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(value.workspace)) throw new Error("shape");
      workspace = value.workspace;
    }
  } catch {
    return reply({ error: "invalid_request" }, 400);
  }
  const dir = env.DIRECTORY.getByName("primary");
  const includeManagers = notices.some((n) => n.audience === "managers");
  const targetsStarted = clock.now();
  const targets = await dir.pushTargets(station, [...notices.flatMap((n) => n.to), ...dismiss.flatMap((d) => d.to)], workspace, includeManagers);
  const targetsMs = Math.max(0, clock.now() - targetsStarted);
  // Enrolled (stationSender says so), but not in the workspace it named.
  if (!targets) return workspace ? reply({ error: "not_in_workspace" }, 403) : reply({ error: "invalid_signature" }, 401);
  const sends: Send[] = [];
  const now = clock.now();
  // The people pushed to who may be at a desktop or the web now: asked only where a push might wait for it.
  const asking = new Set<string>();
  for (const n of notices) {
    // (as `quieted` is asked below: never of a managers' notice nor of one opening the accounts, a bill's)
    if (n.audience === "managers" || n.kind === "billed") continue;
    for (const email of n.to) {
      const key = email.toLowerCase();
      const list = n.kind !== "approve" ? (targets.normalDevices?.[key] ?? targets.devices[key]) : targets.devices[key];
      for (const device of list ?? []) if (device.sub && device.shows?.suppressWhenActive !== false) asking.add(device.sub);
    }
  }
  // A desktop in front can silence an alert. It must not freeze the user's Live Activity.
  const activities = updateActivities(env, station, targets.workspace, notices, dismiss, activityUpdates, now).catch(() => {
    console.warn("ActivityKit delivery failed");
  });
  const presenceStarted = clock.now();
  const { map: presence, timedOut: presenceTimedOut } = asking.size ? await presenceOf(env, asking) : { map: new Map<string, ActivePresence[]>(), timedOut: false };
  const presenceMs = asking.size ? Math.max(0, clock.now() - presenceStarted) : 0;
  const superseded = supersededBy(
    [
      ...Object.values(targets.devices).flat(),
      ...Object.values(targets.normalDevices ?? {}).flat(),
      ...(targets.managers ?? []),
      ...(targets.normalManagers ?? []),
    ],
    targets.moved,
  );
  let skippedSuperseded = 0;
  let skippedMuted = 0;
  let skippedResting = 0;
  let skippedQuieted = 0;
  for (const n of notices) {
    const base = `${targets.workspace}/${station}`;
    const groupTag = `${base}/${n.session}`;
    // In each device's language, saying what was said only where it shows that.
    const opensProfiles = n.kind === "billed" || (n.audience === "managers" && n.session.startsWith("profile:"));
    const payload = (lang: Lang, shows: Shows | null): Record<string, string> =>
      opensProfiles
        ? {
            type: "notice",
            kind: n.kind,
            title: line(n.title),
            body: noticeBodyFor(shows, n.kind, n.text, n.by, lang),
            tag: `${base}/${n.session || "billed"}`,
            url: `/w/${targets.workspace}/s/${station}/profiles`,
            workspace: targets.workspace,
            station,
            at: String(n.at),
          }
        : {
            type: "notice",
            kind: n.kind,
            title: line(n.title),
            body: noticeBodyFor(shows, n.kind, n.text, n.by, lang),
            tag: chatTag(groupTag, n.kind),
            groupTag,
            url: `/o/${base}/${encodeURIComponent(n.session)}${n.seq === undefined ? "" : `?message=${n.seq}`}`,
            workspace: targets.workspace,
            station,
            session: n.session,
            at: String(n.at),
            ...(n.seq === undefined ? {} : { seq: String(n.seq) }),
          };
    // A device signed in with several of the people named gets it once: an eligible account's delivery is never
    // overwritten by another account on the same device whose registration is superseded, muted, resting or quieted.
    type Skip = "superseded" | "muted" | "resting" | "quieted";
    const skipOf = (device: PushRegistration): Skip | null => {
      // (still.fail's app of someone whose monoid is told: before what either shows is asked)
      if (n.kind !== "approve" && superseded(device)) return "superseded";
      // (a kind it does not show, or of a workspace it turned off, is not sent)
      if (!shown(device.shows, n.kind, targets.workspace)) return "muted";
      // (临时免打扰: nothing pushed till it ends; the station and the apps keep the notice all the same)
      if (resting(device.shows, now)) return "resting";
      // (the person is at a desktop or the web: heard there, not on this device too)
      if (!opensProfiles && n.audience !== "managers" && quieted(device.shows, n.kind, groupTag, device.sub ? presence.get(device.sub) : undefined, device.sid)) {
        return "quieted";
      }
      return null;
    };
    const devices = new Map<string, { device: PushRegistration; skip: Skip | null }>();
    const addDevice = (device: PushRegistration) => {
      const key = device.kind === "web" ? `web ${device.endpoint}` : `${device.kind} ${device.token}`;
      const skip = skipOf(device);
      const prev = devices.get(key);
      // Prefer eligible registrations over suppressed ones (and non-superseded over superseded); break ties by newest ID.
      if (
        !prev ||
        (prev.skip !== null && (skip === null || (prev.skip === "superseded" && skip !== "superseded"))) ||
        (prev.skip === skip && device.id > prev.device.id)
      ) {
        devices.set(key, { device, skip });
      }
    };
    if (n.audience === "managers") {
      const list = n.kind !== "approve" ? (targets.normalManagers ?? targets.managers ?? []) : (targets.managers ?? []);
      for (const device of list) addDevice(device);
      if (n.kind !== "approve" && targets.normalManagers) {
        for (const device of targets.managers ?? []) if (superseded(device)) addDevice(device);
      }
    } else {
      for (const email of n.to) {
        const key = email.toLowerCase();
        const all = targets.devices[key] ?? [];
        const filtered = n.kind !== "approve" ? targets.normalDevices?.[key] : undefined;
        for (const device of filtered ?? all) addDevice(device);
        if (filtered) {
          for (const device of all) if (superseded(device)) addDevice(device);
        }
      }
    }
    for (const { device, skip } of devices.values()) {
      if (skip === "superseded") skippedSuperseded++;
      else if (skip === "muted") skippedMuted++;
      else if (skip === "resting") skippedResting++;
      else if (skip === "quieted") skippedQuieted++;
      // (made only for those pushed: a burst past MAX_PUSHES makes no more of them, as before)
      else sends.push({ device, said: () => withCode(payload(device.lang, device.shows), n, device) });
    }
  }
  // A chat read elsewhere: taken off each phone it was pushed to, silently (FCM data, APNs background); never a
  // browser's, whose pushes must each show something (`userVisibleOnly`). Union both the raw and coexistence-filtered
  // mobile target lists so backfilled Monoid devices also clear read notifications.
  for (const d of dismiss) {
    // A resumed turn updates the Live Activity only. A separate read clears alerts.
    if (d.resumed) continue;
    const groupTag = `${targets.workspace}/${station}/${d.session}`;
    const clearDevices = new Map<string, PushRegistration>();
    for (const email of d.to) {
      const key = email.toLowerCase();
      for (const device of [...(targets.devices[key] ?? []), ...(targets.normalDevices?.[key] ?? [])]) {
        if (device.kind === "web") continue;
        const deviceKey = `${device.kind} ${device.token}`;
        const existing = clearDevices.get(deviceKey);
        if (!existing || device.id > existing.id) clearDevices.set(deviceKey, device);
      }
    }
    for (const device of clearDevices.values()) {
      sends.push({
        device,
        silent: true,
        said: () => ({ type: "dismiss", tag: groupTag, urgentTag: chatTag(groupTag, "wait"), workspace: targets.workspace, station, session: d.session, seq: "dismiss", at: String(d.at) }),
      });
    }
  }
  const deliverStarted = clock.now();
  const [stats] = await Promise.all([deliver(env, dir, sends), activities]);
  const deliverMs = Math.max(0, clock.now() - deliverStarted);
  const notifyEnded = clock.now();
  const stationLagMs = notices.length > 0 ? Math.max(0, now - Math.min(...notices.map((n) => n.at))) : undefined;
  const noteAttrs: Record<string, number> = {
    "stillfail.push.notices": notices.length,
    "stillfail.push.dismiss": dismiss.length,
    "stillfail.push.targets_ms": targetsMs,
    "stillfail.push.presence_ms": presenceMs,
    "stillfail.push.deliver_ms": deliverMs,
    ...(stationLagMs !== undefined ? { "stillfail.push.station_lag_ms": stationLagMs } : {}),
    "stillfail.push.skipped_superseded": skippedSuperseded,
    "stillfail.push.skipped_muted": skippedMuted,
    "stillfail.push.skipped_resting": skippedResting,
    "stillfail.push.skipped_quieted": skippedQuieted,
    "stillfail.push.sent": stats.sent,
    "stillfail.push.failed": stats.failed,
    "stillfail.push.gone": stats.gone,
    "stillfail.push.apns_sent": stats.apnsSent,
    "stillfail.push.apns_failed": stats.apnsFailed,
    "stillfail.push.fcm_sent": stats.fcmSent,
    "stillfail.push.fcm_failed": stats.fcmFailed,
    "stillfail.push.web_sent": stats.webSent,
    "stillfail.push.web_failed": stats.webFailed,
  };
  const notifyMs = Math.max(0, notifyEnded - notifyStarted);
  const trace = notices.length || dismiss.length ? pushSampling(stats.failed, presenceTimedOut, notifyMs, pushTrace.sample) : null;
  if (trace) {
    const recorded = recordRootSpan(
      env,
      "cloud.push.notify",
      notifyStarted,
      notifyEnded,
      { ...noteAttrs, "stillfail.push.presence_timed_out": presenceTimedOut, ...trace.attributes },
      stats.failed > 0 && stats.sent === 0,
      2,
    );
    if (ctx) ctx.waitUntil(recorded);
    else await recorded;
  }
  return noted(reply({ sent: stats.sent }), { ...noteAttrs, ...trace?.notes });
}

async function updateActivities(env: Env, station: string, workspace: string, notices: Notice[], dismiss: Dismiss[], activities: ActivityUpdate[], now: number): Promise<void> {
  const keys = apnsKeys(env.APNS_KEY, env.APNS_KEY_MORE);
  if (!keys.length) return;
  const changes: LiveChange[] = [];
  for (const n of notices) {
    if (n.audience || !n.session || !n.to.length) continue;
    const phase = n.kind === "approve" ? "approval"
      : n.kind === "wait" || n.kind === "block" ? n.requestKind ?? "attention"
      : n.kind === "done" || n.kind === "failed" ? n.kind : null;
    if (phase) {
      changes.push({
        phase,
        tag: await activityTag(workspace, station, n.session),
        to: n.to,
        at: n.at,
        ...(n.turnOrder === undefined ? {} : { order: n.turnOrder }),
      });
    }
  }
  for (const d of dismiss) {
    // Seeing a request on another device doesn't mean it was answered. A new turn does.
    if (d.resumed) {
      changes.push({
        phase: "running",
        tag: await activityTag(workspace, station, d.session),
        to: d.to,
        at: d.at,
        ...(d.turnOrder === undefined ? {} : { order: d.turnOrder }),
      });
    }
  }
  for (const a of activities) {
    changes.push({
      phase: a.phase,
      tag: await activityTag(workspace, station, a.session),
      to: a.to,
      at: a.at,
      ...(a.turnOrder === undefined ? {} : { order: a.turnOrder }),
    });
  }
  if (!changes.length) return;
  const dir = env.DIRECTORY.getByName("primary");
  const updates = await dir.advanceActivities(station, workspace, changes, now);
  await sendActivityPushes(keys, dir, updates);
}

async function sendActivityPushes(
  keys: ReturnType<typeof apnsKeys>,
  dir: ReturnType<Env["DIRECTORY"]["getByName"]>,
  updates: LivePush[],
): Promise<void> {
  if (!updates.length) return;
  await Promise.all(updates.map(async (push) => {
    const key = keys.find((k) => k.topic === push.app);
    if (!key) return;
    const result = await apnsActivity(key, push).catch(() => "failed");
    if (result === "sent" && push.aps.event === "end" && push.sub && push.sid && push.group) {
      await dir.completeActivityEnd(push.sub, push.sid, push.group, push.aps.timestamp);
    } else if (result === "gone") {
      await dir.dropActivity(push.token);
    } else if (result === "failed") {
      console.warn("ActivityKit push failed");
    }
  }));
}

/** A device to push to and what it is told, made as it is pushed (in its language); `silent` a dismissal no one sees. */
type Send = { device: PushRegistration; said: () => Record<string, string>; silent?: boolean };

interface DeliverStats {
  sent: number;
  failed: number;
  gone: number;
  apnsSent: number;
  apnsFailed: number;
  fcmSent: number;
  fcmFailed: number;
  webSent: number;
  webFailed: number;
}

/**
 * Pushes each of `sends` (a device and what it is told, made in its language), MAX_PUSHES at most: the services'
 * failures logged once each, a device its service says is gone dropped, the credentials that took an app's token kept
 * to be tried first. Returns per-provider outcome counts.
 */
async function deliver(env: Env, dir: ReturnType<Env["DIRECTORY"]["getByName"]>, sends: Send[]): Promise<DeliverStats> {
  const keys = vapid(env);
  const fcm = serviceAccounts(env.FCM_SERVICE_ACCOUNT, env.FCM_SERVICE_ACCOUNT_MORE);
  const apns = apnsKeys(env.APNS_KEY, env.APNS_KEY_MORE);
  const pushes: Promise<{ device: PushRegistration; outcome: Outcome; app?: string }>[] = [];
  // (the push services' failures worth the operator's eye, by service and status or error: one line each, PushFailure)
  const failures = new Map<string, { provider: string; failure: PushFailure; count: number }>();
  const failedBy = (provider: string) => (failure: PushFailure) => {
    const key = `${provider} ${failure.status ?? ""} ${failure.error ?? ""}`;
    const was = failures.get(key);
    if (was) was.count++;
    else failures.set(key, { provider, failure, count: 1 });
  };
  for (const { device, said: make, silent } of sends) {
    if (pushes.length >= MAX_PUSHES) break;
    const said = make();
    if (silent && device.kind === "web") continue;
    // (an app's push: by whichever of its product's credentials takes its token, the one that took it last first)
    const push: Promise<{ outcome: Outcome; app?: string }> | null =
      device.kind === "web" ? (keys ? webPush(keys, device, JSON.stringify(said), said.tag!, undefined, failedBy("webpush")).then((outcome) => ({ outcome })) : null)
      : device.kind === "apns" ? (apns.length ? apnsPushAny(apns, device.token, device.sandbox, device.app, said, failedBy("apns"), silent) : null)
      : fcm.length ? fcmPushAny(fcm, device.token, device.app, said, failedBy("fcm"), silent) : null;
    if (!push) continue;
    pushes.push(push.then(({ outcome, app }) => ({ device, outcome, app }), (error) => {
      console.warn(`push: ${error}`);
      failedBy(device.kind === "web" ? "webpush" : device.kind)({ error: errorText(error) });
      return { device, outcome: "failed" as const };
    }));
  }
  const results = await Promise.all(pushes);
  await Promise.all([...failures.values()].map(({ provider, failure, count }) =>
    cloudLogToTelemetry(env, "WARN", "push", "push delivery failed", { provider, status: failure.status, error: failure.error, count })));
  const goneByKey = new Map<string, PushRegistration>();
  for (const r of results) if (r.outcome === "gone") {
    const key = r.device.kind === "web" ? `web ${r.device.endpoint}` : r.device.kind === "apns" ? `apns ${r.device.sandbox ? 1 : 0} ${r.device.token}` : `fcm ${r.device.token}`;
    goneByKey.set(key, r.device);
  }
  if (goneByKey.size) {
    await dir.dropPush([...goneByKey.values()]).catch((error) => {
      console.warn(`push: dropPush failed: ${errorText(error)}`);
    });
  }
  // What took each app's registration, where it is not the one kept: tried first next time.
  // Also update every peer row recorded at send time for the same (token, kind, sandbox).
  const took = new Map<string, { id: string; token: string; app: string; kind: "fcm" | "apns"; sandbox?: boolean }>();
  for (const r of results) {
    if (!r.app || r.device.kind === "web") continue;
    const peers = r.device.sameToken ?? [{ id: r.device.id, app: r.device.app }];
    for (const peer of peers) {
      if (peer.app === r.app) continue;
      took.set(peer.id, {
        id: peer.id,
        token: r.device.token,
        app: r.app,
        kind: r.device.kind,
        ...(r.device.kind === "apns" ? { sandbox: r.device.sandbox } : {}),
      });
    }
  }
  if (took.size) {
    await dir.pushApps([...took.values()]).catch((error) => {
      console.warn(`push: pushApps failed: ${errorText(error)}`);
    });
  }
  const stats: DeliverStats = { sent: 0, failed: 0, gone: 0, apnsSent: 0, apnsFailed: 0, fcmSent: 0, fcmFailed: 0, webSent: 0, webFailed: 0 };
  for (const r of results) {
    if (r.outcome === "sent") {
      stats.sent++;
      if (r.device.kind === "apns") stats.apnsSent++;
      else if (r.device.kind === "fcm") stats.fcmSent++;
      else stats.webSent++;
    } else if (r.outcome === "gone") {
      stats.gone++;
    } else {
      stats.failed++;
      if (r.device.kind === "apns") stats.apnsFailed++;
      else if (r.device.kind === "fcm") stats.fcmFailed++;
      else stats.webFailed++;
    }
  }
  return stats;
}

/**
 * A safe-mode newcomer's device waiting to be let in (`cloud.notice.approveAsk`, to the workspace's owners and admins),
 * or an owner or admin there to let it in now (`cloud.notice.approveReady`, to the newcomer): pushed to `devices`, each
 * in its language, opening 设置 › 安全 of the workspace (`/w/<workspace>/security`). The words name the person alone:
 * nothing of the lock, which only the devices decide. still.fail's app is told beside monoid's (`supersededBy` is not
 * asked): either may be the device that can let them in. How many were sent.
 */
export async function lockRequestPush(env: Env, devices: PushRegistration[], workspace: string, title: string, words: "cloud.notice.approveAsk" | "cloud.notice.approveReady", name: string, tag: string): Promise<number> {
  const dir = env.DIRECTORY.getByName("primary");
  const seen = new Set<string>();
  const sends: Send[] = [];
  for (const device of devices) {
    const key = device.kind === "web" ? `web ${device.endpoint}` : `${device.kind} ${device.token}`;
    if (seen.has(key) || !shown(device.shows, "approve", workspace)) continue;
    seen.add(key);
    sends.push({ device, said: () => ({ type: "notice", kind: "approve", title: line(title), body: noticeBodyFor(device.shows, "approve", name, undefined, device.lang, words), tag: `${workspace}/${tag}`, url: `/w/${workspace}/security`, workspace, at: String(clock.now()) }) });
  }
  return (await deliver(env, dir, sends)).sent;
}
