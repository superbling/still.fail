// The privacy policy (web/public/privacy.html and its en/ twin), answered by the API's Worker on the stable hosts, the
// apps' and the sites' (wrangler.jsonc). The static Workers there go out only with a stable release, while this Worker
// goes out with every pipeline run and serves stable's people from then on: a page of the static Workers said nothing
// for days of what the cloud already kept. So the page goes out in the same deploy as what it tells of.
import zh from "../../web/public/privacy.html";
import en from "../../web/public/en/privacy.html";
import { monoidLegal } from "../../shared/legal.ts";
import { STILLFAIL, productOf } from "../../client/i18n/brand.ts";

const PATH = /^(\/(?:en\/)?privacy)(\.html|\/)?$/;

const HEADERS = {
  "content-security-policy": "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

/** The policy as the product of `request`'s host has it, or null for any other path. */
export function privacyPage(request: Request): Response | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const url = new URL(request.url);
  const asked = PATH.exec(url.pathname);
  if (!asked) return null;
  // (the page's other spellings go to it, as the static Workers send them)
  if (asked[2]) return new Response(null, { status: 307, headers: { ...HEADERS, location: asked[1]! + url.search } });
  const page = asked[1] === "/privacy" ? zh : en;
  const text = productOf(url.origin) === STILLFAIL ? page : monoidLegal(page);
  return new Response(request.method === "HEAD" ? null : text, { headers: { ...HEADERS, "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
}
