// The API Worker's side of a workspace's Monoid Garden binding (directory/garden.ts keeps the records):
// connecting via Garden's OAuth device flow (`/api/v1/auth/device/start` + `/api/v1/auth/device/token`)
// and best-effort token revocation on disconnect (`DELETE /api/v1/tokens/:token_id`).
import { nowSeconds, readText, reply } from "./auth";
import type { Directory } from "./directory";
import type { Env } from "./env";

const DEFAULT_GARDEN_ORIGIN = "https://monoid.garden";
const MAX_RESPONSE_BYTES = 16 * 1024;
const DEFAULT_GRANT_TTL_SEC = 10 * 60;
const MAX_GRANT_TTL_SEC = 60 * 60;

/** Strictly normalized Garden origin: `https://` or loopback `http://`, with no path, credentials, query, or hash. */
export function gardenOrigin(env: Pick<Env, "GARDEN_ORIGIN">): string {
  const raw = (env.GARDEN_ORIGIN ?? DEFAULT_GARDEN_ORIGIN).trim();
  const url = new URL(raw);
  const host = url.hostname;
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("GARDEN_ORIGIN must be https or loopback http");
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new Error("GARDEN_ORIGIN must be a bare origin");
  }
  return url.origin;
}

const unavailable = () => reply({ error: "garden_unavailable" }, 502);

function nonEmptyString(value: unknown, maxLen = 512): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLen;
}

function validToken(value: unknown): value is string {
  return nonEmptyString(value, 2048) && /^[\x21-\x7e]+$/.test(value);
}

async function gardenJsonPost(
  url: string,
  body: Record<string, unknown>,
  timeoutMs = 10_000,
): Promise<{ status: number; data: Record<string, unknown> } | null> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs), // timer: bound outbound call to Garden
    });
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel();
      return null;
    }
    const contentType = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
    if (!/^application\/json$/i.test(contentType)) {
      void response.body?.cancel();
      return { status: response.status, data: {} };
    }
    const parsed: unknown = JSON.parse(await readText(response, MAX_RESPONSE_BYTES));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return { status: response.status, data: parsed as Record<string, unknown> };
  } catch {
    return null;
  }
}

const UTF8 = new TextEncoder();

/** Truncates a string to at most `maxBytes` UTF-8 bytes without splitting any Unicode code point. */
function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (UTF8.encode(input).byteLength <= maxBytes) return input;
  let out = "";
  let used = 0;
  for (const ch of input) {
    const n = UTF8.encode(ch).byteLength;
    if (used + n > maxBytes) break;
    out += ch;
    used += n;
  }
  return out;
}

/** Best-effort revocation of a Garden token at its origin (`DELETE /api/v1/tokens/:id`, 5s timeout). */
async function revokeGardenToken(revoke: { origin: string; token_id: string; token: string } | null): Promise<boolean> {
  if (!revoke) return false;
  try {
    const response = await fetch(`${revoke.origin}/api/v1/tokens/${encodeURIComponent(revoke.token_id)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${revoke.token}` },
      redirect: "manual",
      signal: AbortSignal.timeout(5_000), // timer: bound best-effort token revoke at Garden
    });
    const ok = response.status >= 200 && response.status < 300;
    void response.body?.cancel();
    return ok;
  } catch {
    return false;
  }
}

export type GardenPermission = { readonly action: string; readonly ref?: string };
export type GardenAccessRequest = {
  readonly scope_kind: "workspace" | "repo" | "bucket";
  readonly permissions: readonly GardenPermission[];
  readonly optional?: true;
};

/** RBAC access groups Monoid requests during Garden device authorization: workspace chat sync is required; repo/bucket scopes are optional. */
export const MONOID_REQUESTED_ACCESS: readonly GardenAccessRequest[] = [
  {
    scope_kind: "workspace",
    permissions: [{ action: "chat.create" }],
  },
  {
    scope_kind: "repo",
    permissions: [{ action: "repo.read" }],
    optional: true,
  },
  {
    scope_kind: "repo",
    permissions: [
      { action: "repo.push", ref: "refs/heads/**" },
      { action: "repo.lfs_put" },
    ],
    optional: true,
  },
  {
    scope_kind: "bucket",
    permissions: [{ action: "drive.list" }, { action: "drive.get" }, { action: "drive.put" }],
    optional: true,
  },
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function samePermission(raw: unknown, want: GardenPermission): boolean {
  if (!isPlainObject(raw) || raw.action !== want.action) return false;
  const gotRef = raw.ref === undefined || raw.ref === null || raw.ref === "" ? undefined : raw.ref;
  return gotRef === want.ref;
}

/** Verifies that Garden echoed Monoid's normalized `requested_access` groups in order (omitted `optional` equals `false`). */
export function matchesRequestedAccess(echoed: unknown): boolean {
  if (!Array.isArray(echoed) || echoed.length !== MONOID_REQUESTED_ACCESS.length) return false;
  return MONOID_REQUESTED_ACCESS.every((want, i) => {
    const got = echoed[i];
    if (!isPlainObject(got) || got.scope_kind !== want.scope_kind) return false;
    const gotOptional = got.optional === undefined ? false : typeof got.optional === "boolean" ? got.optional : null;
    if (gotOptional !== Boolean(want.optional)) return false;
    const perms = got.permissions;
    return (
      Array.isArray(perms) &&
      perms.length === want.permissions.length &&
      want.permissions.every((perm, j) => samePermission(perms[j], perm))
    );
  });
}

/** Verifies that Garden's `token` response includes every required group in `MONOID_REQUESTED_ACCESS`. */
export function hasRequiredGardenAccess(granted: unknown): boolean {
  if (!Array.isArray(granted)) return false;
  return MONOID_REQUESTED_ACCESS.every((want) => {
    if (want.optional) return true;
    return granted.some((entry) => {
      if (!isPlainObject(entry) || !isPlainObject(entry.scope) || entry.scope.kind !== want.scope_kind) return false;
      const perms = entry.permissions;
      return Array.isArray(perms) && want.permissions.every((perm) => perms.some((got) => samePermission(got, perm)));
    });
  });
}

/** `POST /v1/workspaces/:id/garden/connect`: starts a Garden device authorization flow for the workspace. */
export async function beginGardenConnect(
  dir: DurableObjectStub<Directory>,
  sub: string,
  workspace: string,
  env: Env,
): Promise<Response | { origin: string; user_code: string; verification_uri_complete: string; expires_at: number }> {
  const prep = await dir.gardenWorkspaceName(sub, workspace);
  const origin = gardenOrigin(env);
  const res = await gardenJsonPost(`${origin}/api/v1/auth/device/start`, {
    client_name: truncateUtf8Bytes(`Monoid · ${prep.name}`, 128),
    runtime: "monoid",
    requested_access: MONOID_REQUESTED_ACCESS,
  });
  if (!res || (res.status !== 200 && res.status !== 201)) return unavailable();
  const { device_code, user_code, verification_uri_complete, expires_in, expires_at: rawExpiresAt } = res.data;
  if (!nonEmptyString(device_code, 2048) || !nonEmptyString(user_code, 128) || !nonEmptyString(verification_uri_complete, 2048)) {
    return unavailable();
  }
  let verifyUrl: URL;
  try {
    verifyUrl = new URL(verification_uri_complete);
  } catch {
    return unavailable();
  }
  if (verifyUrl.origin !== origin) return unavailable();
  if (!matchesRequestedAccess(res.data.requested_access)) {
    return reply({ error: "garden_upgrade_required" }, 409);
  }
  const now = nowSeconds();
  const expires_at =
    typeof expires_in === "number" && Number.isFinite(expires_in) && expires_in > 0
      ? now + Math.min(Math.floor(expires_in), MAX_GRANT_TTL_SEC)
      : typeof rawExpiresAt === "number" && Number.isSafeInteger(rawExpiresAt) && rawExpiresAt > now
        ? Math.min(rawExpiresAt, now + MAX_GRANT_TTL_SEC)
        : now + DEFAULT_GRANT_TTL_SEC;
  const saved = await dir.gardenBeginGrant(sub, workspace, {
    origin,
    device_code,
    user_code,
    expires_at,
    expected_grant: prep.expected_grant,
    expected_token_id: prep.expected_token_id,
  });
  if (!saved.saved) {
    return reply({ error: "garden_not_started" }, 409);
  }
  return { origin, user_code, verification_uri_complete, expires_at };
}

/** `POST /v1/workspaces/:id/garden/finish`: polls Garden once for the pending device grant and binds on approval. */
export async function finishGardenConnect(
  dir: DurableObjectStub<Directory>,
  sub: string,
  workspace: string,
): Promise<Response | object> {
  const grant = await dir.gardenReadGrant(sub, workspace);
  const res = await gardenJsonPost(`${grant.origin}/api/v1/auth/device/token`, {
    device_code: grant.device_code,
  });
  if (!res) return unavailable();
  if (res.status === 400) {
    const err = typeof res.data.error === "string" ? res.data.error : "";
    if (err === "authorization_pending") {
      return reply({ status: "pending" }, 202);
    }
    if (err === "slow_down") {
      return reply({ status: "pending", reason: "slow_down" }, 202);
    }
    if (err === "expired_token") {
      // Keep the row so a concurrent finish that just received a token can still consume it.
      return reply({ error: "garden_expired" }, 409);
    }
    if (err === "access_denied") {
      await dir.gardenDeleteGrant(workspace, sub, grant.sealed);
      return reply({ error: "garden_denied" }, 409);
    }
    return unavailable();
  }
  if (res.status !== 200) return unavailable();
  const { access_token, tenant_id, tenant_slug, principal_id, handle, token_id } = res.data;
  if (
    !validToken(access_token) ||
    !nonEmptyString(tenant_id, 256) ||
    !nonEmptyString(tenant_slug, 256) ||
    !nonEmptyString(principal_id, 256) ||
    !nonEmptyString(handle, 256) ||
    !nonEmptyString(token_id, 256)
  ) {
    return unavailable();
  }
  const obtained = { origin: grant.origin, token_id, token: access_token };
  if (!hasRequiredGardenAccess(res.data.granted_access)) {
    await dir.gardenDeleteGrant(workspace, sub, grant.sealed);
    await revokeGardenToken(obtained);
    return reply({ error: "garden_access_missing" }, 409);
  }
  const result = await dir.gardenConnect(sub, workspace, {
    origin: grant.origin,
    tenant_id,
    tenant_slug,
    principal_id,
    handle,
    token_id,
    token: access_token,
    expected_sealed: grant.sealed,
  });
  if (!result.saved) {
    await revokeGardenToken(obtained);
    return reply({ error: result.error }, result.status ?? (result.error === "forbidden" ? 403 : 409));
  }
  await revokeGardenToken(result.revoke);
  return { garden: result.garden };
}

/** `DELETE /v1/workspaces/:id/garden`: drops the workspace binding immediately and best-effort revokes the token at Garden. */
export async function disconnectGarden(
  dir: DurableObjectStub<Directory>,
  sub: string,
  workspace: string,
): Promise<{ garden: null; revoked: boolean }> {
  const { revoke } = await dir.gardenDisconnect(sub, workspace);
  const revoked = await revokeGardenToken(revoke);
  return { garden: null, revoked };
}
