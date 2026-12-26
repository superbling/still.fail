// What the account API returns; shared with the web app, so no runtime imports here.
export type Role = "owner" | "admin" | "member";

/** Known classic mode switch ids (matching `pion/client-core/packages/store/src/classic.pion`). */
export const CLASSIC_SWITCH_IDS = ["autoScroll", "composerOpen", "escStop", "instantReply", "modelInstant", "stopOnEmpty", "workingStop"] as const;
export type ClassicSwitchId = (typeof CLASSIC_SWITCH_IDS)[number];
export type ClassicPrefs = Partial<Record<ClassicSwitchId, true>>;
export interface ClassicState { classic: ClassicPrefs; rev: number }

/** Per-account synced switches for 设置 › 实验性功能 (dynamic id validation in `cloud/src/experimental.ts`). */
export type ExperimentalPrefs = Record<string, boolean>;
export interface ExperimentalState { experimental: ExperimentalPrefs; rev: number }

export interface UserView { sub: string; email: string; name: string; picture: string }
/** The signed-in account, as `/v1/me` has it: `created_at` when it was made (seconds); `beta` only when the admin let it into the test channel; `own_picture` only
 * when `picture` is one it put up for itself (PUT /v1/me/picture), not its sign-in's; `console` only when asked on the
 * console's host (ADMIN_ORIGIN), which serves no workspace's calls (index.ts CONSOLE_CALLS). */
export interface MeView extends UserView { created_at: number; beta?: true; own_picture?: true; console?: true }
/** Transport routing policy for an enterprise org workspace: `"hub_only"` forces Hub-only routing when Hub is enabled; omitted / `"hybrid"` keeps default hybrid P2P + Hub routing. */
export type WorkspaceTransportMode = "hybrid" | "hub_only";
/** `relays`: the workspace's own relays, used besides still.fail's (absent from a cloud from before them). `ways_off`: the
 * ways its devices do not go to its stations (relay URLs, `lan`, `tailnet`, `direct`), only when some are turned off.
 * `hub_url`: Monoid Hub WebSocket URL when this workspace is enabled for Hub in the admin console.
 * `transport_mode`: `"hub_only"` only for an org workspace opted into Hub-only routing with an active Hub URL; omitted otherwise. */
export interface WorkspaceSummary { id: string; name: string; emoji?: string; icon?: string; role: Role; created_at: number; stations: number; /** Tasks-only rigs (including active org one-way compute nodes); absent from a cloud before rig counts were added. */ rigs?: number; members: number; /** Version of what the workspace view says alike to every member (directory/workspaces.ts `#told`, matching `WorkspaceView.rev`); absent before the first tracked change or from an older cloud. */ rev?: number; relays?: string[]; ways_off?: string[]; hub_url?: string; transport_mode?: WorkspaceTransportMode; /** Connected Monoid Garden summary; absent when disconnected. */ garden?: WorkspaceGarden | null; /** The enterprise org it belongs to (directory/orgs.ts); absent for a workspace of no org. */ org?: WorkspaceOrgRef; /** What the operator or the org turned off of this member's app (`WorkspaceUiConfig`); absent with nothing turned off. */ ui_config?: WorkspaceUiConfig }
/** The org an org's workspace belongs to, with what its guardrails let the workspace do now (directory/orgs.ts
 * `allows`): guests let in, members' own stations, sharing outside the org. Absent for a workspace of no org. */
export interface WorkspaceOrgRef { id: string; name: string; allow_guests: boolean; allow_byod_station: boolean; allow_external_xshare: boolean }

/** The parts of the app a workspace's people may be shown or not (`WorkspaceUiPolicy.features`), in the order the
 * org console groups them: chats and working together, usage and progress, assets and infrastructure, agents. */
export const CLIENT_FEATURE_KEYS = [
  "board", "attention", "archive", "chat_share",
  "usage", "progress",
  "files", "remote", "stations", "profiles", "connects", "vault",
  "presets", "memory", "mcp", "jobs", "plugins", "tags", "archiving", "backup",
] as const;
export type ClientFeatureKey = (typeof CLIENT_FEATURE_KEYS)[number];
/** What an org's workspace keeps from its people's app until its console opens it (`directory/types.ts`
 * `defaultFeatureRule`): its running and managing. The rest is shown to everyone until it is narrowed. */
export const ORG_DEFAULT_OFF_FEATURES = ["usage", "profiles", "stations", "vault", "remote", "connects", "mcp", "plugins", "archiving", "backup"] as const satisfies readonly ClientFeatureKey[];
/** Who a feature is shown to beside none: the people of these departments (`org_teams.id`, each with every department
 * under it), these accounts, and with `managers` the workspace's owners and admins. */
export interface ClientFeatureAudience { teams?: string[]; users?: string[]; managers?: boolean }
/** `all` (everyone), `off` (no one), `managers` (its owners and admins alone), or an audience. Only what differs from
 * the workspace's default (`directory/types.ts` `defaultFeatureRule`) is kept. */
export type ClientFeatureRule = "all" | "off" | "managers" | ClientFeatureAudience;
/** A workspace's `ui_config` as it is kept: what the operator and the org's console (`chats_mine_only`) and the org's
 * console (`features`) set apart from the workspace's defaults. A workspace of no org shows every chat and feature; an
 * org's shows its members their own chats alone (`chats_mine_only: false` shows them all) and keeps
 * `ORG_DEFAULT_OFF_FEATURES` off. Read by the org's console alone; a member is told what it comes to for them
 * (`WorkspaceUiConfig`), never whom it names. */
export interface WorkspaceUiPolicy { chats_mine_only?: boolean; features?: Partial<Record<ClientFeatureKey, ClientFeatureRule>> }

/** What is turned off of a workspace's app for the one reading it (`WorkspaceUiPolicy` as it holds them:
 * `directory/types.ts` `resolveUiConfig`). Only keys turned on are said, and none at all with none: clients from before
 * it know no such field. `chats_mine_only`: its chat lists show only the chats the member takes part in; it holds
 * members only, so it is never said to the workspace's owners and admins, who still see every chat. `hidden`: the
 * features not shown to them, in `CLIENT_FEATURE_KEYS`' order. */
export interface WorkspaceUiConfig { chats_mine_only?: true; hidden?: ClientFeatureKey[] }
/** One way a workspace's devices reach its stations, on or turned off: a relay (still.fail's, `name` as still.fail calls
 * it; or the workspace's own, `own`), or a kind of way that is no relay (`id` the kind). */
export interface WayView { id: string; kind: "relay" | "lan" | "tailnet" | "direct"; name?: string; own?: true; on: boolean }
/**
 * last_seen: when it last connected to still.fail cloud or left it (whether it is up, each device finds out over the mesh).
 * name, emoji, icon, enrolled_*: in this workspace. joined: the station is in another workspace too, which it joined
 * first (its home, whose owners and admins manage the machine); absent where this is its home.
 */
export interface StationView { id: string; name: string; emoji: string | null; icon?: string | null; enrolled_at: number; enrolled_by: string; last_seen: number | null; version: string | null; joined?: true; /** An org's own station (`org_stations`); absent for anyone else's. */ managed?: "org" }
/** A rig (a station that only runs tasks): a machine that only runs what the workspace's stations send it, its person's (`owner`, who added it). */
export interface RigView { managed?: "org"; pool_id?: string; pool_name?: string; isolation_mode?: OrgIsolation; vault_allow?: boolean; id: string; name: string; enrolled_at: number; owner: string; owner_email: string; owner_name: string; last_seen: number | null; version: string | null }
/** `source`: in an org's workspace alone, whether its rules let them in (`iam`) or they are a guest. */
export interface MemberView extends UserView { role: Role; added_at: number; source?: "iam" | "guest" }
export interface InvitationView { id: string; role: Role; email: string | null; created_by: string; expires_at: number }
/** An invitation waiting for the signed-in account's email. */
export interface PendingInvitation { id: string; workspace: string; name: string; role: Role; inviter: string; expires_at: number }
/** An email added to a workspace whose account has not signed in yet: a member from its first sign-in on. */
export interface AddedView { email: string; role: Role; added_by: string; added_at: number }
/** What changed of a workspace's view, as its `workspace` event tells it (directory.ts `#told`): its lists by their
 * entries' keys (members by `sub`, stations, rigs and invitations by `id`, added by `email`). */
export interface ViewTold { set?: Record<string, unknown>; unset?: string[]; put?: Record<string, unknown[]>; gone?: Record<string, unknown[]> }
/** An owner of a workspace, shown alongside station workspace memberships so managers know who owns each workspace. */
export interface WorkspaceOwnerView { name: string; email: string }
/** One workspace a station (full or tasks-only rig) belongs to, as managers see it in `WorkspaceView.station_memberships`. */
export interface StationMembershipItem {
  workspace_name: string;
  home: boolean;
  here?: true;
  owners: WorkspaceOwnerView[];
}
/** Every workspace a shared station of this workspace belongs to, home first. Single-workspace stations are omitted. */
export interface StationMembershipsEntry { id: string; workspaces: StationMembershipItem[] }
/** rev: the version of what the view says alike to every member (directory.ts `#told`), once a change was told so. */
export interface WorkspaceL4es { url: string; org_id: number; org_name: string; token_prefix: string; updated_at: number }
/** Read-only summary of a workspace's connected Monoid Garden binding (never carries secrets). */
export interface WorkspaceGarden { origin: string; tenant_slug: string; handle: string; updated_at: number; /** Whether the chats' attachments are uploaded there, as a manager chose; absent (also from a cloud before it), nobody chose and none are. */ files?: boolean }
/** A station still.fail runs for the workspace at its connected provider (directory/l4es.ts): `station` once it enrolled. */
export interface ManagedStationView { id: string; provider: "l4es"; name: string; size: "standard" | "large"; /** Absent for Linux (and from a cloud before macOS ones). */ system?: "macos"; station?: string; /** A create went wrong and what it may have made at L4ES is not deleted yet: delete it again; or its sandbox ended before it joined. */ failed?: true; /** Why it did not join, for the app to say in its words: its sandbox `ended`, is `gone` from L4ES, or its enrollment ran out (`late`). */ failed_code?: "ended" | "gone" | "late"; /** Its sandbox in one line, where L4ES said. */ failed_why?: string; created_at: number }

export interface WorkspaceView { org?: WorkspaceOrgRef; transport_mode?: WorkspaceTransportMode; /** As `WorkspaceSummary`'s: absent with nothing turned off. */ ui_config?: WorkspaceUiConfig; l4es?: WorkspaceL4es; /** Read-only Monoid Garden summary visible to all members; absent when disconnected. */ garden?: WorkspaceGarden | null; /** Absent with none. */ managed?: ManagedStationView[]; /** Manager-only active workspace provisioning keys; absent with none. */ provision_keys?: ProvisionKeyView[]; /** Manager-only: platform operators may make its provisioning keys without being its owners; absent when not. */ operator_provision?: true; rev?: number; id: string; name: string; emoji?: string; icon?: string; role: Role; created_at: number; members: MemberView[]; stations: StationView[]; /** Absent with none (and from a cloud before them). */ rigs?: RigView[]; /** Manager-only, computed live on GET alone (never in mutation responses or pushed events): workspaces each shared station/rig in this workspace belongs to, with each workspace's owners. */ station_memberships?: StationMembershipsEntry[]; invitations: InvitationView[]; added: AddedView[]; relays?: string[]; ways_off?: string[]; /** Every way, on or off (setWay). */ ways?: WayView[]; lock?: LockHead | null; /** In security mode now: a lock not turned off. */ locked?: true; lock_requests?: number }

/** How far the workspace's lock goes as the cloud keeps it: null, none. */
export interface LockHead { seq: number; hash: string; genesis: string }
/** A device that asked for a member credential in a workspace: its endpoint, and (a newer client) its base key, which
 * proved it holds the endpoint. What turning the lock on lists for its owner to check. */
export interface DeviceView { sub: string; email: string; device: string; base: string | null; kind: string | null; label: string | null; first_seen: number; last_seen: number }
/** A device waiting to be confirmed into a locked workspace. */
export interface LockRequestView { base: string; sub: string; email: string; kind: string; label: string; sign_key: string | null; endpoints: string[]; code: string; created_at: number }

/** What `/v1/events` pushes: what changed, for the device to refetch. `release`: a release is out (its feeds read
 * again); `relays`: still.fail's own relay's counters were sampled (the operator's 中继 page reads them again).
 * `workspace` with `lock`: only its lock moved on (the view's `lock` and `locked` as they are now), nothing to refetch
 * for a device that reads the lock of its stations; one from before refetches as for any change. `workspace` with
 * `requests`: only its requests to be let in changed (`/lock/requests`, which apps from before ask and drop), nothing
 * a device of today reads; one from before refetches. */
export type AccountEvent =
  /** `entry`: the account's own entry of a workspace it stays in, as its `/v1/me` lists it now (a device holding the
   * list puts it in place, reading nothing); without, the list read again. */
  | { type: "workspaces"; entry?: WorkspaceSummary }
  /** `rev`: the view's version before the change and after (WorkspaceView `rev`), and what changed between (`set` its
   * fields put, `unset` those gone, `put` its lists' entries put, `gone` their keys taken out, ViewTold): a device
   * holding the version before patches it, reading nothing; without, or another version held, the view read again. */
  | ({ type: "workspace"; id: string; lock?: { head: LockHead | null; locked: boolean }; requests?: true; rev?: [number, number] } & ViewTold)
  /** The account's own personal lock moved on or was replaced (GET /v1/me/personal-lock). */
  | { type: "personal_lock"; head: LockHead | null }
  /** The account's Classic mode switches changed (GET/PATCH /v1/me/classic). */
  | { type: "classic"; classic: ClassicPrefs; rev: number }
  /** The account's Experimental switches changed (GET/PATCH /v1/me/experimental). */
  | { type: "experimental"; experimental: ExperimentalPrefs; rev: number }
  /** The account's sign-ins changed, one signed in or ended (GET /v1/auth/sessions): its list read again. */
  | { type: "login_sessions" }
  | { type: "release" }
  | { type: "relays" }
  /** The operator's console's lists changed (`/v1/admin/users`, `/workspaces`, `/invite-codes`, `/feedback`): those read
   * again. Told only to the accounts that opened the console in the last week (directory.ts `noteOperator`). */
  | { type: "admin"; lists: AdminList[] }
  /** The team or someone of the chat replied on a bug report from a chat of the workspace: its replies read again (GET /v1/workspaces/<id>/feedback). */
  | { type: "feedback"; workspace: string }
  /** An enterprise org's control plane changed (directory/orgs.ts): its owners, admins and auditors read `lists` again. */
  | { type: "org"; id: string; lists: OrgList[] }
  /** An org owner or admin let themselves into one of the account's workspaces (for a while, saying why, or by a team of theirs: directory/orgs.ts `addAccess`). */
  | { type: "org_intervention"; org: string; workspace: string; by: string; reason: string; expires_at: number | null };

/** What an org's console lists (AccountEvent `org`). */
export type OrgList = "overview" | "teams" | "members" | "grants" | "roles" | "bindings" | "workspaces" | "access" | "pools" | "stations" | "audit";

/** The operator's console's lists (AccountEvent `admin`). */
export type AdminList = "users" | "workspaces" | "invite-codes" | "feedback" | "audit" | "keys" | "hub" | "hub/load" | "client-metrics" | "orgs";

/** How Monoid Hub rollout is controlled from the admin console. */
export type AdminHubMode = "off" | "allowlist" | "all";

/** Public ML-DSA-87 verification key exposed at `/.well-known/monoid-hub-keys` for Monoid Hub nodes. */
export interface HubPublicKeyEntry {
  kid: string;
  alg: "ML-DSA-87";
  use: "sig";
  public_key: string;
}

/** Monoid Hub configuration managed in the admin console (`GET /v1/admin/hub`). Never exposes the signing seed. */
export interface AdminHubConfig {
  url: string;
  mode: AdminHubMode;
  key_id: string;
  public_key: string;
  cloud_url: string;
  prev_key_id: string | null;
  prev_expires_at: number | null;
  enabled_workspaces: number;
  updated_at: number;
  updated_by: string;
}

/** Orthogonal least-privilege scopes for Admin API keys (`sfa_`). */
export type AdminKeyScope =
  | "read"
  | "feedback"
  | "users"
  | "users:block"
  | "workspaces:provision"
  | "workspaces:admin"
  | "infra"
  | "*";

/** An Admin API key listed in the console (never includes the secret or its hash). Times in seconds. */
export interface AdminKeyView {
  id: string;
  name: string;
  prefix: string;
  scopes: AdminKeyScope[];
  created_by: string;
  created_by_email: string;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
}

/**
 * A workspace's provisioning key (GET /v1/workspaces/{ws}/provision-keys): what a console holds to enroll the stations
 * of machines it makes for that workspace, with no one there to press Connect each time. The key itself is shown once,
 * when made; it is workspace-scoped and keeps working until revoked, expired, or the workspace is deleted. Times in seconds.
 */
export interface ProvisionKeyView {
  id: string;
  workspace: string;
  name: string;
  prefix: string;
  created_by: string;
  created_by_email?: string;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
}

/** What an operator of the console changed (GET /v1/admin/audit): who, what, of what. Times in seconds. */
export interface AdminAuditEntry {
  id: string;
  created_at: number;
  /** The operator's email, `admin-token` (scripts with ADMIN_TOKEN) or `feedback-monitor` (FEEDBACK_TOKEN). */
  actor: string;
  /** What was done (`user.beta`, `code.create`, `feedback.reply`, `relay.token`…). */
  action: string;
  /** What it was done to: an email, a workspace's name, a code, FB-<n>, a relay's name. */
  target: string;
  /** What else it said (`on`, `off`, a status, limits). */
  detail: string;
}

/** What a station's presence socket is told besides its state: a release is out (its feed, and its reporters' fixed
 * reports, read again); the models' catalog changed (read again); a workspace member's personal lock changed
 * (stateless wakeup hint: station fetches authoritative entries from Account DO via `person_lock.get`). */
export type StationEvent =
  | { type: "release" }
  | { type: "models"; etag: string }
  | { type: "person_lock"; sub: string };

// ── the operator's console (/v1/admin/*, the admin account only) ──────────

/**
 * How someone got in: the admin, a code, the admin's say (`granted`), an invitation, a member from before codes existed,
 * creating a workspace on the free plan, or three referrals counted (`referral`, the standard plan).
 */
export type Admission = "admin" | "code" | "granted" | "invitation" | "early" | "free" | "referral";
/** Which plan an account, or a workspace (its creator's), is on (directory.ts PLANS). */
export type PlanName = "free" | "standard" | "beta" | "admin";
export interface AdminUser extends UserView {
  created_at: number;
  /** When they last signed in or opened still.fail (its events socket); null before this was recorded. */
  last_seen: number | null;
  /** null: signed in but not let in yet (no workspace, no code, no invitation). */
  admission: Admission | null;
  workspaces: { id: string; name: string; role: Role }[];
  /** Let into the test channel (app.youdid.wtf). Missing from a cloud from before it. */
  beta?: boolean;
  /** Whether they are on the standard plan (create up to 5 workspaces of 5 people); `creator`: kept it by having made one (before the free plan). Missing from a cloud from before. */
  may_create?: boolean;
  /** Its plan, as what it makes is capped by (accountCaps): `beta` while let into the test channel, else may_create as
   * a plan. Missing from a cloud from before; creator is false from the free plan on. */
  plan?: PlanName;
  creator?: boolean;
  /** Blocked by the admin from the console. Missing from a cloud from before. */
  blocked?: boolean;
}
/** Rights the admin gave an email nobody has signed in with yet: the account it signs in with first has them. */
export interface AdminPending {
  email: string;
  beta: boolean;
  may_create: boolean;
  added_at: number;
}
export interface AdminWorkspace {
  org?: { id: string; name: string };
  id: string;
  name: string;
  created_at: number;
  created_by: UserView | null;
  /** Each with when they last came (missing from a cloud from before). */
  members: (MemberView & { last_seen?: number | null })[];
  stations: StationView[];
  invitations: (InvitationView & { inviter: string })[];
  /** How many people it may hold. Missing from a cloud from before. */
  seats?: number;
  /** How many full stations it may hold. Missing from older clouds. */
  station_seats?: number;
  /** How many tasks-only stations (rigs) it may hold. Missing from older clouds. */
  rig_seats?: number;
  /** Older clouds said this when the free plan had no station limit. */
  stations_unlimited?: true;
  /** Its creator's plan, or `enterprise`: limits of its own, the admin made it for a company. Missing from a cloud from before. */
  plan?: PlanName | "enterprise";
  /** Emails added that have not signed in yet (a company's owners, at first). Missing from a cloud from before. */
  added?: AddedView[];
  /** Whether the admin may put a station in it: made for a company, none of its owners signed in yet. */
  enrollable?: boolean;
  /** Its machines that only run tasks (each its member's), apart from its stations. None said with none. */
  rigs?: RigView[];
  /** Whether this workspace is on the Monoid Hub allowlist (admin console). */
  hub_enabled?: boolean;
  /** Transport routing mode for an org workspace (`"hub_only"` or `"hybrid"`); omitted for personal workspaces. */
  transport_mode?: WorkspaceTransportMode;
  /** Whether platform operators may make its provisioning keys without being its owners (until its owners turn it off). */
  operator_provision?: boolean;
  /** What the operator and its org turned off of its members' app, as kept; absent with nothing. */
  ui_config?: WorkspaceUiPolicy;
  l4es?: WorkspaceL4es;
  garden?: WorkspaceGarden;
}
/** A workspace whose kept lock chain ended in `moved` (`GET /v1/admin/locks`): no member, email or lock body said. */
export type AdminMovedWorkspace = {
  id: string;
  name: string;
  /** A machine of it seen within the last seven days (its `latest_seen`). */
  active7d: boolean;
  /** When a machine of it was last seen, null none ever. */
  latest_seen: number | null;
  members: number;
  /** Its machines: whole stations and rigs. */
  stations: number;
  /** The `moved` entry's own `at`, as its signer wrote it. */
  moved_at: number | null;
};
/** How many workspaces' kept locks end in each way (`GET /v1/admin/locks`), deleted workspaces left out. */
export type AdminLocksInventory = {
  now: number;
  /** Last entry neither `moved` nor `disable`: the lock on, coordinated linearly. */
  linear: number;
  moved: number;
  disabled: number;
  active7d_linear: number;
  active7d_moved: number;
  /** Up to 200 moved workspaces, most recently active first (latest_seen DESC, moved_at DESC, id ASC). */
  moved_workspaces: AdminMovedWorkspace[];
};
/** What a bug report is about (feedback.ts). */
export type FeedbackArea = "station" | "web" | "android" | "desktop" | "slack" | "cloud" | "unknown";
export type FeedbackStatus = "new" | "triaged" | "fixed" | "wontfix";
/** A bug report about still.fail itself, as the console lists it (/v1/admin/feedback). Times in seconds. */
export interface AdminFeedback {
  id: string;
  /** Counts up from 1: what the reporter was told (FB-<number>). */
  number: number;
  /** The host it came on: app.still.fail (stable) or the test channel's. */
  channel: "stable" | "beta";
  /** The station that sent it (its agent, for the person it works for), with its name and workspace, or null. */
  station: { id: string; name: string } | null;
  workspace: { id: string; name: string } | null;
  /** The signed-in account that sent it, or null. */
  account: { sub: string; email: string; name: string } | null;
  title: string;
  /** What happened, what was expected, how to get there: Markdown, as the agent wrote it and the person agreed to. */
  body: string;
  area: FeedbackArea;
  /** Who it is from, as the agent knew them (a name and where they said it). */
  reporter: string;
  /** What the station added: its version, runtime, the session and thread, trace ids. */
  context: Record<string, unknown> | null;
  logs: string | null;
  /** Whether it came with logs: the console's list says this and leaves `logs` out (a report's own page reads them). */
  has_logs?: boolean;
  status: FeedbackStatus;
  /** The version its fix came in (the changelog's `Fixes: FB-<n>`), and when its station told the reporter; null before. Missing from a cloud from before. */
  fixed_in?: number | null;
  told_at?: number | null;
  created_at: number;
  /** Moves with a status, a fix or a reply either way: what the feedback monitor watches. */
  updated_at: number;
  /** The replies on it, oldest first: the team's and the reporter's (feedback.ts). Missing from a cloud from before. */
  replies?: FeedbackReply[];
}

/** A reply on a bug report: the team's (the console's admin, or the feedback monitor), or its reporter's agent's. */
export interface FeedbackReply {
  id: string;
  from: "team" | "reporter";
  /** The admin's email or `feedback-monitor`; of the reporter's side, `session:<key>` (its agent, feedback_reply) or `account:<sub>` (a person, in the app). */
  by: string;
  text: string;
  created_at: number;
  /** A team's reply: whether a device of the chat's workspace has it yet (it is shown there, never given to an agent). null: the reporter's. */
  delivery: "pending" | "delivered" | null;
  delivered_at: number | null;
}

/**
 * A bug report sent from a chat of a workspace that the team replied on, as its members' apps show it in that chat
 * (GET /v1/workspaces/<id>/feedback): which chat (its station and session), and the replies of both sides.
 */
export interface WorkspaceFeedback {
  id: string;
  number: number;
  title: string;
  station: string;
  session: string;
  thread: string | null;
  /** Oldest first. `name`: the person's, for a person's reply; the team's and an agent's say none. */
  replies: { id: string; from: "team" | "person" | "agent"; name: string; text: string; created_at: number }[];
}

export interface InviteCodeView {
  code: string;
  note: string;
  /** Whoever redeems it is let into the test channel too. Missing from a cloud from before. */
  beta?: boolean;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
  used_at: number | null;
  used_by: UserView | null;
  /** The workspace it created (null once that was deleted). */
  workspace: { id: string; name: string } | null;
}

// ── enterprise orgs (directory/orgs.ts, directory/org-iam.ts) ───────────────

/** A role of an org's control plane as consoles from before RFD v4 read it (`/grants`, `roles`): an owner, an admin of
 * any kind, an auditor. None of them lets anyone into a workspace of it. */
export type OrgControlRole = "owner" | "admin" | "auditor";
/** A permission of an org's control plane (RFD v4.1 §1.1, directory/org-iam.ts `PERM_SCOPES`). */
export type OrgPerm = "org.settings.write" | "audit.read" | "roles.manage" | "bindings.manage" | "people.manage" | "workspaces.manage" | "infra.manage";
/** What the caller may do in an org: over the whole org, and over each team's subtree a binding names (by team id). */
export interface OrgPermissions {
  owner: boolean;
  org: OrgPerm[];
  teams: Record<string, OrgPerm[]>;
  /** When what it holds for a while ends (seconds), the latest binding over each scope: what it gives ends no later
   * (directory/org-iam.ts `maxExpiry`). A permission held for good is not named. */
  expiries?: { org: Partial<Record<OrgPerm, number>>; teams: Record<string, Partial<Record<OrgPerm, number>>> };
}
export type OrgStatus = "active" | "suspended";
/** An org's say on guests or external sharing: none, each workspace's own (its override), or all. */
export type OrgPolicyMode = "deny" | "by_workspace" | "allow";
/** How a compute pool's machines keep the workspaces they serve apart: only a sandboxed pool takes a vault's secrets. */
export type OrgIsolation = "sandboxed" | "shared_os";
/** An org's station: one running agents for one workspace, or a compute node of one pool. */
export type OrgStationMode = "agent" | "compute";

export interface OrgQuota { seats: number; workspaces: number; stations: number; rigs: number }

export interface OrgPolicy {
  allow_member_create_ws: boolean;
  allow_byod_station: boolean;
  guests_policy: OrgPolicyMode;
  xshare_policy: OrgPolicyMode;
}

export type OrgProvisionTarget = {
  org: string; org_name: string; mode: OrgStationMode;
  workspace: string | null; workspace_name: string | null;
  pool: string | null; pool_name: string | null;
};

export interface OrgView extends OrgPolicy {
  platform_access_until?: number;
  id: string;
  name: string;
  status: OrgStatus;
  max: OrgQuota;
  used: OrgQuota;
  created_by: string;
  created_at: number;
  /** The caller's own control roles (absent for the operator's console). */
  roles?: OrgControlRole[];
  /** What the caller may do (absent for the operator's console). */
  my_permissions?: OrgPermissions;
}

/** An org as one of its members lists it: their control roles in it (none for a member alone). */
export interface OrgSummary { id: string; name: string; status: OrgStatus; roles: OrgControlRole[] }

export interface OrgTeamView {
  id: string;
  parent_id: string | null;
  path: string;
  depth: number;
  name: string;
  manager_sub: string | null;
  created_at: number;
  members: number;
  /** The bindings in force deleting it takes with it (on it, or over its subtree), whoever reads: a count alone. */
  bindings?: number;
  /** In a list read: the reader's own accounts (but a suspended one) that putting into it the cloud would refuse, it
   * opening a workspace the reader does not manage (`#guardSelf`), so a console says so before asking; never which
   * workspace or whose rule. */
  self_blocked_subs?: string[];
  /** In a list read: the parents it may not be moved under, its subtree holding one of the reader's active accounts
   * that the move would let into a workspace the reader does not manage (`#guardSelf`). */
  self_move_blocked?: string[];
}

export interface OrgGrantView {
  id: string;
  principal_type: "user" | "team";
  principal_id: string;
  role: OrgControlRole;
  scope_type: "org" | "team";
  scope_id: string;
  granted_by: string;
  created_at: number;
}

/** A role of an org: a built-in one (`builtin`), or one it made of control-plane permissions. */
export interface OrgRoleView {
  id: string;
  name: string;
  description: string;
  kind: "control" | "workspace";
  builtin: boolean;
  scope_kinds: ("org" | "team" | "workspace")[];
  permissions: OrgPerm[];
  created_by: string | null;
  created_at: number | null;
}

/** A role given to a person or a team over the org, a team's subtree or one workspace (`ws_admin`, `ws_member`). */
export interface OrgBindingView {
  id: string;
  principal_type: "user" | "team";
  principal_id: string;
  role_id: string;
  scope_type: "org" | "team" | "workspace";
  scope_id: string;
  granted_by: string;
  reason: string;
  created_at: number;
  expires_at: number | null;
}

export interface OrgAccessRuleView {
  id: string;
  workspace: string;
  principal_type: "user" | "team";
  principal_id: string;
  role: "admin" | "member";
  granted_by: string;
  reason: string;
  created_at: number;
  expires_at: number | null;
}

export interface OrgWorkspaceView {
  id: string;
  name: string;
  created_at: number;
  team_id: string | null;
  /** Those its access rules let in. */
  members: number;
  /** Those let in as guests (not of the org). */
  guests: number;
  stations: number;
  rigs: number;
  max_members: number | null;
  max_stations: number | null;
  hub_enabled: boolean;
  transport_mode?: WorkspaceTransportMode;
  allow_guests_override: boolean | null;
  allow_external_xshare_override: boolean | null;
  /** Its one agent station, if any. */
  agent_station: string | null;
  agent_stations: string[];
  unclaimed_stations: Pick<StationView, "id" | "name" | "last_seen" | "version">[];
  /** The compute pools serving it. */
  pools: { id: string; allow_vault_inject: boolean }[];
  /** What of its members' app is turned off, as kept (`WorkspaceUiPolicy`); null with nothing. */
  ui_config: WorkspaceUiPolicy | null;
}

export interface OrgMemberView {
  sub: string | null;
  email: string;
  name: string;
  status: OrgStatus | "pending";
  added_by: string;
  added_at: number;
  /** The teams they are of (an email waiting, the teams it joins as it first signs in). */
  teams: string[];
  /** The control role an email waiting takes up as it first signs in (`initial_role_id` as before RFD v4). */
  control_role?: OrgControlRole;
  /** The role an email waiting is bound to as it first signs in: an owner's alone, the operator's to give. */
  initial_role_id?: "owner";
  /** The org's workspaces they are in, and how. */
  workspaces: { id: string; role: Role }[];
  /** The bindings in force naming them, whoever reads (offboarding takes them): a count alone, none for an email. */
  direct_bindings?: number;
}

export interface OrgPoolView {
  id: string;
  name: string;
  description: string;
  team_id: string | null;
  isolation_mode: OrgIsolation;
  created_at: number;
  stations: string[];
  workspaces: { workspace: string; allow_vault_inject: boolean; granted_by: string; created_at: number }[];
}

export interface OrgStationView {
  id: string;
  name: string;
  mode: OrgStationMode;
  workspace_id: string | null;
  pool_id: string | null;
  /** Whether the machine says it runs one way (`x-stillfail-caps: org-oneway`): a compute node serves only then. */
  org_capable: boolean;
  enrolled_at: number;
  enrolled_by: string;
  last_seen: number | null;
  version: string | null;
}

export interface OrgProvisionKeyView {
  id: string;
  org: string;
  name: string;
  prefix: string;
  mode: OrgStationMode;
  workspace_id: string | null;
  pool_id: string | null;
  created_by: string;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
}

/** Who a workspace's rules let in now, each with the rules that do and the teams between (GET /v1/orgs/:org/access). */
export interface OrgAccessReview {
  workspace: string;
  members: {
    sub: string;
    email: string;
    name: string;
    role: "admin" | "member";
    /** When the last rule letting them in ends; null where one never does. */
    expires_at: number | null;
    sources: { rule: string; principal_type: "user" | "team"; role: "admin" | "member"; expires_at: number | null; teams: { id: string; name: string }[] }[];
  }[];
  guests: { sub: string; email: string; name: string }[];
}

/** One row of an org's audit log (org-audit.ts). `detail` is a JSON object as text. */
export interface OrgAuditEvent {
  id: string;
  created_at: number;
  actor_sub: string;
  actor_email: string;
  action: string;
  target_kind: string;
  target_id: string;
  target_label: string;
  detail: string;
}
