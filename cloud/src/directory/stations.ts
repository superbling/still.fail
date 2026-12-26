import { STILLFAIL } from "../../../client/i18n/brand.ts";
import { CAP_ORG_ONEWAY, hasCap } from "../station-caps";
import { MAX_ULID, incrementBase32, ulid } from "ulid";
import { b64url, clock, digest, nowSeconds, pastedSecret } from "../auth";
import { publicOrigins } from "../compat";
import { langOf, type Lang } from "../i18n.ts";
import { showsOf, type Shows } from "../noticeText";
import { appProduct, type MovedApp } from "../pushProduct.ts";
import type { ProvisionKeyView, Role, WorkspaceView } from "../types";
import { sendIfOpen } from "../ws-send";
import type { DirectoryDb, DirectoryHost } from "./db";
import { ENROLLMENT_TTL_SEC, LIMITS, LIST, MANAGERS, REVOCATION_DAYS, cleanEmoji, cleanIcon, cleanName, fail, type PushOrder, type PushAppTarget, type PushDevice, type PushRegistration, type Row } from "./types";

/** Uppercase Crockford Base32 ULID, used to advance past persisted future push IDs after clock rollbacks or restarts. */
const ULID_UPPER = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** SQL predicates matching `pushProduct.ts` `appProduct()` so coexistence filtering runs before target caps. */
const sqlIsMonoid = (a: string) =>
  `((${a}.kind = 'fcm' AND (COALESCE(${a}.app, '') = 'monoid-build' OR (COALESCE(${a}.app, '') != 'stillfail' AND COALESCE(${a}.product, '') = 'monoid'))) OR (${a}.kind = 'apns' AND (COALESCE(${a}.app, '') GLOB 'build.monoid.*' OR (COALESCE(${a}.app, '') NOT GLOB 'fail.still.*' AND COALESCE(${a}.product, '') = 'monoid'))))`;

const sqlIsStillfail = (a: string) =>
  `((${a}.kind = 'fcm' AND (COALESCE(${a}.app, '') = 'stillfail' OR (COALESCE(${a}.app, '') != 'monoid-build' AND COALESCE(${a}.product, '') = 'stillfail'))) OR (${a}.kind = 'apns' AND (COALESCE(${a}.app, '') GLOB 'fail.still.*' OR (COALESCE(${a}.app, '') NOT GLOB 'build.monoid.*' AND COALESCE(${a}.product, '') = 'stillfail'))))`;

const SQL_NOT_SUPERSEDED = `NOT (${sqlIsStillfail("p")} AND EXISTS (SELECT 1 FROM push pm WHERE pm.sub = p.sub AND pm.kind = p.kind AND ${sqlIsMonoid("pm")}))`;

/** Next monotonic push registration ID strictly above `last` even across DO restarts and backward clock jumps. */
function nextPushId(last: string | null, nowMs: number): string {
  const fresh = ulid(nowMs);
  if (!last || fresh > last) return fresh;
  if (ULID_UPPER.test(last) && last < MAX_ULID) return incrementBase32(last);
  return fresh;
}

/** A provisioning key's beginning, which only `/v1/provision/*` takes (api.ts). */
export const PROVISION_KEY_PREFIX = "sfpk_";
/** Keys a workspace may have working at once (neither revoked nor expired). */
const PROVISION_KEYS_MAX = 20;
/** How often using a key is noted (`last_used_at`): a console enrolling many machines writes the row once a while. */
const PROVISION_USED_EVERY_S = 300;
/** A key's columns as ProvisionKeyView names them. */
const PROVISION_COLUMNS = "k.id, k.workspace, k.name, k.prefix, k.created_by, k.created_at, k.expires_at, k.last_used_at, k.revoked_at";

// ── stations, revocations, and push registrations ───────────────────────

export class DirectoryStations {
  #db: DirectoryDb;
  #host: DirectoryHost;
  #lastPushId: string | null = null;
  // Only in-flight language changes. Eviction or a restart cancels the write. No account or address is kept.
  #languageTickets = new Map<number, { ticket: string; confirm: boolean }>();

  constructor(db: DirectoryDb, host: DirectoryHost) {
    this.#db = db;
    this.#host = host;
  }

  /**
   * Read-only authorization for `rig_revoke.put`: `sender` must be an active full (non-rig, non-oneway) station
   * in `workspace`, and `rig` must be an active rig (`rig = 1`, non-oneway) in `workspace` enrolled by `sub`.
   */
  rigRevokeAuthorize(sender: string, workspace: string, rig: string, sub: string): boolean {
    if (!sender || !workspace || !rig || !sub) return false;
    const onewayGuard = this.#db.enterprise.hasOrgSchema ? " AND access IS NOT 'oneway'" : "";
    const senderRow = this.#db.one(
      `SELECT 1 AS x FROM station_members WHERE station = ? AND workspace = ? AND rig IS NULL${onewayGuard}`,
      sender,
      workspace,
    );
    if (!senderRow) return false;
    const rigRow = this.#db.one(
      `SELECT 1 AS x FROM station_members WHERE station = ? AND workspace = ? AND rig = 1 AND enrolled_by = ?${onewayGuard}`,
      rig,
      workspace,
      sub,
    );
    return Boolean(rigRow);
  }

  /** A person no longer in a workspace: their rigs and unused rig enrollment tokens leave it with them. Returns whether any removed rig was shared with another workspace. */
  rigsGone(workspace: string, sub: string): boolean {
    this.#db.run("DELETE FROM enrollments WHERE workspace = ? AND created_by = ? AND rig = 1", workspace, sub);
    let removedShared = false;
    for (const r of this.#db.rows("SELECT station FROM station_members WHERE workspace = ? AND rig = 1 AND enrolled_by = ?", workspace, sub)) {
      const station = r.station as string;
      const was = this.#db.memberships(station);
      const home = was[0]!;
      if (was.length > 1) removedShared = true;
      this.#db.run("DELETE FROM station_members WHERE station = ? AND workspace = ?", station, workspace);
      this.left(station, home);
    }
    return removedShared;
  }

  /** Whether `sub` may add a station (or a rig) to `workspace` now, before a machine is asked to come (pairing.ts). */
  mayEnroll(sub: string, workspace: string, rig: boolean): void {
    if (rig) this.#db.role(sub, workspace);
    else this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkByod(workspace);
    if (rig ? this.#rigsFull(workspace) : this.#stationsFull(workspace)) fail(429, rig ? "too_many_rigs" : "too_many_stations");
  }

  /**
   * `alone`: the desktop app adds its own computer by itself, with its person's chats on it. Good only while nobody else
   * is in the workspace or was let into it, and no station is there: looked at here and again as it is redeemed, since
   * its person may invite someone on another device in between, who would read chats nobody asked them about. `station`:
   * the one to be added, where the app says it (one from before does not: refused as it is redeemed).
   */
  async createEnrollment(sub: string, workspace: string, name: string, alone = false, station: string | null = null): Promise<{ token: string; expires_at: number }> {
    const allowed = () => {
      this.#db.role(sub, workspace, MANAGERS);
      this.#db.enterprise.checkByod(workspace);
      if (alone && !this.#alone(workspace, sub, station)) fail(409, "not_alone");
      return true;
    };
    allowed();
    return (await this.#mintEnrollment(sub, workspace, name, false, alone, allowed))!;
  }

  /**
   * Whether `workspace` is `sub`'s alone, nobody else added or invited (they may have left it to another since they
   * asked), with no whole station but `station` where that came in by itself: its token may be asked twice, and one
   * added by hand stays so. Never one a person took out of it, however late the asking or its token comes: what they
   * said stands till they add it themselves.
   */
  #alone(workspace: string, sub: string, station: string | null = null): boolean {
    return this.#db.onePersons(workspace)
      && Boolean(this.#db.one("SELECT 1 AS x FROM members WHERE workspace = ? AND sub = ?", workspace, sub))
      && this.#db.one("SELECT COUNT(*) AS n FROM station_members WHERE workspace = ? AND rig IS NULL AND (station IS NOT ? OR alone IS NOT 1)", workspace, station)!.n === 0
      && !this.#db.one("SELECT 1 AS x FROM stations_taken_out WHERE workspace = ? AND station IS ?", workspace, station);
  }

  /**
   * A rig's enrollment: any member adds one, which is theirs (a rig holds nothing of the workspace and asks nothing
   * of its stations; what runs on it is its person's to grant). A station is its managers' to add.
   */
  async createRigEnrollment(sub: string, workspace: string, name: string): Promise<{ token: string; expires_at: number }> {
    this.#db.role(sub, workspace);
    this.#db.enterprise.checkByod(workspace);
    return this.enrollment(sub, workspace, name, true);
  }

  async enrollment(sub: string, workspace: string, name: unknown, rig = false, alone = false): Promise<{ token: string; expires_at: number }> {
    return (await this.#mintEnrollment(sub, workspace, name, rig, alone))!;
  }

  async #mintEnrollment(
    sub: string,
    workspace: string,
    name: unknown,
    rig: boolean,
    alone: boolean,
    recheck?: () => boolean,
    onCommit?: (now: number) => void,
  ): Promise<{ token: string; expires_at: number } | null> {
    const clean = cleanName(name) ?? fail(400, "invalid_name");
    if (rig ? this.#rigsFull(workspace) : this.#stationsFull(workspace)) fail(429, rig ? "too_many_rigs" : "too_many_stations");
    // (pasted after a command: never beginning with `-`, auth.ts pastedSecret)
    const token = pastedSecret();
    const hash = await digest(token);
    // Asked again after the token's hash is made: membership, key, workspace, or caps may have changed meanwhile.
    if (recheck && !recheck()) return null;
    if (rig) this.#db.role(sub, workspace);
    if (!this.#db.one("SELECT 1 AS x FROM workspaces WHERE id = ?", workspace)) fail(404, "workspace_not_found");
    this.#db.enterprise.checkByod(workspace);
    if (rig ? this.#rigsFull(workspace) : this.#stationsFull(workspace)) fail(429, rig ? "too_many_rigs" : "too_many_stations");
    const now = nowSeconds();
    const expires = now + ENROLLMENT_TTL_SEC;
    this.#db.ctx.storage.transactionSync(() => {
      onCommit?.(now);
      this.#db.run("DELETE FROM enrollments WHERE expires_at <= ?", now);
      this.#db.run("INSERT INTO enrollments (token_hash, workspace, name, created_by, expires_at, rig, alone) VALUES (?, ?, ?, ?, ?, ?, ?)", hash, workspace, clean, sub, expires, rig ? 1 : null, alone ? 1 : null);
    });
    return { token, expires_at: expires };
  }

  // ── provisioning keys ───────────────────────────────────────────────────
  // A console that makes machines for a workspace on its own (Monoid Machine's auto-provisioning) holds a key of the
  // workspace's, which an owner or admin made for it by Connect (`/connect/station?mode=provision`, web) or Workspace
  // settings. With it the console asks for one station enrollment at a time (`/v1/provision/enrollments`), each the
  // same one-hour, one-use token an owner's 添加 station makes, of a whole station (never a rig: a rig is its person's,
  // which no console is). The key belongs to the workspace: it works until explicitly revoked, expired, or the
  // workspace is deleted, and the station limit holds.

  /** Checks that `sub` manages `workspace`. On admin routes (`revealWorkspace`), an existing workspace where `sub` is not a member fails 403 instead of 404. */
  #requireManager(sub: string, workspace: string, revealWorkspace: boolean): void {
    const row = this.#db.one("SELECT role FROM members WHERE workspace = ? AND sub = ?", workspace, sub);
    if (!row) {
      if (revealWorkspace && this.#db.one("SELECT 1 AS x FROM workspaces WHERE id = ?", workspace)) fail(403, "forbidden");
      fail(404, "workspace_not_found");
    }
    if (!MANAGERS.includes(row!.role as Role)) fail(403, "forbidden");
  }

  /** Checks that `sub`'s account still exists and is not blocked, returning its email. */
  #requireUnblockedUser(sub: string): string {
    const row = this.#db.one("SELECT email, blocked FROM users WHERE sub = ?", sub);
    if (!row || row.blocked !== null) fail(403, "forbidden");
    return typeof row!.email === "string" ? row!.email : "";
  }

  /**
   * Checks that `sub` may list, make and revoke `workspace`'s provisioning keys: its owners and admins always; a platform
   * operator (`allowOperatorProvision`: the console's own session, or an admin key with `workspaces:provision`,
   * `workspaces:admin` or `*`, api.ts) also when the workspace was made letting them (`operator_provision`) and its
   * owners have not turned that off. The operator is never added to it.
   */
  #requireProvisionAccess(sub: string, workspace: string, revealWorkspace: boolean, allowOperatorProvision: boolean): void {
    const member = this.#db.one("SELECT role FROM members WHERE workspace = ? AND sub = ?", workspace, sub);
    if (member && MANAGERS.includes(member.role as Role)) return;
    const ws = this.#db.one("SELECT operator_provision FROM workspaces WHERE id = ?", workspace);
    if (!ws) fail(404, "workspace_not_found");
    if (allowOperatorProvision && ws!.operator_provision === 1) {
      this.#requireUnblockedUser(sub);
      return;
    }
    if (revealWorkspace || member) fail(403, "forbidden");
    fail(404, "workspace_not_found");
  }

  provisionKeys(sub: string, workspace: string, revealWorkspace = false, allowOperatorProvision = false): ProvisionKeyView[] {
    this.#requireProvisionAccess(sub, workspace, revealWorkspace, allowOperatorProvision);
    return this.#db.rows(
      `SELECT ${PROVISION_COLUMNS}, u.email AS created_by_email FROM provision_keys k LEFT JOIN users u ON u.sub = k.created_by WHERE k.workspace = ? ORDER BY k.created_at DESC, k.id DESC`,
      workspace,
    ).map(provisionView);
  }

  /** Makes a key. With `auditBy`, writes its `workspace.provision_key_create` row in the same SQLite transaction: no key without its row. */
  async createProvisionKey(sub: string, workspace: string, name: unknown, days?: unknown, revealWorkspace = false, auditBy?: string, allowOperatorProvision = false): Promise<ProvisionKeyView & { key: string }> {
    this.#requireUnblockedUser(sub);
    this.#requireProvisionAccess(sub, workspace, revealWorkspace, allowOperatorProvision);
    this.#db.enterprise.checkByod(workspace);
    const now = nowSeconds();
    const terms = provisionKeyTerms(name, days, now);
    if (this.#db.activeProvisionKeyCount(workspace, now) >= PROVISION_KEYS_MAX) fail(409, "too_many_keys");
    const minted = await mintProvisionKey();
    let email = "";
    // (its maker may have been blocked, deleted, or demoted, or other keys been made, while the hash was made)
    const written = this.#db.ctx.storage.transactionSync(() => {
      email = this.#requireUnblockedUser(sub);
      this.#requireProvisionAccess(sub, workspace, revealWorkspace, allowOperatorProvision);
      this.#db.enterprise.checkByod(workspace);
      if (this.#db.activeProvisionKeyCount(workspace, nowSeconds()) >= PROVISION_KEYS_MAX) fail(409, "too_many_keys");
      insertProvisionKey(this.#db, workspace, terms, minted, sub, now);
      if (!auditBy) return null;
      const workspaceName = (this.#db.one("SELECT name FROM workspaces WHERE id = ?", workspace)?.name as string | undefined) ?? workspace;
      return this.#host.recordAuditRow(auditBy, "workspace.provision_key_create", workspaceName, provisionKeyNote({ id: minted.id, prefix: minted.prefix, name: terms.name, created_at: now, expires_at: terms.expiresAt }));
    });
    this.#host.changed(workspace, false, [], null, "none");
    if (auditBy && written) this.#host.emitAudit(auditBy, "workspace.provision_key_create", written.target, written.detail, written.at);
    return provisionKeyMade(workspace, terms, minted, sub, email, now);
  }

  /** Revokes a key; `revoked` says whether this call did (false: it was already), which api.ts keeps out of its answer. With `auditBy`, writes the single audit row in the same SQLite transaction. */
  revokeProvisionKey(sub: string, workspace: string, keyId: unknown, revealWorkspace = false, auditBy?: string, allowOperatorProvision = false): { id: string; name: string; prefix: string; revoked: boolean } {
    const done = this.#db.ctx.storage.transactionSync(() => {
      this.#requireUnblockedUser(sub);
      this.#requireProvisionAccess(sub, workspace, revealWorkspace, allowOperatorProvision);
      this.#db.enterprise.checkWorkspaceWritable(workspace);
      const row = typeof keyId === "string" && keyId ? this.#db.one("SELECT id, name, prefix, revoked_at FROM provision_keys WHERE id = ? AND workspace = ?", keyId, workspace) : undefined;
      if (!row) fail(404, "key_not_found");
      let revoked = false;
      let written: { at: number; target: string; detail: string } | null = null;
      if (row!.revoked_at === null) {
        const updated = this.#db.rows("UPDATE provision_keys SET revoked_at = ? WHERE id = ? AND workspace = ? AND revoked_at IS NULL RETURNING id", nowSeconds(), row!.id, workspace);
        revoked = updated.length > 0;
        if (revoked && auditBy) {
          const workspaceName = (this.#db.one("SELECT name FROM workspaces WHERE id = ?", workspace)?.name as string | undefined) ?? workspace;
          written = this.#host.recordAuditRow(auditBy, "workspace.provision_key_revoke", workspaceName, [row!.prefix as string, row!.id as string, row!.name as string].join(" · "));
        }
      }
      return { id: row!.id as string, name: row!.name as string, prefix: row!.prefix as string, revoked, written };
    });
    if (done.revoked) {
      this.#host.changed(workspace, false, [], null, "none");
      if (auditBy && done.written) {
        this.#host.emitAudit(auditBy, "workspace.provision_key_revoke", done.written.target, done.written.detail, done.written.at);
      }
    }
    return { id: done.id, name: done.name, prefix: done.prefix, revoked: done.revoked };
  }

  /** The working key of this hash: neither revoked nor expired, and its workspace still exists. */
  #activeProvisionKey(keyHash: string, now: number): Row | null {
    const row = this.#db.one(
      `SELECT ${PROVISION_COLUMNS}, w.name AS workspace_name FROM provision_keys k JOIN workspaces w ON w.id = k.workspace
       WHERE k.key_hash = ? AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > ?)`,
      keyHash, now,
    );
    if (!row) return null;
    this.#db.enterprise.checkByod(row.workspace as string);
    return row;
  }

  #touchProvisionKey(row: Row, now: number): void {
    const last = row.last_used_at as number | null;
    if (last === null || now - last >= PROVISION_USED_EVERY_S) this.#db.run("UPDATE provision_keys SET last_used_at = ? WHERE id = ?", now, row.id);
  }

  verifyProvisionKey(keyHash: string): { key_id: string; name: string; prefix: string; workspace: string; workspace_name: string; expires_at: number | null } | null {
    const now = nowSeconds();
    const row = this.#activeProvisionKey(keyHash, now);
    if (!row) return null;
    this.#touchProvisionKey(row, now);
    return { key_id: row.id as string, name: row.name as string, prefix: row.prefix as string, workspace: row.workspace as string, workspace_name: row.workspace_name as string, expires_at: (row.expires_at as number | null) ?? null };
  }

  /** One station's enrollment by a key (null: no working key), enrolled under non-human subject `pk:<id>`. */
  async createProvisionedEnrollment(keyHash: string, name: unknown): Promise<{ workspace: string; token: string; expires_at: number } | null> {
    const row = this.#activeProvisionKey(keyHash, nowSeconds());
    if (!row) return null;
    const workspace = row.workspace as string;
    let active: Row | null = null;
    const made = await this.#mintEnrollment(
      `pk:${row.id as string}`,
      workspace,
      name,
      false,
      false,
      () => {
        active = this.#activeProvisionKey(keyHash, nowSeconds());
        return Boolean(active && active.id === row.id && active.workspace === workspace);
      },
      (now) => {
        if (active) this.#touchProvisionKey(active, now);
      },
    );
    return made ? { workspace, ...made } : null;
  }

  /** Whether a workspace has no room for one more whole station (`station`, counted already in its org's pool, aside). */
  #stationsFull(workspace: string, station: string | null = null): boolean {
    const stations = this.#db.one("SELECT COUNT(*) AS n FROM station_members WHERE workspace = ? AND rig IS NULL", workspace)!.n as number;
    return stations >= this.#host.stationCap(workspace) || this.#db.enterprise.poolFull(workspace, "stations", station);
  }

  #rigsFull(workspace: string): boolean {
    const rigs = this.#db.one(`SELECT COUNT(*) AS n FROM station_members WHERE workspace = ? AND rig = 1${this.#db.enterprise.hasOrgSchema ? " AND access IS NOT 'oneway'" : ""}`, workspace)!.n as number;
    return rigs >= this.#host.rigCap(workspace) || this.#db.enterprise.poolFull(workspace, "rigs");
  }

  /**
   * A station redeems an enrollment token. The caller has checked that the station holds the key for `station`.
   * Re-enrolling moves the station: it leaves every other workspace it is in. Joining (`join`, POST /v1/stations/join)
   * it stays in them and joins this one too; a station whose home is locked joins locked
   * workspaces only (an unlocked one's members are this cloud's word, which the home's lock took away). It pins each
   * locked workspace's lock there. `home` is the workspace it joined first, whose say goes for the machine.
   * `rig`: the machine enrolls as a rig, which a rig's token alone makes (a station's program from before rigs would
   * serve the workspace as a station under a rig's name) and no other does; a rig is in one workspace, so it never
   * joins. Its answer names its person (`rig`).
   */
  async enroll(token: string, station: string, version: string | null, join = false, locks = false, rig = false, caps = ""): Promise<{ workspace: string; workspace_name: string; name: string; home: string; alone?: true; rig?: { owner: string; owner_email: string; owner_name: string }; org?: { id: string } }> {
    const hash = await digest(token);
    if (join) this.#db.enterprise.checkStationJoin(station);
    let row = this.#db.one("SELECT workspace, name, created_by, rig, alone FROM enrollments WHERE token_hash = ? AND expires_at > ?", hash, nowSeconds());
    // An org workspace token stays in org_enrollments until the binding commits.
    // (an org's station never joins a second workspace: directory/orgs.ts `redeemOrgEnrollment`)
    const redeemed = !row && !rig ? this.#db.enterprise.redeemOrgEnrollment(hash, station, version, join) : null;
    if (redeemed?.into === "inventory") {
      const capsChanged = this.#db.recordStationCaps(station, caps, this.#host);
      this.#host.sendState(station, true, capsChanged);
      return { workspace: "", workspace_name: "", name: redeemed.name, home: this.#db.memberships(station)[0] ?? "", org: { id: redeemed.org } };
    }
    if (redeemed) row = { workspace: redeemed.workspace, name: redeemed.name, created_by: redeemed.actor, rig: null, alone: null };
    if (!row) fail(404, "enrollment_not_found");
    if ((row!.rig === 1) !== rig) fail(409, row!.rig === 1 ? "rig_enrollment" : "station_enrollment");
    const workspace = row!.workspace as string;
    const w = this.#db.one("SELECT name FROM workspaces WHERE id = ?", workspace);
    if (!w) {
      if (!redeemed) this.#db.run("DELETE FROM enrollments WHERE token_hash = ?", hash);
      return fail(404, "enrollment_not_found");
    }
    const byOrg = redeemed?.org ?? null;
    this.#db.enterprise.checkStationEnrollBoundary(station, workspace, byOrg);
    if (!redeemed) this.#db.enterprise.checkByod(workspace);
    // A token kept by a Directory from before #rigsGone took unused tokens must not bring a departed person's rig back.
    if (rig && !this.#db.one("SELECT 1 AS x FROM members WHERE workspace = ? AND sub = ?", workspace, row!.created_by)) fail(404, "enrollment_not_found");
    const was = this.#db.memberships(station);
    const member = was.includes(workspace);
    const existing = member ? this.#db.one("SELECT rig FROM station_members WHERE workspace = ? AND station = ?", workspace, station) : undefined;
    if (join && member && (existing?.rig === 1) !== rig) fail(409, row!.rig === 1 ? "rig_enrollment" : "station_enrollment");
    // Across a lock: any locked workspace into an unlocked workspace; or into a locked one, by a station that would not pin it.
    // A chain moved is on or off by its root's log, which this cloud never reads: into one as into a locked one; out
    // of one as the home, no refusal on a guess (the asker's own check comes first, the station's own after: it takes
    // no members of a workspace that is off while any workspace is on, station/src/cloud/state.ts `leftOut`).
    const anyLockedOn = was.some((w) => this.#host.locked(w) && !this.#host.moved(w));
    if (join && !member && was.length > 0 && (anyLockedOn ? !this.#host.locked(workspace) : this.#host.locked(workspace) && !locks)) fail(409, "locked_workspace");
    // Several tokens may be out at once: the last free place goes to the first redeemed.
    // Re-enrolling in the same workspace under the other mode counts toward that mode's cap.
    const sameKind = member && (existing?.rig === 1) === rig;
    if (!sameKind && (rig ? this.#rigsFull(workspace) : this.#stationsFull(workspace, station))) fail(429, rig ? "too_many_rigs" : "too_many_stations");
    if (row!.alone === 1 && !this.#alone(workspace, row!.created_by as string, station)) fail(409, "not_alone");
    const left = join ? [] : was.filter((w) => w !== workspace);
    // A whole station whose identity this cloud never enrolled before, enrolled by one who claimed a referral: the
    // claim counts (referrals.ts). Each identity is noted as enrolled for good, and the account as having begun.
    let raised: string[] = [];
    const provisioned = String(row!.created_by).startsWith("pk:") || byOrg !== null;
    this.#db.ctx.storage.transactionSync(() => {
      const known = Boolean(this.#db.one("SELECT 1 AS x FROM enrolled_stations WHERE station = ?", station));
      if (!known) this.#db.run("INSERT INTO enrolled_stations (station, at) VALUES (?, ?)", station, nowSeconds());
      if (!rig && !provisioned) this.#db.run("UPDATE users SET first_station_at = COALESCE(first_station_at, ?) WHERE sub = ?", nowSeconds(), row!.created_by);
      if (!redeemed) this.#db.run("DELETE FROM enrollments WHERE token_hash = ?", hash);
      if (!rig) this.#host.managedEnrolled(hash, station);
      this.#db.run("INSERT INTO stations (id, last_seen, version) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET last_seen = excluded.last_seen, version = excluded.version", station, nowSeconds(), version);
      for (const other of left) this.#db.run("DELETE FROM station_members WHERE workspace = ? AND station = ?", other, station);
      if (join && member) this.#db.run("UPDATE station_members SET name = ? WHERE workspace = ? AND station = ?", row!.name, workspace, station);
      else {
        // Enrolled again where it is (moving), it keeps its emoji and icon there.
        this.#db.run(`INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig, alone) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (workspace, station) DO UPDATE SET name = excluded.name, enrolled_at = excluded.enrolled_at, enrolled_by = excluded.enrolled_by, rig = excluded.rig, alone = excluded.alone${this.#db.enterprise.hasOrgSchema ? ", access = NULL" : ""}`,
          workspace, station, row!.name, nowSeconds(), row!.created_by, rig ? 1 : null, row!.alone === 1 ? 1 : null);
      }
      if (redeemed) this.#db.enterprise.onStationEnrolledTx(hash, redeemed, station, workspace);
      if (!rig && !provisioned && was.length === 0 && !known) raised = this.#host.activateReferral(row!.created_by as string, station);
    });
    if (raised.length > 0) {
      this.#host.tell(raised, LIST);
      this.#host.adminChanged("users", "workspaces");
    }
    if (redeemed) this.#db.enterprise.notifyOrgs([redeemed.org]);
    const now = this.#db.memberships(station);
    const home = now[0]!;
    const shared = was.length > 1 || now.length > 1;
    const capsChanged = this.#db.recordStationCaps(station, caps, this.#host);
    // Already connected (re-enrolled while running): deliver its new state before notifying peer workspaces so a
    // peer refresh reads the updated station state.
    this.#host.sendState(station, left.length > 0 || was.length > 0 || capsChanged, capsChanged);
    // Newly sharing `workspace` with its members: wake any already-kept personal locks on an open presence socket.
    if (!member) this.#host.wakePersonLocks([station], this.#db.members(workspace));
    const owner = rig ? this.#db.one("SELECT email, name FROM users WHERE sub = ?", row!.created_by) : undefined;
    await this.#host.delivered();
    // A pure rig enrollment/rename does not change the workspace's full-station roster (`peers`), and rigs receive no
    // `rigs` list in their state frames; notify full stations only (the enrolling rig got `sendState(station)` above).
    const rigOnlyChange = rig && (!member || existing?.rig === 1);
    const after = this.#db.memberships(station);
    this.#host.changed(workspace, true, [], null, rigOnlyChange ? "full" : "all", shared);
    for (const other of left) this.#host.changed(other, true, [], null, "all", shared);
    const notified = new Set<string>([workspace, ...left]);
    if (join && was.length > 0 && home !== was[0] && was[0] !== workspace && after.includes(was[0]!)) {
      this.#host.changed(was[0]!, true, [], null, "all", shared);
      notified.add(was[0]!);
    }
    for (const other of after) {
      if (!notified.has(other)) this.#host.changed(other, false, [], null, "none", true);
    }
    return {
      workspace, workspace_name: w.name as string, name: row!.name as string, home,
      // (the station gives its person's own chats to the workspace on this word alone)
      ...(row!.alone === 1 ? { alone: true as const } : {}),
      ...(byOrg && hasCap(caps, CAP_ORG_ONEWAY) ? { org: { id: byOrg } } : {}),
      ...(rig ? { rig: { owner: row!.created_by as string, owner_email: (owner?.email as string | undefined) ?? "", owner_name: (owner?.name as string | undefined) ?? "" } } : {}),
    };
  }

  /** A new name, a new emoji, a new icon (null or "" takes either away), or several; what is not given stays. */
  updateStation(sub: string, workspace: string, station: string, input: { name?: unknown; emoji?: unknown; icon?: unknown }): WorkspaceView {
    if (!MANAGERS.includes(this.#db.role(sub, workspace)) && !this.#db.one("SELECT 1 AS x FROM station_members WHERE station = ? AND workspace = ? AND rig = 1 AND enrolled_by = ?", station, workspace, sub)) fail(403, "forbidden");
    this.#db.enterprise.checkWorkspaceWritable(workspace);
    const name = input.name === undefined ? undefined : cleanName(input.name) ?? fail(400, "invalid_name");
    const emoji = input.emoji === undefined ? undefined : input.emoji === null || input.emoji === "" ? null : cleanEmoji(input.emoji) ?? fail(400, "invalid_emoji");
    const icon = input.icon === undefined ? undefined : input.icon === null || input.icon === "" ? null : cleanIcon(input.icon, publicOrigins(this.#db.env)) ?? fail(400, "invalid_icon");
    if (name === undefined && emoji === undefined && icon === undefined) fail(400, "invalid_name");
    const existing = this.#db.one("SELECT rig FROM station_members WHERE station = ? AND workspace = ?", station, workspace) ?? fail(404, "station_not_found");
    this.#db.enterprise.checkStationUpdate(workspace, station);
    if (name !== undefined) this.#db.run("UPDATE station_members SET name = ? WHERE station = ? AND workspace = ?", name, station, workspace);
    if (emoji !== undefined) this.#db.run("UPDATE station_members SET emoji = ? WHERE station = ? AND workspace = ?", emoji, station, workspace);
    if (icon !== undefined) this.#db.run("UPDATE station_members SET icon = ? WHERE station = ? AND workspace = ?", icon, station, workspace);
    const kept = this.#host.changed(workspace, false, [], null, existing.rig === 1 ? "full" : "all");
    if (name !== undefined) this.#host.sendState(station);
    return this.#host.view(sub, workspace, kept);
  }

  /**
   * What a station is here: a whole one (`full`), or one that only runs tasks (`tasks`: a rig). A whole station the
   * member who added it (`enrolled_by`) or any workspace owner or admin may make one that runs tasks, and it is the
   * one who did it's then (`enrolled_by` becomes them). A rig is whose it is: an existing one is never taken over, and
   * only that person makes it whole again, and only where they manage the workspace, as a member adds no whole
   * station. The machine itself becomes it only by what that person's device asked of it (tasks) or they signed
   * (full), which the app brings it first: this lists it so. A station in several workspaces stays whole (a rig is in
   * one), and a workspace keeps one whole station at least.
   */
  async setStationMode(sub: string, workspace: string, station: string, mode: unknown): Promise<WorkspaceView> {
    const role = this.#db.role(sub, workspace);
    if (mode !== "full" && mode !== "tasks") fail(400, "invalid_name");
    const row = this.#db.one("SELECT rig, enrolled_by FROM station_members WHERE station = ? AND workspace = ?", station, workspace) ?? fail(404, "station_not_found");
    this.#db.enterprise.checkStationNotManaged(workspace, station);
    if ((row.rig === 1) !== (mode === "tasks")) {
      const oldMemberships = this.#db.memberships(station);
      const oldHome = oldMemberships[0];
      const mine = row.enrolled_by === sub;
      if (mode === "tasks") {
        if (!mine && !MANAGERS.includes(role)) fail(403, "forbidden");
        if (!this.#db.one("SELECT 1 AS x FROM station_members WHERE workspace = ? AND rig IS NULL AND station != ?", workspace, station)) fail(409, "last_station");
      } else {
        if (!mine || !MANAGERS.includes(role)) fail(403, "forbidden");
      }
      // Changing a station's mode can shift its home workspace (ordered by full-before-rig, enrolled_at, rowid).
      // Refuse shifting away from a locked home to an unlocked workspace: a locked station's `succeed()` refuses
      // an unpinned home and would split-brain.
      if (oldHome !== undefined && this.#host.locked(oldHome) && !this.#host.moved(oldHome)) {
        const nextHome = this.#db.one(
          "SELECT workspace FROM station_members WHERE station = ? ORDER BY CASE WHEN workspace = ? THEN ? ELSE (rig IS NOT NULL) END, enrolled_at, rowid LIMIT 1",
          station,
          workspace,
          mode === "tasks" ? 1 : 0,
        )?.workspace as string | undefined;
        if (nextHome !== undefined && nextHome !== oldHome && !this.#host.locked(nextHome)) fail(409, "locked_workspace");
      }
      if (mode === "tasks") {
        if (this.#rigsFull(workspace)) fail(429, "too_many_rigs");
        // Theirs already, or (an owner's or admin's doing) theirs now: the rig's owner is who made it one.
        this.#db.run("UPDATE station_members SET rig = 1, enrolled_by = ? WHERE station = ? AND workspace = ?", sub, station, workspace);
      } else {
        if (this.#stationsFull(workspace)) fail(429, "too_many_stations");
        this.#db.run("UPDATE station_members SET rig = NULL WHERE station = ? AND workspace = ?", station, workspace);
      }
      // Deliver urgent state to the station BEFORE queueing workspace / peer notifications so a peer client's
      // `GET /workspaces` refresh reads the station after the mode transition has been delivered.
      this.#host.sendState(station, true);
      await this.#host.delivered();
      const afterMemberships = this.#db.memberships(station);
      const newHome = afterMemberships[0];
      const shared = oldMemberships.length > 1 || afterMemberships.length > 1;
      this.#host.changed(workspace, true, [], null, "all", shared);
      const notified = new Set<string>([workspace]);
      if (newHome !== oldHome) {
        if (oldHome && oldHome !== workspace && afterMemberships.includes(oldHome)) {
          this.#host.changed(oldHome, true, [], null, "all", shared);
          notified.add(oldHome);
        }
        if (newHome && newHome !== workspace && afterMemberships.includes(newHome)) {
          this.#host.changed(newHome, true, [], null, "all", shared);
          notified.add(newHome);
        }
      }
      for (const other of afterMemberships) {
        if (!notified.has(other)) this.#host.changed(other, false, [], null, "none", true);
      }
    }
    return this.#host.view(sub, workspace);
  }

  /**
   * Takes a station out of this workspace only; it stays in the others it is in. A rig: its person may too. `gone`: a
   * managed station whose sandbox its provider already deleted (directory/l4es.ts `deleted`), let go whatever the lock
   * says (it can never come back to say otherwise).
   */
  async removeStation(sub: string, workspace: string, station: string, gone = false): Promise<WorkspaceView> {
    const mine = this.#db.role(sub, workspace);
    const row = this.#db.one("SELECT rig, enrolled_by FROM station_members WHERE station = ? AND workspace = ?", station, workspace);
    if (!MANAGERS.includes(mine) && !(row?.rig === 1 && row.enrolled_by === sub)) fail(403, "forbidden");
    if (!row) {
      this.#db.enterprise.checkWorkspaceWritable(workspace);
      return this.#host.view(sub, workspace);
    }
    this.#db.enterprise.checkStationNotManaged(workspace, station);
    const was = this.#db.memberships(station);
    const home = was[0];
    // (a whole station a linear lock on holds is taken out of it first, by a manager's device there: else the cloud's
    // list would part from the lock's; a rig is no station of the lock)
    if (!gone && row.rig !== 1 && this.#host.lockStations(workspace)?.has(station)) fail(409, "lock_station_required");
    const shared = was.length > 1;
    this.#db.run("DELETE FROM station_members WHERE station = ? AND workspace = ?", station, workspace);
    if (row.rig !== 1) this.#db.run("INSERT OR IGNORE INTO stations_taken_out (workspace, station) VALUES (?, ?)", workspace, station);
    const now = this.#db.memberships(station);
    if (now.length === 0) {
      // (an org's station stays in its inventory, in no workspace)
      if (!this.#db.enterprise.deleteUnattachedStation(station, this.#db)) this.#host.disconnect(station);
    } else {
      // Until it hears it, it takes that workspace's members still.
      this.#host.sendState(station, true);
    }
    await this.#host.delivered();
    const kept = this.#host.changed(workspace, true, [], null, row.rig === 1 ? "full" : "all", shared);
    const after = this.#db.memberships(station);
    if (after.length > 0) {
      const promoted = after[0] !== home ? after[0]! : null;
      if (promoted) this.#host.changed(promoted, true, [], null, "all", true);
      for (const other of after) {
        if (other !== promoted) this.#host.changed(other, false, [], null, "none", true);
      }
    }
    return this.#host.view(sub, workspace, kept);
  }

  /**
   * A station has left a workspace (its row gone already; `home` its home before): in none now, it is let go (4004, as
   * when a station was in one); else it hears where it is now, and, its home gone, the workspace taking over (whose
   * views now name it home) is changed too.
   */
  left(station: string, home: string): void {
    const now = this.#db.memberships(station);
    if (now.length === 0) {
      if (!this.#db.enterprise.deleteUnattachedStation(station, this.#db)) this.#host.disconnect(station);
      return;
    }
    const promoted = now[0] !== home ? now[0]! : null;
    if (promoted) this.#host.changed(promoted, true, [], null, "all", true);
    for (const other of now) {
      if (other !== promoted) this.#host.changed(other, false, [], null, "none", true);
    }
    // Until it hears it, it takes that workspace's members still.
    this.#host.sendState(station, true);
  }

  /** Whether a station is enrolled (in some workspace). */
  isStation(station: string): boolean {
    return this.#db.one("SELECT 1 AS found FROM station_members WHERE station = ?", station) !== undefined;
  }

  // ── what a station's own object asks (station.ts) ──────────────────────

  /**
   * A station's presence socket opens on its object: when it was here noted, it is live, and what to tell it (`frame`,
   * null unless it has a workspace or supports managed inventory).
   */
  stationConnected(station: string, version: string | null, caps = ""): { frame: string | null; gen: number } {
    if (!this.isStation(station) && !this.#db.managedStation(station)) return { frame: null, gen: 0 };
    this.#db.run("UPDATE stations SET last_seen = ?, version = COALESCE(?, version) WHERE id = ?", nowSeconds(), version, station);
    this.#db.recordStationCaps(station, caps, this.#host);
    const frame = this.#host.frame(station);
    if (frame === null) {
      this.#db.run("DELETE FROM live WHERE kind = 'station' AND key = ?", station);
      return { frame: null, gen: 0 };
    }
    return { frame, gen: this.#host.opened("station", station) };
  }

  /** What a station is told as it changed: its state frame, null when it leaves both membership and managed inventory. */
  stationState(station: string): string | null {
    return this.#host.frame(station);
  }

  /** A station's presence socket, opened as `gen`, closed or went silent on its object: when it was here. */
  stationLeft(station: string, gen: number): void {
    this.#db.run("UPDATE stations SET last_seen = ? WHERE id = ?", nowSeconds(), station);
    this.#db.run("DELETE FROM live WHERE kind = 'station' AND key = ? AND gen = ?", station, gen);
  }

  /** What a station said on its socket (on its object), and the frames that answer it. */
  async stationSaid(station: string, message: string): Promise<string[]> {
    const out: string[] = [];
    await this.#host.said(station, message, (frame) => out.push(frame));
    return out;
  }

  /** Synchronously validates and returns authorized `person_lock.get` asks for `Station` DO independent fan-out. */
  stationPersonLockAsks(station: string, message: string) {
    return this.#host.authorizePersonLockAsks(station, message);
  }

  /** A mstill.fail's role, which its credential names (grants.ts). */
  memberRole(sub: string, workspace: string): Role {
    return this.#db.role(sub, workspace);
  }

  // ── revocations ─────────────────────────────────────────────────────────
  // A mstill.fail's credential lasts 30 days and stations check it offline, so what takes one back is told to them: every
  // credential of an account (`sub`) or of a sign-in session (`sid`) issued up to `at` is refused from then on. Each
  // station hears it at once if connected, and all of its workspaces' (of the last 31 days) when it connects.

  /** Takes back an account's credentials in a workspace, or one session's.
   * For `kind === "sub"`, also enqueues a signed enterprise Hub kick in the caller's transaction unless `opts.kick === false`. */
  revoke(workspace: string, kind: "sub" | "sid", id: string, opts?: { kick?: boolean; at?: number }): void {
    const at = opts?.at ?? nowSeconds();
    const stored = this.#db.one(
      "INSERT INTO revocations (workspace, kind, id, at) VALUES (?, ?, ?, ?) ON CONFLICT (workspace, kind, id) DO UPDATE SET at = MAX(revocations.at, excluded.at) RETURNING at",
      workspace,
      kind,
      id,
      at,
    );
    const effectiveAt = typeof stored?.at === "number" ? stored.at : at;
    this.#db.run("DELETE FROM revocations WHERE at < ?", effectiveAt - REVOCATION_DAYS * 86400);
    if (opts?.kick !== false && kind === "sub") {
      this.#host.enqueueHubKickTx(workspace, id, effectiveAt);
    }
    // Which workspace's: a station in several takes it back there alone (one from before them reads no such field).
    const frame = JSON.stringify({ type: "revoke", kind, id, at: effectiveAt, workspace });
    for (const station of this.#db.stationsIn(workspace)) {
      this.#host.deliver("station", station, { frames: [frame] }, { urgent: true });
      for (const ws of this.#host.presence(station)) sendIfOpen(ws, frame);
    }
  }

  /** Sessions signed out (all of an account's with none named): their credentials go, in every workspace of the account. */
  async revokeSessions(sub: string, sids: string[] | null): Promise<void> {
    for (const ws of this.#db.ctx.getWebSockets(`sub:${sub}`)) {
      const { sid } = ws.deserializeAttachment() as { sid?: string };
      if (ws.readyState === WebSocket.OPEN && (sids === null || sid === undefined || sids.includes(sid))) ws.close(1008, "session ended");
    }
    if (sids === null) {
      this.#db.run("DELETE FROM push WHERE sub = ?", sub);
      this.#db.run("DELETE FROM activity_push WHERE sub = ?", sub);
    } else for (const sid of sids) {
      this.#db.run("DELETE FROM push WHERE sub = ? AND sid = ?", sub, sid);
      this.#db.run("DELETE FROM activity_push WHERE sub = ? AND sid = ?", sub, sid);
    }
    for (const row of this.#db.rows("SELECT workspace FROM members WHERE sub = ?", sub)) {
      const workspace = row.workspace as string;
      if (sids === null) this.revoke(workspace, "sub", sub);
      else for (const sid of sids) this.revoke(workspace, "sid", sid);
    }
    await this.#host.delivered();
  }

  // ── push registrations ──────────────────────────
  // A device's push subscription (Web Push) or token (FCM, APNs) is registered with each account signed in on it, one row
  // each, which belongs to the sign-in session that registered it last; signing that session out takes it
  // (revokeSessions).

  /**
   * Registers a device's push subscription or token to an account's session (moving it there from the account's other),
   * as the app of `product`. Registered again, a token keeps the credential that took it (`pushApps`): it is the same app's.
   */
  registerPush(sub: string, sid: string, device: PushDevice, lang: Lang = "zh", shows: Shows | null = null, product: string | null = null, order: PushOrder | null = null): void {
    const [column, value] = device.kind === "web" ? ["endpoint", device.endpoint] : ["token", device.token];
    const nowMs = clock.now();
    const now = nowSeconds();
    // Keep the last opt-out with the preferences on this registration. Old readers ignore it,
    // and moving the row to another cloud preserves it. Only showsOf's fields reach delivery.
    const said = order ? JSON.stringify({ ...shows, pushOrder: order }) : shows ? JSON.stringify(shows) : null;
    let id = "";
    this.#db.ctx.storage.transactionSync(() => {
      // Seed strictly past surviving push rows, persisted sequence high-water mark, and in-memory state so restarts,
      // clock rollbacks, unregisters, and rapid re-registrations never reuse a registration ID.
      const maxId = (this.#db.one("SELECT MAX(id) AS id FROM push WHERE id <= ?", MAX_ULID)?.id as string | null | undefined) ?? null;
      const seqId = (this.#db.one("SELECT last_id AS id FROM push_id_seq WHERE id = 1")?.id as string | null | undefined) ?? null;
      let floor = this.#lastPushId;
      for (const candidate of [maxId, seqId]) {
        if (candidate && (!floor || candidate > floor)) floor = candidate;
      }
      id = nextPushId(floor, nowMs);
      this.#db.run(
        "INSERT INTO push_id_seq (id, last_id) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET last_id = CASE WHEN excluded.last_id > push_id_seq.last_id THEN excluded.last_id ELSE push_id_seq.last_id END",
        id,
      );
      // Preserve a provider-confirmed app on the same platform and APNs environment even if re-registration arrived
      // via another product domain (`product` changed): a push service confirms a token for its own app alone.
      const app = device.kind === "web"
        ? null
        : device.kind === "apns"
          ? ((this.#db.one(
              "SELECT app FROM push WHERE sub = ? AND token = ? AND kind = 'apns' AND sandbox = ?",
              sub, device.token, device.sandbox ? 1 : 0,
            )?.app as string | null | undefined) ?? null)
          : ((this.#db.one(
              "SELECT app FROM push WHERE sub = ? AND token = ? AND kind = 'fcm'",
              sub, device.token,
            )?.app as string | null | undefined) ?? null);
      this.#db.run(`DELETE FROM push WHERE sub = ? AND ${column} = ?`, sub, value);
      if (device.kind === "web") {
        this.#db.run("INSERT INTO push (id, sub, sid, kind, endpoint, p256dh, auth, created, lang, shows, product) VALUES (?, ?, ?, 'web', ?, ?, ?, ?, ?, ?, ?)", id, sub, sid, device.endpoint, device.p256dh, device.auth, now, lang, said, product);
      } else if (device.kind === "apns") {
        this.#db.run("INSERT INTO push (id, sub, sid, kind, token, sandbox, created, lang, shows, app, product) VALUES (?, ?, ?, 'apns', ?, ?, ?, ?, ?, ?, ?)", id, sub, sid, device.token, device.sandbox ? 1 : 0, now, lang, said, app, product);
      } else {
        this.#db.run("INSERT INTO push (id, sub, sid, kind, token, created, lang, shows, app, product) VALUES (?, ?, ?, 'fcm', ?, ?, ?, ?, ?, ?)", id, sub, sid, device.token, now, lang, said, app, product);
      }
      // An account's oldest go past a few dozen devices; pin the newly inserted row as a belt-and-suspenders guard.
      this.#db.run(
        "DELETE FROM push WHERE sub = ? AND id != ? AND id NOT IN (SELECT id FROM push WHERE sub = ? AND id != ? ORDER BY id DESC LIMIT ?)",
        sub, id, sub, id, Math.max(0, LIMITS.pushPerUser - 1),
      );
    });
    if (!this.#lastPushId || id > this.#lastPushId) this.#lastPushId = id;
  }

  /** Looking again supersedes a timed-out write even when the reader switched back to the original language. */
  pushLanguage(sub: string, sid: string, kind: PushDevice["kind"], address: string, change?: { id: string; ticket: string; from: string; lang: Lang }) {
    const column = kind === "web" ? "endpoint" : "token";
    const row = this.#db.one(
      `SELECT rowid, id, COALESCE(lang, '') AS lang FROM push WHERE sub = ? AND sid = ? AND kind = ? AND ${column} = ?`,
      sub, sid, kind, address,
    );
    if (!row) return null;
    const slot = row.rowid as number;
    // SQLite can reuse a rowid after removal. A new registration always has a different id.
    if (change && (row.id !== change.id || row.lang !== change.from)) return null;
    const pending = this.#languageTickets.get(slot);
    if (change && pending !== undefined) {
      if (pending.ticket !== change.ticket) {
        // Several requests may have lost their tickets. Their order of arrival cannot select
        // the language. Only the caller still waiting for its change can confirm it.
        // A proxy can abandon a lookup that reaches us after the next lookup. The row
        // and language still match. Let the active caller check once more without
        // giving an old write the new ticket or displacing the pending choice.
        return pending.confirm ? { id: change.id, lang: change.from, ticket: pending.ticket } : "ticket_changed" as const;
      }
      this.#languageTickets.delete(slot);
      this.#db.run("UPDATE push SET lang = ? WHERE id = ?", change.lang, change.id);
      return { id: change.id, lang: change.lang };
    }
    // After a restart or eviction we can ask the caller to confirm, but cannot apply the old write.
    const ticket = crypto.randomUUID();
    this.#languageTickets.delete(slot);
    if (this.#languageTickets.size >= 1024) this.#languageTickets.delete(this.#languageTickets.keys().next().value!);
    this.#languageTickets.set(slot, { ticket, confirm: !!change });
    return { id: row.id as string, lang: row.lang as string, ticket };
  }

  /** Takes a device's registration off an account (another account's is left alone). */
  unregisterPush(sub: string, device: { endpoint: string } | { token: string }, order: PushOrder | null = null): void {
    const [column, value] = "endpoint" in device ? ["endpoint", device.endpoint] : ["token", device.token];
    // A new registration can already be active by the time this removal arrives. A later
    // deliberate opt-out still removes it, even if a preview update changed its row ID.
    this.#db.run(
      `DELETE FROM push WHERE sub = ? AND ${column} = ? AND
         (CASE WHEN json_valid(shows) THEN
           json_extract(shows, '$.pushOrder.run') = ? AND json_extract(shows, '$.pushOrder.off') >= ?
         END) IS NOT TRUE`,
      sub, value, order?.run ?? null, order?.off ?? null,
    );
  }

  /** The credential that took each of these registrations (push.ts), conditioned on the send-time registration ID and channel/env. */
  pushApps(took: { id: string; token: string; app: string; kind?: "fcm" | "apns"; sandbox?: boolean }[]): void {
    for (const { id, token, app, kind, sandbox } of took) {
      if (kind === "apns") {
        this.#db.run("UPDATE push SET app = ? WHERE id = ? AND kind = 'apns' AND token = ? AND sandbox = ?", app, id, token, sandbox ? 1 : 0);
      } else if (kind === "fcm") {
        this.#db.run("UPDATE push SET app = ? WHERE id = ? AND kind = 'fcm' AND token = ?", app, id, token);
      } else {
        this.#db.run("UPDATE push SET app = ? WHERE id = ? AND token = ?", app, id, token);
      }
    }
  }

  /** Devices whose push service said they are gone: their registrations with every account. */
  dropPush(devices: PushDevice[]): void {
    for (const device of devices) {
      if (device.kind === "web") this.#db.run("DELETE FROM push WHERE endpoint = ?", device.endpoint);
      else if (device.kind === "apns") this.#db.run("DELETE FROM push WHERE kind = 'apns' AND token = ? AND sandbox = ?", device.token, device.sandbox ? 1 : 0);
      else this.#db.run("DELETE FROM push WHERE kind = 'fcm' AND token = ?", device.token);
    }
  }

  /**
   * Where a station's notices go: the workspace they are of (`wanted`, else the station's home), and for each email
   * (lowercased) the registrations of the workspace's members signed in with it. When `includeManagers` is true, also
   * returns push registrations of workspace owners and admins. Null for a station not in it.
   */
  pushTargets(station: string, emails: string[], wanted: string | null = null, includeManagers = false): { workspace: string; devices: Record<string, PushRegistration[]>; managers?: PushRegistration[]; moved?: MovedApp[]; normalDevices?: Record<string, PushRegistration[]>; normalManagers?: PushRegistration[] } | null {
    const memberships = this.#db.memberships(station);
    const workspace = wanted ?? memberships[0];
    if (!workspace || !memberships.includes(workspace)) return null;
    const registration = pushRegistration;
    const devices: Record<string, PushRegistration[]> = {};
    if (emails.length > 0) this.#db.lowerEmails();
    for (const email of new Set(emails.map((e) => e.toLowerCase()))) {
      devices[email] = this.#db.rows(
        `SELECT ${PUSH_COLUMNS} FROM push p JOIN users u ON u.sub = p.sub JOIN members m ON m.sub = p.sub AND m.workspace = ?
         WHERE u.email_lower = ? ORDER BY p.id DESC LIMIT ?`,
        workspace, email, LIMITS.pushPerUser,
      ).map(registration);
    }
    const managers = includeManagers
      ? this.#db.rows(
          `SELECT ${PUSH_COLUMNS} FROM push p JOIN members m ON m.sub = p.sub AND m.workspace = ?
           WHERE m.role IN ('owner', 'admin') ORDER BY p.id DESC LIMIT ?`,
          workspace, 200,
        ).map(registration)
      : undefined;
    // Check cross-product coexistence against ALL registrations for each selected account that still has a still.fail
    // mobile row in the capped result, so a Monoid row past the 32/200 cap still suppresses still.fail.
    const checkSubs = new Set<string>();
    for (const list of Object.values(devices)) {
      for (const d of list) if (d.sub && appProduct(d) === STILLFAIL.id) checkSubs.add(d.sub);
    }
    for (const d of managers ?? []) {
      if (d.sub && appProduct(d) === STILLFAIL.id) checkSubs.add(d.sub);
    }
    const moved: MovedApp[] = [];
    const movedKeys = new Set<string>();
    if (checkSubs.size > 0) {
      const subs = [...checkSubs];
      for (let i = 0; i < subs.length; i += 100) {
        const batch = subs.slice(i, i + 100);
        const placeholders = batch.map(() => "?").join(", ");
        for (const r of this.#db.rows(
          `SELECT DISTINCT sub, kind, app, product FROM push WHERE sub IN (${placeholders}) AND kind IN ('fcm', 'apns')`,
          ...batch,
        )) {
          const kind = r.kind as "fcm" | "apns";
          const sub = r.sub as string;
          const key = `${kind} ${sub}`;
          if (movedKeys.has(key)) continue;
          const product = appProduct({
            kind,
            app: typeof r.app === "string" ? r.app : undefined,
            product: typeof r.product === "string" ? r.product : undefined,
          });
          if (product === "monoid") {
            movedKeys.add(key);
            moved.push({ kind, sub });
          }
        }
      }
    }
    // For normal notices, filter superseded still.fail rows BEFORE taking the newest 32/200 rows so an unmuted Monoid
    // row displaced by a newer superseded still.fail row still enters the cap, while approvals/dismissals keep `devices`/`managers`.
    const isSuperseded = (d: PushRegistration) => !!d.sub && appProduct(d) === STILLFAIL.id && movedKeys.has(`${d.kind} ${d.sub}`);
    const normalDevices: Record<string, PushRegistration[]> = {};
    if (movedKeys.size > 0) {
      for (const [email, list] of Object.entries(devices)) {
        if (!list.some(isSuperseded)) continue;
        normalDevices[email] = this.#db.rows(
          `SELECT ${PUSH_COLUMNS} FROM push p JOIN users u ON u.sub = p.sub JOIN members m ON m.sub = p.sub AND m.workspace = ?
           WHERE u.email_lower = ? AND ${SQL_NOT_SUPERSEDED} ORDER BY p.id DESC LIMIT ?`,
          workspace, email, LIMITS.pushPerUser,
        ).map(registration);
      }
    }
    const normalManagers = managers && movedKeys.size > 0 && managers.some(isSuperseded)
      ? this.#db.rows(
          `SELECT ${PUSH_COLUMNS} FROM push p JOIN members m ON m.sub = p.sub AND m.workspace = ?
           WHERE m.role IN ('owner', 'admin') AND ${SQL_NOT_SUPERSEDED} ORDER BY p.id DESC LIMIT ?`,
          workspace, 200,
        ).map(registration)
      : undefined;
    attachTokenPeers(this.#db, [
      ...Object.values(devices),
      ...(managers ? [managers] : []),
      ...Object.values(normalDevices),
      ...(normalManagers ? [normalManagers] : []),
    ]);
    return {
      workspace,
      devices,
      ...(includeManagers ? { managers } : {}),
      ...(moved.length ? { moved } : {}),
      ...(Object.keys(normalDevices).length ? { normalDevices } : {}),
      ...(normalManagers ? { normalManagers } : {}),
    };
  }
}

/**
 * Records all existing registration IDs sharing each mobile device's `(token, kind, sandbox)` at target selection time,
 * so receipt-time `pushApps` updates every matching account row without polluting rows re-registered mid-flight.
 */
export function attachTokenPeers(db: DirectoryDb, lists: PushRegistration[][]): void {
  const mobile: Extract<PushRegistration, { kind: "fcm" | "apns" }>[] = [];
  const tokenSet = new Set<string>();
  for (const list of lists) {
    for (const d of list) {
      if (d.kind === "web") continue;
      mobile.push(d);
      tokenSet.add(d.token);
    }
  }
  if (!tokenSet.size) return;
  const byKey = new Map<string, PushAppTarget[]>();
  const tokens = [...tokenSet];
  for (let i = 0; i < tokens.length; i += 100) {
    const batch = tokens.slice(i, i + 100);
    const placeholders = batch.map(() => "?").join(", ");
    for (const r of db.rows(
      `SELECT id, kind, token, sandbox, app FROM push WHERE kind IN ('fcm', 'apns') AND token IN (${placeholders})`,
      ...batch,
    )) {
      const kind = r.kind as "fcm" | "apns";
      const key = kind === "apns" ? `apns ${r.sandbox === 1 ? 1 : 0} ${r.token as string}` : `fcm ${r.token as string}`;
      let peers = byKey.get(key);
      if (!peers) {
        peers = [];
        byKey.set(key, peers);
      }
      peers.push(typeof r.app === "string" ? { id: r.id as string, app: r.app } : { id: r.id as string });
    }
  }
  for (const d of mobile) {
    const key = d.kind === "apns" ? `apns ${d.sandbox ? 1 : 0} ${d.token}` : `fcm ${d.token}`;
    const peers = byKey.get(key);
    if (peers && peers.length > 1) d.sameToken = peers;
  }
}

/** A row of `push` (its columns as `PUSH_COLUMNS` reads them) as a registration to push to. */
export function pushRegistration(r: Record<string, unknown>): PushRegistration {
  const lang = langOf(r.lang as string | null);
  const shows = typeof r.shows === "string" ? showsOf(JSON.parse(r.shows) as Record<string, unknown>) : null;
  const id = r.id as string;
  // (whose it is and the sign-in that registered it: the account a push asks whether its person is at another device, push.ts `quieted`)
  const who = { ...(typeof r.sub === "string" ? { sub: r.sub } : {}), ...(typeof r.sid === "string" ? { sid: r.sid } : {}), ...(typeof r.product === "string" ? { product: r.product } : {}) };
  if (r.kind === "web") return { id, lang, shows, ...who, kind: "web", endpoint: r.endpoint as string, p256dh: r.p256dh as string, auth: r.auth as string };
  const app = typeof r.app === "string" ? { app: r.app } : {};
  if (r.kind === "apns") return { id, lang, shows, ...who, kind: "apns", token: r.token as string, sandbox: r.sandbox === 1, ...app };
  return { id, lang, shows, ...who, kind: "fcm", token: r.token as string, ...app };
}

/** A provisioning key's name and when it ends (`days` 1..3650 from `now`, or never), checked before anything is written. */
export function provisionKeyTerms(name: unknown, days: unknown, now: number): { name: string; expiresAt: number | null } {
  const clean = cleanName(name) ?? fail(400, "invalid_name");
  if (days === undefined || days === null) return { name: clean, expiresAt: null };
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 3650) fail(400, "invalid_days");
  return { name: clean, expiresAt: now + (days as number) * 24 * 60 * 60 };
}

/** A new provisioning key: `key` is shown once, only its prefix and hash are kept. Made before a transaction, which awaits nothing. */
export async function mintProvisionKey(): Promise<{ id: string; key: string; prefix: string; keyHash: string }> {
  const key = `${PROVISION_KEY_PREFIX}${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
  return { id: `pk_${ulid()}`, key, prefix: key.slice(0, 13), keyHash: await digest(key) };
}

/** Writes a minted key's row, inside the caller's transaction. */
export function insertProvisionKey(db: DirectoryDb, workspace: string, terms: { name: string; expiresAt: number | null }, minted: { id: string; prefix: string; keyHash: string }, by: string, now: number): void {
  db.run("INSERT INTO provision_keys (id, workspace, name, prefix, key_hash, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", minted.id, workspace, terms.name, minted.prefix, minted.keyHash, by, now, terms.expiresAt);
}

/** A key just made as its maker sees it, the key itself this once. */
export function provisionKeyMade(workspace: string, terms: { name: string; expiresAt: number | null }, minted: { id: string; key: string; prefix: string }, by: string, email: string, now: number): ProvisionKeyView & { key: string } {
  return { id: minted.id, workspace, name: terms.name, prefix: minted.prefix, created_by: by, ...(email ? { created_by_email: email } : {}), created_at: now, expires_at: terms.expiresAt, last_used_at: null, revoked_at: null, key: minted.key };
}

/** A made key as the console's 操作记录 notes it: `<prefix> · <id> · days=<n>|never · <name>`, never the key itself. */
export function provisionKeyNote(made: { id: string; prefix: string; name: string; created_at: number; expires_at: number | null }): string {
  return [made.prefix, made.id, made.expires_at === null ? "never" : `days=${Math.round((made.expires_at - made.created_at) / 86_400)}`, made.name].join(" · ");
}

/** The columns of `push` a registration is made of (`pushRegistration`), as `p`. */
export const PUSH_COLUMNS = "p.id, p.kind, p.endpoint, p.p256dh, p.auth, p.token, p.sandbox, p.lang, p.shows, p.app, p.sub, p.sid, p.product";

/** Active (unrevoked, unexpired) provisioning keys for a workspace, newest first. */
export function activeProvisionKeys(db: DirectoryDb, workspace: string): ProvisionKeyView[] {
  return db.rows(
    `SELECT ${PROVISION_COLUMNS}, u.email AS created_by_email FROM provision_keys k LEFT JOIN users u ON u.sub = k.created_by
     WHERE k.workspace = ? AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > ?)
     ORDER BY k.created_at DESC, k.id DESC`,
    workspace, nowSeconds(),
  ).map(provisionView);
}

function provisionView(r: Row): ProvisionKeyView {
  const email = typeof r.created_by_email === "string" ? r.created_by_email : "";
  return {
    id: r.id as string,
    workspace: r.workspace as string,
    name: r.name as string,
    prefix: r.prefix as string,
    created_by: r.created_by as string,
    ...(email ? { created_by_email: email } : {}),
    created_at: r.created_at as number,
    expires_at: (r.expires_at as number | null) ?? null,
    last_used_at: (r.last_used_at as number | null) ?? null,
    revoked_at: (r.revoked_at as number | null) ?? null,
  };
}
