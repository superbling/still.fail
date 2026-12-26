// The cloud's tests run in exactly one of the pipeline's jobs that run scripts/check.sh: with no part named they are
// part ts's (a local run), with parts named only part cloud-tests' (CI's check-base). Each job that runs the check names
// its parts, so none runs everything, and one names cloud-tests, so an `all` run (a change to CI) runs them once,
// neither skipped nor twice. A change to the parts or to check.sh's two gates fails here first.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// A git hook runs this with the repository's own GIT_DIR and GIT_INDEX_FILE set (as test/front-generation.test.ts
// says): each git of the throwaway repository below would read and write the repository itself. Its git is its own.
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];

const pipeline = readFileSync(new URL("../.github/workflows/pipeline.yml", import.meta.url), "utf8");
const inlineGuards = readFileSync(new URL("../scripts/plan-inline-guards.sh", import.meta.url), "utf8");
const planJob = readFileSync(new URL("../scripts/plan-job.sh", import.meta.url), "utf8");
const check = readFileSync(new URL("../scripts/check.sh", import.meta.url), "utf8");

const jobs = [...pipeline.matchAll(/^  ([\w-]+):\n([\s\S]*?)(?=^  [\w-]+:\n|(?![\s\S]))/gm)].map((m) => ({ name: m[1]!, body: m[2]! }));
const jobScript = (j: { body: string }) => {
  const expanded = j.body.includes("scripts/plan-job.sh") ? `${j.body}\n${planJob}` : j.body;
  return expanded.includes("scripts/plan-inline-guards.sh") ? `${expanded}\n${inlineGuards}` : expanded;
};
const checking = jobs.filter((j) => /scripts\/check\.sh (all|full)/.test(jobScript(j)));
const partRe = /^(?:      |          )STILLFAIL_CHECK_PART: (.+)$/m;

// part() as check.sh has it: any part when none is named.
const part = (parts: string, p: string) => parts.trim() === "" || ` ${parts} `.includes(` ${p} `);
const runsCloud = (parts: string) =>
  (parts.trim() === "" && part(parts, "ts")) || (parts.trim() !== "" && part(parts, "cloud-tests"));

test("every job that runs check.sh names its parts", () => {
  assert.ok(checking.length >= 5, `found ${checking.map((j) => j.name)}`);
  for (const j of checking) assert.match(j.body, partRe, `${j.name} names STILLFAIL_CHECK_PART`);
});

test("the cloud's tests run in exactly one of them", () => {
  const cloud = checking.filter((j) => runsCloud(j.body.match(partRe)![1]!));
  assert.deepEqual(cloud.map((j) => j.name), ["check-base"]);
});

test("check.sh gates them so: part ts only with no part named, part cloud-tests only with parts named", () => {
  assert.equal((check.match(/remembered "tests: cloud"/g) ?? []).length, 2, "two places name the step");
  assert.match(check, /if \[ \$full = 1 \] && \[ -z "\$\{STILLFAIL_CHECK_PART:-\}" \]; then\n(?:\s*#.*\n)*\s*remembered "tests: cloud"/,
    "part ts runs them only when no part is named");
  assert.match(check, /if \[ -n "\$\{STILLFAIL_CHECK_PART:-\}" \] && part cloud-tests && \[ \$full = 1 \] && touches "\$ts_cloud"; then\n(?:.*\n){0,3}\s*remembered "tests: cloud"/,
    "part cloud-tests runs them only when parts are named");
});

// --- what the cloud's tests read, said once in check.sh (cloud_inputs: the selection and the markers' key) -----------

const root = fileURLToPath(new URL("..", import.meta.url));
const cloudInputs = check.match(/^cloud_inputs="([^"]+)"$/m)![1]!.split(/\s+/);
const covered = (file: string) => cloudInputs.some((p) => file === p || file.startsWith(p + "/"));

// Every file cloud/src and cloud/test reach by a relative import or `new URL(…, import.meta.url)`, outside cloud/.
function outsideCloud() {
  const seen = new Set<string>(), outside = new Set<string>();
  const exts = ["", ".ts", ".tsx", ".mts", ".js", ".mjs", "/index.ts", "/index.js"];
  const resolveFrom = (from: string, spec: string) => {
    if (!spec.startsWith(".")) return null;
    const base = resolve(dirname(from), spec);
    for (const e of exts) if (existsSync(base + e) && statSync(base + e).isFile()) return base + e;
    return null;
  };
  const walk = (f: string) => {
    if (seen.has(f)) return;
    seen.add(f);
    const rel = relative(root, f).replaceAll("\\", "/");
    if (!rel.startsWith("cloud/")) outside.add(rel);
    if (!/\.m?[jt]sx?$/.test(f)) return;
    const src = readFileSync(f, "utf8");
    const re = /(?:import|export)\s[^"']*?from\s*["']([^"']+)["']|(?:import|untyped)\s*\(\s*["']([^"']+)["']\s*\)|import\s+["']([^"']+)["']|new URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url/g;
    for (const m of src.matchAll(re)) {
      const next = resolveFrom(f, (m[1] ?? m[2] ?? m[3] ?? m[4])!);
      if (next) walk(next);
    }
  };
  const list = (d: string): string[] =>
    readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === "node_modules" ? [] : list(join(d, e.name))) : [join(d, e.name)]));
  for (const d of ["cloud/src", "cloud/test"]) for (const f of list(join(root, d))) if (/\.m?[jt]sx?$/.test(f)) walk(f);
  return [...outside].sort();
}

test("every file the cloud's code and tests import from outside cloud/ is in cloud_inputs", () => {
  const out = outsideCloud();
  assert.ok(out.includes("shared/release-keys.ts"), `the walk reaches shared/release-keys.ts: ${out}`);
  // admin-scale loads the same projections as the console through its untyped import helper.
  for (const f of ["web/src/admin/views/admin.ts", "web/src/admin/pages.ts", "client/format.ts"]) assert.ok(out.includes(f), f);
  const missing = out.filter((f) => !covered(f));
  assert.deepEqual(missing, [], "add these to cloud_inputs in scripts/check.sh");
});

test("the cloud's selection is made from cloud_inputs, not written apart", () => {
  assert.match(check, /^ts_cloud=\$\(paths_re "\$cloud_inputs"\)$/m);
  assert.doesNotMatch(check, /^\s*ts_cloud='/m, "no hand-written ts_cloud");
});

// check.sh's inputs_key is `git ls-tree HEAD -- <inputs> scripts/check.sh` (and the tools' versions), cksummed: in a
// throwaway repository holding only `file`, a commit changing it must change that listing.
function keyChanges(inputs: string[], file: string) {
  const dir = mkdtempSync(join(tmpdir(), "check-parts-"));
  try {
    const git = (...a: string[]) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    git("init", "-q");
    git("config", "user.email", "lin@example.com");
    git("config", "user.name", "lin");
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), "1\n");
    git("add", "-A");
    git("commit", "-qm", "1");
    const key = () => git("ls-tree", "HEAD", "--", ...inputs);
    const before = key();
    writeFileSync(join(dir, file), "2\n");
    git("commit", "-qam", "2");
    return key() !== before;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The ERE check.sh's paths_re makes of cloud_inputs (ts_cloud), run as check.sh runs it, in the given tree (the
// repository's root: the change's tree).
function tsCloud(cwd = root) {
  const fn = check.match(/^paths_re\(\) \{\n[\s\S]*?^\}\n/m)![0];
  return execFileSync("sh", ["-c", `${fn}paths_re "$1"`, "sh", cloudInputs.join(" ")], { cwd, encoding: "utf8" }).trim();
}
const selects = (file: string, cwd = root) => new RegExp(tsCloud(cwd)).test(file);

test("a change to one file outside cloud/ that the tests read changes their markers' key", () => {
  assert.equal(keyChanges([...cloudInputs, "scripts/check.sh"], "shared/release-keys.ts"), true);
});

test("a change to the Pion rules' Wasm build alone selects the cloud's tests and changes their key", () => {
  const imports = outsideCloud();
  for (const f of ["pion/rules/js/rules.wasm", "pion/rules/js/rules-wasm.mjs", "pion/rules/js/pion_wasm_rt.mjs"]) {
    assert.ok(imports.includes(f), f);
    assert.equal(selects(f), true, `${f} selects the cloud's tests`);
  }
  assert.equal(selects("pion/rules/packages/lock/src/a.pion"), false, "the rules' sources reach the cloud only as the build");
  assert.equal(keyChanges([...cloudInputs, "scripts/check.sh"], "pion/rules/js/rules.wasm"), true);
});

test("a change deleting a listed directory whole still selects the cloud's tests by the files git names", () => {
  // The tree after such a change has no such directory: in an empty one, none of the listed paths is there.
  const empty = mkdtempSync(join(tmpdir(), "check-parts-empty-"));
  try {
    for (const f of ["pion/rules/js/rules.wasm", "shared/release-keys.ts", "bin/stillfail"]) {
      assert.equal(selects(f, empty), true, `${f} selects the cloud's tests with its directory gone`);
    }
    assert.equal(selects("bin/stillfail.cmd", empty), false, "a listed file selects only itself and what is under it");
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("cloud_inputs selects only cloud-consumed i18n files", () => {
  for (const f of [
    "client/i18n/brand.ts",
    "client/i18n/catalog/en/common.json",
    "client/i18n/catalog/zh/cloud.json",
    "client/i18n/catalog/zh-TW/common.json",
    "client/i18n/catalog/ja/cloud.json",
    "client/i18n/catalog/ko/common.json",
    "client/i18n/catalog/zh/core-views.json",
  ]) {
    assert.equal(selects(f), true, `${f} selects cloud tests`);
  }
  for (const f of [
    "client/i18n/catalog/en/web-pages.json",
    "client/i18n/catalog/en/web-main.json",
    "client/i18n/catalog/en/web-login.json",
    "client/i18n/catalog/en/desktop.json",
    "client/i18n/catalog/en/android-misc.json",
    "client/i18n/catalog/en/core-views.json",
    "client/i18n/catalog/en/station.json",
    "client/i18n/catalog/en/station.refused.json",
    "client/i18n/notice-code.ts",
  ]) {
    assert.equal(selects(f), false, `${f} does not select cloud tests`);
  }
  assert.equal(keyChanges([...cloudInputs, "scripts/check.sh"], "client/i18n/catalog/en/cloud.json"), true);
  assert.equal(keyChanges([...cloudInputs, "scripts/check.sh"], "client/i18n/catalog/zh/core-views.json"), true);
  assert.equal(keyChanges([...cloudInputs, "scripts/check.sh"], "client/i18n/catalog/en/web-pages.json"), false);
});

// check.sh whole, run by a real commit's hook in a worktree of a throwaway repository. What it starts is stood in for:
// `node` notes what git tells it there, and a test does what tests do, a repository of its own; one check is the real one.
test("a commit's check reads what is committed, and its tests' git stays out of the repository", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-hook-"));
  try {
    // (a quote in the path: the index's is handed on whole)
    const main = join(dir, "it's"), wt = join(dir, "it's too"), bin = join(dir, "bin"), log = join(dir, "log");
    const env = { ...process.env, HOME: dir, PATH: `${bin}:${process.env.PATH}`, STILLFAIL_CHECK_PART: "", STILLFAIL_NO_PREP: "" };
    const git = (cwd: string, ...a: string[]) =>
      execFileSync("git", ["-c", "user.name=lin", "-c", "user.email=lin@example.com", ...a], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const put = (at: string, file: string, text: string) => { mkdirSync(dirname(join(at, file)), { recursive: true }); writeFileSync(join(at, file), text); };
    const structure = "pion/client-core/scripts/check-structure.mjs", bounds = "pion/client-core/scripts/engine-bounds.mjs";
    const engine = readFileSync(join(root, structure), "utf8");
    const named = readFileSync(join(root, bounds), "utf8");
    const bound = "pion/client-core/test/core-alloc-budget.txt";
    assert.ok(named.includes(bound));
    mkdirSync(bin);
    mkdirSync(log);
    writeFileSync(join(bin, "node"), `#!/bin/sh
own=$(mktemp -d '${dir}/own.XXXXXX')
case " $* " in
  *" --test "*) (cd "$own" && git init -q && echo x > x && git add x && git -c user.name=t -c user.email=t@example.com commit -qm own); kind=test ;;
  *) kind=run ;;
esac
{ echo "$*"; echo "dir=\${GIT_DIR-none} index=\${GIT_INDEX_FILE:+given}"; git show :cloud/src/a.ts; git ls-files cloud/src; } > '${log}'/$kind.$$
case "$*" in *engine-bounds.mjs*--staged*) '${process.execPath}' "$@" ;; esac
`, { mode: 0o755 });
    writeFileSync(join(bin, "pnpm"), `#!/bin/sh\n{ echo "pnpm $*"; echo "dir=\${GIT_DIR-none} index=\${GIT_INDEX_FILE:+given}"; } > '${log}'/test.$$\n`, { mode: 0o755 });
    for (const tool of ["python3", "cargo"]) writeFileSync(join(bin, tool), "#!/bin/sh\n", { mode: 0o755 });
    git(dir, "init", "-q", "-b", "main", main);
    put(main, "scripts/check.sh", check);
    put(main, bounds, named);
    put(main, structure, engine);
    put(main, bound, "1\n");
    put(main, "cloud/src/a.ts", "1\n");
    put(main, "cloud/src/gone.ts", "1\n");
    put(main, "scripts/pion-station-gaps.allow", "1\n");
    put(main, "station/test/a.test.ts", "1\n");
    git(main, "add", "-A");
    git(main, "commit", "-qm", "1");
    git(main, "worktree", "add", "-q", "-b", "topic", wt);
    writeFileSync(join(main, ".git/hooks/pre-commit"), `#!/bin/sh\nsh scripts/check.sh commit > '${dir}/out' 2>&1 || echo "$?" > '${dir}/failed'\n`, { mode: 0o755 });
    // `commit -a` names an index of its own: git's still lists the file taken away, and holds what was.
    put(wt, "cloud/src/a.ts", "2\n");
    rmSync(join(wt, "cloud/src/gone.ts"));
    put(wt, "scripts/pion-station-gaps.allow", "2\n");
    put(wt, "station/test/a.test.ts", "2\n");
    put(wt, bound, "2\n");
    put(wt, structure, engine.replace(/(const R25_ENGINE = \{[\s\S]*?sqlite: ")[^"]+"/, '$19.9.9"'));
    git(wt, "commit", "-qam", "2");

    const out = readFileSync(join(dir, "out"), "utf8");
    assert.equal(git(main, "config", "core.bare"), "false");
    assert.equal(git(wt, "log", "--format=%s"), "2\n1");
    assert.equal(git(wt, "show", "--name-status", "--format=", "HEAD"), `M\tcloud/src/a.ts\nD\tcloud/src/gone.ts\nM\t${structure}\nM\t${bound}\nM\tscripts/pion-station-gaps.allow\nM\tstation/test/a.test.ts`);
    const runs = readdirSync(log).map((f) => ({ test: f.startsWith("test."), said: readFileSync(join(log, f), "utf8") }));
    const of = (script: string) => runs.filter((r) => !r.test && r.said.split("\n")[0]!.includes(script));
    for (const what of ["--test ", "pnpm install"]) assert.ok(runs.some((r) => r.test && r.said.includes(what)), out);
    for (const r of runs) assert.match(r.said, r.test ? /\ndir=none index=\n/ : /\ndir=none index=/);
    for (const script of ["agents-paths.ts", "orphan-tests.ts", "check-listeners.ts", "timers.ts", "test-sleeps.ts", "pion-station-gaps.ts", "features-check.ts"]) {
      const [run, ...more] = of(script);
      assert.ok(run && !more.length, `${script} once: ${out}`);
      assert.match(run.said, /\ndir=none index=given\n2\ncloud\/src\/a\.ts\n$/, script);
    }
    assert.match(out, /no bound moved beside another SQLite … FAILED/);
    assert.match(of("engine-bounds.mjs --self-test")[0]!.said, /index=\n/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("each step that reads the index says so, and no test is given it", () => {
  // What reads it with no need of the commit's: said here with why.
  const without: Record<string, string> = {
    "engine-bounds.mjs --self-test": "it reads a repository of its own",
    "secret-scan-plan.py": "its self-test's repositories are its own",
    "scripts/native.ts": "it runs tests and builds, which are not given the index",
  };
  const reads = /ls-files|--cached|--staged|git show :|"show",\s*(?:staged \? )?[`"]:/;
  const isTest = /--test\b|test_\w+\.py|[-_]test\.\w+|test\.sh|unittest|pnpm test/;
  const steps = check.replaceAll("\\\n", " ").split("\n").filter((l) => !/^\s*#/.test(l)).flatMap((l) => l.split(/(?=\b(?:step|parsed|remembered) (?:--inline )?")/).slice(1));
  assert.ok(steps.length > 150, `${steps.length} steps read`);
  let given = 0;
  for (const s of steps) {
    const says = /^\w+ (?:--inline )?"(?:[^"\\]|\\.)*"(?: after \w+)* index /.test(s);
    if (says) given++;
    if (isTest.test(s.replace(/^\w+ (?:--inline )?"(?:[^"\\]|\\.)*"/, ""))) { assert.ok(!says, `a test is given the commit's index: ${s}`); continue; }
    if (Object.keys(without).some((w) => s.includes(w))) { assert.ok(!says, s); continue; }
    const files = [...s.matchAll(/[\w./-]+\.(?:ts|mjs|js|py|sh)\b/g)].map((m) => join(root, m[0])).filter(existsSync);
    if (reads.test(s) || files.some((f) => reads.test(readFileSync(f, "utf8")))) assert.ok(says, `say \`index\` before the command (or why not, here): ${s}`);
  }
  assert.ok(given >= 15, `${given} say index`);
});

// Exercise the actual selection, with dependencies and commands recorded instead of launched.
test("a console input runs the admin tests once in full ts checks, including when the root suite runs", () => {
  const parts = checking.filter((j) => part(j.body.match(partRe)![1]!, "ts"));
  assert.deepEqual(parts.map((j) => j.name), ["plan", "check-linux"]);
  const planJobEntry = checking.find((j) => j.name === "plan")!;
  assert.match(planJobEntry.body, /PLAN_CHECK_LINUX: \$\{\{ steps\.plan\.outputs\.check_linux \}\}/);
  assert.match(jobScript(planJobEntry), /\$\{PLAN_CHECK_LINUX:-\}.*false/);
  assert.match(planJobEntry.body, /STILLFAIL_NO_PREP:\s*'?1'?/);
  const linuxJob = checking.find((j) => j.name === "check-linux")!;
  assert.match(linuxJob.body, /needs\.plan\.outputs\.check_linux == 'true'/);
  const start = check.indexOf("if part ts; then");
  const end = check.indexOf("  # The clients' types", start);
  assert.ok(start >= 0 && end > start);
  const selection = `
    ${check.match(/^part\(\).*$/m)![0]}
    ${check.match(/^touches\(\).*$/m)![0]}
    ${check.match(/^touches_but\(\).*$/m)![0]}
    prep() { case "$1" in root) root=1;; esac; }
    step() { echo "$root $*"; }
    wasm_pkg() { :; }
    remembered() { :; }
    later() { :; }
    changed=$1 full=$2 STILLFAIL_CHECK_PART=$3 tests_ran=0 root=0 ts_cloud='^cloud/'
    ${check.slice(start, end)}
    fi`;
  const dir = mkdtempSync(join(tmpdir(), "admin-check-"));
  try {
    const run = (file: string, full = 1, parts = "ts") =>
      execFileSync("sh", ["-ec", selection, "sh", file, String(full), parts], { cwd: dir, encoding: "utf8" }).trim();
    const admin = "1 tests: admin after root node --test --test-concurrency=1 test/admin-*.test.ts";
    for (const file of [
      "web/admin/index.html", "web/src/admin/views/admin.ts", "web/src/login/signin.ts", "web/src/channel.ts",
      "web/src/ui.tsx", "web/src/styles.css.ts", "web/ui/src/words.ts", "web/ui/package.json", "web/public/_headers",
      "web/vite.config.ts", "web/build-assets.ts", "web/admin-build.ts", "web/tsconfig.json", "pnpm-lock.yaml",
      "client/base64.ts", "client/i18n/brand.ts", "test/admin-runtime.test.ts",
    ]) assert.equal(run(file), admin, file);
    const view = "web/src/admin/store.ts";
    assert.equal(run(view, 1, ""), admin);
    assert.equal(run(view, 0), "");
    assert.equal(run(view, 1, "cloud-tests"), "");
    for (const file of ["web/AGENTS.md", "web/ui/README.md", "web/src/admin/notes.md", "web/public/privacy.html"]) assert.equal(run(file), "", file);
    const both = view + "\nclient/format.ts";
    assert.equal(run(both), admin, "root suite deferred without wasm");
    mkdirSync(join(dir, "web/src/core/iroh-pkg"), { recursive: true });
    writeFileSync(join(dir, "web/src/core/iroh-pkg/built.js"), "");
    assert.equal(run(both), "1 tests after root after station pnpm test");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("standalone root test/*.test.ts edits run only changed files without triggering all root tests", () => {
  const coreStart = check.indexOf("  # Core tests also run");
  const coreEnd = check.indexOf("  # The clients' types", coreStart);
  const tailStart = check.indexOf("  # `stillfail admin`, through stillfail-cli");
  const tailEnd = check.indexOf("  # The station: it and its tests run", tailStart);
  const recStart = check.indexOf("record_root_tests() {");
  const recEnd = check.indexOf("# (cloud's lock is shared's", recStart);
  const pipeStart = check.indexOf("  if [ $tests_ran = 0 ] && touches '^\\.github/(workflows/|actions/)|^scripts/.*\\.(ts|mjs|sh)$|^test/pipeline-gates\\.test\\.ts$'; then");
  const pipeEnd = check.indexOf("\n  fi", pipeStart) + "\n  fi".length;
  const natStart = check.indexOf("  native_full_re=");
  const natEnd = check.indexOf("\n  # A release's deltas", natStart);
  assert.ok(coreStart > 0 && coreEnd > coreStart && tailStart > 0 && tailEnd > tailStart && recStart > 0 && recEnd > recStart && pipeStart > 0 && natStart > 0);
  const script = `
    ${check.match(/^part\(\).*$/m)![0]}
    ${check.match(/^touches\(\).*$/m)![0]}
    ${check.match(/^touches_but\(\).*$/m)![0]}
    ${check.slice(recStart, recEnd)}
    prep() { :; }
    wasm_pkg() { :; }
    remembered() { :; }
    later() { echo "LATER:$*"; }
    step() {
      if [ "$1" = --inline ]; then shift; fi
      _name=$1; shift
      while [ "$1" = after ]; do shift 2; done
      if [ "$1" = index ]; then shift; fi
      if [ "$1" = heavy ]; then shift; fi
      record_root_tests "$@"
      echo "STEP:$_name:$*"
    }
    changed=$1 full=1 STILLFAIL_CHECK_PART=ts tests_ran=0 root_tests_ran="" ts_cloud='^cloud/' ts_root='^test/.*\\.ts$' ts_web='^web/' web_reads='^client/'
    ${check.slice(coreStart, coreEnd)}
    ${check.slice(pipeStart, pipeEnd)}
    ${check.slice(natStart, natEnd)}
    ${check.slice(tailStart, tailEnd)}`;
  const dir = mkdtempSync(join(tmpdir(), "root-tests-scope-"));
  try {
    mkdirSync(join(dir, "test/browser"), { recursive: true });
    mkdirSync(join(dir, "web/src/core/iroh-pkg"), { recursive: true });
    writeFileSync(join(dir, "web/src/core/iroh-pkg/built.js"), "");
    for (const f of [
      "test/delta.test.ts",
      "test/pipeline-gates.test.ts",
      "test/admin-views.test.ts",
      "test/stillfail-admin-wrapper.test.ts",
      "test/core-client.test.ts",
      "test/native-missing-plan.test.ts",
      "test/native-release-fallback.test.ts",
      "test/pq-identity-mldsa87.test.ts",
    ]) writeFileSync(join(dir, f), "");
    const run = (files: string[]) =>
      execFileSync("sh", ["-ec", script, "sh", files.join("\n")], { cwd: dir, encoding: "utf8" }).trim().split("\n").filter(Boolean);

    assert.deepEqual(run(["test/delta.test.ts"]), ["STEP:tests: changed:node --test --test-timeout=60000 test/delta.test.ts"]);
    assert.deepEqual(run(["test/pq-identity-mldsa87.test.ts"]), ["STEP:tests: changed:node --test --test-timeout=60000 test/pq-identity-mldsa87.test.ts"]);
    assert.deepEqual(run(["test/pipeline-gates.test.ts"]), ["STEP:CI: pipeline gates:node --test test/pipeline-gates.test.ts"]);
    assert.deepEqual(run(["test/pipeline-gates.test.ts", "test/delta.test.ts"]), [
      "STEP:CI: pipeline gates:node --test test/pipeline-gates.test.ts",
      "STEP:tests: changed:node --test --test-timeout=60000 test/delta.test.ts",
    ]);
    assert.deepEqual(run(["test/admin-views.test.ts"]), ["STEP:tests: admin:node --test --test-concurrency=1 test/admin-views.test.ts"]);
    assert.deepEqual(run(["test/admin-views.test.ts", "test/delta.test.ts"]), [
      "STEP:tests: admin:node --test --test-concurrency=1 test/admin-views.test.ts",
      "STEP:tests: changed:node --test --test-timeout=60000 test/delta.test.ts",
    ]);
    assert.deepEqual(run(["test/stillfail-admin-wrapper.test.ts"]), [
      "STEP:stillfail admin wrapper test:node scripts/native.ts run cli -- node --test test/stillfail-admin-wrapper.test.ts",
    ]);
    assert.deepEqual(run(["test/native-missing-plan.test.ts", ".github/workflows/pipeline.yml"]), [
      "STEP:CI: pipeline gates:node --test test/pipeline-gates.test.ts",
      "STEP:natives: missing/status via GraphQL, release fallback, and shell-station wait:node --test test/native-missing-plan.test.ts test/native-release-fallback.test.ts",
    ]);
    assert.deepEqual(run(["test/gone.test.ts"]), []);
    // Partial skip-pattern run must never suppress running the full changed file.
    assert.deepEqual(run([".github/workflows/pipeline.yml", "test/delta.test.ts"]), [
      "STEP:CI: pipeline gates:node --test test/pipeline-gates.test.ts",
      "STEP:CI: workflow and action plan guards:node --test --test-skip-pattern=^((every|one) part's key|main-natives-linux\\.yml|one missing|plan\\.sh triggers|native\\.ts |a skipped draft|pipeline_run |only a successful shell|acquire-shell-station|wait-shell|acquire-pipeline-natives|Linux runner builds|a sparse checkout|pionGitAuthEnv|rustEnv) test/native-missing-plan.test.ts",
      "STEP:tests: changed:node --test --test-timeout=60000 test/delta.test.ts",
    ]);
    // Standalone test/core-client.test.ts defers without real iroh wasm.
    writeFileSync(join(dir, "web/src/core/iroh-pkg/.stand-in"), "");
    assert.deepEqual(run(["test/core-client.test.ts"]), ["LATER:tests (need the iroh wasm)"]);
    rmSync(join(dir, "web/src/core/iroh-pkg/.stand-in"));
    assert.deepEqual(run(["test/core-client.test.ts"]), ["STEP:tests: changed:node --test --test-timeout=60000 test/core-client.test.ts"]);
    // Non-standalone files, fixtures, helpers, subdirectories, and core/package paths keep the full root suite.
    for (const f of [
      "test/plan-matrix.ts",
      "test/run-files.mjs",
      "test/admin-storage.ts",
      "test/admin-words.ts",
      "test/pq-vault-vectors.json",
      "test/browser/opfs-journal.mjs",
      "test/e2e-local-cleanup.test.mjs",
      "test/odd name.test.ts",
      "client/format.ts",
      "web/src/core/client.ts",
      "package.json",
    ]) {
      const out = run([f]);
      assert.ok(out.includes("STEP:tests:pnpm test"), `${f} runs full pnpm test: ${out.join(" | ")}`);
      assert.ok(!out.some((l) => l.startsWith("STEP:tests: changed:")), `${f} skips tests: changed`);
    }
    // plan-linux still routes standalone test edits to check-linux.
    assert.equal(
      execFileSync("sh", ["-c", check, "scripts/check.sh", "plan-linux"], {
        input: "test/delta.test.ts\n", encoding: "utf8", cwd: root,
        env: { ...process.env, STILLFAIL_NO_PREP: "1", STILLFAIL_CHECK_BASE_RUNS: "true" },
      }).trim(),
      "linux",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// check-base (part station) and check-linux (part ts) run side by side in one pipeline run. What check-linux reads
// there (the TypeScript parser's gates) check-base leaves to it, and reads itself only where check-linux does not run:
// never twice, never nowhere. What is deployed for each file (ts_plan_covers_paths) is check-linux's alone.
test("check-base passes the parser's gates to check-linux when it runs, and only then", () => {
  const base = jobs.find((j) => j.name === "check-base")!.body;
  const linux = jobs.find((j) => j.name === "check-linux")!.body;
  assert.match(base, /^      STILLFAIL_CHECK_LINUX_RUNS: \$\{\{ needs\.plan\.outputs\.check_linux == 'true' && '1' \|\| '0' \}\}$/m);
  // (main only: PR and merge-queue refs are never run again, so no ref reads a cache saved there)
  for (const [body, after] of [[base, "check-sc-cache-after"], [linux, "check-cache-after"]] as const) {
    const saves = [...body.matchAll(/^      - if: (.+)\n        uses: actions\/cache\/save@v6$/gm)].map((m) => m[1]!);
    assert.equal(saves.length, 1);
    assert.match(saves[0]!, /github\.event_name != 'merge_group'/);
    assert.match(saves[0]!, /github\.ref == 'refs\/heads\/main'/);
    assert.ok(saves[0]!.includes(`steps.${after}.outputs.changed == 'true'`));
  }

  const paths = check.match(/^ts_plan_covers_paths='([^']+)'$/m);
  assert.ok(paths, "ts_plan_covers_paths said once");
  assert.equal(check.match(/plan-covers\.ts/g)!.length, 1);
  const tsStart = check.indexOf("  # (what reads code by TypeScript's parser");
  const tsCovers = check.indexOf("  # Every file cloud's api");
  const tsCoversEnd = check.indexOf("  # The L4ES images' scripts", tsCovers);
  const stStart = check.indexOf("  # (check-linux, run beside it whenever plan sets");
  const stEnd = check.indexOf("  # A station test wanting the reader", stStart);
  assert.ok(check.indexOf("\n  parser_gates\n", tsStart) < tsCovers);
  assert.ok(tsStart > 0 && tsCovers > tsStart && tsCoversEnd > tsCovers && stStart > tsCoversEnd && stEnd > stStart);
  assert.match(check.slice(tsCovers, tsCoversEnd), /^  if touches "\$ts_plan_covers_paths"; then$/m);
  const script = `
    ${check.match(/^touches\(\).*$/m)![0]}
    ${check.match(/^part\(\).*$/m)![0]}
    ${paths[0]}
    prep() { :; }
    step() { echo "plan-covers"; }
    parser_gates() { echo "parser_gates"; }
    changed=$1
    if [ -n "$2" ]; then STILLFAIL_CHECK_PART=$2; else unset STILLFAIL_CHECK_PART; fi
    if [ -n "$3" ]; then STILLFAIL_CHECK_LINUX_RUNS=$3; else unset STILLFAIL_CHECK_LINUX_RUNS; fi
    if part ts; then
    ${check.slice(tsStart, check.indexOf("\n  parser_gates\n", tsStart) + "\n  parser_gates".length)}
    ${check.slice(tsCovers, tsCoversEnd)}
    fi
    ${check.slice(stStart, stEnd)}`;
  const run = (changed: string[], parts: string, linuxRuns: string) =>
    execFileSync("sh", ["-ec", script, "sh", changed.join("\n"), parts, linuxRuns], { encoding: "utf8" }).trim().split("\n").filter(Boolean).sort();
  const baseParts = "station core cloud-tests";
  const station = ["station/test/a.test.ts"];
  const both = ["station/test/a.test.ts", "cloud/src/b.ts"];
  // check-linux not in the run (or a local part station): check-base reads the gates.
  assert.deepEqual(run(station, baseParts, "0"), ["parser_gates"]);
  assert.deepEqual(run(both, baseParts, ""), ["parser_gates"]);
  // check-linux in the run: check-base reads nothing of its.
  assert.deepEqual(run(station, baseParts, "1"), []);
  assert.deepEqual(run(both, baseParts, "1"), []);
  // check-linux reads the gates, and plan-covers wherever its paths are touched.
  assert.deepEqual(run(both, "ts", "0"), ["parser_gates", "plan-covers"]);
  assert.deepEqual(run(station, "ts", "0"), ["parser_gates"]);
  // A local run (no part named): each once, whatever the change.
  for (const linuxRuns of ["", "0", "1"]) {
    assert.deepEqual(run(station, "", linuxRuns), ["parser_gates"]);
    assert.deepEqual(run(both, "", linuxRuns), ["parser_gates", "plan-covers"]);
  }
});

// (what they read is held to static_guards by station/test/static-guards-reads.mjs, as they run)
test("a pull request alone runs the station's static guards beside check-base, where their sources changed", { skip: process.platform === "win32" }, () => {
  const start = check.indexOf("  static_guards='");
  const script = `
    ${check.match(/^touches_but\(\).*$/m)![0]}
    ${check.match(/^part\(\).*$/m)![0]}
    step() { echo "$2"; }
    changed=$1
    ${check.slice(start, check.indexOf("\n  fi\n", start) + 6)}`;
  const run = (path: string, event = "pull_request", part = "station core cloud-tests") => execFileSync("sh", ["-ec", script, "sh", path], {
    encoding: "utf8", env: { ...process.env, GITHUB_EVENT_NAME: event, STILLFAIL_CHECK_PART: part },
  }).trim();
  const host = "pion/station-host/host_sessions/src/a.pion";
  for (const path of ["pion/station/packages/front/src/a.pion", "pion/station-main/packages/station_store/src/a.pion", host, "station/test/pion-static-guards.test.ts",
    "pion/station/packages/sessions_remote/src/a.pion", "station/test/sessions-host-ops.json", "station/test/mb-reader-asked-coverage.test.ts"]) {
    assert.equal(run(path), "station: static guards", path);
  }
  assert.deepEqual(script.match(/station\/test\/[\w-]+\.test\.ts/g), ["station/test/pion-static-guards.test.ts", "station/test/mb-reader-asked-coverage.test.ts"]);
  for (const path of ["station/test/a.test.ts", "pion/station-host/host_sessions/src/a_test.pion", "pion/station-host/tests/e2e/a.pion", "pion/app/packages/a/src/a.pion"]) {
    assert.equal(run(path), "", path);
  }
  assert.equal(run(host, "merge_group"), "", "the queue's check-station runs them");
  assert.equal(run(host, "pull_request", "station-tests"), "");
});

test("the Linux probe rejects unmarked steps and each independent parser gate", () => {
  const probe = (path: string, base: boolean, source = check) => execFileSync("sh",
    ["-c", source, "scripts/check.sh", "plan-linux"], {
      input: path + "\n", encoding: "utf8", cwd: root,
      env: { ...process.env, STILLFAIL_NO_PREP: "1", STILLFAIL_CHECK_BASE_RUNS: String(base) },
    }).trim();
  const path = "station/test/foo.test.ts";
  assert.equal(probe(path, true), "inline");
  assert.equal(probe(path, false), "linux");
  assert.equal(probe("pion/client-core/packages/sync/src/baz_test.pion", false), "inline");
  assert.equal(probe("pion/station-host/host_sessions/src/foo_test.pion", true), "inline");
  assert.equal(probe("pion/client-core/scripts/gen-pc-scale-fixture.mjs", true), "linux");
  assert.equal(probe("scripts/station-slice.sh", true), "linux");
  const marker = 'step --inline "AGENTS.md paths and sizes"';
  assert.ok(check.includes(marker));
  for (const call of ['step "new check" false', 'prep new false', 'wasm_pkg', 'remembered new inputs false']) {
    assert.equal(probe(path, true, check.replace(marker, call + "\n  " + marker)), "linux", call);
  }
  for (const file of ["test-sleeps", "timers", "check-listeners"]) {
    // Exercise the independent calls even if another selector would first ask for root dependencies.
    const call = check.split("\n").find(l => l.includes("parsed ") && l.includes("node --test test/" + file + ".test.ts"));
    assert.ok(call);
    assert.equal(probe(path, true, check.replace(marker, call + "\n  " + marker)), "linux");
    const body = check.slice(check.indexOf("parsed() {"), check.indexOf("\n}", check.indexOf("parsed() {")) + 2);
    const r = spawnSync("sh", ["-ec", body + "\n" + call], {
      encoding: "utf8", env: { ...process.env, STILLFAIL_NO_PREP: "1", STILLFAIL_CHECK_BASE_RUNS: "true" },
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /cannot run parser gate in plan/);
  }
});

test("plan and base together run each shared guard once", () => {
  // Run both parts' real selectors. Record each call instead of installing or running tests.
  const host = check.slice(check.indexOf("# Host-only changes"), check.indexOf("# The cloud's tests on their own"));
  const gates = check.slice(check.indexOf("delegate=false"), check.indexOf("# What makes check-linux"));
  const station = check.split("\n").find(l => l.includes("then parser_gates; fi"));
  assert.ok(station && host && gates);
  const script = [
    check.match(/^touches\(\).*$/m)![0], check.match(/^touches_but\(\).*$/m)![0], check.match(/^part\(\).*$/m)![0],
    'mode=all tmp=$1 tests_ran=0 changed=$2',
    'parsed() { echo "$1"; }', 'step() { echo "$2"; }',
    gates, "if part ts; then parser_gates; fi", host, station,
  ].join("\n");
  const dir = mkdtempSync(join(tmpdir(), "check-owners-"));
  try {
    const run = (parts: string, base: string) => execFileSync("sh", ["-ec", script, "sh", dir,
      "cloud/src/index.ts\nstation/test/foo.test.ts\npion/station-host/host_main/src/a.pion"], {
      encoding: "utf8", env: { ...process.env, STILLFAIL_CHECK_PART: parts, STILLFAIL_CHECK_LINUX_RUNS: "0",
        STILLFAIL_NO_PREP: parts === "ts" ? "1" : "", STILLFAIL_CHECK_BASE_RUNS: base },
    });
    const expected = [
      "the tests' real waits only fall (scripts/test-sleeps.allow.json)",
      "no polling between still.fail's parts (in what this adds)",
      "stations listen on this machine only, and name no tunnel",
      "station: shared table writes go through host_sessions",
      "station shared table guard test",
      "station: Windows paths and environment reads",
      "station Windows POSIX guard test",
      "station: what the Pion station only looks like it does",
      "Pion station gaps test",
      "station: refusal codes and Pion refusal calls",
    ].sort();
    const calls = (output: string) => output.split("\n").filter(Boolean).sort();
    const delegated = run("ts", "true");
    const owner = run("station core cloud-tests", "");
    assert.equal(delegated, "");
    assert.deepEqual(calls(owner), expected);
    const combined = calls(delegated + owner);
    assert.equal(combined.length, 10);
    assert.equal(new Set(combined).size, 10);
    assert.deepEqual(calls(run("ts", "false")), expected);

    // Mixed change including pion *_test.pion: plan runs the inline pion-unit guard, check-base runs the main guard.
    const pionInline = check.slice(check.indexOf("  parser_gates\n"), check.indexOf("  # The share card's looks' files"));
    const mixedScript = [
      check.match(/^touches\(\).*$/m)![0], check.match(/^touches_but\(\).*$/m)![0], check.match(/^part\(\).*$/m)![0],
      'mode=full range=HEAD~1..HEAD tmp=$1 tests_ran=0 changed=$2',
      'parsed() { echo "$1"; }', 'step() { echo "$2"; }',
      gates, "if part ts; then\n" + pionInline + "\nfi", station,
    ].join("\n");
    const runMixed = (
      parts: string, base: string, noPrep: string, withoutPionUnit = "",
      changedFiles = "station/test/foo.test.ts\npion/station-host/host_sessions/src/foo_test.pion",
    ) =>
      calls(execFileSync("sh", ["-ec", mixedScript, "sh", dir, changedFiles], {
        encoding: "utf8", env: { ...process.env, STILLFAIL_CHECK_PART: parts, STILLFAIL_CHECK_LINUX_RUNS: "0",
          STILLFAIL_NO_PREP: noPrep, STILLFAIL_CHECK_BASE_RUNS: base,
          STILLFAIL_TEST_SLEEPS_WITHOUT_PION_UNIT: withoutPionUnit },
      }));
    assert.deepEqual(runMixed("ts", "true", "1"), ["the tests' real waits only fall (pion unit tests)"]);
    assert.deepEqual(runMixed("station core cloud-tests", "", "", "1"), ["the tests' real waits only fall (scripts/test-sleeps.allow.json)"]);
    // Editing allow.json/test-sleeps.ts with check-base delegation must still run --only-pion-unit inline in plan.
    const allowChange = "cloud/src/index.ts\nscripts/test-sleeps.allow.json";
    assert.deepEqual(runMixed("ts", "true", "1", "", allowChange), ["the tests' real waits only fall (pion unit tests)"]);
    assert.ok(runMixed("station core cloud-tests", "", "", "1", allowChange).includes("the tests' real waits only fall (scripts/test-sleeps.allow.json)"));
    // Direct check-linux (no delegation, full checkout) runs only the full guard once.
    assert.deepEqual(runMixed("ts", "false", ""), ["the tests' real waits only fall (scripts/test-sleeps.allow.json)"]);
    // Direct pion-unit-only change runs only the inline guard.
    assert.deepEqual(
      runMixed("ts", "false", "1", "", "pion/app/packages/sfpages/src/bar_test.pion"),
      ["the tests' real waits only fall (pion unit tests)"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refusal code guards run for non-test Pion station sources and catalogs without triggering check-station", { skip: process.platform === "win32" }, () => {
  const host = check.slice(check.indexOf("# Host-only changes"), check.indexOf("# The cloud's tests on their own"));
  const gates = check.slice(check.indexOf("delegate=false"), check.indexOf("# What makes check-linux"));
  const script = [
    check.match(/^touches\(\).*$/m)![0], check.match(/^touches_but\(\).*$/m)![0], check.match(/^part\(\).*$/m)![0],
    'mode=full tests_ran=0 changed=$1',
    'step() { echo "$2"; }',
    gates, host,
  ].join("\n");
  const select = (path: string, parts = "station core cloud-tests", linuxRuns = "0", event = "pull_request") =>
    execFileSync("sh", ["-ec", script, "sh", path], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_EVENT_NAME: event, STILLFAIL_CHECK_PART: parts, STILLFAIL_CHECK_LINUX_RUNS: linuxRuns },
    }).split("\n").filter(Boolean);
  const memberSuggest = "pion/station-host/host_sessions/src/member_suggest.pion";
  // Planning a host-only .pion edit keeps check-station off while check-base runs the refusal guard.
  for (const event of ["pull_request", "merge_group"]) {
    const planOut = execFileSync("bash", ["scripts/plan.sh"], {
      input: `${memberSuggest}\n`,
      encoding: "utf8",
      cwd: root,
      env: { ...process.env, GITHUB_REF: "refs/heads/feat/test", GITHUB_EVENT_NAME: event, range: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa..bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
    });
    assert.match(planOut, /^station_tests=false$/m, `${event}: does not trigger 8-shard check-station`);
    assert.match(planOut, /^check_base=true$/m, `${event}: check-base runs`);
    assert.match(planOut, /^check_linux=false$/m, `${event}: check-linux skipped`);
    assert.ok(select(memberSuggest, "station core cloud-tests", "0", event).includes("station: refusal codes and Pion refusal calls"), `${event}: check-base runs refusal guard`);
  }
  for (const path of [
    memberSuggest,
    "pion/station-main/packages/station_ops/src/a.pion",
    "pion/station/packages/front/src/a.pion",
    "client/i18n/catalog/en/station.refused.json",
    "client/i18n/catalog/zh-TW/station.refused.json",
    "station/test/refusal-catalog.test.ts",
    "station/test/support/ops/notice-code.ts",
    "station/test/pion-refusal-calls.test.ts",
    "scripts/check.sh",
  ]) {
    assert.ok(select(path, "ts", "0").includes("station: refusal codes and Pion refusal calls"), `ts runs for ${path}`);
    assert.ok(select(path, "station core cloud-tests", "0").includes("station: refusal codes and Pion refusal calls"), `base runs for ${path} when linux skipped`);
    assert.ok(!select(path, "station core cloud-tests", "1").includes("station: refusal codes and Pion refusal calls"), `base skips ${path} when linux runs`);
    assert.ok(!select(path, "station-tests", "0").includes("station: refusal codes and Pion refusal calls"), `station-tests skips ${path}`);
  }
  for (const path of [
    "pion/station-host/host_sessions/src/member_suggest_test.pion",
    "pion/station-main/packages/station_ops/src/a_test.pion",
    "pion/station/packages/front/src/a_test.pion",
    "pion/station-host/tests/e2e/a.pion",
    "pion/station-host/host_mesh/integration/a.pion",
    "pion/station-host/host_sessions/src/a_codec_gen.pion",
    "station/test/other.test.ts",
    "pion/app/packages/a/src/a.pion",
  ]) {
    assert.ok(!select(path, "ts", "0").includes("station: refusal codes and Pion refusal calls"), `ts skips ${path}`);
    assert.ok(!select(path, "station core cloud-tests", "0").includes("station: refusal codes and Pion refusal calls"), `base skips ${path}`);
  }
});

test("base preparation follows the selected checks and keeps unknown steps on the full path", { skip: process.platform === "win32" }, () => {
  const select = (paths: string[], linux = "0") => execFileSync("sh", ["scripts/check.sh", "base-deps"], {
    input: paths.join("\n") + "\n", encoding: "utf8", env: { ...process.env, STILLFAIL_CHECK_LINUX_RUNS: linux },
  }).trim();
  const host = "pion/station-host/host_main/src/main.pion";
  const tests = "pion/station-host/tests/example.pion";
  assert.equal(select([host]), "host-only");
  assert.equal(select(["pion/station-main/packages/station_sys/src/main.pion"]), "host-only");
  assert.equal(select([host, tests]), "");
  assert.equal(select([host, tests], "1"), "host-only");
  assert.equal(select(["station/side/a.test.ts"]), "packages");
  assert.equal(select(["cloud/src/index.ts"]), "cloud");
  assert.equal(select(["station/side/a.test.ts", "cloud/src/index.ts"]), "cloud");
  for (const path of ["cloud/src/index.ts", "station/test/example.test.ts", "station/side/a.test.ts", "pion/cli/src/main.pion"]) {
    assert.equal(select([host, path]), "", path);
  }
  assert.equal(select([host, "unknown/file"]), "");
  const marker = "tests_ran=0";
  assert.ok(check.includes(marker));
  for (const call of ['step "extra" false', 'prep extra false', 'remembered extra inputs false', 'wasm_pkg']) {
    const source = check.replace(marker, call + "\n" + marker);
    assert.equal(execFileSync("sh", ["-c", source, "scripts/check.sh", "base-deps"], {
      input: host + "\n", encoding: "utf8", cwd: root,
    }), "", call);
  }
  assert.equal(select(["pion/cli/src/main.pion"]), "");
  const body = jobs.find((j) => j.name === "check-base")!.body;
  const probe = body.indexOf("deps=$(sh scripts/check.sh base-deps");
  assert.ok(body.indexOf("then range=all") >= 0 && body.indexOf("then range=all") < probe);
  assert.ok(probe < body.indexOf("uses: ./.github/actions/setup"));
  assert.ok(body.includes("host-only) echo \"pnpm=false\""));
  assert.ok(body.includes("cloud) echo \"natives=false\""));
  assert.ok(body.includes("packages) echo \"natives=false\" >> \"$GITHUB_OUTPUT\"; echo \"cache=false\""));
  assert.ok(body.includes("steps.base-inputs.outputs.range"));
  assert.ok(body.includes("steps.base-inputs.outputs.pnpm != 'false'"));
  assert.ok(body.includes("steps.base-inputs.outputs.natives != 'false'"));
  assert.equal(body.split("steps.base-inputs.outputs.cache != 'false'").length - 1, 4);
});
