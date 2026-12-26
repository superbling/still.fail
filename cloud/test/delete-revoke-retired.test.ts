// Post-delete best-effort L4ES token revocation (`revokeRetired`) must never abort Account erasure,
// fail an already-committed account/workspace deletion with 500, or skip admin audit logging.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import esbuild from "esbuild";

interface DeleteBundle {
  api: (request: Request, env: unknown, url: URL) => Promise<Response | null>;
  adminApi: (request: Request, env: unknown, path: string) => Promise<Response>;
  createCloudWorker: () => {
    fetch: (request: Request, env: unknown, ctx: { waitUntil: (p: Promise<unknown>) => void }) => Promise<Response>;
  };
  signToken: (env: unknown, type: "access" | "refresh", claims: Record<string, unknown>, expires: number) => Promise<string>;
  sealAppleToken: (env: unknown, token: string) => Promise<string>;
  nowSeconds: () => number;
}

let cachedBundle: Promise<DeleteBundle> | null = null;
let bundleDir: string | null = null;

after(() => {
  if (bundleDir) rmSync(bundleDir, { recursive: true, force: true });
});

function loadBundle(): Promise<DeleteBundle> {
  if (!cachedBundle) {
    cachedBundle = (async () => {
      const cloudSrc = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
      const cfStubPlugin: esbuild.Plugin = {
        name: "cf-stubs",
        setup(build) {
          build.onResolve({ filter: /^cloudflare:/ }, (args) => ({
            path: args.path,
            namespace: "cf-stub",
          }));
          build.onLoad({ filter: /.*/, namespace: "cf-stub" }, (args) => {
            if (args.path === "cloudflare:workers") {
              return {
                loader: "js",
                contents: `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`,
              };
            }
            return {
              loader: "js",
              contents: `export const connect = () => { throw new Error("cloudflare:sockets stub"); };`,
            };
          });
          build.onResolve({ filter: /\.wasm$/ }, (args) => ({
            path: resolve(args.resolveDir, args.path),
            namespace: "wasm-inline",
          }));
          build.onLoad({ filter: /.*/, namespace: "wasm-inline" }, (args) => ({
            loader: "js",
            contents: `export default new WebAssembly.Module(Buffer.from(${JSON.stringify(readFileSync(args.path).toString("base64"))}, "base64"));`,
          }));
        },
      };
      const built = await esbuild.build({
        stdin: {
          contents: `
            export { api, adminApi } from "./api.ts";
            export { createCloudWorker } from "./index.ts";
            export { signToken, nowSeconds } from "./auth.ts";
            export { sealAppleToken } from "./apple.ts";
          `,
          resolveDir: cloudSrc,
          loader: "ts",
        },
        bundle: true,
        loader: { ".html": "text" },
        write: false,
        platform: "node",
        format: "esm",
        banner: {
          js: 'import { createRequire } from "node:module"; const require = createRequire("file:///worker.js");',
        },
        plugins: [cfStubPlugin],
      });
      const code = built.outputFiles[0]!.text;
      bundleDir = mkdtempSync(join(tmpdir(), "stillfail-delete-revoke-"));
      copyFileSync(resolve(cloudSrc, "../../pion/rules/js/rules.wasm"), join(bundleDir, "rules.wasm"));
      const file = join(bundleDir, "bundle.mjs");
      writeFileSync(file, code, "utf8");
      return (await import(pathToFileURL(file).href)) as DeleteBundle;
    })();
  }
  return cachedBundle;
}

const ORIGIN = "https://app.still.fail";
const ADMIN_ORIGIN = "https://admin.still.fail";
const WS_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const SID = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const SIGNING_KEY = "k".repeat(64);
const ADMIN_TOKEN = "t".repeat(48);
const APPLE_KEY_PEM = generateKeyPairSync("ec", { namedCurve: "P-256" })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

async function withStubbedFetch<T>(
  handler: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
  run: () => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = handler as typeof globalThis.fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

function makeEnv(options: {
  events: string[];
  audits: Array<{ actor: string; action: string; target: string; detail: string }>;
  appleTokens?: string[];
  l4esRetired?: () => Promise<Array<{ key: string; url: string; token: string }>>;
  l4esRevoked?: (keys: string[]) => Promise<void>;
}) {
  const dir = {
    deleteAccount: async (sub: string) => {
      options.events.push(`deleteAccount:${sub}`);
      return { appleTokens: options.appleTokens ?? [] };
    },
    deleteWorkspace: async (sub: string, ws: string) => {
      options.events.push(`deleteWorkspace:${sub}:${ws}`);
    },
    adminDeleteWorkspace: async (ws: string, actorSub?: string) => {
      options.events.push(`adminDeleteWorkspace:${ws}:${actorSub ?? "token"}`);
    },
    l4esRetired: async (_limit: number) => {
      options.events.push("l4esRetired");
      if (options.l4esRetired) return await options.l4esRetired();
      throw new Error("directory_reset");
    },
    l4esRevoked: async (keys: string[]) => {
      options.events.push(`l4esRevoked:${keys.join(",")}`);
      if (options.l4esRevoked) await options.l4esRevoked(keys);
    },
    noteOperator: async () => {},
    auditName: async (target: string) => (target === `workspace:${WS_ID}` ? "Demo WS" : target),
    recordAudit: async (actor: string, action: string, target: string, detail: string) => {
      options.events.push(`recordAudit:${action}`);
      options.audits.push({ actor, action, target, detail });
    },
  };
  const account = {
    live: async () => true,
    erase: async () => {
      options.events.push("accountErase");
    },
  };
  return {
    PUBLIC_ORIGIN: ORIGIN,
    ADMIN_ORIGIN,
    ADMIN_EMAIL: "alice@example.test",
    ADMIN_TOKEN,
    AUTH_SIGNING_KEY: SIGNING_KEY,
    GOOGLE_CLIENT_ID: "gid",
    GOOGLE_CLIENT_SECRET: "gsecret",
    APPLE_CLIENT_ID: "fail.still.web",
    APPLE_TEAM_ID: "TEAM123456",
    APPLE_KEY_ID: "KEY1234567",
    APPLE_PRIVATE_KEY: APPLE_KEY_PEM,
    DIRECTORY: { getByName: () => dir },
    ACCOUNTS: { getByName: () => account },
  };
}

test("DELETE /v1/me erases Account DO and revokes Apple tokens even when post-delete revokeRetired throws", async () => {
  const b = await loadBundle();
  const events: string[] = [];
  const audits: Array<{ actor: string; action: string; target: string; detail: string }> = [];
  const baseEnv = makeEnv({ events, audits });
  const sealedApple = await b.sealAppleToken(baseEnv, "apple_rt_secret");
  const env = makeEnv({ events, audits, appleTokens: [sealedApple] });
  const token = await b.signToken(env, "access", { sub: "sub-alice", email: "alice@example.test", name: "Alice", sid: SID }, b.nowSeconds() + 60);

  const response = await withStubbedFetch(
    async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://appleid.apple.com/auth/revoke") {
        events.push("appleRevoke");
        return new Response(null, { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
    async () => {
      const req = new Request(`${ORIGIN}/v1/me`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      });
      return await b.api(req, env, new URL(req.url));
    },
  );

  assert.ok(response);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { deleted: true });
  assert.ok(events.includes("deleteAccount:sub-alice"));
  assert.ok(events.includes("accountErase"), `expected Account DO erase to run: ${events.join(", ")}`);
  assert.ok(events.includes("l4esRetired"), `expected revokeRetired to be attempted: ${events.join(", ")}`);
  assert.ok(events.includes("appleRevoke"), `expected Apple token revoke to run: ${events.join(", ")}`);
  assert.ok(
    events.indexOf("accountErase") < events.indexOf("l4esRetired"),
    `expected Account DO erase before best-effort revokeRetired: ${events.join(", ")}`,
  );
});

test("DELETE /v1/workspaces/:id returns 200 after deleteWorkspace commits even when revokeRetired throws", async () => {
  const b = await loadBundle();
  const events: string[] = [];
  const audits: Array<{ actor: string; action: string; target: string; detail: string }> = [];
  const env = makeEnv({ events, audits });
  const token = await b.signToken(env, "access", { sub: "sub-alice", email: "alice@example.test", name: "Alice", sid: SID }, b.nowSeconds() + 60);

  const req = new Request(`${ORIGIN}/v1/workspaces/${WS_ID}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` },
  });
  const response = await b.api(req, env, new URL(req.url));

  assert.ok(response);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.deepEqual(events, [`deleteWorkspace:sub-alice:${WS_ID}`, "l4esRetired"]);
});

test("POST /v1/admin/workspaces/:id/delete (console admin) returns 200 and records audit when revokeRetired throws", async () => {
  const b = await loadBundle();
  const events: string[] = [];
  const audits: Array<{ actor: string; action: string; target: string; detail: string }> = [];
  const env = makeEnv({ events, audits });
  const token = await b.signToken(env, "access", { sub: "sub-alice", email: "alice@example.test", name: "Alice", sid: SID }, b.nowSeconds() + 60);

  const path = `/v1/admin/workspaces/${WS_ID}/delete`;
  const req = new Request(`${ADMIN_ORIGIN}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
  const response = await b.adminApi(req, env, path);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.ok(events.includes(`adminDeleteWorkspace:${WS_ID}:sub-alice`));
  assert.ok(events.includes("l4esRetired"));
  assert.deepEqual(audits, [{ actor: "alice@example.test", action: "workspace.delete", target: "Demo WS", detail: "" }]);
});

test("POST /v1/admin/workspaces/:id/delete (ADMIN_TOKEN) returns 200 and records audit when revokeRetired throws", async () => {
  const b = await loadBundle();
  const events: string[] = [];
  const audits: Array<{ actor: string; action: string; target: string; detail: string }> = [];
  const env = makeEnv({ events, audits });
  const worker = b.createCloudWorker();
  const waited: Promise<unknown>[] = [];

  const req = new Request(`${ORIGIN}/v1/admin/workspaces/${WS_ID}/delete`, {
    method: "POST",
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  const response = await worker.fetch(req, env, { waitUntil: (p) => void waited.push(p) });
  await Promise.allSettled(waited);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { deleted: true });
  assert.ok(events.includes(`adminDeleteWorkspace:${WS_ID}:token`));
  assert.ok(events.includes("l4esRetired"));
  assert.deepEqual(audits, [{ actor: "admin-token", action: "workspace.delete", target: "Demo WS", detail: "" }]);
});

test("DELETE /v1/me still revokes retired L4ES tokens and Apple tokens on the happy path", async () => {
  const b = await loadBundle();
  const events: string[] = [];
  const audits: Array<{ actor: string; action: string; target: string; detail: string }> = [];
  const baseEnv = makeEnv({ events, audits });
  const sealedApple = await b.sealAppleToken(baseEnv, "apple_rt_ok");
  const env = {
    ...makeEnv({
      events,
      audits,
      appleTokens: [sealedApple],
      l4esRetired: async () => [{ key: "ret-1", url: "https://l4es.example.test", token: "l4es_tok_1" }],
    }),
    L4ES_CLIENT_ID: "l4es-cid",
    L4ES_CLIENT_SECRET: "l4es-csec",
  };
  const token = await b.signToken(env, "access", { sub: "sub-alice", email: "alice@example.test", name: "Alice", sid: SID }, b.nowSeconds() + 60);

  const response = await withStubbedFetch(
    async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://l4es.example.test/.well-known/oauth-authorization-server") {
        return new Response(
          JSON.stringify({
            issuer: "https://l4es.example.test",
            revocation_endpoint: "https://l4es.example.test/v1/oauth/revoke",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://l4es.example.test/v1/oauth/revoke") {
        events.push("l4esHttpRevoke");
        return new Response(null, { status: 200 });
      }
      if (url === "https://appleid.apple.com/auth/revoke") {
        events.push("appleRevoke");
        return new Response(null, { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
    async () => {
      const req = new Request(`${ORIGIN}/v1/me`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      });
      return await b.api(req, env, new URL(req.url));
    },
  );

  assert.ok(response);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { deleted: true });
  assert.deepEqual(events, [
    "deleteAccount:sub-alice",
    "accountErase",
    "l4esRetired",
    "l4esHttpRevoke",
    "l4esRevoked:ret-1",
    "appleRevoke",
  ]);
});
