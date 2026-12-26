// Monoid Hub configuration, dynamic ML-DSA-87 signing key lifecycle, per-workspace allowlist,
// and zero-secret ML-DSA-87 Hub identity verification — all managed in Directory SQLite.
import { ulid } from "ulid";
import { clock, nowSeconds } from "../auth";
import { generateHubSigningSeed, hubKickUrl, hubPublicKeyFromSeed, normalizeHubUrl, signHubKickJwtWithSeed, validKeyHex } from "../grants";
import {
  fetchHubIdentityKeys,
  hubIdentityOrigin,
  normalizeCloudOrigin,
  parseHubServiceJwt,
  verifyHubServiceJwtSignature,
} from "../hub-identity";
import type { AdminHubConfig, AdminHubMode, HubPublicKeyEntry, WorkspaceTransportMode } from "../types";
import type { DirectoryDb, DirectoryHost } from "./db";
import { LIST, OUTBOX_MAX_DELAY, fail, parseTransportMode } from "./types";

/** Previous ML-DSA-87 public key stays published for 24 h after rotation (2× the 12 h Hub JWT TTL). */
export const HUB_KEY_ROTATION_GRACE_SEC = 24 * 60 * 60;

const HUB_IDENTITY_TTL_MS = 5 * 60 * 1000;
const HUB_IDENTITY_REFRESH_COOLDOWN_MS = 10 * 1000;
const HUB_WAKE_JTI_SKEW_SEC = 30;

type HubKeyLookup =
  | { status: "ok"; publicKey: string }
  | { status: "unknown" }
  | { status: "unavailable" };

export type HubServiceVerifyResult = "ok" | "unauthorized" | "unavailable";

const MODES: readonly AdminHubMode[] = ["off", "allowlist", "all"];

type HubRow = {
  url: string;
  mode: AdminHubMode;
  signing_seed: string;
  key_id: string;
  prev_public_key: string | null;
  prev_key_id: string | null;
  prev_expires_at: number | null;
  updated_at: number;
  updated_by: string;
};

export interface HubTokenMaterial {
  hubUrl: string;
  seed: string;
  keyId: string;
  /** Snapshot issued-at timestamp (integer seconds) fixed when reading authorization state. */
  iat: number;
  workspaces: string[];
  adminWorkspaces?: string[];
  readOnly?: boolean;
  /** Enterprise org workspaces included in `workspaces`. Omitted for pure personal tokens. */
  orgWorkspaces?: string[];
  /** The soonest an org workspace it names lets its member in until, by an org's rules (directory/orgs.ts `credentialLimit`). */
  expiresAt?: number;
}

export class DirectoryHub {
  #db: DirectoryDb;
  #host: DirectoryHost;
  #pubCache: { keyId: string; publicKey: string } | null = null;
  #identityGen = 0;
  #identityCache: { origin: string; gen: number; fetchedAtMs: number; keys: Map<string, string> } | null = null;
  #identityInFlight: { origin: string; gen: number; promise: Promise<Map<string, string> | null> } | null = null;
  #identityLastAttemptMs = 0;
  #identityLastRefreshFailed = false;
  #kickSoon: Promise<void> | null = null;
  #kickFlushing: Promise<void> | null = null;
  #kickRerun = false;

  constructor(db: DirectoryDb, host: DirectoryHost) {
    this.#db = db;
    this.#host = host;
  }

  #publicKeyFor(row: HubRow): string {
    if (this.#pubCache && this.#pubCache.keyId === row.key_id) return this.#pubCache.publicKey;
    const publicKey = hubPublicKeyFromSeed(row.signing_seed);
    this.#pubCache = { keyId: row.key_id, publicKey };
    return publicKey;
  }

  /** Reads the singleton `hub_config` row, lazily generating a fresh 32-byte ML-DSA-87 seed on first access. */
  #row(): HubRow {
    const existing = this.#db.one(
      "SELECT url, mode, signing_seed, key_id, prev_public_key, prev_key_id, prev_expires_at, updated_at, updated_by FROM hub_config WHERE id = 1",
    );
    if (existing) {
      return {
        url: existing.url as string,
        mode: MODES.includes(existing.mode as AdminHubMode) ? (existing.mode as AdminHubMode) : "allowlist",
        signing_seed: existing.signing_seed as string,
        key_id: existing.key_id as string,
        prev_public_key: (existing.prev_public_key as string | null) ?? null,
        prev_key_id: (existing.prev_key_id as string | null) ?? null,
        prev_expires_at: (existing.prev_expires_at as number | null) ?? null,
        updated_at: existing.updated_at as number,
        updated_by: existing.updated_by as string,
      };
    }
    const seed = generateHubSigningSeed();
    const keyId = `hub-${ulid()}`;
    const now = nowSeconds();
    this.#db.run(
      `INSERT OR IGNORE INTO hub_config (id, url, mode, signing_seed, key_id, updated_at, updated_by)
       VALUES (1, '', 'allowlist', ?, ?, ?, '')`,
      seed,
      keyId,
      now,
    );
    return this.#row();
  }

  /** Fast read-only snapshot of routing settings without generating a key if Hub has never been configured. */
  #routing(): { url: string; mode: AdminHubMode } | null {
    const existing = this.#db.one("SELECT url, mode FROM hub_config WHERE id = 1");
    if (!existing) return null;
    const url = (existing.url as string) || "";
    const mode = MODES.includes(existing.mode as AdminHubMode) ? (existing.mode as AdminHubMode) : "allowlist";
    if (!url || mode === "off") return null;
    return { url, mode };
  }

  #configuredUrl(): string {
    const existing = this.#db.one("SELECT url FROM hub_config WHERE id = 1");
    return existing && typeof existing.url === "string" ? existing.url : "";
  }

  #invalidateIdentityCache(): void {
    this.#identityGen += 1;
    this.#identityCache = null;
    this.#identityInFlight = null;
    this.#identityLastAttemptMs = 0;
    this.#identityLastRefreshFailed = false;
  }

  /** Whether a workspace with `hubEnabled` (0/1/null) gets a Hub URL under the current rollout policy. */
  urlForWorkspace(hubEnabled: unknown): string | undefined {
    const r = this.#routing();
    if (!r) return undefined;
    if (r.mode === "all") return r.url;
    return hubEnabled === 1 || hubEnabled === true ? r.url : undefined;
  }

  /** Hub routing summary for a station's `state` frame (full memberships only; rigs never connect to Hub). */
  stationHubFor(rows: ReadonlyArray<{ workspace: unknown; rig: unknown; access?: unknown; hub_enabled: unknown }>): { url: string; workspaces: string[] } | null {
    const r = this.#routing();
    if (!r) return null;
    const workspaces: string[] = [];
    for (const row of rows) {
      if (row.rig === 1 || row.access === "oneway") continue;
      if (r.mode === "all" || row.hub_enabled === 1) {
        const ws = row.workspace as string;
        if (ws && !workspaces.includes(ws)) workspaces.push(ws);
      }
    }
    return workspaces.length > 0 ? { url: r.url, workspaces } : null;
  }

  /** Public ML-DSA-87 verification keys served at `GET /.well-known/monoid-hub-keys` (active + grace previous key). */
  keys(): { keys: HubPublicKeyEntry[] } {
    const row = this.#row();
    const now = nowSeconds();
    const keys: HubPublicKeyEntry[] = [
      { kid: row.key_id, alg: "ML-DSA-87", use: "sig", public_key: this.#publicKeyFor(row) },
    ];
    if (row.prev_public_key && row.prev_key_id && row.prev_expires_at !== null && row.prev_expires_at > now) {
      keys.push({ kid: row.prev_key_id, alg: "ML-DSA-87", use: "sig", public_key: row.prev_public_key });
    }
    return { keys };
  }

  /** Admin Console view of Monoid Hub configuration (never exposes `signing_seed`). */
  adminConfig(publicOrigin: string): AdminHubConfig {
    const row = this.#row();
    const now = nowSeconds();
    const prevLive = row.prev_public_key !== null && row.prev_key_id !== null && row.prev_expires_at !== null && row.prev_expires_at > now;
    const enabledCount = this.#db.one("SELECT COUNT(*) AS n FROM workspaces WHERE hub_enabled = 1")!.n as number;
    return {
      url: row.url,
      mode: row.mode,
      key_id: row.key_id,
      public_key: this.#publicKeyFor(row),
      cloud_url: normalizeCloudOrigin(publicOrigin),
      prev_key_id: prevLive ? row.prev_key_id : null,
      prev_expires_at: prevLive ? row.prev_expires_at : null,
      enabled_workspaces: enabledCount,
      updated_at: row.updated_at,
      updated_by: row.updated_by,
    };
  }

  /** Updates Hub URL and/or rollout mode from the Admin Console, pushing changes to affected stations & clients. */
  setConfig(by: string, input: { url?: unknown; mode?: unknown }, allowInsecure: boolean, publicOrigin: string): AdminHubConfig {
    const row = this.#row();
    let nextUrl = row.url;
    if (input.url !== undefined) {
      if (input.url === null || (typeof input.url === "string" && input.url.trim() === "")) {
        nextUrl = "";
      } else {
        nextUrl = normalizeHubUrl(input.url, allowInsecure) ?? fail(400, "invalid_hub_url");
        if (!hubIdentityOrigin(nextUrl, allowInsecure)) fail(400, "invalid_hub_url");
      }
    }
    let nextMode = row.mode;
    if (input.mode !== undefined) {
      if (typeof input.mode !== "string" || !MODES.includes(input.mode as AdminHubMode)) fail(400, "invalid_hub_mode");
      nextMode = input.mode as AdminHubMode;
    }
    if (nextUrl && nextMode !== "off" && !hubIdentityOrigin(nextUrl, allowInsecure)) {
      fail(400, "invalid_hub_url");
    }
    const urlChanged = nextUrl !== row.url;
    const changed = urlChanged || nextMode !== row.mode;
    const now = nowSeconds();
    this.#db.run("UPDATE hub_config SET url = ?, mode = ?, updated_at = ?, updated_by = ? WHERE id = 1", nextUrl, nextMode, now, by);
    if (urlChanged) {
      this.#invalidateIdentityCache();
    }
    if (changed) {
      // Push updated Hub state to every affected workspace's stations and members (zero polling).
      const affectedWorkspaces = this.#db
        .rows(
          row.mode === "all" || nextMode === "all"
            ? "SELECT id FROM workspaces"
            : "SELECT id FROM workspaces WHERE hub_enabled = 1",
        )
        .map((r) => r.id as string);
      const stations = new Set<string>();
      const members = new Set<string>();
      for (const ws of affectedWorkspaces) {
        for (const st of this.#db.fullStationsIn(ws)) stations.add(st);
        for (const sub of this.#db.members(ws)) members.add(sub);
      }
      for (const st of stations) this.#host.sendState(st);
      if (members.size > 0) this.#host.tell(members, LIST);
    }
    this.#host.adminChanged("hub", "workspaces");
    return this.adminConfig(publicOrigin);
  }

  /** Rotates the dynamically generated ML-DSA-87 signing seed, keeping the previous public key live for 24 h grace.
   * Refuses 409 `rotation_in_progress` if a previous key is still within its grace window unless `force` is true. */
  rotateKey(by: string, publicOrigin: string, force = false): AdminHubConfig {
    const row = this.#row();
    const now = nowSeconds();
    if (!force && row.prev_public_key && row.prev_expires_at !== null && row.prev_expires_at > now) {
      fail(409, "rotation_in_progress");
    }
    const prevPub = this.#publicKeyFor(row);
    const nextSeed = generateHubSigningSeed();
    const nextKeyId = `hub-${ulid()}`;
    const prevExpiresAt = now + HUB_KEY_ROTATION_GRACE_SEC;
    this.#db.run(
      `UPDATE hub_config
       SET signing_seed = ?, key_id = ?, prev_public_key = ?, prev_key_id = ?, prev_expires_at = ?, updated_at = ?, updated_by = ?
       WHERE id = 1`,
      nextSeed,
      nextKeyId,
      prevPub,
      row.key_id,
      prevExpiresAt,
      now,
      by,
    );
    this.#pubCache = { keyId: nextKeyId, publicKey: hubPublicKeyFromSeed(nextSeed) };
    this.#host.adminChanged("hub");
    return this.adminConfig(publicOrigin);
  }

  async #hubPublicKey(origin: string, gen: number, kid: string): Promise<HubKeyLookup> {
    const nowMs = clock.now();
    const cached =
      this.#identityCache && this.#identityCache.origin === origin && this.#identityCache.gen === gen
        ? this.#identityCache
        : null;
    const fresh = cached && nowMs - cached.fetchedAtMs < HUB_IDENTITY_TTL_MS ? cached : null;
    if (fresh) {
      const hit = fresh.keys.get(kid);
      if (hit) return { status: "ok", publicKey: hit };
    }
    const canRefresh =
      this.#identityLastAttemptMs === 0 || nowMs - this.#identityLastAttemptMs >= HUB_IDENTITY_REFRESH_COOLDOWN_MS;
    if (!canRefresh && !this.#identityInFlight) {
      return !fresh || this.#identityLastRefreshFailed ? { status: "unavailable" } : { status: "unknown" };
    }
    let inflight = this.#identityInFlight;
    if (!inflight || inflight.origin !== origin || inflight.gen !== gen) {
      this.#identityLastAttemptMs = nowMs;
      const promise = fetchHubIdentityKeys(origin).then((keys) => {
        if (this.#identityInFlight?.promise === promise) {
          this.#identityInFlight = null;
        }
        if (this.#identityGen === gen) {
          if (keys) {
            this.#identityCache = { origin, gen, fetchedAtMs: clock.now(), keys };
            this.#identityLastRefreshFailed = false;
          } else {
            this.#identityLastRefreshFailed = true;
          }
        }
        return keys;
      });
      inflight = { origin, gen, promise };
      this.#identityInFlight = inflight;
    }
    const refreshed = await inflight.promise;
    if (this.#identityGen !== gen) return { status: "unknown" };
    if (refreshed) {
      const hit = refreshed.get(kid);
      return hit ? { status: "ok", publicKey: hit } : { status: "unknown" };
    }
    // Never serve cached keys past HUB_IDENTITY_TTL_MS when discovery fails.
    const stillFresh =
      this.#identityCache &&
      this.#identityCache.origin === origin &&
      this.#identityCache.gen === gen &&
      clock.now() - this.#identityCache.fetchedAtMs < HUB_IDENTITY_TTL_MS
        ? this.#identityCache
        : null;
    const fallback = stillFresh?.keys.get(kid);
    return fallback ? { status: "ok", publicKey: fallback } : { status: "unavailable" };
  }

  async #verifyServiceJwt(
    jwt: string,
    publicOrigin: string,
    method: string,
    path: string,
    bodySha256B64: string,
    allowInsecure: boolean,
  ): Promise<
    | { status: "ok"; jti: string; exp: number; gen: number }
    | { status: "unauthorized" }
    | { status: "unavailable" }
  > {
    const hubUrl = this.#configuredUrl();
    if (!hubUrl) return { status: "unauthorized" };
    const identityOrigin = hubIdentityOrigin(hubUrl, allowInsecure);
    if (!identityOrigin) return { status: "unauthorized" };
    const gen = this.#identityGen;
    const expectedAud = normalizeCloudOrigin(publicOrigin);
    const parsed = parseHubServiceJwt(jwt, expectedAud, method, path, bodySha256B64, nowSeconds());
    if (!parsed) return { status: "unauthorized" };
    const lookup = await this.#hubPublicKey(identityOrigin, gen, parsed.kid);
    if (lookup.status === "unavailable") return { status: "unavailable" };
    if (lookup.status !== "ok" || this.#identityGen !== gen) return { status: "unauthorized" };
    // Re-check expiry after async key discovery so a slow fetch cannot push an expired token past the window.
    if (parsed.exp + HUB_WAKE_JTI_SKEW_SEC <= nowSeconds()) return { status: "unauthorized" };
    if (!verifyHubServiceJwtSignature(parsed, lookup.publicKey)) return { status: "unauthorized" };
    return { status: "ok", jti: parsed.jti, exp: parsed.exp, gen };
  }

  async verifyHubLoad(jwt: string, bodySha256B64: string, publicOrigin: string, allowInsecure: boolean): Promise<HubServiceVerifyResult> {
    const verified = await this.#verifyServiceJwt(jwt, publicOrigin, "POST", "/v1/hub/load", bodySha256B64, allowInsecure);
    return verified.status;
  }

  async wakeTarget(
    jwt: string,
    bodySha256B64: string,
    workspace: string,
    station: string,
    publicOrigin: string,
    allowInsecure: boolean,
  ) {
    const verified = await this.#verifyServiceJwt(jwt, publicOrigin, "POST", "/v1/hub/wake", bodySha256B64, allowInsecure);
    if (verified.status === "unavailable") return { error: "identity_unavailable" } as const;
    if (verified.status !== "ok") return { error: "unauthorized" } as const;
    // Atomic replay protection & authorization check inside Directory SQLite after signature verification.
    const now = nowSeconds();
    if (verified.exp + HUB_WAKE_JTI_SKEW_SEC <= now) return { error: "unauthorized" } as const;
    this.#db.run("DELETE FROM hub_wake_jtis WHERE expires_at <= ?", now);
    const inserted = this.#db.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO hub_wake_jtis (jti, expires_at) VALUES (?, ?)",
      verified.jti,
      verified.exp + HUB_WAKE_JTI_SKEW_SEC,
    );
    if (inserted.rowsWritten === 0) return { error: "unauthorized" } as const;
    if (this.#identityGen !== verified.gen) return { error: "unauthorized" } as const;

    const member = this.#db.one(
      `SELECT w.hub_enabled FROM station_members m JOIN workspaces w ON w.id = m.workspace
       WHERE m.workspace = ? AND m.station = ? AND m.rig IS NULL${this.#db.enterprise.hasOrgSchema ? " AND m.access IS NOT 'oneway'" : ""}`,
      workspace,
      station,
    );
    if (!member || !this.#db.enterprise.isWorkspaceHubActive(workspace) || !this.urlForWorkspace(member.hub_enabled)) return { error: "station_not_member" } as const;
    return this.#host.managedWakeTarget(workspace, station);
  }

  /** Toggles a workspace on or off the Hub allowlist (and optionally its org `transport_mode`) from the Admin Console, immediately pushing to stations & members. */
  setWorkspaceHub(workspace: string, enabled: boolean, rawTransportMode?: unknown): { id: string; hub_enabled: boolean; transport_mode?: WorkspaceTransportMode } {
    const ws = this.#db.one(`SELECT ${this.#db.enterprise.hasOrgSchema ? "org" : "NULL AS org"}, hub_enabled, transport_mode FROM workspaces WHERE id = ?`, workspace) ?? fail(404, "workspace_not_found");
    const parsedMode = rawTransportMode === undefined ? undefined : parseTransportMode(rawTransportMode);
    if (parsedMode === "hub_only" && !ws.org) fail(400, "transport_mode_requires_org");
    const prevHub = ws.hub_enabled === 1 ? 1 : null;
    const prevMode: "hub_only" | null = ws.transport_mode === "hub_only" ? "hub_only" : null;
    const effectiveHub = enabled ? 1 : null;
    const effectiveMode: "hub_only" | null = parsedMode !== undefined ? parsedMode : prevMode;
    if (effectiveMode === "hub_only" && !this.urlForWorkspace(effectiveHub)) fail(409, "transport_mode_requires_hub");
    const changed = prevHub !== effectiveHub || prevMode !== effectiveMode;
    if (parsedMode !== undefined) {
      this.#db.run("UPDATE workspaces SET hub_enabled = ?, transport_mode = ? WHERE id = ?", effectiveHub, parsedMode, workspace);
    } else {
      this.#db.run("UPDATE workspaces SET hub_enabled = ? WHERE id = ?", effectiveHub, workspace);
    }
    if (changed) {
      this.hubChanged(workspace);
      this.#host.changed(workspace, true, [], null, "none");
    }
    return {
      id: workspace,
      hub_enabled: enabled,
      ...(ws.org ? { transport_mode: effectiveMode === "hub_only" ? "hub_only" : "hybrid" } : {}),
    };
  }

  /** Tells a workspace's whole stations, its members and the operator's console that its Hub was turned on or off
   * (written by the caller, in the transaction of its own change: directory/orgs.ts). */
  hubChanged(workspace: string): void {
    for (const st of this.#db.fullStationsIn(workspace)) this.#host.sendState(st);
    const members = this.#db.members(workspace);
    if (members.length > 0) this.#host.tell(members, LIST);
    this.#host.adminChanged("workspaces", "hub");
  }

  /** Enqueues a signed Hub kick (Contract A v1) inside the caller's DB transaction.
   * Only fires for explicitly enabled enterprise org workspaces when Hub is configured with an existing signing key;
   * NEVER lazily creates a signing key. SQLite transaction errors propagate to roll back the revocation transaction;
   * delivery errors only update outbox state and never roll back revocation. */
  enqueueKickTx(workspace: string, sub: string, cutoff: number, allowInsecure: boolean, device = "*"): boolean {
    if (!sub || sub.startsWith("cli-")) return false;
    if (device !== "*" && !validKeyHex(device)) return false;
    if (!Number.isSafeInteger(cutoff)) return false;
    // Read-only lookup: never lazily generate a signing key just to emit a kick.
    const cfg = this.#db.one("SELECT url, mode, signing_seed, key_id FROM hub_config WHERE id = 1");
    if (!cfg) return false;
    const url = typeof cfg.url === "string" ? cfg.url : "";
    const mode = MODES.includes(cfg.mode as AdminHubMode) ? (cfg.mode as AdminHubMode) : "allowlist";
    const seed = typeof cfg.signing_seed === "string" ? cfg.signing_seed : "";
    const keyId = typeof cfg.key_id === "string" ? cfg.key_id : "";
    if (!url || mode === "off" || !seed || !keyId) return false;
    const aud = hubKickUrl(url, allowInsecure);
    if (!aud) return false;
    if (!this.#db.enterprise.hasOrgSchema) return false;
    const ws = this.#db.one("SELECT org, hub_enabled FROM workspaces WHERE id = ?", workspace);
    if (!ws) return false;
    // Only enterprise org workspaces receive Hub kicks; personal workspaces are untouched.
    if (typeof ws.org !== "string" || ws.org === "") return false;
    if (mode !== "all" && ws.hub_enabled !== 1) return false;
    this.#db.run(
      `INSERT INTO hub_kick_cutoffs (workspace, sub, cutoff) VALUES (?, ?, ?)
       ON CONFLICT (workspace, sub) DO UPDATE SET cutoff = MAX(hub_kick_cutoffs.cutoff, excluded.cutoff)`,
      workspace,
      sub,
      cutoff,
    );
    this.#db.run(
      `INSERT INTO hub_kick_outbox (aud, sub, workspace, device, cutoff, state, tries, next_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', 0, 0, ?, ?)`,
      aud,
      sub,
      workspace,
      device,
      cutoff,
      cutoff,
      cutoff,
    );
    this.#scheduleKickFlush();
    return true;
  }

  #pruneHubKickState(now: number): void {
    const expiredCutoff = now - HUB_KEY_ROTATION_GRACE_SEC;
    const expiredRows = this.#db.rows(
      "SELECT id, aud, sub, workspace, cutoff FROM hub_kick_outbox WHERE state = 'pending' AND cutoff < ?",
      expiredCutoff,
    );
    if (expiredRows.length > 0) {
      this.#db.run(
        "UPDATE hub_kick_outbox SET state = 'failed', last_error = 'expired', updated_at = ? WHERE state = 'pending' AND cutoff < ?",
        now,
        expiredCutoff,
      );
      for (const r of expiredRows) {
        console.warn(JSON.stringify({ kind: "hub_kick_failed", id: r.id, workspace: r.workspace, sub: r.sub, cutoff: r.cutoff, aud: r.aud, reason: "expired" }));
      }
    }
    this.#db.run("DELETE FROM hub_kick_outbox WHERE state = 'failed' AND updated_at < ?", now - 7 * 86400);
    this.#db.run("DELETE FROM hub_kick_cutoffs WHERE cutoff < ?", expiredCutoff);
  }

  #scheduleKickFlush(): void {
    this.#kickSoon ??= Promise.resolve().then(() => {
      this.#kickSoon = null;
      return this.flushKicks();
    });
  }

  /** Raw earliest retry deadline (seconds) among pending Hub kicks, ignoring in-flight drain state. */
  #nextPendingKickAt(): number | null {
    const row = this.#db.one("SELECT MIN(next_at) AS at FROM hub_kick_outbox WHERE state = 'pending'");
    return typeof row?.at === "number" ? row.at : null;
  }

  /** Earliest retry deadline (seconds) among pending Hub kicks for external alarm arming,
   * or null if none are queued or a drain is already in flight (avoiding tight alarm spin loops). */
  nextKickAt(): number | null {
    if (this.#kickFlushing !== null) return null;
    return this.#nextPendingKickAt();
  }

  /** Waits until any scheduled or in-flight Hub kick dispatch finishes (or schedules backoff). */
  async kicksSettled(): Promise<void> {
    while (this.#kickSoon !== null || this.#kickFlushing !== null) {
      await Promise.all([this.#kickSoon, this.#kickFlushing]);
    }
  }

  /** Drains due pending Hub kick outbox rows asynchronously after transaction commit.
   * Transient failures (network, 429, 5xx) short-circuit that `aud` for this round, advance all due rows
   * for that `aud` in one UPDATE, and re-sign on retry with a fresh `jti` preserving original `cutoff`.
   * Permanent failures (other 4xx, 3xx redirect, missing signing key) alert and stay `failed` without infinite retry. */
  flushKicks(): Promise<void> {
    if (this.#kickFlushing !== null) {
      this.#kickRerun = true;
      return this.#kickFlushing;
    }
    const run = this.#drainKicks().finally(() => {
      this.#kickFlushing = null;
    });
    this.#kickFlushing = run;
    return run;
  }

  #deferAud(
    aud: string,
    failedId: number,
    tries: number,
    nextAt: number,
    status: number | null,
    error: string,
    jti: string,
    ts: number,
    dueAt: number,
  ): void {
    this.#db.run(
      `UPDATE hub_kick_outbox
       SET tries = CASE WHEN id = ? THEN ? ELSE tries END,
           next_at = ?,
           last_status = CASE WHEN id = ? THEN ? ELSE last_status END,
           last_error = CASE WHEN id = ? THEN ? ELSE last_error END,
           last_jti = CASE WHEN id = ? THEN ? ELSE last_jti END,
           updated_at = ?
       WHERE state = 'pending' AND aud = ? AND next_at <= ?`,
      failedId, tries,
      nextAt,
      failedId, status,
      failedId, error,
      failedId, jti,
      ts,
      aud,
      dueAt,
    );
  }

  #deferPendingAud(aud: string, nextAt: number, ts: number): void {
    this.#db.run(
      "UPDATE hub_kick_outbox SET next_at = ?, updated_at = ? WHERE state = 'pending' AND aud = ? AND next_at < ?",
      nextAt,
      ts,
      aud,
      nextAt,
    );
  }

  async #drainKicks(): Promise<void> {
    let afterId = 0;
    const failedAuds = new Map<string, number>();
    for (;;) {
      this.#kickRerun = false;
      const now = nowSeconds();
      this.#pruneHubKickState(now);
      const rows = this.#db.rows(
        "SELECT id, aud, sub, workspace, device, cutoff, tries FROM hub_kick_outbox WHERE state = 'pending' AND next_at <= ? AND id > ? ORDER BY id LIMIT 32",
        now,
        afterId,
      );
      if (rows.length === 0) {
        if (this.#kickRerun) {
          afterId = 0;
          continue;
        }
        const next = this.#nextPendingKickAt();
        if (next !== null) {
          await this.#host.scheduleAlarm(Math.max(next * 1000, Date.now())).catch(() => {});
          if (this.#kickRerun) {
            afterId = 0;
            continue;
          }
        }
        return;
      }
      for (const row of rows) {
        const id = row.id as number;
        afterId = id;
        const aud = row.aud as string;
        const deferredUntil = failedAuds.get(aud);
        if (deferredUntil !== undefined) {
          this.#deferPendingAud(aud, deferredUntil, nowSeconds());
          continue;
        }
        const sub = row.sub as string;
        const workspace = row.workspace as string;
        const device = row.device as string;
        const cutoff = row.cutoff as number;
        const prevTries = row.tries as number;
        const tries = prevTries + 1;

        // Read-only lookup: never lazily generate a signing key for a queued kick.
        const cfg = this.#db.one("SELECT signing_seed, key_id FROM hub_config WHERE id = 1");
        const seed = typeof cfg?.signing_seed === "string" ? cfg.signing_seed : "";
        const keyId = typeof cfg?.key_id === "string" ? cfg.key_id : "";
        if (!seed || !keyId) {
          const ts = nowSeconds();
          this.#db.run(
            "UPDATE hub_kick_outbox SET state = 'failed', tries = ?, last_status = NULL, last_error = ?, updated_at = ? WHERE id = ?",
            tries,
            "hub_key_missing",
            ts,
            id,
          );
          console.warn(JSON.stringify({ kind: "hub_kick_failed", id, workspace, sub, cutoff, aud, reason: "hub_key_missing" }));
          continue;
        }

        let signed: ReturnType<typeof signHubKickJwtWithSeed>;
        try {
          signed = signHubKickJwtWithSeed(seed, { aud, sub, workspace, device, cutoff }, keyId);
        } catch (err) {
          const ts = nowSeconds();
          const msg = err instanceof Error ? err.message : String(err);
          this.#db.run(
            "UPDATE hub_kick_outbox SET state = 'failed', tries = ?, last_status = NULL, last_error = ?, updated_at = ? WHERE id = ?",
            tries,
            msg.slice(0, 200),
            ts,
            id,
          );
          console.warn(JSON.stringify({ kind: "hub_kick_failed", id, workspace, sub, cutoff, aud, reason: msg.slice(0, 200) }));
          continue;
        }

        try {
          const response = await fetch(aud, {
            method: "POST",
            headers: { "content-type": "application/jwt" },
            body: signed.token,
            redirect: "manual",
            // timer: bound outbound Hub kick request.
            signal: AbortSignal.timeout(5000),
          });
          void response.body?.cancel();
          const status = response.status;
          const ts = nowSeconds();
          if (status >= 200 && status < 300) {
            this.#db.run("DELETE FROM hub_kick_outbox WHERE id = ?", id);
            continue;
          }
          if (status === 429 || (status >= 500 && status <= 599)) {
            let delay = Math.min(2 ** tries, OUTBOX_MAX_DELAY);
            if (status === 429 || status === 503) {
              const retryAfter = Number(response.headers.get("retry-after"));
              if (Number.isFinite(retryAfter) && retryAfter > 0) {
                delay = Math.min(Math.max(Math.ceil(retryAfter), delay), OUTBOX_MAX_DELAY);
              }
            }
            const nextAt = ts + delay;
            this.#deferAud(aud, id, tries, nextAt, status, `http_${status}`, signed.jti, ts, Math.max(now, ts));
            failedAuds.set(aud, Math.max(failedAuds.get(aud) ?? 0, nextAt));
            await this.#host.scheduleAlarm(nextAt * 1000).catch(() => {});
            continue;
          }
          // Non-retryable 4xx or 3xx redirect (redirect: "manual"): keep row as `failed` and alert without rollback.
          this.#db.run(
            "UPDATE hub_kick_outbox SET state = 'failed', tries = ?, last_status = ?, last_error = ?, last_jti = ?, updated_at = ? WHERE id = ?",
            tries,
            status,
            `http_${status}`,
            signed.jti,
            ts,
            id,
          );
          console.warn(JSON.stringify({ kind: "hub_kick_failed", id, workspace, sub, status, jti: signed.jti, cutoff, aud }));
        } catch (err) {
          const ts = nowSeconds();
          const delay = Math.min(2 ** tries, OUTBOX_MAX_DELAY);
          const nextAt = ts + delay;
          const msg = err instanceof Error ? err.message : String(err);
          this.#deferAud(aud, id, tries, nextAt, null, msg.slice(0, 200), signed.jti, ts, Math.max(now, ts));
          failedAuds.set(aud, Math.max(failedAuds.get(aud) ?? 0, nextAt));
          await this.#host.scheduleAlarm(nextAt * 1000).catch(() => {});
        }
      }
      if (this.#kickRerun) {
        afterId = 0;
      }
    }
  }

  /** Returns signing material for a signed-in user's Hub-enabled workspaces (`POST /v1/hub/token`).
   * Fixes `iat` at authorization snapshot time so async signing can never leapfrog a revocation `cutoff`. */
  tokenMaterialForUser(sub: string, requestedWs: string | null): HubTokenMaterial {
    const iat = nowSeconds();
    const row = this.#row();
    if (!row.url || row.mode === "off") fail(404, "hub_not_configured");
    const list = this.#db.rows(
      `SELECT w.id, m.role, w.hub_enabled, ${this.#db.enterprise.hasOrgSchema ? "w.org, m.source" : "NULL AS org"} FROM members m JOIN workspaces w ON w.id = m.workspace
       WHERE m.sub = ?${this.#db.enterprise.hasOrgSchema ? ` AND (w.org IS NULL OR (EXISTS (SELECT 1 FROM orgs WHERE id = w.org AND status = 'active')
         AND NOT EXISTS (SELECT 1 FROM org_members WHERE org = w.org AND sub = m.sub AND status = 'suspended')))` : ""}
       ORDER BY w.created_at`,
      sub,
    );
    const matched = requestedWs ? list.filter((w) => w.id === requestedWs) : list;
    if (requestedWs && matched.length === 0) fail(403, "forbidden");
    const eligible = row.mode === "all" ? matched : matched.filter((w) => w.hub_enabled === 1);
    const { enabled, expiresAt } = this.#db.enterprise.hubUserWorkspaceFilter(sub, eligible, iat, requestedWs !== null);
    if (enabled.length === 0) fail(403, "hub_not_enabled");
    const workspaces = enabled.map((w) => w.id as string);
    const orgWorkspaces = enabled.filter((w) => w.org !== null).map((w) => w.id as string);
    if (orgWorkspaces.length > 0) {
      const blocked = this.#db.one(
        `SELECT MAX(cutoff) AS cutoff FROM hub_kick_cutoffs
         WHERE sub = ? AND workspace IN (SELECT value FROM json_each(?)) AND cutoff >= ?`,
        sub,
        JSON.stringify(orgWorkspaces),
        iat,
      );
      if (typeof blocked?.cutoff === "number") fail(503, "hub_kick_cooldown");
    }
    const readOnly = enabled.some((w) => w.role === "viewer");
    const adminWorkspaces = readOnly ? [] : enabled.filter((w) => w.role === "admin" || w.role === "owner").map((w) => w.id as string);
    return {
      hubUrl: row.url,
      seed: row.signing_seed,
      keyId: row.key_id,
      iat,
      workspaces,
      adminWorkspaces,
      readOnly,
      ...(orgWorkspaces.length > 0 ? { orgWorkspaces } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
  }

  /** Returns signing material for a station's Hub-enabled full workspaces (`POST /v1/stations/hub/token`). */
  tokenMaterialForStation(station: string): HubTokenMaterial {
    const iat = nowSeconds();
    const row = this.#row();
    if (!row.url || row.mode === "off") fail(404, "hub_not_configured");
    const rows = this.#db.rows(
      `SELECT m.workspace, w.hub_enabled
       FROM station_members m
       JOIN workspaces w ON w.id = m.workspace
       WHERE m.station = ? AND m.rig IS NULL${this.#db.enterprise.hasOrgSchema ? " AND m.access IS NOT 'oneway'" : ""}
       ORDER BY m.enrolled_at, m.rowid`,
      station,
    );
    const enabled = this.#db.enterprise.hubStationWorkspaceFilter(row.mode === "all" ? rows : rows.filter((r) => r.hub_enabled === 1));
    if (enabled.length === 0) fail(403, "hub_not_enabled");
    return {
      hubUrl: row.url,
      seed: row.signing_seed,
      keyId: row.key_id,
      iat,
      workspaces: enabled.map((r) => r.workspace as string),
    };
  }
}
