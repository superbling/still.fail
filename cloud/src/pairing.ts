// Adding a station by a code of six characters (the app's 添加 station; the station's `enroll` with a code): an app shows
// the code, the machine to be a station is given it, and the two prove to each other they hold the same one (CPace,
// pion/rules/packages/pair) in messages passed on here. The code's first two characters name the mailbox (`slot`, all
// this cloud ever hears of it); the other four are the app's own and reach the cloud from neither end, so this cloud, as
// anyone between them, gets one guess a try and cannot stand in for the machine: what a workspace in safe mode is
// signed for by. The enrollment itself is the one-time token there always was, made by the app once it knows the machine.
//
// One object a slot, holding one pairing at most, for minutes. The app hears of it on its events socket and says into it
// by calls; the machine keeps a WebSocket. Nothing of a workspace is kept here but whose pairing it is.
//
// How the installer gets on is told here too (`Install`), for the app to show: a machine that has joined ends its pairing
// at once and then may wait for another installer or fail, so an install outlives its pairing, until the pairing's own
// deadline. Nothing of it is proved: whoever comes with a code's first two characters can say it. So it is only a few
// fixed words, moves no pairing on and ends none, and goes apart from what the pairing's ends say (`station_install`).
import { DurableObject } from "cloudflare:workers";
import { clock, digest, readJson, reply } from "./auth";
import { cleanName, fail } from "./directory/types";
import type { Env } from "./env";
import { cloudLogToTelemetry } from "./tracing";

/** A slot's two characters: the short codes' alphabet (shared/lock-form.ts `shortCodeOf`), none taken for another. */
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const SLOT = /^[2-9A-HJ-NP-Z]{2}$/;
/** How long a code waits for a machine, and one a machine came with (it downloads the release first; a person says yes). */
export const PAIRING_TTL_SEC = 15 * 60;
export const PAIRING_ARRIVED_TTL_SEC = 45 * 60;
/** The machines' connections a pairing takes: the app gives up after three wrong codes itself, never on this cloud's word. */
export const PAIRING_CONNECTIONS = 8;
const MESSAGE_BYTES = 4096;
/** What the machine said that is kept for an app whose events socket was away: more than any whole pairing says. */
const KEPT = 32;
/** Maximum delivery attempts for a persisted pairing expiry notification (initial try plus exponential backoff retries). */
const EXPIRY_MAX_ATTEMPTS = 6;
/** The slots tried for a free one before the app is told to ask again. */
const SLOTS_TRIED = 12;
/** The installs a pairing takes, and what one may say in all: an installer waits for another once or twice, then ends. */
const INSTALLS = 8;
const INSTALL_SAYS = 16;
export const INSTALL_STEPS = ["installing", "waiting", "failed", "done"] as const;
/** Why it failed, where a person can do something about it: the network, a directory not theirs, another installer still at work. */
export const INSTALL_REASONS = ["network", "unwritable", "busy", "other"] as const;
type InstallStep = (typeof INSTALL_STEPS)[number];
type InstallReason = (typeof INSTALL_REASONS)[number];

export type PairingEvent = { n: number } & (
  | { event: "arrived"; host: string; os: string }
  | { event: "said"; conn: number; data: unknown }
  | { event: "left"; conn: number }
  | { event: "expired" }
);
type Kept = { id: string; sub: string; workspace: string; rig: boolean; made: number; expires: number; conns: number; n: number; arrived: boolean; events: PairingEvent[] };
type PendingExpiry = { id: string; sub: string; n: number; attempts: number; retryAt: number };

/**
 * One run of the installer: its `key`, which only it has, its pairing and whose that is, which of the pairing's runs it is
 * (`run`, in the order they came here), and where it is (`k`: how many things it had said by then, as it counts them).
 * The log has its workspace, never the person, the machine or the code.
 */
type Install = { key: string; pairing: string; sub: string; workspace: string; run: number; os: string; made: number; expires: number; k: number; said: number; step: InstallStep; reason?: InstallReason };
/** What an app is told of a pairing's latest run. */
export type InstallTold = { run: number; k: number; step: InstallStep; reason?: InstallReason };
const over = (install: Install) => install.step === "failed" || install.step === "done";
const toldOf = ({ run, k, step, reason }: Install): InstallTold => ({ run, k, step, ...(reason ? { reason } : {}) });
/** The system as the log has it: one of these, never the machine's own words. */
const systemOf = (os: string) => (["macOS", "Linux", "Windows"].includes(os) ? os : "other");

const nowSec = () => Math.floor(clock.now() / 1000);

export class Pairing extends DurableObject<Env> {
  /** Test builds override it: what tells the person's devices. */
  protected async tell(sub: string, frame: string): Promise<void> {
    await this.env.ACCOUNTS.getByName(sub).deliver(sub, { frames: [frame] });
  }

  #kept(): Kept | null {
    const kept = this.ctx.storage.kv.get<Kept>("pairing") ?? null;
    return kept !== null && kept.expires > nowSec() ? kept : null;
  }

  /** `kept` is `sub`'s own pairing `id`: any other is none to them. */
  #own(sub: string, id: string): Kept {
    const kept = this.#kept();
    return kept !== null && kept.sub === sub && kept.id === id ? kept : fail(404, "pairing_not_found");
  }

  #record(kept: Kept, event: { event: string } & Record<string, unknown>): string {
    const told = { n: ++kept.n, ...event } as PairingEvent;
    kept.events = [...kept.events, told].slice(-KEPT);
    this.ctx.storage.kv.put("pairing", kept);
    return JSON.stringify({ type: "station_pairing", id: kept.id, ...told });
  }

  async #event(kept: Kept, event: { event: string } & Record<string, unknown>): Promise<void> {
    await this.tell(kept.sub, this.#record(kept, event));
  }

  #installs(): Install[] {
    return (this.ctx.storage.kv.get<Install[]>("installs") ?? []).filter((i) => i.expires > nowSec());
  }

  #keepInstalls(installs: Install[]): void {
    if (installs.length > 0) this.ctx.storage.kv.put("installs", installs);
    else this.ctx.storage.kv.delete("installs");
  }

  /** Test builds override it: a line of the cloud's log. */
  protected log(fields: Record<string, string | number | undefined>): void {
    this.ctx.waitUntil(cloudLogToTelemetry(this.env, "INFO", "install", "station install", fields));
  }

  /** `install` is there now: in the log, and to the app where no later run of the installer came. */
  async #tellInstall(install: Install, latest: boolean): Promise<void> {
    this.log({ ws: install.workspace, pairing: install.pairing, run: install.run, os: install.os, step: install.step, reason: install.reason, sec: nowSec() - install.made });
    if (latest) await this.tell(install.sub, JSON.stringify({ type: "station_install", id: install.pairing, ...toldOf(install) }));
  }

  /** A run of the installer that says how it gets on: its key; null once the pairing had its share of them. */
  #begin(kept: Kept, os: string): Install | null {
    const installs = this.#installs();
    const run = Math.max(0, ...installs.filter((i) => i.pairing === kept.id).map((i) => i.run)) + 1;
    if (run > INSTALLS) return null;
    const key = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const install: Install = { key, pairing: kept.id, sub: kept.sub, workspace: kept.workspace, run, os: systemOf(os), made: nowSec(), expires: kept.expires, k: 0, said: 0, step: "installing" };
    this.#keepInstalls([...installs, install]);
    return install;
  }

  /** An installer's word of itself, by its key. One that came late (`k`), or after its end, is passed over. */
  async installSaid(key: string, k: number, step: InstallStep, reason: InstallReason | undefined): Promise<boolean> {
    const installs = this.#installs();
    const install = installs.find((i) => i.key === key);
    if (!install) return false;
    if (over(install) || k <= install.k || (install.said >= INSTALL_SAYS && step !== "failed" && step !== "done")) return true;
    install.k = k;
    install.said++;
    install.step = step;
    if (step === "failed") install.reason = reason ?? "other";
    this.#keepInstalls(installs);
    await this.#tellInstall(install, !installs.some((i) => i.pairing === install.pairing && i.run > install.run));
    return true;
  }

  /** Where the pairing's latest run is, for an app that was away; the pairing itself may be over. */
  install(sub: string, id: string): InstallTold {
    const mine = this.#installs().filter((i) => i.pairing === id && i.sub === sub);
    return mine.length > 0 ? toldOf(mine.reduce((a, b) => (b.run > a.run ? b : a))) : fail(404, "install_not_found");
  }

  /** Test builds override it: schedules the pairing's expiry alarm. */
  protected scheduleAlarm(atMs: number): Promise<void> {
    return this.ctx.storage.setAlarm(atMs); // timer: the pairing's own deadline
  }

  /** The alarm at `expires`, a pairing's, or sooner for an install of the one before or a pending expiry retry. */
  #wake(expires: number): Promise<void> {
    const next = this.#nextAlarm();
    return this.scheduleAlarm(Math.max(nowSec(), next !== null ? Math.min(expires, next) : expires) * 1000);
  }

  /** The slot taken for a new pairing; false while another holds it. */
  async open(id: string, sub: string, workspace: string, rig: boolean): Promise<{ expires_at: number } | null> {
    if (this.#kept() !== null) return null;
    this.#clear("over");
    const made = nowSec();
    const kept: Kept = { id, sub, workspace, rig, made, expires: made + PAIRING_TTL_SEC, conns: 0, n: 0, arrived: false, events: [] };
    this.ctx.storage.kv.put("pairing", kept);
    await this.#wake(kept.expires);
    return { expires_at: kept.expires };
  }

  /** What was told of it, for an app that was away. */
  read(sub: string, id: string): { expires_at: number; events: PairingEvent[] } {
    const kept = this.#own(sub, id);
    return { expires_at: kept.expires, events: kept.events };
  }

  /** The app's word to one machine's connection; `sent` false when it is gone. */
  say(sub: string, id: string, conn: unknown, data: unknown): { sent: boolean } {
    this.#own(sub, id);
    const text = JSON.stringify(data ?? null);
    if (text.length > MESSAGE_BYTES) fail(400, "invalid_request");
    const socket = this.ctx.getWebSockets(`conn:${String(conn)}`).find((ws) => ws.readyState === WebSocket.OPEN);
    if (!socket) return { sent: false };
    socket.send(text);
    return { sent: true };
  }

  /** The app is done with it: the slot free again. */
  end(sub: string, id: string): void {
    this.#own(sub, id);
    this.#clear("over");
  }

  #clear(reason: string): void {
    this.ctx.storage.kv.delete("pairing");
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(4410, reason);
      } catch {
        // Closing already.
      }
    }
  }

  /**
   * The machine began installing, as it says itself with no proof of the code yet: shown as that, and waited for longer.
   * Null where no pairing waits. An installer that will say how it gets on (`says`) is given a key to say it by.
   */
  async arrived(host: string, os: string, says = false): Promise<{ install?: string } | null> {
    const kept = this.#kept();
    if (kept === null) return null;
    if (!kept.arrived) await this.#arrived(kept, host, os);
    // (ended meanwhile, or another's: nobody would hear of it)
    const now = says ? this.#kept() : null;
    const install = now?.id === kept.id ? this.#begin(now, os) : null;
    if (install === null) return {};
    await this.#tellInstall(install, true);
    return { install: install.key };
  }

  async #arrived(kept: Kept, host: string, os: string): Promise<void> {
    kept.arrived = true;
    kept.expires = kept.made + PAIRING_ARRIVED_TTL_SEC;
    // Persist before awaiting the alarm so concurrent connects, CPace messages, retries, or end() cannot race a stale snapshot.
    const frame = this.#record(kept, { event: "arrived", host, os });
    await this.#wake(kept.expires);
    const current = this.ctx.storage.kv.get<Kept>("pairing");
    if (current === undefined || current.id !== kept.id) {
      const next = this.#nextAlarm();
      if (next !== null && next < kept.expires) await this.scheduleAlarm(next * 1000);
      return;
    }
    await this.tell(kept.sub, frame);
  }

  /** The machine's connection. */
  async fetch(_request: Request): Promise<Response> {
    const kept = this.#kept();
    if (kept === null) return reply({ error: "pairing_not_found" }, 404);
    if (kept.conns >= PAIRING_CONNECTIONS) return reply({ error: "pairing_tries" }, 429);
    const conn = ++kept.conns;
    this.ctx.storage.kv.put("pairing", kept);
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [`conn:${conn}`]);
    pair[1].serializeAttachment({ conn, id: kept.id });
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const { conn, id } = ws.deserializeAttachment() as { conn: number; id: string };
    const kept = this.#kept();
    if (kept === null || kept.id !== id) return ws.close(4410, "over");
    let data: unknown;
    try {
      data = typeof message === "string" && message.length <= MESSAGE_BYTES ? JSON.parse(message) : null;
    } catch {
      data = null;
    }
    if (data === null || typeof data !== "object" || Array.isArray(data)) return ws.close(4400, "invalid");
    // (a connection says three things in a whole pairing: one saying many is none of ours)
    if (kept.events.filter((e) => e.event === "said" && e.conn === conn).length >= 4) return ws.close(4400, "invalid");
    await this.#event(kept, { event: "said", conn, data });
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const { conn, id } = ws.deserializeAttachment() as { conn: number; id: string };
    const kept = this.#kept();
    if (kept !== null && kept.id === id) await this.#event(kept, { event: "left", conn });
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  #pendingExpired(): PendingExpiry[] {
    return this.ctx.storage.kv.get<PendingExpiry[]>("pending_expired") ?? [];
  }

  #keepPendingExpired(entries: PendingExpiry[]): void {
    if (entries.length > 0) this.ctx.storage.kv.put("pending_expired", entries);
    else this.ctx.storage.kv.delete("pending_expired");
  }

  #expireKept(now: number): void {
    const kept = this.ctx.storage.kv.get<Kept>("pairing");
    if (!kept || kept.expires > now) return;
    const pending = this.#pendingExpired();
    if (!pending.some((p) => p.id === kept.id)) {
      this.#keepPendingExpired([...pending, { id: kept.id, sub: kept.sub, n: kept.n + 1, attempts: 0, retryAt: now }].slice(-KEPT));
    }
    this.#clear("expired");
  }

  #nextAlarm(): number | null {
    const kept = this.ctx.storage.kv.get<Kept>("pairing");
    const installs = this.ctx.storage.kv.get<Install[]>("installs") ?? [];
    const pending = this.#pendingExpired();
    const next = [
      ...(kept ? [kept.expires] : []),
      ...installs.map((x) => x.expires),
      ...pending.map((x) => x.retryAt ?? 0),
    ];
    return next.length > 0 ? Math.max(nowSec(), Math.min(...next)) : null;
  }

  async alarm(): Promise<void> {
    const now = nowSec();
    // The installs whose time is over: an app that still shows one lets go of it. The log is told nothing.
    const all = this.ctx.storage.kv.get<Install[]>("installs") ?? [];
    const left = all.filter((i) => i.expires > now);
    if (left.length < all.length) this.#keepInstalls(left);
    const ended = all.filter((i) => i.expires <= now && !over(i) && !all.some((j) => j.pairing === i.pairing && j.run > i.run));
    // Clear an expired pairing and persist its pending expiry notification before awaiting I/O
    // so a newer pairing opened on the freed slot cannot be cleared and transient failures retry with backoff.
    this.#expireKept(now);
    const errors: unknown[] = [];
    for (const i of ended) {
      try {
        await this.tell(i.sub, JSON.stringify({ type: "station_install", id: i.pairing, run: i.run, step: "over" }));
      } catch (error) {
        errors.push(error);
      }
    }
    this.#expireKept(nowSec());
    for (const entry of this.#pendingExpired()) {
      if ((entry.retryAt ?? 0) > nowSec()) continue;
      try {
        await this.tell(entry.sub, JSON.stringify({ type: "station_pairing", id: entry.id, n: entry.n, event: "expired" }));
        this.#keepPendingExpired(this.#pendingExpired().filter((p) => p.id !== entry.id));
      } catch {
        const attempts = (entry.attempts ?? 0) + 1;
        if (attempts >= EXPIRY_MAX_ATTEMPTS) {
          this.#keepPendingExpired(this.#pendingExpired().filter((p) => p.id !== entry.id));
        } else {
          const retryAt = nowSec() + 2 ** attempts;
          this.#keepPendingExpired(
            this.#pendingExpired().map((p) => (p.id === entry.id ? { ...p, attempts, retryAt } : p)),
          );
        }
      }
    }
    // (read again: an install, pairing, or pending expiry retry may still need an alarm after awaiting tell/setAlarm)
    const nextAt = this.#nextAlarm();
    if (nextAt !== null) {
      try {
        await this.scheduleAlarm(nextAt * 1000);
        const freshAt = this.#nextAlarm();
        if (freshAt !== null && freshAt < nextAt) await this.scheduleAlarm(freshAt * 1000);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw errors[0];
  }
}

/** A pairing opened for `sub` in a free slot, picked at random: `slot` its code's first two characters. */
export async function openPairing(env: Env, sub: string, workspace: string, rig: boolean): Promise<{ id: string; slot: string; expires_at: number }> {
  const id = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  for (let i = 0; i < SLOTS_TRIED; i++) {
    const slot = [...crypto.getRandomValues(new Uint8Array(2))].map((b) => ALPHABET[b % 32]).join("");
    const opened = await env.PAIRINGS.getByName(slot).open(id, sub, workspace, rig);
    if (opened) return { id, slot, ...opened };
  }
  return fail(503, "pairing_busy");
}

export const validSlot = (slot: unknown): slot is string => typeof slot === "string" && SLOT.test(slot);

/** One address may try the slots only so often: the short code's guesses are counted by the app, the noise here. */
async function limited(env: Env, request: Request, what = "pair"): Promise<boolean> {
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  return !(await env.LOGIN_LIMITS.getByName(await digest(`${env.AUTH_SIGNING_KEY}:${what}:${ip}`)).consume());
}

/** The machine's calls, asked with no account: it began installing, how that gets on, and its connection. */
export async function pairingMachine(request: Request, env: Env, path: string): Promise<Response | null> {
  if (path === "/v1/pair/arrived" && request.method === "POST") {
    const input = await readJson(request).catch(() => null);
    if (!input || !validSlot(input.slot)) return reply({ error: "invalid_request" }, 400);
    if (await limited(env, request)) return reply({ error: "rate_limited" }, 429, { "retry-after": "60" });
    const known = await env.PAIRINGS.getByName(input.slot).arrived(cleanName(input.host) ?? "", cleanName(input.os) ?? "", input.says === true);
    return known ? reply({ ok: true, ...known }) : reply({ error: "pairing_not_found" }, 404);
  }
  if (path === "/v1/pair/install" && request.method === "POST") {
    const input = await readJson(request).catch(() => null);
    const step = INSTALL_STEPS.find((s) => s === input?.step);
    if (!input || !validSlot(input.slot) || typeof input.install !== "string" || !/^[0-9a-f]{32}$/.test(input.install) || !step || !Number.isSafeInteger(input.k)) return reply({ error: "invalid_request" }, 400);
    // (counted apart: what is only shown never costs a machine its tries at the code)
    if (await limited(env, request, "pair-install")) return reply({ error: "rate_limited" }, 429, { "retry-after": "60" });
    // A reason of a later installer's is none this cloud knows: another.
    const known = await env.PAIRINGS.getByName(input.slot).installSaid(input.install, input.k as number, step, INSTALL_REASONS.find((r) => r === input.reason));
    return known ? reply({ ok: true }) : reply({ error: "install_not_found" }, 404);
  }
  if (path === "/v1/pair/connect" && request.method === "GET") {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return reply({ error: "websocket_required" }, 426);
    const slot = new URL(request.url).searchParams.get("slot");
    if (!validSlot(slot)) return reply({ error: "invalid_request" }, 400);
    if (await limited(env, request)) return reply({ error: "rate_limited" }, 429, { "retry-after": "60" });
    return env.PAIRINGS.getByName(slot).fetch(new Request("https://pairing/connect", { headers: { upgrade: "websocket" } }));
  }
  return null;
}
