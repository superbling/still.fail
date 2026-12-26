import { CAP_ORG_ONEWAY, CAP_ORG_ONEWAY_CTRL, hasCap, requiresOneway, requiresOnewayCtrl } from "../station-caps";
import { handleRigRevokePut, rigRevokeBatchFrame } from "../rig-revoke";
import type { Env } from "../env";
import { clock, denied, nowSeconds } from "../auth";
import { header } from "../compat";
import { grantKeys, relayTokenFrame, verifyKeySignature } from "../grants";
import { giveMembership, membershipDue } from "../membership";
import { watchMessage, watchRequest, type MeshRelayEvents } from "../mesh-relay-events";
import { personalHead, type PersonalEntry } from "../personal-lock";
import { allRelayUrls, MAX_RELAYS, parseRelays, relays, sameUrl, WAY_KINDS, waysOf } from "../relays";
import type { AccountEvent, Role, StationEvent } from "../types";
import { isSocketOpen, sendIfOpen } from "../ws-send";
import { DirectoryOutbox, type Target } from "./outbox";
import type { DirectoryDb, DirectoryHost } from "./db";
import { CLOSE, EVENTS_PROTOCOLS, LIST, MANAGERS, OUTBOX_MAX_DELAY, REVOCATION_DAYS, SILENT_MS, sockets, type Attachment, type Delivery, type OutboxKind, type PersonLockAsk } from "./types";

// ── notifications, deliveries, sockets, and presence ────────────────────

const STALE_LIVE_BATCH = 64;
const PERSON_LOCK_RETRY_MS = [100, 300];
const PRIVILEGED_VIEW_KEYS = ["invitations", "added"] as const;

function eventMentionsKey(ev: Record<string, unknown>, key: string): boolean {
  for (const bag of [ev.put, ev.gone, ev.set]) {
    if (bag && typeof bag === "object" && !Array.isArray(bag) && key in (bag as Record<string, unknown>)) return true;
  }
  return Array.isArray(ev.unset) && ev.unset.includes(key);
}

/**
 * Guarantees no pushed account frame ever carries `station_memberships` (defense-in-depth at both enqueue and outbox
 * dispatch, including legacy queued rows): any `workspace` frame mentioning it is downgraded to a plain refresh hint.
 */
function sanitizeAccountFrame(raw: string): string {
  if (!raw.includes("station_memberships") && !raw.includes("multi_workspace_warnings")) return raw;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return raw;
    const ev = parsed as Record<string, unknown>;
    if (ev.type === "workspace" && typeof ev.id === "string" && (eventMentionsKey(ev, "station_memberships") || eventMentionsKey(ev, "multi_workspace_warnings"))) {
      return JSON.stringify({ type: "workspace", id: ev.id });
    }
  } catch {
    // Non-JSON frame; leave untouched.
  }
  return raw;
}

function serializeAccountEvent(event: AccountEvent): string {
  return sanitizeAccountFrame(JSON.stringify(event));
}

/** Builds the `person_lock_retry` hint sent back when an Account DO stays unreachable past inline retries. */
export function personLockRetryFrame(q: PersonLockAsk): string | null {
  const root = q.root ?? q.genesis;
  if (typeof root !== "string" || root.length === 0) return null;
  return JSON.stringify({
    type: "person_lock_retry",
    sub: q.sub,
    root,
    ...(q.named === null ? {} : { workspace: q.named }),
  });
}

/** Builds the `person_lock` reply frame for one `person_lock.get` ask. */
export function personLockReplyFrame(
  q: PersonLockAsk,
  state: { head: ReturnType<typeof personalHead>; entries: PersonalEntry[] },
): string {
  return JSON.stringify({
    type: "person_lock",
    sub: q.sub,
    head: state.head,
    entries: state.entries,
    ...(state.head === null && typeof q.root === "string" && q.root.length > 0 ? { root: q.root } : {}),
    ...(q.named === null ? {} : { workspace: q.named }),
  });
}

/** Reads one root's personal lock from its Account DO with bounded backoff retries (never closes the station socket). */
export async function readPersonalLockWithRetry(
  accounts: Env["ACCOUNTS"],
  q: PersonLockAsk,
): Promise<{ head: ReturnType<typeof personalHead>; entries: PersonalEntry[] }> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= PERSON_LOCK_RETRY_MS.length; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, PERSON_LOCK_RETRY_MS[attempt - 1]!)); // timer: failure retry with backoff
    }
    try {
      return (await accounts.getByName(q.sub).personalLockState(q.root, q.genesis, q.after)) as unknown as {
        head: ReturnType<typeof personalHead>;
        entries: PersonalEntry[];
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

export class DirectorySockets {
  #db: DirectoryDb;
  #host: DirectoryHost;
  #meshEvents: MeshRelayEvents;
  readonly #outbox: DirectoryOutbox;

  /** Each object's sending now (`kind key`): what is written for it meanwhile goes next, in the same run. */
  readonly #sending = new Map<string, Promise<void>>();
  /** Objects the step being run must have reached before its request answers (#delivered). */
  #urgent: string[] = [];
  #soon: Promise<void> | null = null;
  /** Hints sent once, kept in no outbox (#deliverEphemeral): under way now. */
  readonly #ephemeral = new Set<Promise<void>>();
  /** Stale `live` rows found by #deliverEphemeral, deleted together in one transaction instead of holding every answer behind one write per offline object. */
  #staleLive: { kind: "account" | "station"; key: string; gen: number }[] = [];

  constructor(db: DirectoryDb, host: DirectoryHost, meshEvents: MeshRelayEvents) {
    this.#db = db;
    this.#outbox = new DirectoryOutbox(db);
    this.#host = host;
    this.#meshEvents = meshEvents;
  }

  /**
   * Sockets held here while devices' and stations' open on their own objects (those from before the deploy that moved
   * them, or from before the way back was left): closed as a restarting service's (1012), so each reconnects onto its
   * own object, reading everything again as it does after any reconnect.
   */
  handOff(): void {
    for (const ws of this.#db.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as Attachment;
      if ("station" in attachment) this.drop(ws, 1012, "moved");
      else {
        try {
          ws.close(1012, "moved");
        } catch {
          // Closed already.
        }
      }
    }
  }

  /** Pushes events to every events socket of these accounts: on their objects, and any held here. */
  tell(subs: Iterable<string>, ...events: AccountEvent[]): void {
    const frames = events.map(serializeAccountEvent);
    for (const sub of new Set(subs)) {
      this.deliver("account", sub, { frames });
      for (const ws of this.#db.ctx.getWebSockets(`sub:${sub}`)) {
        for (const frame of frames) {
          if (!sendIfOpen(ws, frame)) break;
        }
      }
    }
  }

  /**
   * Pushes events to every events socket of these accounts once, written to no outbox: for a hint to read again that
   * the next one or a reconnect makes up for (the cron's `relays`), so it holds nothing behind a write.
   */
  tellEphemeral(subs: Iterable<string>, ...events: AccountEvent[]): void {
    const frames = events.map(serializeAccountEvent);
    for (const sub of new Set(subs)) {
      for (const ws of this.#db.ctx.getWebSockets(`sub:${sub}`)) {
        for (const frame of frames) {
          if (!sendIfOpen(ws, frame)) break;
        }
      }
      this.#deliverEphemeral("account", sub, frames);
    }
  }

  #flushStaleLive(): void {
    if (this.#staleLive.length === 0) return;
    const batch = this.#staleLive.splice(0);
    this.#db.ctx.storage.transactionSync(() => {
      for (const { kind, key, gen } of batch) {
        this.#db.run("DELETE FROM live WHERE kind = ? AND key = ? AND gen <= ?", kind, key, gen);
      }
    });
  }

  /**
   * Sends an object holding a socket `frames` once, never through the outbox: a failure is not tried again (what it
   * says is read again as the socket reconnects). Each outbox delivery is a write and a delete, and a release told to
   * every object wrote and deleted a row each, holding every answer of this object behind them.
   */
  #deliverEphemeral(kind: "account" | "station", key: string, frames: string[], knownGen?: number): void {
    const gen = knownGen ?? (this.#db.one("SELECT gen FROM live WHERE kind = ? AND key = ?", kind, key)?.gen as number | undefined);
    if (gen === undefined) return;
    const p: Promise<void> = this.#host.send(kind, key, { frames }).then(
      (said) => {
        // It holds no socket: out of `live`, unless one opened since (a newer gen).
        if (!said.live) {
          this.#staleLive.push({ kind, key, gen });
          if (this.#staleLive.length >= STALE_LIVE_BATCH) this.#flushStaleLive();
        }
      },
      () => {
        // Not tried again: the next hint, or its reconnect, makes up for it.
      },
    ).finally(() => {
      this.#ephemeral.delete(p);
      if (this.#ephemeral.size === 0) this.#flushStaleLive();
    });
    this.#ephemeral.add(p);
  }

  /** `always`: whether or not it holds a socket (what its object keeps: an account's test channel, a station let go). */
  deliver(kind: OutboxKind, key: string, body: Delivery, how: { urgent?: boolean; always?: boolean } = {}): void {
    if (!how.always && !this.#db.one("SELECT 1 AS x FROM live WHERE kind = ? AND key = ?", kind, key)) return;
    this.#db.run("INSERT INTO outbox (kind, key, body) VALUES (?, ?, ?)", kind, key, JSON.stringify(body));
    this.#soon ??= Promise.resolve().then(() => {
      this.#soon = null;
      this.flush();
    });
    if (how.urgent) this.#urgent.push(`${kind} ${key}`);
  }

  /**
   * Waits until the deliveries the step that just ran made urgent got there or failed once (then they are tried again
   * after). Called in that same step, before anything is awaited: what another request's step makes is its own.
   */
  async delivered(): Promise<void> {
    const keys = this.#urgent.splice(0);
    await this.#soon;
    await Promise.all(keys.map((k) => this.#sending.get(k)));
  }

  /** Waits until any delivery already queued or in flight for `targets` finishes its first attempt. */
  async deliveredFor(targets: Iterable<string>): Promise<void> {
    const keys = [...targets];
    if (keys.length === 0) return;
    await this.#soon;
    if (keys.some((k) => !this.#sending.has(k))) this.flush();
    await Promise.all(keys.map((k) => this.#sending.get(k)));
  }

  /** Sends what is due, to each object not being sent to already. */
  flush(): void {
    for (const target of this.#outbox.due(nowSeconds())) {
      const k = `${target.kind} ${target.key}`;
      if (this.#sending.has(k)) continue;
      const sending = Promise.resolve().then(() => this.#sendAll(k, target));
      this.#sending.set(k, sending);
      // A background delivery may have no waiter. Keep the rejection visible to delivered() and alarm().
      void sending.catch((error) => console.error("directory: outbox delivery failed", error));
    }
  }

  async #sendAll(k: string, target: Target): Promise<void> {
    const { kind, key } = target;
    let alarmError: unknown;
    try {
      while (target.ids.length) {
        // Even a retry not due yet goes before anything new for the same object.
        const ids = target.ids.slice();
        let previous: number | undefined;
        let gen: number | undefined;
        let said: { live: boolean };
        try {
          const group = this.#outbox.read(ids);
          previous = group.reduce((max, r) => Math.max(max, r.tries as number), 0);
          const bodies = group.map((r) => JSON.parse(r.body as string) as Delivery);
          const beta = [...bodies].reverse().find((b) => b.beta !== undefined)?.beta;
          const rawFrames = bodies.flatMap((b) => b.frames ?? []);
          const body: Delivery = this.#db.enterprise.mergeOutboxBodies?.(kind, bodies) ?? {
            frames: kind === "account" ? this.#authorizeAccountFrames(key, rawFrames) : rawFrames,
            ...(beta === undefined ? {} : { beta }),
            // Tried again, a station is told its state too: what was told late is then followed by all of it as it is.
            // Made as it is sent, so the station need not ask for it.
            ...(bodies.some((b) => b.capsChanged) ? { capsChanged: true as const } : {}),
            ...(bodies.some((b) => b.state) || (kind === "station" && previous > 0) ? { state: true as const, frame: this.frame(key) } : {}),
          };
          gen = this.#db.one("SELECT gen FROM live WHERE kind = ? AND key = ?", kind, key)?.gen as number | undefined;
          said = await this.#host.send(kind, key, body);
          this.#outbox.sent(target, ids);
        } catch (error) {
          let next = nowSeconds() + 2;
          let recorded = false;
          try {
            const tries = (previous ?? this.#outbox.maxTries(ids)) + 1;
            if (tries % 8 === 0) console.warn(`directory: ${kind} ${key} not told after ${tries} tries: ${String(error)}`);
            next = nowSeconds() + Math.min(2 ** tries, OUTBOX_MAX_DELAY);
            this.#outbox.retry(ids, tries, next);
            recorded = true;
          } catch (writeError) {
            console.error("directory: could not record retry", writeError);
          }
          try {
            await this.#earlier(next * 1000);
          } catch (error) {
            // Report the alarm failure after draining any ids appended while the alarm was being set.
            alarmError = error ?? new Error("outbox alarm failed");
          }
          if (target.ids.length !== ids.length) continue;
          if (!recorded) this.#outbox.restore(target);
          break;
        }
        // Already deleted. A stale live hint must neither retry these ids nor strand a later batch.
        if (!said.live && gen !== undefined) {
          try {
            this.#db.run("DELETE FROM live WHERE kind = ? AND key = ? AND gen <= ?", kind, key, gen);
          } catch (error) {
            console.error("directory: could not remove stale live row", error);
          }
        }
      }
      if (alarmError !== undefined) throw alarmError;
    } finally {
      // No await between the last check for appends and releasing the key. A later flush starts a new run.
      this.#sending.delete(k);
    }
  }

  /**
   * Re-checks queued account frames against the account's current workspace role at delivery time so a patch serialized
   * before a demotion or removal never leaks stale privileged data on retry, and unconditionally strips
   * `station_memberships` from any frame (including pre-deploy outbox rows) by downgrading to a plain refresh hint.
   */
  #authorizeAccountFrames(sub: string, frames: string[]): string[] {
    if (frames.length === 0) return frames;
    const roles = new Map<string, Role | null>();
    const roleIn = (workspace: string): Role | null => {
      if (roles.has(workspace)) return roles.get(workspace)!;
      const row = this.#db.one("SELECT role FROM members WHERE workspace = ? AND sub = ?", workspace, sub);
      const role = (row?.role as Role | undefined) ?? null;
      roles.set(workspace, role);
      return role;
    };
    const hasPrivileged = (ev: Record<string, unknown>): boolean => PRIVILEGED_VIEW_KEYS.some((k) => eventMentionsKey(ev, k));
    return frames.map((raw) => {
      const sanitized = sanitizeAccountFrame(raw);
      let ev: Record<string, unknown>;
      try {
        const parsed = JSON.parse(sanitized);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return sanitized;
        ev = parsed as Record<string, unknown>;
      } catch {
        return sanitized;
      }
      if (ev.type === "workspace" && typeof ev.id === "string") {
        const role = roleIn(ev.id);
        if (role === null) return JSON.stringify({ type: "workspace", id: ev.id });
        if (!MANAGERS.includes(role) && hasPrivileged(ev)) return JSON.stringify({ type: "workspace", id: ev.id });
      } else if (ev.type === "workspaces" && ev.entry && typeof ev.entry === "object" && !Array.isArray(ev.entry)) {
        const entry = ev.entry as Record<string, unknown>;
        if (typeof entry.id === "string") {
          const role = roleIn(entry.id);
          if (role === null || role !== entry.role) return JSON.stringify(LIST);
        }
      }
      return sanitized;
    });
  }

  /** Expire a short-lived ActivityKit credential even if the phone never reconnects. */
  activityExpiry(at: number): Promise<void> {
    return this.#earlier(at);
  }

  /** Ensures the DO alarm fires no later than `atMs` (used by Hub kick backoff retries). */
  scheduleAlarm(atMs: number): Promise<void> {
    return this.#earlier(atMs);
  }

  /** The alarm at the next delivery due again, unless it is set sooner. */
  async arm(): Promise<void> {
    const next = this.#outbox.next();
    const nextKick = this.#host.nextHubKickAt();
    let dueMs: number | null = next !== null ? Math.max(next * 1000, Date.now()) : null;
    if (nextKick !== null) {
      const kickMs = Math.max(nextKick * 1000, Date.now());
      dueMs = dueMs === null ? kickMs : Math.min(dueMs, kickMs);
    }
    if (dueMs !== null) await this.#earlier(dueMs);
    else if (this.#requested !== Infinity) await this.#earlier(this.#requested);
  }

  // Concurrent failures and heartbeat checks share one alarm. Never let a later write delay an earlier one.
  #requested = Infinity;
  #arming: Promise<void> | null = null;

  #earlier(at: number): Promise<void> {
    this.#requested = Math.min(this.#requested, at);
    return this.#arming ??= Promise.resolve().then(() => this.#setAlarm());
  }

  async #setAlarm(): Promise<void> {
    const storage = this.#db.ctx.storage;
    try {
      while (this.#requested !== Infinity) {
        const set = await storage.getAlarm();
        const at = this.#requested;
        if (set === null || at < set) await storage.setAlarm(at); // timer: retry or check the station's heartbeat
        // Retain the deadline on I/O failure or if an earlier request arrived during the write.
        if (this.#requested === at) this.#requested = Infinity;
      }
    } finally {
      this.#arming = null;
    }
  }

  /** Every delivery under way has got there or failed (the tests' barrier, instead of waiting a while). */
  async settled(): Promise<void> {
    while (this.#soon !== null || this.#sending.size > 0 || this.#ephemeral.size > 0) await Promise.all([this.#soon, ...this.#sending.values(), ...this.#ephemeral]);
    await this.#host.hubKicksSettled();
  }

  /**
   * An object holding a socket now (an account's events socket, a station's presence socket): told what is for its
   * sockets, and what goes to all, until it says it holds none (closed, or a delivery's answer). Its `gen` tells a
   * close from before a later open.
   */
  opened(kind: "account" | "station", key: string): number {
    // Never one given before: a close or an answer from before a later open must not take the later one's row.
    const gen = (this.#db.ctx.storage.kv.get<number>("opened") ?? 0) + 1;
    this.#db.ctx.storage.kv.put("opened", gen);
    this.#db.run("INSERT INTO live (kind, key, gen) VALUES (?, ?, ?) ON CONFLICT (kind, key) DO UPDATE SET gen = excluded.gen", kind, key, gen);
    return gen;
  }

  /** An account's object opened an events socket (account.ts): seen now (the console's last seen), and live. */
  seen(sub: string): number {
    this.#db.run("UPDATE users SET last_seen = ? WHERE sub = ?", nowSeconds(), sub);
    return this.opened("account", sub);
  }

  /** An account's object closed its last events socket, opened as `gen`. */
  closed(sub: string, gen: number): void {
    this.#db.run("DELETE FROM live WHERE kind = 'account' AND key = ? AND gen = ?", sub, gen);
  }

  /**
   * Tells every connected device of every account `event`, and every connected station `station`. `ephemeral`: a hint
   * (a release out) sent once, kept in no outbox (#deliverEphemeral); otherwise delivered until it gets there.
   */
  tellAll(event: AccountEvent, station: StationEvent | null, how: { ephemeral?: boolean } = {}): void {
    const frames = [serializeAccountEvent(event), station === null ? null : JSON.stringify(station)];
    for (const ws of this.#db.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as Attachment;
      const frame = "station" in attachment ? frames[1] : frames[0];
      if (frame !== null) sendIfOpen(ws, frame);
    }
    for (const r of this.#db.rows("SELECT kind, key, gen FROM live")) {
      const frame = r.kind === "station" ? frames[1] : frames[0];
      if (frame === null) continue;
      if (how.ephemeral) this.#deliverEphemeral(r.kind as "account" | "station", r.key as string, [frame], r.gen as number);
      else this.deliver(r.kind as "account" | "station", r.key as string, { frames: [frame] });
    }
  }

  /** Tells every connected station `event` (the models' catalog changed). */
  tellStations(event: StationEvent): void {
    const frame = JSON.stringify(event);
    for (const ws of this.#db.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as Attachment;
      if ("station" in attachment) sendIfOpen(ws, frame);
    }
    for (const r of this.#db.rows("SELECT key FROM live WHERE kind = 'station'")) this.deliver("station", r.key as string, { frames: [frame] });
  }

  /** Sends stateless `person_lock` wakeup hints to live `stations` for `subs` (both Station DO and primary sockets). */
  wakePersonLocks(stations: Iterable<string>, subs: Iterable<string>): void {
    const frames = [...new Set(subs)].map((sub) => JSON.stringify({ type: "person_lock", sub }));
    if (frames.length === 0) return;
    for (const station of new Set(stations)) {
      this.deliver("station", station, { frames });
      for (const ws of this.presence(station)) {
        for (const frame of frames) {
          if (!sendIfOpen(ws, frame)) break;
        }
      }
    }
  }

  /**
   * Parses and authorizes a station's `person_lock.get` frame synchronously against current workspace memberships,
   * returning deduplicated asks (capped at 64) for either `Station` DO fan-out or direct `Directory` WebSockets.
   */
  authorizePersonLockAsks(station: string, raw: string): PersonLockAsk[] {
    let body: { type?: unknown; workspace?: unknown; asks?: unknown; sub?: unknown; root?: unknown; genesis?: unknown; after?: unknown };
    try {
      body = JSON.parse(raw) as typeof body;
    } catch {
      return [];
    }
    if (body.type !== "person_lock.get") return [];
    const all = this.#db.memberships(station);
    if (all.length === 0) return [];
    const named = typeof body.workspace === "string" ? body.workspace : null;
    if (named !== null && !all.includes(named)) return [];
    const rawAsks: Record<string, unknown>[] = Array.isArray(body.asks)
      ? body.asks.slice(0, 64).filter((x): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x))
      : [body as Record<string, unknown>];
    const sees = new Map<string, boolean>();
    const seen = new Set<string>();
    const valid: PersonLockAsk[] = [];
    for (const item of rawAsks) {
      const targetSub = typeof item.sub === "string" && item.sub.length > 0 && item.sub.length <= 200 ? item.sub : null;
      if (targetSub === null) continue;
      const itemNamed = typeof item.workspace === "string" ? item.workspace : named;
      if (itemNamed !== null && !all.includes(itemNamed)) continue;
      const seeKey = `${targetSub}\0${itemNamed ?? ""}`;
      let allowed = sees.get(seeKey);
      if (allowed === undefined) {
        allowed = this.#host.stationSeesSub(station, targetSub, itemNamed ?? undefined);
        sees.set(seeKey, allowed);
      }
      if (!allowed) continue;
      const root = typeof item.root === "string" && /^[0-9a-f]{64}$/.test(item.root) ? item.root : undefined;
      const genesis = typeof item.genesis === "string" && /^[0-9a-f]{64}$/.test(item.genesis) ? item.genesis : undefined;
      const after = Number.isSafeInteger(item.after) ? (item.after as number) : -1;
      const dedupKey = `${targetSub}\0${root ?? ""}\0${genesis ?? ""}\0${after}\0${itemNamed ?? ""}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      valid.push({ sub: targetSub, root, genesis, after, named: itemNamed });
    }
    return valid;
  }

  /** Sends `event` only to primary-mode `/v1/events` sockets held directly on Directory for `sub`. */
  sendPrimaryAccount(sub: string, event: AccountEvent): void {
    const frame = serializeAccountEvent(event);
    for (const ws of this.#db.ctx.getWebSockets(`sub:${sub}`)) sendIfOpen(ws, frame);
  }

  /** The models' catalog the cron made (models.ts `checkModels`): told to every connected station when it changed. */
  async modelsMade(etag: string): Promise<void> {
    const before = await this.#db.ctx.storage.get<string>("models-etag");
    if (before === etag) return;
    await this.#db.ctx.storage.put("models-etag", etag);
    this.#host.tellStations({ type: "models", etag });
  }

  /**
   * Upgrades reach here only through the Worker, which has authenticated
   * them: `/events` names the account in `x-stillfail-sub` (and the
   * subprotocol to select in `x-stillfail-protocol`), `/stations/connect` the
   * station (whose signature it checked) in `x-stillfail-station`.
   */
  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === "/mesh-relays/events" && request.method === "POST") {
      const signed = await request.json() as { body?: unknown; signature?: unknown };
      const input = watchRequest(signed.body, Date.now());
      if (!input || typeof signed.signature !== "string" || !await verifyKeySignature(input.node, signed.signature, watchMessage(this.#db.env.PUBLIC_ORIGIN, signed.body as string))) {
        return Response.json({ error: "invalid_signature" }, { status: 401 });
      }
      // The signature check awaits. Read admission afterwards so revocation wins.
      const meshRelays = this.#host.meshRelays();
      if (!meshRelays.some((r) => r.node === input.node && r.generation === input.generation)) return Response.json({ error: "mesh_relay_not_registered" }, { status: 403 });
      const stream = this.#meshEvents.open(input.node, input.generation, input.at, Date.now(), meshRelays);
      if (!stream) return Response.json({ error: "mesh_watch_capacity" }, { status: 429 });
      return new Response(stream, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
    }
    // Only while the sockets are rolled back here (sockets.where). An old Worker's, in flight as it is replaced, is
    // turned away as a restarting service: the device or station tries again, through the new one, onto its object.
    if (sockets.where(this.#db.env) === "objects") return Response.json({ error: "moved" }, { status: 503 });
    const path = new URL(request.url).pathname;
    const pair = new WebSocketPair();
    if (path === "/events") {
      const sub = header(request, "sub")!;
      const sid = header(request, "sid") ?? "";
      // Every device opens this when it starts: the nearest thing to "last seen" that costs no write per request.
      this.#db.run("UPDATE users SET last_seen = ? WHERE sub = ?", nowSeconds(), sub);
      this.#db.ctx.acceptWebSocket(pair[1], [`sub:${sub}`]);
      pair[1].serializeAttachment({ sub, sid } satisfies Attachment);
      // Registered before checking, so a revocation during that call closes it too. The client receives no socket
      // until checked: the Worker's earlier check may have preceded a revocation on the way here.
      let live: boolean;
      try {
        live = await this.#db.env.ACCOUNTS.getByName(sub).signedIn({ sub, sid });
      } catch (error) {
        if (pair[1].readyState === WebSocket.OPEN) pair[1].close(1011, "session check failed");
        throw error;
      }
      if (!live || pair[1].readyState !== WebSocket.OPEN) {
        if (pair[1].readyState === WebSocket.OPEN) pair[1].close(1008, "session ended");
        return denied();
      }
      return new Response(null, { status: 101, webSocket: pair[0], headers: { "sec-websocket-protocol": header(request, "protocol") ?? EVENTS_PROTOCOLS[0] } });
    }
    const station = header(request, "station")!;
    if (!this.#host.isStation(station) && !this.#db.managedStation(station)) return Response.json({ error: "station_removed" }, { status: 404 });
    // One socket per station: a reconnect replaces the one it gave up on.
    for (const old of this.presence(station)) this.drop(old, CLOSE.replaced, "replaced");
    this.#db.run("UPDATE stations SET last_seen = ?, version = COALESCE(?, version) WHERE id = ?", nowSeconds(), header(request, "version"), station);
    this.#db.recordStationCaps(station, header(request, "caps") ?? "", this.#host);
    const frame = this.frame(station);
    if (frame === null) return Response.json({ error: "station_removed" }, { status: 404 });
    this.#db.ctx.acceptWebSocket(pair[1], [`station:${station}`]);
    pair[1].serializeAttachment({ station, caps: header(request, "caps") ?? "", at: Date.now() } satisfies Attachment);
    if (!sendIfOpen(pair[1], frame)) {
      if (isSocketOpen(pair[1])) this.drop(pair[1], 1011, "initial_send_failed");
      return Response.json({ error: "initial_send_failed" }, { status: 503 });
    }
    // Its relay token (grants.ts), given again as it connects again.
    let relayToken: string;
    try {
      relayToken = await relayTokenFrame(this.#db.env, station);
    } catch (error) {
      if (isSocketOpen(pair[1])) this.drop(pair[1], 1011, "relay_token_failed");
      throw error;
    }
    if (!isSocketOpen(pair[1])) return Response.json({ error: "station_disconnected" }, { status: 503 });
    if (!sendIfOpen(pair[1], relayToken)) {
      if (isSocketOpen(pair[1])) this.drop(pair[1], 1011, "initial_send_failed");
      return Response.json({ error: "initial_send_failed" }, { status: 503 });
    }
    await this.#member(pair[1], station, this.frame(station));
    if (!isSocketOpen(pair[1])) return Response.json({ error: "station_disconnected" }, { status: 503 });
    await this.#earlier(Date.now() + SILENT_MS);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** The open presence sockets of a station (at most one, but a replaced one may linger). */
  presence(station: string): WebSocket[] {
    return this.#db.ctx.getWebSockets(`station:${station}`).filter(isSocketOpen);
  }

  /** Closes a socket from this side; its close event then changes nothing. */
  drop(ws: WebSocket, code: number, reason: string): void {
    ws.serializeAttachment({ ...(ws.deserializeAttachment() as Attachment), dropped: true });
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  /** A station in no workspace now: its object hears it (and lets its socket go, 4004), and any socket held here goes. */
  disconnect(station: string): void {
    this.deliver("station", station, { state: true }, { urgent: true, always: true });
    for (const ws of this.presence(station)) this.drop(ws, CLOSE.removed, "station_removed");
  }

  /**
   * Where a station is and what it is called, and the cloud's own addresses as it has them now (a station enrolled
   * under an old host follows them: its links then use the new one); sent on connect and when that changes. What it
   * says at the top is of the station's home, as it was when a station was in one workspace (all a station from before
   * several knows); `workspaces`, each other one it is in, with its own peers, revocations and lock head.
   */
  sendState(station: string, urgent = false, capsChanged = false): void {
    this.deliver("station", station, { state: true, ...(capsChanged ? { capsChanged: true } : {}) }, { urgent });
    const open = this.presence(station);
    if (!open.length) return;
    const frame = this.frame(station);
    if (frame === null) {
      for (const ws of open) this.drop(ws, CLOSE.removed, "station_removed");
      return;
    }
    const kept: WebSocket[] = [];
    for (const ws of open) {
      const caps = (ws.deserializeAttachment() as { caps?: string }).caps;
      if ((requiresOneway(frame) && !hasCap(caps, CAP_ORG_ONEWAY)) || (requiresOnewayCtrl(frame) && !hasCap(caps, CAP_ORG_ONEWAY_CTRL))) {
        this.drop(ws, CLOSE.replaced, "station capabilities changed");
        continue;
      }
      if (sendIfOpen(ws, frame)) kept.push(ws);
    }
    for (const ws of kept) void this.#member(ws, station, frame);
  }

  /** A station's membership token (membership.ts `giveMembership`) for state frame `frame`, its state as it is now, as
   * station.ts `#member` does on its object. */
  async #member(ws: WebSocket, station: string, frame: string | null): Promise<void> {
    if (!isSocketOpen(ws)) return;
    const attachment = ws.deserializeAttachment() as Attachment;
    if (!("station" in attachment) || attachment.station !== station) return;
    await giveMembership(this.#db.env, ws, frame, Date.now());
  }

  /** A station's state frame (#sendState); null for one in no workspace. */
  frame(station: string): string | null {
    const { found, capable, org, controlledWorkspaces, inboundControllers } = this.#db.enterprise.stationFrameData(station, this.#db);
    if (!found.length) {
      // An organization still owns a suspended or unbound station. Withdraw the last binding without marking it removed.
      if (!capable) return null;
      return JSON.stringify({ type: "state", org, workspace: "", workspace_name: "", peers: [], workspaces: [], revocations: [],
        origin: this.#db.env.PUBLIC_ORIGIN, ...relays(this.#db.relays(this.#host.meshRelays()), true), grant_keys: grantKeys(this.#db.env) });
    }
    const since = nowSeconds() - REVOCATION_DAYS * 86400;
    // The rigs apart from the stations (`rigs`): a station from before them reads no such field and so takes no rig
    // for a station (which it would let ask anything of it). A rig is told the stations (they alone ask of it), not
    // the other rigs, and whose it is (`rig`).
    // (`ways`: the workspace's own relays and the ways it turned off, as kept here before its stations kept them: what a
    // station takes as its first of them, station/src/mesh/ways.ts), but one of still.fail's a workspace also added as its
    // own before it was still.fail's: kept as both, a station took it for neither (2026-11-16, 上海 in exampleorg-算法)
    const told = relays(this.#db.relays(this.#host.meshRelays()), true);
    const ours = told.relay_urls.map(sameUrl);
    const theirs = (raw: unknown) => parseRelays(raw).filter((u) => !ours.includes(sameUrl(u)));
    const hub = this.#host.stationHubFor(found as Array<{ workspace: unknown; rig: unknown; access?: unknown; hub_enabled: unknown }>);
    const [home, ...joined] = found.map(({ access, vault, relays: wsRelays, ways_off, hub_enabled: _hubEnabled, rig, enrolled_by, workspace_emoji, workspace_icon, ...row }) => {
      const garden = rig !== 1 && access !== "oneway" && this.#host.lockAllowsStation(row.workspace as string, station) ? this.#host.stationGardenFor(row.workspace as string) : null;
      return {
        ...(row as { workspace: string; workspace_name: string; name: string }),
        ...(typeof workspace_emoji === "string" && workspace_emoji !== "" ? { workspace_emoji } : {}),
        ...(typeof workspace_icon === "string" && workspace_icon !== "" ? { workspace_icon } : {}),
        ways: { relays: theirs(wsRelays), off: parseRelays(ways_off) },
        peers: this.#db.rows(`SELECT m.station AS id, m.name, s.version FROM station_members m LEFT JOIN stations s ON s.id = m.station WHERE m.workspace = ? AND m.rig IS NULL${this.#db.enterprise.hasOrgSchema ? " AND m.access IS NOT 'oneway'" : ""} ORDER BY m.enrolled_at, m.rowid`, row.workspace),
        ...(access === "oneway" ? { access, vault_allow: vault === 1, membership_excluded: true } : rig === 1 ? { rig: { owner: enrolled_by as string } } : this.#db.rigsTold(row.workspace as string)),
        revocations: this.#db.rows("SELECT kind, id, at FROM revocations WHERE workspace = ? AND at >= ?", row.workspace, since),
        lock: this.#host.lockHead(row.workspace as string),
        ...(this.#host.locked(row.workspace as string) ? { locked: true } : {}),
        ...(garden ? { garden } : {}),
        // (a workspace whose lock does not let this station in: named in none of its membership tokens, grants.ts)
        ...(rig !== 1 && !this.#host.lockAllowsStation(row.workspace as string, station) ? { membership_excluded: true } : {}),
      };
    });
    const { peers, revocations, lock, locked: __, ...row } = home! as typeof home & { locked?: true };
    // Every workspace's own relays after still.fail's (one endpoint, homed on any of them): a station from before them
    // keeps one more relay as it keeps the rest.
    // `stillfail_relays`: still.fail's alone, so a station tells them from its workspaces' own where one of those is
    // also one of still.fail's (station/src/mesh/ways.ts `stillFails`).
    const stillfail_relays = [...told.relay_urls];
    const relay_urls = [...told.relay_urls];
    const seenRelays = new Set(ours);
    for (const url of found.flatMap((w) => parseRelays(w.relays))) {
      const normalized = sameUrl(url);
      if (!seenRelays.has(normalized)) {
        seenRelays.add(normalized);
        relay_urls.push(url);
      }
    }
    return JSON.stringify({
      type: "state",
      ...(org ? { org } : {}),
      ...(controlledWorkspaces?.length ? { controlled_workspaces: controlledWorkspaces } : {}),
      ...(inboundControllers?.length ? { inbound_controllers: inboundControllers } : {}),
      peers,
      ...row,
      origin: this.#db.env.PUBLIC_ORIGIN,
      ...told,
      relay_urls,
      stillfail_relays,
      grant_keys: grantKeys(this.#db.env),
      revocations,
      lock,
      workspaces: joined,
      ...(hub ? { hub } : {}),
    });
  }

  #offline(station: string): void {
    if (this.presence(station).length) return;
    this.#db.run("UPDATE stations SET last_seen = ? WHERE id = ?", nowSeconds(), station);
  }

  /** "ping" is answered by the runtime; a station speaks otherwise only of the workspace locks: it asks for entries it
   * lacks (`lock.get {after}`, answered `{type: "lock", entries}`) or brings ones the cloud lacks (`lock.put`), of its
   * home's lock, or of another workspace's it is in that it names (`workspace`, said back with the entries); and of
   * the ways it keeps of a workspace it names (`ways.put`, #waysPut). */
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = ws.deserializeAttachment() as Attachment;
    if (typeof message !== "string" || !("station" in attachment)) return;
    await this.said(attachment.station, message, (frame) => {
      const latest = ws.deserializeAttachment() as Attachment | null;
      if (latest && "station" in latest) sendIfOpen(ws, frame);
    });
  }

  /** What a station said (here or on its object), answered with `send`. */
  async said(station: string, message: string, send: (frame: string) => void): Promise<void> {
    let body: {
      type?: unknown;
      id?: unknown;
      after?: unknown;
      entries?: unknown;
      workspace?: unknown;
      rig?: unknown;
      signed?: unknown;
      chain?: unknown;
      genesis?: unknown;
      root?: unknown;
      sub?: unknown;
      asks?: unknown;
      hashes?: unknown;
    };
    try {
      body = JSON.parse(message);
    } catch {
      return;
    }
    const all = this.#db.memberships(station);
    if (body.type === "rig_revoke.put") {
      if (all.length === 0) return;
      const ack = await handleRigRevokePut({
        env: this.#db.env,
        sender: station,
        rawBytesLength: new TextEncoder().encode(message).length,
        parsed: body,
        authorize: (sender, ws, rig, sub) => this.#host.rigRevokeAuthorize(sender, ws, rig, sub),
        onStored: (rig, pushFrame) => {
          for (const ws of this.presence(rig)) sendIfOpen(ws, pushFrame);
        },
      });
      send(ack);
      return;
    }
    if (body.type === "rig_revoke.sync") {
      if (all.length === 0) return;
      const after = typeof body.after === "number" && Number.isSafeInteger(body.after) && body.after >= 0 ? body.after : 0;
      const batch = await this.#db.env.STATIONS.getByName(station).rigRevokeSync(after);
      send(rigRevokeBatchFrame(batch));
      return;
    }
    const named = typeof body.workspace === "string" ? body.workspace : null;
    const workspace = named === null ? all[0] : all.includes(named) ? named : undefined;
    if (!workspace) return;
    if (body.type === "lock.get") {
      const after = Number.isSafeInteger(body.after) ? (body.after as number) : -1;
      // A station that holds a chain turned off since (it was offline then, and the lock was turned on again after):
      // the rest of that chain, its `disable` with it, so it lets that chain go by itself (it checks each entry).
      const off = typeof body.genesis === "string" ? this.#host.lockTurnedOff(workspace, body.genesis, after) : [];
      // The kept chain followed a moved one: the return said with it (`movedReturn`), for a station still pinned to the
      // moved chain to check against the owner's own log (it trusts nothing of it here).
      const head = off.length > 0 ? null : this.#host.lockHead(workspace);
      const movedReturn = head === null ? null : this.#host.movedReturn(workspace, head.genesis);
      send(JSON.stringify({ type: "lock", entries: off.length > 0 ? off : this.#host.lockAfter(workspace, after), ...(movedReturn ? { movedReturn } : {}), ...(named === null ? {} : { workspace }) }));
    } else if (body.type === "lock.put") {
      // On conflict the station gets the current head in a state frame.
      // (a `moved` it will not take, `handover_disabled`: answered with nothing, since its head said again would only have
      // the station put the same entries once more, for ever)
      await this.#host.appendLockInternal(workspace, body.entries).catch((error) => {
        if (!(error instanceof Error && (error.message === "handover_disabled" || error.message === "org_managed_no_lock"))) this.sendState(station);
      });
    } else if (body.type === "person_lock.get") {
      const valid = this.authorizePersonLockAsks(station, message);
      if (valid.length === 0) return;
      await Promise.allSettled(
        valid.map(async (q) => {
          try {
            const state = await readPersonalLockWithRetry(this.#db.env.ACCOUNTS, q);
            send(personLockReplyFrame(q, state));
          } catch (err) {
            console.warn(`person_lock.get failed for ${q.sub}: ${err instanceof Error ? err.message : String(err)}`);
            const retry = personLockRetryFrame(q);
            if (retry !== null) {
              try {
                send(retry);
              } catch {
                // Closing already; station syncs on reconnect.
              }
            }
          }
        }),
      );
    } else if (body.type === "ways.put" && named !== null) {
      this.#waysPut(station, workspace, body as Record<string, unknown>);
    }
  }

  /**
   * A workspace's ways as one of its stations keeps them (station/src/cloud/presence.ts `waysTeller`): theirs, kept here
   * for those that reach no station yet (an app from before the stations kept them; a browser or a device new to the
   * workspace, which learns its relays from `/v1/me` alone, 2026-11-16). The newest record kept, as the stations keep
   * it (`at`, then the larger station id: station/src/mesh/ways.ts); one of a rig's, which keeps none, not. Cleaned as
   * setRelays and setWay clean, never every relay off. Told only when the ways changed: each station says its record
   * again as its socket opens.
   */
  #waysPut(station: string, workspace: string, body: Record<string, unknown>): void {
    const { at, station: by } = body;
    if (!Number.isSafeInteger(at) || (at as number) < 0 || typeof by !== "string" || by.length > 128 || !Array.isArray(body.relays) || !Array.isArray(body.off)) return;
    const member = this.#db.one(
      `SELECT rig${this.#db.enterprise.hasOrgSchema ? ", access" : ""} FROM station_members WHERE station = ? AND workspace = ?`,
      station,
      workspace,
    );
    if (!member || member.rig === 1 || member.access === "oneway") return;
    const row = this.#db.one("SELECT relays, ways_off, ways_at, ways_station FROM workspaces WHERE id = ?", workspace);
    if (!row) return;
    const was = { at: row.ways_at as number | null, station: (row.ways_station as string | null) ?? "" };
    if (was.at !== null && !((at as number) > was.at || (at === was.at && by > was.station))) return;
    const currentRelays = this.#db.relays(this.#host.meshRelays());
    // Include temporarily quarantined official relays so station syncs never adopt them as custom relays or drop their `off` state.
    const allOurs = allRelayUrls(currentRelays);
    const insecure = this.#db.env.PUBLIC_ORIGIN.startsWith("http:");
    const list: string[] = [];
    for (const raw of body.relays) {
      const url = typeof raw === "string" && URL.canParse(raw.trim()) ? new URL(raw.trim()) : null;
      if (!url || !(url.protocol === "https:" || (insecure && url.protocol === "http:")) || url.username || url.password || url.search || url.hash) continue;
      const clean = url.href.replace(/\/+$/, "");
      if (list.length < MAX_RELAYS && !allOurs.some((u) => sameUrl(u) === sameUrl(clean)) && !list.some((u) => sameUrl(u) === sameUrl(clean))) list.push(clean);
    }
    // What is off: `ours`, a kind of way, or a relay of still.fail's or of its own (as listed); else nothing.
    let off: string[] = [];
    for (const w of body.off) {
      if (typeof w !== "string") continue;
      const id = w === "ours" || (WAY_KINDS as readonly string[]).includes(w) ? w : [...allOurs, ...list].find((u) => sameUrl(u) === sameUrl(w));
      if (id !== undefined && !off.includes(id)) off.push(id);
    }
    // (as the stations' keepRelayOn: still.fail's back on rather than none)
    if (!waysOf(currentRelays, list, off).some((w) => w.kind === "relay" && w.on)) off = off.filter((o) => o !== "ours" && !allOurs.some((u) => sameUrl(u) === sameUrl(o)));
    const nextRelays = list.length ? JSON.stringify(list) : null;
    const waysOff = off.length ? JSON.stringify(off) : null;
    this.#db.run("UPDATE workspaces SET relays = ?, ways_off = ?, ways_at = ?, ways_station = ? WHERE id = ?", nextRelays, waysOff, at as number, by, workspace);
    if (nextRelays !== ((row.relays as string | null) ?? null) || waysOff !== ((row.ways_off as string | null) ?? null)) this.#host.changed(workspace, true);
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    const attachment = ws.deserializeAttachment() as Attachment;
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code);
    } catch {
      // The runtime completed the close.
    }
    if ("station" in attachment && !attachment.dropped) this.#offline(attachment.station);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const attachment = ws.deserializeAttachment() as Attachment;
    if ("station" in attachment && !attachment.dropped) this.#offline(attachment.station);
  }

  async alarm(sweepFn: (now: number) => boolean): Promise<void> {
    try {
      this.#db.run("DELETE FROM activity_push WHERE expires <= ?", clock.now());
      const next = this.#db.rows("SELECT MIN(expires) AS at FROM activity_push")[0]?.at;
      if (typeof next === "number") await this.activityExpiry(next);
      if (sweepFn(Date.now())) await this.#earlier(Date.now() + SILENT_MS);
      this.flush();
      void this.#host.flushHubKicks().catch((err) => console.error("hub kick flush failed", err));
      await Promise.all(this.#sending.values());
    } finally {
      // Preserve later retries and any deadline an interrupted alarm write still owes.
      await this.arm();
    }
  }

  /** Drops station sockets silent at `now`; says whether any station is still connected. */
  sweep(now: number): boolean {
    let connected = false;
    for (const ws of this.#db.ctx.getWebSockets()) {
      if (!isSocketOpen(ws)) continue;
      const attachment = ws.deserializeAttachment() as Attachment;
      if (!("station" in attachment)) continue;
      const answered = this.#db.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
      if (now - Math.max(attachment.at, answered) > SILENT_MS) {
        this.drop(ws, CLOSE.silent, "silent");
        this.#offline(attachment.station);
      } else {
        connected = true;
        // (a token due whatever the state says, given for the state as it is now: membership.ts `membershipDue`)
        if (membershipDue(attachment, now)) void this.#member(ws, attachment.station, this.frame(attachment.station));
      }
    }
    return connected;
  }
}
