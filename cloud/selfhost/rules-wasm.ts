import type { Plugin } from "esbuild";
import { readFile } from "node:fs/promises";

// Wrangler supplies the compiled module. Miniflare and self-hosted workerd
// resolve this import from the API worker's module list. A page the API answers (src/privacy.ts) is its text, as
// Wrangler's default rules have it.
export const rulesWasm: Plugin = {
  name: "rules-wasm",
  setup(build) {
    build.onResolve({ filter: /\/pion\/rules\/js\/rules\.wasm$/ }, () => ({ path: "./rules.wasm", external: true }));
    build.onLoad({ filter: /\.html$/ }, async ({ path }) => ({ contents: await readFile(path, "utf8"), loader: "text" }));
  },
};
