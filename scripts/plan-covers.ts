// Every file a deployed part is built from deploys it: for cloud's Workers (the api, the web's, the admin's, the
// preview host's with the annotate bundle it carries) and the scripts the betas are signed and given their deltas by, the
// files their bundles take in (esbuild's metafile, npm's packages aside: package.json and the lockfiles say those), each
// asked of scripts/plan.sh on its own; for the native parts (the station's among them) and the TUI, what
// scripts/native.ts and their manifests say they are made of. A file the plan does not name for a part that is built from
// it is a change that part never gets (rules/js deployed nothing until 2026-11-05: #3935's and #3983's rules reached no station, cloud or app).
//   node scripts/plan-covers.ts
import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inputsIn, inputsOf, tree } from "./native.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// (station's esbuild, as its build takes it; only what is used of it, typed: the scripts' typecheck has no esbuild)
const esbuild = createRequire(resolve(root, "station/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ metafile?: { inputs: Record<string, unknown> } }>;
};

type Part = { name: string; entries: string[]; keys: string[]; alias?: Record<string, string>; conditions?: string[] };

const parts: Part[] = [
  // cloud's worker (cloud/wrangler.jsonc `main`)
  { name: "cloud's api", entries: ["cloud/src/index.ts"], keys: ["api"] },
  // cloud's static Workers (cloud/wrangler.web-beta.jsonc, wrangler.admin.jsonc, wrangler.preview.jsonc `main`), each
  // checked by deploy.py --dry-run (pipeline.yml's bundle)
  { name: "the web's Worker", entries: ["cloud/src/web.ts"], keys: ["web-beta", "bundle"] },
  { name: "the admin's Worker", entries: ["cloud/src/admin-web.ts"], keys: ["admin", "bundle"] },
  { name: "the preview host", entries: ["cloud/src/preview.ts"], keys: ["preview", "bundle"] },
  // (bundled by cloud/build-static.ts into the preview host's annotate.js)
  { name: "the preview's annotate bundle", entries: ["web/src/annotate/frame.ts"], keys: ["preview", "bundle"] },
  // What signs the Mac's and Windows' packages (scripts/release.sh, pion/app/scripts/beta.sh) and the station's, and
  // what makes their deltas (Android's too)
  { name: "the release signer", entries: ["scripts/release-sign.ts"], keys: ["mac_beta", "win_beta", "station"] },
  { name: "the release deltas", entries: ["scripts/release-deltas.ts"], keys: ["android_beta", "mac_beta", "win_beta", "station"] },
  // (the beta apps carry the Pion core, pion/client-core, which plan.sh names whole: no TypeScript bundle of theirs)
];

async function inputs(p: Part): Promise<string[]> {
  const r = await esbuild.build({
    entryPoints: p.entries.map((e) => resolve(root, e)),
    bundle: true,
    write: false,
    metafile: true,
    outdir: "/nowhere",
    platform: "node",
    format: "esm",
    packages: "external",
    alias: p.alias,
    conditions: p.conditions,
    resolveExtensions: [".ts", ".js", ".mjs", ".json"],
    loader: { ".md": "text", ".txt": "text", ".sql": "text", ".html": "text", ".css": "text", ".svg": "text", ".wasm": "binary", ".node": "file" },
    logLevel: "silent",
  });
  return Object.keys(r.metafile!.inputs)
    .map((f) => relative(root, resolve(root, f.replace(/^[a-z-]+:/, ""))))
    .filter((f) => !f.startsWith("..") && !f.includes("node_modules/"));
}

const files = new Map<string, Part[]>();
const partInputs = await Promise.all(parts.map((p) => inputs(p)));
parts.forEach((p, i) => {
  for (const f of partInputs[i]!) files.set(f, [...(files.get(f) ?? []), p]);
});
function scopedTree(dir: string, paths: string[]) {
  const specs = [...new Set(paths.map((p) => p.replace(/\/+$/, "")).filter(Boolean))];
  if (specs.length === 0 || specs.some((p) => p.startsWith(":"))) return tree(dir);
  const args = ["--", ...specs];
  const staged: [string, string][] = [];
  for (const line of execFileSync("git", ["ls-files", "-s", "-z", ...args], { cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0")) {
    if (!line) continue;
    const [meta, path] = line.split("\t");
    staged.push([path!, meta!.split(" ")[1]!]);
  }
  const dirty = new Set<string>();
  for (const cmd of [
    ["diff-files", "--name-only", "-z", ...args],
    ["ls-files", "-o", "--exclude-standard", "-z", ...args],
  ]) {
    for (const p of execFileSync("git", cmd, { cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0")) {
      if (p) dirty.add(p);
    }
  }
  return { root: dir, staged, dirty: [...dirty], hashes: new Map<string, string>() };
}

// Every production input to the station host, runner and launcher must trigger station=true.
const stationParts: Part[] = ["station-pion", "runner", "launcher"].map((name) => ({ name, entries: [], keys: ["station"] }));
const stationSpecs = stationParts.flatMap((part) => inputsOf(part.name));
const irohWasmSpecs = [...inputsOf("iroh-wasm"), "scripts/native.ts"];
const tuiStart = "pion/tui/packages/monoid_app";

// Start at monoid_app (whose `path` dependencies reach tui_host) and follow the local production package dependencies
// from their manifests: by `path`, and by `{ workspace = true }` through the enclosing workspace's
// `[workspace.dependencies]` (as test/native-missing-plan.test.ts walks pion-tui.yml's), whose manifest a change to then
// moves what the TUI is built from too.
const tuiPart: Part = { name: "Monoid TUI", entries: [], keys: ["tui"] };
const tuiPackages = new Set<string>();
const tuiWorkspaceManifests = new Set<string>();
// Each line without its comment: a `#` outside a string to the line's end.
const uncommented = (text: string) =>
  text.split("\n").map((line) => line.replace(/^((?:[^#"']|"[^"]*"|'[^']*')*)#.*$/, "$1")).join("\n");
const tomlSection = (text: string, name: string) =>
  text.split(new RegExp(`^\\[${name.replace(".", "\\.")}\\]\\s*$`, "m"))[1]?.split(/^\s*\[/m)[0] ?? "";
const manifestOf = (dir: string) => uncommented(readFileSync(resolve(root, dir, "pion.toml"), "utf8"));
const pathOf = (line: string) => /\bpath\s*=\s*(?:"([^"]+)"|'([^']+)')/.exec(line)?.slice(1).find(Boolean);
function workspaceOf(dir: string): string | undefined {
  for (let up = dirname(dir); up !== "." && up.startsWith("pion"); up = dirname(up)) {
    let text: string;
    try {
      text = manifestOf(up);
    } catch {
      continue;
    }
    if (/^\[workspace\]\s*$/m.test(text)) return up;
  }
  return undefined;
}
function visitTuiPackage(dir: string) {
  if (tuiPackages.has(dir)) return;
  tuiPackages.add(dir);
  for (const line of tomlSection(manifestOf(dir), "dependencies").split("\n")) {
    const path = pathOf(line);
    if (path) {
      visitTuiPackage(relative(root, resolve(root, dir, path)));
      continue;
    }
    const inherited = /^\s*([\w-]+)\s*=.*\bworkspace\s*=\s*true/.exec(line)?.[1];
    if (!inherited) continue;
    const ws = workspaceOf(dir);
    if (!ws) throw new Error(`plan-covers: ${dir}: ${inherited} inherits from a workspace, but none encloses it`);
    tuiWorkspaceManifests.add(`${ws}/pion.toml`);
    const entry = tomlSection(manifestOf(ws), "workspace.dependencies").split("\n")
      .find((l) => new RegExp(`^\\s*${inherited}\\s*=`).test(l));
    if (!entry) throw new Error(`plan-covers: ${ws}: no [workspace.dependencies] entry for ${inherited} (${dir})`);
    const wsPath = pathOf(entry);
    if (wsPath) visitTuiPackage(relative(root, resolve(root, ws, wsPath)));
  }
}
visitTuiPackage(tuiStart);
if (!tuiPackages.has("pion/tui/packages/tui_host")) throw new Error("plan-covers: monoid_app no longer reaches tui_host: start the walk there too");
const tuiInputs = [
  ...tuiPackages, ...tuiWorkspaceManifests,
  "pion/tui/scripts/build-monoid-tui.sh", "pion/app/TOOLCHAIN", "pion/app/TOOLCHAIN_SEED",
  "pion/station/scripts/ensure-pionc.sh", "pion/client-core/packages/core_abi/native/core_api.h", "pion/client-core/packages/core_runtime/native/apple_collate.h", "pion/app/native/electron_sealed.h",
  ...inputsOf("shell-station"), ...inputsOf("shell-apple-station"),
  "scripts/native.ts", "scripts/tui-release.ts", "scripts/release-sign.ts", "scripts/release-put.sh",
  "shared/release-signed.ts", "shared/release-keys.ts",
];
const listed = scopedTree(root, [...stationSpecs, ...irohWasmSpecs, ...tuiInputs]);
for (const part of stationParts) {
  const inputs = inputsIn(listed, inputsOf(part.name));
  if (!inputs) throw new Error(`plan-covers: could not list ${part.name} inputs from native.ts`);
  for (const [f] of inputs) files.set(f, [...(files.get(f) ?? []), part]);
}
// The browser's iroh (`iroh-wasm`, put in web/src/core/iroh-pkg by native.ts's `iroh-pkg` as the web is built), by what
// native.ts keys it on, native.ts itself among it (its recipe and toolchain are in the key).
const irohWasmPart: Part = { name: "the web's iroh", entries: [], keys: ["web-beta", "bundle"] };
const irohWasmFiles = inputsIn(listed, irohWasmSpecs);
if (!irohWasmFiles) throw new Error("plan-covers: could not list iroh-wasm inputs from native.ts");
for (const [f] of irohWasmFiles) {
  if (/\/(tests?|docs)\/|\.md$|[._-]test\.[^/]+$/.test(f)) continue;
  files.set(f, [...(files.get(f) ?? []), irohWasmPart]);
}
const tuiFiles = inputsIn(listed, tuiInputs);
if (!tuiFiles) throw new Error("plan-covers: could not list Monoid TUI inputs");
for (const [f] of tuiFiles) {
  if (/\/(tests?|docs)\/|\.md$|[._-]test\.[^/]+$/.test(f)) continue;
  files.set(f, [...(files.get(f) ?? []), tuiPart]);
}

function runBash(body: string, input: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = execFile("bash", ["-c", body], { cwd: root, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        if (stderr) process.stderr.write(stderr);
        reject(err);
      } else {
        resolvePromise(stdout);
      }
    });
    child.stdin!.end(input);
  });
}

// Group paths by their exact GNU grep -E match vector over scripts/plan.sh's ERE patterns,
// then invoke the real decide() in bash once per equivalence class (failing closed and retrying
// if decide() ever queries an unindexed pattern).
function collectPlanPatterns(): string[] {
  const planSh = readFileSync(resolve(root, "scripts/plan.sh"), "utf8");
  const checkSh = readFileSync(resolve(root, "scripts/check.sh"), "utf8");
  const decideBody = planSh.slice(planSh.indexOf("\ndecide() {\n"));
  const patterns = new Set<string>(["(^|/)(AGENTS|CLAUDE)\\.md$"]);
  const skipCommentLines = decideBody.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  const locals = new Map<string, string>();
  for (const m of skipCommentLines.matchAll(/\blocal\s+(pion_nonshipped_app|pion_nonshipped_core)='([^']+)'/g)) {
    locals.set(m[1]!, m[2]!);
  }
  for (const m of skipCommentLines.matchAll(/\bhas(?:_but)?\s+'([^']+)'(?=$|[\s;)])(?:\s+'([^']+)'(?=$|[\s;)]))?/g)) {
    if (m[1]) patterns.add(m[1]);
    if (m[2]) patterns.add(m[2]);
  }
  for (const m of skipCommentLines.matchAll(/\bhas_but\s+(?:"[^"]*"|\$\w+|'[^']*')\s+'([^']+)'(?=$|[\s;)])/g)) {
    if (m[1]) patterns.add(m[1]);
  }
  // Include lines that splice local ${pion_nonshipped_*} variables into single-quoted ERE literals.
  for (const line of skipCommentLines.split("\n")) {
    if (!line.includes("pion_nonshipped_")) continue;
    const expanded = line
      .replace(/'([^']*)'"\$\{([a-z_]+)\}"'([^']*)'/g, (_, a, v, b) => `'${a}${locals.get(v) ?? ""}${b}'`)
      .replace(/'([^']*)'"\$\{([a-z_]+)\}\|?\$\{([a-z_]+)\}"'([^']*)'/g, (_, a, v1, v2, b) => `'${a}${locals.get(v1) ?? ""}|${locals.get(v2) ?? ""}${b}'`);
    if (expanded !== line) {
      for (const m of expanded.matchAll(/(?:\bhas_but\s+(?:"[^"]*"|\$\w+|'[^']*')\s+|local\s+pion_beta_excl=)'([^']+)'/g)) {
        if (m[1]) patterns.add(m[1]);
      }
    }
  }
  for (const m of skipCommentLines.matchAll(/\blocal\s+(?:standalone_wf|updater_paths|updater_excl|pion_beta_excl|pion_scale_excl)='([^']+)'(?=$|[\s;)])/g)) {
    if (m[1]) patterns.add(m[1]);
  }
  for (const m of checkSh.matchAll(/^ *(?:station|g3)_paths(?:_but)?='([^']+)'$/gm)) {
    if (m[1]) patterns.add(m[1]);
  }
  return [...patterns];
}

async function indexPatterns(paths: string[], patterns: string[]): Promise<bigint[]> {
  const sigs = new Array<bigint>(paths.length).fill(0n);
  if (paths.length === 0 || patterns.length === 0) return sigs;
  const env: NodeJS.ProcessEnv = { ...process.env };
  const lines = ["set -euo pipefail", "batch=$(cat)"];
  patterns.forEach((pat, i) => {
    env[`_PC_P_${i}`] = pat;
    lines.push(`{ grep -nE -- "$_PC_P_${i}" <<< "$batch" || [[ $? == 1 ]]; } | cut -d: -f1 | tr '\\n' ' '; echo`);
  });
  const out = await runBash(lines.join("\n"), paths.join("\n") + "\n", env);
  const rows = out.split("\n");
  for (let i = 0; i < patterns.length; i++) {
    const bit = 1n << BigInt(i);
    const row = rows[i] ?? "";
    if (!row) continue;
    for (const num of row.trim().split(" ")) {
      if (num) {
        const idx = Number(num) - 1;
        sigs[idx] = (sigs[idx] ?? 0n) | bit;
      }
    }
  }
  return sigs;
}

const UNSEEN_PREFIX = "__PLAN_COVERS_UNSEEN__:";
async function runPlanByClass(
  paths: string[],
  env: NodeJS.ProcessEnv,
  emit: string,
  patterns: string[],
  sigs: bigint[],
): Promise<Map<string, string>> {
  const patIndex = new Map(patterns.map((p, i) => [p, i]));
  for (let round = 0; round < 8; round++) {
    const classes = new Map<string, { repIdx: number; members: string[] }>();
    for (let i = 0; i < paths.length; i++) {
      const k = paths[i] === "" ? "empty" : sigs[i]!.toString(16);
      const cur = classes.get(k);
      if (cur) cur.members.push(paths[i]!);
      else classes.set(k, { repIdx: i, members: [paths[i]!] });
    }
    const reps = [...classes.values()];
    const repEnv: NodeJS.ProcessEnv = { ...env };
    patterns.forEach((pat, i) => { repEnv[`_PC_P_${i}`] = pat; });
    const body = `PLAN_SOURCE=1; . scripts/plan.sh; range=
declare -A _pc_id=()
for ((_i=0; _i<${patterns.length}; _i++)); do _v="_PC_P_$_i"; _pc_id["\${!_v}"]="$_i"; done
_pc_unseen=0
has() {
  if [[ -z $changed ]]; then [[ $changed =~ $1 ]]; return; fi
  local id="\${_pc_id[$1]-}"
  if [[ -z $id ]]; then
    echo "${UNSEEN_PREFIX}$1" >&2
    _pc_unseen=1
    return 1
  fi
  [[ $_pc_hex == *",$id,"* ]]
}
has_but() { has "$1" && ! has "$2"; }
# Pass exact matched pattern-id list per representative so >63 patterns stay exact.
while IFS=$'\\t' read -r _pc_hex changed; do
  decide
  if (( _pc_unseen )); then exit 42; fi
  ${emit}
done`;
    // Build input lines: ",id1,id2,\tpath" for each representative.
    const input = reps.map(({ repIdx }) => {
      const s = sigs[repIdx]!;
      let matched = ",";
      for (let b = 0; b < patterns.length; b++) if ((s >> BigInt(b)) & 1n) matched += `${b},`;
      return `${matched}\t${paths[repIdx]!}`;
    }).join("\n") + "\n";
    let stdout: string;
    try {
      stdout = await new Promise<string>((resolvePromise, reject) => {
        const child = execFile("bash", ["-c", body], { cwd: root, env: repEnv, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }, (err, out, stderr) => {
          if (err) {
            if ((err as NodeJS.ErrnoException & { code?: number }).code === 42 && stderr.includes(UNSEEN_PREFIX)) {
              const unseen = [...new Set(stderr.split("\n").filter((l) => l.startsWith(UNSEEN_PREFIX)).map((l) => l.slice(UNSEEN_PREFIX.length)))];
              reject(Object.assign(new Error("unseen"), { unseen }));
              return;
            }
            if (stderr) process.stderr.write(stderr);
            reject(err);
          } else {
            resolvePromise(out);
          }
        });
        child.stdin!.end(input);
      });
    } catch (err) {
      const unseen = (err as { unseen?: string[] }).unseen;
      if (!unseen?.length) throw err;
      const fresh = unseen.filter((p) => !patIndex.has(p));
      if (!fresh.length) throw new Error(`plan-covers: unseen pattern loop: ${unseen.join(", ")}`);
      const extra = await indexPatterns(paths, fresh);
      const base = patterns.length;
      fresh.forEach((p, idx) => { patIndex.set(p, base + idx); patterns.push(p); });
      for (let i = 0; i < paths.length; i++) sigs[i] = (sigs[i] ?? 0n) | ((extra[i] ?? 0n) << BigInt(base));
      continue;
    }
    const outLines = stdout.length ? stdout.replace(/\n$/, "").split("\n") : [];
    if (outLines.length !== reps.length) throw new Error(`plan-covers: expected ${reps.length} decide outputs, got ${outLines.length}`);
    const byPath = new Map<string, string>();
    reps.forEach(({ members }, idx) => {
      const tail = outLines[idx]!;
      for (const m of members) byPath.set(m, tail);
    });
    return byPath;
  }
  throw new Error("plan-covers: exceeded unseen-pattern refinement rounds");
}

// Each file on its own: what plan.sh decides when it is the only one changed.
// (as main's half-hourly run plans it, whatever runs this: a pull request's plan holds back what only main deploys, the bundle)
const deploying = { ...process.env, GITHUB_EVENT_NAME: "schedule", GITHUB_REF: "refs/heads/main" };
const keys = [...files.keys()];
// The agents' rules are built into none of them, and deploy nothing wherever they lie (plan.sh `decide`).
const rules = execFileSync("git", ["ls-files", "AGENTS.md", "CLAUDE.md", "*/AGENTS.md", "*/CLAUDE.md"], { cwd: root, encoding: "utf8" }).trim().split("\n");
const allPaths = [...keys, ...rules];
const patterns = collectPlanPatterns();
const allSigs = await indexPatterns(allPaths, patterns);
const keySigs = allSigs.slice(0, keys.length);
const ruleSigs = allSigs.slice(keys.length);
const [keyMap, ruleMap] = await Promise.all([
  runPlanByClass(
    keys,
    deploying,
    `parts="\${static[*]-}"; echo "api=$api station=$station tui=$tui android_beta=$android_beta mac_beta=$mac_beta win_beta=$win_beta bundle=$bundle static=\${parts// /,}"`,
    [...patterns],
    keySigs,
  ),
  runPlanByClass(
    rules,
    { ...process.env, GITHUB_EVENT_NAME: "workflow_dispatch" },
    `echo "parts=\${static[*]-} api=$api relay=$relay station=$station tui=$tui android_beta=$android_beta mac_beta=$mac_beta win_beta=$win_beta windows_natives=$windows_natives check_mac=$check_mac"`,
    [...patterns],
    ruleSigs,
  ),
]);
const out = keys.map((k) => `${k} ${keyMap.get(k)!}`).join("\n");
const rulesOut = rules.map((r) => `${r} ${ruleMap.get(r)!}`).join("\n");

const missed: string[] = [];
for (const line of out.trim().split("\n")) {
  if (!line) continue;
  const [file, ...said] = line.split(" ");
  const deploys = new Set(said.filter((s) => s.endsWith("=true")).map((s) => s.slice(0, -5)));
  for (const s of said.find((w) => w.startsWith("static="))?.slice(7).split(",").filter(Boolean) ?? []) deploys.add(s);
  for (const p of files.get(file!) ?? []) {
    const lacking = p.keys.filter((k) => !deploys.has(k));
    if (lacking.length) missed.push(`${file}: ${p.name} is built from it, but a change to it alone deploys no ${lacking.join(", ")}`);
  }
}
for (const line of rulesOut.trim().split("\n")) {
  if (!line) continue;
  const [file, ...said] = line.split(" ");
  const does = said.filter((s) => s.endsWith("=true") || (s.startsWith("parts=") && s !== "parts="));
  if (files.has(file!)) missed.push(`${file}: a part is built from it, so it is no rule file alone: name it otherwise`);
  else if (does.length) missed.push(`${file}: the agents' rules deploy nothing, but a change to it alone does ${does.join(", ")}`);
}
console.log(`plan-covers: ${files.size} files ${[...parts, ...stationParts, irohWasmPart, tuiPart].map((p) => p.name).join(", ")} are built from`);
if (missed.length) {
  console.error(missed.join("\n") + "\n(say so in scripts/plan.sh)");
  process.exit(1);
}
