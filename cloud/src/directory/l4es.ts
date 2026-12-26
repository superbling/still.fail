// A workspace's connected compute provider (L4ES, the only one) and the stations Monoid runs there for it.
//
// The binding (`workspace_l4es`) is what an owner or admin granted Monoid by OAuth 2.0 on L4ES (src/l4es.ts): the
// L4ES workspace and an access token scoped to it (`wake sandboxes images`), kept sealed (src/sealed.ts). A managed
// station is one record (`managed_stations`: the workspace's station, its provider, the provider's id for it), which
// creating, deleting and waking it all read: made before the provider is asked (its enrollment minted with it), the
// provider's sandbox id noted once the provider answers, its station once the machine enrolls with that enrollment;
// `failed` when a create went wrong after the provider was asked and what it may have made could not be deleted, or
// when what it made ended before the machine enrolled (`starting`, `managedUnstarted`), kept for its managers to
// delete again.
import { digest, nowSeconds } from "../auth";
import type { ManagedStationView, WorkspaceL4es } from "../types";
import type { DirectoryDb, DirectoryHost } from "./db";
import { DirectoryError, ENROLLMENT_TTL_SEC, MANAGERS, fail, type Row } from "./types";

/** What starts a sealed token as kept here (its version: a token written before sealing has none, `sealLegacy`). */
export const SEALED = "sealed1:";

export const L4ES_SUMMARY_COLUMNS = "l4es_url AS url, l4es_org_id AS org_id, l4es_org_name AS org_name, token_prefix, updated_at";

/** How long an authorization begun at L4ES may take to come back (RFC 6749 §10.12's state, RFC 7636's verifier). */
export const L4ES_GRANT_TTL_SEC = 10 * 60;

/** The sizes a managed station is made in: L4ES's default, or its operator's `large` preset (`SBX_SANDBOX_SIZES`). */
export const MANAGED_SIZES = ["standard", "large"] as const;
export type ManagedSize = (typeof MANAGED_SIZES)[number];

/** The systems a managed station runs: Monoid's own Linux image, or L4ES's macOS one (src/l4es.ts). */
export const MANAGED_SYSTEMS = ["linux", "macos"] as const;
export type ManagedSystem = (typeof MANAGED_SYSTEMS)[number];

/** What a caller of the provider needs of a binding: where it is, its workspace, the token. */
export type L4esAccess = { url: string; org_id: number; token: string };

/** Why a managed station never joined (types.ts `ManagedStationView.failed_code`). */
export type Unstarted = NonNullable<ManagedStationView["failed_code"]>;

/** A managed station still starting, as the worker settles it: its workspace's binding, null when that no longer unseals. */
export type StartingStation = { workspace: string; managed: string; made: boolean; late: boolean; l4es: L4esAccess | null };

/** Seals and unseals the binding's token (src/sealed.ts, under the Directory's env). */
export type L4esSealer = { seal(token: string): Promise<string>; unseal(sealed: string): Promise<string | null> };

export function workspaceL4es(row: Row | null | undefined): WorkspaceL4es | null {
  return row ? {
    url: row.url as string,
    org_id: row.org_id as number,
    org_name: row.org_name as string,
    token_prefix: row.token_prefix as string,
    updated_at: row.updated_at as number,
  } : null;
}

export function readWorkspaceL4es(db: DirectoryDb, workspace: string): WorkspaceL4es | null {
  return workspaceL4es(db.one(`SELECT ${L4ES_SUMMARY_COLUMNS} FROM workspace_l4es WHERE workspace = ?`, workspace));
}

/**
 * Disconnecting, deleting a workspace or an account is refused `l4es_in_use` while the workspace has serverless
 * stations: each is deleted first, at L4ES, or from Monoid alone where L4ES cannot be reached for it (its own delete's
 * `force`). Only the operator's delete passes `force` here, dropping the records and their enrollments with it.
 */
export function managedGuard(db: DirectoryDb, workspace: string, force: boolean): void {
  if (!db.one("SELECT 1 AS x FROM managed_stations WHERE workspace = ?", workspace)) return;
  if (!force) fail(409, "l4es_in_use");
  for (const r of db.rows("SELECT enrollment FROM managed_stations WHERE workspace = ? AND enrollment IS NOT NULL", workspace)) db.run("DELETE FROM enrollments WHERE token_hash = ?", r.enrollment);
  db.run("DELETE FROM managed_stations WHERE workspace = ?", workspace);
}

/** The workspace's managed stations, as every member's view lists them (the provider's ids and tokens never). */
export function managedViews(db: DirectoryDb, workspace: string): ManagedStationView[] {
  return db.rows("SELECT id, provider, name, size, system, station, failed, failed_code, failed_why, created_at FROM managed_stations WHERE workspace = ? ORDER BY created_at, id", workspace)
    .map((r) => ({ id: r.id as string, provider: r.provider as "l4es", name: r.name as string, size: r.size as ManagedSize, ...(r.system === "macos" ? { system: "macos" as const } : {}), ...(r.station ? { station: r.station as string } : {}), ...(r.failed ? { failed: true as const, ...(r.failed_code ? { failed_code: r.failed_code as Unstarted } : {}), ...(r.failed_why ? { failed_why: r.failed_why as string } : {}) } : {}), created_at: r.created_at as number }));
}

/** The provider and its stations, each change told to the workspace's members as a change of its view. */
export class DirectoryCompute {
  #db: DirectoryDb;
  #host: DirectoryHost;
  #removeStation: (sub: string, workspace: string, station: string) => Promise<void>;
  #sealer: L4esSealer;

  constructor(db: DirectoryDb, host: DirectoryHost, removeStation: (sub: string, workspace: string, station: string) => Promise<void>, sealer: L4esSealer) {
    this.#db = db;
    this.#host = host;
    this.#removeStation = removeStation;
    this.#sealer = sealer;
  }

  l4es(sub: string, workspace: string) {
    this.#db.role(sub, workspace, MANAGERS);
    return { l4es: readWorkspaceL4es(this.#db, workspace) };
  }

  /** An authorization begun by a manager (`state` and PKCE `verifier` kept until it comes back, once). */
  beginGrant(sub: string, workspace: string, url: string, state: string, verifier: string): void {
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkByod(workspace);
    this.#db.run("DELETE FROM l4es_grants WHERE expires_at <= ?", nowSeconds());
    this.#db.run("INSERT INTO l4es_grants (state, workspace, sub, url, verifier, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      state, workspace, sub, url, verifier, nowSeconds() + L4ES_GRANT_TTL_SEC);
  }

  /** The workspace an authorization `state` names, for L4ES's way back to say where it goes; null when unknown or too old. */
  grantWorkspace(state: string): string | null {
    const row = this.#db.one("SELECT workspace FROM l4es_grants WHERE state = ? AND expires_at > ?", state, nowSeconds());
    return row ? (row.workspace as string) : null;
  }

  /**
   * The authorization `state` names, taken (used once) by the one who began it, for that workspace, asking with their
   * own credentials (RFC 9700 §4.7: a code finishes only in the session that began it): anyone else is refused and
   * leaves it as it was. Fails `l4es_expired` when unknown or too old.
   */
  takeGrant(sub: string, workspace: string, state: string): { url: string; verifier: string } {
    const row = this.#db.one("SELECT workspace, sub, url, verifier FROM l4es_grants WHERE state = ? AND expires_at > ?", state, nowSeconds());
    if (!row) fail(409, "l4es_expired");
    if (row!.sub !== sub || row!.workspace !== workspace) fail(403, "forbidden");
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkByod(workspace);
    this.#db.run("DELETE FROM l4es_grants WHERE state = ? OR expires_at <= ?", state, nowSeconds());
    return { url: row!.url as string, verifier: row!.verifier as string };
  }

  /**
   * The token L4ES granted, kept as the workspace's binding (one who began the authorization manages it still). The
   * stations made in one L4ES workspace live there: connecting another while any is kept is refused.
   *
   * When `options?.structured` is true (new Worker opt-in), confirmed pre-commit failures return
   * `{ saved: false, error, status, internal? }` instead of throwing so the caller knows it may safely revoke the
   * unstored token without revoking a committed binding on post-commit notification or RPC reply failures; unexpected
   * pre-commit errors (such as seal or SQLite aborts) are logged server-side and returned with a generic
   * `"internal_error"` / 500 without exposing raw error text. Legacy 3-argument callers keep the original throwing
   * behavior and `{ l4es }` shape.
   */
  async connect(
    sub: string,
    workspace: string,
    granted: { url: string; org_id: number; org_name: string; token: string },
  ): Promise<{ l4es: WorkspaceL4es }>;
  async connect(
    sub: string,
    workspace: string,
    granted: { url: string; org_id: number; org_name: string; token: string },
    options: { structured: true },
  ): Promise<{ saved: true; l4es: WorkspaceL4es } | { saved: false; error: string; status: number; internal?: true }>;
  async connect(
    sub: string,
    workspace: string,
    granted: { url: string; org_id: number; org_name: string; token: string },
    options?: { structured?: boolean },
  ): Promise<{ l4es: WorkspaceL4es } | { saved: true; l4es: WorkspaceL4es } | { saved: false; error: string; status: number; internal?: true }>;
  async connect(
    sub: string,
    workspace: string,
    granted: { url: string; org_id: number; org_name: string; token: string },
    options?: { structured?: boolean },
  ): Promise<{ l4es: WorkspaceL4es } | { saved: true; l4es: WorkspaceL4es } | { saved: false; error: string; status: number; internal?: true }> {
    const structured = options?.structured === true;
    let summary: WorkspaceL4es;
    try {
      this.#db.role(sub, workspace, MANAGERS);
      this.#db.enterprise.checkByod(workspace);
      const sealed = await this.#sealer.seal(granted.token);
      // (asked again after the await)
      this.#db.role(sub, workspace, MANAGERS);
      this.#db.enterprise.checkByod(workspace);
      const was = this.#db.one("SELECT l4es_url, l4es_org_id FROM workspace_l4es WHERE workspace = ?", workspace);
      const elsewhere = !was || was.l4es_url !== granted.url || was.l4es_org_id !== granted.org_id;
      if (elsewhere && this.#db.one("SELECT 1 AS x FROM managed_stations WHERE workspace = ?", workspace)) fail(409, "l4es_in_use");
      const { token, ...organization } = granted;
      summary = { ...organization, token_prefix: token.slice(0, Math.min(12, token.length - 1)), updated_at: nowSeconds() };
      this.#db.run(`INSERT INTO workspace_l4es (workspace, l4es_url, l4es_org_id, l4es_org_name, token_prefix, token, updated_at, updated_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (workspace) DO UPDATE SET l4es_url = excluded.l4es_url, l4es_org_id = excluded.l4es_org_id,
        l4es_org_name = excluded.l4es_org_name, token_prefix = excluded.token_prefix, token = excluded.token,
        updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        workspace, summary.url, summary.org_id, summary.org_name, summary.token_prefix, sealed, summary.updated_at, sub);
    } catch (error) {
      if (structured) {
        if (error instanceof DirectoryError) {
          return { saved: false, error: error.code, status: error.status };
        }
        console.error("l4es.connect: pre-commit failure", error);
        return { saved: false, error: "internal_error", status: 500, internal: true };
      }
      throw error;
    }
    this.#host.changed(workspace, false, [], null, "none");
    return structured ? { saved: true, l4es: summary } : { l4es: summary };
  }

  /** The binding dropped, its token retired (l4es_retired's trigger) for the worker to give back to L4ES. */
  disconnect(sub: string, workspace: string): { l4es: null } {
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkWorkspaceWritable(workspace);
    managedGuard(this.#db, workspace, false);
    this.#db.run("DELETE FROM workspace_l4es WHERE workspace = ?", workspace);
    this.#host.changed(workspace, false, [], null, "none");
    return { l4es: null };
  }

  /**
   * A managed station begun: Hub turned on for the workspace (what wakes it), a station enrollment minted (counted
   * against the station limit as any), and its record made. The caller asks the provider next and says how it went.
   */
  async createManaged(sub: string, workspace: string, size: ManagedSize, system: ManagedSystem): Promise<{ managed: ManagedStationView; token: string; l4es: L4esAccess }> {
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkByod(workspace);
    let { access: l4es, sealed } = await this.#usableSealed(workspace);
    if (!this.#host.hubUrlFor(1)) fail(404, "hub_not_configured");
    const id = Array.from(crypto.getRandomValues(new Uint8Array(5)), (b) => b.toString(16).padStart(2, "0")).join("");
    const name = `Serverless ${id.slice(0, 4)}`;
    const { token } = await this.#host.enrollment(sub, workspace, name);
    const hash = await digest(token);
    const macos = system === "macos";
    let created_at!: number;
    try {
      // Refresh if the binding rotated during the awaits, then re-check every precondition synchronously before inserting.
      for (;;) {
        const cur = this.#db.one("SELECT l4es_url, l4es_org_id, token FROM workspace_l4es WHERE workspace = ?", workspace);
        if (!cur) return fail(409, "l4es_not_connected");
        if (cur.l4es_url === l4es.url && cur.l4es_org_id === l4es.org_id && cur.token === sealed) break;
        ({ access: l4es, sealed } = await this.#usableSealed(workspace));
      }
      // (asked again after the awaits: what was checked may have changed while they ran)
      this.#db.role(sub, workspace, MANAGERS);
      this.#db.enterprise.checkByod(workspace);
      if (!this.#host.hubUrlFor(1)) fail(404, "hub_not_configured");
      created_at = nowSeconds();
      this.#db.run("INSERT INTO managed_stations (id, workspace, provider, name, size, system, enrollment, created_by, created_at) VALUES (?, ?, 'l4es', ?, ?, ?, ?, ?, ?)",
        id, workspace, name, size, macos ? "macos" : null, hash, sub, created_at);
    } catch (error) {
      this.#db.run("DELETE FROM enrollments WHERE token_hash = ?", hash);
      throw error;
    }
    if (!this.#db.one("SELECT hub_enabled FROM workspaces WHERE id = ?", workspace)?.hub_enabled) this.#host.enableHub(workspace);
    this.#host.changed(workspace, false, [], null, "none");
    return { managed: { id, provider: "l4es", name, size, ...(macos ? { system: "macos" as const } : {}), created_at }, token, l4es };
  }

  /** The provider made it: its sandbox id noted. Gone meanwhile (deleted while asked), nothing is noted. */
  managedMade(workspace: string, id: string, externalId: number): void {
    this.#db.run("UPDATE managed_stations SET external_id = ? WHERE workspace = ? AND id = ?", String(externalId), workspace, id);
  }

  /**
   * The create went wrong: its enrollment goes. Nothing left at the provider (never asked, or what it may have made
   * deleted), the record goes too, as if never begun; else it stays `failed`, for its managers to delete again.
   * Joined or already failed meanwhile, nothing changes.
   */
  managedFailed(workspace: string, id: string, leftAtProvider: boolean): void {
    const row = this.#db.one("SELECT enrollment FROM managed_stations WHERE workspace = ? AND id = ? AND station IS NULL AND failed IS NULL", workspace, id);
    if (!row) return;
    this.#db.ctx.storage.transactionSync(() => {
      if (row.enrollment) this.#db.run("DELETE FROM enrollments WHERE token_hash = ?", row.enrollment);
      if (leftAtProvider) this.#db.run("UPDATE managed_stations SET failed = 1, enrollment = NULL WHERE workspace = ? AND id = ?", workspace, id);
      else this.#db.run("DELETE FROM managed_stations WHERE workspace = ? AND id = ?", workspace, id);
    });
    this.#host.changed(workspace, false, [], null, "none");
  }

  /**
   * At most `limit` managed stations still starting (made at the provider, or begun so long ago that no answer is coming
   * any more; not joined, not failed), the one read longest ago first, each noted as read now: what the worker asks the
   * provider of each (l4es.ts `settleStarting`). `late`: its enrollment has run out, so it can never join.
   */
  async starting(limit: number): Promise<StartingStation[]> {
    const now = nowSeconds();
    const rows = this.#db.rows(`SELECT id, workspace, external_id, created_at FROM managed_stations
      WHERE station IS NULL AND failed IS NULL AND provider = 'l4es' AND (external_id IS NOT NULL OR created_at <= ?)
      ORDER BY read_at, created_at LIMIT ?`, now - ENROLLMENT_TTL_SEC, limit);
    for (const r of rows) this.#db.run("UPDATE managed_stations SET read_at = ? WHERE id = ?", now, r.id);
    const out: StartingStation[] = [];
    for (const r of rows) {
      const access = await this.#access(r.workspace as string);
      out.push({
        workspace: r.workspace as string,
        managed: r.id as string,
        made: r.external_id !== null,
        late: (r.created_at as number) <= now - ENROLLMENT_TTL_SEC,
        l4es: access?.token ? { ...access, token: access.token } : null,
      });
    }
    return out;
  }

  /** Its sandbox ended, or its enrollment ran out, before it joined: `failed`, with which and L4ES's line of it; whether it is now. Joined meanwhile, it is not. */
  managedUnstarted(workspace: string, id: string, code: Unstarted, why: string | null): boolean {
    const row = this.#db.one("SELECT enrollment FROM managed_stations WHERE workspace = ? AND id = ? AND station IS NULL AND failed IS NULL", workspace, id);
    if (!row) return false;
    if (row.enrollment) this.#db.run("DELETE FROM enrollments WHERE token_hash = ?", row.enrollment);
    this.#db.run("UPDATE managed_stations SET failed = 1, failed_code = ?, failed_why = ?, enrollment = NULL WHERE workspace = ? AND id = ?", code, why, workspace, id);
    this.#host.changed(workspace, false, [], null, "none");
    return true;
  }

  /** What deleting a managed station asks of its provider: its names there and the binding's token. */
  async deleting(sub: string, workspace: string, id: string): Promise<{ l4es: L4esAccess }> {
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkWorkspaceWritable(workspace);
    if (!this.#db.one("SELECT 1 AS x FROM managed_stations WHERE workspace = ? AND id = ?", workspace, id)) fail(404, "managed_not_found");
    const l4es = await this.#usable(workspace);
    // (asked again after the await: role, writability, or the station record may have changed while unsealing)
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkWorkspaceWritable(workspace);
    if (!this.#db.one("SELECT 1 AS x FROM managed_stations WHERE workspace = ? AND id = ?", workspace, id)) fail(404, "managed_not_found");
    return { l4es };
  }

  /** Its sandbox and volume gone at the provider: the station leaves the workspace, its enrollment and record go. */
  async deleted(sub: string, workspace: string, id: string): Promise<{ ok: true }> {
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkWorkspaceWritable(workspace);
    const row = this.#db.one("SELECT enrollment, station FROM managed_stations WHERE workspace = ? AND id = ?", workspace, id);
    if (!row) return { ok: true };
    const stillMember = row.station !== null
      && Boolean(this.#db.one("SELECT 1 AS x FROM station_members WHERE workspace = ? AND station = ?", workspace, row.station));
    this.#db.ctx.storage.transactionSync(() => {
      if (row.enrollment) this.#db.run("DELETE FROM enrollments WHERE token_hash = ?", row.enrollment);
      this.#db.run("DELETE FROM managed_stations WHERE workspace = ? AND id = ?", workspace, id);
    });
    if (stillMember) await this.#removeStation(sub, workspace, row.station as string);
    else this.#host.changed(workspace, false, [], null, "none");
    return { ok: true };
  }

  /**
   * Tokens no binding holds, oldest first, unsealed for the worker to revoke at L4ES (l4es.ts `revokeRetired`), each
   * with its key here. One that no longer unseals (AUTH_SIGNING_KEY replaced) can never be revoked from here: it goes.
   */
  async retired(limit: number): Promise<{ key: string; token: string; url: string }[]> {
    const out: { key: string; token: string; url: string }[] = [];
    for (const r of this.#db.rows("SELECT token, url FROM l4es_retired ORDER BY at LIMIT ?", limit)) {
      const token = await this.#sealer.unseal(r.token as string);
      if (token) out.push({ key: r.token as string, token, url: r.url as string });
      else {
        console.warn("l4es: a retired token no longer unseals; dropped unrevoked");
        this.#db.run("DELETE FROM l4es_retired WHERE token = ?", r.token);
      }
    }
    return out;
  }

  /** Tokens L4ES took back, by their keys here. */
  revoked(keys: string[]): void {
    for (const key of keys) this.#db.run("DELETE FROM l4es_retired WHERE token = ?", key);
  }

  /** A station enrolled with a managed station's enrollment (stations.ts `enroll`, in its transaction): it is that one. */
  enrolled(enrollment: string, station: string): void {
    this.#db.run("UPDATE managed_stations SET station = ?, enrollment = NULL WHERE enrollment = ?", station, enrollment);
  }

  /** A wake read the sandbox by name. A late create reply or deletion takes precedence over that read. */
  recoverSandbox(workspace: string, id: string, station: string, externalId: number): number | null {
    this.#db.run(`UPDATE managed_stations SET external_id = ?
      WHERE workspace = ? AND id = ? AND station = ? AND provider = 'l4es' AND external_id IS NULL`,
      String(externalId), workspace, id, station);
    const row = this.#db.one(`SELECT external_id FROM managed_stations
      WHERE workspace = ? AND id = ? AND station = ? AND provider = 'l4es'`, workspace, id, station);
    return row?.external_id ? Number(row.external_id) : null;
  }

  /** What waking `station` asks of its provider: the binding and its sandbox there (hub.ts `wakeTarget`). */
  async wakeTarget(workspace: string, station: string): Promise<{ error: "l4es_not_bound" | "station_not_managed" | "l4es_unreachable" } | (L4esAccess & { sandbox_id: number | null; managed: string })> {
    const row = this.#db.one("SELECT id, external_id FROM managed_stations WHERE workspace = ? AND station = ? AND provider = 'l4es'", workspace, station);
    const access = await this.#access(workspace);
    if (!access) return { error: "l4es_not_bound" };
    if (!row) return { error: "station_not_managed" };
    if (!access.token) return { error: "l4es_unreachable" };
    return { ...access, token: access.token, sandbox_id: row.external_id ? Number(row.external_id) : null, managed: row.id as string };
  }

  /** Bindings kept before tokens were sealed (pasted wake tokens), sealed in place: run once as the Directory starts. */
  async sealLegacy(): Promise<void> {
    for (const r of this.#db.rows(`SELECT workspace, token FROM workspace_l4es WHERE token NOT LIKE '${SEALED}%'`)) {
      this.#db.run("UPDATE workspace_l4es SET token = ? WHERE workspace = ? AND token = ?", await this.#sealer.seal(r.token as string), r.workspace, r.token);
    }
  }

  /** The binding with its token, or a refusal: none (`l4es_not_connected`), or one that no longer unseals (`l4es_unreachable`). */
  async #usable(workspace: string): Promise<L4esAccess> {
    return (await this.#usableSealed(workspace)).access;
  }

  async #usableSealed(workspace: string): Promise<{ access: L4esAccess; sealed: string }> {
    const row = this.#db.one("SELECT l4es_url, l4es_org_id, token FROM workspace_l4es WHERE workspace = ?", workspace);
    if (!row) fail(409, "l4es_not_connected");
    const sealed = row!.token as string;
    const token = await this.#sealer.unseal(sealed);
    if (!token) fail(409, "l4es_unreachable");
    return { access: { url: row!.l4es_url as string, org_id: row!.l4es_org_id as number, token: token! }, sealed };
  }

  async #access(workspace: string): Promise<(Omit<L4esAccess, "token"> & { token: string | null }) | null> {
    const row = this.#db.one("SELECT l4es_url, l4es_org_id, token FROM workspace_l4es WHERE workspace = ?", workspace);
    return row ? { url: row.l4es_url as string, org_id: row.l4es_org_id as number, token: await this.#sealer.unseal(row.token as string) } : null;
  }
}
