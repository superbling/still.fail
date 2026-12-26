import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test, { after, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import esbuild from "esbuild";
import type { Directory } from "../src/directory.ts";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { DirectoryCompute, SEALED, type L4esSealer } from "../src/directory/l4es.ts";
import { initSchema } from "../src/directory/schema.ts";
import { DirectoryError, fail } from "../src/directory/types.ts";
import { NO_ENTERPRISE, type DirectoryEnterprise } from "../src/enterprise.ts";
import type { Env } from "../src/env.ts";
import { disconnectL4es, finishL4esConnect } from "../src/l4es.ts";

interface ApiMapperBundle {
  directory: <T>(run: () => Promise<T> | T, status?: number) => Promise<Response>;
}

let cachedApiBundle: Promise<ApiMapperBundle> | null = null;
let apiBundleDir: string | null = null;

after(() => {
  if (apiBundleDir) rmSync(apiBundleDir, { recursive: true, force: true });
});

function loadDirectoryMapper(): Promise<ApiMapperBundle> {
  if (!cachedApiBundle) {
    cachedApiBundle = (async () => {
      const cloudSrc = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
      const cfStubPlugin: esbuild.Plugin = {
        name: "cf-stubs",
        setup(build) {
          build.onResolve({ filter: /^cloudflare:/ }, (args) => ({ path: args.path, namespace: "cf-stub" }));
          build.onLoad({ filter: /.*/, namespace: "cf-stub" }, (args) => ({
            loader: "js",
            contents:
              args.path === "cloudflare:workers"
                ? `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`
                : `export const connect = () => { throw new Error("cloudflare:sockets stub"); };`,
          }));
          build.onResolve({ filter: /\.wasm$/ }, (args) => ({ path: resolve(args.resolveDir, args.path), namespace: "wasm-inline" }));
          build.onLoad({ filter: /.*/, namespace: "wasm-inline" }, (args) => ({
            loader: "js",
            contents: `export default new WebAssembly.Module(Buffer.from(${JSON.stringify(readFileSync(args.path).toString("base64"))}, "base64"));`,
          }));
        },
      };
      const built = await esbuild.build({
        stdin: {
          contents: `export { directory } from "./api.ts";`,
          resolveDir: cloudSrc,
          loader: "ts",
        },
        bundle: true,
        write: false,
        platform: "node",
        format: "esm",
        banner: {
          js: 'import { createRequire } from "node:module"; const require = createRequire("file:///worker.js");',
        },
        plugins: [cfStubPlugin],
      });
      apiBundleDir = mkdtempSync(join(tmpdir(), "stillfail-l4es-revoke-"));
      copyFileSync(resolve(cloudSrc, "../../pion/rules/js/rules.wasm"), join(apiBundleDir, "rules.wasm"));
      const file = join(apiBundleDir, "bundle.mjs");
      writeFileSync(file, built.outputFiles[0]!.text, "utf8");
      return (await import(pathToFileURL(file).href)) as ApiMapperBundle;
    })();
  }
  return cachedApiBundle;
}

const directory = async <T>(run: () => Promise<T> | T, status = 200): Promise<Response> =>
  (await loadDirectoryMapper()).directory(run, status);

const NOW = 1_900_000_000;
const WS = "01J00000000000000000000001";
const OWNER = "sub-owner";
const L4ES_ORIGIN = "https://l4es.example";
const NEW_TOKEN = "sbx_app_newly_minted_token";

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW * 1000 });
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const storage = {
    sql: {
      exec(query: string, ...args: SQLInputValue[]) {
        if (!args.length && !/^\s*(SELECT|PRAGMA)\b/i.test(query)) {
          sqlite.exec(query);
          return { toArray: () => [] };
        }
        const rows = sqlite.prepare(query).all(...args);
        return { toArray: () => rows };
      },
    },
    transactionSync<T>(fn: () => T): T {
      sqlite.exec("BEGIN");
      try {
        const result = fn();
        sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };

  const state = {
    byod: true,
    throwOnChanged: false,
    dropConnectReply: false,
    failL4esRetired: false,
    l4esRetiredCalls: 0,
    legacyDirectoryReply: false,
    failSqlOnConnectInsert: false,
    failSeal: false,
    onTokenExchange: null as (() => void) | null,
    revokedTokens: [] as string[],
  };
  const enterprise: DirectoryEnterprise = {
    ...NO_ENTERPRISE,
    checkByod(workspace) {
      if (workspace === WS && !state.byod) fail(403, "byod_forbidden");
    },
  };
  const origExec = storage.sql.exec;
  storage.sql.exec = (query: string, ...args: SQLInputValue[]) => {
    if (state.failSqlOnConnectInsert && query.includes("INSERT INTO workspace_l4es")) {
      throw new Error("SQLITE_IOERR: disk I/O error");
    }
    return origExec(query, ...args);
  };
  const db = new DirectoryDb({ storage } as unknown as DurableObjectState, {} as Env);
  db.enterprise = enterprise;
  initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });
  db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES (?, 'Team', ?, ?)", WS, OWNER, NOW);
  db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, 'owner', ?)", WS, OWNER, NOW);

  const sealer: L4esSealer = {
    async seal(token) {
      if (state.failSeal) throw new Error("KMS_SEAL_UNAVAILABLE: key material failed");
      return `${SEALED}${token}`;
    },
    async unseal(sealed) { return sealed.startsWith(SEALED) ? sealed.slice(SEALED.length) : null; },
  };
  const host: Pick<DirectoryHost, "hubUrlFor" | "enrollment" | "enableHub" | "changed"> = {
    hubUrlFor: () => "https://hub.example",
    async enrollment() { throw new Error("unexpected enrollment"); },
    enableHub() {},
    changed() {
      if (state.throwOnChanged) throw new Error("post-commit outbox notification failed");
      return null;
    },
  };
  const compute = new DirectoryCompute(db, host as DirectoryHost, async () => {}, sealer);

  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    if (url.origin === L4ES_ORIGIN && url.pathname === "/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: L4ES_ORIGIN,
        authorization_endpoint: `${L4ES_ORIGIN}/oauth/authorize`,
        token_endpoint: `${L4ES_ORIGIN}/oauth/token`,
        revocation_endpoint: `${L4ES_ORIGIN}/oauth/revoke`,
      });
    }
    if (url.origin === L4ES_ORIGIN && url.pathname === "/oauth/token") {
      if (state.onTokenExchange) {
        const hook = state.onTokenExchange;
        state.onTokenExchange = null;
        hook();
      }
      return Response.json({
        access_token: NEW_TOKEN,
        token_type: "Bearer",
        scope: "wake sandboxes images",
        workspace_id: 21,
        workspace_name: "Example Compute",
      });
    }
    if (url.origin === L4ES_ORIGIN && url.pathname === "/oauth/revoke") {
      const params = new URLSearchParams(await req.text());
      state.revokedTokens.push(params.get("token") ?? "");
      return new Response(null, { status: 200 });
    }
    throw new Error(`unexpected fetch: ${req.method} ${req.url}`);
  }) as typeof fetch;

  const dir = {
    l4esTakeGrant: (sub: string, workspace: string, st: string) => compute.takeGrant(sub, workspace, st),
    l4esConnect: async (
      sub: string,
      workspace: string,
      granted: Parameters<DirectoryCompute["connect"]>[2],
      opts?: { structured?: boolean },
    ) => {
      // Simulate an older Directory DO revision that ignores the 4th arg and returns legacy `{ l4es }`.
      const res = state.legacyDirectoryReply
        ? await (compute.connect as (s: string, w: string, g: typeof granted) => Promise<unknown>)(sub, workspace, granted)
        : await (compute.connect as (s: string, w: string, g: typeof granted, o?: { structured?: boolean }) => Promise<unknown>)(sub, workspace, granted, opts);
      if (state.dropConnectReply) throw new Error("Network connection lost after DO commit");
      return state.legacyDirectoryReply && res && typeof res === "object" && "l4es" in res
        ? { l4es: (res as { l4es: unknown }).l4es }
        : res;
    },
    l4esDisconnect: (sub: string, workspace: string) => compute.disconnect(sub, workspace),
    l4esRetired: async (limit: number) => {
      state.l4esRetiredCalls += 1;
      if (state.failL4esRetired) throw new Error("Directory DO temporarily unavailable");
      return compute.retired(limit);
    },
    l4esRevoked: (keys: string[]) => compute.revoked(keys),
  } as unknown as DurableObjectStub<Directory>;

  const env = {
    PUBLIC_ORIGIN: "https://app.example",
    L4ES_CLIENT_ID: "client-id",
    L4ES_CLIENT_SECRET: "client-secret",
    DIRECTORY: { getByName: () => dir },
  } as unknown as Env;

  return { db, compute, dir, env, state };
}

test("finishL4esConnect keeps the newly committed token live and returns 200 when revokeRetired fails", async (t) => {
  const { db, compute, dir, env, state } = setup(t);
  compute.beginGrant(OWNER, WS, L4ES_ORIGIN, "st-1", "verifier-1");
  state.failL4esRetired = true;

  const res = await directory(() => finishL4esConnect(dir, OWNER, WS, { code: "code-1", state: "st-1" }, env));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    l4es: {
      url: L4ES_ORIGIN,
      org_id: 21,
      org_name: "Example Compute",
      token_prefix: NEW_TOKEN.slice(0, 12),
      updated_at: NOW,
    },
  });
  assert.equal(state.l4esRetiredCalls, 1, "revokeRetired must actually be attempted after commit");
  assert.deepEqual(state.revokedTokens, [], "newly committed token must not be revoked when revokeRetired fails");
  assert.equal(db.one("SELECT token FROM workspace_l4es WHERE workspace = ?", WS)?.token, `${SEALED}${NEW_TOKEN}`);
});

test("finishL4esConnect does not revoke the newly committed token on post-commit notification throw", async (t) => {
  const { db, compute, dir, env, state } = setup(t);
  compute.beginGrant(OWNER, WS, L4ES_ORIGIN, "st-2", "verifier-2");
  state.throwOnChanged = true;

  await assert.rejects(
    () => directory(() => finishL4esConnect(dir, OWNER, WS, { code: "code-2", state: "st-2" }, env)),
    /post-commit outbox notification failed/,
  );
  assert.equal(db.one("SELECT token FROM workspace_l4es WHERE workspace = ?", WS)?.token, `${SEALED}${NEW_TOKEN}`);
  assert.deepEqual(state.revokedTokens, [], "post-commit host.changed error must not revoke committed token");
});

test("finishL4esConnect does not revoke the newly committed token on post-commit DO RPC reply loss", async (t) => {
  const { db, compute, dir, env, state } = setup(t);
  compute.beginGrant(OWNER, WS, L4ES_ORIGIN, "st-3", "verifier-3");
  state.dropConnectReply = true;

  await assert.rejects(
    () => directory(() => finishL4esConnect(dir, OWNER, WS, { code: "code-3", state: "st-3" }, env)),
    /Network connection lost after DO commit/,
  );
  assert.equal(db.one("SELECT token FROM workspace_l4es WHERE workspace = ?", WS)?.token, `${SEALED}${NEW_TOKEN}`);
  assert.deepEqual(state.revokedTokens, [], "post-commit RPC reply loss must not revoke committed token");
});

test("finishL4esConnect revokes minted token and maps 409 l4es_in_use and 403 byod_forbidden through directory()", async (t) => {
  const { db, compute, dir, env, state } = setup(t);
  // Existing managed station bound to a different L4ES org causes l4es_in_use before commit.
  db.run(
    "INSERT INTO managed_stations (id, workspace, provider, name, size, created_by, created_at) VALUES ('m1', ?, 'l4es', 'S1', 'standard', ?, ?)",
    WS, OWNER, NOW,
  );
  compute.beginGrant(OWNER, WS, L4ES_ORIGIN, "st-4", "verifier-4");

  const inUse = await directory(() => finishL4esConnect(dir, OWNER, WS, { code: "code-4", state: "st-4" }, env));
  assert.equal(inUse.status, 409);
  assert.deepEqual(await inUse.json(), { error: "l4es_in_use" });
  assert.equal(db.one("SELECT token FROM workspace_l4es WHERE workspace = ?", WS), undefined);
  assert.deepEqual(state.revokedTokens, [NEW_TOKEN], "confirmed pre-commit l4es_in_use must revoke unstored token");

  // Also verify 403 byod_forbidden when enterprise disables BYOD during OAuth token exchange (between takeGrant and connect).
  db.run("DELETE FROM managed_stations WHERE workspace = ?", WS);
  compute.beginGrant(OWNER, WS, L4ES_ORIGIN, "st-4b", "verifier-4b");
  state.onTokenExchange = () => { state.byod = false; };
  state.revokedTokens.length = 0;

  const forbidden = await directory(() => finishL4esConnect(dir, OWNER, WS, { code: "code-4b", state: "st-4b" }, env));
  assert.equal(forbidden.status, 403);
  assert.deepEqual(await forbidden.json(), { error: "byod_forbidden" });
  assert.equal(db.one("SELECT token FROM workspace_l4es WHERE workspace = ?", WS), undefined);
  assert.deepEqual(state.revokedTokens, [NEW_TOKEN], "confirmed pre-commit byod_forbidden must revoke unstored token");
});

test("finishL4esConnect revokes minted token and returns generic HTTP 500 without leaking raw error text on pre-commit seal or SQL abort", async (t) => {
  const { db, compute, dir, env, state } = setup(t);

  // 1. Pre-commit SQLite INSERT abort.
  compute.beginGrant(OWNER, WS, L4ES_ORIGIN, "st-sql", "verifier-sql");
  state.failSqlOnConnectInsert = true;

  const sqlRes = await directory(() => finishL4esConnect(dir, OWNER, WS, { code: "code-sql", state: "st-sql" }, env));
  assert.equal(sqlRes.status, 500);
  const sqlBody = await sqlRes.text();
  assert.deepEqual(JSON.parse(sqlBody), { error: "internal_error" });
  assert.equal(sqlBody.includes("SQLITE_IOERR"), false, "raw SQLite error text must never leak in HTTP response");
  assert.equal(db.one("SELECT token FROM workspace_l4es WHERE workspace = ?", WS), undefined);
  assert.deepEqual(state.revokedTokens, [NEW_TOKEN], "pre-commit SQLite abort must revoke unstored token once");

  // 2. Pre-commit sealer.seal() failure.
  state.failSqlOnConnectInsert = false;
  state.failSeal = true;
  state.revokedTokens.length = 0;
  compute.beginGrant(OWNER, WS, L4ES_ORIGIN, "st-seal", "verifier-seal");

  const sealRes = await directory(() => finishL4esConnect(dir, OWNER, WS, { code: "code-seal", state: "st-seal" }, env));
  assert.equal(sealRes.status, 500);
  const sealBody = await sealRes.text();
  assert.deepEqual(JSON.parse(sealBody), { error: "internal_error" });
  assert.equal(sealBody.includes("KMS_SEAL_UNAVAILABLE"), false, "raw seal error text must never leak in HTTP response");
  assert.equal(db.one("SELECT token FROM workspace_l4es WHERE workspace = ?", WS), undefined);
  assert.deepEqual(state.revokedTokens, [NEW_TOKEN], "pre-commit seal failure must revoke unstored token once");
});

test("mixed-version: new Worker + old Directory returning { l4es } keeps token live, and old DO coded refusals still revoke once with 409/403", async (t) => {
  const { db, compute, dir, env, state } = setup(t);
  state.legacyDirectoryReply = true;

  // 1. Old DO throws 409 l4es_in_use (serialized over DO RPC as plain Error(code)): new Worker must revoke once and map 409.
  db.run(
    "INSERT INTO managed_stations (id, workspace, provider, name, size, created_by, created_at) VALUES ('m-old', ?, 'l4es', 'S1', 'standard', ?, ?)",
    WS, OWNER, NOW,
  );
  compute.beginGrant(OWNER, WS, L4ES_ORIGIN, "st-mv-inuse", "verifier-mv-inuse");
  const oldDoStub = {
    ...dir,
    l4esConnect: async (sub: string, workspace: string, granted: Parameters<DirectoryCompute["connect"]>[2]) => {
      try {
        return await compute.connect(sub, workspace, granted);
      } catch (err) {
        // Cloudflare DO RPC serializes thrown errors across isolate boundary as plain Error(message).
        throw new Error(err instanceof Error ? err.message : String(err));
      }
    },
  } as unknown as DurableObjectStub<Directory>;

  const inUseRes = await directory(() => finishL4esConnect(oldDoStub, OWNER, WS, { code: "code-mv-inuse", state: "st-mv-inuse" }, env));
  assert.equal(inUseRes.status, 409);
  assert.deepEqual(await inUseRes.json(), { error: "l4es_in_use" });
  assert.deepEqual(state.revokedTokens, [NEW_TOKEN], "old DO 409 l4es_in_use must revoke unstored token once");

  // 2. Old DO throws 403 forbidden (demoted during token exchange, or older DO without takeGrant role check): must revoke once and map 403.
  db.run("DELETE FROM managed_stations WHERE workspace = ?", WS);
  compute.beginGrant(OWNER, WS, L4ES_ORIGIN, "st-mv-forbid", "verifier-mv-forbid");
  state.onTokenExchange = () => {
    db.run("UPDATE members SET role = 'member' WHERE workspace = ? AND sub = ?", WS, OWNER);
  };
  state.revokedTokens.length = 0;

  const forbidRes = await directory(() => finishL4esConnect(oldDoStub, OWNER, WS, { code: "code-mv-forbid", state: "st-mv-forbid" }, env));
  assert.equal(forbidRes.status, 403);
  assert.deepEqual(await forbidRes.json(), { error: "forbidden" });
  assert.deepEqual(state.revokedTokens, [NEW_TOKEN], "old DO 403 forbidden must revoke unstored token once");

  // 3. Old DO commits and returns legacy { l4es } without saved: must keep live token and return 200.
  db.run("UPDATE members SET role = 'owner' WHERE workspace = ? AND sub = ?", WS, OWNER);
  state.revokedTokens.length = 0;
  compute.beginGrant(OWNER, WS, L4ES_ORIGIN, "st-mv-old-do", "verifier-mv1");

  const res = await directory(() => finishL4esConnect(dir, OWNER, WS, { code: "code-mv1", state: "st-mv-old-do" }, env));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    l4es: {
      url: L4ES_ORIGIN,
      org_id: 21,
      org_name: "Example Compute",
      token_prefix: NEW_TOKEN.slice(0, 12),
      updated_at: NOW,
    },
  });
  assert.deepEqual(state.revokedTokens, [], "legacy { l4es } reply without saved must not revoke live token");
  assert.equal(db.one("SELECT token FROM workspace_l4es WHERE workspace = ?", WS)?.token, `${SEALED}${NEW_TOKEN}`);
});

test("mixed-version: old Worker calling 3-arg connect against new Directory still gets thrown DirectoryError/SQL error and legacy { l4es }", async (t) => {
  const { db, compute, state } = setup(t);
  // Pre-commit refusal without opt-in must throw DirectoryError so old Worker revokes & directory() maps HTTP 409/403 (never 200).
  db.run(
    "INSERT INTO managed_stations (id, workspace, provider, name, size, created_by, created_at) VALUES ('m2', ?, 'l4es', 'S2', 'standard', ?, ?)",
    WS, OWNER, NOW,
  );
  const inUseRes = await directory(() =>
    compute.connect(OWNER, WS, { url: L4ES_ORIGIN, org_id: 21, org_name: "Example Compute", token: NEW_TOKEN }),
  );
  assert.equal(inUseRes.status, 409);
  assert.deepEqual(await inUseRes.json(), { error: "l4es_in_use" });

  // BYOD refusal without opt-in throws DirectoryError(403, "byod_forbidden").
  db.run("DELETE FROM managed_stations WHERE workspace = ?", WS);
  state.byod = false;
  await assert.rejects(
    () => compute.connect(OWNER, WS, { url: L4ES_ORIGIN, org_id: 21, org_name: "Example Compute", token: NEW_TOKEN }),
    (err: unknown) => err instanceof DirectoryError && err.status === 403 && err.code === "byod_forbidden",
  );

  // Raw SQL error without opt-in must throw (500), never resolve HTTP 200.
  state.byod = true;
  state.failSqlOnConnectInsert = true;
  await assert.rejects(
    () => directory(() => compute.connect(OWNER, WS, { url: L4ES_ORIGIN, org_id: 21, org_name: "Example Compute", token: NEW_TOKEN })),
    /SQLITE_IOERR/,
  );

  // Legacy success shape omits `saved` so old Worker returns `{ l4es }` verbatim.
  state.failSqlOnConnectInsert = false;
  const ok = await compute.connect(OWNER, WS, { url: L4ES_ORIGIN, org_id: 21, org_name: "Example Compute", token: NEW_TOKEN });
  assert.equal("saved" in ok, false, "3-arg legacy connect must preserve { l4es } shape without saved");
  assert.equal(ok.l4es.org_id, 21);
});

test("disconnectL4es returns { l4es: null } even when best-effort revokeRetired throws", async (t) => {
  const { db, compute, dir, env, state } = setup(t);
  await compute.connect(OWNER, WS, { url: L4ES_ORIGIN, org_id: 21, org_name: "Example Compute", token: "sbx_old_token_12345" });
  state.failL4esRetired = true;

  const res = await directory(() => disconnectL4es(dir, OWNER, WS, env));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { l4es: null });
  assert.equal(state.l4esRetiredCalls, 1, "revokeRetired must actually be attempted after disconnect");
  assert.equal(db.one("SELECT 1 AS x FROM workspace_l4es WHERE workspace = ?", WS), undefined);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM l4es_retired")?.n, 1, "retired token stays queued for minute cron");
});
