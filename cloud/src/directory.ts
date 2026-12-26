// Who belongs where: users, workspaces, memberships, invitations and
// stations, in one SQLite-backed object so every change is a single
// transaction. Callers have already verified the account's access token;
// methods here check what that account may do in a workspace.
//
// The sockets that make this live are not here: each device's `/v1/events` socket is on its account's object
// (account.ts), each station's presence socket on the station's own (station.ts). What a change affects is told to
// those objects after its transaction (directory/sockets.ts: each account the events it gets, each station that its
// state changed, which it then reads here), at least once (the outbox). What scales with devices, stations and requests
// stays off this object; what scales with changes to who belongs where is here. Whether a station is up is not decided
// here: each device finds it out, reaching the station over the mesh.
//
// Sockets held here are those of before (`sub:<account>`, `station:<id>`), and, with DIRECTORY_SOCKETS "primary",
// those opened while the cloud is rolled back to them (`sockets`): told as they were, beside the objects.
import { DurableObject } from "cloudflare:workers";
import { nowSeconds, type EmailProof, type Identity } from "./auth";
import type { Part } from "./changelog";
import { normalizeClassicPrefs, serializeClassicPrefs, type ClassicAdoptionStats } from "./classic";
import type { Env } from "./env";
import type { FeedbackInput } from "./feedback";
import { setCloud, type Lang } from "./i18n.ts";
import { MeshRelayEvents } from "./mesh-relay-events";
import type { MeshRelay } from "./mesh-relay-registry";
import type { Shows } from "./noticeText";
import type { MovedApp } from "./pushProduct.ts";
import { activityPushes, completeActivityEnd, dropActivity, saveActivity, type LiveChange, type LivePush, type LiveRegistration } from "./liveActivity";
import type { QuarantineChange, RelayListed, RelayQuarantineRow, RelayTokenInput } from "./relay-registry";
import type { Listed, Relays, relays } from "./relays";
import { CLASSIC_SWITCH_IDS, type AccountEvent, type AdminAuditEntry, type AdminFeedback, type AdminHubConfig, type AdminKeyScope, type AdminKeyView, type AdminLocksInventory, type AdminPending, type AdminUser, type AdminWorkspace, type ClassicPrefs, type ClassicSwitchId, type DeviceView, type FeedbackStatus, type HubPublicKeyEntry, type InviteCodeView, type LockHead, type LockRequestView, type MeView, type PendingInvitation, type ProvisionKeyView, type Role, type StationEvent, type WorkspaceFeedback, type WorkspaceSummary, type WorkspaceUiPolicy, type WorkspaceView } from "./types";
import { DirectoryAdmin, type AdminCreatedWorkspace, type AdminCreateWorkspaceInput } from "./directory/admin";
import { DirectoryAdminPages, type AdminOverview, type PageAsk, type PageOf } from "./directory/admin-pages";
import { DirectoryDb, type DirectoryHost } from "./directory/db";
import { DirectoryFeedback } from "./directory/feedback";
import { DirectoryHub, type HubTokenMaterial } from "./directory/hub";
import { DirectoryLocks, type LockRequestNotify, type MovedReturn } from "./directory/locks";
import { DirectoryMembers } from "./directory/members";
import { DirectoryReferrals, type ReferralView } from "./directory/referrals";
import { DirectoryCompute, SEALED, type ManagedSize, type ManagedSystem, type Unstarted } from "./directory/l4es";
import { DirectoryGarden } from "./directory/garden";
import { seal, unseal } from "./sealed";

/** What the Directory seals a workspace's L4ES token for (sealed.ts). */
const L4ES_TOKEN_PURPOSE = "monoid-l4es-token";
const GARDEN_TOKEN_PURPOSE = "garden-token";
const GARDEN_GRANT_PURPOSE = "garden-grant";
import { DirectoryRelays } from "./directory/relays";
import { NO_ENTERPRISE, type DirectoryEnterprise } from "./enterprise";
import { initSchema, migrateFreePlan, migrateStationCapFloor, migrateStationMembers } from "./directory/schema";
import { DirectorySockets } from "./directory/sockets";
import { DirectoryStations } from "./directory/stations";
import { fail, FAMILIES, UNCOUNTED, sockets, type AddedMail, type Delivery, type DirectoryLoad, type OutboxKind, type PushDevice, type PushOrder, type PushRegistration, type Row } from "./directory/types";
import { DirectoryWorkspaces } from "./directory/workspaces";

export {
  ADDED_MAIL_EVERY_SEC, CLOSE, DirectoryError, ENROLLMENT_TTL_SEC, EVENTS_PROTOCOLS, INVITATION_TTL_SEC,
  LIMITS_MAX, LOCK_REQUEST_TTL_SEC, PING_SEC, PLANS, ROLES, SILENT_MS, sockets,
  type AddedMail, type Delivery, type DirectoryLoad, type Plan, type PushDevice, type PushRegistration, type Role,
} from "./directory/types";

export class CoreDirectory extends DurableObject<Env> {
  /** Workspaces whose kept chain was checked while this object lives (directory/locks.ts). */
  protected readonly lockSeen = new Set<string>();

  #db: DirectoryDb;
  #meshEvents = new MeshRelayEvents();
  #locks: DirectoryLocks;
  #relays: DirectoryRelays;
  #stations: DirectoryStations;
  #sockets: DirectorySockets;
  #workspaces: DirectoryWorkspaces;
  #members: DirectoryMembers;
  #referrals: DirectoryReferrals;
  #compute!: DirectoryCompute;
  #garden!: DirectoryGarden;
  #admin: DirectoryAdmin;
  #pages: DirectoryAdminPages;
  #feedback: DirectoryFeedback;
  #hub: DirectoryHub;
  protected readonly enterprise: DirectoryEnterprise;

  protected createEnterprise(db: DirectoryDb, host: DirectoryHost): DirectoryEnterprise {
    return NO_ENTERPRISE;
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // (its pushes' words name its product)
    setCloud(env.PUBLIC_ORIGIN);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.#db = new DirectoryDb(ctx, env);
    const db = this.#db;
    const host: DirectoryHost = {
      get enterprise() { return db.enterprise; },
      tell: (subs, ...events) => this.#sockets.tell(subs, ...events),
      tellEphemeral: (subs, ...events) => this.#sockets.tellEphemeral(subs, ...events),
      tellAll: (event, station, how) => this.tellAll(event, station, how),
      tellStations: (event) => this.tellStations(event),
      sendPrimaryAccount: (sub, event) => this.#sockets.sendPrimaryAccount(sub, event),
      deliver: (kind, key, body, how) => this.#sockets.deliver(kind, key, body, how),
      delivered: () => this.#sockets.delivered(),
      deliveredFor: (targets) => this.#sockets.deliveredFor(targets),
      send: (kind, key, body) => this.send(kind, key, body),
      opened: (kind, key) => this.#sockets.opened(kind, key),
      presence: (station) => this.#sockets.presence(station),
      sendState: (station, urgent, capsChanged) => this.#sockets.sendState(station, urgent, capsChanged),
      disconnect: (station) => this.#sockets.disconnect(station),
      frame: (station) => this.#sockets.frame(station),
      said: (station, message, send) => this.#sockets.said(station, message, send),
      authorizePersonLockAsks: (station, raw) => this.#sockets.authorizePersonLockAsks(station, raw),
      wakePersonLocks: (stations, subs) => this.#sockets.wakePersonLocks(stations, subs),
      adminChanged: (...lists) => this.#admin.adminChanged(...lists),
      recordAuditRow: (actor, action, target, detail) => this.#admin.recordAuditRow(actor, action, target, detail),
      emitAudit: (actor, action, target, detail, at) => this.#admin.emitAudit(actor, action, target, detail, at),
      revokeAdminKeysOf: (sub) => this.#admin.revokeAdminKeysOf(sub),
      adminSubs: () => this.#admin.adminSubs(),
      betaTold: (sub) => this.#admin.betaTold(sub),
      setBeta: (sub, on) => this.setBeta(sub, on),
      setMayCreate: (sub, on) => this.setMayCreate(sub, on),
      inviteCodes: (usedBy, codes) => this.inviteCodes(usedBy, codes),
      keepCounts: (force) => this.#admin.keepCounts(force),
      changed: (workspace, list, also, only, stations, membershipsChanged) => this.#workspaces.changed(workspace, list, also, only, stations, membershipsChanged),
      notifyStationPeers: (workspace, skip) => this.#workspaces.notifyStationPeers(workspace, skip),
      view: (sub, id, kept, includeMemberships) => this.#workspaces.view(sub, id, kept, includeMemberships),
      removeWorkspace: (id, force, actor) => this.#workspaces.remove(id, force, actor),
      standard: (sub) => this.#workspaces.standard(sub),
      accountCaps: (sub, admin) => this.#workspaces.accountCaps(sub, admin),
      activateReferral: (invitee, station) => this.#referrals.activate(invitee, station),
      forgetReferrals: (sub) => this.#referrals.forget(sub),
      memberCap: (workspace) => this.#workspaces.memberCap(workspace),
      stationCap: (workspace) => this.#workspaces.stationCap(workspace),
      rigCap: (workspace) => this.#workspaces.rigCap(workspace),
      seats: (workspace, invited) => this.#workspaces.seats(workspace, invited),
      addEmails: (by, workspace, role, wanted) => this.#members.addEmails(by, workspace, role, wanted),
      addEmailsTx: (by, workspace, role, wanted) => this.#members.addEmailsTx(by, workspace, role, wanted),
      notifyEmailsAdded: (workspace, role, joined, joinedSubs) => this.#members.notifyEmailsAdded(workspace, role, joined, joinedSubs),
      toMail: (by, workspace, joined, added, already, reportsSent) => this.#members.toMail(by, workspace, joined, added, already, reportsSent),
      forgetMailRetry: (workspace, email) => this.#members.forgetMailRetry(workspace, email),
      enrollment: (sub, workspace, name, rig) => this.#stations.enrollment(sub, workspace, name, rig),
      left: (station, home) => this.#stations.left(station, home),
      rigsGone: (workspace, sub) => this.#stations.rigsGone(workspace, sub),
      isStation: (station) => this.isStation(station),
      rigRevokeAuthorize: (sender, workspace, rig, sub) => this.#stations.rigRevokeAuthorize(sender, workspace, rig, sub),
      revoke: (workspace, kind, id, opts) => this.#stations.revoke(workspace, kind, id, opts),
      enqueueHubKickTx: (workspace, sub, cutoff, device) =>
        this.#hub.enqueueKickTx(workspace, sub, cutoff, (this.env.PUBLIC_ORIGIN ?? "").startsWith("http://"), device),
      flushHubKicks: () => this.#hub.flushKicks(),
      nextHubKickAt: () => this.#hub.nextKickAt(),
      hubKicksSettled: () => this.#hub.kicksSettled(),
      scheduleAlarm: (atMs) => this.#sockets.scheduleAlarm(atMs),
      meshRelays: () => this.meshRelays(),
      lockHead: (workspace) => this.#locks.lockHead(workspace),
      locked: (workspace) => this.#locks.locked(workspace),
      moved: (workspace) => this.#locks.moved(workspace),
      lockAllowsStation: (workspace, station) => this.#locks.lockAllowsStation(workspace, station),
      lockMembers: (workspace) => this.#locks.lockMembers(workspace),
      lockStations: (workspace) => this.#locks.lockStations(workspace),
      lockRequestCount: (workspace, sub, role) => this.#locks.lockRequestCount(workspace, sub, role),
      lockTurnedOff: (workspace, genesis, after) => this.#locks.lockTurnedOff(workspace, genesis, after),
      lockAfter: (workspace, after) => this.#locks.lockAfter(workspace, after),
      movedReturn: (workspace, genesis) => this.#locks.movedReturn(workspace, genesis),
      appendLockInternal: (workspace, raw) => this.#locks.appendLockInternal(workspace, raw),
      stationSeesSub: (station, sub, workspace) => this.#locks.stationSeesSub(station, sub, workspace),
      resetFixesMarked: () => this.#feedback.resetFixesMarked(),
      resetDevicesSeen: (of) => this.#locks.resetDevicesSeen(of),
      resetRelays: () => this.#relays.resetRelays(),
      resetLocks: () => this.#locks.resetLocks(),
      flushDevices: (force) => this.#locks.flushDevices(force),
      hubUrlFor: (hubEnabled) => this.#hub.urlForWorkspace(hubEnabled),
      enableHub: (workspace) => void this.#hub.setWorkspaceHub(workspace, true),
      managedEnrolled: (enrollment, station) => this.#compute.enrolled(enrollment, station),
      managedWakeTarget: (workspace, station) => this.#compute.wakeTarget(workspace, station),
      stationHubFor: (rows) => this.#hub.stationHubFor(rows),
      hubChanged: (workspace) => this.#hub.hubChanged(workspace),
      stationGardenFor: (workspace) => this.#garden.stationGarden(workspace),
      gardenRemoved: (workspace) => this.#garden.removed(workspace),
      scheduleExpiry: (at) => this.#sockets.activityExpiry(at * 1000),
    };
    this.#locks = new DirectoryLocks(this.#db, host, this.lockSeen);
    this.#relays = new DirectoryRelays(this.#db, host, this.#meshEvents);
    this.#stations = new DirectoryStations(this.#db, host);
    this.#sockets = new DirectorySockets(this.#db, host, this.#meshEvents);
    this.#workspaces = new DirectoryWorkspaces(this.#db, host);
    this.#members = new DirectoryMembers(this.#db, host);
    this.#referrals = new DirectoryReferrals(this.#db, host);
    this.#compute = new DirectoryCompute(this.#db, host, async (sub, workspace, station) => { await this.#stations.removeStation(sub, workspace, station, true); }, {
      seal: async (token) => SEALED + (await seal(this.env, L4ES_TOKEN_PURPOSE, token)),
      unseal: async (sealed) => (sealed.startsWith(SEALED) ? unseal(this.env, L4ES_TOKEN_PURPOSE, sealed.slice(SEALED.length)) : null),
    });
    this.#garden = new DirectoryGarden(this.#db, host, {
      sealToken: async (token) => SEALED + (await seal(this.env, GARDEN_TOKEN_PURPOSE, token)),
      unsealToken: async (sealed) => (sealed.startsWith(SEALED) ? unseal(this.env, GARDEN_TOKEN_PURPOSE, sealed.slice(SEALED.length)) : null),
      sealGrant: async (code) => SEALED + (await seal(this.env, GARDEN_GRANT_PURPOSE, code)),
      unsealGrant: async (sealed) => (sealed.startsWith(SEALED) ? unseal(this.env, GARDEN_GRANT_PURPOSE, sealed.slice(SEALED.length)) : null),
    });
    this.#admin = new DirectoryAdmin(this.#db, host, () => counted.get(this));
    this.#pages = new DirectoryAdminPages(this.#db, this.#admin);
    this.#feedback = new DirectoryFeedback(this.#db, host);
    this.#hub = new DirectoryHub(this.#db, host);
    this.enterprise = db.enterprise = this.createEnterprise(db, host);

    initSchema(this.#db, { freePlan: () => this.migrateFreePlan(), stationMembers: () => this.migrateStationMembers(), stationCapFloor: () => this.migrateStationCapFloor() }, (db) => this.enterprise.initSchema(db));
    if (sockets.where(env) === "objects") this.handOff();
    // (an org binding's end is the alarm's to keep: set again as the object starts, as storage may have lost it)
    const ends = this.enterprise.earliestExpiry(db);
    if (typeof ends === "number") void ctx.blockConcurrencyWhile(() => this.#sockets.activityExpiry(ends * 1000));
    // What deliveries a restart cut short still owe.
    if (this.#db.one("SELECT 1 AS x FROM outbox LIMIT 1") || this.#db.one("SELECT 1 AS x FROM hub_kick_outbox WHERE state = 'pending' LIMIT 1")) {
      void ctx.blockConcurrencyWhile(() => this.#sockets.arm());
    }
    if (this.#db.one(`SELECT 1 AS x FROM workspace_l4es WHERE token NOT LIKE '${SEALED}%' LIMIT 1`)) void ctx.blockConcurrencyWhile(() => this.#compute.sealLegacy());
    if (this.#db.one("SELECT 1 AS x FROM workspace_garden LIMIT 1")) void ctx.blockConcurrencyWhile(() => this.#garden.hydrate());
  }

  // ── protected hooks (used by migrations & tests) ────────────────────────

  protected handOff(): void {
    this.#sockets.handOff();
  }

  protected migrateStationMembers(): void {
    migrateStationMembers(this.#db);
  }

  protected migrateFreePlan(): void {
    migrateFreePlan(this.#db);
  }

  protected migrateStationCapFloor(): void {
    migrateStationCapFloor(this.#db);
  }

  /** One delivery to an object (a test makes it fail). */
  protected send(kind: OutboxKind, key: string, body: Delivery): Promise<{ live: boolean }> {
    if (kind === "org_audit") return this.enterprise.sendOutbox(this.env, kind, key, body);
    return kind === "account" ? this.env.ACCOUNTS.getByName(key).deliver(key, body) : this.env.STATIONS.getByName(key).deliver(key, body);
  }

  /** Every delivery under way has got there or failed (the tests' barrier, instead of waiting a while). */
  protected settled(): Promise<void> {
    return this.#sockets.settled();
  }

  /** How many devices `recordDevice` holds unwritten (DirectoryLocks.flushDevices). */
  protected pendingDevicesCount(): number {
    return this.#locks.pendingDevicesCount();
  }

  /** The devices `recordDevice` holds written (at once unless `force` is false: then as the cron's minute does). */
  protected flushDevices(force = true): void {
    this.#locks.flushDevices(force);
  }

  /**
   * Drops station sockets silent at `now`; says whether any station is still connected. The org bindings ended by the
   * Directory's own clock are taken out first, the alarm set for the next to end (directory/orgs.ts
   * `sweepExpiredBindings`).
   */
  protected sweep(now: number): boolean {
    const next = this.enterprise.sweepExpiredBindings(nowSeconds());
    if (next !== null) void this.#sockets.activityExpiry(next * 1000);
    return this.#sockets.sweep(now);
  }

  // ── notifications, sockets, and presence ────────────────────────────────

  seen(sub: string): number {
    return this.#sockets.seen(sub);
  }

  closed(sub: string, gen: number): void {
    this.#sockets.closed(sub, gen);
  }

  tellAll(event: AccountEvent, station: StationEvent | null, how: { ephemeral?: boolean } = {}): void {
    this.#sockets.tellAll(event, station, how);
  }

  tellStations(event: StationEvent): void {
    this.#sockets.tellStations(event);
  }

  modelsMade(etag: string): Promise<void> {
    return this.#sockets.modelsMade(etag);
  }

  tellAdmins(event: AccountEvent): void {
    this.#admin.tellAdmins(event);
  }

  fetch(request: Request): Promise<Response> {
    return this.#sockets.fetch(request);
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return this.#sockets.webSocketMessage(ws, message);
  }

  webSocketClose(ws: WebSocket, code: number): Promise<void> {
    return this.#sockets.webSocketClose(ws, code);
  }

  webSocketError(ws: WebSocket): Promise<void> {
    return this.#sockets.webSocketError(ws);
  }

  alarm(): Promise<void> {
    return this.#sockets.alarm((now) => this.sweep(now));
  }

  // ── accounts and workspaces ─────────────────────────────────────────────

  accountFor(sub: string, email: string): { sub: string; name: string; picture: string } | null {
    return this.#workspaces.accountFor(sub, email);
  }

  identityProfile(sub: string): { blocked: boolean; name: string; picture: string } | null {
    return this.#workspaces.identityProfile(sub);
  }

  ensureIdentityUser(identity: Identity, opts: { matchEmail: boolean }): { sub: string; name: string; picture: string; blocked: boolean } {
    return this.#workspaces.ensureIdentityUser(identity, opts);
  }

  federatedAccount(issuer: string, externalSub: string, email: string, fallback: string) {
    return this.#workspaces.federatedAccount(issuer, externalSub, email, fallback);
  }

  appleAccount(appleSub: string, email: string): { status: "linked" | "conflict"; account: { sub: string; email: string; name: string; picture: string } } | { status: "new" } {
    return this.#workspaces.appleAccount(appleSub, email);
  }

  linkApple(appleSub: string, userSub: string, email: string, refreshToken: string | null): void {
    this.#workspaces.linkApple(appleSub, userSub, email, refreshToken);
  }

  upsertUser(identity: Identity, proof?: EmailProof): void {
    this.#workspaces.upsertUser(identity, proof);
  }

  setOwnPicture(sub: string, picture: unknown): { picture: string } {
    return this.#workspaces.setOwnPicture(sub, picture);
  }

  openToSignIn(workspace: string, open: boolean): void {
    this.#workspaces.openToSignIn(workspace, open);
  }

  joinBySignIn(email: string, role: Role | null = null): Promise<void> {
    return this.#workspaces.joinBySignIn(email, role);
  }

  me(sub: string): { user: MeView | null; workspaces: WorkspaceSummary[]; feedback_latest: Record<string, string>; classic_rev: number } & ReturnType<typeof relays> {
    const view = this.#workspaces.me(sub);
    return { ...view, feedback_latest: this.#feedback.feedbackLatestFor(view.workspaces.map((w) => w.id)) };
  }

  createWorkspace(sub: string, name: string, admin: boolean, code: unknown): WorkspaceView {
    return this.#workspaces.createWorkspace(sub, name, admin, code);
  }

  /** The account's referral code and what its referrals came to (`GET /v1/me/referral`). */
  referral(sub: string, admin: boolean): ReferralView {
    return this.#referrals.referral(sub, admin);
  }

  /** The account names who brought it (`POST /v1/me/referral/claim`). */
  claimReferral(sub: string, code: unknown, admin: boolean): { ok: true; inviter_name: string } {
    return this.#referrals.claim(sub, code, admin);
  }

  workspace(sub: string, id: string): WorkspaceView {
    return this.#workspaces.workspace(sub, id);
  }

  revokeOperatorProvision(sub: string, workspace: string): { ok: true } {
    return this.#workspaces.revokeOperatorProvision(sub, workspace);
  }

  setRelays(sub: string, id: string, input: unknown): WorkspaceView {
    return this.#workspaces.setRelays(sub, id, input);
  }

  setWay(sub: string, id: string, way: unknown, on: unknown): WorkspaceView {
    return this.#workspaces.setWay(sub, id, way, on);
  }

  manages(sub: string, id: string, station?: string): void {
    this.#workspaces.manages(sub, id, station);
  }

  updateWorkspace(sub: string, id: string, input: { name?: unknown; emoji?: unknown; icon?: unknown }): WorkspaceView {
    return this.#workspaces.updateWorkspace(sub, id, input);
  }

  deleteWorkspace(sub: string, id: string): Promise<void> {
    return this.#workspaces.deleteWorkspace(sub, id);
  }

  // ── members, invitations, and roles ─────────────────────────────────────

  addMembers(sub: string, workspace: string, role: Role, emails: unknown, reportsSent = false, seen?: unknown): { joined: string[]; added: string[]; already: string[]; view: WorkspaceView; mail: AddedMail } {
    return this.#members.addMembers(sub, workspace, role, emails, reportsSent, seen);
  }

  mailFailed(workspace: string, emails: string[], sent: string[] = []): void {
    this.#members.mailFailed(workspace, emails, sent);
  }

  removeAdded(sub: string, workspace: string, email: string): WorkspaceView {
    return this.#members.removeAdded(sub, workspace, email);
  }

  invite(sub: string, workspace: string, role: Role, email: string | null, seen?: unknown): Promise<{ token: string; id: string; expires_at: number }> {
    return this.#members.invite(sub, workspace, role, email, seen);
  }

  previewInvitation(token: string, viewerEmail?: string): Promise<{ workspace: string; name: string; role: Role; inviter: string; email: string | null }> {
    return this.#members.previewInvitation(token, viewerEmail);
  }

  acceptInvitation(sub: string, email: string, token: string): Promise<WorkspaceView> {
    return this.#members.acceptInvitation(sub, email, token);
  }

  invitationsFor(email: string): PendingInvitation[] {
    return this.#members.invitationsFor(email);
  }

  acceptById(sub: string, email: string, id: string): Promise<WorkspaceView> {
    return this.#members.acceptById(sub, email, id);
  }

  declineById(email: string, id: string): void {
    this.#members.declineById(email, id);
  }

  revokeInvitation(sub: string, workspace: string, id: string): void {
    this.#members.revokeInvitation(sub, workspace, id);
  }

  setRole(sub: string, workspace: string, target: string, role: Role): Promise<WorkspaceView> {
    return this.#members.setRole(sub, workspace, target, role);
  }

  removeMember(sub: string, workspace: string, target: string): Promise<void> {
    return this.#members.removeMember(sub, workspace, target);
  }

  deleteAccount(sub: string): Promise<{ appleTokens: string[] }> {
    return this.#members.deleteAccount(sub);
  }

  // ── workspace locks ─────────────────────────────────────────────────────

  lock(sub: string, workspace: string, after: number): { head: LockHead | null; entries: unknown[]; movedReturn?: MovedReturn } {
    return this.#locks.lock(sub, workspace, after);
  }

  appendLock(
    sub: string,
    workspace: string,
    entries: unknown,
    replaceMoved?: unknown,
  ): Promise<{ head: LockHead | null } | { refused: string; status: number; head: LockHead | null; entries: any[] }> {
    return this.#locks.appendLock(sub, workspace, entries, replaceMoved);
  }

  personalLockChanged(sub: string, head: LockHead | null, notifyAccount = true): void {
    this.#locks.personalLockChanged(sub, head, notifyAccount);
  }

  userClassicChanged(sub: string, classic: ClassicPrefs, rev: number, notifyPrimary = false): void {
    const normalized = normalizeClassicPrefs(classic);
    const serialized = serializeClassicPrefs(normalized);
    if (Number.isInteger(rev) && rev > 0) {
      const row = this.#db.one("SELECT classic_rev FROM users WHERE sub = ?", sub);
      if (row && (row.classic_rev === null || (row.classic_rev as number) < rev)) {
        this.#db.run("UPDATE users SET classic = ?, classic_rev = ? WHERE sub = ?", serialized, rev, sub);
      }
    }
    if (notifyPrimary) {
      this.#sockets.sendPrimaryAccount(sub, { type: "classic", classic: normalized, rev });
    }
  }

  /** Returns aggregate non-PII Classic mode adoption counts over `users`. */
  classicAdoptionStats(): ClassicAdoptionStats {
    const now = nowSeconds();
    const activeWindow = 7 * 86_400;
    const validObj = (expr: string) =>
      `CASE WHEN classic IS NOT NULL THEN CASE WHEN json_valid(classic) THEN CASE WHEN json_type(classic) = 'object' THEN (${expr}) ELSE 0 END ELSE 0 END ELSE 0 END`;
    const isTrue = (id: ClassicSwitchId) => `CASE WHEN json_type(classic, '$.${id}') = 'true' THEN 1 ELSE 0 END`;
    const anySwitch = `CASE WHEN ${CLASSIC_SWITCH_IDS.map((id) => `json_type(classic, '$.${id}') = 'true'`).join(" OR ")} THEN 1 ELSE 0 END`;
    const switchCols = CLASSIC_SWITCH_IDS.map((id) => `COALESCE(SUM(${validObj(isTrue(id))}), 0) AS s_${id}`).join(", ");
    const row = this.#db.one(
      `SELECT COUNT(*) AS users_total,
        COALESCE(SUM(CASE WHEN last_seen > 0 AND ? - last_seen < ${activeWindow} THEN 1 ELSE 0 END), 0) AS users_active_7d,
        COALESCE(SUM(${validObj(anySwitch)}), 0) AS users_enabled,
        COALESCE(SUM(CASE WHEN last_seen > 0 AND ? - last_seen < ${activeWindow} THEN ${validObj(anySwitch)} ELSE 0 END), 0) AS users_enabled_active_7d,
        ${switchCols}
      FROM users`,
      now,
      now,
    )!;
    const switches = Object.fromEntries(
      CLASSIC_SWITCH_IDS.map((id) => [id, Number(row[`s_${id}`] ?? 0)]),
    ) as Record<ClassicSwitchId, number>;
    return {
      users_total: Number(row.users_total ?? 0),
      users_enabled: Number(row.users_enabled ?? 0),
      users_active_7d: Number(row.users_active_7d ?? 0),
      users_enabled_active_7d: Number(row.users_enabled_active_7d ?? 0),
      switches,
    };
  }

  clearLock(
    sub: string,
    workspace: string,
    genesis?: string,
    head?: string,
    resets?: unknown,
  ): Promise<{ ok: true } | { refused: string; status: number; head: LockHead | null; entries: any[] }> {
    return this.#locks.clearLock(sub, workspace, genesis, head, resets);
  }

  recordDevice(sub: string, workspace: string, device: string, said: { base?: string; kind?: string; label?: string }): ReturnType<typeof relays> {
    return this.#locks.recordDevice(sub, workspace, device, said);
  }

  /** A device's ask for a credential, in one call (the one object every ask waits its turn on: two calls of it were each
   * ask's, its queue 5 s long when a device's endpoints asked together, 2026-11-23): the asker's role, refusing one who
   * is not a member before anything is kept, then the device kept as recordDevice keeps it and the relays it is told.
   * `account`: the asker's email and name as they are now, which the credential names (its access token may be from
   * before they changed). */
  credentialDevice(sub: string, workspace: string, device: string, said: { base?: string; kind?: string; label?: string }): { role: Role; account?: { email: string; name: string }; credential_expires_at?: number } & ReturnType<typeof relays> {
    const role = this.#stations.memberRole(sub, workspace);
    const limit = this.enterprise.checkCredentialAllowed(sub, workspace);
    const user = this.#db.one("SELECT email, name FROM users WHERE sub = ?", sub);
    return { role: limit?.role ?? role, ...(user ? { account: { email: String(user.email), name: String(user.name) } } : {}), ...(limit?.expiresAt !== undefined ? { credential_expires_at: limit.expiresAt } : {}), ...this.#locks.recordDevice(sub, workspace, device, said) };
  }

  devices(sub: string, workspace: string): { devices: DeviceView[] } {
    return this.#locks.devices(sub, workspace);
  }

  requestLock(sub: string, workspace: string, input: Record<string, unknown>): Promise<LockRequestView> {
    return this.#locks.requestLock(sub, workspace, input);
  }

  lockRequestNotify(sub: string, workspace: string, base: string): { notify?: LockRequestNotify; cooled?: true } {
    return this.#locks.lockRequestNotify(sub, workspace, base);
  }

  readyLockRequest(sub: string, workspace: string, base: string): { notify?: LockRequestNotify; cooled?: true; off?: true } {
    return this.#locks.readyLockRequest(sub, workspace, base);
  }

  lockRequests(sub: string, workspace: string): Promise<{ requests: LockRequestView[] }> {
    return this.#locks.lockRequests(sub, workspace);
  }

  dropLockRequest(sub: string, workspace: string, base: string): void {
    this.#locks.dropLockRequest(sub, workspace, base);
  }

  // ── stations, revocations, and push ─────────────────────────────────────

  mayEnroll(sub: string, workspace: string, rig: boolean): void {
    this.#stations.mayEnroll(sub, workspace, rig);
  }
  createEnrollment(sub: string, workspace: string, name: string, alone = false, station: string | null = null): Promise<{ token: string; expires_at: number }> {
    return this.#stations.createEnrollment(sub, workspace, name, alone, station);
  }

  createRigEnrollment(sub: string, workspace: string, name: string): Promise<{ token: string; expires_at: number }> {
    return this.#stations.createRigEnrollment(sub, workspace, name);
  }

  provisionKeys(sub: string, workspace: string, revealWorkspace = false, allowOperatorProvision = false): ProvisionKeyView[] {
    return this.#stations.provisionKeys(sub, workspace, revealWorkspace, allowOperatorProvision);
  }

  createProvisionKey(sub: string, workspace: string, name: unknown, days?: unknown, revealWorkspace = false, auditBy?: string, allowOperatorProvision = false): Promise<ProvisionKeyView & { key: string }> {
    return this.#stations.createProvisionKey(sub, workspace, name, days, revealWorkspace, auditBy, allowOperatorProvision);
  }

  revokeProvisionKey(sub: string, workspace: string, keyId: unknown, revealWorkspace = false, auditBy?: string, allowOperatorProvision = false): { id: string; name: string; prefix: string; revoked: boolean } {
    return this.#stations.revokeProvisionKey(sub, workspace, keyId, revealWorkspace, auditBy, allowOperatorProvision);
  }

  verifyProvisionKey(keyHash: string): { key_id: string; name: string; prefix: string; workspace: string; workspace_name: string; expires_at: number | null } | null {
    return this.#stations.verifyProvisionKey(keyHash);
  }

  createProvisionedEnrollment(keyHash: string, name: unknown): Promise<{ workspace: string; token: string; expires_at: number } | null> {
    return this.#stations.createProvisionedEnrollment(keyHash, name);
  }

  enroll(token: string, station: string, version: string | null, join = false, locks = false, rig = false, caps = ""): Promise<{ workspace: string; workspace_name: string; name: string; home: string; alone?: true; rig?: { owner: string; owner_email: string; owner_name: string } }> {
    return this.#stations.enroll(token, station, version, join, locks, rig, caps);
  }

  updateStation(sub: string, workspace: string, station: string, input: { name?: unknown; emoji?: unknown; icon?: unknown }): WorkspaceView {
    return this.#stations.updateStation(sub, workspace, station, input);
  }

  setStationMode(sub: string, workspace: string, station: string, mode: unknown): Promise<WorkspaceView> {
    return this.#stations.setStationMode(sub, workspace, station, mode);
  }

  removeStation(sub: string, workspace: string, station: string): Promise<WorkspaceView> {
    return this.#stations.removeStation(sub, workspace, station);
  }

  isStation(station: string): boolean {
    return this.#stations.isStation(station);
  }

  isStationOnline(station: string): boolean {
    return this.#sockets.presence(station).length > 0;
  }

  stationConnected(station: string, version: string | null, caps = ""): { frame: string | null; gen: number } {
    return this.#stations.stationConnected(station, version, caps);
  }

  stationState(station: string): string | null {
    return this.#stations.stationState(station);
  }

  stationLeft(station: string, gen: number): void {
    this.#stations.stationLeft(station, gen);
  }

  stationSaid(station: string, message: string): Promise<string[]> {
    return this.#stations.stationSaid(station, message);
  }

  stationPersonLockAsks(station: string, message: string) {
    return this.#stations.stationPersonLockAsks(station, message);
  }

  memberRole(sub: string, workspace: string): Role {
    return this.#stations.memberRole(sub, workspace);
  }

  revokeSessions(sub: string, sids: string[] | null): Promise<void> {
    return this.#stations.revokeSessions(sub, sids);
  }

  async registerActivity(sub: string, sid: string, registration: LiveRegistration, now: number = registration.revision): Promise<LivePush[] | null> {
    const pushes = saveActivity(this.#db, sub, sid, registration, now);
    if (!pushes) return null;
    await this.#sockets.activityExpiry(registration.expires);
    return pushes;
  }

  advanceActivities(station: string, workspace: string, changes: LiveChange[], now: number): LivePush[] {
    return activityPushes(this.#db, station, workspace, changes, now);
  }

  dropActivity(token: string): void {
    // A delayed 410 for the old token cannot remove a rotation.
    dropActivity(this.#db, token);
  }

  completeActivityEnd(sub: string, sid: string, group: string, timestamp: number): void {
    completeActivityEnd(this.#db, sub, sid, group, timestamp);
  }

  registerPush(sub: string, sid: string, device: PushDevice, lang: Lang = "zh", shows: Shows | null = null, product: string | null = null, order: PushOrder | null = null): void {
    this.#stations.registerPush(sub, sid, device, lang, shows, product, order);
  }

  pushLanguage(sub: string, sid: string, kind: PushDevice["kind"], address: string, change?: { id: string; ticket: string; from: string; lang: Lang }) {
    return this.#stations.pushLanguage(sub, sid, kind, address, change);
  }

  unregisterPush(sub: string, device: { endpoint: string } | { token: string }, order: PushOrder | null = null): void {
    this.#stations.unregisterPush(sub, device, order);
  }

  pushApps(took: { id: string; token: string; app: string; kind?: "fcm" | "apns"; sandbox?: boolean }[]): void {
    this.#stations.pushApps(took);
  }

  dropPush(devices: PushDevice[]): void {
    this.#stations.dropPush(devices);
  }

  pushTargets(station: string, emails: string[], wanted: string | null = null, includeManagers = false): { workspace: string; devices: Record<string, PushRegistration[]>; managers?: PushRegistration[]; moved?: MovedApp[]; normalDevices?: Record<string, PushRegistration[]>; normalManagers?: PushRegistration[] } | null {
    return this.#stations.pushTargets(station, emails, wanted, includeManagers);
  }

  // ── relays ──────────────────────────────────────────────────────────────

  meshRelays(): MeshRelay[] {
    return this.#relays.meshRelays();
  }

  meshRelayRegister(body: unknown, signature: unknown, enroll: boolean): Promise<MeshRelay> {
    return this.#relays.meshRelayRegister(body, signature, enroll);
  }

  meshRelayRemove(node: unknown): void {
    this.#relays.meshRelayRemove(node);
  }

  relaysNow(): Relays {
    return this.#relays.relaysNow();
  }

  relayList(): { own: string; relays: RelayListed[]; tokens: { name: string; url: string | null; target: string | null; expires_at: number }[] } {
    return this.#relays.relayList();
  }

  relayTokenRevoke(id: unknown): { revoked: true } {
    return this.#relays.relayTokenRevoke(id);
  }

  relayPut(by: string, input: RelayTokenInput): Listed {
    return this.#relays.relayPut(by, input);
  }

  relayRemove(url: unknown): void {
    this.#relays.relayRemove(url);
  }

  relayToken(by: string, input: RelayTokenInput): Promise<{ token: string; name: string; url: string | null; expires_at: number }> {
    return this.#relays.relayToken(by, input);
  }

  relayEnrolled(token: unknown, said: unknown): Promise<{ url: string; name: string; secret: string }> {
    return this.#relays.relayEnrolled(token, said);
  }

  relayHeard(secretHash: string | null, named: string, from: string | null, nowUrl?: string | null): { kind: "ok"; url: string } | { kind: "move"; fromUrl: string; toUrl: string; checkedSeq: number } {
    return this.#relays.relayHeard(secretHash, named, from, nowUrl);
  }

  async relayCommitMove(secretHash: string, fromUrl: string, toUrl: string, from: string | null, lastSampled: number | null, checkedSeq: number): Promise<{ url: string; moved: boolean }> {
    return this.#relays.relayCommitMove(secretHash, fromUrl, toUrl, from, lastSampled, checkedSeq);
  }

  relayQuarantineState(): { own: string; relays: RelayQuarantineRow[] } {
    return this.#relays.relayQuarantineState();
  }

  relaySetQuarantined(changes: QuarantineChange[]): QuarantineChange[] {
    return this.#relays.relaySetQuarantined(changes);
  }

  // ── admin, operators, audit, and move ───────────────────────────────────

  noteOperator(sub: string, email: string): void {
    this.#admin.noteOperator(sub, email);
  }

  isAdminAccount(sub: string): boolean {
    return this.#admin.isAdminAccount(sub);
  }

  moveExport(): Record<string, Row[]> {
    return this.#admin.moveExport();
  }

  moveImport(tables: Record<string, Row[]>): Promise<Record<string, number>> {
    return this.#admin.moveImport(tables);
  }

  moveAccounts(): string[] {
    return this.#admin.moveAccounts();
  }

  recordAudit(actor: string, action: string, target = "", detail = ""): void {
    this.#admin.recordAudit(actor, action, target, detail);
  }

  auditName(ref: string): string {
    return this.#admin.auditName(ref);
  }

  adminAudit(): AdminAuditEntry[] {
    return this.#admin.adminAudit();
  }

  adminUsers(): AdminUser[] {
    return this.#admin.adminUsers();
  }

  setMayCreate(sub: string, on: boolean): { sub: string; may_create: boolean } {
    return this.#admin.setMayCreate(sub, on);
  }

  adminPending(): AdminPending[] {
    return this.#admin.adminPending();
  }

  setPending(by: string, email: unknown, beta: boolean | null | undefined, mayCreate: boolean | null | undefined): { email: string; sub: string | null } {
    return this.#admin.setPending(by, email, beta, mayCreate);
  }

  removePending(email: unknown): { ok: true; removed: boolean } {
    return this.#admin.removePending(email);
  }

  setBlocked(sub: string, on: boolean): void {
    this.#admin.setBlocked(sub, on);
  }

  setBeta(sub: string, on: boolean): { sub: string; beta: boolean } {
    return this.#admin.setBeta(sub, on);
  }

  isBeta(sub: string): boolean {
    return this.#admin.isBeta(sub);
  }

  adminDeleteWorkspace(id: string, actor = "admin-token"): Promise<void> {
    return this.#admin.adminDeleteWorkspace(id, actor);
  }

  adminCreateWorkspace(by: string, input: AdminCreateWorkspaceInput, auditBy: string): Promise<AdminCreatedWorkspace> {
    return this.#admin.adminCreateWorkspace(by, input, auditBy);
  }

  adminSetLimits(workspace: string, input: { members?: unknown; stations?: unknown; reset?: unknown }): { members: number; stations: number; reset?: true } {
    return this.#admin.adminSetLimits(workspace, input);
  }

  adminEnrollment(by: string, workspace: string, name: unknown): Promise<{ token: string; expires_at: number }> {
    return this.#admin.adminEnrollment(by, workspace, name);
  }

  adminAddOwners(by: string, workspace: string, emails: unknown): { joined: string[]; added: string[]; already: string[]; mail: AddedMail } {
    return this.#admin.adminAddOwners(by, workspace, emails);
  }

  adminSetWorkspaceUiConfig(workspace: string, input: unknown): { id: string; ui_config: WorkspaceUiPolicy | null } {
    return this.#admin.adminSetWorkspaceUiConfig(workspace, input);
  }

  adminRemoveAdded(workspace: string, email: unknown): { ok: true } {
    return this.#admin.adminRemoveAdded(workspace, email);
  }

  adminWorkspaces(): AdminWorkspace[] {
    return this.#admin.adminWorkspaces();
  }

  // ── the console a page at a time (directory/admin-pages.ts) ──

  adminOverview(fixes?: { number: number; version: number; parts: string[] }[]): AdminOverview {
    if (fixes) this.#feedback.markFixed(fixes);
    return this.#pages.adminOverview();
  }

  adminLocks(): AdminLocksInventory {
    return this.#admin.adminLocks();
  }

  adminUsersPage(ask: PageAsk): PageOf<"users", AdminUser> & { pending: AdminPending[] } {
    return this.#pages.adminUsersPage(ask);
  }

  adminWorkspacesPage(ask: PageAsk): PageOf<"workspaces", AdminWorkspace> & { newest_version: string | null } {
    return this.#pages.adminWorkspacesPage(ask);
  }

  adminInviteCodesPage(ask: PageAsk, redact: boolean): PageOf<"codes", InviteCodeView> & { next_expiry: number | null } {
    return this.#pages.adminInviteCodesPage(ask, redact);
  }

  adminUser(id: string): { user: AdminUser; workspaces: AdminWorkspace[]; codes: InviteCodeView[] } | { pending: AdminPending } {
    return this.#pages.adminUser(id);
  }

  adminWorkspace(id: string): { workspace: AdminWorkspace; users: { sub: string; last_seen: number | null }[]; newest_version: string | null } {
    return this.#pages.adminWorkspace(id);
  }

  adminDevices(id: string, days = 31): { devices: DeviceView[]; members: { sub: string; email: string; role: Role }[] } {
    return this.#locks.adminDevices(id, days);
  }

  adminLoad(): DirectoryLoad {
    return this.#admin.adminLoad();
  }

  inviteCodes(usedBy: string | null = null, codes: readonly string[] | null = null): InviteCodeView[] {
    return this.#admin.inviteCodes(usedBy, codes);
  }

  createInviteCode(sub: string, note: unknown, days: unknown, beta = false): InviteCodeView {
    return this.#admin.createInviteCode(sub, note, days, beta);
  }

  revokeInviteCode(value: string): void {
    this.#admin.revokeInviteCode(value);
  }

  adminKeys(): AdminKeyView[] {
    return this.#admin.adminKeys();
  }

  createAdminKey(sub: string, email: string, name: unknown, days?: unknown, scopes?: unknown): Promise<AdminKeyView & { key: string }> {
    return this.#admin.createAdminKey(sub, email, name, days, scopes);
  }

  /** Scoped admin API key creation RPC: absent on older Directory DOs so callers fail closed before writing under version skew. */
  createScopedAdminKey(sub: string, email: string, name: unknown, days: unknown, scopes: readonly AdminKeyScope[]): Promise<AdminKeyView & { key: string }> {
    return this.#admin.createAdminKey(sub, email, name, days, scopes);
  }

  revokeAdminKey(id: unknown, auditBy?: string): { id: string; name: string; prefix: string; revoked: boolean } {
    return this.#admin.revokeAdminKey(id, auditBy);
  }

  verifyAdminKey(keyHash: string): { id: string; name: string; prefix: string; scopes: AdminKeyScope[]; created_by: string; created_by_email: string } | null {
    return this.#admin.verifyAdminKey(keyHash);
  }

  // ── Monoid Hub (admin-managed config, workspace allowlist, dynamic ML-DSA-87 signing keys) ──

  hubKeys(): { keys: HubPublicKeyEntry[] } {
    return this.#hub.keys();
  }

  adminHubConfig(): AdminHubConfig {
    return this.#hub.adminConfig(this.env.PUBLIC_ORIGIN);
  }

  adminSetHubConfig(by: string, input: { url?: unknown; mode?: unknown }): AdminHubConfig {
    return this.#hub.setConfig(by, input, this.env.PUBLIC_ORIGIN.startsWith("http://"), this.env.PUBLIC_ORIGIN);
  }

  adminRotateHubKey(by: string, force = false): AdminHubConfig {
    return this.#hub.rotateKey(by, this.env.PUBLIC_ORIGIN, force);
  }

  workspaceL4es(sub: string, workspace: string) {
    return this.#compute.l4es(sub, workspace);
  }

  l4esBeginGrant(sub: string, workspace: string, url: string, state: string, verifier: string) {
    return this.#compute.beginGrant(sub, workspace, url, state, verifier);
  }

  l4esGrantWorkspace(state: string) {
    return this.#compute.grantWorkspace(state);
  }

  l4esTakeGrant(sub: string, workspace: string, state: string) {
    return this.#compute.takeGrant(sub, workspace, state);
  }

  l4esConnect(sub: string, workspace: string, granted: Parameters<DirectoryCompute["connect"]>[2], options?: { structured?: boolean }) {
    return this.#compute.connect(sub, workspace, granted, options);
  }

  l4esRetired(limit: number) {
    return this.#compute.retired(limit);
  }

  l4esRevoked(tokens: string[]) {
    return this.#compute.revoked(tokens);
  }

  l4esDisconnect(sub: string, workspace: string) {
    return this.#compute.disconnect(sub, workspace);
  }

  gardenWorkspaceName(sub: string, workspace: string) {
    return this.#garden.workspaceName(sub, workspace);
  }

  gardenBeginGrant(sub: string, workspace: string, input: Parameters<DirectoryGarden["beginGrant"]>[2]) {
    return this.#garden.beginGrant(sub, workspace, input);
  }

  gardenReadGrant(sub: string, workspace: string) {
    return this.#garden.readGrant(sub, workspace);
  }

  gardenDeleteGrant(workspace: string, sub: string, sealed: string) {
    return this.#garden.deleteGrant(workspace, sub, sealed);
  }

  gardenConnect(sub: string, workspace: string, granted: Parameters<DirectoryGarden["connect"]>[2]) {
    return this.#garden.connect(sub, workspace, granted);
  }

  gardenFiles(sub: string, workspace: string, files: unknown) {
    return this.#garden.setFiles(sub, workspace, files);
  }

  gardenDisconnect(sub: string, workspace: string) {
    return this.#garden.disconnect(sub, workspace);
  }

  createManaged(sub: string, workspace: string, size: ManagedSize, system: ManagedSystem) {
    return this.#compute.createManaged(sub, workspace, size, system);
  }

  managedMade(workspace: string, id: string, externalId: number) {
    return this.#compute.managedMade(workspace, id, externalId);
  }

  recoverSandbox(workspace: string, id: string, station: string, externalId: number) {
    return this.#compute.recoverSandbox(workspace, id, station, externalId);
  }

  managedFailed(workspace: string, id: string, leftAtProvider: boolean) {
    return this.#compute.managedFailed(workspace, id, leftAtProvider);
  }

  managedStarting(limit: number) {
    return this.#compute.starting(limit);
  }

  managedUnstarted(workspace: string, id: string, code: Unstarted, why: string | null) {
    return this.#compute.managedUnstarted(workspace, id, code, why);
  }

  managedDeleting(sub: string, workspace: string, id: string) {
    return this.#compute.deleting(sub, workspace, id);
  }

  managedDeleted(sub: string, workspace: string, id: string) {
    return this.#compute.deleted(sub, workspace, id);
  }

  hubWakeTarget(jwt: string, bodySha256B64: string, workspace: string, station: string) {
    return this.#hub.wakeTarget(
      jwt,
      bodySha256B64,
      workspace,
      station,
      this.env.PUBLIC_ORIGIN,
      this.env.PUBLIC_ORIGIN.startsWith("http://"),
    );
  }

  verifyHubLoad(jwt: string, bodySha256B64: string): Promise<"ok" | "unauthorized" | "unavailable"> {
    return this.#hub.verifyHubLoad(
      jwt,
      bodySha256B64,
      this.env.PUBLIC_ORIGIN,
      this.env.PUBLIC_ORIGIN.startsWith("http://"),
    );
  }

  adminSetWorkspaceHub(workspace: string, enabled: boolean, transportMode?: unknown) {
    return this.#hub.setWorkspaceHub(workspace, enabled, transportMode);
  }

  hubTokenContextForUser(sub: string, requestedWs: string | null): HubTokenMaterial {
    return this.#hub.tokenMaterialForUser(sub, requestedWs);
  }

  hubTokenContextForStation(station: string): HubTokenMaterial {
    return this.#hub.tokenMaterialForStation(station);
  }

  // ── bug reports (feedback) ──────────────────────────────────────────────

  addFeedback(input: FeedbackInput): { id: string; number: number; duplicate: boolean } | null {
    return this.#feedback.addFeedback(input);
  }

  /** The console's reports; `fixes` (the changelog's) marked first, in this one call (api.ts feedbackList). */
  adminFeedback(slim = false, fixes?: { number: number; version: number; parts: string[] }[]): AdminFeedback[] {
    if (fixes) this.#feedback.markFixed(fixes);
    return this.#feedback.adminFeedback(slim);
  }

  adminFeedbackItem(idOrRef: string, fixes?: { number: number; version: number; parts: string[] }[]): AdminFeedback {
    if (fixes) this.#feedback.markFixed(fixes);
    return this.#feedback.adminFeedbackItem(idOrRef);
  }

  setFeedbackStatus(id: string, status: FeedbackStatus): void {
    this.#feedback.setFeedbackStatus(id, status);
  }

  markFixed(fixes: { number: number; version: number; parts: string[] }[]): void {
    this.#feedback.markFixed(fixes);
  }

  fixedForStation(station: string, fixes: { number: number; version: number; parts: string[] }[], told: string[]): { desktopPlatform: string | null; id: string; number: number; title: string; channel: "stable" | "beta"; version: number; parts: Part[]; session: string | null; thread: string | null }[] {
    this.#feedback.markFixed(fixes);
    if (told.length) this.#feedback.toldFixed(station, told);
    return this.#feedback.fixedUntold(station);
  }

  fixedUntold(station: string): { desktopPlatform: string | null; id: string; number: number; title: string; channel: "stable" | "beta"; version: number; parts: Part[]; session: string | null; thread: string | null }[] {
    return this.#feedback.fixedUntold(station);
  }

  replyToFeedback(id: string, by: string, text: string): { id: string; delivery: "pending" } | { undeliverable: "no_station" | "no_chat" } {
    return this.#feedback.replyToFeedback(id, by, text);
  }

  reporterReply(station: string, number: number, text: string, session: string | null): { id: string } | null {
    return this.#feedback.reporterReply(station, number, text, session);
  }

  feedbackOf(sub: string, workspace: string): { feedback: WorkspaceFeedback[] } {
    return this.#feedback.feedbackOf(sub, workspace);
  }

  memberFeedbackReply(sub: string, workspace: string, id: string, text: string): { id: string } {
    return this.#feedback.memberFeedbackReply(sub, workspace, id, text);
  }

  toldFixed(station: string, ids: string[]): void {
    this.#feedback.toldFixed(station, ids);
  }

  /** Read-only authorization for `rig_revoke.put`: `sender` is a full station in `workspace` and `rig` is a rig of `sub` in `workspace`. */
  rigRevokeAuthorize(sender: string, workspace: string, rig: string, sub: string): boolean {
    return this.#stations.rigRevokeAuthorize(sender, workspace, rig, sub);
  }
}

export class Directory extends CoreDirectory {}

/** Each directory's calls since they were last kept, by `hour family`: counted in memory, so a call that only reads writes nothing. */
const counted = new WeakMap<CoreDirectory, Map<string, number>>();
export function countDirectoryCalls(target: CoreDirectory): void {
  for (const name of Object.getOwnPropertyNames(target)) {
    const prototype = target as unknown as Record<string, unknown>;
    const method = prototype[name];
    if (name === "createEnterprise" || UNCOUNTED.has(name) || typeof method !== "function") continue;
    const family = FAMILIES[name] ?? "other";
    prototype[name] = function (this: CoreDirectory, ...args: unknown[]) {
      const counts = counted.get(this) ?? counted.set(this, new Map()).get(this)!;
      const k = `${Math.floor(nowSeconds() / 3600)} ${family}`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
      return (method as (...a: unknown[]) => unknown).apply(this, args);
    };
  }
}
countDirectoryCalls(CoreDirectory.prototype);
