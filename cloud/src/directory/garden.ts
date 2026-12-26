// A workspace's connected Monoid Garden binding (`workspace_garden`) and in-flight device authorization
// (`garden_grants`). Tokens and device codes are sealed at rest (src/sealed.ts, "sealed1:" prefix); an in-memory
// decrypted mirror keeps `DirectorySockets.frame()` synchronous with zero per-frame decryption overhead.
import { nowSeconds } from "../auth";
import type { WorkspaceGarden } from "../types";
import type { DirectoryDb, DirectoryHost } from "./db";
import { SEALED } from "./l4es";
import { DirectoryError, MANAGERS, fail, type Role, type Row } from "./types";

export const GARDEN_SUMMARY_COLUMNS = "origin, tenant_slug, handle, updated_at, files";

/** Grace period after `expires_at` before another workspace's `beginGrant` sweeps an expired row, far past Garden's 10s HTTP timeouts. */
const GRANT_SWEEP_GRACE_SEC = 60 * 60;

/** Decrypted binding delivered to full stations in their presence `state` frame. `files`: a manager chose to upload the
 * chats' attachments, shown first who can open them there; absent, a station uploads none. */
export type StationGarden = { origin: string; tenant_slug: string; handle: string; token: string; files?: true };

/** Seals and unseals Garden tokens and device codes under distinct purposes (src/sealed.ts). */
export type GardenSealer = {
  sealToken(token: string): Promise<string>;
  unsealToken(sealed: string): Promise<string | null>;
  sealGrant(code: string): Promise<string>;
  unsealGrant(sealed: string): Promise<string | null>;
};

export function workspaceGarden(row: Row | null | undefined): WorkspaceGarden | null {
  return row && typeof row.origin === "string" && row.origin
    ? {
        origin: row.origin as string,
        tenant_slug: row.tenant_slug as string,
        handle: row.handle as string,
        updated_at: row.updated_at as number,
        // (null: no manager answered yet)
        ...(row.files === null || row.files === undefined ? {} : { files: row.files === 1 }),
      }
    : null;
}

export function readWorkspaceGarden(db: DirectoryDb, workspace: string): WorkspaceGarden | null {
  return workspaceGarden(db.one(`SELECT ${GARDEN_SUMMARY_COLUMNS} FROM workspace_garden WHERE workspace = ?`, workspace));
}

export class DirectoryGarden {
  #db: DirectoryDb;
  #host: DirectoryHost;
  #sealer: GardenSealer;
  readonly #mirror = new Map<string, StationGarden>();

  constructor(db: DirectoryDb, host: DirectoryHost, sealer: GardenSealer) {
    this.#db = db;
    this.#host = host;
    this.#sealer = sealer;
  }

  /** Hydrates the in-memory decrypted mirror at DO startup inside `blockConcurrencyWhile`. */
  async hydrate(): Promise<void> {
    this.#mirror.clear();
    const rows = this.#db.rows("SELECT workspace, origin, tenant_slug, handle, token, files FROM workspace_garden");
    for (const r of rows) {
      const sealed = r.token as string;
      const token = sealed.startsWith(SEALED) ? await this.#sealer.unsealToken(sealed) : null;
      if (!token) continue;
      this.#mirror.set(r.workspace as string, {
        origin: r.origin as string,
        tenant_slug: r.tenant_slug as string,
        handle: r.handle as string,
        token,
        ...(r.files === 1 ? { files: true as const } : {}),
      });
    }
  }

  /** Synchronous read for `DirectorySockets.frame(station)`. */
  stationGarden(workspace: string): StationGarden | null {
    return this.#mirror.get(workspace) ?? null;
  }

  /** A manager's answer to whether the chats' attachments are uploaded to the connected Garden. */
  setFiles(sub: string, workspace: string, files: unknown): { garden: WorkspaceGarden } {
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkWorkspaceWritable(workspace);
    if (typeof files !== "boolean") fail(400, "invalid_request");
    const was = readWorkspaceGarden(this.#db, workspace);
    if (!was) fail(409, "garden_not_connected");
    if (was!.files !== files) {
      this.#db.run("UPDATE workspace_garden SET files = ? WHERE workspace = ?", files ? 1 : 0, workspace);
      const held = this.#mirror.get(workspace);
      if (held) {
        const { files: _, ...rest } = held;
        this.#mirror.set(workspace, files ? { ...rest, files: true } : rest);
      }
      this.#host.changed(workspace, true, [], null, "full");
    }
    return { garden: { ...was!, files: files as boolean } };
  }

  /** Clears the in-memory entry when a workspace is deleted. */
  removed(workspace: string): void {
    this.#mirror.delete(workspace);
  }

  #pendingCipher(workspace: string, now = nowSeconds()): string | null {
    const row = this.#db.one(
      "SELECT device_code FROM garden_grants WHERE workspace = ? AND expires_at > ?",
      workspace,
      now,
    );
    return row ? (row.device_code as string) : null;
  }

  #boundTokenId(workspace: string): string | null {
    const row = this.#db.one("SELECT token_id FROM workspace_garden WHERE workspace = ?", workspace);
    return row ? (row.token_id as string) : null;
  }

  /** Verifies manager access and returns the workspace name plus current pending/binding snapshot for CAS. */
  workspaceName(sub: string, workspace: string): {
    name: string;
    expected_grant: string | null;
    expected_token_id: string | null;
  } {
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkWorkspaceWritable(workspace);
    const row = this.#db.one("SELECT name FROM workspaces WHERE id = ?", workspace);
    if (!row) fail(404, "workspace_not_found");
    return {
      name: row!.name as string,
      expected_grant: this.#pendingCipher(workspace, nowSeconds()),
      expected_token_id: this.#boundTokenId(workspace),
    };
  }

  /** Stores a pending device authorization grant (sealed `device_code`), refusing to overwrite a newer grant or connection. */
  async beginGrant(
    sub: string,
    workspace: string,
    input: {
      origin: string;
      device_code: string;
      user_code: string;
      expires_at: number;
      expected_grant: string | null;
      expected_token_id: string | null;
    },
  ): Promise<{ saved: true } | { saved: false }> {
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkWorkspaceWritable(workspace);
    const sealed = await this.#sealer.sealGrant(input.device_code);
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkWorkspaceWritable(workspace);
    const now = nowSeconds();
    const current = this.#db.one(
      "SELECT device_code, expires_at FROM garden_grants WHERE workspace = ?",
      workspace,
    );
    const activeCipher = current && (current.expires_at as number) > now ? (current.device_code as string) : null;
    const grantMatches = input.expected_grant === null
      ? activeCipher === null
      : current?.device_code === input.expected_grant;
    if (!grantMatches || this.#boundTokenId(workspace) !== input.expected_token_id) {
      return { saved: false };
    }
    this.#db.run(
      "DELETE FROM garden_grants WHERE workspace != ? AND expires_at <= ?",
      workspace,
      now - GRANT_SWEEP_GRACE_SEC,
    );
    this.#db.run(
      `INSERT INTO garden_grants (workspace, sub, origin, device_code, user_code, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace) DO UPDATE SET sub = excluded.sub, origin = excluded.origin,
       device_code = excluded.device_code, user_code = excluded.user_code, expires_at = excluded.expires_at`,
      workspace,
      sub,
      input.origin,
      sealed,
      input.user_code,
      input.expires_at,
    );
    return { saved: true };
  }

  /** Reads and validates an in-flight grant for `finish`, returning the unsealed `device_code` and its sealed value. */
  async readGrant(
    sub: string,
    workspace: string,
  ): Promise<{ origin: string; device_code: string; sealed: string }> {
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkWorkspaceWritable(workspace);
    const row = this.#db.one(
      "SELECT sub, origin, device_code, expires_at FROM garden_grants WHERE workspace = ?",
      workspace,
    );
    if (!row) fail(409, "garden_not_started");
    const sealed = row!.device_code as string;
    if ((row!.expires_at as number) <= nowSeconds()) {
      fail(409, "garden_expired");
    }
    if (row!.sub !== sub) fail(403, "forbidden");
    const device_code = await this.#sealer.unsealGrant(sealed);
    if (!device_code) {
      this.#db.run("DELETE FROM garden_grants WHERE workspace = ? AND sub = ? AND device_code = ?", workspace, sub, sealed);
      fail(409, "garden_expired");
    }
    return { origin: row!.origin as string, device_code: device_code!, sealed };
  }

  /** Removes a pending grant (on terminal upstream error) only if it is still the exact grant `(workspace, sub, sealed)`. */
  deleteGrant(workspace: string, sub: string, sealed: string): void {
    this.#db.run("DELETE FROM garden_grants WHERE workspace = ? AND sub = ? AND device_code = ?", workspace, sub, sealed);
  }

  /** Consumes the exact pending grant and persists a new Garden binding, returning `{ saved: false, error, status }` without writing if stale, unauthorized, or non-writable. */
  async connect(
    sub: string,
    workspace: string,
    granted: {
      origin: string;
      tenant_id: string;
      tenant_slug: string;
      principal_id: string;
      handle: string;
      token_id: string;
      token: string;
      expected_sealed: string;
    },
  ): Promise<
    | { saved: true; garden: WorkspaceGarden; revoke: { origin: string; token_id: string; token: string } | null }
    | { saved: false; error: string; status: number }
  > {
    if (!this.#isManager(sub, workspace)) return { saved: false, error: "forbidden", status: 403 };
    const deniedBefore = this.#checkWritablePreCommit(workspace);
    if (deniedBefore) return deniedBefore;
    const sealed = await this.#sealer.sealToken(granted.token);
    if (!this.#isManager(sub, workspace)) return { saved: false, error: "forbidden", status: 403 };
    const deniedAfter = this.#checkWritablePreCommit(workspace);
    if (deniedAfter) return deniedAfter;
    const updated_at = nowSeconds();
    const tx = this.#db.ctx.storage.transactionSync((): { oldRow: Row | null; files: number | null } | null => {
      const consumed = this.#db.one(
        "DELETE FROM garden_grants WHERE workspace = ? AND sub = ? AND device_code = ? RETURNING 1 AS consumed",
        workspace,
        sub,
        granted.expected_sealed,
      );
      if (!consumed) return null;
      const oldRow = this.#db.one("SELECT origin, tenant_id, token_id, token, files FROM workspace_garden WHERE workspace = ?", workspace);
      // (the answer was about who reads this Garden workspace: another one is asked about again)
      const same = oldRow?.origin === granted.origin && oldRow?.tenant_id === granted.tenant_id;
      const files = same ? (oldRow!.files as number | null) : null;
      this.#db.run(
        `INSERT INTO workspace_garden (workspace, origin, tenant_id, tenant_slug, principal_id, handle, token_id, token, updated_at, updated_by, files)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace) DO UPDATE SET origin = excluded.origin, tenant_id = excluded.tenant_id,
         tenant_slug = excluded.tenant_slug, principal_id = excluded.principal_id, handle = excluded.handle,
         token_id = excluded.token_id, token = excluded.token, updated_at = excluded.updated_at, updated_by = excluded.updated_by,
         files = excluded.files`,
        workspace,
        granted.origin,
        granted.tenant_id,
        granted.tenant_slug,
        granted.principal_id,
        granted.handle,
        granted.token_id,
        sealed,
        updated_at,
        sub,
        files,
      );
      return { oldRow: oldRow ?? null, files };
    });
    if (!tx) return { saved: false, error: "garden_not_started", status: 409 };
    this.#mirror.set(workspace, {
      origin: granted.origin,
      tenant_slug: granted.tenant_slug,
      handle: granted.handle,
      token: granted.token,
      ...(tx.files === 1 ? { files: true as const } : {}),
    });
    this.#host.changed(workspace, true, [], null, "full");
    let revoke: { origin: string; token_id: string; token: string } | null = null;
    if (tx.oldRow && (tx.oldRow.token_id as string) !== granted.token_id) {
      try {
        const oldToken = await this.#sealer.unsealToken(tx.oldRow.token as string);
        if (oldToken) {
          revoke = { origin: tx.oldRow.origin as string, token_id: tx.oldRow.token_id as string, token: oldToken };
        }
      } catch {
        // Best-effort revocation only; the new binding is already committed.
      }
    }
    return {
      saved: true,
      garden: {
        origin: granted.origin,
        tenant_slug: granted.tenant_slug,
        handle: granted.handle,
        updated_at,
        ...(tx.files === null ? {} : { files: tx.files === 1 }),
      },
      revoke,
    };
  }

  #checkWritablePreCommit(workspace: string): { saved: false; error: string; status: number } | null {
    try {
      this.#db.enterprise.checkWorkspaceWritable(workspace);
      return null;
    } catch (error) {
      if (error instanceof DirectoryError) {
        return { saved: false, error: error.code, status: error.status };
      }
      throw error;
    }
  }

  #isManager(sub: string, workspace: string): boolean {
    const row = this.#db.one("SELECT role FROM members WHERE workspace = ? AND sub = ?", workspace, sub);
    return !!row && MANAGERS.includes(row.role as Role);
  }

  /** Removes the workspace's Garden binding and pending grant, notifies members and full stations, and returns old credentials for best-effort revocation. */
  async disconnect(
    sub: string,
    workspace: string,
  ): Promise<{ garden: null; revoke: { origin: string; token_id: string; token: string } | null }> {
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkWorkspaceWritable(workspace);
    const row = this.#db.one("SELECT origin, token_id, token FROM workspace_garden WHERE workspace = ?", workspace);
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("DELETE FROM workspace_garden WHERE workspace = ?", workspace);
      this.#db.run("DELETE FROM garden_grants WHERE workspace = ?", workspace);
    });
    this.#mirror.delete(workspace);
    if (row) this.#host.changed(workspace, true, [], null, "full");
    let token: string | null = null;
    if (row) {
      try {
        token = await this.#sealer.unsealToken(row.token as string);
      } catch {
        token = null;
      }
    }
    return {
      garden: null,
      revoke: row && token ? { origin: row.origin as string, token_id: row.token_id as string, token } : null,
    };
  }
}
