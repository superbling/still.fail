// A self-hosted cloud (selfhost/): its workerd config as the wrangler files make it, its router and static sites, and
// signing in without Google: with an email alone, and through an OpenID provider of the operator's.
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { digest, randomSecret, type Tokens } from "../src/auth.ts";
import { routes, workerdConfig } from "../selfhost/config.ts";
import router, { routeOf, type RouterEnv } from "../selfhost/router.ts";
import selfhostStatic, { parseHeaders, serveFiles, typeOf, type StaticEnv } from "../selfhost/static.ts";
import { harness, OIDC_ISSUER } from "./harness.ts";

type H = Awaited<ReturnType<typeof harness>>;
type Answer = Awaited<ReturnType<H["fetch"]>>;

test("the config names none of still.fail's hosts: every name and key is read from the environment", () => {
  const config = workerdConfig();
  assert.ok(config.includes('(name = "api", worker = (modules = [(name = "api.js", esModule = embed "workers/api.js"), (name = "rules.wasm", wasm = embed "workers/rules.wasm")]'));
  assert.doesNotMatch(config, /still\.fail|monoid\.build|youdid\.wtf|3720\.org|39\.105|cloudflareaccess/);
  for (const name of ["PUBLIC_ORIGIN", "ADMIN_ORIGIN", "ORG_ORIGIN", "RELAY_URL", "AUTH_SIGNING_KEY", "GRANT_SIGNING_JWK", "OIDC_ISSUER", "EMAIL_FROM", "GCP_TELEMETRY", "FCM_SERVICE_ACCOUNT", "FCM_SERVICE_ACCOUNT_MORE", "APNS_KEY", "APNS_KEY_MORE", "MOVING"]) {
    assert.match(config, new RegExp(`\\(name = "${name}", fromEnvironment = "${name}"\\)`), name);
  }
  // Each of the API's Durable Objects, SQLite where its migration says so; the relay's own is not there (it is iroh-relay).
  for (const cls of ["Account", "Directory", "Station", "LoginAttempt", "LoginLimiter", "TelemetryLimiter", "RelayLoad", "ServiceStatus"]) {
    assert.match(config, new RegExp(`className = "${cls}", uniqueKey = "stillfail-cloud-${cls}", enableSql = true`), cls);
  }
  assert.doesNotMatch(config, /name = "org", worker|service = "org"/);
  assert.doesNotMatch(config, /className = "Relay"/);
  // What the API may reach and what TLS it trusts are the operator's (run writes /site.capnp): never fixed here.
  assert.match(config, /\(name = "internet", network = \(allow = Site\.allow, deny = Site\.deny, tlsOptions = \(trustBrowserCas = true, trustedCertificates = Site\.trusted\)\)\)/);
  assert.match(config, /\(name = "RELEASES", service = \(name = "releases", entrypoint = "Releases"\)\)/);
  assert.match(config, /\(name = "EMAIL", service = \(name = "mail", entrypoint = "Mail"\)\)/);
});

test("the routes are the wrangler files' on the cloud's own hosts: the API's paths first, each site's host for the rest", () => {
  const env = { PUBLIC_ORIGIN: "https://cloud.example", ADMIN_ORIGIN: "https://admin.cloud.example", PREVIEW_ORIGIN: "https://preview.cloud.example", ROUTES: routes() };
  const to = (url: string) => routeOf(env, new URL(url));
  assert.equal(to("https://cloud.example/v1/me"), "api");
  assert.equal(to("https://cloud.example/healthz"), "api");
  assert.equal(to("https://cloud.example/install.sh"), "api");
  assert.equal(to("https://cloud.example/install-tui.sh?channel=beta"), "api");
  assert.equal(to("https://cloud.example/releases/station.json"), "api");
  assert.equal(to("https://cloud.example/"), "web");
  for (const at of ["i", "i/en", "ps", "ps/en"]) assert.equal(to(`https://cloud.example/${at}`), "api");
  for (const at of ["privacy", "en/privacy", "privacy?a=1"]) assert.equal(to(`https://cloud.example/${at}`), "api");
  assert.equal(to("https://cloud.example/terms"), "web");
  assert.equal(to("https://cloud.example/w/1/s/2"), "web");
  assert.equal(to("https://cloud.example/invite"), "web");
  assert.equal(to("https://admin.cloud.example/v1/admin/users"), "api");
  assert.equal(to("https://admin.cloud.example/users"), "admin");
  const org = { ...env, ORG_ORIGIN: "https://org.cloud.example" };
  assert.equal(to(org.ORG_ORIGIN), null);
  assert.equal(routeOf(org, new URL("/v1/orgs", org.ORG_ORIGIN)), "api");
  assert.equal(routeOf(org, new URL("/v1/events", org.ORG_ORIGIN)), "api");
  assert.equal(routeOf(org, new URL("/org_x/stations", org.ORG_ORIGIN)), null);
  assert.equal(to("https://preview.cloud.example/_stillfail/frame"), "preview");
  assert.equal(to("https://preview.cloud.example/v1/me"), "preview", "the preview host has no API");
  assert.equal(to("https://elsewhere.example/v1/me"), null);
  assert.equal(to("http://cloud.example/v1/me"), null, "the origin is the scheme's too");
});

test("configured origin aliases reach their own API and site, without admitting other hosts or schemes", () => {
  const router = workerdConfig().split("\n").find((line) => line.includes('(name = "router", worker ='))!;
  for (const name of ["PUBLIC_ORIGIN_ALIASES", "ADMIN_ORIGIN_ALIASES"]) {
    assert.match(router, new RegExp(`\\(name = "${name}", fromEnvironment = "${name}"\\)`), name);
  }
  const env = {
    PUBLIC_ORIGIN: "https://cloud.example", PUBLIC_ORIGIN_ALIASES: " , https://old.example, https://older.example,, ",
    ADMIN_ORIGIN: "https://admin.cloud.example", ADMIN_ORIGIN_ALIASES: " https://old-admin.example, ",
    PREVIEW_ORIGIN: "https://preview.cloud.example", ROUTES: routes(),
  };
  const to = (url: string) => routeOf(env, new URL(url));
  for (const origin of ["https://old.example", "https://older.example"]) {
    assert.equal(to(`${origin}/v1/me`), "api");
    assert.equal(to(`${origin}/healthz`), "api");
    assert.equal(to(`${origin}/releases/station.json`), "api");
    assert.equal(to(`${origin}/w/1/s/2`), "web");
    assert.equal(to(`${origin}/sw.js`), "web");
  }
  assert.equal(to("https://old-admin.example/v1/admin/users"), "api");
  assert.equal(to("https://old-admin.example/users"), "admin");
  assert.equal(to("https://preview.cloud.example/v1/me"), "preview");
  assert.equal(to("https://old.example.evil.test/v1/me"), null);
  assert.equal(to("http://old.example/v1/me"), null);
  assert.equal(to("https://old.example:444/v1/me"), null);
  assert.equal(to("https://elsewhere.example/v1/me"), null);
});

/** A site's files, as the disk service answers for them. */
function site(files: Record<string, string>, handling: StaticEnv["HANDLING"]): StaticEnv {
  const FILES = { fetch: async (request: Request) => {
    const body = files[new URL(request.url).pathname];
    return body === undefined ? new Response(null, { status: 404 }) : new Response(request.method === "HEAD" ? null : body, { headers: { "content-type": "application/octet-stream" } });
  } } as unknown as Fetcher;
  return { FILES, SITE: "admin", HANDLING: handling, PUBLIC_ORIGIN: "https://cloud.example" };
}

test("a site's files are served as Cloudflare's assets are: pages without .html, a directory's index, its _headers, what is missing as its wrangler file says", async () => {
  const files = { "/index.html": "<p>app", "/terms.html": "<p>terms", "/docs/index.html": "<p>docs", "/a.js": "1", "/404.html": "gone", "/_headers": "/a.js\n  Cache-Control: no-cache\n/x/*\n  X-Test: yes\n/*\n  Strict-Transport-Security: max-age=31536000\n  X-Content-Type-Options: nosniff\n" };
  const spa = site(files, { html: "auto-trailing-slash", notFound: "single-page-application" });
  const get = async (env: StaticEnv, path: string) => {
    const answer = await serveFiles(new Request(`https://cloud.example${path}`), env);
    return { status: answer.status, type: answer.headers.get("content-type"), cache: answer.headers.get("cache-control"), body: await answer.text() };
  };
  assert.deepEqual(await get(spa, "/"), { status: 200, type: "text/html; charset=utf-8", cache: null, body: "<p>app" });
  assert.equal((await get(spa, "/terms")).body, "<p>terms");
  assert.equal((await get(spa, "/docs/")).body, "<p>docs");
  assert.deepEqual(await get(spa, "/a.js"), { status: 200, type: "text/javascript; charset=utf-8", cache: "no-cache", body: "1" });
  assert.equal((await get(spa, "/chats/1")).body, "<p>app", "the app's own routes");
  assert.equal((await get(spa, "/../index.html")).status, 200, "(normalized by the URL)");
  assert.equal((await get(spa, "/.env")).body, "<p>app", "no dot file is a file");
  const pages = site(files, { html: "auto-trailing-slash", notFound: "404-page" });
  assert.deepEqual(await get(pages, "/nothing"), { status: 404, type: "text/html; charset=utf-8", cache: null, body: "gone" });
  assert.equal((await serveFiles(new Request("https://cloud.example/", { method: "POST" }), spa)).status, 405);
  assert.deepEqual(parseHeaders("# a comment\n/a\n  A: 1\n  B: two: 2\n"), [{ path: "/a", headers: [["A", "1"], ["B", "two: 2"]] }]);
  assert.equal(typeOf("/x.wasm"), "application/wasm");
  assert.equal(typeOf("/x.unknown"), "application/octet-stream");
  // HSTS from _headers over HTTPS only: a cloud served over plain HTTP pins nothing, its other headers kept.
  const secure = await serveFiles(new Request("https://cloud.example/a.js"), spa);
  assert.equal(secure.headers.get("strict-transport-security"), "max-age=31536000");
  assert.equal(secure.headers.get("x-content-type-options"), "nosniff");
  const plain = await serveFiles(new Request("http://cloud.example/a.js"), spa);
  assert.equal(plain.headers.get("strict-transport-security"), null);
  assert.equal(plain.headers.get("x-content-type-options"), "nosniff");
  assert.equal(plain.headers.get("cache-control"), "no-cache");
});

test("selfhost static worker returns 400 on malformed percent-encoding and keeps valid encoded paths working", async () => {
  const files = { "/index.html": "<p>app", "/foo%20bar.txt": "hello", "/.env": "secret", "/secret.txt": "nope" };
  const webEnv: StaticEnv = { ...site(files, { html: "auto-trailing-slash", notFound: "single-page-application" }), SITE: "web" };
  const previewEnv: StaticEnv = { ...site(files, { html: "none", notFound: "none" }), SITE: "preview" };
  const unused = { fetch: async () => new Response("unexpected", { status: 500 }) } as unknown as Fetcher;
  const routerEnv: RouterEnv = {
    PUBLIC_ORIGIN: "https://cloud.example",
    ADMIN_ORIGIN: "https://admin.cloud.example",
    PREVIEW_ORIGIN: "https://preview.cloud.example",
    ROUTES: routes(),
    API: unused,
    WEB: { fetch: (r: Request) => selfhostStatic.fetch(r, webEnv) } as unknown as Fetcher,
    ADMIN: unused,
    PREVIEW: { fetch: (r: Request) => selfhostStatic.fetch(r, previewEnv) } as unknown as Fetcher,
  };

  for (const bad of ["/%ZZ", "/%E0%A4%A", "/a%2"]) {
    const direct = await serveFiles(new Request(`https://cloud.example${bad}`), webEnv);
    assert.equal(direct.status, 400, bad);
    assert.equal(await direct.text(), "Bad request", bad);

    const head = await serveFiles(new Request(`https://cloud.example${bad}`, { method: "HEAD" }), webEnv);
    assert.equal(head.status, 400, `HEAD ${bad}`);
    assert.equal(await head.text(), "", `HEAD ${bad}`);

    const viaWeb = await router.fetch(new Request(`https://cloud.example${bad}`), routerEnv);
    assert.equal(viaWeb.status, 400, `router web ${bad}`);

    const viaPreview = await router.fetch(new Request(`https://preview.cloud.example${bad}`), routerEnv);
    assert.equal(viaPreview.status, 400, `router preview ${bad}`);
  }

  const valid = await router.fetch(new Request("https://cloud.example/foo%20bar.txt"), routerEnv);
  assert.equal(valid.status, 200);
  assert.equal(valid.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(await valid.text(), "hello");

  const encodedDot = await router.fetch(new Request("https://preview.cloud.example/%2eenv"), routerEnv);
  assert.equal(encodedDot.status, 404);
  const encodedTraversal = await router.fetch(new Request("https://preview.cloud.example/%2e%2e%2fsecret.txt"), routerEnv);
  assert.equal(encodedTraversal.status, 404);
});

test("selfhost static serveFiles returns empty bodies on HEAD 404 and transient upstream errors", async () => {
  const missingEnv: StaticEnv = {
    FILES: {
      fetch: async (r: Request) => new URL(r.url).pathname === "/err" ? new Response("down", { status: 503 }) : new Response("missing", { status: 404 }),
    } as unknown as Fetcher,
    SITE: "preview",
    HANDLING: { html: "none", notFound: "none" },
    PUBLIC_ORIGIN: "https://cloud.example",
  };
  const head404 = await serveFiles(new Request("https://preview.cloud.example/missing", { method: "HEAD" }), missingEnv);
  assert.equal(head404.status, 404);
  assert.equal(await head404.text(), "", "HEAD 404 must not carry a body");

  const head503 = await serveFiles(new Request("https://preview.cloud.example/err", { method: "HEAD" }), missingEnv);
  assert.equal(head503.status, 503);
  assert.equal(await head503.text(), "", "HEAD transient upstream error must not carry a body");
});

test("selfhost static worker omits stale Content-Length and ETag on preview-rewritten HTML GET and HEAD", async (t) => {

  const html = "<!doctype html><html><head><title>App</title></head><body>hi</body></html>";
  const js = "console.log(1);";
  const workerSource = [
    'import staticWorker from "./selfhost/static.ts";',
    `const html = ${JSON.stringify(html)};`,
    `const js = ${JSON.stringify(js)};`,
    "const files = {",
    "  async fetch(req: Request) {",
    "    const path = new URL(req.url).pathname;",
    '    if (path === "/index.html") {',
    '      return new Response(req.method === "HEAD" ? null : html, {',
    '        status: 200, headers: { "content-type": "text/html", "content-length": String(html.length) },',
    "      });",
    "    }",
    '    if (path === "/app.js") {',
    '      return new Response(req.method === "HEAD" ? null : js, {',
    '        status: 200, headers: { "content-type": "text/javascript", "content-length": String(js.length) },',
    "      });",
    "    }",
    '    if (path === "/_headers") return new Response("/*\\n  ETag: \\"rule-v1\\"\\n", { status: 200 });',
    '    return new Response("missing", { status: 404 });',
    "  },",
    "};",
    "export default {",
    "  fetch(request: Request) {",
    "    return staticWorker.fetch(request, {",
    "      FILES: files as unknown as Fetcher,",
    '      SITE: "web",',
    '      HANDLING: { html: "auto-trailing-slash", notFound: "single-page-application" },',
    '      PUBLIC_ORIGIN: "https://cloud.example",',
    '      PREVIEW_ORIGIN: "https://preview.cloud.example",',
    "    });",
    "  },",
    "};",
  ].join("\n");
  const script = (await build({
    stdin: { contents: workerSource, resolveDir: fileURLToPath(new URL("..", import.meta.url)), loader: "ts" },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    external: ["node:*"],
    conditions: ["workerd", "worker", "browser"],
  })).outputFiles[0].text;
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script,
    compatibilityDate: "2026-09-08",
    compatibilityFlags: ["nodejs_compat"],
  }));
  t.after(async () => {
    await mf.dispose();
  });

  const getHtml = await mf.dispatchFetch("https://cloud.example/");
  assert.equal(getHtml.status, 200);
  assert.equal(getHtml.headers.get("content-length"), null);
  assert.equal(getHtml.headers.get("etag"), null, "rewritten HTML must not keep pre-rewrite ETag");
  const body = await getHtml.text();
  assert.equal(body, '<!doctype html><html><head><meta name="stillfail-preview" content="https://preview.cloud.example"><title>App</title></head><body>hi</body></html>');
  assert.ok(body.length > html.length);

  const headHtml = await mf.dispatchFetch("https://cloud.example/", { method: "HEAD" });
  assert.equal(headHtml.status, 200);
  assert.equal(headHtml.headers.get("content-length"), null, "HEAD HTML must not report pre-injection Content-Length");
  assert.equal(headHtml.headers.get("etag"), null, "HEAD HTML must not keep pre-rewrite ETag");
  assert.equal(await headHtml.text(), "");

  const getJs = await mf.dispatchFetch("https://cloud.example/app.js");
  assert.equal(getJs.status, 200);
  assert.equal(getJs.headers.get("etag"), '"rule-v1"');
  assert.equal(await getJs.text(), js);

  const headJs = await mf.dispatchFetch("https://cloud.example/app.js", { method: "HEAD" });
  assert.equal(headJs.status, 200);
  assert.equal(headJs.headers.get("content-length"), String(js.length));
  assert.equal(headJs.headers.get("etag"), '"rule-v1"');
  assert.equal(await headJs.text(), "");
});

/** The cloud's sign-in page for a browser, from its start. */
async function start(h: H) {
  const verifier = randomSecret(), callback = "http://127.0.0.1:32145/oauth/callback";
  const query = new URLSearchParams({ state: randomSecret(), redirect_uri: callback, code_challenge: await digest(verifier), code_challenge_method: "S256" });
  const answer = await h.fetch("/v1/auth/google/start?" + query, { redirect: "manual" });
  const page = answer.status === 200 ? await answer.text() : "";
  const cookie = answer.headers.get("set-cookie")?.split(";")[0] ?? "";
  const id = /action="\/v1\/auth\/login\/([A-Za-z0-9_-]{43})"/.exec(page)?.[1];
  const post = (fields: Record<string, string>) => h.fetch(`/v1/auth/login/${id}`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: h.origin, cookie }, body: new URLSearchParams({ csrf: cookie.split("=")[1] ?? "", ...fields }).toString() });
  const exchange = async (finished: Answer) => {
    const code = new URL(finished.headers.get("location")!).searchParams.get("code");
    const tokens = await h.fetch("/v1/auth/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, code_verifier: verifier, redirect_uri: callback }) });
    assert.equal(tokens.status, 200);
    return (await tokens.json()) as Tokens;
  };
  return { answer, page, cookie, post, exchange };
}

test("without Google, a cloud with mail signs in with an email alone: no Google on its page, and none to be asked for", async () => {
  const h = await harness({ noGoogle: true, mail: true });
  try {
    assert.equal((await (await h.fetch("/healthz")).json() as { google_login: boolean }).google_login, true, "signing in is set up");
    const b = await start(h);
    assert.equal(b.answer.status, 200);
    assert.match(b.page, /type="email"/);
    assert.doesNotMatch(b.page, /value="google"|accounts\.google\.com|Google/);
    assert.equal((await b.post({ via: "google" })).status, 200, "the page again, not Google");
    assert.equal((await b.post({ via: "email", email: "owner@example.test" })).status, 200);
    const m = /\b(\d{3}) (\d{3})\b/.exec(h.mails.at(-1)!.text)!;
    const code = m[1]! + m[2]!;
    const tokens = await b.exchange(await b.post({ via: "code", code }));
    assert.equal(tokens.email, "owner@example.test");
  } finally {
    await h.close();
  }
});

test("without Google and without mail nobody signs in", async () => {
  const h = await harness({ noGoogle: true });
  try {
    assert.equal((await h.fetch("/v1/auth/google/start?state=x")).status, 503);
  } finally {
    await h.close();
  }
});

test("through the operator's OpenID provider: its page, its endpoints from its discovery, its accounts named apart from Google's", async () => {
  const h = await harness({ oidc: true, mail: true });
  try {
    const b = await start(h);
    assert.match(b.page, /Continue with Example SSO|使用 Example SSO 账号继续/);
    assert.doesNotMatch(b.page, /Google/);
    const gone = await b.post({ via: "google" });
    assert.equal(gone.status, 302);
    const at = new URL(gone.headers.get("location")!);
    assert.equal(`${at.origin}${at.pathname}`, `${OIDC_ISSUER}/authorize`);
    assert.equal(at.searchParams.get("redirect_uri"), `${h.origin}/v1/auth/google/callback`);
    const code = randomSecret();
    h.codes.set(code, { nonce: at.searchParams.get("nonce")!, challenge: at.searchParams.get("code_challenge")!, sub: "user|42" });
    const callback = await h.fetch("/v1/auth/google/callback?" + new URLSearchParams({ state: at.searchParams.get("state")!, code }), { headers: { cookie: gone.headers.get("set-cookie")!.split(";")[0]! }, redirect: "manual" });
    const tokens = await b.exchange(callback);
    assert.equal(tokens.email, "user42@sso.example.test");
    assert.match(tokens.subject, /^oi-[A-Za-z0-9_-]{32}$/, "its sub is the provider's alone");
    assert.equal(tokens.subject, `oi-${(await digest(`${OIDC_ISSUER}\0user|42`)).slice(0, 32)}`);
  } finally {
    await h.close();
  }
});

test("a workspace open to sign-in: whoever the operator's OpenID provider signs in joins it as a member, not only its first", async () => {
  // (its owner the cloud's admin, as a machine's is: the workspace's seats are the admin's)
  const h = await harness({ oidc: true, mail: true, adminEmail: "owner@sso.example.test" });
  try {
    const owner = await h.login("owner");
    const team = (await (await h.as(owner)("POST", "/v1/workspaces", { name: "Machine" })).json()) as { id: string };
    const lab = (await (await h.as(owner)("POST", "/v1/workspaces", { name: "Lab" })).json()) as { id: string };
    const dir = await h.object("DIRECTORY", "primary");
    await dir.openToSignIn(team.id, true);
    // Carol was invited as an admin: without a role of the provider's, her invitation is hers to accept, not taken by
    // joining as a member.
    assert.equal((await h.as(owner)("POST", `/v1/workspaces/${team.id}/invitations`, { role: "admin", email: "carol@sso.example.test" })).status, 200);
    const roles = async (tokens: Tokens) => ((await (await h.as(tokens)("GET", "/v1/me")).json()) as { workspaces: { id: string; role: string }[] }).workspaces.map((w) => `${w.id === team.id ? "team" : w.id === lab.id ? "lab" : w.id} ${w.role}`);
    const bob = await h.login("bob");
    assert.deepEqual(await roles(bob), ["team member"], "in the open workspace, not the other");
    assert.deepEqual(await roles(await h.login("bob")), ["team member"], "signing in again changes nothing");
    assert.deepEqual(await roles(await h.login("carol")), []);
    assert.deepEqual((await roles(owner)).sort(), ["lab owner", "team owner"], "the owner stays its owner");
    // Closed again: nobody new joins; who joined stays.
    await dir.openToSignIn(team.id, false);
    assert.deepEqual(await roles(await h.login("dave")), []);
    assert.deepEqual(await roles(bob), ["team member"]);
  } finally {
    await h.close();
  }
});

test("a cloud signing in with Google opens no workspace to it: only its own OpenID provider's people join", async () => {
  const h = await harness({ adminEmail: "owner@example.test" });
  try {
    const owner = await h.login("owner");
    const team = (await (await h.as(owner)("POST", "/v1/workspaces", { name: "Machine" })).json()) as { id: string };
    await (await h.object("DIRECTORY", "primary")).openToSignIn(team.id, true);
    const eve = await h.login("eve");
    assert.deepEqual(((await (await h.as(eve)("GET", "/v1/me")).json()) as { workspaces: unknown[] }).workspaces, []);
  } finally {
    await h.close();
  }
});

test("a workspace open to sign-in gives each the role the OpenID provider gives them there (OIDC_ROLE_CLAIM), on every sign-in", async () => {
  const h = await harness({ oidc: true, oidcRoleClaim: "monoid_role", adminEmail: "owner@sso.example.test" });
  try {
    const signIn = async (sub: string, role?: unknown) => {
      const flow = await h.begin(sub);
      if (role !== undefined) h.codes.get(flow.googleCode)!.claims = { monoid_role: role };
      const done = await h.complete(flow);
      const answer = await h.exchange(flow, done.code);
      assert.equal(answer.status, 200);
      return (await answer.json()) as Tokens;
    };
    const owner = await signIn("owner", "owner");
    const team = (await (await h.as(owner)("POST", "/v1/workspaces", { name: "Machine" })).json()) as { id: string };
    await (await h.object("DIRECTORY", "primary")).openToSignIn(team.id, true);
    const role = async (tokens: Tokens) => ((await (await h.as(tokens)("GET", "/v1/me")).json()) as { workspaces: { id: string; role: string }[] }).workspaces.find((w) => w.id === team.id)?.role;
    // Carol's invitation as a member gives way to the provider's admin.
    assert.equal((await h.as(owner)("POST", `/v1/workspaces/${team.id}/invitations`, { role: "member", email: "carol@sso.example.test" })).status, 200);
    assert.equal(await role(await signIn("carol", "admin")), "admin");
    assert.equal(await role(await signIn("bob", "viewer")), "member", "a role still.fail has not is a member");
    assert.equal(await role(await signIn("dan", "owner")), "owner");
    // Changed in the console: changed here as they sign in again, up or down; one given here by hand is the provider's again.
    assert.equal(await role(await signIn("bob", "admin")), "admin");
    assert.equal(await role(await signIn("carol", "viewer")), "member");
    const dan = (await (await h.as(owner)("GET", `/v1/workspaces/${team.id}`)).json() as { members: { sub: string; email: string }[] }).members.find((m) => m.email === "dan@sso.example.test")!;
    assert.equal((await h.as(owner)("PATCH", `/v1/workspaces/${team.id}/members/${dan.sub}`, { role: "member" })).status, 200);
    assert.equal(await role(await signIn("dan", "owner")), "owner");
    // The last owner stays one whatever the provider says; with another owner there, they become what it says.
    assert.equal(await role(await signIn("dan", "admin")), "admin");
    assert.equal(await role(await signIn("owner", "admin")), "owner", "its last owner");
    assert.equal(await role(owner), "owner");
  } finally {
    await h.close();
  }
});

test("the organization origin is rejected without the enterprise plugin", async () => {
  const h = await harness();
  try {
    const account = await h.login("alice");
    const get = (path: string) => h.fetchWorker("api", "https://org.relay.example" + path, { headers: { authorization: `Bearer ${account.access_token}` } });
    const res = await get("/v1/orgs");
    assert.equal(res.status, 421);
    assert.deepEqual(await res.json(), { error: "invalid_origin" });
  } finally {
    await h.close();
  }
});
