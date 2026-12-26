import { DurableObject } from "cloudflare:workers";
import { header } from "./compat";
import { EVENTS_PROTOCOLS, sockets, type Delivery } from "./directory";
import type { Env } from "./env";
import { noted, type SpanNotes } from "./tracing";
import { normalizeClassicPrefs } from "./classic";
import { isExperimentalKey, MAX_EXPERIMENTAL_KEYS, normalizeExperimentalPrefs } from "./experimental";
import { coordinatePersonal, extendReplacedRevoke, personalHead, PersonalLockRefused, validateExternalRetired, type PersonalEntry } from "./personal-lock";
import { CLASSIC_SWITCH_IDS, type ClassicPrefs, type ClassicState, type ExperimentalPrefs, type ExperimentalState, type LockHead } from "./types";
import { ACCESS_TTL_SEC, REFRESH_RETRY_SEC, clock, SESSION_IDLE_SEC, SESSION_TTL_SEC, bearerToken, denied, digest, limited, minuteLeft, nowSeconds, randomSecret, readJson, reply, seal, signToken, unseal, validId, verifyToken, type Claims, type EmailProof, type Identity, type Tokens } from "./auth";

const LIMITS = { sessions: 16, requestsPerMinute: 120, locksPerMinute: 360, credentialsPerMinute: 360 };
/** What of an account moves into another cloud (moveExport). */
const MOVED_KEYS = ["account", "personal-lock", "personal-lock-external-retired", "beta", "user-classic", "user-experimental"];
const CLASSIC_KEY_SET: ReadonlySet<string> = new Set(CLASSIC_SWITCH_IDS);
const USER_CLASSIC_KEY = "user-classic";
const MAX_CLASSIC_RECENT_OPS = 64;
const MAX_CLASSIC_OP_ID_LEN = 128;
type StoredClassicState = ClassicState & { recent_ops?: string[] };
const USER_EXPERIMENTAL_KEY = "user-experimental";
const MAX_EXPERIMENTAL_RECENT_OPS = 64;
const MAX_EXPERIMENTAL_OP_ID_LEN = 128;
type StoredExperimentalState = ExperimentalState & { recent_ops?: string[] };

function normalizeClassicOps(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item === "string" && item.length > 0 && item.length <= MAX_CLASSIC_OP_ID_LEN && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out.length > MAX_CLASSIC_RECENT_OPS ? out.slice(out.length - MAX_CLASSIC_RECENT_OPS) : out;
}
/** Per-root KV key prefix for retired personal-lock chains (monotonic, never FIFO-evicted). */
const REPLACED_ROOT_PREFIX = "personal-lock-root:";
/** Cap on external (never-active-in-Cloud) retired roots stored per account to bound KV growth without evicting existing tombstones. */
const MAX_EXTERNAL_RETIRED_ROOTS = 32;
/** The minutes requests are counted in (`charge`). */
type Quota = "quota" | "quota-lock" | "quota-credential";
type Retry = { hash: string; request: string; until: number; response: string };
/** Why a session ended, kept a while (the last 32) for the span of a refresh that finds it gone. */
type Ended = { id: string; at: number; why: "reused" | "logout" | "logout_all" | "removed" | "blocked" };
const ENDED_KEPT = 32;
/** How long an account holding an events socket is taken as seen (`events`): another socket opening meanwhile tells the Directory nothing. */
const SEEN_WINDOW_SEC = 3600;
type Session = {
  id: string;
  name: string;
  created: number;
  expires: number;
  idle: number;
  generation: number;
  refreshHash: string;
  retry?: Retry;
  /** When it last rotated (absent before it first did, and in sessions from before it was kept). */
  rotated?: number;
  /** One another app approved (`Handover`): which time of asking for it made its credential. */
  issue?: number;
};
/** A session made for a device another app of the person's let in (login.ts `approveDevice`): the session that did, and
 * which time this is that the attempt asks for it. An attempt asks again only where the answer before never went out. */
export type Handover = { approvedBy: string; issue: number };
/** Whose a refresh credential is (`confirmRefresh`): its session, its account, and whether that has all its sessions. */
export type Confirmed = { sid: string; identity: Identity; full: boolean };
type AccountData = Identity & { blocked: boolean; sessions: Session[]; ended?: Ended[] };
/** What `live` says of an access token: its session is live, over its requests a minute, or not let in where it asks. */
export type Live = boolean | "limited" | "not_beta";
/**
 * One account's sessions, and its devices' `/v1/events` sockets (hibernatable, so idle ones cost nothing), on which
 * what the Directory tells it is sent (directory.ts #deliver). What it may reach is the Directory's business.
 */
/** One of the person's apps in front (`POST /v1/presence`), as a push asks of it (push.ts `quieted`). */
export interface ActivePresence {
  sid: string;
  app: PresenceApp;
  workspace: string | null;
  /** The chat it shows, `<workspace>/<station>/<session>`; null on any other page. */
  chat: string | null;
}
export type PresenceApp = "desktop" | "web" | "android" | "ios";
const PRESENCE_APPS: ReadonlySet<string> = new Set(["desktop", "web", "android", "ios"]);
/** How long an app's word that it is in front holds without being said again (it says it every minute while it is). */
const PRESENCE_KEEP_MS = 90_000;
/** How often one account's apps may say where they are in a minute, apart from its account system's quota. */
const PRESENCE_PER_MINUTE = 120;

export class Account extends DurableObject<Env> {
  /**
   * Which of its sign-ins' apps are in front now, by session, kept in memory alone: never stored (nothing waits behind
   * the storage's gate for it) and never the Directory's. An object evicted forgets it, and pushes go as if none were.
   */
  #active = new Map<string, ActivePresence & { focused: boolean; expiresAt: number }>();
  #presenceMinute = { minute: -1, count: 0 };
  /** How many times it was told whether it is let into the test channel while this object lives (`beta`). */
  #betaTold = 0;
  /** Events sockets opening now (the Directory counts them already: `events`), and what it was told for them meanwhile. */
  #opening = 0;
  #toldMeanwhile: string[] = [];
  /**
   * When the Directory last noted a socket opening here (`events`), while one is open; and the noting under way, which
   * a socket opening meanwhile waits on rather than noting again. Each noting is a write on the Directory, which every
   * request waits behind: a second tab or device opening while one is open says nothing new.
   */
  #lastSeenAt: number | null = null;
  #openingPromise: Promise<number> | null = null;
  /**
   * This minute's requests of each quota (`charge`), counted in memory and never stored: a write on every request held
   * each answer of this object behind the storage's output gate, and a burst of a person's devices asking for
   * credentials together waited on each other's writes for seconds (2026-11-24: 24 to 30 of them answered in the same
   * millisecond, 2 to 7 s late). An object evicted forgets its counts, and the minute starts again.
   */
  #quotas = new Map<Quota, { minute: number; requests: number; seen: Set<string>; prevSeen: Set<string> }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    if (sockets.where(env) === "primary") this.handBack();
  }

  /** Rolled back (directory.ts `sockets`): its devices' sockets closed as a restarting service's, to reconnect onto the Directory. */
  protected handBack(): void {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(1012, "moved");
      } catch {
        // Closed already.
      }
    }
  }

  private data(): AccountData | undefined {
    return this.ctx.storage.kv.get<AccountData>("account");
  }
  private save(data: AccountData) {
    this.ctx.storage.kv.put("account", data);
  }
  private session(data: AccountData | undefined, claims: Pick<Claims, "sub" | "sid">): Session | undefined {
    const now = nowSeconds();
    return data && !data.blocked && data.sub === claims.sub ? data.sessions.find((s) => s.id === claims.sid && s.expires > now && s.idle > now) : undefined;
  }
  /**
   * One request more this minute, unless the minute's are used up. `quota-lock` is the minute of the locks (api.ts
   * `LOCK_ROUTE`), apart from the account system's own: they used up the minute a person's next change to a workspace
   * (a member added) was refused in (the locks' end to end, 2026-11-10: 44 of an account's 123). Each device reads a
   * lock again after every change to it, so what a few changes ask grows with a person's devices and workspaces: at 120
   * a minute too, a device's removal was refused (the same run, 2026-12-26: 155 asks within a minute, 125 of them those
   * reads, a few devices open in two workspaces). `quota-credential` is the minute of member credentials (api.ts
   * `CREDENTIAL_ROUTE`): each device asks one for every endpoint of every workspace's stations, which used up the
   * account system's minute (2026-11-23: 379 refused in 4 minutes, starving `GET /v1/workspaces/:id`).
   */
  private charge(of: Quota = "quota", requestId?: string): boolean {
    const minute = Math.floor(nowSeconds() / 60);
    const limit = of === "quota-credential" ? LIMITS.credentialsPerMinute : of === "quota-lock" ? LIMITS.locksPerMinute : LIMITS.requestsPerMinute;
    const old = this.#quotas.get(of);
    const quota =
      old?.minute === minute
        ? old
        : {
            minute,
            requests: 0,
            seen: new Set<string>(),
            prevSeen: old?.minute === minute - 1 ? old.seen : new Set<string>(),
          };
    if (requestId && (quota.seen.has(requestId) || quota.prevSeen.has(requestId))) {
      this.#quotas.set(of, quota);
      return true;
    }
    if (quota.requests >= limit) return false;
    quota.requests++;
    if (requestId) quota.seen.add(requestId);
    this.#quotas.set(of, quota);
    return true;
  }
  /** This minute's count of a quota (`charge`), as this object counts it. */
  protected quotaOf(of: Quota = "quota"): { minute: number; requests: number } | undefined {
    const quota = this.#quotas.get(of);
    return quota ? { minute: quota.minute, requests: quota.requests } : undefined;
  }

  /** What moves into another cloud (move.ts): the account and its sessions, its own lock (active + all retired roots), whether it is let into the
   * test channel; not this minute's counts. */
  moveExport(): Record<string, unknown> {
    const out: Record<string, unknown> = Object.fromEntries(MOVED_KEYS.flatMap((key) => {
      const value = this.ctx.storage.kv.get(key);
      return value === undefined ? [] : [[key, value]];
    }));
    for (const [key, value] of this.ctx.storage.kv.list<PersonalEntry[]>({ prefix: REPLACED_ROOT_PREFIX })) {
      out[key] = value;
    }
    return out;
  }

  /** What another cloud's moveExport said, in this one's place (what it does not say taken out). */
  async moveImport(kept: Record<string, unknown>): Promise<void> {
    this.#lastSeenAt = null;
    this.#active.clear();
    this.#betaTold++;
    for (const [key] of this.ctx.storage.kv.list({ prefix: REPLACED_ROOT_PREFIX })) {
      this.ctx.storage.kv.delete(key);
    }
    this.ctx.storage.kv.delete("personal-lock-replaced");
    this.#clearLegacyLockKeys();
    for (const key of MOVED_KEYS) {
      if (key in kept) this.ctx.storage.kv.put(key, kept[key]);
      else this.ctx.storage.kv.delete(key);
    }
    for (const [key, value] of Object.entries(kept)) {
      if (key.startsWith(REPLACED_ROOT_PREFIX)) this.ctx.storage.kv.put(key, value);
    }
    const legacy = kept["personal-lock-replaced"];
    if (legacy && typeof legacy === "object" && !Array.isArray(legacy)) {
      for (const [root, chain] of Object.entries(legacy as Record<string, unknown>)) {
        if (Array.isArray(chain) && chain.length > 0) this.ctx.storage.kv.put(`${REPLACED_ROOT_PREFIX}${root}`, chain);
      }
    }
    await this.schedule();
  }

  /** The person's own lock (personal-lock.ts): kept whole, read and written by themselves. */
  personalLock(): PersonalEntry[] {
    return this.ctx.storage.kv.get<PersonalEntry[]>("personal-lock") ?? [];
  }

  /** The person's own lock head and entries (or an archived retired root's chain when `root` is requested).
   * When `genesis` matches the resolved head and `after >= 0`, returns only entries with `seq > after` so DO RPCs stay small. */
  personalLockState(root?: string, genesis?: string, after?: number): { head: LockHead | null; entries: PersonalEntry[] } {
    const entries = this.personalLock();
    const head = personalHead(entries);
    let resolvedHead = head;
    let resolvedEntries = entries;
    if (typeof root === "string" && root.length > 0) {
      if (head?.genesis === root) {
        resolvedHead = head;
        resolvedEntries = entries;
      } else {
        const archived = this.#getReplacedPersonalLock(root);
        if (archived !== null) {
          resolvedHead = personalHead(archived);
          resolvedEntries = archived;
        } else {
          return { head: null, entries: [] };
        }
      }
    }
    if (
      typeof genesis === "string"
      && resolvedHead !== null
      && resolvedHead.genesis === genesis
      && typeof after === "number"
      && Number.isSafeInteger(after)
      && after >= 0
    ) {
      return { head: resolvedHead, entries: resolvedEntries.filter((e) => e.seq > after) };
    }
    return { head: resolvedHead, entries: resolvedEntries };
  }

  #getReplacedPersonalLock(root: string): PersonalEntry[] | null {
    const direct = this.ctx.storage.kv.get<PersonalEntry[]>(`${REPLACED_ROOT_PREFIX}${root}`);
    if (Array.isArray(direct) && direct.length > 0) return direct;
    const legacy = this.ctx.storage.kv.get<Record<string, PersonalEntry[]>>("personal-lock-replaced")?.[root];
    return Array.isArray(legacy) && legacy.length > 0 ? legacy : null;
  }

  #putReplacedPersonalLock(root: string, entries: PersonalEntry[], force = false): void {
    const prev = this.#getReplacedPersonalLock(root);
    if (!force && prev !== null && prev.length > entries.length) return;
    this.ctx.storage.kv.put(`${REPLACED_ROOT_PREFIX}${root}`, entries);
  }

  #clearLegacyLockKeys(): void {
    this.ctx.storage.kv.delete("personal-lock-strict");
    this.ctx.storage.kv.delete("personal-lock-aside");
  }

  /**
   * Coordinates entries for the person's own lock (`coordinatePersonal`), or linearly coordinates pure `device.remove`
   * revocations on an archived retired root (`opts.root`) without altering the active root.
   * Each genesis has a single monotonic history: retired roots are never evicted and can never be resurrected as the
   * active root with a shorter chain. Broadcasts `personal_lock` on `/v1/events` whenever either active or retired
   * root history advances.
   */
  appendPersonalLock(
    sub: string,
    entries: unknown,
    opts?: { replace?: string; root?: string; reconcile?: boolean },
  ):
    | { head: LockHead | null; entries: PersonalEntry[]; changed: boolean; replacedRoot?: true }
    | { refused: string; status: number; current?: { head: LockHead | null; entries: PersonalEntry[] } } {
    const state = { entries: this.personalLock() };
    const activeHead = personalHead(state.entries);
    if (typeof opts?.root === "string" && opts.root.length > 0 && activeHead?.genesis !== opts.root) {
      const archived = this.#getReplacedPersonalLock(opts.root);
      if (archived === null) {
        const rawArr = Array.isArray(entries) ? entries : [];
        const looksExternalRetired =
          rawArr.length > 0
          && (rawArr[0] as { seq?: unknown } | undefined)?.seq === 0
          && (rawArr[rawArr.length - 1] as { kind?: unknown } | undefined)?.kind === "chain.retire";
        if (!looksExternalRetired) {
          return {
            refused: "lock_conflict",
            status: 409,
            current: { head: activeHead, entries: state.entries },
          };
        }
        const external = this.ctx.storage.kv.get<string[]>("personal-lock-external-retired") ?? [];
        if (external.length >= MAX_EXTERNAL_RETIRED_ROOTS) {
          return {
            refused: "lock_refused",
            status: 409,
          };
        }
        try {
          const validated = validateExternalRetired(sub, opts.root, entries);
          const head = personalHead(validated);
          this.#clearLegacyLockKeys();
          this.#putReplacedPersonalLock(opts.root, validated);
          this.ctx.storage.kv.put("personal-lock-external-retired", [...external, opts.root]);
          this.#broadcastEvent({ type: "personal_lock", head });
          return { head, entries: validated, changed: true, replacedRoot: true };
        } catch (error) {
          if (error instanceof PersonalLockRefused) {
            return {
              refused: error.code,
              status: error.status,
              ...(error.conflict ? { current: { head: activeHead, entries: state.entries } } : {}),
            };
          }
          return { refused: (error as Error).message, status: 409 };
        }
      }
      try {
        const next = extendReplacedRevoke(sub, archived, entries, { reconcile: opts.reconcile });
        const head = personalHead(next.entries);
        if (next.changed) {
          this.#clearLegacyLockKeys();
          this.#putReplacedPersonalLock(opts.root, next.entries, next.reconciled === true);
          this.#broadcastEvent({ type: "personal_lock", head });
        }
        return { head, entries: next.entries, changed: next.changed, replacedRoot: true };
      } catch (error) {
        if (error instanceof PersonalLockRefused) {
          return {
            refused: error.code,
            status: error.status,
            ...(error.conflict ? { current: { head: personalHead(archived), entries: archived } } : {}),
          };
        }
        return { refused: (error as Error).message, status: 409 };
      }
    }
    try {
      const next = coordinatePersonal(sub, state, entries, opts);
      const nextHead = personalHead(next.entries);
      // Never resurrect a retired genesis as the active root (prevents rolling back an archived root's revocations).
      if (nextHead !== null && nextHead.genesis !== activeHead?.genesis && this.#getReplacedPersonalLock(nextHead.genesis) !== null) {
        return {
          refused: "lock_exists",
          status: 409,
          current: { head: activeHead, entries: state.entries },
        };
      }
      if (next.changed) {
        if (next.replaced && activeHead !== null && state.entries.length > 0) {
          this.#putReplacedPersonalLock(activeHead.genesis, state.entries);
        }
        this.ctx.storage.kv.put("personal-lock", next.entries);
        this.#clearLegacyLockKeys();
        this.#broadcastEvent({ type: "personal_lock", head: nextHead });
      }
      return { head: nextHead, entries: next.entries, changed: next.changed };
    } catch (error) {
      if (error instanceof PersonalLockRefused) {
        return {
          refused: error.code,
          status: error.status,
          ...(error.conflict ? { current: { head: personalHead(state.entries), entries: state.entries } } : {}),
        };
      }
      return { refused: (error as Error).message, status: 409 };
    }
  }

  #storedClassicState(): { classic: ClassicPrefs; rev: number; recent_ops: string[] } {
    const stored = this.ctx.storage.kv.get<StoredClassicState>(USER_CLASSIC_KEY);
    if (!stored || typeof stored.rev !== "number" || !Number.isFinite(stored.rev) || stored.rev < 0) {
      return { classic: {}, rev: 0, recent_ops: [] };
    }
    return {
      classic: normalizeClassicPrefs(stored.classic),
      rev: Math.floor(stored.rev),
      recent_ops: normalizeClassicOps(stored.recent_ops),
    };
  }

  /** The account's synced Classic mode switches (GET /v1/me/classic and `/v1/me`). */
  classicState(): ClassicState {
    const cur = this.#storedClassicState();
    return cur.rev <= 0 ? { classic: {}, rev: 0 } : { classic: cur.classic, rev: cur.rev };
  }

  /** Merge a per-key Classic mode patch, skipping keys whose `ops[key]` id was already applied, increment `rev` only on change, and notify connected devices. */
  patchClassic(rawPatch: unknown, rawOps?: unknown): { ok: true; classic: ClassicPrefs; rev: number; changed: boolean } | { ok: false; error: "invalid_classic" } {
    if (rawPatch === null || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
      return { ok: false, error: "invalid_classic" };
    }
    let ops: Record<string, string> | undefined;
    if (rawOps !== undefined) {
      if (rawOps === null || typeof rawOps !== "object" || Array.isArray(rawOps)) {
        return { ok: false, error: "invalid_classic" };
      }
      const opsObj = rawOps as Record<string, unknown>;
      ops = {};
      for (const key of Object.keys(opsObj)) {
        if (!CLASSIC_KEY_SET.has(key)) return { ok: false, error: "invalid_classic" };
        const opId = opsObj[key];
        if (typeof opId !== "string" || opId.length === 0 || opId.length > MAX_CLASSIC_OP_ID_LEN) {
          return { ok: false, error: "invalid_classic" };
        }
        ops[key] = opId;
      }
    }
    const patch = rawPatch as Record<string, unknown>;
    const keys = Object.keys(patch);
    for (const key of keys) {
      if (!CLASSIC_KEY_SET.has(key)) return { ok: false, error: "invalid_classic" };
      const value = patch[key];
      if (typeof value !== "boolean" && value !== null) return { ok: false, error: "invalid_classic" };
    }
    const cur = this.#storedClassicState();
    const seenOps = new Set(cur.recent_ops);
    const nextOps = [...cur.recent_ops];
    const merged: Record<string, unknown> = { ...cur.classic };
    let opsChanged = false;
    for (const key of keys) {
      const opId = ops && typeof ops[key] === "string" ? ops[key] : undefined;
      if (opId && seenOps.has(opId)) continue;
      if (patch[key] === true) merged[key] = true;
      else delete merged[key];
      if (opId) {
        seenOps.add(opId);
        nextOps.push(opId);
        opsChanged = true;
      }
    }
    if (nextOps.length > MAX_CLASSIC_RECENT_OPS) {
      nextOps.splice(0, nextOps.length - MAX_CLASSIC_RECENT_OPS);
    }
    const next = normalizeClassicPrefs(merged);
    const makeRecord = (classic: ClassicPrefs, rev: number): StoredClassicState =>
      nextOps.length > 0 ? { classic, rev, recent_ops: nextOps } : { classic, rev };
    const changed = CLASSIC_SWITCH_IDS.some((key) => Boolean(cur.classic[key]) !== Boolean(next[key]));
    if (!changed) {
      if (opsChanged) {
        this.ctx.storage.kv.put(USER_CLASSIC_KEY, makeRecord(cur.classic, cur.rev));
      }
      return { ok: true, classic: cur.classic, rev: cur.rev, changed: false };
    }
    const rev = cur.rev + 1;
    this.ctx.storage.kv.put(USER_CLASSIC_KEY, makeRecord(next, rev));
    this.#broadcastEvent({ type: "classic", classic: next, rev });
    return { ok: true, classic: next, rev, changed: true };
  }

  #storedExperimentalState(): { experimental: ExperimentalPrefs; rev: number; recent_ops: string[] } {
    const stored = this.ctx.storage.kv.get<StoredExperimentalState>(USER_EXPERIMENTAL_KEY);
    if (!stored || typeof stored.rev !== "number" || !Number.isFinite(stored.rev) || stored.rev < 0) {
      return { experimental: {}, rev: 0, recent_ops: [] };
    }
    return {
      experimental: normalizeExperimentalPrefs(stored.experimental),
      rev: Math.floor(stored.rev),
      recent_ops: normalizeClassicOps(stored.recent_ops),
    };
  }

  /** The account's synced Experimental switches (GET /v1/me/experimental and `/v1/me`). */
  experimentalState(): ExperimentalState {
    const cur = this.#storedExperimentalState();
    return cur.rev <= 0 ? { experimental: {}, rev: 0 } : { experimental: cur.experimental, rev: cur.rev };
  }

  /** Merge a per-key Experimental switch patch, preserving explicit `true`/`false`, skipping seen `ops[key]` ids, bumping `rev` only on change. */
  patchExperimental(rawPatch: unknown, rawOps?: unknown): { ok: true; experimental: ExperimentalPrefs; rev: number; changed: boolean } | { ok: false; error: "invalid_experimental" } {
    if (rawPatch === null || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
      return { ok: false, error: "invalid_experimental" };
    }
    let ops: Map<string, string> | undefined;
    if (rawOps !== undefined) {
      if (rawOps === null || typeof rawOps !== "object" || Array.isArray(rawOps)) {
        return { ok: false, error: "invalid_experimental" };
      }
      const opsObj = rawOps as Record<string, unknown>;
      ops = new Map<string, string>();
      for (const key of Object.keys(opsObj)) {
        if (!isExperimentalKey(key)) return { ok: false, error: "invalid_experimental" };
        const opId = opsObj[key];
        if (typeof opId !== "string" || opId.length === 0 || opId.length > MAX_EXPERIMENTAL_OP_ID_LEN) {
          return { ok: false, error: "invalid_experimental" };
        }
        ops.set(key, opId);
      }
    }
    const patch = rawPatch as Record<string, unknown>;
    const keys = Object.keys(patch);
    for (const key of keys) {
      if (!isExperimentalKey(key)) return { ok: false, error: "invalid_experimental" };
      const value = patch[key];
      if (typeof value !== "boolean" && value !== null) return { ok: false, error: "invalid_experimental" };
    }
    const cur = this.#storedExperimentalState();
    const seenOps = new Set(cur.recent_ops);
    const nextOps = [...cur.recent_ops];
    const merged = new Map<string, boolean>();
    for (const key of Object.keys(cur.experimental)) {
      if (Object.hasOwn(cur.experimental, key)) merged.set(key, cur.experimental[key]!);
    }
    let opsChanged = false;
    for (const key of keys) {
      const opId = ops?.get(key);
      if (opId && seenOps.has(opId)) continue;
      const value = patch[key];
      if (value === null) merged.delete(key);
      else merged.set(key, value as boolean);
      if (opId) {
        seenOps.add(opId);
        nextOps.push(opId);
        opsChanged = true;
      }
    }
    if (merged.size > MAX_EXPERIMENTAL_KEYS) {
      return { ok: false, error: "invalid_experimental" };
    }
    if (nextOps.length > MAX_EXPERIMENTAL_RECENT_OPS) {
      nextOps.splice(0, nextOps.length - MAX_EXPERIMENTAL_RECENT_OPS);
    }
    const next: ExperimentalPrefs = {};
    const sortedKeys = [...merged.keys()].sort();
    for (const key of sortedKeys) next[key] = merged.get(key)!;
    const makeRecord = (experimental: ExperimentalPrefs, rev: number): StoredExperimentalState =>
      nextOps.length > 0 ? { experimental, rev, recent_ops: nextOps } : { experimental, rev };
    const curKeys = Object.keys(cur.experimental);
    const changed = curKeys.length !== sortedKeys.length || sortedKeys.some((key) => !Object.hasOwn(cur.experimental, key) || cur.experimental[key] !== next[key]);
    if (!changed) {
      if (opsChanged) {
        this.ctx.storage.kv.put(USER_EXPERIMENTAL_KEY, makeRecord(cur.experimental, cur.rev));
      }
      return { ok: true, experimental: cur.experimental, rev: cur.rev, changed: false };
    }
    const rev = cur.rev + 1;
    this.ctx.storage.kv.put(USER_EXPERIMENTAL_KEY, makeRecord(next, rev));
    this.#broadcastEvent({ type: "experimental", experimental: next, rev });
    return { ok: true, experimental: next, rev, changed: true };
  }

  #broadcastEvent(event: { type: "personal_lock"; head: LockHead | null } | { type: "classic"; classic: ClassicPrefs; rev: number } | { type: "experimental"; experimental: ExperimentalPrefs; rev: number } | { type: "login_sessions" }): void {
    const frame = JSON.stringify(event);
    for (const ws of this.#liveSockets()) this.#send(ws, [frame]);
    if (this.#opening > 0) this.#toldMeanwhile.push(frame);
  }

  /** A new access credential for the session. */
  private async access(data: AccountData, session: Session): Promise<{ access_token: string; expires_at: number }> {
    const now = nowSeconds();
    const expires = Math.min(now + ACCESS_TTL_SEC, session.expires, session.idle);
    const claims = { sub: data.sub, email: data.email, name: data.name ?? "", sid: session.id };
    return { access_token: await signToken(this.env, "access", claims, expires, now), expires_at: expires };
  }

  private async mint(data: AccountData, session: Session): Promise<Tokens> {
    const now = nowSeconds();
    const claims = { sub: data.sub, email: data.email, name: data.name ?? "", sid: session.id };
    const { access_token: access, expires_at: expires } = await this.access(data, session);
    const refresh = await signToken(
      this.env,
      "refresh",
      {
        ...claims,
        gen: session.generation,
        nonce: randomSecret(),
      },
      session.expires,
      now,
    );
    return {
      access_token: access,
      refresh_token: refresh,
      token_type: "Bearer",
      subject: data.sub,
      email: data.email,
      name: data.name ?? "",
      session_id: session.id,
      expires_at: expires,
      session_expires_at: session.expires,
      refresh_expires_at: session.idle,
    };
  }

  /** `shared`: an account several people sign in to (App Store review's, password.ts): a new session ends its oldest
   * when there are as many as it may have, rather than being refused. */
  async create(identity: Identity, id: string, name: string, shared = false, proof?: EmailProof, handover?: Handover): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const now = nowSeconds();
      const existing = this.data();
      if (!existing) {
        const profile = await this.env.DIRECTORY.getByName("primary").identityProfile(identity.sub);
        if (profile?.blocked) return reply({ error: "account_blocked" }, 403);
      }
      const data = existing ?? { ...identity, blocked: false, sessions: [] };
      if (data.sub !== identity.sub || !validId(id) || name.length > 80) return denied();
      if (data.blocked) return reply({ error: "account_blocked" }, 403);
      await this.prune(data);
      // (before the sessions are counted: the one asked for again may be the last there is room for)
      if (handover) {
        const again = await this.handedOver(data, id, handover);
        if (again) return again;
      }
      if (shared)
        for (const old of [...data.sessions].sort((a, b) => a.created - b.created).slice(0, Math.max(0, data.sessions.length - LIMITS.sessions + 1)))
          await this.revoke(data, old.id, "removed");
      // (not charged to the account's requests a minute: what its other devices ask must not keep the person from
      // signing in a new one; sign-in has its own limits, login.ts's by address and the sessions an account may have)
      // (a code of its own, not `limited`: waiting makes no room, only signing out a device does)
      if (data.sessions.length >= LIMITS.sessions) return reply({ error: "too_many_sessions" }, 429);
      data.email = identity.email;
      data.name = identity.name || data.name;
      data.picture = identity.picture || data.picture;
      await this.env.DIRECTORY.getByName("primary").upsertUser({ ...identity, name: data.name, picture: data.picture }, proof);
      const session: Session = {
        id,
        name,
        created: now,
        expires: now + SESSION_TTL_SEC,
        idle: now + SESSION_IDLE_SEC,
        generation: 0,
        refreshHash: "",
        ...(handover ? { issue: handover.issue } : {}),
      };
      const tokens = await this.mint(data, session);
      session.refreshHash = await digest(tokens.refresh_token);
      data.sessions.push(session);
      this.save(data);
      this.#broadcastEvent({ type: "login_sessions" });
      await this.schedule();
      return reply(tokens);
    });
  }

  /**
   * A session another app approved, asked for: what to answer where it is not simply to be made. The one there already
   * is told apart in this order, as a late ask from before must neither end nor change the one the device has: ended
   * meanwhile, in use, or made by this ask or a later one. Only then whether whoever approved it is still signed in
   * (`prune` ran: expired or idle is not), and one whose credential never went out is given another in its place.
   * The Directory is told of neither: it refuses by the session's id, the new credential with the old.
   */
  private async handedOver(data: AccountData, id: string, { approvedBy, issue }: Handover): Promise<Response | null> {
    const made = data.sessions.find((s) => s.id === id);
    if (!made && data.ended?.some((e) => e.id === id)) return denied();
    if (made && (made.generation > 0 || made.rotated !== undefined)) return reply({ error: "session_in_use" }, 409);
    if (made && issue <= (made.issue ?? 0)) return reply({ error: "login_superseded" }, 409);
    if (!data.sessions.some((s) => s.id === approvedBy)) {
      if (made) {
        data.sessions = data.sessions.filter((s) => s !== made);
        data.ended = [...(data.ended ?? []), { id, at: nowSeconds(), why: "removed" as const }].slice(-ENDED_KEPT);
        this.save(data);
        this.#broadcastEvent({ type: "login_sessions" });
        await this.schedule();
      }
      return denied();
    }
    if (!made) return null;
    const tokens = await this.mint(data, made);
    made.refreshHash = await digest(tokens.refresh_token);
    made.issue = issue;
    this.save(data);
    return reply(tokens);
  }

  /** A session whose credential never went out (login.ts `revokeApproval`) let go of, and never made by an ask still on
   * its way. */
  async discard(id: string): Promise<void> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const data = this.data();
      if (!data) return;
      if (data.sessions.some((s) => s.id === id)) await this.revoke(data, id, "removed");
      else {
        data.ended = [...(data.ended ?? []), { id, at: nowSeconds(), why: "removed" as const }].slice(-ENDED_KEPT);
        this.save(data);
      }
      await this.schedule();
    });
  }

  /** Whose refresh credential `token` is, where it is its session's current one; null for any other. It only reads: one
   * rotated already is no reuse here, and ends nothing. */
  async confirmRefresh(token: string): Promise<Confirmed | null> {
    const claims = await verifyToken(this.env, token, "refresh");
    if (!claims) return null;
    const hash = await digest(token);
    const data = this.data();
    const session = this.session(data, claims);
    if (!data || !session || session.refreshHash !== hash || session.generation !== claims.gen) return null;
    const now = nowSeconds();
    return {
      sid: session.id,
      identity: { sub: data.sub, email: data.email, name: data.name, picture: data.picture },
      full: data.sessions.filter((s) => s.expires > now && s.idle > now).length >= LIMITS.sessions,
    };
  }

  async refresh(token: string, requestId: string): Promise<Response> {
    const claims = await verifyToken(this.env, token, "refresh");
    if (!claims || !validId(requestId)) return denied();
    const hash = await digest(token);
    // Its span says whose session it was and what became of the refresh (signing out).
    const notes: SpanNotes = { "stillfail.account": claims.sub, "stillfail.session": claims.sid, "stillfail.auth.presented_generation": claims.gen ?? -1 };
    const outcome = (response: Response, what: string, more: SpanNotes = {}) => noted(response, { ...notes, "stillfail.auth.outcome": what, ...more });
    return this.ctx.blockConcurrencyWhile(async () => {
      const data = this.data();
      const session = this.session(data, claims);
      if (!session || !data) return outcome(denied(), "no_session", this.gone(data, claims));
      if (!this.charge()) return outcome(limited(minuteLeft()), "limited");
      const now = nowSeconds();
      const rotated: SpanNotes = session.rotated === undefined ? {} : { "stillfail.auth.rotated_ago": now - session.rotated };
      // The credential that just rotated, while what it rotated to has not been used (that would have rotated again and
      // replaced this retry): an interrupted rotation, or another client of the same device (a second tab's core, say)
      // racing this one. Both get the same new credentials; not reuse. Later than the retry window too: a phone that
      // slept with the answer on its way sends the same request again minutes later (2026-10-03, 142 s), and it never
      // got the credential it is now offered, so nobody else can have used it. Its access credential is made again.
      if (session.retry?.hash === hash) {
        let answer: Tokens;
        try {
          answer = await unseal(this.env, session.retry.response);
        } catch {
          return outcome(reply({ error: "retry_unreadable" }, 503), "retry_unreadable", rotated);
        }
        if (session.retry.until > now) return outcome(reply(answer), "retried", rotated);
        return outcome(reply({ ...answer, ...(await this.access(data, session)) }), "retried_late", rotated);
      }
      if (session.refreshHash !== hash || session.generation !== claims.gen) {
        // A validly signed older refresh credential outside the exact retry is
        // evidence of reuse. Revoke the family, including its access credentials.
        await this.revoke(data, session.id, "reused");
        await this.schedule();
        return outcome(reply({ error: "refresh_reused" }, 401), "reused", { "stillfail.auth.generation": session.generation, ...rotated });
      }
      session.generation++;
      session.rotated = now;
      // A session in use lives on: its lifetime counts from its last refresh, not from signing in, so one used every
      // day is never signed out in the middle of it (2026-10-31). Unused, it still ends after SESSION_IDLE_SEC.
      session.expires = now + SESSION_TTL_SEC;
      session.idle = Math.min(session.expires, now + SESSION_IDLE_SEC);
      const tokens = await this.mint(data, session);
      session.retry = {
        hash,
        request: requestId,
        until: nowSeconds() + REFRESH_RETRY_SEC,
        response: await seal(this.env, tokens, session.expires),
      };
      session.refreshHash = await digest(tokens.refresh_token);
      this.save(data);
      await this.schedule();
      return outcome(reply(tokens), "rotated", { "stillfail.auth.generation": session.generation, ...rotated });
    });
  }

  /** Why a refresh found no live session, for its span. */
  private gone(data: AccountData | undefined, claims: Claims): SpanNotes {
    if (!data) return { "stillfail.auth.gone": "no_account" };
    if (data.blocked) return { "stillfail.auth.gone": "blocked" };
    const now = nowSeconds();
    const ended = [...(data.ended ?? [])].reverse().find((e) => e.id === claims.sid);
    if (ended) return { "stillfail.auth.gone": ended.why, "stillfail.auth.ended_ago": now - ended.at };
    const session = data.sessions.find((s) => s.id === claims.sid);
    if (session) return { "stillfail.auth.gone": session.expires <= now ? "expired" : "idle" };
    // Pruned once it expired or idled out, or ended before endings were kept.
    return { "stillfail.auth.gone": "unknown" };
  }

  /** Ends one session, or all of them; the stations of the account's workspaces stop taking their credentials too. */
  private async revoke(data: AccountData, id: string | undefined, why: Ended["why"]) {
    const now = nowSeconds();
    const ending = id ? data.sessions.filter((s) => s.id === id) : data.sessions;
    data.ended = [...(data.ended ?? []), ...ending.map((s) => ({ id: s.id, at: now, why }))].slice(-ENDED_KEPT);
    data.sessions = id ? data.sessions.filter((s) => s.id !== id) : [];
    if (id) this.#active.delete(id);
    else this.#active.clear();
    this.save(data);
    // (to the devices left: the sockets of what ended are closed first)
    if (ending.length > 0) this.#broadcastEvent({ type: "login_sessions" });
    else this.#liveSockets();
    await this.env.DIRECTORY.getByName("primary").revokeSessions(data.sub, id ? [id] : null);
  }

  async logout(token: string, all: boolean): Promise<Response> {
    const claims = await verifyToken(this.env, token, "refresh");
    if (!claims) return denied();
    // Even a previously rotated credential may revoke its own session; it may
    // revoke other sessions only while it is the current refresh credential.
    const hash = await digest(token);
    return this.ctx.blockConcurrencyWhile(async () => {
      const data = this.data();
      if (!data || data.sub !== claims.sub) return denied();
      const session = this.session(data, claims);
      if (all && (!session || session.refreshHash !== hash)) return denied();
      await this.revoke(data, all ? undefined : claims.sid, all ? "logout_all" : "logout");
      await this.schedule();
      return reply({ revoked: true, scope: all ? "account" : "session" });
    });
  }

  /** The account deleted itself (DELETE /v1/me, once the Directory let it go): every session ends and nothing of it is kept. */
  async erase(): Promise<void> {
    return this.ctx.blockConcurrencyWhile(async () => {
      this.#betaTold++;
      const data = this.data();
      if (data) await this.revoke(data, undefined, "removed");
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      this.#lastSeenAt = null;
      this.#active.clear();
      this.#toldMeanwhile = [];
      this.#quotas.clear();
      this.#presenceMinute = { minute: -1, count: 0 };
      this.#liveSockets();
    });
  }

  async administer(blocked: boolean): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const data = this.data();
      if (!data) return reply({ error: "account_not_found" }, 404);
      data.blocked = blocked;
      if (blocked) await this.revoke(data, undefined, "blocked");
      else this.save(data);
      await this.schedule();
      return reply({ blocked: data.blocked });
    });
  }

  private async prune(data: AccountData) {
    const now = nowSeconds();
    const ended = data.sessions.filter((s) => s.expires <= now || s.idle <= now).map((s) => s.id);
    if (ended.length === 0) return;
    data.sessions = data.sessions.filter((s) => s.expires > now && s.idle > now);
    for (const id of ended) this.#active.delete(id);
    this.#liveSockets();
    // Keep the ended ids until the Directory has taken them: a failed call must leave the next alarm able to retry.
    await this.env.DIRECTORY.getByName("primary").revokeSessions(data.sub, ended);
    this.save(data);
    this.#broadcastEvent({ type: "login_sessions" });
  }
  private async schedule() {
    const data = this.data();
    const deadlines = data && Array.isArray(data.sessions) ? data.sessions.flatMap((s) => [s.expires, s.idle]) : [];
    if (deadlines.length) await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, Math.min(...deadlines) * 1000));
    else await this.ctx.storage.deleteAlarm();
  }
  async alarm() {
    return this.ctx.blockConcurrencyWhile(async () => {
      const data = this.data();
      if (data) {
        await this.prune(data);
        await this.schedule();
      }
    });
  }

  /**
   * Whether an access token's session is still live (not logged out, blocked or expired); `limited` when it is, but
   * over its requests a minute (`quota`: `true` the locks' minute, `"credential"` the credentials', `charge`); on the
   * test channel (`testChannel`), `not_beta` for an account not let in. An object from before takes `"credential"` as
   * the locks' minute, which still keeps the account system's.
   */
  async live(claims: Claims, testChannel = false, quota: boolean | "credential" = false, requestId?: string): Promise<Live> {
    if (!this.session(this.data(), claims)) return false;
    if (testChannel) {
      const allowed = await this.beta(claims.sub);
      if (!this.session(this.data(), claims)) return false;
      if (!allowed) return "not_beta";
    }
    const bucket = quota === "credential" ? "quota-credential" : quota ? "quota-lock" : "quota";
    return this.charge(bucket, requestId) ? true : "limited";
  }

  /** Read-only status and profile for scoped identity assertions (never creates an account or session). */
  identityStatus(): { blocked: boolean; name: string; picture: string } | null {
    const data = this.data();
    if (!data) return null;
    return { blocked: data.blocked, name: data.name ?? "", picture: data.picture ?? "" };
  }

  /** Whether an access token's session is still live, not charged to the account's requests a minute: for what has
   * a budget of its own (telemetry, tracing.ts's by sender), so that it uses up none of the account system's. */
  signedIn(claims: Pick<Claims, "sub" | "sid">): boolean {
    return this.session(this.data(), claims) !== undefined;
  }

  /** Whether it is let into the test channel: asked of the Directory once, then told as it changes (`deliver`). */
  private async beta(sub: string): Promise<boolean> {
    const kept = this.ctx.storage.kv.get<boolean>("beta");
    if (kept !== undefined) return kept;
    const told = this.#betaTold;
    const beta = await this.env.DIRECTORY.getByName("primary").isBeta(sub);
    if (told === this.#betaTold) this.ctx.storage.kv.put("beta", beta);
    return beta;
  }

  /** What the Directory tells it (directory.ts #deliver): sent on its devices' sockets; whether it holds any. */
  deliver(_sub: string, body: Delivery): { live: boolean } {
    if (body.beta !== undefined) {
      this.#betaTold++;
      this.ctx.storage.kv.put("beta", body.beta);
    }
    const open = this.#liveSockets();
    for (const ws of open) this.#send(ws, body.frames ?? []);
    // One opening is told as it opens, and is a socket already to the Directory, which would else stop telling it.
    if (this.#opening > 0) this.#toldMeanwhile.push(...(body.frames ?? []));
    return { live: open.length > 0 || this.#opening > 0 };
  }

  /** A connection belongs to its sign-in session, including after hibernation or a revocation. */
  #liveSockets(): WebSocket[] {
    const data = this.data();
    return this.ctx.getWebSockets().filter((ws) => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      const claims = ws.deserializeAttachment() as Pick<Claims, "sub" | "sid"> | null;
      if (claims && this.session(data, claims)) return true;
      // Connections from before the session was kept reconnect and are checked there too.
      try {
        ws.close(1008, "session ended");
      } catch {
        // Closed already.
      }
      return false;
    });
  }

  #send(ws: WebSocket, frames: string[]): void {
    for (const frame of frames) {
      try {
        ws.send(frame);
      } catch {
        // Closing already; its device reconnects and reads it all again.
      }
    }
  }

  /**
   * A device's events socket, which the Worker checked the access token's signature of (its session, `x-stillfail-sub`
   * and `-sid`, is checked here; the subprotocol to select in `-protocol`; `-channel` beta on the test channel).
   * The Directory notes the device was seen, and tells this object what its devices are to hear from then on.
   */
  private async events(request: Request): Promise<Response> {
    const claims = { sub: header(request, "sub") ?? "", sid: header(request, "sid") ?? "" };
    if (!this.session(this.data(), claims)) return denied();
    if (header(request, "channel") === "beta") {
      const allowed = await this.beta(claims.sub);
      if (!this.session(this.data(), claims)) return denied();
      if (!allowed) return reply({ error: "not_beta" }, 403);
    }
    if (!this.charge("quota", header(request, "request-id") ?? undefined)) return limited(minuteLeft());
    const now = nowSeconds();
    // Another socket while one is open and was noted within the window: the Directory tells this object already, and
    // nothing is awaited, so nothing can come between.
    if (this.#liveSockets().length > 0 && this.ctx.storage.kv.get<number>("events-gen") !== undefined && this.#lastSeenAt !== null && now >= this.#lastSeenAt && now - this.#lastSeenAt < SEEN_WINDOW_SEC) {
      return this.#accept(request, claims);
    }
    this.#opening++;
    let gen: number;
    try {
      gen = await this.#noteOpened(claims.sub);
    } catch (error) {
      if (--this.#opening === 0) this.#toldMeanwhile = [];
      throw error;
    }
    this.#opening--;
    // The latest opening's, whichever answer came last (sockets opening together, given one, write it once).
    const kept = this.ctx.storage.kv.get<number>("events-gen");
    const latest = Math.max(gen, kept ?? 0);
    if (latest !== kept) this.ctx.storage.kv.put("events-gen", latest);
    // A revocation may have completed while the Directory was noting this opening. Nothing queued for it may leak.
    if (!this.session(this.data(), claims)) {
      if (this.#opening === 0) {
        this.#toldMeanwhile = [];
        if (this.#liveSockets().length === 0) {
          this.#lastSeenAt = null;
          await this.env.DIRECTORY.getByName("primary").closed(claims.sub, latest);
        }
      }
      return denied();
    }
    this.#lastSeenAt = nowSeconds();
    return this.#accept(request, claims);
  }

  /** The socket itself, told what came for the sockets opening meanwhile. */
  #accept(request: Request, claims: { sub: string; sid: string }): Response {
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({ sub: claims.sub, sid: claims.sid });
    this.#send(pair[1], this.#toldMeanwhile);
    if (this.#opening === 0) this.#toldMeanwhile = [];
    return new Response(null, { status: 101, webSocket: pair[0], headers: { "sec-websocket-protocol": header(request, "protocol") ?? EVENTS_PROTOCOLS[0] } });
  }

  /** The Directory's noting under way, or a new one: sockets opening together are noted once. */
  #noteOpened(sub: string): Promise<number> {
    if (this.#openingPromise) return this.#openingPromise;
    const p: Promise<number> = this.opened(sub).finally(() => {
      if (this.#openingPromise === p) this.#openingPromise = null;
    });
    this.#openingPromise = p;
    return p;
  }

  /** The Directory notes a socket opening here, and says which opening it is (a test makes its answer late). */
  protected async opened(sub: string): Promise<number> {
    return this.env.DIRECTORY.getByName("primary").seen(sub);
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code);
    } catch {
      // The runtime completed the close.
    }
    await this.#closed(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.#closed(ws);
  }

  /** Its last socket gone: the Directory need not tell it what is for them (the latest opening's, so not one after). */
  async #closed(gone: WebSocket): Promise<void> {
    // (an app whose events socket went is not in front any more, unless the same sign-in keeps another open)
    const att = gone.deserializeAttachment() as { sub?: string; sid?: string } | null;
    const goneSid = att?.sid;
    if (goneSid && !this.ctx.getWebSockets().some((ws) => ws !== gone && ws.readyState === WebSocket.OPEN && (ws.deserializeAttachment() as { sid?: string } | null)?.sid === goneSid)) this.#active.delete(goneSid);
    if (this.ctx.getWebSockets().some((ws) => ws !== gone && ws.readyState === WebSocket.OPEN)) return;
    this.#lastSeenAt = null;
    const gen = this.ctx.storage.kv.get<number>("events-gen");
    if (att?.sub && gen !== undefined) await this.env.DIRECTORY.getByName("primary").closed(att.sub, gen);
  }

  /**
   * `POST /v1/presence` (api.ts): a desktop or web app says it is in front (`focused`, the workspace and chat it shows)
   * or not any more. Held in memory for PRESENCE_KEEP_MS, gone at once as it says it is not, as its session ends or its
   * last events socket closes. Its own minute's budget, never the account system's. An HTTP status: 204, 400, 401 or 429.
   */
  presence(claims: Pick<Claims, "sub" | "sid">, input: Record<string, unknown>): number {
    if (!this.session(this.data(), claims)) return 401;
    const now = clock.now();
    const minute = Math.floor(now / 60_000);
    if (this.#presenceMinute.minute !== minute) this.#presenceMinute = { minute, count: 0 };
    if (++this.#presenceMinute.count > PRESENCE_PER_MINUTE) return 429;
    if (typeof input.focused !== "boolean" || typeof input.app !== "string" || !PRESENCE_APPS.has(input.app)) return 400;
    const short = (v: unknown, most: number): string | null => (typeof v === "string" && v.length > 0 && v.length <= most ? v : null);
    if (!input.focused) {
      this.#active.delete(claims.sid);
      return 204;
    }
    this.#active.set(claims.sid, {
      sid: claims.sid,
      app: input.app as PresenceApp,
      focused: true,
      workspace: short(input.workspace, 64),
      chat: short(input.chat, 700),
      expiresAt: now + PRESENCE_KEEP_MS,
    });
    return 204;
  }

  /** Its apps in front now (`presence`), those not said again within PRESENCE_KEEP_MS or whose session ended let go: what a push asks (push.ts). */
  activePresence(): ActivePresence[] {
    if (this.#active.size === 0) return [];
    const now = clock.now();
    const nowSec = nowSeconds();
    const data = this.data();
    const live =
      data && !data.blocked
        ? new Set(data.sessions.filter((s) => s.expires > nowSec && s.idle > nowSec).map((s) => s.id))
        : null;
    const out: ActivePresence[] = [];
    for (const [sid, a] of this.#active) {
      if (a.expiresAt <= now || !live?.has(sid)) this.#active.delete(sid);
      else out.push({ sid: a.sid, app: a.app, workspace: a.workspace, chat: a.chat });
    }
    return out;
  }

  /** Active sign-in sessions for operator console reads (read-only, never exposes tokens). */
  adminSessions(): { id: string; name: string; created_at: number; expires_at: number; refresh_expires_at: number }[] {
    const data = this.data();
    if (!data) return [];
    const now = nowSeconds();
    return data.sessions
      .filter((s) => s.expires > now && s.idle > now)
      .map((s) => ({
        id: s.id,
        name: s.name,
        created_at: s.created,
        expires_at: s.expires,
        refresh_expires_at: s.idle,
      }));
  }

  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === "/events") return this.events(request);
    const token = bearerToken(request);
    const claims = token ? await verifyToken(this.env, token, "access") : null;
    if (!claims) return denied();
    const path = new URL(request.url).pathname;
    const target = /^\/v1\/auth\/sessions\/([0-7][0-9A-HJKMNP-TV-Z]{25})$/.exec(path)?.[1];
    if (target && request.method === "DELETE") {
      return this.ctx.blockConcurrencyWhile(async () => {
        const data = this.data();
        if (!this.session(data, claims)) return denied();
        if (!this.charge()) return limited(minuteLeft());
        await this.revoke(data!, target, "removed");
        await this.schedule();
        return reply({ revoked: true });
      });
    }
    const data = this.data();
    if (!this.session(data, claims)) return denied();
    if (!this.charge()) return limited(minuteLeft());
    if (path === "/v1/auth/session" && request.method === "GET")
      return reply({
        subject: claims.sub,
        email: data!.email,
        name: data!.name ?? "",
        picture: data!.picture ?? "",
        session_id: claims.sid,
        expires_at: claims.exp,
      });
    if (path === "/v1/auth/sessions" && request.method === "GET")
      return reply({
        sessions: data!.sessions
          .filter((s) => s.expires > nowSeconds() && s.idle > nowSeconds())
          .map((s) => ({
            id: s.id,
            name: s.name,
            created_at: s.created,
            expires_at: s.expires,
            refresh_expires_at: s.idle,
            current: s.id === claims.sid,
          })),
      });
    return reply({ error: "not_found" }, 404);
  }
}
