import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { monoidLegal } from "../../shared/legal.ts";
import { harness } from "./harness.ts";

// src/privacy.ts: the privacy policy goes out with the API, ahead of the static Workers, which only a stable release
// deploys on these hosts.
const page = (path: string) => readFileSync(new URL(`../../web/public${path}.html`, import.meta.url), "utf8");

test("the privacy policy is the API's own on the app's host and the site's, in both languages; other hosts keep their static one", async () => {
  const h = await harness();
  try {
    for (const path of ["/privacy", "/en/privacy"]) {
      for (const url of [`${h.origin}${path}`, `${h.origin}${path}?from=app`, `https://short.example${path}`]) {
        const answer = await h.mf.dispatchFetch(url);
        assert.equal(answer.status, 200, url);
        assert.equal(await answer.text(), page(path), url);
        assert.equal(answer.headers.get("content-type"), "text/html; charset=utf-8");
        assert.equal(answer.headers.get("cache-control"), "no-cache");
        assert.equal(answer.headers.get("x-content-type-options"), "nosniff");
        assert.match(answer.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
      }
      for (const other of [`${path}.html`, `${path}/`]) {
        const moved = await h.fetch(other, { redirect: "manual" });
        assert.deepEqual([moved.status, moved.headers.get("location")], [307, path], other);
        assert.equal((await h.fetch(`${other}?from=app`, { redirect: "manual" })).headers.get("location"), `${path}?from=app`);
      }
      const head = await h.fetch(path, { method: "HEAD" });
      assert.deepEqual([head.status, await head.text()], [200, ""]);
      assert.equal((await h.fetch(`${path}-other`)).status, 404);
      assert.notEqual(await (await h.fetchBeta(path)).text(), page(path), "the test channel's host is its static Worker's");
    }
  } finally {
    await h.close();
  }
});

test("on monoid's hosts the policy is monoid's; a cloud that moved into another still answers it itself", async () => {
  const h = await harness({ origin: "https://app.monoid.build" });
  try {
    for (const path of ["/privacy", "/en/privacy"]) {
      const text = await (await h.fetch(path)).text();
      assert.equal(text, monoidLegal(page(path)));
      assert.match(text, /AFK AI, Inc\./);
      assert.doesNotMatch(text, /still\.fail/);
    }
  } finally {
    await h.close();
  }
  const moved = await harness({ origin: "https://app.still.fail", forwardTo: "https://app.monoid.build", forwardSecret: "s".repeat(40) });
  try {
    assert.equal(await (await moved.fetch("/privacy")).text(), page("/privacy"));
  } finally {
    await moved.close();
  }
});
