// Every test file must have an active CI runner: a test nobody runs shows green for a behavior nothing guards (four
// security behaviors of the station were found so). A test file (TEST: by its name) is run only when a workflow or
// action under `.github/` reaches a command that names it (directly, through a called `.sh` script or `case` branch,
// through a called `package.json` script, through an active LISTS entry, or through a reached PICKS program).
// A trigger's `paths:`, workflow `env:`, a comment (`#`, `//`, `/* ... */`), a shell `case` exclusion arm, an uncalled
// script/branch, a quarantined suite, or a cross-job `working-directory:` do not count.
// A file nothing runs fails unless WITHOUT gives the reason it stands. An entry whose file is gone, or that something
// runs now, fails too, and so does a LISTS or PICKS entry no reachable command invokes any more.
//   node scripts/orphan-tests.ts
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";

/// A test file by its name (vendor/ has its own upstream's).
export const TEST = /\.(?:test|spec)\.(?:[cm]?[jt]s|tsx|py)$|(?:^|\/)test_[^/]+\.py$|[-_]e2e\.(?:[cm]?[jt]s|py)$|(?:^|\/)contract\.py$/;
const WORKFLOWS = /^\.github\/.+\.ya?ml$/;

/// Files a runner reads its tests' paths from.
export const LISTS = ["pion/station-host/tests/ci-tap-suites.json", "scripts/pion-station-e2e-gate.mjs", "scripts/windows-checks.ts"];
/// Programs that take every file of a pattern (`says`: what of the pattern the program's own source must still have).
export const PICKS: readonly Pick[] = [
  { by: "cloud/test/run.ts", takes: "cloud/test/*.test.ts", says: ".test.ts" },
  { by: "pion/station-host/tests/run-node-http-blackbox.mjs", takes: "pion/station-host/tests/e2e/blackbox-http-*.test.ts", says: "blackbox-http-" },
];

const BY_HAND = "by hand, as its head says: ";
/// The test files nothing runs in CI, each with why it stands. Rather have CI run a test, or delete it, than add one.
const WITHOUT: Record<string, string> = {
  "pion/client-core/test/electron-data-dir.test.mjs": "needs macOS and pionc, which no job has beside the core's tests",
  "pion/client-core/test/sfreplay-core-traces.test.mjs": "needs pionc and the native core built with its shell; no job builds that driver for it",
  "pion/client-core/test/wasm-browser.test.mjs": "needs Chromium, esbuild and both wasm builds of the core in PION_CORE_WASM_DIR",
  "pion/client-core/test/wasm-worker-e2e.test.mjs": "needs Chromium, esbuild and both wasm builds of the core in PION_CORE_WASM_DIR",
  "pion/station-host/tests/e2e/mar-handover.test.ts": "needs the mar binary (STILLFAIL_MAR_BIN), which no workflow builds or passes",
  "pion/station-host/tests/steady/handover.test.ts": "only in manual scripts/side.sh pion-steady (isolated Linux machine benchmark, not in side.yml matrix)",
  "pion/station-host/tests/steady/incoming.test.ts": "only in manual scripts/side.sh pion-steady (isolated Linux machine benchmark, not in side.yml matrix)",
  "pion/station-host/tests/steady/load.test.ts": "only in manual scripts/side.sh pion-steady (isolated Linux machine benchmark, not in side.yml matrix)",
  "pion/station-host/tests/steady/throughput.test.ts": "only in manual scripts/side.sh pion-steady (isolated Linux machine benchmark, not in side.yml matrix)",
  "station/side/cursor-e2e.ts": BY_HAND + "a signed-in Cursor",
  "station/side/devin-e2e.ts": BY_HAND + "a signed-in Devin",
  "station/side/drive-e2e.ts": BY_HAND + "a person at a Mac to grant Documents",
  "station/side/lock-e2e.ts": BY_HAND + "a dev cloud and the iroh dev relay",
  "station/side/multi-workspace-lock-e2e.ts": "quarantined in scripts/pion-station-e2e-gate.mjs QUARANTINED_SUITES (~2/7 joined-lock sync race; CI does not pass --include-quarantined)",
  "station/side/permissions-e2e.ts": BY_HAND + "a Mac's GUI session and the Helper",
  "station/side/places-e2e.ts": BY_HAND + "a Mac's GUI session and the Helper",
  "station/side/screen-e2e.ts": BY_HAND + "a person at a Mac to grant the screen",
  "station/side/vault-e2e.ts": BY_HAND + "a dev cloud and the iroh dev relay",
  "test/e2e-local-cleanup.test.mjs": "macOS alone (it skips elsewhere), and no Mac job runs the root's tests",
  "web/test/connect.test.mjs": BY_HAND + "Chromium at CHROMIUM_PATH",
};

export type Pick = { by: string; takes: string; says: string };
export type Rules = { lists: readonly string[]; picks: readonly Pick[]; without: Readonly<Record<string, string>> };
export type RunStep = { command: string; workdir: string; matrix: Readonly<Record<string, readonly string[]>> };

/// Strips `#` comments from shell lines (ignoring `#` inside single/double quotes).
export function stripShellComments(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      let sq = false;
      let dq = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i]!;
        if (ch === "\\" && !sq) {
          i++;
          continue;
        }
        if (ch === "'" && !dq) sq = !sq;
        else if (ch === '"' && !sq) dq = !dq;
        else if (ch === "#" && !sq && !dq && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i);
      }
      return line;
    })
    .join("\n");
}

/// Strips `//` and `/* ... */` comments from JS/TS source while preserving string literals.
export function stripJsComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      out += ch;
      i++;
      while (i < text.length) {
        const c = text[i]!;
        out += c;
        if (c === "\\" && i + 1 < text.length) {
          out += text[i + 1]!;
          i += 2;
          continue;
        }
        i++;
        if (c === q) break;
      }
    } else if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

/// Strips empty-body shell `case` arms (e.g. `case $f in skip-*.test.ts) ;; ... esac`) so excluded patterns are not counted.
export function stripCaseExclusions(shell: string): string {
  return shell.replace(/\bcase\b[\s\S]*?\besac\b/g, (block) =>
    block.replace(/(^|[;\n]|in\s+)([^;\n()]+?\))\s*;;/g, "$1 ;;"),
  );
}

const indentOf = (line: string) => /^ */.exec(line)![0].length;
const unquote = (s: string) => s.trim().replace(/^(['"])(.*)\1$/, "$2");

function parseYamlArray(raw: string): string[] {
  const inner = raw.trim().replace(/^\[/, "").replace(/\]$/, "");
  if (!inner.trim()) return [];
  return inner.split(",").map(unquote).filter(Boolean);
}

/// Extracts executable `run:` steps of a workflow or composite action, each scoped to its own step/job `working-directory:`
/// and its job's `strategy.matrix` values (never crossing jobs, and never reading `paths:`, `env:`, or comments).
export function stepsOf(yml: string): RunStep[] {
  const out: RunStep[] = [];
  const lines = yml.split("\n");
  let inJobs = false;
  let jobsIndent = -1;
  let jobIndent = -1;
  let jobWorkdir = ".";
  let jobMatrix: Record<string, string[]> = {};
  let inDefaults = false;
  let defaultsIndent = -1;
  let inDefaultsRun = false;
  let defaultsRunIndent = -1;
  let inMatrix = false;
  let matrixIndent = -1;
  let matrixListKey: string | null = null;
  let matrixListIndent = -1;
  let inSteps = false;
  let stepsIndent = -1;
  let stepIndent = -1;
  let stepWorkdir: string | null = null;
  let pendingRunIdx = -1;

  const addMatrix = (key: string, val: string) => {
    if (!val) return;
    const arr = (jobMatrix[key] ??= []);
    if (!arr.includes(val)) arr.push(val);
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const stripped = raw.replace(/(^|\s)#.*$/, "");
    const trimmed = stripped.trim();
    if (!trimmed) continue;
    const ind = indentOf(raw);

    // Top-level sections
    if (ind === 0) {
      inJobs = /^jobs:\s*$/.test(trimmed);
      jobsIndent = inJobs ? 0 : -1;
      jobIndent = -1;
      jobWorkdir = ".";
      jobMatrix = {};
      inDefaults = inDefaultsRun = inMatrix = inSteps = false;
      stepWorkdir = null;
      pendingRunIdx = -1;
      if (/^runs:\s*$/.test(trimmed)) {
        // Composite action (`runs:\n  steps:`)
        inJobs = false;
        jobIndent = 0;
      }
      continue;
    }

    // Track exiting nested sections by indentation
    if (inDefaultsRun && ind <= defaultsRunIndent) inDefaultsRun = false;
    if (inDefaults && ind <= defaultsIndent) inDefaults = false;
    if (matrixListKey !== null && ind <= matrixListIndent) matrixListKey = null;
    if (inMatrix && ind <= matrixIndent) {
      inMatrix = false;
      matrixListKey = null;
    }
    if (inSteps && ind <= stepsIndent) {
      inSteps = false;
      stepIndent = -1;
      stepWorkdir = null;
      pendingRunIdx = -1;
    }

    // New job under `jobs:`
    if (inJobs && (jobIndent === -1 || ind === jobIndent) && /^[\w-]+:\s*$/.test(trimmed)) {
      jobIndent = ind;
      jobWorkdir = ".";
      jobMatrix = {};
      inDefaults = inDefaultsRun = inMatrix = inSteps = false;
      stepWorkdir = null;
      pendingRunIdx = -1;
      continue;
    }

    // Job-level `defaults:` -> `run:` -> `working-directory:`
    if (!inSteps && /^defaults:\s*$/.test(trimmed)) {
      inDefaults = true;
      defaultsIndent = ind;
      continue;
    }
    if (inDefaults && !inDefaultsRun && /^run:\s*$/.test(trimmed)) {
      inDefaultsRun = true;
      defaultsRunIndent = ind;
      continue;
    }
    if (inDefaultsRun) {
      const m = /^working-directory:\s*(.+)$/.exec(trimmed);
      if (m) jobWorkdir = unquote(m[1]!);
      continue;
    }

    // Job-level `matrix:`
    if (!inSteps && /^matrix:\s*$/.test(trimmed)) {
      inMatrix = true;
      matrixIndent = ind;
      matrixListKey = null;
      continue;
    }
    if (inMatrix) {
      const inlineArr = /^([\w-]+):\s*(\[.*\])$/.exec(trimmed);
      if (inlineArr) {
        for (const v of parseYamlArray(inlineArr[2]!)) addMatrix(inlineArr[1]!, v);
        continue;
      }
      const listStart = /^([\w-]+):\s*$/.exec(trimmed);
      if (listStart) {
        matrixListKey = listStart[1]!;
        matrixListIndent = ind;
        continue;
      }
      if (matrixListKey === "include") {
        const kv = /^-?\s*([\w-]+):\s*([^\s[{].*)$/.exec(trimmed);
        if (kv) addMatrix(kv[1]!, unquote(kv[2]!));
        continue;
      }
      if (matrixListKey !== null) {
        const item = /^-\s*(.+)$/.exec(trimmed);
        if (item) addMatrix(matrixListKey, unquote(item[1]!));
        continue;
      }
      continue;
    }

    // `steps:` section (in workflow job or composite action)
    if (!inSteps && /^steps:\s*$/.test(trimmed)) {
      inSteps = true;
      stepsIndent = ind;
      stepIndent = -1;
      stepWorkdir = null;
      pendingRunIdx = -1;
      continue;
    }

    if (inSteps) {
      if (trimmed.startsWith("- ") && (stepIndent === -1 || ind <= stepIndent)) {
        stepIndent = ind;
        stepWorkdir = null;
        pendingRunIdx = -1;
      }
      const wdMatch = /^(?:-\s+)?working-directory:\s*(.+)$/.exec(trimmed);
      if (wdMatch) {
        stepWorkdir = unquote(wdMatch[1]!);
        if (pendingRunIdx >= 0) out[pendingRunIdx]!.workdir = stepWorkdir;
        continue;
      }
      const runMatch = /^(\s*(?:- )?)run:\s*(.*)$/.exec(raw);
      if (runMatch) {
        const prefixLen = runMatch[1]!.length;
        const rest = runMatch[2]!;
        let cmd: string;
        if (!/^[|>][+-]?\d*[+-]?\s*(?:#.*)?$/.test(rest)) {
          cmd = rest;
        } else {
          const block: string[] = [];
          for (; i + 1 < lines.length && (lines[i + 1]!.trim() === "" || indentOf(lines[i + 1]!) > prefixLen); i++) {
            block.push(lines[i + 1]!);
          }
          cmd = block.join("\n");
        }
        const matrixCopy: Record<string, string[]> = {};
        for (const [k, v] of Object.entries(jobMatrix)) matrixCopy[k] = [...v];
        pendingRunIdx = out.length;
        out.push({ command: cmd, workdir: stepWorkdir ?? jobWorkdir, matrix: matrixCopy });
      }
    }
  }
  return out;
}

/// The commands of a workflow or an action: what each `run:` says, on its line or in its block.
export function runsOf(yml: string): string[] {
  const out: string[] = [];
  const lines = yml.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*(?:- )?)run:\s*(.*)$/.exec(lines[i]!);
    if (!m) continue;
    if (!/^[|>][+-]?\d*[+-]?\s*(?:#.*)?$/.test(m[2]!)) {
      out.push(m[2]!);
      continue;
    }
    const block: string[] = [];
    for (; i + 1 < lines.length && (lines[i + 1]!.trim() === "" || /^\s*/.exec(lines[i + 1]!)![0].length > m[1]!.length); i++) block.push(lines[i + 1]!);
    out.push(block.join("\n"));
  }
  return out;
}

/// A path pattern as a shell reads it: `*` within a name, `**/` any directories, `{a,b}` either.
export function patternOf(glob: string): RegExp {
  let re = "";
  let open = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (glob.startsWith("**/", i)) {
      re += "(?:.+/)?";
      i += 2;
    } else if (c === "*") re += "[^/]*";
    else if (c === "{") {
      re += "(?:";
      open++;
    } else if (c === "}" && open > 0) {
      re += ")";
      open--;
    } else if (c === "," && open > 0) re += "|";
    else re += c.replace(/[.+?^$()|[\]\\{}]/g, "\\$&");
  }
  return new RegExp(`^${re}${")".repeat(open)}$`);
}

/// Extracts named `case` arms from a dispatcher shell script (such as `scripts/side.sh`).
function parseShellCaseDispatch(script: string): { defaults: string[]; arms: Map<string, string> } | null {
  const clean = stripShellComments(script);
  const partsDef = /\bparts=\$\{\*:-(.*?)\}/.exec(clean);
  const caseMatch = /\bcase\s+\$(?:part|\{part\}|1)\s+in\b([\s\S]*)\besac\b/.exec(clean);
  if (!caseMatch) return null;
  const body = caseMatch[1]!;
  const arms = new Map<string, string>();
  // Split top-level arms of the `case $part in ... esac` by tracking nested `case ... esac` depth.
  let depth = 0;
  let armStart = 0;
  let curLabels: string[] | null = null;
  const lines = body.split("\n");
  let buf: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (curLabels === null) {
      const m = /^([a-zA-Z0-9_.*|-]+)\)\s*(.*)$/.exec(t);
      if (m) {
        curLabels = m[1]!.split("|").map((s) => s.trim());
        buf = [];
        const rest = m[2]!;
        if (rest) {
          if (/\bcase\b/.test(rest)) depth++;
          if (/\besac\b/.test(rest)) depth = Math.max(0, depth - 1);
          if (depth === 0 && rest.endsWith(";;")) {
            buf.push(rest.slice(0, -2));
            for (const lbl of curLabels) arms.set(lbl, buf.join("\n"));
            curLabels = null;
            armStart++;
          } else {
            buf.push(rest);
          }
        }
      }
    } else {
      if (/\bcase\b/.test(t) && !/\besac\b/.test(t)) depth++;
      if (depth > 0 && /\besac\b/.test(t)) {
        depth = Math.max(0, depth - 1);
        buf.push(line);
        continue;
      }
      if (depth === 0 && /;;\s*$/.test(t)) {
        buf.push(line.replace(/;;\s*$/, ""));
        for (const lbl of curLabels) arms.set(lbl, buf.join("\n"));
        curLabels = null;
        armStart++;
      } else {
        buf.push(line);
      }
    }
  }
  void armStart;
  const defaults = partsDef ? partsDef[1]!.trim().split(/\s+/).filter(Boolean) : [];
  return arms.size > 0 ? { defaults, arms } : null;
}

/// Expands `${{ matrix.<key> }}` placeholders inside a command line into concrete values.
function expandMatrixExpr(token: string, matrix: Readonly<Record<string, readonly string[]>>): string[] {
  const m = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/.exec(token.trim());
  if (!m) return [token];
  return [...(matrix[m[1]!] ?? [])];
}

/// Extracts `file: "..."` entries from an array declaration `export const <name> = [ ... ]` in JS/TS source.
function extractSuiteArrayFiles(cleanJs: string, constName: string): string[] {
  const startRe = new RegExp(`\\bexport\\s+const\\s+${constName}\\s*=\\s*\\[`);
  const m = startRe.exec(cleanJs);
  if (!m) return [];
  let depth = 1;
  let i = m.index + m[0].length;
  const start = i;
  while (i < cleanJs.length && depth > 0) {
    const ch = cleanJs[i]!;
    if (ch === "[") depth++;
    else if (ch === "]") depth--;
    i++;
  }
  const slice = cleanJs.slice(start, i - 1);
  return [...slice.matchAll(/\bfile\s*:\s*["']([^"']+)["']/g)].map((x) => x[1]!);
}

/// Extracts `String.raw\`...\`` script bodies from `scripts/windows-checks.ts`.
function extractRawTemplateCommands(cleanJs: string): string[] {
  return [...cleanJs.matchAll(/String\.raw`([\s\S]*?)`/g)].map((m) => m[1]!);
}

type WorkItem = { file: string; base: string; command: string; matrix: Readonly<Record<string, readonly string[]>> };

/// What is wrong, a line each: tests nothing runs in CI, and rules gone stale.
export function orphans(tracked: readonly string[], read: (file: string) => string, rules: Rules): string[] {
  const tests = tracked.filter((f) => TEST.test(f) && !f.startsWith("vendor/"));
  const known = new Set(tests);
  const has = new Set(tracked);
  const run = new Set<string>();
  const issues: string[] = [];

  const take = (pattern: string) => {
    if (!pattern || pattern.includes("$")) return;
    if (!/[*{]/.test(pattern)) {
      if (known.has(pattern)) run.add(pattern);
      return;
    }
    const re = patternOf(pattern);
    for (const t of tests) if (re.test(t)) run.add(t);
  };

  // Seed worklist strictly from `.github/**/*.yml` executable `run:` steps.
  const queue: WorkItem[] = [];
  const visited = new Set<string>();
  const enqueue = (item: WorkItem) => {
    const key = `${item.file}\0${item.base}\0${item.command}`;
    if (visited.has(key)) return;
    visited.add(key);
    queue.push(item);
  };

  const workflows = tracked.filter((f) => WORKFLOWS.test(f) && !f.startsWith("vendor/"));
  for (const wf of workflows) {
    for (const step of stepsOf(read(wf))) {
      enqueue({ file: wf, base: step.workdir, command: stripShellComments(step.command), matrix: step.matrix });
    }
  }

  // Track all reachable executable commands so LISTS and PICKS are checked ONLY against reached commands.
  const reachedCommands: WorkItem[] = [];
  const pkgCache = new Map<string, Record<string, string>>();
  const readPkgScripts = (pkgPath: string): Record<string, string> => {
    let s = pkgCache.get(pkgPath);
    if (!s) {
      try {
        s = (JSON.parse(read(pkgPath)) as { scripts?: Record<string, string> }).scripts ?? {};
      } catch {
        s = {};
      }
      pkgCache.set(pkgPath, s);
    }
    return s;
  };

  const resolveIn = (bases: Iterable<string>, rel: string): string | null => {
    if (!rel || rel.includes("$")) return null;
    for (const b of bases) {
      const candidate = normalize(join(b, rel));
      if (has.has(candidate)) return candidate;
    }
    return null;
  };

  const processCommand = (item: WorkItem) => {
    reachedCommands.push(item);
    const cleaned = stripCaseExclusions(item.command);
    // Only strip known repo-root/cwd variables (`$PWD`, `$GITHUB_WORKSPACE`, `$ROOT`, `$root`), and drop `touches` regex predicates.
    const t = cleaned
      .replace(/\btouches\s+(?:'[^']*'|"[^"]*")/g, "touches ''")
      .replace(/\$(?:PWD|GITHUB_WORKSPACE|ROOT|root)\b|\$\{(?:PWD|GITHUB_WORKSPACE|ROOT|root)\}/g, "");
    const bases = new Set<string>([normalize(item.base)]);
    for (const m of t.matchAll(/(?:\bcd|--dir|\s-C)\s+["']?([\w./-]+)/g)) {
      const dir = m[1]!;
      if (dir.includes("$")) continue;
      bases.add(normalize(join(item.base, dir)));
    }

    // 1. Follow `.sh` script invocations.
    for (const m of cleaned.matchAll(/(?:^|[;&|(\s])(?:(?:sh|bash)\s+(?:-[a-zA-Z]+\s+)*)?["']?([\w./-]+\.sh)["']?([^\n;&|]*)/g)) {
      const shPath = resolveIn(bases, m[1]!);
      if (!shPath) continue;
      const shText = read(shPath);
      const argsRaw = (m[2] ?? "").trim();
      const dispatch = parseShellCaseDispatch(shText);
      if (dispatch) {
        const tokens = (argsRaw.match(/\$\{\{[^}]+\}\}|[^\s]+/g) ?? []).filter((x) => x && !x.startsWith("-") && !x.includes("="));
        const parts = tokens.length === 0
          ? dispatch.defaults
          : tokens.flatMap((tok) => expandMatrixExpr(tok, item.matrix));
        for (const part of parts) {
          const arm = dispatch.arms.get(part);
          if (arm) enqueue({ file: shPath, base: ".", command: arm, matrix: item.matrix });
        }
      } else {
        enqueue({ file: shPath, base: ".", command: stripShellComments(shText), matrix: item.matrix });
      }
    }

    // 2. Follow `pnpm` / `npm` script invocations into only the called `package.json` scripts.
    for (const m of cleaned.matchAll(/\b(?:pnpm|npm)\s+(?:(?:--dir|-C|--prefix)\s+["']?([\w./-]+)["']?\s+)?(?:run\s+)?([a-zA-Z0-9:_-]+)/g)) {
      const dirArg = m[1];
      const scriptName = m[2]!;
      if (["install", "exec", "dlx", "add", "remove", "ci", "store", "fetch", "pack", "publish", "why", "ls"].includes(scriptName)) continue;
      const searchBases = dirArg ? [normalize(join(item.base, dirArg)), normalize(dirArg)] : [...bases];
      for (const b of searchBases) {
        const pkgPath = normalize(join(b, "package.json"));
        if (!has.has(pkgPath)) continue;
        const scriptCmd = readPkgScripts(pkgPath)[scriptName];
        if (scriptCmd) {
          enqueue({ file: pkgPath, base: dirname(pkgPath), command: stripShellComments(scriptCmd), matrix: item.matrix });
        }
      }
    }

    // 3. Extract test file paths and globs directly executed by this command (ignoring paths with unknown `$VAR`).
    const paths: string[] = [];
    for (const m of t.matchAll(/(?:^|[\s"'=,(])((?:[\w@.*/-]|\{[\w,.*-]+\})+\.(?:[cm]?[jt]s|tsx|py))\b/g)) {
      paths.push(m[1]!);
    }
    for (const m of t.matchAll(/unittest discover -s (\S+) -p ['"]([^'"]+)['"]/g)) {
      paths.push(`${m[1]}/${m[2]}`);
    }
    for (const p of new Set(paths)) {
      if (p.includes("$")) continue;
      const rel = p.replace(/^\/+/, "");
      for (const b of bases) take(normalize(join(b, rel)));
    }
  };

  while (queue.length > 0) processCommand(queue.shift()!);

  // Helper: whether a runner file is invoked by at least one reachable command (never matching raw YAML/comments).
  const isReached = (file: string) => {
    const tail = `${basename(dirname(file))}/${basename(file)}`;
    return reachedCommands.some((c) => c.command.includes(file) || c.command.includes(tail));
  };

  // Process LISTS structurally.
  for (const file of rules.lists) {
    if (!has.has(file)) {
      issues.push(`${file}: a LISTS entry with no such file: take it out`);
      continue;
    }
    if (file.endsWith(".json")) {
      const helper = file.replace(/\.json$/, ".mjs");
      // Check if helper is invoked directly or via `load_suite` (when workflow defines helper in TAP_SUITES).
      const helperReached = isReached(helper) || reachedCommands.some((c) => /\bload_suite\b/.test(c.command));
      if (!helperReached) {
        issues.push(`${file}: a LISTS entry no command reads: take it out, or run it`);
        continue;
      }
      const suites = JSON.parse(read(file)) as Record<string, { files?: string[] }>;
      // Collect every suite name or prefix actually invoked by reachable commands.
      const invokedExact = new Set<string>();
      const invokedPrefixes = new Set<string>();
      for (const c of reachedCommands) {
        // Explicit `node .../<helper> (node-args|files) <name>` or `load_suite <name>`
        for (const m of c.command.matchAll(/\bload_suite\s+["']?([^\s"']+)["']?/g)) {
          const arg = m[1]!;
          if (arg.includes("$")) {
            const pref = /^([a-zA-Z0-9_-]+:)\$/.exec(arg);
            if (pref) {
              // Expand against job matrix `suites` / `shard` values (skipping non-TAP modes like `blackbox-*`).
              const vals = [...(c.matrix.suites ?? []), ...(c.matrix.shard ?? [])];
              for (const v of vals) {
                for (const tok of v.split(/\s+/)) if (tok) invokedExact.add(pref[1]! + tok);
              }
            }
          } else {
            invokedExact.add(arg);
          }
        }
        const helperBase = basename(helper);
        for (const m of c.command.matchAll(new RegExp(`${helperBase.replace(/\./g, "\\.")}["']?\\s+(?:node-args|files)\\s+["']?([^\\s"']+)["']?`, "g"))) {
          invokedExact.add(m[1]!);
        }
        for (const m of c.command.matchAll(new RegExp(`(?:${helperBase.replace(/\./g, "\\.")}|\\$helper)["']?\\s+list\\s+["']?([^\\s"']+)["']?`, "g"))) {
          invokedPrefixes.add(m[1]!);
        }
      }
      for (const [suiteKey, def] of Object.entries(suites)) {
        const active = invokedExact.has(suiteKey) || [...invokedPrefixes].some((p) => suiteKey.startsWith(p));
        if (!active) continue;
        for (const f of def.files ?? []) take(normalize(f));
      }
    } else if (file.endsWith("pion-station-e2e-gate.mjs")) {
      if (!isReached(file)) {
        issues.push(`${file}: a LISTS entry no command reads: take it out, or run it`);
        continue;
      }
      const cleanJs = stripJsComments(read(file));
      for (const f of extractSuiteArrayFiles(cleanJs, "SUITES")) take(normalize(f));
      const includesQuarantined = reachedCommands.some((c) => c.command.includes("pion-station-e2e-gate.mjs") && c.command.includes("--include-quarantined"));
      if (includesQuarantined) {
        for (const f of extractSuiteArrayFiles(cleanJs, "QUARANTINED_SUITES")) take(normalize(f));
      }
    } else if (file.endsWith("windows-checks.ts")) {
      if (!isReached(file)) {
        issues.push(`${file}: a LISTS entry no command reads: take it out, or run it`);
        continue;
      }
      const cleanJs = stripJsComments(read(file));
      for (const cmd of extractRawTemplateCommands(cleanJs)) {
        enqueue({ file, base: ".", command: stripShellComments(cmd), matrix: {} });
      }
      while (queue.length > 0) processCommand(queue.shift()!);
    } else {
      if (!isReached(file)) {
        issues.push(`${file}: a LISTS entry no command reads: take it out, or run it`);
        continue;
      }
      const cleanJs = stripJsComments(read(file));
      enqueue({ file, base: dirname(file), command: cleanJs, matrix: {} });
      while (queue.length > 0) processCommand(queue.shift()!);
    }
  }

  // Process PICKS strictly against reached commands.
  for (const { by, takes, says } of rules.picks) {
    if (!has.has(by)) issues.push(`${by}: a PICKS entry with no such file: take it out`);
    else if (!isReached(by)) issues.push(`${by}: a PICKS entry no command runs: take it out, or run it`);
    else if (!stripJsComments(read(by)).includes(says)) issues.push(`${by}: no longer says ${JSON.stringify(says)}: correct what PICKS has it take`);
    else take(takes);
  }

  for (const [file, why] of Object.entries(rules.without)) {
    if (why.trim() === "") issues.push(`${file}: in WITHOUT with no reason`);
    if (!known.has(file)) issues.push(`${file}: in WITHOUT, and no such test file: take it out`);
    else if (run.has(file)) issues.push(`${file}: in WITHOUT, and something runs it now: take it out`);
  }
  for (const t of tests) {
    if (!run.has(t) && !Object.hasOwn(rules.without, t)) {
      issues.push(`${t}: no workflow or script runs this test: have one run it, or delete it (scripts/orphan-tests.ts says what counts)`);
    }
  }
  return issues;
}

if (import.meta.main) main();

function main() {
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter((f) => f !== "");
  const issues = orphans(tracked, (f) => readFileSync(join(root, f), "utf8"), { lists: LISTS, picks: PICKS, without: WITHOUT });
  for (const i of issues) console.error(i);
  if (issues.length > 0) process.exit(1);
}
