import { RIGS_PER_WORKSPACE, STATIONS_PER_WORKSPACE } from "../../../client/limits.ts";
import type { Env } from "../env";
import type { MemberGiven, MemberWant } from "../membership";
import type { Lang } from "../i18n.ts";
import { isIconUrl } from "../icons";
import type { Shows } from "../noticeText";
import { parseRelays } from "../relays";
import { CLIENT_FEATURE_KEYS, ORG_DEFAULT_OFF_FEATURES, type AccountEvent, type ClientFeatureKey, type ClientFeatureRule, type FeedbackReply, type OrgAuditEvent, type RigView, type Role, type ViewTold, type WorkspaceUiConfig, type WorkspaceUiPolicy, type WorkspaceView } from "../types";

export type { Role };

export const ROLES: readonly Role[] = ["owner", "admin", "member"];
export const MANAGERS: readonly Role[] = ["owner", "admin"];

export const INVITATION_TTL_SEC = 7 * 24 * 60 * 60;
/** How often one email is told by mail that it was added to one workspace, at most (`#toMail`). */
export const ADDED_MAIL_EVERY_SEC = 24 * 60 * 60;
/** Who `addMembers` tells by mail, by whom and to which workspace (api.ts sends them, mail.ts `sendAdded`). */
export type AddedMail = { to: { email: string; joined: boolean }[]; inviter: string; workspace: string };
export const ENROLLMENT_TTL_SEC = 60 * 60;
/** How long a device's request to be confirmed into the lock waits before it is dropped (one long gone, a browser profile thrown away). */
export const LOCK_REQUEST_TTL_SEC = 7 * 24 * 60 * 60;
export const LIMITS = { openInvitations: 50, pushPerUser: 32 };
/**
 * What an account may create, and how many people, full stations and rigs each workspace it created may hold (its
 * creator among the people). A code or the admin's say makes an account standard (#standard); one let into the test
 * channel (`users.beta`) is on the test channel's, above it (those who try it give the most); the admin's own go up
 * to the old bounds. Each plan holds at least the one before it in every bound (test/plans.test.ts). A lower cap never
 * removes what a workspace already holds: it only refuses what would be added. These numbers are written here alone:
 * clients show what the cloud says.
 */
export const PLANS = {
  free: { workspaces: 2, members: 2, stations: 3, rigs: 3 },
  standard: { workspaces: 5, members: 5, stations: 10, rigs: 10 },
  beta: { workspaces: 10, members: 10, stations: 60, rigs: 60 },
  admin: { workspaces: 32, members: 200, stations: STATIONS_PER_WORKSPACE, rigs: RIGS_PER_WORKSPACE },
} as const;
export type Plan = keyof typeof PLANS;
/** What an account may create and each workspace it created may hold: its plan's, the free one raised by referrals
 * (directory/referrals.ts `freeCaps`). */
export type AccountCaps = { plan: Plan; workspaces: number; members: number; stations: number; rigs: number };
/** What a workspace may hold: its own limits (`enterprise`, one the admin made for a company), or its creator's. */
export type WorkspaceCaps = { plan: Plan | "enterprise"; members: number; stations: number; rigs: number };
/** An org's pool, as a workspace of it is held to it (caps.ts workspaceCapsOf). */
export type OrgCaps = { max_seats: number; max_stations: number; max_rigs: number };

/** The events socket's subprotocols (api.ts socketToken). */
export const EVENTS_PROTOCOLS = ["stillfail-events"] as const;
/** How long a revocation is kept and told: a day more than a credential lasts (grants.ts). */
export const REVOCATION_DAYS = 31;

/** How often a station sends "ping" on its presence socket (the runtime answers "pong" without waking this object). */
export const PING_SEC = 30;
/** A station socket unanswered this long is taken for dead. */
export const SILENT_MS = 3 * PING_SEC * 1000;
/** Close codes a station acts on. */
export const CLOSE = { replaced: 4000, removed: 4004, silent: 4008 } as const;

/** Reports one sender may send in a day, and how many the console lists. */
export const FEEDBACK_PER_DAY = 20;
export const FEEDBACK_LISTED = 500;
/** How many of the operators' changes are kept (recordAudit), and how many the console lists. */
export const AUDIT_KEPT = 1000;
export const AUDIT_LISTED = 500;
/** How many replies a station's agents may write on its reports a day. */
export const FEEDBACK_REPLIES_PER_DAY = 100;
/** How many reports with replies a member's device is given of a workspace (feedbackOf). */
export const FEEDBACK_SHOWN = 200;

export const LIST: AccountEvent = { type: "workspaces" };
/** How long an account that opened the console is told what it shows changed (noteOperator). */
export const OPERATOR_KEPT_S = 7 * 24 * 60 * 60;
/** The picture an account is shown with, of its row in users: the one it put up for itself (setOwnPicture), else its sign-in's. */
export const SHOWN_PICTURE = "COALESCE(own_picture, picture)";
export type Attachment = { station: string; caps?: string; at: number; dropped?: boolean; member?: MemberGiven; memberWant?: MemberWant } | { sub: string; sid?: string };

/**
 * Where devices' events sockets and stations' presence sockets open, and who says whether a station is enrolled: their
 * own objects (account.ts, station.ts), or, with DIRECTORY_SOCKETS "primary" (env.ts), this one, as before them: the
 * way back while nothing else depends on those objects. Told either way (an account's object keeps whether it is let
 * into the test channel in both). A test sets `where` to move them.
 */
export const sockets = { where: (env: Env): "objects" | "primary" => (env.DIRECTORY_SOCKETS === "primary" ? "primary" : "objects") };

/**
 * What an account's or a station's object is told (#deliver): frames to send on its sockets (events, revocations, what
 * goes to all); `beta`, its account's test channel now; `state`, the station's state changed: `frame`, its state frame
 * as it is as this is sent, null in no workspace now (it lets its socket go). It answers whether it holds a socket
 * (`live`).
 */
export type Delivery = { frames?: string[]; beta?: boolean; state?: true; capsChanged?: true; frame?: string | null; audit?: OrgAuditEvent[] };
/** Who an outbox delivers to: an account's object, a station's, or an org's audit log (org-audit.ts, `audit` alone). */
export type OutboxKind = "account" | "station" | "org_audit";
/** The longest wait before a delivery that failed is tried again (from 2 s, doubling). */
export const OUTBOX_MAX_DELAY = 600;
/** How many hours of its requests the directory keeps counted (adminLoad): a week, as the console's longest chart. */
export const HOURS_KEPT = 7 * 24;

export class DirectoryError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
export const fail = (status: number, code: string): never => {
  throw new DirectoryError(status, code);
};

export type Row = Record<string, SqlStorageValue>;

/** This registration followed the numbered request to stop notifications in this run of the app. */
export type PushOrder = { run: string; off: number };

/** A device to push to, as registered (POST /v1/push). */
export type PushDevice =
  | { kind: "web"; endpoint: string; p256dh: string; auth: string }
  | { kind: "fcm"; token: string; app?: string }
  | { kind: "apns"; token: string; sandbox: boolean; app?: string };
/** Existing registration sharing the same mobile `(token, kind, sandbox)` at target selection time (`pushApps`). */
export type PushAppTarget = { id: string; app?: string };
/**
 * A device registered, with the language its notifications are said in (Chinese for one registered before languages) and
 * the product whose origin it registered on (`Product.id`; none for one registered before that was kept).
 */
export type PushRegistration = PushDevice & { id: string; lang: Lang; shows: Shows | null; sub?: string; sid?: string; product?: string; sameToken?: PushAppTarget[] };

/** What the console shows of the directory's own load (adminLoad). */
export type DirectoryLoad = {
  at: number;
  /** Calls an hour from `start` (seconds), `step` apart, by family. */
  calls: { start: number; step: number; families: Record<string, number[]> };
  held: { devices: number; stations: number };
  live: { accounts: number; stations: number };
  waiting: number;
  bytes: number;
};

export type PersonLockAsk = { sub: string; root?: string; genesis?: string; after: number; named: string | null };

/** What each of the directory's calls serves, as its load is counted (adminLoad); "other" for one not listed. */
export const FAMILIES: Record<string, string> = {
  accountFor: "signin", federatedAccount: "signin", appleAccount: "signin", linkApple: "signin", upsertUser: "signin", joinBySignIn: "signin", openToSignIn: "admin",
  me: "me", invitationsFor: "me", referral: "me", claimReferral: "me", setOwnPicture: "me", deleteAccount: "me", revokeSessions: "me", userClassicChanged: "me",
  isBeta: "beta",
  seen: "sockets", closed: "sockets", stationConnected: "sockets", stationState: "sockets", stationLeft: "sockets", stationSaid: "sockets", stationPersonLockAsks: "sockets", rigRevokeAuthorize: "sockets",
  fetch: "sockets", webSocketMessage: "sockets", webSocketClose: "sockets", webSocketError: "sockets",
  enroll: "stations", isStation: "stations", verifyProvisionKey: "stations", createProvisionedEnrollment: "stations", pushTargets: "stations", addFeedback: "stations", fixedForStation: "stations", fixedUntold: "stations", reporterReply: "stations", toldFixed: "stations", markFixed: "stations",
  registerActivity: "push", advanceActivities: "push", dropActivity: "push",
  registerPush: "push", pushLanguage: "push", unregisterPush: "push", dropPush: "push", pushApps: "push",
  tellAll: "broadcast", tellStations: "broadcast", modelsMade: "broadcast", tellAdmins: "broadcast", alarm: "broadcast",
};
for (const name of ["workspace", "createWorkspace", "updateWorkspace", "deleteWorkspace", "invite", "previewInvitation", "acceptInvitation", "acceptById", "declineById", "revokeInvitation",
  "feedbackOf", "memberFeedbackReply", "setRole", "removeMember", "addMembers", "mailFailed", "removeAdded", "setRelays", "setWay", "manages", "createEnrollment", "createRigEnrollment", "updateStation", "setStationMode", "removeStation", "memberRole", "recordDevice", "credentialDevice", "devices",
  "lock", "appendLock", "clearLock", "requestLock", "lockRequests", "dropLockRequest", "readyLockRequest", "lockRequestNotify", "provisionKeys", "createProvisionKey", "revokeProvisionKey", "workspaceL4es", "l4esBeginGrant", "l4esGrantWorkspace", "l4esTakeGrant", "l4esConnect", "l4esRetired", "l4esRevoked", "l4esDisconnect", "createManaged", "managedMade", "managedFailed", "managedStarting", "managedUnstarted", "managedDeleting", "managedDeleted", "gardenWorkspaceName", "gardenBeginGrant", "gardenReadGrant", "gardenDeleteGrant", "gardenConnect", "gardenDisconnect", "gardenFiles"]) FAMILIES[name] = "workspaces";
for (const name of ["adminUsers", "setMayCreate", "adminPending", "setPending", "removePending", "setBlocked", "setBeta", "adminDeleteWorkspace", "adminCreateWorkspace", "adminSetLimits",
  "adminEnrollment", "adminWorkspaces", "inviteCodes", "createInviteCode", "revokeInviteCode", "adminFeedback", "setFeedbackStatus", "replyToFeedback", "adminLoad", "noteOperator", "isAdminAccount",
  "adminFeedbackItem", "adminAddOwners", "adminRemoveAdded", "recordAudit", "adminAudit", "auditName",
  "adminKeys", "createAdminKey", "createScopedAdminKey", "revokeAdminKey", "verifyAdminKey",
  "adminHubConfig", "adminSetHubConfig", "adminRotateHubKey", "adminSetWorkspaceHub", "adminSetWorkspaceUiConfig", "adminRotateHubWakeToken",
  "adminOverview", "adminLocks", "adminUsersPage", "adminWorkspacesPage", "adminInviteCodesPage", "adminUser", "adminWorkspace"]) FAMILIES[name] = "admin";
for (const name of ["orgsOf", "org", "orgRead", "updateOrg", "orgTeams", "createTeam", "updateTeam", "deleteTeam", "setTeamMember", "orgGrants", "addGrant", "removeGrant",
  "orgWorkspaces", "createOrgWorkspace", "updateOrgWorkspace", "deleteOrgWorkspace", "adoptWorkspace", "claimOrgStations", "accessRules", "addAccess", "removeAccess", "accessReview",
  "orgMembers", "removeOrgInvited", "addOrgMembers", "updateOrgMember", "offboardMember", "orgPools", "createPool", "updatePool", "deletePool", "bindPool",
  "orgStations", "updateOrgStation", "removeOrgStation", "createOrgEnrollment", "orgProvisionKeys", "createOrgProvisionKey", "revokeOrgProvisionKey"]) FAMILIES[name] = "workspaces";
for (const name of ["adminCreateOrg", "adminListOrgs", "adminGetOrg", "adminUpdateOrg", "adminImportOrgMembers", "adminAdoptWorkspace", "adminClaimOrgStations"]) FAMILIES[name] = "admin";
FAMILIES.verifyOrgProvisionKey = "stations";
FAMILIES.createOrgProvisionedEnrollment = "stations";
FAMILIES.hubKeys = "me";
FAMILIES.hubWakeTarget = "stations";
FAMILIES.hubTokenContextForUser = "me";
FAMILIES.hubTokenContextForStation = "stations";
/** The tables that are this object's own, not moved into another cloud: its sockets' generations, the outbox to the
 * objects (made again as things change), its counts, the views as last told (`#told`: begun again by the next change,
 * at a version above any before), who opened its console (noteOperator: noted again as they open the other's), and
 * what its operators changed there (recordAudit: the console's own record, begun again in the other). */
export const MOVE_SKIPPED = new Set(["org_support_codes", "outbox", "hub_kick_outbox", "hub_kick_cutoffs", "live", "hits", "told", "operators", "admin_audit", "hub_config", "workspace_l4es", "l4es_grants", "managed_stations", "l4es_retired", "workspace_garden", "garden_grants", "push_id_seq"]);
for (const name of ["moveExport", "moveImport", "moveAccounts"]) FAMILIES[name] = "admin";
// The relays' list: the operator's (a relay's counters and its enrolling are "other"); the cron's reading of it.
for (const name of ["relayList", "relayPut", "relayRemove", "relayToken", "relayTokenRevoke"]) FAMILIES[name] = "admin";
FAMILIES.relaysNow = "broadcast";
FAMILIES.classicAdoptionStats = "broadcast";
FAMILIES.relayQuarantineState = "broadcast";
FAMILIES.relaySetQuarantined = "broadcast";
/** What it runs for itself rather than being called for. */
export const UNCOUNTED = new Set(["constructor", "handOff", "migrateStationMembers", "migrateFreePlan", "migrateStationCapFloor", "send", "settled", "sweep"]);

export function cleanName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value.trim().replace(/\s+/g, " ");
  return clean && clean.length <= 80 ? clean : null;
}

/** A reply on a report as the console has it. */
export function replyOf(r: Row): FeedbackReply {
  const team = r.author === "team";
  return {
    id: r.id as string,
    from: team ? "team" : "reporter",
    by: r.by as string,
    text: r.text as string,
    created_at: r.created_at as number,
    delivery: !team ? null : r.delivered_at !== null ? "delivered" : "pending",
    delivered_at: (r.delivered_at as number | null) ?? null,
  };
}

/** A report's columns but its logs, and whether it has any (adminFeedback's `slim`). */
export const FEEDBACK_SLIM = `f.id, f.number, f.channel, f.station, f.workspace, f.account, f.title, f.body, f.area, f.reporter, f.context, f.status, f.fixed_in, f.told_at, f.created_at, f.updated_at,
  CASE WHEN f.logs IS NOT NULL AND trim(f.logs) != '' THEN 1 ELSE 0 END AS has_logs, NULL AS logs`;

/** Emails as addMembers takes them: lowercased, each once, at least one; fails when one is no email. */
export function emailsOf(value: unknown): string[] {
  const given = Array.isArray(value) ? value : [];
  const wanted = [...new Set(given.map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
  if (wanted.length === 0 || wanted.some((e) => !/^[^\s@]{1,64}@[^\s@]{1,190}$/.test(e))) fail(400, "invalid_email");
  return wanted;
}

/** The largest member and full station limits a workspace of its own may have. */
export const LIMITS_MAX = { members: 1000, stations: STATIONS_PER_WORKSPACE } as const;

/** A workspace's own member and full station limits (its rigs keep RIGS_PER_WORKSPACE). */
export function limitsOf(input: { members?: unknown; stations?: unknown }): { members: number; stations: number } {
  const whole = (v: unknown, max: number) => (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= max ? v : fail(400, "invalid_limits"));
  const members = whole(input.members, LIMITS_MAX.members);
  const stations = whole(input.stations, LIMITS_MAX.stations);
  return { members, stations };
}

/**
 * A station's icon: one of still.fail's by its name (`glyph:rocket`, design/station-icons; a name a client does not know
 * falls back to the emoji), which may be given a colour (`glyph:rocket:blue`; the clients know which), or a picture put
 * up: kept in the bucket, by its address on one of `origins` (icons.ts keptIcon; any size up to ICON_FILE_BYTES, a GIF moving),
 * else (no bucket, or one put up before) a small data URL the clients made (96px, a few KB); else null.
 */
export function cleanIcon(value: unknown, origins: string[]): string | null {
  if (typeof value !== "string") return null;
  if (/^glyph:[a-z0-9-]{1,40}(:[a-z]{1,16})?$/.test(value)) return value;
  if (origins.some((origin) => isIconUrl(origin, value))) return value;
  return value.length <= ICON_BYTES && /^data:image\/(png|webp|jpeg|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : null;
}

/** A picture an account puts up for itself: one kept here, by its address on one of `origins` (this cloud's and its
 * guests': the clients fetch a person's by its address); else null. */
export function cleanPicture(value: unknown, origins: string[]): string | null {
  return typeof value === "string" && origins.some((origin) => isIconUrl(origin, value)) ? value : null;
}

/** Validates an org workspace's `transport_mode` input: `"hub_only"` persists `"hub_only"`; `"hybrid"` or `null` clears back to default `null`; anything else fails 400 `invalid_transport_mode`. */
export function parseTransportMode(value: unknown): "hub_only" | null {
  if (value === null || value === "hybrid") return null;
  if (value === "hub_only") return "hub_only";
  return fail(400, "invalid_transport_mode");
}

/** What a workspace's view says alike to every member (directory.ts `#alike`), as kept to be told against.
 * `station_memberships` is deliberately excluded so it is never stored in `told`, diffed into pushed frames, or returned by mutations. */
export type AlikeView = Omit<WorkspaceView, "role" | "rev" | "rigs" | "lock_requests" | "station_memberships" | "multi_workspace_warnings" | "ui_config"> & { rigs: RigView[]; /** Kept to be told against alone: never in a view or event (each reader is told `resolveUiConfig`'s). */ ui_policy?: WorkspaceUiPolicy };

/** Updated alike snapshot and told revision returned by `changed()` so callers can reuse them in `view()`. */
export type ChangedView = { now: AlikeView; rev: number };

/** A view's lists, each by the key of its entries (what a device patches by). */
const KEYED = { members: "sub", stations: "id", rigs: "id", invitations: "id", added: "email" } as const;

/** What changed from `before` to `now`, told so (AccountEvent `workspace`): a manager's with the invitations and
 * added, anyone else's without, as their views are (`station_memberships` is never pushed). */
export function viewTold(before: AlikeView, now: AlikeView, manager: boolean, ui?: { prev: WorkspaceUiConfig | null; next: WorkspaceUiConfig | null }): ViewTold {
  const told: Required<ViewTold> = { set: {}, unset: [], put: {}, gone: {} };
  // (`ui_config` as the one told reads it: their role's, else what the caller worked out for them; the policy never)
  const prev = ui ? ui.prev : uiConfigForRole(policyOfView(before), manager, Boolean(before.org));
  const next = ui ? ui.next : uiConfigForRole(policyOfView(now), manager, Boolean(now.org));
  if (prev && !next) told.unset.push("ui_config");
  else if (next && JSON.stringify(prev) !== JSON.stringify(next)) told.set.ui_config = next;
  const was = before as unknown as Record<string, unknown>;
  const is = now as unknown as Record<string, unknown>;
  for (const key of new Set([...Object.keys(was), ...Object.keys(is)])) {
    if (key === "station_memberships" || key === "multi_workspace_warnings" || (!manager && (key === "l4es" || key === "provision_keys" || key === "operator_provision")) || key in KEYED) continue;
    if (key === "ui_config" || key === "ui_policy") continue;
    if (!(key in is)) told.unset.push(key);
    else if (JSON.stringify(was[key]) !== JSON.stringify(is[key])) told.set[key] = is[key];
  }
  for (const [list, key] of Object.entries(KEYED)) {
    if (!manager && (list === "invitations" || list === "added")) continue;
    const entries = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);
    const held = new Map(entries(was[list]).map((e) => [e[key], JSON.stringify(e)]));
    const put = entries(is[list]).filter((e) => held.get(e[key]) !== JSON.stringify(e));
    const keys = new Set(entries(is[list]).map((e) => e[key]));
    const gone = [...held.keys()].filter((k) => !keys.has(k));
    if (put.length > 0) told.put[list] = put;
    if (gone.length > 0) told.gone[list] = gone;
  }
  return Object.fromEntries(Object.entries(told).filter(([, v]) => (Array.isArray(v) ? v.length > 0 : Object.keys(v).length > 0))) as ViewTold;
}

/** The switches the operator's console turns in a workspace's `ui_config` (`validateUiConfigPatch`). */
const UI_CONFIG_KEYS = ["chats_mine_only"] as const;
/** The most departments and accounts one feature's audience names. */
export const AUDIENCE_TEAMS_MAX = 200;
export const AUDIENCE_USERS_MAX = 500;

type FeatureRule = ClientFeatureRule;
/** Make the standalone defaults explicit before the workspace starts inheriting the org defaults. */
export function preserveUiPolicyForOrg(current: WorkspaceUiPolicy | null): WorkspaceUiPolicy | null {
  const features = { ...current?.features };
  for (const key of ORG_DEFAULT_OFF_FEATURES) features[key] ??= "all";
  return orgPolicyOf({ chats_mine_only: current?.chats_mine_only === true, features });
}

const ORG_DEFAULT_OFF: ReadonlySet<ClientFeatureKey> = new Set(ORG_DEFAULT_OFF_FEATURES);

/** What a feature is with nothing kept for it: an org's workspace keeps what runs and manages it off
 * (`ORG_DEFAULT_OFF_FEATURES`), anything else shows it to everyone. */
export function defaultFeatureRule(key: ClientFeatureKey, org: boolean): "all" | "off" {
  return org && ORG_DEFAULT_OFF.has(key) ? "off" : "all";
}
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const sortedSet = (xs: string[]) => [...new Set(xs)].sort();

/** A rule as kept: an audience naming no one `off` (or `managers` with them), its lists each once and sorted; null
 * for none (the feature's default). What is not a rule is refused 400 (`strict`) or, as read from a kept row, passed
 * over (undefined). */
function ruleOf(value: unknown, strict: boolean): FeatureRule | null | undefined {
  const bad = (): undefined => (strict ? fail(400, "invalid_request") : undefined);
  if (value === null) return null;
  if (value === "all" || value === "off" || value === "managers") return value;
  if (!isPlain(value)) return bad();
  const out: { teams?: string[]; users?: string[]; managers?: boolean } = {};
  for (const [key, v] of Object.entries(value)) {
    if (key === "managers") {
      if (typeof v !== "boolean") return bad();
      out.managers = v;
    } else if (key === "teams" || key === "users") {
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x.length === 0 || x.length > 200)) return bad();
      const list = sortedSet(v as string[]);
      if (list.length > (key === "teams" ? AUDIENCE_TEAMS_MAX : AUDIENCE_USERS_MAX)) return bad();
      out[key] = list;
    } else return bad();
  }
  const teams = out.teams ?? [];
  const users = out.users ?? [];
  if (teams.length === 0 && users.length === 0) return out.managers ? "managers" : "off";
  return { ...(teams.length > 0 ? { teams } : {}), ...(users.length > 0 ? { users } : {}), ...(out.managers ? { managers: true } : {}) };
}

/** A workspace's kept `ui_config` (its column's JSON text, NULL for none) as its policy, null with nothing turned off:
 * one kept by a cloud that knew more switches or features keeps only those this one knows. */
export function parseUiPolicy(raw: unknown): WorkspaceUiPolicy | null {
  if (typeof raw !== "string" || raw === "") return null;
  let kept: unknown;
  try {
    kept = JSON.parse(raw);
  } catch {
    return null;
  }
  return isPlain(kept) ? cleanPolicy(kept, false) : null;
}

/** `parseUiPolicy`, as the operator's console reads a workspace's switches. */
export const parseUiConfig = parseUiPolicy;

function cleanPolicy(kept: Record<string, unknown>, strict: boolean): WorkspaceUiPolicy | null {
  const out: WorkspaceUiPolicy = {};
  if (typeof kept.chats_mine_only === "boolean") out.chats_mine_only = kept.chats_mine_only;
  if (isPlain(kept.features)) {
    const features: NonNullable<WorkspaceUiPolicy["features"]> = {};
    for (const key of CLIENT_FEATURE_KEYS) {
      if (!(key in kept.features)) continue;
      const rule = ruleOf(kept.features[key], strict);
      if (rule) features[key] = rule;
    }
    if (Object.keys(features).length > 0) out.features = features;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Who reads a workspace's policy: whether they are its owner or admin, their account, the paths of the org's
 * departments they are in, each department's path by id (`org_teams.path`), and whether the workspace is an org's
 * (whose defaults differ: `defaultFeatureRule`, `chats_mine_only`). */
export interface UiReader { manager: boolean; sub: string; teamPaths: readonly string[]; teamPathById: ReadonlyMap<string, string>; org?: boolean }

/** A reader of their role alone: no account, in no department. */
export const roleReader = (manager: boolean, org = false): UiReader => ({ manager, sub: "", teamPaths: [], teamPathById: new Map(), org });

/** Whether a policy names departments, whose people a reader's own must be read to tell. */
export function namesTeams(policy: WorkspaceUiPolicy | null | undefined): boolean {
  return Object.values(policy?.features ?? {}).some((r) => typeof r === "object" && (r.teams?.length ?? 0) > 0);
}

/** Whether a policy names departments or accounts: what it comes to differs by more than a role. */
export function namesAudience(policy: WorkspaceUiPolicy | null | undefined): boolean {
  return Object.values(policy?.features ?? {}).some((r) => typeof r === "object");
}

/** What a policy turns off for one reader (`WorkspaceUiConfig`), null with nothing: `chats_mine_only` holds members
 * alone; a feature's audience lets in its owners and admins (`managers`), the accounts it names, and the people of each
 * department it names and of every department under it (org-iam.ts `UNDER`: a path under another begins with it).
 * What the policy keeps nothing for is the workspace's default: an org's turns some off with no policy at all. */
export function resolveUiConfig(policy: WorkspaceUiPolicy | null | undefined, ctx: UiReader): WorkspaceUiConfig | null {
  const org = ctx.org === true;
  if (!policy && !org) return null;
  const out: WorkspaceUiConfig = {};
  if (!ctx.manager && (policy?.chats_mine_only ?? org)) out.chats_mine_only = true;
  const hidden: ClientFeatureKey[] = [];
  for (const key of CLIENT_FEATURE_KEYS) {
    const rule = policy?.features?.[key] ?? defaultFeatureRule(key, org);
    let shown: boolean;
    if (rule === "all") shown = true;
    else if (rule === "off") shown = false;
    else if (rule === "managers") shown = ctx.manager;
    else {
      shown = (rule.managers === true && ctx.manager)
        || (rule.users?.includes(ctx.sub) ?? false)
        || (rule.teams ?? []).some((tid) => {
          const rp = ctx.teamPathById.get(tid);
          return rp !== undefined && rp !== "" && ctx.teamPaths.some((p) => p === rp || p.startsWith(rp));
        });
    }
    if (!shown) hidden.push(key);
  }
  if (hidden.length > 0) out.hidden = hidden;
  return Object.keys(out).length > 0 ? out : null;
}

/** A workspace's policy as it holds someone of a role alone (no department, no account named). */
export function uiConfigForRole(config: WorkspaceUiPolicy | null | undefined, manager: boolean, org = false): WorkspaceUiConfig | null {
  return resolveUiConfig(config, roleReader(manager, org));
}

/** A workspace's `ui_config` as its views and lists carry it to one of a role: only with something turned off (clients
 * from before it know none). */
export function uiConfigOf(raw: unknown, manager = false, org = false): { ui_config?: WorkspaceUiConfig } {
  const on = uiConfigForRole(parseUiPolicy(raw), manager, org);
  return on ? { ui_config: on } : {};
}

/** A view's kept policy: `ui_policy`, or the `ui_config` a view was kept with before policies (its switches alone). */
export function policyOfView(view: AlikeView | null | undefined): WorkspaceUiPolicy | null {
  if (!view) return null;
  const kept = view as AlikeView & { ui_config?: WorkspaceUiPolicy };
  return kept.ui_policy ?? kept.ui_config ?? null;
}

/** The operator's change to a workspace's switches merged into what it has: a plain object of known switches only,
 * each `true` (on), `false` (off) or `null` (the workspace's default: off, an org's on), kept only where it differs from
 * that default; anything else refused. What the org's console keeps (`features`) stays. Null when nothing is left. */
export function validateUiConfigPatch(input: unknown, current: WorkspaceUiPolicy | null, org = false): WorkspaceUiPolicy | null {
  if (!isPlain(input)) fail(400, "invalid_request");
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length === 0) fail(400, "invalid_request");
  const next: WorkspaceUiPolicy = { ...(current ?? {}) };
  for (const [key, value] of entries) {
    if (!(UI_CONFIG_KEYS as readonly string[]).includes(key)) fail(400, "invalid_request");
    mineOnlyInto(next, value, org);
  }
  return Object.keys(next).length > 0 ? next : null;
}

/** `chats_mine_only` set to `value` (`null` its default) in `next`, kept only where it differs from the default. */
function mineOnlyInto(next: WorkspaceUiPolicy, value: unknown, org: boolean): void {
  if (value !== true && value !== false && value !== null) fail(400, "invalid_request");
  if (value === null || value === org) delete next.chats_mine_only;
  else next.chats_mine_only = value as boolean;
}

/** The org console's change to an org's workspace's policy merged into what it has: null takes it back to the org's
 * defaults; else `{ chats_mine_only?: boolean | null, features?: { [key]: rule | null } }`, each rule as `ruleOf`
 * keeps it, null or the feature's default (`defaultFeatureRule`) kept as nothing.
 * Returns the policy (null for none) and the departments and accounts the change brings into an audience that did not
 * name them before, for the caller to check: what was named before is never asked again, so one gone since (a guest
 * let go, a department deleted) never holds up a change to anything else. */
export function validateOrgUiPatch(input: unknown, current: WorkspaceUiPolicy | null): { next: WorkspaceUiPolicy | null; teams: string[]; users: string[] } {
  if (input === null) return { next: null, teams: [], users: [] };
  if (!isPlain(input)) fail(400, "invalid_request");
  const patch = input as Record<string, unknown>;
  if (Object.keys(patch).length === 0 || Object.keys(patch).some((k) => k !== "chats_mine_only" && k !== "features")) fail(400, "invalid_request");
  const next: WorkspaceUiPolicy = { ...(current ?? {}), ...(current?.features ? { features: { ...current.features } } : {}) };
  const teams = new Set<string>();
  const users = new Set<string>();
  if ("chats_mine_only" in patch) mineOnlyInto(next, patch.chats_mine_only, true);
  if ("features" in patch) {
    if (!isPlain(patch.features) || Object.keys(patch.features).length === 0) fail(400, "invalid_request");
    const features = { ...(next.features ?? {}) };
    for (const [key, value] of Object.entries(patch.features as Record<string, unknown>)) {
      if (!(CLIENT_FEATURE_KEYS as readonly string[]).includes(key)) fail(400, "invalid_request");
      const rule = ruleOf(value, true);
      const was = current?.features?.[key as ClientFeatureKey];
      if (rule && typeof rule === "object") {
        for (const t of rule.teams ?? []) if (typeof was !== "object" || !was.teams?.includes(t)) teams.add(t);
        for (const u of rule.users ?? []) if (typeof was !== "object" || !was.users?.includes(u)) users.add(u);
      }
      if (rule && rule !== defaultFeatureRule(key as ClientFeatureKey, true)) features[key as ClientFeatureKey] = rule;
      else delete features[key as ClientFeatureKey];
    }
    if (Object.keys(features).length > 0) next.features = features;
    else delete next.features;
  }
  return { next: Object.keys(next).length > 0 ? next : null, teams: [...teams], users: [...users] };
}

/** A workspace's policy as an org's keeps it once taken into one: what now matches the org's defaults (its members to
 * their own chats, a feature as `defaultFeatureRule` has it) kept as nothing; null when nothing else is left. */
export function orgPolicyOf(policy: WorkspaceUiPolicy | null): WorkspaceUiPolicy | null {
  if (!policy) return null;
  const { chats_mine_only, features } = policy;
  const kept = Object.entries(features ?? {}).filter(([key, rule]) => rule !== defaultFeatureRule(key as ClientFeatureKey, true));
  const next: WorkspaceUiPolicy = { ...(chats_mine_only === false ? { chats_mine_only } : {}), ...(kept.length > 0 ? { features: Object.fromEntries(kept) } : {}) };
  return Object.keys(next).length > 0 ? next : null;
}

/** A policy (an org's workspace's) with departments or accounts taken out of every audience naming them (they are
 * gone): an audience left naming no one becomes `off` or `managers`, `off` kept as nothing where it is the feature's
 * default. Undefined for a policy that named none of them; null for one left with nothing apart from the defaults. */
function policyWithout(policy: WorkspaceUiPolicy | null, list: "teams" | "users", ids: ReadonlySet<string>): WorkspaceUiPolicy | null | undefined {
  if (!policy?.features) return undefined;
  let touched = false;
  const features: NonNullable<WorkspaceUiPolicy["features"]> = {};
  for (const [key, rule] of Object.entries(policy.features) as [ClientFeatureKey, FeatureRule][]) {
    if (typeof rule === "object" && rule[list]?.some((x) => ids.has(x))) {
      touched = true;
      const left = ruleOf({ ...rule, [list]: rule[list]!.filter((x) => !ids.has(x)) }, false) ?? "off";
      if (left !== defaultFeatureRule(key, true)) features[key] = left;
    } else features[key] = rule;
  }
  if (!touched) return undefined;
  const { features: _, ...rest } = policy;
  const next: WorkspaceUiPolicy = { ...rest, ...(Object.keys(features).length > 0 ? { features } : {}) };
  return Object.keys(next).length > 0 ? next : null;
}

/** `policyWithout` a department deleted. */
export const policyWithoutTeam = (policy: WorkspaceUiPolicy | null, team: string) => policyWithout(policy, "teams", new Set([team]));
/** `policyWithout` accounts gone from the workspace (guests let go) or from the org (offboarded, or their account deleted). */
export const policyWithoutUsers = (policy: WorkspaceUiPolicy | null, subs: ReadonlySet<string>) => policyWithout(policy, "users", subs);
/** `policyWithoutUsers` of one account. */
export const policyWithoutUser = (policy: WorkspaceUiPolicy | null, sub: string) => policyWithoutUsers(policy, new Set([sub]));

/** A workspace's emoji and icon as its views carry them: each only when set (clients from before them know neither). */
export function marks(emoji: unknown, icon: unknown): { emoji?: string; icon?: string } {
  return { ...(emoji ? { emoji: emoji as string } : {}), ...(icon ? { icon: icon as string } : {}) };
}

/** The ways a workspace turned off as its views carry them: only when some are (clients from before them know none). */
export function offOf(kept: unknown): { ways_off?: string[] } {
  const off = parseRelays(kept);
  return off.length > 0 ? { ways_off: off } : {};
}

/** How long a picture's data URL kept in the workspace may be: it goes to every member with the workspace. */
const ICON_BYTES = 48_000;

/** One emoji, as a person sees one (a flag, a family, a skin tone are one): the first, else null. */
export function cleanEmoji(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const first = [...new Intl.Segmenter().segment(value.trim())][0]?.segment;
  return first && first.length <= 32 && /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(first) ? first : null;
}

/** A report's context as the station sent it; empty when it was cut at its limit. */
export function contextOf(text: string | null): Record<string, unknown> {
  try {
    const value = JSON.parse(text ?? "{}") as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The session a report came from, which a reply goes to. */
export const sessionOf = (text: string | null): string | null => {
  const session = contextOf(text).session;
  return typeof session === "string" && session ? session : null;
};

/** Workspace id named by a report's `context` (`context.workspace` or `/o/<ws>/` in `context.link`), if any. */
export function chatWorkspaceNamed(context: string | null): string | null {
  const said = contextOf(context);
  const ws = typeof said.workspace === "string" ? said.workspace.trim() : "";
  const named = ws || (typeof said.link === "string" ? (/\/o\/([0-9A-HJKMNP-TV-Z]{26})\//.exec(said.link)?.[1] ?? null) : null);
  return named || null;
}

/** Indexed `feedback.chat_workspace` value for a report row: only station reports index a chat workspace. */
export const feedbackChatWorkspace = (station: string | null, context: string | null): string | null =>
  station ? chatWorkspaceNamed(context) : null;
