import { ulid } from "ulid";
import { isAdmin, normalizeCode } from "../admin";
import { clock, nowSeconds, type EmailProof, type Identity } from "../auth";
import { publicOrigins } from "../compat";
import { allRelayUrls, MAX_RELAYS, parseRelays, relays, sameUrl, WAY_KINDS, waysOf } from "../relays";
import type { AccountEvent, AddedView, InvitationView, MeView, MemberView, Role, ViewTold, WorkspaceOrgRef, WorkspaceSummary, WorkspaceUiConfig, WorkspaceUiPolicy, WorkspaceView } from "../types";
import { managedGuard, managedViews, readWorkspaceL4es } from "./l4es";
import { readWorkspaceGarden } from "./garden";
import { activeProvisionKeys } from "./stations";
import type { DirectoryDb, DirectoryHost } from "./db";
import { capsOf, standardOf, workspaceCapsOf } from "./caps";
import { referralSteps } from "./referrals";
import { DirectoryError, LIST, MANAGERS, PLANS, ROLES, SHOWN_PICTURE, cleanEmoji, cleanIcon, cleanName, cleanPicture, fail, marks, offOf, viewTold, type AccountCaps, type AlikeView, type ChangedView, type Row, type UiReader, type WorkspaceCaps, namesTeams, parseUiPolicy, policyOfView, resolveUiConfig } from "./types";

// ── workspaces, accounts, sign-in, and view diffs ───────────────────────

export class DirectoryWorkspaces {
  #db: DirectoryDb;
  #host: DirectoryHost;

  constructor(db: DirectoryDb, host: DirectoryHost) {
    this.#db = db;
    this.#host = host;
  }

  /**
   * A workspace changed: its members (and `also`) are told, with `workspaces`
   * too when what their lists show changed (a name, a role, a count).
   */
  changed(workspace: string, list: boolean, also: Iterable<string> = [], only: "lock" | "requests" | null = null, stations: "all" | "full" | "none" = "all", membershipsChanged = false): ChangedView | null {
    if (stations !== "none") {
      const targets = stations === "full" ? this.#db.fullStationsIn(workspace) : this.#db.stationsIn(workspace);
      for (const station of targets) this.#host.sendState(station);
    }
    // (its lock moving on, or its requests to be let in, are nothing the console lists)
    if (only === null) this.#host.adminChanged("workspaces");
    if (only !== null) {
      const said = only === "lock" ? { lock: { head: this.#host.lockHead(workspace), locked: this.#host.locked(workspace) } } : { requests: true as const };
      this.#host.tell([...this.#db.members(workspace), ...also], { type: "workspace", id: workspace, ...said });
      return null;
    }
    // Each member is told what changed of the view and of their entry of the list (`#told`), so their devices read
    // neither again: every device of every member read both whole at each change (the locks' end to end, 2026-11-15:
    // of an account's 187 requests in a minute, 49 `/v1/me` and 61 the view). Those whose role changed, or who were not
    // members before, get the view whole as before (what they see of it changed beyond what the others are told), and
    // whoever else is told (`also`: taken out, or invited) the list read again.
    // When `membershipsChanged` is set, managers receive a plain `{ type: "workspace", id }` refresh hint so they read
    // live `station_memberships` with a fresh GET rather than ever pushing peer owners over WebSocket frames.
    // (who is told never hangs on what is told: the members as the Directory has them, whatever `#told` comes to)
    const subs = this.#db.members(workspace);
    const plain: AccountEvent = { type: "workspace", id: workspace };
    const groups = new Map<string, { subs: string[]; events: AccountEvent[] }>();
    let kept: ChangedView | null = null;
    try {
      const told = this.#told(workspace, membershipsChanged);
      kept = told ? { now: told.now, rev: told.rev[1] } : null;
      const roles = new Map((told?.now.members ?? []).map((m) => [m.sub, m.role]));
      const before = new Map((told?.before?.members ?? []).map((m) => [m.sub, m.role]));
      // What the workspace's policy turns off, for each as they are now, before and after: by role alone, but where it
      // names departments (their people read in two reads, whatever their number) or accounts.
      const policies = told ? [policyOfView(told.before), policyOfView(told.now)] as const : [null, null] as const;
      const teams = told?.now.org && (namesTeams(policies[0]) || namesTeams(policies[1])) ? this.#db.enterprise.memberTeams(workspace, told.now.org.id) : null;
      const readerOf = (sub: string, manager: boolean): UiReader => ({ manager, sub, teamPaths: teams?.paths.get(sub) ?? [], teamPathById: teams?.byId ?? new Map() });
      const into = (key: string, sub: string, events: () => AccountEvent[]) => {
        let group = groups.get(key);
        if (!group) groups.set(key, (group = { subs: [], events: events() }));
        group.subs.push(sub);
      };
      for (const sub of subs) {
        const role = roles.get(sub);
        if (role === undefined || !told) {
          into("plain", sub, () => [...(list ? [LIST] : []), plain]);
          continue;
        }
        const same = told.before !== null && before.get(sub) === role;
        const manager = MANAGERS.includes(role);
        const patch = same && !(membershipsChanged && manager);
        const reader = readerOf(sub, manager);
        // (each as an org's workspace or not as it was and is: one taken into an org is told its defaults at once)
        const ui = { prev: resolveUiConfig(policies[0], { ...reader, org: Boolean(told.before?.org) }), next: resolveUiConfig(policies[1], { ...reader, org: Boolean(told.now.org) }) };
        into(`${role}|${patch}|${JSON.stringify(ui.prev)}|${JSON.stringify(ui.next)}`, sub, () => [...(list ? [{ type: "workspaces", entry: told.entry(role, ui.next) } as AccountEvent] : []), patch ? { type: "workspace", id: workspace, rev: told.rev, ...told.change(manager, ui) } : plain]);
      }
    } catch (error) {
      // What tells a change never fails the request it follows (2026-11-15: a first version answered 500 to an
      // invitation already made): the view as last told let go of and begun again from now, at a version above any
      // before, and every member told plainly, as before there were versions.
      console.warn(`told: ${workspace}'s view as last told not read (${error instanceof Error ? error.message : String(error)}); its members told plainly, told anew from now`);
      groups.clear();
      groups.set("plain", { subs, events: [...(list ? [LIST] : []), plain] });
      kept = this.#toldAnew(workspace);
    }
    const others = [...new Set(also)].filter((sub) => !subs.includes(sub));
    if (others.length > 0) groups.set("others", { subs: others, events: [...(list ? [LIST] : []), plain] });
    for (const { subs: targetSubs, events } of groups.values()) this.#host.tell(targetSubs, ...events);
    return kept;
  }

  /** A workspace's view as last told let go of, and kept again as it is now at a version above the one let go of and
   * this second's thousandths (`#told`); where even that fails, none kept, the next change beginning it. */
  #toldAnew(workspace: string): ChangedView | null {
    try {
      const was = this.#db.one("SELECT rev FROM told WHERE workspace = ?", workspace);
      this.#db.run("DELETE FROM told WHERE workspace = ?", workspace);
      const now = this.#alike(workspace);
      if (!now) return null;
      const rev = Math.max(nowSeconds() * 1000, typeof was?.rev === "number" ? was.rev + 1 : 0);
      this.#db.run("INSERT INTO told (workspace, rev, view) VALUES (?, ?, ?)", workspace, rev, JSON.stringify(now));
      return { now, rev };
    } catch (error) {
      console.warn(`told: ${workspace}'s view not kept anew (${error instanceof Error ? error.message : String(error)})`);
      return null;
    }
  }

  /** Tells managers of other workspaces sharing any station with `workspace` to refresh their `station_memberships` via a fresh GET. */
  notifyStationPeers(workspace: string, skip: Iterable<string> = []): void {
    const skipped = new Set(skip);
    for (const other of this.#db.peerWorkspaces(workspace)) {
      if (!skipped.has(other)) this.changed(other, false, [], null, "none", true);
    }
  }

  /** What a workspace's view says alike to every member: `#view` but the viewer's role, lock requests, and
   * `station_memberships` (which is computed live on GET alone), the managers' parts (invitations, added) of it,
   * `rigs` with none too. */
  #alike(id: string, includeManager = true): AlikeView | null {
    return this.#alikeOf(id, includeManager)?.view ?? null;
  }

  /** `#alike`, with the workspace's `hub_enabled` and `transport_mode` of the same read of its row (`#told`'s). */
  #alikeOf(id: string, includeManager = true): { view: AlikeView; hubEnabled: unknown; transportMode: "hub_only" | null; org?: WorkspaceOrgRef } | null {
    const w = this.#db.one(`SELECT w.id, w.name, w.created_at, w.relays, w.ways_off, w.emoji, w.icon, w.hub_enabled, w.transport_mode, w.operator_provision, w.ui_config FROM workspaces w WHERE w.id = ?`, id);
    if (!w) return null;
    const org = this.#db.enterprise.workspaceOrgRef(id);
    return { view: this.#alikeFrom(id, w, includeManager, org), hubEnabled: w.hub_enabled ?? null, transportMode: w.transport_mode === "hub_only" ? "hub_only" : null, ...(org ? { org } : {}) };
  }

  #alikeFrom(id: string, w: Row, includeManager: boolean, org: WorkspaceOrgRef | null): AlikeView {
    const members = this.#db.rows(`
      SELECT m.sub, COALESCE(u.email, '') AS email, COALESCE(u.name, '') AS name, COALESCE(${SHOWN_PICTURE}, '') AS picture, m.role, m.added_at${org ? ", m.source" : ""}
      FROM members m LEFT JOIN users u ON u.sub = m.sub WHERE m.workspace = ? ORDER BY m.added_at`, id)
      // (`source` in an org's workspace alone: a workspace of no org says what it always did)
      .map(({ source, ...m }) => (org ? { ...m, source: source === "iam" ? "iam" : "guest" } : m)) as unknown as MemberView[];
    const stations = this.#db.stationViews(id).map(({ workspace: _, ...station }) => station);
    const invitations = includeManager ? (this.#db.rows("SELECT id, role, email, created_by, expires_at FROM invitations WHERE workspace = ? AND expires_at > ? ORDER BY expires_at", id, nowSeconds()) as unknown as InvitationView[]) : [];
    const added = includeManager ? (this.#db.rows("SELECT email, role, added_by, added_at FROM added WHERE workspace = ? ORDER BY added_at", id) as unknown as AddedView[]) : [];
    const ownRelays = parseRelays(w.relays);
    const waysOff = parseRelays(w.ways_off);
    const l4es = includeManager ? readWorkspaceL4es(this.#db, id) : null;
    const garden = readWorkspaceGarden(this.#db, id);
    const managed = managedViews(this.#db, id);
    const provisionKeys = includeManager ? activeProvisionKeys(this.#db, id) : [];
    const hubUrl = this.#host.hubUrlFor(w.hub_enabled);
    const transportMode = org && hubUrl && w.transport_mode === "hub_only" ? ("hub_only" as const) : undefined;
    return { id, name: w.name as string, ...(l4es ? { l4es } : {}), ...(garden ? { garden } : {}), ...(managed.length > 0 ? { managed } : {}), ...(provisionKeys.length > 0 ? { provision_keys: provisionKeys } : {}), ...(includeManager && w.operator_provision === 1 ? { operator_provision: true as const } : {}), ...marks(w.emoji, w.icon), created_at: w.created_at as number, members, stations, ...(org ? { org } : {}), ...(transportMode ? { transport_mode: transportMode } : {}), ...policyField(w.ui_config), rigs: org ? [...this.#db.rigViews(id), ...this.#db.enterprise.orgOnewayRigViews(id)] : this.#db.rigViews(id), invitations, added, relays: ownRelays, ...(waysOff.length > 0 ? { ways_off: waysOff } : {}), ways: waysOf(this.#db.relays(this.#host.meshRelays()), ownRelays, waysOff), lock: this.#host.lockHead(id), ...(this.#host.locked(id) ? { locked: true } : {}) };
  }

  /**
   * A workspace's view as it is now against the one last told (kept in `told`, with its version): the versions before
   * and after (one more where anything changed or `bump` marks a `station_memberships` change), what changed for a
   * manager and for anyone else, and a member's entry of their list by their role. Nothing kept yet (a workspace not
   * changed since, or moved in): what is now is kept, at a version above any before (this second's thousandths), and
   * `before` is null.
   */
  #told(workspace: string, bump = false): { before: AlikeView | null; now: AlikeView; rev: [number, number]; change: (manager: boolean, ui: { prev: WorkspaceUiConfig | null; next: WorkspaceUiConfig | null }) => ViewTold; entry: (role: Role, ui: WorkspaceUiConfig | null) => WorkspaceSummary } | null {
    const alike = this.#alikeOf(workspace);
    if (!alike) return null;
    const now = alike.view;
    const kept = this.#db.one("SELECT rev, view FROM told WHERE workspace = ?", workspace);
    const before = kept ? (JSON.parse(kept.view as string) as AlikeView) : null;
    const text = JSON.stringify(now);
    const was = kept ? (kept.rev as number) : nowSeconds() * 1000;
    const moved = !kept || kept.view !== text || bump;
    const rev: [number, number] = [was, kept && moved ? was + 1 : was];
    if (moved) this.#db.run("INSERT INTO told (workspace, rev, view) VALUES (?, ?, ?) ON CONFLICT (workspace) DO UPDATE SET rev = excluded.rev, view = excluded.view", workspace, rev[1], text);
    const { members, stations, rigs, ...rest } = now;
    const hubUrl = this.#host.hubUrlFor(alike.hubEnabled);
    return {
      before,
      now,
      rev,
      change: (manager, ui) => (before === null ? {} : viewTold(before, now, manager, ui)),
      entry: (role, ui) => ({ id: now.id, ...(alike.org ? { org: alike.org } : {}), name: now.name, ...marks(rest.emoji, rest.icon), role, created_at: now.created_at, stations: stations.length, rigs: rigs.length, members: members.length, rev: rev[1], relays: now.relays, ...(now.ways_off ? { ways_off: now.ways_off } : {}), ...(hubUrl ? { hub_url: hubUrl } : {}), ...(now.transport_mode ? { transport_mode: now.transport_mode } : {}), ...(now.garden ? { garden: now.garden } : {}), ...(ui ? { ui_config: ui } : {}) }) as WorkspaceSummary,
    };
  }

  /**
   * The account a sign-in that proved it holds `email` (Google's, or a code sent to it: login.ts) is, with the name and
   * picture it has: the one `sub` already is, else the first signed in with that email, so whoever signed up one way and
   * signs in the other is the same account, with its workspaces; null for a new one. App Store review's (`pw-`,
   * password.ts) is nobody's but its own, and an unlinked Apple account (`apple_`) never shadows ADMIN_EMAIL's Google account.
   */
  accountFor(sub: string, email: string): { sub: string; name: string; picture: string } | null {
    const row = this.#db.one("SELECT sub, name, picture FROM users WHERE sub = ?", sub) ?? this.#accountByEmail(email);
    return row ? { sub: row.sub as string, name: row.name as string, picture: row.picture as string } : null;
  }

  /** Read-only profile and blocked state for scoped identity assertions (never includes email or mutates rows). */
  identityProfile(sub: string): { blocked: boolean; name: string; picture: string } | null {
    const row = this.#db.one(`SELECT blocked, name, ${SHOWN_PICTURE} AS picture FROM users WHERE sub = ?`, sub);
    if (!row) return null;
    return { blocked: Boolean(row.blocked), name: String(row.name ?? ""), picture: String(row.picture ?? "") };
  }

  /**
   * Atomically looks up or inserts a minimal `users` row for a scoped identity sign-in (e.g. monoid.link) without
   * calling `upsertUser`, running enterprise sign-in hooks, joining added workspaces, or claiming pending rights.
   */
  ensureIdentityUser(identity: Identity, opts: { matchEmail: boolean }): { sub: string; name: string; picture: string; blocked: boolean } {
    return this.#db.ctx.storage.transactionSync(() => {
      const bySub = this.#db.one(`SELECT sub, name, ${SHOWN_PICTURE} AS picture, blocked FROM users WHERE sub = ?`, identity.sub);
      if (bySub) {
        return {
          sub: String(bySub.sub),
          name: String(bySub.name ?? ""),
          picture: String(bySub.picture ?? ""),
          blocked: Boolean(bySub.blocked),
        };
      }
      if (opts.matchEmail) {
        const matched = this.#accountByEmail(identity.email);
        if (matched) {
          const row = this.#db.one(`SELECT sub, name, ${SHOWN_PICTURE} AS picture, blocked FROM users WHERE sub = ?`, String(matched.sub));
          if (row) {
            return {
              sub: String(row.sub),
              name: String(row.name ?? ""),
              picture: String(row.picture ?? ""),
              blocked: Boolean(row.blocked),
            };
          }
        }
      }
      const now = nowSeconds();
      this.#db.run(
        "INSERT INTO users (sub, email, email_lower, name, picture, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)",
        identity.sub,
        identity.email,
        identity.email.toLowerCase(),
        identity.name,
        identity.picture,
        now,
        now,
      );
      return { sub: identity.sub, name: identity.name, picture: identity.picture, blocked: false };
    });
  }

  #accountByEmail(email: string) {
    this.#db.lowerEmails();
    return this.#db.one(
      `SELECT sub, name, picture FROM users WHERE email_lower = ? AND sub NOT LIKE 'pw-%'${isAdmin(this.#db.env, email) ? " AND sub NOT LIKE 'apple_%'" : ""} ORDER BY created_at, rowid LIMIT 1`,
      email.toLowerCase(),
    );
  }

  federatedAccount(issuer: string, externalSub: string, email: string, fallback: string) {
    return this.#db.ctx.storage.transactionSync(() => {
      const link = this.#db.one("SELECT u.sub, u.name, u.picture FROM federated_identities f LEFT JOIN users u ON u.sub = f.user_sub WHERE issuer = ? AND external_sub = ?", issuer, externalSub);
      const now = nowSeconds();
      if (link?.sub) {
        this.#db.run("UPDATE federated_identities SET email = ?, updated_at = ? WHERE issuer = ? AND external_sub = ?", email, now, issuer, externalSub);
        return { status: "linked" as const, sub: String(link.sub), name: String(link.name), picture: String(link.picture) };
      }
      if (link) this.#db.run("DELETE FROM federated_identities WHERE issuer = ? AND external_sub = ?", issuer, externalSub);
      const existing = this.#accountByEmail(email);
      let sub: string;
      if (existing) {
        sub = String(existing.sub);
        if (this.#db.one("SELECT 1 FROM federated_identities WHERE issuer = ? AND user_sub = ? LIMIT 1", issuer, sub)) throw new Error("afk_email_already_linked");
      } else {
        const occupied = (candidate: string) => this.#db.one("SELECT sub FROM users WHERE sub = ? UNION ALL SELECT user_sub FROM federated_identities WHERE user_sub = ? LIMIT 1", candidate, candidate);
        const direct = /^usr_[A-Za-z0-9_-]{1,120}$/.test(externalSub) && !occupied(externalSub);
        sub = direct ? externalSub : fallback;
        if (!direct && occupied(sub)) throw new Error("afk_subject_in_use");
      }
      this.#db.run("INSERT INTO federated_identities (issuer, external_sub, user_sub, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", issuer, externalSub, sub, email, now, now);
      return existing ? { status: "linked" as const, sub, name: String(existing.name), picture: String(existing.picture) } : { status: "new" as const, sub };
    });
  }

  /**
   * Resolves a verified Sign in with Apple identity:
   * - `linked`: `appleSub` is already linked to a live user row in `apple_identities`.
   * - `conflict`: `appleSub` is new, but an existing non-`pw-` user already holds `email` (caller must require email OTP before linking).
   * - `new`: no existing link or matching email; safe to create a new `apple_` account.
   */
  appleAccount(
    appleSub: string,
    email: string,
  ): { status: "linked" | "conflict"; account: { sub: string; email: string; name: string; picture: string } } | { status: "new" } {
    const linked = this.#db.one("SELECT user_sub FROM apple_identities WHERE apple_sub = ?", appleSub);
    if (linked) {
      const user = this.#db.one("SELECT sub, email, name, picture FROM users WHERE sub = ?", linked.user_sub as string);
      if (user) {
        return {
          status: "linked",
          account: { sub: user.sub as string, email: user.email as string, name: user.name as string, picture: user.picture as string },
        };
      }
      // Stale link after user deletion: clean up and fall through.
      this.#db.run("DELETE FROM apple_identities WHERE apple_sub = ?", appleSub);
    }
    this.#db.lowerEmails();
    const existing = this.#db.one(
      "SELECT sub, email, name, picture FROM users WHERE email_lower = ? AND sub NOT LIKE 'pw-%' ORDER BY created_at, rowid LIMIT 1",
      email.toLowerCase(),
    );
    if (existing) {
      return {
        status: "conflict",
        account: { sub: existing.sub as string, email: existing.email as string, name: existing.name as string, picture: existing.picture as string },
      };
    }
    return { status: "new" };
  }

  /** Records or updates the link from an Apple `sub` to an account `sub`, keeping any previously stored refresh token when a new one is absent. */
  linkApple(appleSub: string, userSub: string, email: string, refreshToken: string | null): void {
    const now = nowSeconds();
    this.#db.run(
      `INSERT INTO apple_identities (apple_sub, user_sub, email, refresh_token, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (apple_sub) DO UPDATE SET
         user_sub = excluded.user_sub,
         email = excluded.email,
         refresh_token = COALESCE(excluded.refresh_token, apple_identities.refresh_token),
         updated_at = excluded.updated_at`,
      appleSub,
      userSub,
      email.toLowerCase(),
      refreshToken,
      now,
      now,
    );
  }

  upsertUser(identity: Identity, proof?: EmailProof): void {
    const old = this.#db.one("SELECT email, name, picture FROM users WHERE sub = ?", identity.sub);
    const nextName = identity.name || ((old?.name as string | undefined) ?? "");
    const nextPicture = identity.picture || ((old?.picture as string | undefined) ?? "");
    this.#db.run(
      `INSERT INTO users (sub, email, email_lower, name, picture, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (sub) DO UPDATE SET
         email = excluded.email,
         email_lower = excluded.email_lower,
         name = CASE WHEN excluded.name != '' THEN excluded.name ELSE users.name END,
         picture = CASE WHEN excluded.picture != '' THEN excluded.picture ELSE users.picture END,
         last_seen = excluded.last_seen`,
      identity.sub, identity.email, identity.email.toLowerCase(), identity.name, identity.picture, nowSeconds(), nowSeconds(),
    );
    const validProof = proof === "code" || proof === "google_workspace" ? proof : undefined;
    this.#db.enterprise.onUserSignIn(identity.sub, identity.email, validProof);
    this.#joinAdded(identity.sub, identity.email);
    this.#takePending(identity.sub, identity.email);
    if (!old || old.email !== identity.email || old.name !== nextName || old.picture !== nextPicture) this.#host.adminChanged("users");
    if (!old || (old.email === identity.email && old.name === nextName && old.picture === nextPicture)) return;
    // Members lists show them; invitations they sent show their name; a new email has other invitations.
    const identityChanged = old.email !== identity.email || old.name !== nextName;
    for (const row of this.#db.rows("SELECT workspace, role FROM members WHERE sub = ?", identity.sub)) {
      const ws = row.workspace as string;
      if (old.email !== identity.email) this.#host.forgetMailRetry(ws, old.email as string);
      const ownerChanged = row.role === "owner" && identityChanged;
      this.changed(ws, false, [], null, identityChanged ? "all" : "none", ownerChanged && this.#db.peerWorkspaces(ws).length > 0);
      if (ownerChanged) this.notifyStationPeers(ws);
    }
    const invited = this.#db.rows("SELECT i.email FROM invitations i WHERE i.created_by = ? AND i.expires_at > ?", identity.sub, nowSeconds()).flatMap((r) => this.#db.byEmail(r.email as string));
    this.#host.tell([...invited, ...(old.email === identity.email ? [] : [identity.sub])], LIST);
  }

  /**
   * The picture the account put up for itself (kept here: api.ts puts one sent in the bucket), shown instead of its
   * sign-in's wherever that was (`/v1/me`, members lists, the console); signing in again leaves it, as upsertUser
   * changes only the sign-in's. null takes it away, the sign-in's shown again. Its own devices and its workspaces'
   * members hear of it.
   */
  setOwnPicture(sub: string, picture: unknown): { picture: string } {
    const own = picture === null ? null : cleanPicture(picture, publicOrigins(this.#db.env)) ?? fail(400, "invalid_icon");
    this.#db.run("UPDATE users SET own_picture = ? WHERE sub = ?", own, sub);
    for (const row of this.#db.rows("SELECT workspace FROM members WHERE sub = ?", sub)) this.changed(row.workspace as string, false, [], null, "none");
    this.#host.tell([sub], LIST);
    return { picture: own ?? (this.#db.one("SELECT picture FROM users WHERE sub = ?", sub)?.picture as string | undefined) ?? "" };
  }

  #canJoin(workspace: string, emails: string[], subs: string[], role?: Role): boolean {
    try {
      this.#db.enterprise.checkAdmits(workspace, emails, subs, role);
      return true;
    } catch (error) {
      if (error instanceof DirectoryError) return false;
      throw error;
    }
  }

  #canChangeRole(workspace: string, sub: string, role: Role): boolean {
    try {
      this.#db.enterprise.checkMemberRoleChange(workspace, sub, role);
      return true;
    } catch (error) {
      if (error instanceof DirectoryError) return false;
      throw error;
    }
  }

  /** An account whose email was added to workspaces: a member of each from now on. */
  #joinAdded(sub: string, email: string): void {
    const address = email.toLowerCase();
    const rows = this.#db.rows("SELECT workspace, role FROM added WHERE email = ?", address).flatMap((row) => {
      const ws = row.workspace as string;
      const signed = this.#host.lockMembers(ws);
      // Under a linear lock, align first join with the signed lock role so stale `added.role` cannot diverge.
      const memberRole: Role = signed === null
        ? (row.role as Role)
        : (signed.get(sub) ?? signed.get(`pending:${address}`) ?? "member");
      return this.#canJoin(ws, [], [sub], memberRole) ? [{ workspace: ws, memberRole }] : [];
    });
    if (rows.length === 0) return;
    const newlyJoined: string[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      for (const { workspace: ws, memberRole } of rows) {
        if (!this.#db.one("SELECT 1 AS x FROM members WHERE workspace = ? AND sub = ?", ws, sub)) newlyJoined.push(ws);
        this.#db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, ?, ?) ON CONFLICT (workspace, sub) DO NOTHING", ws, sub, memberRole, nowSeconds());
      }
      for (const { workspace } of rows) this.#db.run("DELETE FROM added WHERE workspace = ? AND email = ?", workspace, address);
      this.#db.run("UPDATE users SET admitted = 'invitation' WHERE sub = ? AND admitted IS NULL", sub);
    });
    for (const { workspace: ws, memberRole } of rows) {
      const ownerJoined = memberRole === "owner";
      this.changed(ws, true, [], null, "all", ownerJoined && this.#db.peerWorkspaces(ws).length > 0);
      if (ownerJoined) this.notifyStationPeers(ws);
    }
    for (const ws of newlyJoined) this.#host.wakePersonLocks(this.#db.stationsIn(ws), [sub]);
  }

  /**
   * A self-hosted cloud's workspace that whoever its OpenID provider (OIDC_ISSUER) signs in joins as a member, or no
   * longer does (selfhost/setup.ts `open_to_sign_in`): a machine's cloud whose provider lets in only its organization's
   * people (monoid's console) lets each of them in, not only the first to sign in. Those already in stay.
   */
  openToSignIn(workspace: string, open: boolean): void {
    this.#db.run("UPDATE workspaces SET sign_in_joins = ? WHERE id = ?", open ? 1 : null, workspace);
  }

  /**
   * Someone the cloud's OpenID provider has just vouched for (login.ts, before their session is made), in each
   * workspace open to its sign-in (openToSignIn), with `role`, the one the provider gives them (OIDC_ROLE_CLAIM; null:
   * it gives none). Not yet in it: added as addMembers adds an email (an invitation to it replaced), as a member
   * where it gives none (an invitation of their own then left for them to accept), so the session's upsertUser makes them one (#joinAdded). In it: their role made the
   * provider's, as setRole makes it, but for its last owner's (the workspace keeps one). Not beyond its seats. Taken
   * out, they are in again as they sign in again: who is in, and as what, is the provider's to say.
   */
  async joinBySignIn(email: string, role: Role | null = null): Promise<void> {
    const address = email.toLowerCase();
    if (role !== null && !ROLES.includes(role)) role = null;
    const open = this.#db.rows("SELECT id, created_by FROM workspaces WHERE sign_in_joins = 1");
    const changed = new Map<string, string[]>();
    this.#db.ctx.storage.transactionSync(() => {
      if (open.length > 0) this.#db.lowerEmails();
      for (const row of open) {
        const workspace = row.id as string;
        const accounts = this.#db.byEmail(address);
        const signed = this.#host.lockMembers(workspace);
        const members = this.#db.rows("SELECT m.sub, m.role FROM members m JOIN users u ON u.sub = m.sub WHERE m.workspace = ? AND u.email_lower = ?", workspace, address);
        if (members.length > 0) {
          if (role === null) continue;
          for (const m of members) {
            if (m.role === role) continue;
            // A linear lock on signs each member's role (directory/members.ts `setRole`): OIDC re-login never overrides it.
            if (signed !== null && signed.get(m.sub as string) !== role) continue;
            const owners = this.#db.one("SELECT COUNT(*) AS n FROM members WHERE workspace = ? AND role = 'owner'", workspace)!.n as number;
            if (m.role === "owner" && owners <= 1) continue;
            if (!this.#canChangeRole(workspace, m.sub as string, role)) continue;
            this.#db.run("UPDATE members SET role = ? WHERE workspace = ? AND sub = ?", role, workspace, m.sub);
            // (the credentials it holds name its old role, as setRole's)
            this.#host.revoke(workspace, "sub", m.sub as string);
            changed.set(workspace, [...(changed.get(workspace) ?? []), m.sub as string]);
          }
          continue;
        }
        const pendingRole = signed === null
          ? null
          : (accounts.length === 1 && signed.has(accounts[0]!) ? signed.get(accounts[0]!) : signed.get(`pending:${address}`));
        const added = this.#db.one("SELECT role FROM added WHERE workspace = ? AND email = ?", workspace, address);
        if (added) {
          // Updating an existing `added` row adds zero seats, so keep the seat check separate from role updates;
          // under a linear lock, only update to the role signed in the lock.
          if (role === null || added.role === role) continue;
          if (signed !== null && pendingRole !== role) continue;
          if (!this.#canJoin(workspace, [address], accounts, role)) continue;
          this.#db.run("DELETE FROM invitations WHERE workspace = ? AND email = ?", workspace, address);
          this.#db.run("UPDATE added SET role = ? WHERE workspace = ? AND email = ?", role, workspace, address);
          changed.set(workspace, changed.get(workspace) ?? []);
          continue;
        }
        const invited = this.#db.one("SELECT COUNT(*) AS n FROM invitations WHERE workspace = ? AND email = ? AND expires_at > ?", workspace, address, nowSeconds())!.n as number;
        // (without a role of the provider's, an invitation of their own is theirs to accept, with its role)
        if (role === null && invited > 0) continue;
        if (this.seats(workspace, true) - invited >= this.memberCap(workspace)) continue;
        const nextRole: Role = signed === null ? (role ?? "member") : (role !== null && pendingRole === role ? role : "member");
        if (!this.#canJoin(workspace, [address], accounts, nextRole)) continue;
        this.#db.run("DELETE FROM invitations WHERE workspace = ? AND email = ?", workspace, address);
        this.#db.run("INSERT INTO added (workspace, email, role, added_by, added_at) VALUES (?, ?, ?, ?, ?)", workspace, address, nextRole, row.created_by, nowSeconds());
        changed.set(workspace, changed.get(workspace) ?? []);
      }
    });
    for (const [workspace, also] of changed) {
      this.changed(workspace, true, also, null, "all", this.#db.peerWorkspaces(workspace).length > 0);
      this.notifyStationPeers(workspace);
      this.#host.tell(also, LIST);
    }
    if (changed.size > 0) this.#host.tell(this.#db.byEmail(address), LIST);
    if ([...changed.values()].some((also) => also.length > 0)) await this.#host.delivered();
  }

  /** An account signing in with an email the admin gave rights to before it had one: they are its from now on. */
  #takePending(sub: string, email: string): void {
    const row = this.#db.one("SELECT beta, may_create FROM pending WHERE email = ?", email.toLowerCase());
    if (!row) return;
    this.#db.ctx.storage.transactionSync(() => {
      if (row.beta) {
        this.#db.run("UPDATE users SET beta = 1 WHERE sub = ?", sub);
        this.#host.betaTold(sub);
      }
      if (row.may_create) this.#db.run("UPDATE users SET admitted = 'granted' WHERE sub = ? AND (admitted IS NULL OR admitted IN ('invitation', 'free'))", sub);
      this.#db.run("DELETE FROM pending WHERE email = ?", email.toLowerCase());
    });
  }

  me(sub: string): { user: MeView | null; workspaces: WorkspaceSummary[]; classic_rev: number } & ReturnType<typeof relays> {
    const row = this.#db.one(`SELECT sub, email, name, ${SHOWN_PICTURE} AS picture, own_picture, beta, created_at, classic_rev FROM users WHERE sub = ?`, sub);
    // beta and own_picture only when set: clients from before them know no such field, and an account without them says
    // nothing.
    const user = row ? { sub: row.sub as string, email: row.email as string, name: row.name as string, picture: row.picture as string, created_at: row.created_at as number, ...(row.own_picture ? { own_picture: true as const } : {}), ...(row.beta ? { beta: true as const } : {}) } : undefined;
    const rows = this.#db.rows(`
      SELECT w.id, w.name, m.role, w.created_at,
        (SELECT COUNT(*) FROM station_members s WHERE s.workspace = w.id AND s.rig IS NULL) AS stations,
        (SELECT COUNT(*) FROM station_members s WHERE s.workspace = w.id AND s.rig = 1${this.#db.enterprise.hasOrgSchema ? " AND s.access IS NOT 'oneway'" : ""}) AS rigs,
        (SELECT COUNT(*) FROM members x WHERE x.workspace = w.id) AS members, w.relays, w.ways_off, w.emoji, w.icon, w.hub_enabled, w.transport_mode, w.ui_config,
        g.origin AS garden_origin, g.tenant_slug AS garden_tenant_slug, g.handle AS garden_handle, g.updated_at AS garden_updated_at, g.files AS garden_files,
        t.rev AS rev
      FROM members m JOIN workspaces w ON w.id = m.workspace LEFT JOIN workspace_garden g ON g.workspace = w.id LEFT JOIN told t ON t.workspace = w.id WHERE m.sub = ? ORDER BY w.created_at`, sub);
    // (the departments the account is in read only where a policy names some: once, for every org that does)
    const policies = rows.map((r) => parseUiPolicy(r.ui_config));
    const refs = this.#db.enterprise.workspaceOrgRefs(rows.map((r) => r.id as string));
    const orgWsIds = rows.flatMap((r) => (refs.has(r.id as string) ? [r.id as string] : []));
    const onewayRigs = orgWsIds.length === 0
      ? new Map<string, number>()
      : this.#db.enterprise.orgOnewayRigCounts
        ? this.#db.enterprise.orgOnewayRigCounts(orgWsIds)
        : new Map(orgWsIds.map((id) => [id, this.#db.enterprise.orgOnewayRigViews(id).length]));
    const teams = this.#db.enterprise.readerTeams(sub, rows.flatMap((r, i) => {
      const org = refs.get(r.id as string);
      return org && namesTeams(policies[i]) ? [org.id] : [];
    }));
    const workspaces = rows.map(({ rigs: ownRigs, rev, relays: wsRelays, ways_off, emoji, icon, hub_enabled, transport_mode, ui_config: _, garden_origin, garden_tenant_slug, garden_handle, garden_updated_at, garden_files, ...w }, i) => {
        const hubUrl = this.#host.hubUrlFor(hub_enabled);
        const garden = typeof garden_origin === "string" && garden_origin
          ? { origin: garden_origin, tenant_slug: garden_tenant_slug as string, handle: garden_handle as string, updated_at: garden_updated_at as number, ...(typeof garden_files === "number" ? { files: garden_files === 1 } : {}) }
          : null;
        const org = refs.get(w.id as string);
        const transportMode = org && hubUrl && transport_mode === "hub_only" ? ("hub_only" as const) : undefined;
        const ui = resolveUiConfig(policies[i], { manager: MANAGERS.includes(w.role as Role), sub, teamPaths: teams.paths, teamPathById: teams.byId, org: Boolean(org) });
        // (`org` only for a workspace of one: clients from before orgs know no such field)
        return { ...w, ...(typeof rev === "number" ? { rev } : {}), rigs: (ownRigs as number) + (onewayRigs.get(w.id as string) ?? 0), relays: parseRelays(wsRelays), ...offOf(ways_off), ...marks(emoji, icon), ...(hubUrl ? { hub_url: hubUrl } : {}), ...(transportMode ? { transport_mode: transportMode } : {}), ...(garden ? { garden } : {}), ...(org ? { org } : {}), ...(ui ? { ui_config: ui } : {}) };
      }) as unknown as WorkspaceSummary[];
    return {
      user: user ?? null,
      workspaces,
      classic_rev: typeof row?.classic_rev === "number" ? row.classic_rev : 0,
      ...relays(this.#db.relays(this.#host.meshRelays()), true),
    };
  }

  /**
   * Anyone signed in may create a workspace on the free plan (as many as accountCaps gives: PLANS.free.workspaces, one
   * more for each referral). The standard plan's are the account's to earn: the admin's say, or a code (used up by the
   * workspace it is redeemed with), or three referrals, or having been in a workspace before codes existed. An account
   * on the free plan that has used its free ones is asked for a code, and redeeming it makes the account, and so every
   * workspace it created, standard; one whose referrals already gave it the standard plan's count is at its end. One
   * let into the test channel makes as many as that plan says with no code, its own plan staying what it was (free
   * ones noted `free`), so let out of it, it is on that again. Nothing here awaits, so two creations with one code
   * cannot both see it unused.
   */
  createWorkspace(sub: string, name: string, admin: boolean, code: unknown): WorkspaceView {
    const clean = cleanName(name) ?? fail(400, "invalid_name");
    // Those the admin made for others (with limits of their own) are not the admin's to count.
    const made = this.#db.one(`SELECT COUNT(*) AS n FROM workspaces WHERE created_by = ?${this.#db.enterprise.hasOrgSchema ? " AND org IS NULL" : ""} AND max_members IS NULL`, sub)!.n as number;
    const caps = this.accountCaps(sub, admin);
    // Whether the account is standard by itself: the test channel's plan is not its own, so it is no reason to redeem
    // nothing, nor to leave `admitted` unset (as a member from before codes, standardOf would make it standard for good).
    const standard = admin || this.standard(sub);
    const given = typeof code === "string" && code.trim() !== "";
    // The most an account makes: its plan's, the free plan's counted as the standard one's (a code raises it there).
    if (made >= Math.max(caps.workspaces, PLANS.standard.workspaces)) fail(429, "too_many_workspaces");
    // A code given on the free plan is redeemed even while a free workspace is left: it is what the person asked for.
    const redeem = standard || (!given && made < caps.workspaces) ? null : this.#redeemable(code);
    const id = ulid();
    const now = nowSeconds();
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES (?, ?, ?, ?)", id, clean, sub, now);
      this.#db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, 'owner', ?)", id, sub, now);
      if (redeem) {
        this.#db.run("UPDATE invite_codes SET used_by = ?, used_at = ?, workspace = ? WHERE code = ?", sub, now, id, redeem);
        // A code made with the test channel lets its account in too.
        if (this.#db.one("SELECT beta FROM invite_codes WHERE code = ?", redeem)?.beta === 1) {
          this.#db.run("UPDATE users SET beta = 1 WHERE sub = ?", sub);
          this.#host.betaTold(sub);
        }
        this.#db.run("UPDATE users SET admitted = 'code' WHERE sub = ? AND (admitted IS NULL OR admitted IN ('invitation', 'free'))", sub);
      } else if (!standard) {
        // In a workspace, but not from before codes (#standard).
        this.#db.run("UPDATE users SET admitted = 'free' WHERE sub = ? AND (admitted IS NULL OR admitted = 'invitation')", sub);
      }
    });
    this.#host.tell([sub], LIST);
    if (redeem) this.#host.adminChanged("workspaces", "users", "invite-codes");
    else this.#host.adminChanged("workspaces", "users");
    return this.view(sub, id);
  }

  /** Whether an account is on the standard plan (the admin aside): see createWorkspace. */
  standard(sub: string): boolean {
    const row = this.#db.one("SELECT admitted, EXISTS (SELECT 1 FROM members m WHERE m.sub = u.sub) AS member FROM users u WHERE u.sub = ?", sub);
    return row !== undefined && standardOf(row.admitted, Boolean(row.member));
  }

  /**
   * What an account may create, and what each workspace it created may hold: the admin's, the test channel's (its
   * account let in, `users.beta`), the standard plan's, or the free plan's raised by its referrals (never beyond the
   * standard plan's). Everything that counts or shows a cap asks here (createWorkspace, workspaceCaps,
   * `/v1/me/referral`) or reckons as caps.ts does (the console's lists), so none tells another number.
   */
  accountCaps(sub: string, admin: boolean): AccountCaps {
    if (admin) return capsOf(true, false, false, 0);
    const beta = Boolean(this.#db.one("SELECT beta FROM users WHERE sub = ?", sub)?.beta);
    const standard = this.standard(sub);
    return capsOf(false, beta, standard, standard || beta ? 0 : referralSteps(this.#db, sub));
  }

  /** What a workspace may hold: its own limits (rigs the shared cap), or its creator's (accountCaps). */
  workspaceCaps(workspace: string): WorkspaceCaps {
    const w = this.#db.one("SELECT w.max_members, w.max_stations, u.sub, u.email FROM workspaces w LEFT JOIN users u ON u.sub = w.created_by WHERE w.id = ?", workspace);
    // (an org's workspace holds what its org's pool gives, whoever made it)
    const org = this.#db.enterprise.workspaceCaps(workspace);
    const creator = !org && w && w.sub !== null ? this.accountCaps(w.sub as string, isAdmin(this.#db.env, w.email as string, w.sub as string)) : null;
    return workspaceCapsOf(w ?? {}, creator, org);
  }

  /** How many people a workspace may hold. */
  memberCap(workspace: string): number {
    return this.workspaceCaps(workspace).members;
  }

  /** How many full stations a workspace may hold. */
  stationCap(workspace: string): number {
    return this.workspaceCaps(workspace).stations;
  }

  /** How many rigs a workspace may hold. */
  rigCap(workspace: string): number {
    return this.workspaceCaps(workspace).rigs;
  }

  /** Who a workspace holds or has let in: members, emails added but not signed in yet, and, with `invited`, open invitations. */
  seats(workspace: string, invited = false): number {
    return this.#db.one(`SELECT (SELECT COUNT(*) FROM members WHERE workspace = ?) + (SELECT COUNT(*) FROM added WHERE workspace = ?)
      + (CASE WHEN ? THEN (SELECT COUNT(*) FROM invitations WHERE workspace = ? AND expires_at > ?) ELSE 0 END) AS n`,
      workspace, workspace, invited ? 1 : 0, workspace, nowSeconds())!.n as number;
  }

  /** The stored form of a code that may be redeemed now; fails with why not. */
  #redeemable(value: unknown): string {
    if (typeof value !== "string" || !value.trim()) fail(403, "invite_code_required");
    const code = normalizeCode(value) ?? fail(404, "invite_code_invalid");
    const row = this.#db.one("SELECT expires_at, revoked_at, used_by FROM invite_codes WHERE code = ?", code);
    if (!row || row.revoked_at !== null) fail(404, "invite_code_invalid");
    if (row!.used_by !== null) fail(409, "invite_code_used");
    if ((row!.expires_at as number) <= nowSeconds()) fail(410, "invite_code_expired");
    return code;
  }

  workspace(sub: string, id: string): WorkspaceView {
    return this.view(sub, id, null, true);
  }

  /** A workspace as the caller sees it (what its changes answer with: called within them, it is not counted again).
   * `station_memberships` is computed live from current role and memberships on GET (`includeMemberships = true`)
   * alone and omitted from all mutation responses. */
  view(sub: string, id: string, kept?: ChangedView | null, includeMemberships = false): WorkspaceView {
    const role = this.#db.role(sub, id);
    const manager = MANAGERS.includes(role);
    const memberships = includeMemberships && manager ? this.#db.stationMemberships(id) : undefined;
    const now = kept?.now ?? this.#alike(id, manager)!;
    // (a view kept before policies says `ui_config`; neither it nor the policy is the reader's to see)
    const { rigs, invitations, added, l4es, provision_keys, operator_provision, ui_policy: _, ui_config: __, ...alike } = now as AlikeView & { ui_config?: unknown };
    const policy = policyOfView(now);
    const teams = now.org && namesTeams(policy) ? this.#db.enterprise.readerTeams(sub, [now.org.id]) : null;
    const ui = resolveUiConfig(policy, { manager, sub, teamPaths: teams?.paths ?? [], teamPathById: teams?.byId ?? new Map(), org: Boolean(now.org) });
    const rev = kept?.rev ?? (this.#db.one("SELECT rev FROM told WHERE workspace = ?", id)?.rev as number | undefined);
    return {
      ...(rev !== undefined ? { rev } : {}),
      ...alike,
      ...(ui ? { ui_config: ui } : {}),
      ...(manager && l4es ? { l4es } : {}),
      ...(manager && provision_keys && provision_keys.length > 0 ? { provision_keys } : {}),
      ...(manager && operator_provision ? { operator_provision } : {}),
      role,
      ...(rigs.length ? { rigs } : {}),
      ...(memberships ? { station_memberships: memberships } : {}),
      invitations: manager ? invitations : [],
      added: manager ? added : [],
      lock_requests: this.#host.lockRequestCount(id, sub, role),
    };
  }

  /**
   * The workspace's own relays, used besides still.fail's by its stations (told in their state) and by its members'
   * devices (in `/v1/me`): https URLs (http too when the cloud itself is on http: a local setup), at most MAX_RELAYS,
   * still.fail's own left out. Whether one answers is not asked here: the cloud may be where it cannot be reached from
   * (one inside mainland China), and one that does not answer is passed over where it is measured.
   */
  /**
   * Its owners or admins turn off what the admin let on making it (`operator_provision`): platform operators make its
   * provisioning keys again only as its owners (stations.ts). Keys made before stay until revoked. Again, nothing.
   */
  revokeOperatorProvision(sub: string, workspace: string): { ok: true } {
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkWorkspaceWritable(workspace);
    if (this.#db.rows("UPDATE workspaces SET operator_provision = NULL WHERE id = ? AND operator_provision IS NOT NULL RETURNING id", workspace).length > 0) this.changed(workspace, false, [], null, "none");
    return { ok: true };
  }

  setRelays(sub: string, id: string, input: unknown): WorkspaceView {
    this.#db.role(sub, id, MANAGERS);
    this.#db.enterprise.checkWorkspaceWritable(id);
    if (!Array.isArray(input) || input.length > MAX_RELAYS) fail(400, "invalid_relays");
    const currentRelays = this.#db.relays(this.#host.meshRelays());
    // Include temporarily quarantined official relays so custom-relay updates never adopt them or drop their `ways_off` state.
    const allOurs = allRelayUrls(currentRelays).map(sameUrl);
    const insecure = this.#db.env.PUBLIC_ORIGIN.startsWith("http:");
    const list: string[] = [];
    for (const raw of input as unknown[]) {
      const url = typeof raw === "string" && URL.canParse(raw.trim()) ? new URL(raw.trim()) : null;
      if (!url || !(url.protocol === "https:" || (insecure && url.protocol === "http:")) || url.username || url.password || url.search || url.hash) fail(400, "invalid_relay");
      const clean = url!.href.replace(/\/+$/, "");
      if (!allOurs.includes(sameUrl(clean)) && !list.some((u) => sameUrl(u) === sameUrl(clean))) list.push(clean);
    }
    // A relay of its own taken away is no longer among those turned off either; if none of its relays would stay on,
    // still.fail's come back on.
    const off = parseRelays(this.#db.one("SELECT ways_off FROM workspaces WHERE id = ?", id)?.ways_off);
    const ways = waysOf(currentRelays, list, []).map((w) => sameUrl(w.id));
    const filtered = off.filter((o) => o === "ours" || allOurs.includes(sameUrl(o)) || ways.includes(sameUrl(o)));
    const kept = waysOf(currentRelays, list, filtered).some((w) => w.kind === "relay" && w.on)
      ? filtered
      : filtered.filter((o) => o !== "ours" && !allOurs.includes(sameUrl(o)));
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("UPDATE workspaces SET relays = ? WHERE id = ?", list.length ? JSON.stringify(list) : null, id);
      this.#db.run("UPDATE workspaces SET ways_off = ?, ways_at = ?, ways_station = '' WHERE id = ?", kept.length ? JSON.stringify(kept) : null, clock.now(), id);
    });
    return this.view(sub, id, this.changed(id, true));
  }

  /**
   * One way the workspace's devices reach its stations turned on or off (`ways` of its view: a relay, still.fail's or
   * its own, or a kind of way that is no relay; `ours` for all of still.fail's relays): those off are told to its
   * members in `/v1/me` as `ways_off`, and their devices do not go that way to its stations (client/core-ts mesh.ts).
   * A relay stays on: the web app goes through relays alone, and a device that never reached a station yet knows of no
   * other way there.
   */
  setWay(sub: string, id: string, way: unknown, on: unknown): WorkspaceView {
    this.#db.role(sub, id, MANAGERS);
    this.#db.enterprise.checkWorkspaceWritable(id);
    if (typeof way !== "string" || typeof on !== "boolean") fail(400, "invalid_way");
    const row = this.#db.one("SELECT relays, ways_off FROM workspaces WHERE id = ?", id)!;
    const own = parseRelays(row.relays);
    const nowOff = parseRelays(row.ways_off);
    const currentRelays = this.#db.relays(this.#host.meshRelays());
    const allOurs = allRelayUrls(currentRelays);
    const isOurRelay = (u: string) => allOurs.some((o) => sameUrl(o) === sameUrl(u));
    const valid = (o: string) => o === "ours" || isOurRelay(o) || own.some((u) => sameUrl(u) === sameUrl(o)) || (WAY_KINDS as readonly string[]).includes(o);
    let off: string[];
    if (way === "ours") {
      off = nowOff.filter((o) => valid(o) && o !== "ours" && !isOurRelay(o));
      if (!on) off.push("ours");
    } else {
      const ways = waysOf(currentRelays, own, nowOff);
      const target = ways.find((w) => sameUrl(w.id) === sameUrl(way as string)) ?? fail(400, "invalid_way");
      const targetIsOurs = target.kind === "relay" && !target.own && isOurRelay(target.id);
      if (targetIsOurs && nowOff.includes("ours")) {
        if (on) {
          // Turning one official relay back on while `ours` is off expands `ours` onto the remaining official relays.
          const rest = nowOff.filter((o) => valid(o) && o !== "ours" && !isOurRelay(o));
          off = [...allOurs.filter((u) => sameUrl(u) !== sameUrl(target.id)), ...rest];
        } else {
          // Already covered by `ours`: preserve the sentinel so future official relays stay off too.
          off = nowOff.filter((o) => valid(o) && !isOurRelay(o));
        }
      } else {
        off = nowOff.filter((o) => valid(o) && sameUrl(o) !== sameUrl(target.id));
        if (!on) off.push(target.id);
      }
    }
    if (!waysOf(currentRelays, own, off).some((w) => w.kind === "relay" && w.on)) fail(409, "last_relay");
    this.#db.run("UPDATE workspaces SET ways_off = ?, ways_at = ?, ways_station = '' WHERE id = ?", off.length ? JSON.stringify(off) : null, clock.now(), id);
    return this.view(sub, id, this.changed(id, true));
  }

  /** Fails unless the caller manages the workspace, or owns the named rig, and any named station belongs to it (before a picture it sends is kept: api.ts). */
  manages(sub: string, id: string, station?: string): void {
    if (
      !MANAGERS.includes(this.#db.role(sub, id))
      && (!station || !this.#db.one("SELECT 1 AS x FROM station_members WHERE station = ? AND workspace = ? AND rig = 1 AND enrolled_by = ?", station, id, sub))
    ) {
      fail(403, "forbidden");
    }
    this.#db.enterprise.checkWorkspaceWritable(id);
    if (station) {
      if (!this.#db.one("SELECT 1 AS x FROM station_members WHERE station = ? AND workspace = ?", station, id)) {
        fail(404, "station_not_found");
      }
      this.#db.enterprise.checkStationUpdate(id, station);
    }
  }

  /** A new name, a new emoji, a new icon (null or "" takes either away; a station's, cleanIcon), or several; what is not given stays. */
  updateWorkspace(sub: string, id: string, input: { name?: unknown; emoji?: unknown; icon?: unknown }): WorkspaceView {
    this.#db.role(sub, id, MANAGERS);
    this.#db.enterprise.checkWorkspaceWritable(id);
    const name = input.name === undefined ? undefined : cleanName(input.name) ?? fail(400, "invalid_name");
    const emoji = input.emoji === undefined ? undefined : input.emoji === null || input.emoji === "" ? null : cleanEmoji(input.emoji) ?? fail(400, "invalid_emoji");
    const icon = input.icon === undefined ? undefined : input.icon === null || input.icon === "" ? null : cleanIcon(input.icon, publicOrigins(this.#db.env)) ?? fail(400, "invalid_icon");
    if (name === undefined && emoji === undefined && icon === undefined) fail(400, "invalid_name");
    if (name !== undefined) this.#db.run("UPDATE workspaces SET name = ? WHERE id = ?", name, id);
    if (emoji !== undefined) this.#db.run("UPDATE workspaces SET emoji = ? WHERE id = ?", emoji, id);
    if (icon !== undefined) this.#db.run("UPDATE workspaces SET icon = ? WHERE id = ?", icon, id);
    // Invitations show the name; the switchers, the mark; other workspaces sharing a station show its name (not mark).
    const kept = this.changed(id, true, name !== undefined ? this.#db.invitees(id) : [], null, "all", name !== undefined && this.#db.peerWorkspaces(id).length > 0);
    if (name !== undefined) this.notifyStationPeers(id);
    return this.view(sub, id, kept);
  }

  async deleteWorkspace(sub: string, id: string): Promise<void> {
    this.#db.role(sub, id, ["owner"]);
    this.#db.enterprise.checkWorkspaceNotOrgManaged(id);
    this.remove(id);
    await this.#host.delivered();
  }

  /**
   * A workspace gone: its people told, its stations let go. Every way one goes comes here (its owner, its last member's
   * account deleted, the operator): one with serverless stations is refused (`l4es_in_use`) until each is deleted, at
   * L4ES or, where L4ES cannot be reached for it, from Monoid alone (`force` on its own delete); only the operator's
   * delete goes past them (`force`, directory/l4es.ts `managedGuard`).
   */
  remove(id: string, force = false, actor = "admin-token"): void {
    managedGuard(this.#db, id, force);
    const org = this.#db.enterprise.workspaceOrgId(id);
    const old = this.#db.one("SELECT name FROM workspaces WHERE id = ?", id);
    const told = [...this.#db.members(id), ...this.#db.invitees(id)];
    const stations = this.#db.stationsIn(id).map((station) => ({ station, home: this.#db.memberships(station)[0] }));
    this.#db.ctx.storage.transactionSync(() => {
      if (org) {
        const at = nowSeconds();
        for (const sub of this.#db.members(id)) {
          this.#host.enqueueHubKickTx(id, sub, at);
        }
      }
      for (const table of ["members", "activity_push", "invitations", "added", "added_mails", "added_mail_retries", "station_members", "stations_taken_out", "enrollments", "revocations", "lock_entries", "lock_turned_off", "lock_moved_returns", "devices", "lock_requests", "provision_keys", "workspace_l4es", "l4es_grants", "managed_stations", "workspace_garden", "garden_grants", "told"]) this.#db.run(`DELETE FROM ${table} WHERE workspace = ?`, id);
      this.#db.run("DELETE FROM workspaces WHERE id = ?", id);
      if (org) this.#db.enterprise.onWorkspaceDeletedTx(org, id, old!.name as string, actor);
    });
    this.#host.gardenRemoved(id);
    if (org) this.#db.enterprise.onWorkspaceRemoved(org);
    this.#host.resetDevicesSeen({ workspace: id });
    this.#host.tell(told, LIST, { type: "workspace", id });
    this.#host.adminChanged("workspaces", "users");
    // Its stations leave it; those in no other workspace are let go as before.
    for (const { station, home } of stations) this.#host.left(station, home!);
  }
}

/** A workspace's kept policy as its alike view keeps it (`ui_policy`): only with something turned off. */
function policyField(raw: unknown): { ui_policy?: WorkspaceUiPolicy } {
  const policy = parseUiPolicy(raw);
  return policy ? { ui_policy: policy } : {};
}
