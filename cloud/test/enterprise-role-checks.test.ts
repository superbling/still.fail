import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { digest } from "../src/auth.ts";
import type { DirectoryHost } from "../src/directory/db.ts";
import { DirectoryMembers } from "../src/directory/members.ts";
import { initSchema } from "../src/directory/schema.ts";
import { DirectoryError, fail } from "../src/directory/types.ts";
import { DirectoryWorkspaces } from "../src/directory/workspaces.ts";
import { NO_ENTERPRISE, type DirectoryEnterprise } from "../src/enterprise.ts";
import type { Env } from "../src/env.ts";
import type { Role, WorkspaceView } from "../src/types.ts";
import { directoryDb } from "./_directory-db.ts";

function makeFixture(
  enterprise: Partial<DirectoryEnterprise>,
  opts?: { lockMembers?: (workspace: string) => Map<string, Role> | null },
) {
  const sqlite = new DatabaseSync(":memory:");
  const db = directoryDb(sqlite, {
    PUBLIC_ORIGIN: "https://app.still.fail",
    RELAY_URL: "https://relay.still.fail",
  } as unknown as Env);
  initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });
  db.enterprise = { ...NO_ENTERPRISE, ...enterprise };

  const revoked: Array<[string, string, string]> = [];
  const changed: string[] = [];
  const host = {
    meshRelays: () => [],
    hubUrlFor: () => undefined,
    lockHead: () => null,
    locked: () => false,
    lockMembers: (workspace: string) => opts?.lockMembers?.(workspace) ?? null,
    lockRequestCount: () => 0,
    memberCap: () => 20,
    seats: (workspace: string) =>
      (db.one("SELECT COUNT(*) AS n FROM members WHERE workspace = ?", workspace)!.n as number)
      + (db.one("SELECT COUNT(*) AS n FROM added WHERE workspace = ?", workspace)!.n as number),
    changed(workspace: string) {
      changed.push(workspace);
      return null;
    },
    view: (_sub: string, workspace: string) => ({ id: workspace }) as WorkspaceView,
    notifyStationPeers() {},
    wakePersonLocks() {},
    tell() {},
    sendState() {},
    adminChanged() {},
    revoke(workspace: string, kind: string, id: string) {
      revoked.push([workspace, kind, id]);
    },
    enqueueHubKickTx: () => false,
    delivered: async () => {},
    forgetMailRetry() {},
    betaTold() {},
  } as unknown as DirectoryHost;

  const members = new DirectoryMembers(db, host);
  const workspaces = new DirectoryWorkspaces(db, host);
  return { sqlite, db, members, workspaces, revoked, changed };
}

test("acceptInvitation passes role to checkAdmits and enforces checkMemberRoleChange on promotions", async (t) => {
  const admits: Array<[string, string[], string[], Role | undefined]> = [];
  const roleChanges: Array<[string, string, Role]> = [];
  const writable: string[] = [];
  const f = makeFixture({
    checkWorkspaceWritable(workspace) {
      writable.push(workspace);
    },
    checkAdmits(workspace, emails, subs, role) {
      admits.push([workspace, emails, subs, role]);
      if (subs.includes("sub_guest") && role !== "member") fail(403, "guest_role_forbidden");
    },
    checkMemberRoleChange(workspace, sub, role) {
      roleChanges.push([workspace, sub, role]);
      if (sub === "sub_guest" && role !== "member") fail(403, "guest_role_forbidden");
    },
  });
  t.after(() => f.sqlite.close());

  f.sqlite.exec(`INSERT INTO users (sub, email, email_lower, name, created_at) VALUES
    ('sub_owner', 'owner@example.test', 'owner@example.test', 'Owner', 1),
    ('sub_guest', 'guest@example.test', 'guest@example.test', 'Guest', 1);
    INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('ws', 'Org WS', 'sub_owner', 1);
    INSERT INTO members (workspace, sub, role, added_at) VALUES ('ws', 'sub_owner', 'owner', 1);`);

  const now = Math.floor(Date.now() / 1000);
  const adminTok = "open-admin-token";
  const memberTok = "open-member-token";
  f.db.run(
    "INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES (?, 'ws', ?, 'admin', NULL, 'sub_owner', ?)",
    "inv_admin",
    await digest(adminTok),
    now + 3600,
  );
  f.db.run(
    "INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES (?, 'ws', ?, 'member', NULL, 'sub_owner', ?)",
    "inv_member",
    await digest(memberTok),
    now + 3600,
  );

  // Open admin link refused for a new guest account because checkAdmits sees role="admin"; link stays intact.
  await assert.rejects(
    () => f.members.acceptInvitation("sub_guest", "guest@example.test", adminTok),
    (err: unknown) => err instanceof DirectoryError && err.status === 403 && err.code === "guest_role_forbidden",
  );
  assert.deepEqual(admits, [["ws", [], ["sub_guest"], "admin"]]);
  assert.equal(f.db.one("SELECT role FROM members WHERE workspace = 'ws' AND sub = 'sub_guest'"), undefined);
  assert.ok(f.db.one("SELECT id FROM invitations WHERE id = 'inv_admin'"));

  // Joining via open member link succeeds because checkAdmits sees role="member".
  await f.members.acceptInvitation("sub_guest", "guest@example.test", memberTok);
  assert.equal(f.db.one("SELECT role FROM members WHERE workspace = 'ws' AND sub = 'sub_guest'")?.role, "member");

  // Existing member accepting an open admin link hits checkMemberRoleChange; refused without consuming link or raising role.
  await assert.rejects(
    () => f.members.acceptInvitation("sub_guest", "guest@example.test", adminTok),
    (err: unknown) => err instanceof DirectoryError && err.status === 403 && err.code === "guest_role_forbidden",
  );
  assert.deepEqual(roleChanges, [["ws", "sub_guest", "admin"]]);
  assert.equal(f.db.one("SELECT role FROM members WHERE workspace = 'ws' AND sub = 'sub_guest'")?.role, "member");
  assert.ok(f.db.one("SELECT id FROM invitations WHERE id = 'inv_admin'"));

  // Existing owner opening a non-raising member link calls checkWorkspaceWritable only (no checkMemberRoleChange) and leaves open link intact.
  const memberTok2 = "open-member-token-2";
  f.db.run(
    "INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES (?, 'ws', ?, 'member', NULL, 'sub_owner', ?)",
    "inv_member_2",
    await digest(memberTok2),
    now + 3600,
  );
  await f.members.acceptInvitation("sub_owner", "owner@example.test", memberTok2);
  assert.deepEqual(writable, ["ws"]);
  assert.deepEqual(roleChanges, [["ws", "sub_guest", "admin"]]);
  assert.ok(f.db.one("SELECT id FROM invitations WHERE id = 'inv_member_2'"));
});

test("acceptById passes role to checkAdmits and enforces checkMemberRoleChange on promotions", async (t) => {
  const admits: Array<[string, string[], string[], Role | undefined]> = [];
  const roleChanges: Array<[string, string, Role]> = [];
  const writable: string[] = [];
  const f = makeFixture({
    checkWorkspaceWritable(workspace) {
      writable.push(workspace);
    },
    checkAdmits(workspace, emails, subs, role) {
      admits.push([workspace, emails, subs, role]);
      if (subs.includes("sub_guest") && role !== "member") fail(403, "guest_role_forbidden");
    },
    checkMemberRoleChange(workspace, sub, role) {
      roleChanges.push([workspace, sub, role]);
      if (sub === "sub_guest" && role !== "member") fail(403, "guest_role_forbidden");
    },
  });
  t.after(() => f.sqlite.close());

  f.sqlite.exec(`INSERT INTO users (sub, email, email_lower, name, created_at) VALUES
    ('sub_owner', 'owner@example.test', 'owner@example.test', 'Owner', 1),
    ('sub_guest', 'guest@example.test', 'guest@example.test', 'Guest', 1);
    INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('ws', 'Org WS', 'sub_owner', 1);
    INSERT INTO members (workspace, sub, role, added_at) VALUES ('ws', 'sub_owner', 'owner', 1);`);

  const now = Math.floor(Date.now() / 1000);
  f.db.run(
    "INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES ('inv_admin', 'ws', 'h1', 'admin', 'guest@example.test', 'sub_owner', ?)",
    now + 3600,
  );
  f.db.run(
    "INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES ('inv_member', 'ws', 'h2', 'member', 'guest@example.test', 'sub_owner', ?)",
    now + 3600,
  );

  // New guest refused for admin invite by id; invite preserved.
  await assert.rejects(
    () => f.members.acceptById("sub_guest", "guest@example.test", "inv_admin"),
    (err: unknown) => err instanceof DirectoryError && err.status === 403 && err.code === "guest_role_forbidden",
  );
  assert.deepEqual(admits, [["ws", [], ["sub_guest"], "admin"]]);
  assert.ok(f.db.one("SELECT id FROM invitations WHERE id = 'inv_admin'"));

  // Guest joins via member invite by id.
  await f.members.acceptById("sub_guest", "guest@example.test", "inv_member");
  assert.equal(f.db.one("SELECT role FROM members WHERE workspace = 'ws' AND sub = 'sub_guest'")?.role, "member");

  // Existing member refused promotion via admin invite by id; invite preserved and role unchanged.
  await assert.rejects(
    () => f.members.acceptById("sub_guest", "guest@example.test", "inv_admin"),
    (err: unknown) => err instanceof DirectoryError && err.status === 403 && err.code === "guest_role_forbidden",
  );
  assert.deepEqual(roleChanges, [["ws", "sub_guest", "admin"]]);
  assert.equal(f.db.one("SELECT role FROM members WHERE workspace = 'ws' AND sub = 'sub_guest'")?.role, "member");
  assert.ok(f.db.one("SELECT id FROM invitations WHERE id = 'inv_admin'"));

  // Non-raising targeted invite still checks workspace writability only and clears the invitation.
  f.db.run(
    "INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES ('inv_owner_member', 'ws', 'h3', 'member', 'owner@example.test', 'sub_owner', ?)",
    now + 3600,
  );
  await f.members.acceptById("sub_owner", "owner@example.test", "inv_owner_member");
  assert.deepEqual(writable, ["ws"]);
  assert.equal(f.db.one("SELECT id FROM invitations WHERE id = 'inv_owner_member'"), undefined);
});

test("upsertUser (#joinAdded) passes effective role to checkAdmits", (t) => {
  const admits: Array<[string, string[], string[], Role | undefined]> = [];
  const f = makeFixture(
    {
      checkAdmits(workspace, emails, subs, role) {
        admits.push([workspace, emails, subs, role]);
        if (subs.includes("sub_guest") && role !== "member") fail(403, "guest_role_forbidden");
      },
    },
    {
      lockMembers: (workspace) =>
        workspace === "ws_locked" ? new Map<string, Role>([["pending:guest@example.test", "member"]]) : null,
    },
  );
  t.after(() => f.sqlite.close());

  f.sqlite.exec(`INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('sub_owner', 'owner@example.test', 'owner@example.test', 'Owner', 1);
    INSERT INTO workspaces (id, name, created_by, created_at) VALUES
      ('ws_admin', 'Admin WS', 'sub_owner', 1),
      ('ws_member', 'Member WS', 'sub_owner', 1),
      ('ws_locked', 'Locked WS', 'sub_owner', 1);
    INSERT INTO added (workspace, email, role, added_by, added_at) VALUES
      ('ws_admin', 'guest@example.test', 'admin', 'sub_owner', 1),
      ('ws_member', 'guest@example.test', 'member', 'sub_owner', 1),
      ('ws_locked', 'guest@example.test', 'admin', 'sub_owner', 1);`);

  f.workspaces.upsertUser({ sub: "sub_guest", email: "guest@example.test", name: "Guest", picture: "" });

  assert.deepEqual(admits, [
    ["ws_admin", [], ["sub_guest"], "admin"],
    ["ws_member", [], ["sub_guest"], "member"],
    ["ws_locked", [], ["sub_guest"], "member"],
  ]);
  assert.equal(f.db.one("SELECT role FROM members WHERE workspace = 'ws_admin' AND sub = 'sub_guest'"), undefined);
  assert.ok(f.db.one("SELECT email FROM added WHERE workspace = 'ws_admin' AND email = 'guest@example.test'"));
  assert.equal(f.db.one("SELECT role FROM members WHERE workspace = 'ws_member' AND sub = 'sub_guest'")?.role, "member");
  assert.equal(f.db.one("SELECT role FROM members WHERE workspace = 'ws_locked' AND sub = 'sub_guest'")?.role, "member");
});

test("joinBySignIn enforces checkMemberRoleChange for members and passes role to checkAdmits for added rows", async (t) => {
  const admits: Array<[string, string[], string[], Role | undefined]> = [];
  const roleChanges: Array<[string, string, Role]> = [];
  const f = makeFixture({
    checkAdmits(workspace, emails, subs, role) {
      admits.push([workspace, emails, subs, role]);
      if (emails.includes("guest@example.test") && role !== "member") fail(403, "guest_role_forbidden");
    },
    checkMemberRoleChange(workspace, sub, role) {
      roleChanges.push([workspace, sub, role]);
      if (sub === "sub_guest" && role !== "member") fail(403, "guest_role_forbidden");
    },
  });
  t.after(() => f.sqlite.close());

  const now = Math.floor(Date.now() / 1000);
  f.sqlite.exec(`INSERT INTO users (sub, email, email_lower, name, created_at) VALUES
    ('sub_owner', 'owner@example.test', 'owner@example.test', 'Owner', 1),
    ('sub_guest', 'guest@example.test', 'guest@example.test', 'Guest', 1),
    ('sub_staff', 'staff@example.test', 'staff@example.test', 'Staff', 1);
    INSERT INTO workspaces (id, name, created_by, created_at, sign_in_joins) VALUES
      ('ws_member', 'Existing Member WS', 'sub_owner', 1, 1),
      ('ws_added', 'Existing Added WS', 'sub_owner', 1, 1),
      ('ws_new', 'New Added WS', 'sub_owner', 1, 1);
    INSERT INTO members (workspace, sub, role, added_at) VALUES
      ('ws_member', 'sub_owner', 'owner', 1),
      ('ws_member', 'sub_guest', 'member', 2),
      ('ws_member', 'sub_staff', 'member', 2),
      ('ws_added', 'sub_owner', 'owner', 1),
      ('ws_new', 'sub_owner', 'owner', 1);
    INSERT INTO added (workspace, email, role, added_by, added_at) VALUES
      ('ws_added', 'guest@example.test', 'member', 'sub_owner', 1);`);
  f.db.run(
    "INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES ('inv_new', 'ws_new', 'h4', 'member', 'guest@example.test', 'sub_owner', ?)",
    now + 3600,
  );

  // Restricted guest cannot be promoted via joinBySignIn in ws_member, ws_added, or ws_new; invitation in ws_new stays intact.
  await f.workspaces.joinBySignIn("guest@example.test", "admin");
  assert.deepEqual(roleChanges, [["ws_member", "sub_guest", "admin"]]);
  assert.deepEqual(admits, [
    ["ws_added", ["guest@example.test"], ["sub_guest"], "admin"],
    ["ws_new", ["guest@example.test"], ["sub_guest"], "admin"],
  ]);
  assert.equal(f.db.one("SELECT role FROM members WHERE workspace = 'ws_member' AND sub = 'sub_guest'")?.role, "member");
  assert.equal(f.db.one("SELECT role FROM added WHERE workspace = 'ws_added' AND email = 'guest@example.test'")?.role, "member");
  assert.equal(f.db.one("SELECT role FROM added WHERE workspace = 'ws_new' AND email = 'guest@example.test'"), undefined);
  assert.ok(f.db.one("SELECT id FROM invitations WHERE id = 'inv_new'"));
  assert.deepEqual(f.revoked, []);

  // Allowed staff account is promoted in ws_member and added as admin in ws_added / ws_new.
  await f.workspaces.joinBySignIn("staff@example.test", "admin");
  assert.equal(f.db.one("SELECT role FROM members WHERE workspace = 'ws_member' AND sub = 'sub_staff'")?.role, "admin");
  assert.equal(f.db.one("SELECT role FROM added WHERE workspace = 'ws_added' AND email = 'staff@example.test'")?.role, "admin");
  assert.equal(f.db.one("SELECT role FROM added WHERE workspace = 'ws_new' AND email = 'staff@example.test'")?.role, "admin");
  assert.deepEqual(f.revoked, [["ws_member", "sub", "sub_staff"]]);
});
