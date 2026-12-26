// The API Worker's side of a workspace's L4ES compute (directory/l4es.ts keeps the records): connecting an L4ES
// workspace by OAuth 2.0 (RFC 6749 authorization code with RFC 7636 PKCE S256, endpoints found by RFC 8414 metadata,
// the token given back by RFC 7009 revocation), its sandboxes made and deleted for managed stations, and Hub's wakes
// forwarded, each call to L4ES an RFC 6750 bearer request with the granted token. Monoid is a confidential client there
// (RFC 6749 §2.1: `L4ES_CLIENT_ID` and `L4ES_CLIENT_SECRET`, both secrets a deploy gives, `client_secret_basic` at the
// token and revocation endpoints, PKCE kept), whose redirect URI, this cloud's `/v1/l4es/callback`, L4ES registers
// with the client. A cloud given neither connects no L4ES (`l4es_not_configured`). A Linux station's
// system image is Monoid's own (station/l4es), added to the workspace as a custom image (L4ES §27) as a station is made.
// A macOS one runs L4ES's own macOS image, which no workspace can add (its golden disk is the operator's), and starts
// the station from its boot command (`macosBootCommand`).
import * as oauth from "oauth4webapi";
import { readText, reply } from "./auth";
import { L4ES_IMAGE_MANIFEST } from "./install.ts";
import { serveRelease, upstreamRelease } from "./releases.ts";
import type { Directory } from "./directory";
import type { L4esAccess, ManagedSize, ManagedSystem, Unstarted } from "./directory/l4es";
import { MANAGED_SIZES, MANAGED_SYSTEMS } from "./directory/l4es";
import { DirectoryError } from "./directory/types";
import { cloudEnterprise } from "./enterprise";
import type { Env } from "./env";
import { validKeyHex } from "./grants";
import { hubBearerToken, readRequestBytes, sha256B64Url } from "./hub-identity";

const DEFAULT_L4ES = "https://l4es.afk.surf";
/** What Monoid asks of an L4ES workspace: waking its stations, making and deleting their sandboxes, adding their image. */
const SCOPES = ["wake", "sandboxes", "images"];
const MAX_RESPONSE_BYTES = 16 * 1024;
/** The name of the station's image among the workspace's custom images (L4ES §27). */
const STATION_IMAGE = "monoid-station";
/** L4ES's macOS image without a screen (L4ES §37.5), which a macOS station runs. */
const MACOS_IMAGE = "macos-27-tui";
/**
 * Where a macOS station keeps its data: on its volume, which L4ES shares into macOS over NFS at `/workspace` and
 * mounts before the boot command starts. SQLite there runs in its rollback journal, not WAL, and each
 * commit waits on the NFS server: slower than a Linux station's, as safe.
 */
const MACOS_DATA = "/workspace/stillfail";

/**
 * What a macOS station's sandbox runs in macOS at each boot (L4ES's `SBX_XNU_BOOT_COMMAND`, a line for `zsh -lc` with
 * the sandbox's env and secrets), as station/docker/entrypoint.sh runs a station in a container: installed from this
 * cloud while it has no release or has not joined (enrolled with `STILLFAIL_ENROLL_TOKEN` then, the first boot's
 * secret), then started, and started again after any end but sleep's, once an update under way lets go of its install
 * lock. Sleep (exit 42) ends it with 0, which powers the sandbox off (`SBX_XNU_BOOT_POWEROFF`) until Hub wakes it.
 * - Its `PATH` is the one the installer gives a station's service (cloud/src/install.ts `agent_path`): L4ES's own has
 *   neither `~/.local/bin` nor Homebrew's directory, where the agents are.
 * - The enrollment reaches the installer in a file of its own (`STILLFAIL_ENROLL_TOKEN_FILE`, mode 0600, in macOS's
 *   own temporary directory, not on the volume), taken away after each try: as an argument, any process could read it.
 * - An install that fails is tried again after 10 s, five tries in all. Then the command ends with 0 and the sandbox
 *   powers off, as at sleep: an enrollment the cloud refused never joins, and each try downloads the release again.
 *   A wake tries five times more. (L4ES would start a command that ended with another status again only four times,
 *   then leave the sandbox running with no station.)
 * - A station not joined and given no enrollment ends it with 2: no later try can join it.
 * - A station that was uninstalled (`stillfail uninstall`, `<data>/uninstalled`) is not installed again: the command
 *   ends with 0, the sandbox powers off, and each wake powers it off again. Delete the station to make a new one.
 * L4ES takes no `'`, backslash or line break in an env value.
 */
export function macosBootCommand(data = MACOS_DATA): string {
  return [
    `export STILLFAIL_DATA=${data} STILLFAIL_HUB_MODE=serverless STILLFAIL_CONTAINER=1`,
    'export PATH="$HOME/.local/bin:/opt/homebrew/bin:$PATH"',
    "d=$STILLFAIL_DATA",
    "t=$STILLFAIL_ENROLL_TOKEN",
    "unset STILLFAIL_ENROLL_TOKEN",
    'mkdir -p "$d" || exit 1',
    "tries=0",
    "while :; do " + [
      'if [ -f "$d/uninstalled" ]; then echo "still.fail was uninstalled here: $d/uninstalled" >&2; exit 0; fi',
      'if [ ! -f "$d/mesh/cloud.json" ] || [ ! -x "$d/app/bin/stillfail" ]; then ' + [
        '[ -f "$d/mesh/cloud.json" ] && t=',
        'if [ ! -f "$d/mesh/cloud.json" ] && [ -z "$t" ]; then echo "Give this station a first-boot STILLFAIL_ENROLL_TOKEN secret to enroll it." >&2; exit 2; fi',
        'f=; if [ -n "$t" ]; then f=$(mktemp) && printf %s "$t" > "$f" || exit 1; fi',
        'curl -fsSL --retry 5 --retry-all-errors "$STILLFAIL_ORIGIN/install.sh" -o "$d/install.sh" && STILLFAIL_ENROLL_TOKEN_FILE=$f sh "$d/install.sh"',
        "s=$?",
        'if [ -n "$f" ]; then rm -f "$f"; fi',
        'if [ $s != 0 ]; then tries=$((tries + 1)); if [ $tries -ge 5 ]; then echo "still.fail did not install after $tries tries: powering off" >&2; exit 0; fi; sleep 10; continue; fi',
        "tries=0",
      ].join("; ") + "; fi",
      '"$d/app/bin/stillfail" start',
      "[ $? = 42 ] && exit 0",
      'n=0; while [ -d "$d/run/install.lock" ] && [ $n -lt 600 ]; do sleep 1; n=$((n + 1)); done',
      "sleep 10",
    ].join("; ") + "; done",
  ].join("; ");
}

/** The L4ES service this cloud connects to (`L4ES_ORIGIN`): https, or http on loopback for a local setup. */
function l4esOrigin(env: Env): URL {
  const url = new URL(env.L4ES_ORIGIN ?? DEFAULT_L4ES);
  const host = url.hostname;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (host === "127.0.0.1" || host === "localhost"))) throw new Error("L4ES_ORIGIN must be https");
  return new URL(url.origin);
}

/** Monoid's client at L4ES and how it authenticates there; null where this cloud was given none. */
function clientOf(env: Env): { client: oauth.Client; auth: oauth.ClientAuth } | null {
  const id = env.L4ES_CLIENT_ID?.trim();
  const secret = env.L4ES_CLIENT_SECRET?.trim();
  return id && secret ? { client: { client_id: id }, auth: oauth.ClientSecretBasic(secret) } : null;
}
const callbackOf = (env: Env) => `${env.PUBLIC_ORIGIN}/v1/l4es/callback`;
// timer: bound each call to L4ES, its answer's body included.
const options = (issuer: URL) => ({ signal: AbortSignal.timeout(10_000), ...(issuer.protocol === "http:" ? { [oauth.allowInsecureRequests]: true } : {}) });

/** The authorization server's metadata, its `issuer` the configured origin (RFC 8414 §3.3, checked by oauth4webapi). */
async function authorizationServer(issuer: URL): Promise<oauth.AuthorizationServer> {
  return oauth.processDiscoveryResponse(issuer, await oauth.discoveryRequest(issuer, { ...options(issuer), algorithm: "oauth2" }));
}

const unavailable = () => reply({ error: "l4es_unavailable" }, 502);
/** This cloud has no client at L4ES (`L4ES_CLIENT_ID`, `L4ES_CLIENT_SECRET`): its operator sets them up. */
const notConfigured = () => reply({ error: "l4es_not_configured" }, 503);
/** L4ES does not take this cloud's client (`invalid_client`: its secret wrong or the client gone): its operator mends it. */
const misconfigured = () => reply({ error: "l4es_misconfigured" }, 503);
/** The token endpoint refusing the client itself (RFC 6749 §5.2 `invalid_client`, its 401 with a challenge or without). */
const clientRefused = (error: unknown) =>
  (error instanceof oauth.ResponseBodyError && error.error === "invalid_client") || (error instanceof oauth.WWWAuthenticateChallengeError && error.status === 401);
/**
 * L4ES no longer takes the workspace's connection (RFC 6750 `invalid_token`, 401; `insufficient_scope`, 403; the
 * member who connected it gone from the L4ES workspace): connect again, or remove what Monoid keeps of a station
 * alone (`force`, the person told to delete its sandbox and volume at L4ES themselves).
 */
const unreachable = () => reply({ error: "l4es_unreachable" }, 409);

/** `POST /v1/workspaces/:id/l4es/connect`: an authorization begun, the URL the manager's browser opens to grant it. */
export async function beginL4esConnect(dir: DurableObjectStub<Directory>, sub: string, workspace: string, env: Env): Promise<Response | { authorize_url: string }> {
  await dir.manages(sub, workspace);
  const ours = clientOf(env);
  if (!ours) return notConfigured();
  const issuer = l4esOrigin(env);
  let as: oauth.AuthorizationServer;
  try {
    as = await authorizationServer(issuer);
  } catch {
    return unavailable();
  }
  if (!as.authorization_endpoint) return unavailable();
  const state = oauth.generateRandomState();
  const verifier = oauth.generateRandomCodeVerifier();
  await dir.l4esBeginGrant(sub, workspace, issuer.origin, state, verifier);
  const url = new URL(as.authorization_endpoint);
  for (const [key, value] of [
    ["response_type", "code"], ["client_id", ours.client.client_id], ["redirect_uri", callbackOf(env)], ["scope", SCOPES.join(" ")],
    ["state", state], ["code_challenge", await oauth.calculatePKCECodeChallenge(verifier)], ["code_challenge_method", "S256"],
  ]) url.searchParams.set(key, value!);
  return { authorize_url: url.href };
}

/**
 * `GET /v1/l4es/callback`: L4ES sends the browser back here with the code (or why not). Nothing is exchanged here: the
 * browser goes on to the page `/l4es/connected` with what L4ES said, whose core finishes it with its own account's
 * credentials (`finishL4esConnect`), so a code ends up in no workspace but that of the one who began it (RFC 9700
 * §4.7, as Slack's way back does: web/src/pages/slack.tsx).
 */
export async function l4esCallback(url: URL, env: Env): Promise<Response> {
  const state = url.searchParams.get("state") ?? "";
  const workspace = state ? await env.DIRECTORY.getByName("primary").l4esGrantWorkspace(state) : null;
  const said = new URLSearchParams(workspace ? { workspace, state } : { error: "l4es_expired" });
  if (workspace) {
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    const iss = url.searchParams.get("iss");
    if (error) said.set("error", error === "access_denied" ? "l4es_denied" : "l4es_refused");
    else if (code) {
      said.set("code", code);
      // (RFC 9207: the issuer it came from, checked as the code is finished)
      if (iss) said.set("iss", iss);
    } else said.set("error", "l4es_refused");
  }
  return new Response(null, { status: 302, headers: { location: `${env.PUBLIC_ORIGIN}/l4es/connected?${said}`, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}

/**
 * `POST /v1/workspaces/:id/l4es/finish {code, state}`, by the one who began connecting, with their own credentials:
 * the code exchanged for the token (with the PKCE verifier kept for them) and kept as the workspace's binding.
 */
export async function finishL4esConnect(dir: DurableObjectStub<Directory>, sub: string, workspace: string, input: Record<string, unknown>, env: Env): Promise<Response | object> {
  const code = typeof input.code === "string" ? input.code : "";
  const state = typeof input.state === "string" ? input.state : "";
  const iss = typeof input.iss === "string" && input.iss ? input.iss : null;
  if (!code || !state || code.length > 2048 || state.length > 512 || (iss !== null && iss.length > 256)) return reply({ error: "invalid_request" }, 400);
  const ours = clientOf(env);
  if (!ours) return notConfigured();
  const grant = await dir.l4esTakeGrant(sub, workspace, state);
  const issuer = new URL(grant.url);
  let token: oauth.TokenEndpointResponse;
  try {
    const as = await authorizationServer(issuer);
    const params = oauth.validateAuthResponse(as, ours.client, new URLSearchParams({ code, state, ...(iss ? { iss } : {}) }), state);
    const response = await oauth.authorizationCodeGrantRequest(as, ours.client, ours.auth, params, callbackOf(env), grant.verifier, options(issuer));
    token = await oauth.processAuthorizationCodeResponse(as, ours.client, response);
  } catch (error) {
    if (clientRefused(error)) return misconfigured();
    return error instanceof oauth.ResponseBodyError || error instanceof oauth.AuthorizationResponseError ? reply({ error: "l4es_refused" }, 502) : unavailable();
  }
  const granted = typeof token.scope === "string" ? token.scope.split(" ") : [];
  const { workspace_id, workspace_name } = token;
  // (a token granted and then not kept is given back at once: nothing else would ever revoke it)
  const unkept = async (answer: Response) => {
    await revoke(issuer.origin, token.access_token, env);
    return answer;
  };
  if (!SCOPES.every((s) => granted.includes(s))) return unkept(reply({ error: "l4es_scope" }, 409));
  if (!positiveId(workspace_id) || typeof workspace_name !== "string" || !workspace_name.trim() || workspace_name.length > 256) return unkept(unavailable());
  let saved: Awaited<ReturnType<DurableObjectStub<Directory>["l4esConnect"]>>;
  try {
    saved = await dir.l4esConnect(
      sub,
      workspace,
      { url: issuer.origin, org_id: workspace_id, org_name: workspace_name, token: token.access_token },
      { structured: true },
    );
  } catch (error) {
    // Mixed-version New Worker x Old Directory: older DO throws coded pre-commit refusals instead of returning `{ saved: false }`.
    // Revoke only on confirmed coded Directory refusals, never on transport or post-commit errors.
    if (isPreCommitDirectoryRefusal(error)) {
      await revoke(issuer.origin, token.access_token, env);
    }
    throw error;
  }
  if ("saved" in saved && saved.saved === false) {
    await revoke(issuer.origin, token.access_token, env);
    return reply({ error: saved.internal ? "internal_error" : saved.error }, saved.internal ? 500 : saved.status);
  }
  // (connecting again replaced a token: given back now; best effort because the minute cron retries l4es_retired)
  await revokeRetiredBestEffort(env, "l4esConnect");
  return { l4es: saved.l4es };
}

/** Pre-commit Directory refusal codes that an older Directory DO throws from `l4esConnect` (never transport or post-commit errors). */
const L4ES_PRECOMMIT_CODES = new Set([
  "forbidden",
  "workspace_not_found",
  "workspace_deleted",
  "workspace_suspended",
  "org_suspended",
  "byod_forbidden",
  "l4es_in_use",
]);

function isPreCommitDirectoryRefusal(error: unknown): boolean {
  if (error instanceof DirectoryError) return true;
  if (!(error instanceof Error)) return false;
  const code = error.message;
  if (L4ES_PRECOMMIT_CODES.has(code)) return true;
  const extra = cloudEnterprise().extraErrorStatus;
  return Boolean(extra && Object.hasOwn(extra, code));
}

/** `DELETE /v1/workspaces/:id/l4es`: the binding dropped, its token given back to L4ES (`revokeRetired`). */
export async function disconnectL4es(dir: DurableObjectStub<Directory>, sub: string, workspace: string, env: Env): Promise<{ l4es: null }> {
  const said = await dir.l4esDisconnect(sub, workspace);
  await revokeRetiredBestEffort(env, "l4esDisconnect");
  return said;
}

/** Best-effort revocation of retired L4ES tokens after a binding change commits (the minute cron retries failures). */
async function revokeRetiredBestEffort(env: Env, after: string): Promise<void> {
  try {
    await revokeRetired(env);
  } catch (error) {
    console.error(`revokeRetired: failed after ${after}`, error);
  }
}

/** One token given back to the L4ES at `url` (RFC 7009): true once L4ES answered for it. */
async function revoke(url: string, token: string, env: Env): Promise<boolean> {
  // (no client now: kept retired, given back once one is set up)
  const ours = clientOf(env);
  if (!ours) return false;
  try {
    const issuer = new URL(url);
    const as = await authorizationServer(issuer);
    if (!as.revocation_endpoint) return false;
    await oauth.processRevocationResponse(await oauth.revocationRequest(as, ours.client, ours.auth, token, options(issuer)));
    return true;
  } catch (error) {
    // (an error L4ES answers with, RFC 7009 §2.2.1, is its last word on that token, asking again changing nothing; but
    // a client it does not take is this cloud's to mend, the token kept retired till then)
    return error instanceof oauth.ResponseBodyError && !clientRefused(error);
  }
}

/**
 * The tokens no binding holds any more (directory/l4es.ts `l4es_retired`: a binding disconnected, replaced or gone
 * with its workspace, whichever way) given back to L4ES, which never revokes a client's earlier tokens itself. Run as
 * a binding goes and by the cron's minute for any L4ES did not answer for.
 */
export async function revokeRetired(env: Env): Promise<void> {
  const dir = env.DIRECTORY.getByName("primary");
  const retired = await dir.l4esRetired(16);
  const done: string[] = [];
  for (const { key, url, token } of retired) if (await revoke(url, token, env)) done.push(key);
  if (done.length > 0) await dir.l4esRevoked(done);
}

/** One bearer request to L4ES with the binding's token: its status and JSON object answer (`{}` with none). */
async function l4esCall(access: Pick<L4esAccess, "url" | "token">, method: string, path: string, body?: object, { maximum = MAX_RESPONSE_BYTES, timeoutMs = 10_000 } = {}): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers = new Headers({ authorization: `Bearer ${access.token}` });
  if (body) headers.set("content-type", "application/json");
  const response = await fetch(access.url + path, { method, headers, body: body ? JSON.stringify(body) : undefined, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel();
    throw new Error("l4es_response");
  }
  if (response.status === 204 || response.status === 205 || !response.headers.get("content-type")?.split(";")[0]?.trim().match(/^application\/json$/i)) {
    void response.body?.cancel();
    return { status: response.status, data: {} };
  }
  const raw = (await readText(response, maximum)).trim();
  if (raw === "") return { status: response.status, data: {} };
  const data: unknown = JSON.parse(raw);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("l4es_response");
  return { status: response.status, data: data as Record<string, unknown> };
}

const sandboxName = (id: string) => `monoid-${id}`;

type StationImage = { url: string; sha256: string; verity: { root_hash: string; salt: string; data_blocks: number } };

/** The station image a new serverless station gets, as its manifest in the releases bucket says (this cloud's or the one it shares stations with); null while none is published. */
async function stationImage(env: Env): Promise<StationImage | null> {
  const asked = new Request(`${env.PUBLIC_ORIGIN}/releases/${L4ES_IMAGE_MANIFEST}`);
  let answer = await serveRelease(asked, env.RELEASES, L4ES_IMAGE_MANIFEST, "application/json");
  if (answer.status === 404 && env.RELEASES_UPSTREAM) {
    await answer.body?.cancel().catch(() => {});
    answer = await upstreamRelease(asked, env.RELEASES_UPSTREAM, L4ES_IMAGE_MANIFEST);
  }
  if (answer.status !== 200) {
    await answer.body?.cancel().catch(() => {});
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readText(answer, MAX_RESPONSE_BYTES));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const said = parsed as { file?: unknown; sha256?: unknown; verity?: unknown };
  const hex = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
  const verity = said.verity && typeof said.verity === "object" && !Array.isArray(said.verity)
    ? (said.verity as { root_hash?: unknown; salt?: unknown; data_blocks?: unknown })
    : null;
  if (typeof said.file !== "string" || !/^l4es\/monoid-station-[0-9a-f]{64}\.erofs\.zst$/.test(said.file) || !hex(said.sha256) || !verity || !hex(verity.root_hash) || !hex(verity.salt) || !positiveId(verity.data_blocks)) return null;
  return { url: `${env.PUBLIC_ORIGIN}/releases/${said.file}`, sha256: said.sha256, verity: { root_hash: verity.root_hash, salt: verity.salt, data_blocks: verity.data_blocks } };
}

/**
 * The workspace's L4ES has the station image as now published: kept when it has this one, replaced when it has an
 * older one (a soft delete there: sandboxes on it keep it), added when it has none; a Response when it cannot be.
 */
async function ensureStationImage(access: L4esAccess, image: StationImage): Promise<Response | null> {
  const at = `/api/workspaces/${access.org_id}/images`;
  const listed = await l4esCall(access, "GET", at);
  if (listed.status === 401 || listed.status === 403) return unreachable();
  if (listed.status !== 200 || !Array.isArray(listed.data.images)) return reply({ error: "l4es_refused" }, 502);
  const images = listed.data.images as unknown[];
  const isImage = (i: unknown): i is { name?: unknown; sha256?: unknown } => Boolean(i) && typeof i === "object" && !Array.isArray(i);
  const held = images.find((i): i is { name?: unknown; sha256?: unknown } => isImage(i) && i.name === STATION_IMAGE);
  if (held?.sha256 === image.sha256) return null;
  if (held) {
    const { status } = await l4esCall(access, "DELETE", `${at}/${STATION_IMAGE}`);
    if (status === 401 || status === 403) return unreachable();
    if (status !== 404 && (status < 200 || status > 299)) return reply({ error: "l4es_refused" }, 502);
  } else if (images.length >= (positiveId(listed.data.max) ? listed.data.max : 5)) {
    return reply({ error: "l4es_images_full" }, 409);
  }
  const added = await l4esCall(access, "POST", at, { name: STATION_IMAGE, url: image.url, sha256: image.sha256, verity: image.verity });
  if (added.status === 401 || added.status === 403) return unreachable();
  // (another create added it meanwhile: as good, when it is this one)
  if (added.status === 409) {
    const again = await l4esCall(access, "GET", at);
    if (again.status === 200 && Array.isArray(again.data.images) && again.data.images.some((i) => isImage(i) && i.name === STATION_IMAGE && i.sha256 === image.sha256)) return null;
  }
  if (added.status !== 200 && added.status !== 201) return reply({ error: "l4es_refused", ...(typeof added.data.error === "string" ? { message: added.data.error.slice(0, 512) } : {}) }, 502);
  return null;
}

/**
 * `POST /v1/workspaces/:id/serverless-stations {size?, system?}`: a managed station's record and enrollment made
 * (directory/l4es.ts `createManaged`), then its sandbox at L4ES, started with the enrollment as its first boot's
 * secret; the station is listed once it enrolls. Refused there, the record goes again. Each station keeps its data on
 * a volume of its own, named as its sandbox: a Linux one at `/var/lib/stillfail`, a macOS one under `/workspace`.
 */
export async function createServerlessStation(dir: DurableObjectStub<Directory>, sub: string, workspace: string, input: Record<string, unknown>, env: Env): Promise<Response | object> {
  const size = input.size === undefined ? "standard" : input.size;
  const system = input.system === undefined ? "linux" : input.system;
  if (!MANAGED_SIZES.includes(size as ManagedSize) || !MANAGED_SYSTEMS.includes(system as ManagedSystem)) return reply({ error: "invalid_request" }, 400);
  const macos = system === "macos";
  const image = macos ? null : await stationImage(env);
  if (!macos && !image) return reply({ error: "station_image_unavailable" }, 503);
  const made = await dir.createManaged(sub, workspace, size as ManagedSize, system as ManagedSystem);
  const name = sandboxName(made.managed.id);
  let refused: Response | null = null;
  try {
    if (image) refused = await ensureStationImage(made.l4es, image);
  } catch {
    refused = unavailable();
  }
  // (nothing asked of the provider for this station yet: the record goes as if never begun)
  if (refused) {
    await dir.managedFailed(workspace, made.managed.id, false);
    return refused;
  }
  let answer: Response;
  try {
    const { status, data } = await l4esCall(made.l4es, "POST", `/api/workspaces/${made.l4es.org_id}/sandboxes`, {
      name,
      volume: name,
      ...(macos ? { image: MACOS_IMAGE } : {
        image: STATION_IMAGE,
        // (where the station keeps its home, data and identity, station/l4es: said here, L4ES's default is its own)
        volume_mount: "/var/lib/stillfail",
      }),
      ...(size === "large" ? { size } : {}),
      semi_persistent: true,
      keep: true,
      start: true,
      // (the installer the station runs is this cloud's: a monoid workspace's station installs monoid)
      env: {
        STILLFAIL_ORIGIN: env.PUBLIC_ORIGIN,
        ...(macos ? { SBX_XNU_BOOT_COMMAND: macosBootCommand(), SBX_XNU_BOOT_POWEROFF: "1" } : {}),
      },
      secrets: { STILLFAIL_ENROLL_TOKEN: made.token },
      required_secrets: [],
      metadata: { monoid_workspace: workspace },
    });
    if ((status === 200 || status === 201) && positiveId(data.id)) {
      await dir.managedMade(workspace, made.managed.id, data.id);
      return { managed: made.managed };
    }
    // (refused outright, nothing made: the record goes as if never begun)
    if (status >= 400 && status < 500) {
      await dir.managedFailed(workspace, made.managed.id, false);
      return status === 401 || status === 403 ? unreachable() : reply({ error: "l4es_refused", ...(typeof data.error === "string" ? { message: data.error.slice(0, 512) } : {}) }, 502);
    }
    answer = reply({ error: "l4es_refused" }, 502);
  } catch {
    answer = unavailable();
  }
  // After a timeout, 5xx or incomplete reply, keep the record for managers to delete by name.
  // If the station already joined, it stays active and a wake can recover its sandbox id.
  await dir.managedFailed(workspace, made.managed.id, true);
  return answer;
}

/**
 * The waits between a volume's deletes while L4ES still ends the sandbox on it. L4ES answers a sandbox's delete at once
 * and ends a placed sandbox afterwards (`deleting` until its node has destroyed it); until then it refuses the volume's
 * delete with 409 (attached to an active sandbox). Doubling from 500 ms, at most 4 s apart, for `waitMs` in all.
 */
function volumeWaits(waitMs: number): number[] {
  const waits: number[] = [];
  for (let next = 500, total = 0; total + next <= waitMs; total += next, next = Math.min(next * 2, 4_000)) waits.push(next);
  return waits;
}

/**
 * A managed station's sandbox and volume deleted at L4ES: null once both are gone, else why not. L4ES answers 404 both
 * for a sandbox or volume that is not there and for a workspace the token's member is no longer in; a 404 counts as
 * gone only while the workspace still lists its volumes to this token, else L4ES is not reachable for it. The volume
 * still busy with the sandbox past the waits: `l4es_unavailable`, the person to try again (the station's data is on
 * that volume, so it is never left behind).
 */
async function removeAtL4es(l4es: L4esAccess, id: string, waitMs: number): Promise<Response | null> {
  const name = encodeURIComponent(sandboxName(id));
  const at = `/api/workspaces/${l4es.org_id}`;
  try {
    for (const path of [`${at}/sandboxes/${name}?force=1`, `${at}/volumes/${name}`]) {
      const waits = path.includes("/volumes/") ? volumeWaits(waitMs) : [];
      let { status, data } = await l4esCall(l4es, "DELETE", path);
      for (const wait of waits) {
        if (status !== 409) break;
        await new Promise((r) => setTimeout(r, wait)); // timer: retry after a failure (an outside system that tells nothing)
        ({ status, data } = await l4esCall(l4es, "DELETE", path));
      }
      if (status === 401 || status === 403) return unreachable();
      if (status === 404) {
        if ((await l4esCall(l4es, "GET", `${at}/volumes`)).status !== 200) return unreachable();
        continue;
      }
      if (status === 409 && waits.length) {
        // (L4ES names the active sandbox still on the volume: the one being deleted, or another started on it since)
        console.warn(`serverless station volume still busy at L4ES: ${String(data.error ?? "").slice(0, 200)}`);
        return unavailable();
      }
      if (status < 200 || status > 299) return reply({ error: "l4es_refused" }, 502);
    }
  } catch {
    return unavailable();
  }
  return null;
}

const VOLUME_WAIT_MS = 20_000;

/**
 * `DELETE /v1/workspaces/:id/serverless-stations/:managed[?force=1]`: its sandbox and volume deleted at L4ES, then the
 * station out of the workspace and the record dropped; with `force`, the record alone (`l4es_unreachable`).
 */
export async function deleteServerlessStation(dir: DurableObjectStub<Directory>, sub: string, workspace: string, id: string, force: boolean, env: Pick<Env, "L4ES_VOLUME_WAIT_MS">): Promise<Response | object> {
  // (`force`: L4ES cannot be reached for it, and its manager said to remove what Monoid keeps of it alone, its sandbox
  // and volume theirs to delete at L4ES)
  if (force) return dir.managedDeleted(sub, workspace, id);
  const { l4es } = await dir.managedDeleting(sub, workspace, id);
  const waitMs = Number(env.L4ES_VOLUME_WAIT_MS ?? VOLUME_WAIT_MS);
  return (await removeAtL4es(l4es, id, Number.isFinite(waitMs) ? waitMs : VOLUME_WAIT_MS)) ?? dir.managedDeleted(sub, workspace, id);
}

function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

const SANDBOX_RESPONSE_BYTES = 256 * 1024;
/** The sandbox read's own deadline: with `/v1/wake`'s 10 s it stays within Hub's 15 s for a wake's answer. */
const SANDBOX_READ_MS = 3_000;
const WHY_BYTES = 1024;

/** A managed station's sandbox as L4ES keeps it: its answer's status and body, null when L4ES did not answer. */
async function readSandbox(l4es: L4esAccess, managed: string): Promise<{ status: number; data: Record<string, unknown> } | null> {
  try {
    return await l4esCall(l4es, "GET", `/api/workspaces/${l4es.org_id}/sandboxes/${encodeURIComponent(sandboxName(managed))}`, undefined, { maximum: SANDBOX_RESPONSE_BYTES, timeoutMs: SANDBOX_READ_MS });
  } catch {
    return null;
  }
}

/**
 * Why a sandbox brought no station up, from its read (its state, failure and last stop's diagnostics), in one line of
 * at most `WHY_BYTES` holding neither the binding's `token` nor a wake's `target` (Hub `cloud_wake.safe_detail` keeps
 * such a line out of the workspace's records); null when L4ES does not say.
 */
function sandboxWhy(got: Awaited<ReturnType<typeof readSandbox>>, token: string, target = ""): string | null {
  if (got?.status !== 200 || typeof got.data.state !== "string") return null;
  const { data } = got;
  // (a line naming the token or the target is left out, the rest kept)
  const leaks = (value: string) => value.includes(token) || (target !== "" && value.includes(target));
  const flat = (value: string) => value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  // (its lifecycle revision and data status tell a sandbox stopping and starting again, its volume not mounting, from
  // one that runs a station that does not connect: its diagnostics are fixed labels, and none after a clean stop)
  const about = [
    ...(typeof data.lifecycle_revision === "number" && Number.isSafeInteger(data.lifecycle_revision) ? [`rev ${data.lifecycle_revision}`] : []),
    ...(typeof data.data_status === "string" && flat(data.data_status) && !leaks(data.data_status) ? [`data ${flat(data.data_status)}`] : []),
  ];
  const said = [`L4ES sandbox state ${flat(data.state as string)}${about.length > 0 ? ` (${about.join(", ")})` : ""}`];
  if (typeof data.failure === "string" && flat(data.failure) && !leaks(data.failure)) said.push(`failure: ${flat(data.failure)}`);
  const lines = Array.isArray(data.last_stop_diagnostics) ? data.last_stop_diagnostics.filter((l): l is string => typeof l === "string").map(flat).filter((l) => l && !leaks(l)) : [];
  // (the last lines that fit, newest last)
  const head = said.join("; ");
  const tail: string[] = [];
  const bytes = (value: string) => new TextEncoder().encode(value).length;
  for (let i = lines.length - 1; i >= 0; i--) {
    const next = `${head}; last stop: ${[lines[i]!, ...tail].join(" | ")}`;
    if (bytes(next) > WHY_BYTES || tail.length === 5) break;
    tail.unshift(lines[i]!);
  }
  const whole = new TextEncoder().encode(tail.length > 0 ? `${head}; last stop: ${tail.join(" | ")}` : head);
  // (cut at `WHY_BYTES`, a character cut in two dropped)
  const why = new TextDecoder().decode(whole.subarray(0, WHY_BYTES)).replace(/\uFFFD$/, "");
  return leaks(why) ? null : why;
}

/**
 * The sandbox of a station that can never join, stopped: it is made with `keep`, so L4ES would run it (and count its
 * use) until its manager deletes it. Its disk and volume stay. Asked once, without `force`: L4ES refuses while someone
 * is connected to it. Not stopped, it is said in the log, and the manager's delete ends it.
 */
async function stopSandbox(l4es: L4esAccess, managed: string): Promise<void> {
  const answer = await l4esCall(l4es, "POST", `/api/workspaces/${l4es.org_id}/sandboxes/${encodeURIComponent(sandboxName(managed))}/stop`).catch(() => null);
  if (!answer || answer.status < 200 || answer.status > 299) console.warn(`serverless station not joined, its sandbox not stopped: L4ES answered ${answer?.status ?? "nothing"}`);
}

/** The stations still starting that one minute of the cron reads at L4ES. */
const STARTING_READS = 16;
/** The states of a sandbox L4ES starts again only as it is asked to: a station not joined by then never will. */
const ENDED = new Set(["stopped", "failed", "lost", "deleted"]);

/**
 * The serverless stations still starting, each settled as `failed` with why once its sandbox ended at L4ES (no machine
 * for it in time, a boot that failed) or is gone there, or once its enrollment ran out: L4ES tells nobody, and nothing
 * else would ever end 启动中. Run by the cron's minute. Bound: at most `STARTING_READS` stations a minute, one read each
 * (two for a sandbox not found) and one stop of a sandbox still there as its enrollment ran out, none once a station
 * joined or failed, which its enrollment's hour makes certain.
 */
export async function settleStarting(env: Env): Promise<void> {
  const dir = env.DIRECTORY.getByName("primary");
  for (const { workspace, managed, made, late, l4es } of await dir.managedStarting(STARTING_READS)) {
    const got = l4es && (await readSandbox(l4es, managed));
    let code: Unstarted | null = got?.status === 200 && ENDED.has(String(got.data.state)) ? "ended" : null;
    // (a 404 is also what a workspace the token's member is no longer in answers: `removeAtL4es`)
    if (l4es && made && got?.status === 404 && (await l4esCall(l4es, "GET", `/api/workspaces/${l4es.org_id}/volumes`).catch(() => null))?.status === 200) {
      code = "gone";
    }
    if (!code && late) code = "late";
    if (!code) continue;
    const failed = await dir.managedUnstarted(workspace, managed, code, l4es && sandboxWhy(got, l4es.token));
    if (failed && code === "late" && l4es && got?.status !== 404) await stopSandbox(l4es, managed);
  }
}

const refuse = (status: number, code: string, error: string) => reply({ status: "failed", code, error }, status);
const unauthorized = () => refuse(401, "unauthorized", "Hub wake credential is invalid");
const upstreamError = () => reply({ status: "retry", code: "upstream_error", retry_after_ms: 10_000 }, 502);

/**
 * `POST /v1/hub/wake` from a Hub pod: the station's managed record names its sandbox (what the station advertises
 * is not asked), woken at L4ES with the workspace's token.
 */
export async function receiveHubWake(request: Request, env: Env): Promise<Response> {
  const token = hubBearerToken(request);
  if (!token) return unauthorized();
  let rawBytes: Uint8Array;
  try {
    rawBytes = await readRequestBytes(request, 4096);
  } catch (error) {
    if (error instanceof Error && error.message === "body_too_large") {
      return refuse(413, "body_too_large", "wake request body is too large");
    }
    return refuse(400, "invalid_request", "wake request body is invalid");
  }
  const bsh = await sha256B64Url(rawBytes);
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(rawBytes));
  } catch {
    parsed = null;
  }
  const input = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  const workspace = typeof input?.workspace === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(input.workspace) ? input.workspace : "";
  const rawStation = input?.station;
  const station = validKeyHex(rawStation) ? rawStation : "";
  const last = positiveId(input?.attempt) && positiveId(input?.maxAttempts) && input.attempt >= input.maxAttempts;
  const target = typeof input?.target === "string" ? input.target : "";
  const dir = env.DIRECTORY.getByName("primary");
  const found = await dir.hubWakeTarget(token, bsh, workspace, station);
  if ("error" in found) {
    if (found.error === "identity_unavailable") return reply({ status: "retry", code: "hub_identity_unavailable", retry_after_ms: 5_000 }, 503);
    if (found.error === "unauthorized") return unauthorized();
  }
  if (!input || !workspace || !station) return refuse(400, "invalid_request", "workspace and station are required");
  if ("error" in found) {
    if (found.error === "station_not_member") return refuse(403, found.error, "station is not a full member of a Hub-enabled workspace");
    if (found.error === "l4es_not_bound") return refuse(404, found.error, "workspace has no L4ES binding");
    if (found.error === "l4es_unreachable") return refuse(409, found.error, "the workspace's L4ES token no longer unseals: connect L4ES again");
    return refuse(404, "station_not_managed", "station is not a serverless station of this workspace");
  }
  try {
    // The station can enroll before the create reply arrives, or that reply can be lost.
    let sandbox_id = found.sandbox_id;
    const recovering = sandbox_id === null;
    if (sandbox_id === null) {
      const got = await readSandbox(found, found.managed);
      if (got?.status !== 200 || got.data.name !== sandboxName(found.managed) || !positiveId(got.data.id)) return upstreamError();
      const metadata = got.data.metadata;
      if (!metadata || typeof metadata !== "object" || !("monoid_workspace" in metadata) || metadata.monoid_workspace !== workspace) return upstreamError();
      const saved = await dir.recoverSandbox(workspace, found.managed, station, got.data.id);
      if (saved === null) return refuse(404, "station_not_managed", "station is not a serverless station of this workspace");
      sandbox_id = saved;
    }
    const { status, data } = await l4esCall(found, "POST", "/v1/wake", { sandbox_id, wait_ms: 5000 });
    const state = data.status;
    const safeWord = (value: unknown): value is string =>
      typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value) && !value.includes(found.token);
    if (status < 200 || status === 204 || status === 205 || status > 599 || !safeWord(state)) return upstreamError();
    if (last && !recovering && (state === "running" || state === "waking" || state === "pending")) {
      const why = sandboxWhy(await readSandbox(found, found.managed), found.token, target);
      if (why) return refuse(409, state === "running" ? "station_not_connecting" : "wake_timeout", why);
    }
    return reply({
      status: state,
      ...(safeWord(data.code) ? { code: data.code } : {}),
      ...(typeof data.error === "string" && data.error.length <= 1024 && !data.error.includes(found.token) ? { error: data.error } : {}),
      ...(positiveId(data.retry_after_ms) ? { retry_after_ms: data.retry_after_ms } : {}),
    }, status);
  } catch {
    return upstreamError();
  }
}
