// The gates of main's release tail as GitHub evaluates them, read from the workflows themselves: pipeline.yml's
// `planned-out` (every part the plan said changed went out, or main's run fails: the step timing ran before it moved
// out) and pipeline-after.yml (timing, and release-prune behind a `released` read outside the production environment).
// Each case is a run's job results and its event, and what must follow. No credentials, no network.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix } from "node:path";
import test, { type TestContext } from "node:test";
import { gunzipSync } from "node:zlib";
import { inputsByGit, inputsIn, inputsOf, tree } from "../scripts/native.ts";

const pipeline = readFileSync(new URL("../.github/workflows/pipeline.yml", import.meta.url), "utf8");
const betaStation = readFileSync(new URL("../.github/workflows/beta-station.yml", import.meta.url), "utf8");
const after = readFileSync(new URL("../.github/workflows/pipeline-after.yml", import.meta.url), "utf8");

// --- a GitHub Actions expression evaluator, for what these `if:`s use -----------------------------------------------
// A job's `if:` sees the workflow's cancellation (cancelled()) and its needs' results (success(): every need succeeded;
// failure(): one failed); without a status function GitHub adds `success() &&`. Steps are not modelled: the jobs here
// have one step and no `if:` on it.
type Ctx = { lookup: (path: string) => unknown; cancelled: boolean; needs: string[] };
type Tok = { t: "id" | "str" | "num" | "op" | "(" | ")" | "," ; v: string };

function tokens(src: string): Tok[] {
  const out: Tok[] = [];
  const re = /\s*(?:(\$\{\{|\}\})|('(?:[^']|'')*')|(&&|\|\||==|!=|!|\(|\)|,)|([A-Za-z_][\w.-]*)|(\d+))/y;
  let m: RegExpExecArray | null;
  src = src.trim();
  let at = 0;
  while (at < src.length && (m = re.exec(src))) {
    at = re.lastIndex;
    if (m[1]) continue;
    if (m[2]) out.push({ t: "str", v: m[2].slice(1, -1).replace(/''/g, "'") });
    else if (m[3]) out.push({ t: m[3] === "(" ? "(" : m[3] === ")" ? ")" : m[3] === "," ? "," : "op", v: m[3] });
    else if (m[4]) out.push({ t: "id", v: m[4] });
    else if (m[5]) out.push({ t: "num", v: m[5] });
  }
  if (src.slice(at).trim()) throw new Error(`cannot read expression at: ${src.slice(at)}`);
  return out;
}

// GitHub compares strings ignoring case; null and missing read as ''.
const norm = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : v ?? "");
const truthy = (v: unknown) => !(v === false || v === null || v === undefined || v === "" || v === 0);

function evaluate(src: string, ctx: Ctx): { value: unknown; status: boolean } {
  const ts = tokens(src);
  let i = 0;
  let status = false; // whether a status function (always, cancelled, failure, success) was named
  const peek = () => ts[i];
  const next = () => ts[i++];
  const expect = (t: Tok["t"]) => {
    const k = next();
    if (!k || k.t !== t) throw new Error(`expected ${t} in ${src}`);
  };
  const call = (name: string, args: unknown[]): unknown => {
    switch (name) {
      case "always": status = true; return true;
      case "cancelled": status = true; return ctx.cancelled;
      case "failure": status = true; return ctx.needs.some((r) => r === "failure");
      case "success": status = true; return !ctx.cancelled && ctx.needs.every((r) => r === "success");
      case "format": return String(args[0]).replace(/\{(\d+)\}/g, (_, n) => String(args[Number(n) + 1]));
      case "fromJSON": return JSON.parse(String(args[0]));
      case "startsWith": return String(norm(args[0])).startsWith(String(norm(args[1])));
      case "contains": {
        const [hay, needle] = args;
        if (Array.isArray(hay)) return hay.some((x) => norm(x) === norm(needle));
        return String(norm(hay)).includes(String(norm(needle)));
      }
      default: throw new Error(`function ${name} not modelled`);
    }
  };
  const primary = (): unknown => {
    const k = next();
    if (!k) throw new Error(`unexpected end of ${src}`);
    if (k.t === "op" && k.v === "!") return !truthy(primary());
    if (k.t === "(") { const v = or(); expect(")"); return v; }
    if (k.t === "str") return k.v;
    if (k.t === "num") return Number(k.v);
    if (k.t === "id") {
      if (k.v === "true") return true;
      if (k.v === "false") return false;
      if (peek()?.t === "(") {
        next();
        const args: unknown[] = [];
        while (peek()?.t !== ")") { args.push(or()); if (peek()?.t === ",") next(); }
        expect(")");
        return call(k.v, args);
      }
      return ctx.lookup(k.v);
    }
    throw new Error(`unexpected ${k.v} in ${src}`);
  };
  const cmp = (): unknown => {
    let l = primary();
    while (peek()?.t === "op" && (peek()!.v === "==" || peek()!.v === "!=")) {
      const op = next()!.v; const r = primary();
      l = op === "==" ? norm(l) === norm(r) : norm(l) !== norm(r);
    }
    return l;
  };
  const and = (): unknown => {
    let l = cmp();
    while (peek()?.t === "op" && peek()!.v === "&&") { next(); const r = cmp(); l = truthy(l) ? r : l; }
    return l;
  };
  function or(): unknown {
    let l = and();
    while (peek()?.t === "op" && peek()!.v === "||") { next(); const r = and(); l = truthy(l) ? l : r; }
    return l;
  }
  const value = or();
  if (i !== ts.length) throw new Error(`left over in ${src}`);
  return { value, status };
}

const implied = (ctx: Ctx) => !ctx.cancelled && ctx.needs.every((r) => r === "success");
/** Whether a job with this `if:` runs. */
function runs(cond: string | undefined, ctx: Ctx) {
  if (!cond) return implied(ctx);
  const { value, status } = evaluate(cond, ctx);
  return status ? truthy(value) : truthy(value) && implied(ctx);
}

// --- the `if:`s, read from the files ----------------------------------------------------------------------------------
const jobBlock = (text: string, name: string) => {
  const m = text.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [\\w-]+:\\n|(?![\\s\\S]))`, "m"));
  assert.ok(m, `${name} job present`);
  return m[1]!;
};
// A job's `if:`: one line, or a folded `>-` block.
const jobIf = (block: string) => {
  const one = block.match(/^    if: (?!>-)(.+)$/m);
  if (one) return one[1]!;
  const folded = block.match(/^    if: >-\n((?: {6}.+\n)+)/m);
  assert.ok(folded, "job if present");
  return folded[1]!.split("\n").map((l) => l.trim()).join(" ");
};

// --- planned-out ---------------------------------------------------------------------------------------------------
const plannedBlock = jobBlock(pipeline, "planned-out");
const PLANNED_NEEDS = plannedBlock.match(/^    needs: \[([^\]]*)\]/m)![1]!.split(",").map((s) => s.trim());
const plannedScript = plannedBlock.match(/^      - run: \|\n((?: {10}.*\n?)+)/m)![1]!.replace(/^ {10}/gm, "");
assert.match(plannedBlock, /^    runs-on: ubuntu-24\.04$/m);
assert.doesNotMatch(plannedBlock, /uses: /, "nothing to check out or set up");
assert.doesNotMatch(jobBlock(pipeline, "done"), /planned-out|scripts\/planned/, "done is left as it was");

type Run = { published?: string; ref?: string; cancelled?: boolean; results?: Record<string, string>; outputs?: Record<string, string> };
function planned(run: Run) {
  const results: Record<string, string> = Object.fromEntries(PLANNED_NEEDS.map((n) => [n, "success"]));
  Object.assign(results, run.results);
  const outputs: Record<string, string> = { api: "false", static: "false", web_beta: "false", android_beta: "false", mac_beta: "false", win_beta: "false", ...run.outputs };
  const lookup = (path: string) => {
    if (path === "github.ref") return run.ref ?? "refs/heads/main";
    const m = path.match(/^needs\.([\w-]+)\.(result|outputs\.([\w-]+))$/);
    assert.ok(m, `unmodelled ${path}`);
    assert.ok(PLANNED_NEEDS.includes(m[1]!), `planned-out reads needs.${m[1]}, which it must list`);
    if (path === "needs.publish-mac-station-pion-mq.outputs.published") return run.published ?? "";
    return m[3] ? (m[1] === "plan" ? outputs[m[3]] ?? "" : "") : results[m[1]!];
  };
  const ctx: Ctx = { lookup, cancelled: !!run.cancelled, needs: PLANNED_NEEDS.map((n) => results[n]!) };
  if (!runs(jobIf(plannedBlock), ctx)) return "skipped";
  const script = plannedScript.replace(/\$\{\{ (.+?) \}\}/g, (_, e) => String(evaluate(e, ctx).value));
  try { execFileSync("sh", ["-c", script], { stdio: "pipe" }); return "success"; } catch { return "failure"; }
}

test("planned-out: a clean main run passes; any check's or the tag's state is not its to read", () => {
  assert.equal(planned({}), "success");
  assert.ok(!PLANNED_NEEDS.some((n) => n.startsWith("check-")), "it waits on no check");
});

test("planned-out: a planned part skipped fails main's run, whatever the checks did (the review's counterexample)", () => {
  assert.equal(planned({ outputs: { api: "true" }, results: { api: "skipped" } }), "failure");
  assert.equal(planned({ outputs: { win_beta: "true" }, results: { "desktop-win-arm64": "skipped" } }), "failure");
});

test("planned-out: a part the plan left alone, or one that failed (red already), is not a miss", () => {
  assert.equal(planned({ outputs: { api: "false" }, results: { api: "skipped" } }), "success");
  assert.equal(planned({ outputs: { android_beta: "true" }, results: { android: "failure" } }), "success");
});

test("planned-out: an upstream build failed: it stands aside, as timing's step did", () => {
  assert.equal(planned({ outputs: { api: "true" }, results: { api: "skipped", "app-web": "failure" } }), "skipped");
  assert.equal(planned({ outputs: { api: "true" }, results: { api: "skipped", "natives-build": "cancelled" } }), "skipped");
});

test("planned-out: a branch or a failed plan never runs it; a cancelled run still does, as timing's always() did", () => {
  assert.equal(planned({ ref: "refs/heads/feature" }), "skipped");
  assert.equal(planned({ results: { plan: "failure" } }), "skipped");
  assert.equal(planned({ cancelled: true, outputs: { api: "true" }, results: { api: "skipped" } }), "failure");
});

test("planned-out: the web app planned (web_beta) and app-web skipped fails main's run; not planned, it passes", () => {
  assert.equal(planned({ outputs: { static: "true", web_beta: "true" }, results: { "app-web": "skipped" } }), "failure");
  assert.equal(planned({ outputs: { static: "true", web_beta: "true" }, results: { "app-web": "skipped", static: "skipped" } }), "failure");
  assert.equal(planned({ outputs: { static: "true", web_beta: "false" }, results: { "app-web": "skipped" } }), "success");
});

// --- each part's put ----------------------------------------------------------------------------------------------
// Each client part's release goes out as its own chain ends (put-android, put-mac, put-win, put-win-arm64), never
// waiting for another part; deployed/beta (done) moves only once every client part the plan
// said to release is out (station releases live in beta-station.yml).
const COMMON = ["plan", "changelog-build", "api", "static", "monoid-api"];
const PUTS: Record<string, { parts: string[]; chain: string[]; planned: string }> = {
  "put-android": { parts: ["android"], chain: ["android"], planned: "android_beta" },
  "put-mac": { parts: ["desktop"], chain: ["desktop-build", "desktop"], planned: "mac_beta" },
  "put-win": { parts: ["desktop-win"], chain: ["desktop-win"], planned: "win_beta" },
  "put-win-arm64": { parts: ["desktop-win-arm64"], chain: ["desktop-win-arm64"], planned: "win_beta" },
};
const PART_JOBS = Object.values(PUTS).flatMap((p) => p.chain);
const needsOf = (block: string) =>
  block.match(/^    needs: (.+)$/m)?.[1]?.replace(/^\[|\]$/g, "").split(",").map((s) => s.trim()) ?? [];

function evalWorkflowJob(workflow: string, name: string, results: Record<string, string>, opts: { cancelled?: boolean; ref?: string; event?: string; fork?: boolean; draft?: boolean; published?: string; outputs?: Record<string, string>; vars?: Record<string, string> } = {}) {
  const block = jobBlock(workflow, name);
  const needs = needsOf(block);
  const all: Record<string, string> = Object.fromEntries(needs.map((n) => [n, "success"]));
  Object.assign(all, results);
  const lookup = (path: string) => {
    if (path === "github.ref") return opts.ref ?? "refs/heads/main";
    if (path === "github.event_name") return opts.event ?? "schedule";
    if (path === "github.repository_owner") return "AFK-surf";
    if (path === "github.repository") return "AFK-surf/monoid";
    if (path === "github.event.pull_request.head.repo.full_name") return opts.fork ? "fork/monoid" : "AFK-surf/monoid";
    if (path === "github.event.pull_request.draft") return !!opts.draft;
    if (path === "vars.MINI1") return opts.vars?.MINI1 ?? "";
    if (path === "vars.MONOID_CI") return opts.vars?.MONOID_CI ?? "";
    const m = path.match(/^needs\.([\w-]+)\.(result|outputs\.([\w-]+))$/);
    assert.ok(m, `unmodelled ${path}`);
    assert.ok(needs.includes(m[1]!), `${name} reads needs.${m[1]}, which it must list`);
    if (path === "needs.publish-mac-station-pion-mq.outputs.published") return opts.published ?? "";
    return m[3] ? (m[1] === "plan" && all.plan !== "skipped" ? opts.outputs?.[m[3]] ?? (/^missing_(?:mac_|other_)?natives$/.test(m[3]) ? "" : "false") : "") : all[m[1]!];
  };
  return runs(jobIf(block), { lookup, cancelled: !!opts.cancelled, needs: needs.map((n) => all[n]!) });
}

function evalJob(name: string, results: Record<string, string>, opts: { cancelled?: boolean; ref?: string; event?: string; fork?: boolean; draft?: boolean; published?: string; outputs?: Record<string, string>; vars?: Record<string, string> } = {}) {
  return evalWorkflowJob(pipeline, name, results, opts);
}

function evalStationJob(name: string, results: Record<string, string>, opts: { cancelled?: boolean; ref?: string; event?: string; outputs?: Record<string, string>; vars?: Record<string, string> } = {}) {
  return evalWorkflowJob(betaStation, name, results, opts);
}

const pr = { ref: "refs/pull/42/merge", event: "pull_request" };
const queue = { ref: "refs/heads/gh-readonly-queue/main/pr-42", event: "merge_group" };

test("forks and drafts skip every pipeline job, including checks with status functions", () => {
  const jobs = [...pipeline.split("\njobs:\n")[1]!.matchAll(/^  ([\w-]+):$/gm)].map((m) => m[1]!);
  assert.ok(jobs.includes("plan") && jobs.includes("gate"));
  const skipped = Object.fromEntries(jobs.map((name) => [name, "skipped"]));
  for (const opts of [{ ...pr, fork: true }, { ...pr, draft: true }]) {
    for (const job of jobs) assert.equal(evalJob(job, skipped, opts), false, job);
  }
  for (const opts of [pr, queue]) {
    const withChecks = { ...opts, outputs: { check_base: "true", check_linux: "true" } };
    for (const job of ["plan", "check-base", "gate"]) assert.equal(evalJob(job, {}, withChecks), true, job);
    assert.equal(evalJob("gate", { "check-base": "failure" }, withChecks), true);
    const skippedChecks = { ...opts, outputs: { check_base: "false", check_linux: "false" } };
    assert.equal(evalJob("check-base", {}, skippedChecks), false, "check-base skipped when check_base=false");
    assert.equal(evalJob("check-linux", {}, skippedChecks), false, "check-linux skipped when check_linux=false");
    assert.equal(evalJob("gate", { "check-base": "skipped", "check-linux": "skipped" }, skippedChecks), true, "gate runs when noop checks skipped");
  }
});

test("the queue runs affected Linux suites and platform checks on the combined tree", () => {
  const outputs = { station: "true", api: "true", bundle: "true", check_base: "true", check_linux: "true",
    station_tests: "true", check_rust: "true", win_installer_test: "true", station_win_arm64_tests: "true",
    station_host_sessions: "true", pion_scale: "true", side_core: "true" };
  for (const job of ["ui-windows", "station-win-arm64", "station-win-arm64-installer", "mac-build"]) {
    assert.equal(evalJob(job, {}, { ...pr, outputs }), false, job);
    assert.equal(evalJob(job, {}, { ...queue, outputs }), true, job);
  }
  assert.equal(
    evalJob("station-win-arm64", {}, { ...queue, outputs: { station: "true", station_win_arm64_tests: "false" } }),
    true,
    "station-win-arm64 runs bundle/lifecycle when station=true and station_win_arm64_tests=false",
  );
  assert.equal(
    evalJob("station-win-arm64", {}, { ...queue, outputs: { station: "false", station_windows_test: "false", station_win_arm64_tests: "true" } }),
    true,
    "station-win-arm64 runs in merge_group when only station_win_arm64_tests=true",
  );
  {
    const armSteps = docs[".github/workflows/pipeline.yml"]!.jobs!["station-win-arm64"]!.steps!;
    const bundleStep = armSteps.find((s) => s.name === "The release laid out for win32-arm64")!;
    const programsStep = armSteps.find((s) => s.name === "Programs and Pion station lifecycle on Windows on ARM64")!;
    const launcherStep = armSteps.find((s) => s.name === "The release's station run by its launcher, as installed")!;
    const testsStep = armSteps.find((s) => s.name === "Agents' runners and jobs' command on Windows on ARM64")!;
    assert.ok(bundleStep && programsStep && launcherStep && testsStep, "station-win-arm64 holds bundle, lifecycle, launcher, and arm64 tests");
    const evalPlanStep = (cond: string, planOutputs: Record<string, string>) =>
      truthy(evaluate(cond, {
        needs: [],
        cancelled: false,
        lookup: (k) => k.startsWith("needs.plan.outputs.") ? (planOutputs[k.slice("needs.plan.outputs.".length)] ?? "") : "",
      }).value);
    for (const s of [bundleStep, programsStep, launcherStep]) {
      assert.equal(evalPlanStep(String(s.if), { station: "false", station_windows_test: "false", station_win_arm64_tests: "true" }), false, `${s.name} skipped when only station_win_arm64_tests=true`);
      assert.equal(evalPlanStep(String(s.if), { station: "true", station_windows_test: "false", station_win_arm64_tests: "false" }), true, `${s.name} runs when station=true`);
    }
    assert.equal(evalPlanStep(String(testsStep.if), { station: "true", station_win_arm64_tests: "false" }), false, "arm64 tests step skipped when station_win_arm64_tests=false");
    assert.equal(evalPlanStep(String(testsStep.if), { station: "false", station_win_arm64_tests: "true" }), true, "arm64 tests step runs when station_win_arm64_tests=true");
  }
  assert.equal(
    evalJob("station-win-arm64-installer", {}, { ...queue, outputs: { station: "true", win_installer_test: "false" } }),
    false,
    "station-win-arm64-installer skipped when only station=true and win_installer_test=false",
  );
  assert.equal(
    evalJob("station-win-arm64-installer", {}, { ...queue, outputs: { station: "false", win_installer_test: "true" } }),
    true,
    "station-win-arm64-installer runs in merge_group when win_installer_test=true",
  );
  for (const job of ["check-linux", "bundle", "check-station", "check-rust", "station-host-sessions",
    "pion-scale-gate", "check-side-core"]) {
    for (const opts of [pr, queue]) assert.equal(evalJob(job, {}, { ...opts, outputs }), true, job);
  }
  assert.match(jobBlock(pipeline, "desktop-build"), /timeout-minutes: \$\{\{ github\.event_name != 'workflow_dispatch' && 5 \|\| 10 \}\}/);
});

test("Mac station reuse: publish reports a hit only after verification and upload", () => {
  const dir = mkdtempSync(join(tmpdir(), "mac-station-"));
  try {
    const file = join(dir, "stillfail-station-pion");
    const output = join(dir, "output");
    const run = (mode: string) => {
      writeFileSync(output, "");
      const r = spawnSync("bash", ["-c", `
        node() {
          case "$*" in
            "scripts/native.ts key station-pion darwin-arm64") echo 0123456789abcdef01234567 ;;
            "scripts/native.ts fetch station-pion darwin-arm64") echo "$RUNNER_TEMP" ;;
            "scripts/native.ts ensure --publish station-pion:darwin-arm64") echo upload; [ "$MODE" != failed ] ;;
            --input-type=module*) command node "$@" ;;
            *) exit 2 ;;
          esac
        }
        python3() {
          [ "$*" = "scripts/ci_mq_native_artifact.py fetch --part station-pion --target darwin-arm64 --native-key 0123456789abcdef01234567 --inbox-dir $RUNNER_TEMP/mq-native-inbox --timeout 30" ] || exit 2
          if [ "$MODE" = miss ]; then echo hit=false; else echo hit=true; fi
        }
        source scripts/mq-mac-station-pion.sh publish
      `], { cwd: join(import.meta.dirname, ".."), encoding: "utf8",
        env: { ...process.env, RUNNER_TEMP: dir, GITHUB_OUTPUT: output, MODE: mode } });
      return [r.status, r.stdout.includes("upload"), readFileSync(output, "utf8").trim()];
    };
    const binary = Buffer.alloc(56);
    binary.writeUInt32LE(0xfeedfacf);
    binary.writeUInt32LE(0x0100000c, 4);
    writeFileSync(file, binary);
    assert.deepEqual(run("miss"), [0, false, "published=false"]);
    assert.deepEqual(run("hit"), [0, true, "published=true"]);
    assert.deepEqual(run("failed"), [1, true, ""]);
    // LC_SYMTAB with an unaligned symbol table must never reach the publisher.
    [1, 24, 2, 24, 57, 1].forEach((n, i) => binary.writeUInt32LE(n, [16, 20, 32, 36, 40, 44][i]!));
    writeFileSync(file, binary);
    assert.deepEqual(run("invalid"), [1, false, ""]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Mac station reuse: only a confirmed main publication replaces the planned build", () => {
  const mq = "publish-mac-station-pion-mq", mac = "natives-mac-station-pion";
  const outputs = { natives_mac_station_pion: "needed" };
  for (const event of [pr, queue, { event: "workflow_dispatch" }, { event: "push", ref: "refs/heads/topic" }]) {
    assert.equal(evalJob(mq, {}, { ...event, outputs }), false);
  }
  assert.equal(evalJob(mq, {}, { outputs }), true);
  assert.equal(evalJob(mq, {}, {}), false);
  assert.equal(evalJob(mq, { plan: "failure" }, { outputs }), false);
  assert.equal(evalJob(mac, {}, { cancelled: true, outputs }), false);
  for (const result of ["success", "skipped", "failure", "cancelled"]) {
    for (const published of ["true", "false", ""]) {
      const hit = result === "success" && published === "true";
      const opts = { outputs, published };
      assert.equal(evalJob(mac, { [mq]: result }, opts), !hit, result + published);
      for (const build of ["success", "skipped", "failure", "cancelled"]) {
        const results = { [mq]: result, [mac]: build };
        assert.equal(evalJob("done", results, opts), build === "success" || (hit && build === "skipped"));
        if (build === "skipped") assert.equal(planned({ ...opts, results }), hit ? "success" : "failure");
      }
    }
  }
  for (const workflow of [pipeline, mainNatives]) {
    const job = jobBlock(workflow, mq);
    assert.match(job, /runs-on: ubuntu-24\.04/);
    assert.match(job, /permissions:\n      contents: write\n      actions: read\n    outputs:/);
    assert.doesNotMatch(job, /secrets\.|id-token:/);
    assert.match(job, /run: timeout 75s bash scripts\/mq-mac-station-pion\.sh publish/);
  }
});

test("Mac station reuse: only the queue bundle that needs the host waits for it", () => {
  const bundle = "mac-build-from-host", host = "station-host-macos-build";
  const opts = { ...queue, outputs: { station: "true", mac_bundle_from_host: "true" } };
  assert.equal(evalJob("ui-windows", {}, opts), true);
  assert.equal(evalJob("mac-build", {}, opts), false);
  assert.equal(evalJob(bundle, {}, opts), true);
  assert.equal(evalJob(bundle, {}, { ...opts, ...pr }), false);
  for (const result of ["skipped", "failure", "cancelled"]) assert.equal(evalJob(bundle, { [host]: result }, opts), false);
  assert.equal(evalJob(bundle, {}, { ...queue, outputs: { release_smoke: "true" } }), false);
  assert.ok(!needsOf(jobBlock(pipeline, "mac-build")).includes(host));
  assert.ok(needsOf(jobBlock(pipeline, "gate")).includes(bundle));
  const producer = jobBlock(pipeline, host);
  assert.match(producer, /mq-mac-station-pion\.sh verify "\$binary"/);
  assert.match(producer, /continue-on-error: \$\{\{ needs.plan.outputs.mac_bundle_from_host != 'true' \}\}/);
  assert.match(jobBlock(pipeline, bundle), /steps: \*mac-bundle-steps/);
  assert.match(jobBlock(pipeline, "mac-build"), /run: bash scripts\/mq-mac-station-pion\.sh bundle/);
  for (const job of ["mac-build", bundle]) {
    const block = jobBlock(pipeline, job);
    assert.match(block, /runs-on: \$\{\{ needs\.plan\.outputs\.mac_build_macos == 'true' && 'macos-15' \|\| 'ubuntu-24\.04' \}\}/, job);
    assert.doesNotMatch(block, /needs\.natives-mac-reader\.result == 'success'/, job);
  }
  const checkMac = jobBlock(pipeline, "check-mac");
  assert.deepEqual(needsOf(checkMac), ["plan", "natives-mac"]);
  assert.doesNotMatch(checkMac, /natives-mac-reader/);
  for (const reader of ["failure", "cancelled"] as const) {
    assert.equal(evalJob("check-mac", { "natives-mac-reader": reader }, { ...queue, outputs: { check_mac: "true" } }), true);
  }
});

test("main's half-hourly runs skip checks but a failed or cancelled dispatch check holds deployed/beta", () => {
  const checks = ["check-base", "check-mac", "helper-tests", "check-linux", "check-rust", "check-station"];
  for (const job of checks) assert.ok(needsOf(jobBlock(pipeline, "gate")).includes(job), `gate waits for ${job}`);
  const skipped = Object.fromEntries(checks.map((name) => [name, "skipped"]));
  const outputs = { check_mac: "true", helper_tests: "true", check_rust: "true", station_tests: "true", station: "true", android_beta: "true",
    windows_natives: "true", launcher_windows: "true", station_host_sessions: "true", station_host_macos: "true",
    station_host_macos_unit: "true", station_host_macos_sessions: "true", station_host_macos_build: "true" };
  for (const job of [...checks, "windows-natives", "launcher-windows", "ui-windows",
    "station-host-macos", "station-host-macos-sessions", "station-host-macos-build"]) {
    assert.equal(evalJob(job, {}, { outputs }), false, job);
    assert.equal(evalJob(job, {}, { event: "workflow_dispatch", outputs }), true, job);
  }
  // station-host-sessions runs on schedule: main when planned to publish its CAS and reach snapshot,
  // and stays outside done.needs so it never delays beta releases.
  assert.equal(evalJob("station-host-sessions", {}, { outputs }), true, "station-host-sessions on main's schedule when planned");
  assert.equal(
    evalJob("station-host-sessions", {}, { outputs: { ...outputs, station_host_sessions: "false" } }),
    false,
    "station-host-sessions skipped on main's schedule when unplanned",
  );
  assert.equal(
    evalJob("station-host-sessions", {}, { event: "workflow_dispatch", outputs }),
    true,
    "station-host-sessions on workflow_dispatch when planned",
  );
  assert.ok(!needsOf(jobBlock(pipeline, "done")).includes("station-host-sessions"), "done does not wait on station-host-sessions");
  assert.equal(evalJob("done", skipped, { outputs }), true);
  assert.equal(evalJob("done", { ...skipped, "put-android": "skipped" }, { outputs }), false);
  for (const job of checks) for (const result of ["failure", "cancelled"]) {
    assert.equal(evalJob("done", { [job]: result }, { event: "workflow_dispatch", outputs }), false, job);
    assert.equal(planned({ results: { [job]: result } }), "success");
  }
});

test("pipeline: station-host-sessions runs host_static_guards unconditionally and station-host-macos-sessions keeps its 18 Darwin guards", () => {
  const job = docs[".github/workflows/pipeline.yml"]!.jobs!["station-host-sessions"]!;
  const testStep = job.steps!.find((s) => s.name === "Run Linux host_sessions unit tests")!;
  const budgetStep = job.steps!.find((s) => s.name === "Check host_sessions reach save budget (main / workflow_dispatch)")!;
  const run = String(testStep.run ?? "");
  const budget = String(budgetStep.run ?? "");
  assert.match(run, /^set -euo pipefail$/m, "test step fails loudly");
  assert.match(budget, /if \[ ! -s "\$reach_out" \] \|\| \[ ! -s "\$ext_out" \]; then/, "reach save requires ext.sha256");
  assert.match(budget, /mv "\$ext_out" "\$reach_dir\/ext\.sha256"/, "reach save persists ext.sha256 beside reach.json");
  assert.match(run, /--package host_static_guards pion\/station-host --jobs 8/, "host_static_guards runs unconditionally");
  assert.doesNotMatch(run, /if \[ "\$run_guards" -eq 1 \]; then/, "Linux no longer rebuilds host_sessions for static guards");
  assert.match(run, /host-sessions-guards\.out/, "guard output writes host-sessions-guards.out");
  assert.match(run, /assert d\.get\("ok"\) is True and d\.get\("total", 0\) >= 29/, "guard fails closed if fewer than 29 tests run");
  assert.match(run, /assert found, "missing JSON summary line"/, "guard fails closed if JSON summary is missing");

  const macJob = docs[".github/workflows/pipeline.yml"]!.jobs!["station-host-macos-sessions"]!;
  const macStep = macJob.steps!.find((s) => s.name === "Run macOS host_sessions unit tests")!;
  const macRun = String(macStep.run ?? "");
  assert.match(macRun, /^use_aff=0$/m, "macOS host_sessions initializes use_aff=0 before affected-from check");
  assert.match(macRun, /reach_args\+=\(--affected-from "\$reach_in"\)\n\s+use_aff=1/, "macOS host_sessions sets use_aff=1 when affected-from matches");
  assert.match(macRun, /if \[ "\$use_aff" -eq 1 \]; then\n\s+bash scripts\/host-sessions-guards\.sh "\$hs_out" "\$guards_out"/, "macOS guards follow every affected run");
  const guards = readFileSync(new URL("../scripts/host-sessions-guards.sh", import.meta.url), "utf8");
  assert.equal((guards.match(/--filter "/g) ?? []).length, 18, "all 18 Darwin runtime/frontmatter/keychain guards remain");
  assert.match(guards, /assert d\.get\("ok"\) is True and d\.get\("total", 0\) >= 18/, "macOS guard fails closed if fewer than 18 tests run");
  assert.match(guards, /assert found, "missing JSON summary line"/, "macOS guard fails closed if JSON summary is missing");
});

for (const mac of [true, false]) test(`pipeline: ${mac ? "the Mac" : "Linux"}'s host_sessions leaves a snapshot only from a queue run's first attempt, and takes the nearest`, () => {
  const steps = docs[".github/workflows/pipeline.yml"]!.jobs![mac ? "station-host-macos-sessions" : "station-host-sessions"]!.steps!;
  const named = (name: string) => steps.find((s) => s.name === name)!;
  const upload = named("Keep the host_sessions reach snapshot for later runs (merge_group)");
  const save = named("Check host_sessions reach save budget (main / workflow_dispatch)");
  for (const [step, event] of [[upload, "github.event_name == 'merge_group'"], [save, mac ? "github.event_name == 'workflow_dispatch'"
    : "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')"]] as const) {
    const wants = String(step.if).split(" && ");
    for (const want of [event, ...step === save ? ["github.ref == 'refs/heads/main'"] : [], "steps.test.outcome == 'success'", "steps.test.outputs.keep_reach == 'true'",
      "github.run_attempt == 1"]) assert.ok(wants.includes(want), `${step.name}: ${want}`);
    assert.doesNotMatch(String(step.if).replace(event, ""), /\|\|/, step.name);
  }
  // What a run off main leaves is an artifact of one day, never a cache.
  assert.equal(upload.uses, "actions/upload-artifact@v7");
  assert.equal(Number((upload as { with?: Record<string, unknown> }).with?.["retention-days"]), 1);
  assert.deepEqual(steps.filter((s) => /^actions\/cache(\/save)?@/.test(String(s.uses)) && !String(s.if).includes("github.ref == 'refs/heads/main'")), []);
  assert.equal(String((upload as { with?: Record<string, unknown> }).with?.name), "${{ steps.queue-reach.outputs.name }}");

  const run = String(named(`Run ${mac ? "macOS" : "Linux"} host_sessions unit tests`).run);
  assert.ok(String(upload.if).includes("steps.queue-reach.outputs.name != ''"));
  const taking = steps.find((s) => s.id === "queue-reach")!;
  assert.equal(taking.if, mac ? "runner.environment != 'self-hosted'" : undefined);
  assert.match(String(taking.run), mac ? /\nname="host-sessions-reach-darwin-arm64-\$\(/ : /\nname="host-sessions-reach-linux-x64-\$\(/);
  const chooses = (mac ? /\n(reach_args=\(\)\nuse_aff=0\n[\s\S]*?\nfi\n)source / : /\n(made_with=[\s\S]*?)# Keep SQLite /).exec(run)?.[1];
  assert.ok(chooses, "the part that chooses a snapshot");
  const keeps = /\n(keep=true\n[\s\S]*?keep_reach=\$keep" >> "\$GITHUB_OUTPUT")/.exec(run)?.[1];
  assert.ok(keeps, "the part that says whether the snapshot is kept");
  const dir = mkdtempSync(join(tmpdir(), "hs-reach-"));
  const bash = (script: string, env: Record<string, string>) => {
    const r = spawnSync("bash", ["-c", `set -euo pipefail\n${script}`], {
      cwd: new URL("..", import.meta.url), encoding: "utf8", env: { PATH: process.env.PATH!, RUNNER_TEMP: dir, ...env },
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return r.stdout;
  };
  try {
    const [near, far] = ["a".repeat(40), "b".repeat(40)];
    const main = join(dir, "main");
    mkdirSync(main);
    const put = (files: Record<string, string>) => { for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text); };
    const chosen = (event: string, files: Record<string, string>, more: Record<string, string> = {}) => {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(main, { recursive: true });
      put({ "queue-reach.pid": "", "queue-reach.log": "", "host-sessions-made-with": "now\n", ...files });
      const said = bash(`reach_in=${main}/reach.json ext_in=${main}/ext.sha256 reach_out=${dir}/out.json ext_out=${dir}/ext\n` +
        `${chooses}\ncase "\${reach_args[*]-}" in *--affected-from*) aff=1 ;; *) aff=0 ;; esac\nprintf 'ARGS %s\\n' "\${use_aff-$aff} \${reach_args[*]-}"`, { GITHUB_EVENT_NAME: event, GITHUB_RUN_ATTEMPT: "1", RUNNER_ENVIRONMENT: "github-hosted", ...more });
      return /^ARGS (.*)$/m.exec(said)![1]!.replaceAll(dir, "").trim();
    };
    const mains = { "main/reach.json": "{}", "main/ext.sha256": "now\n", "main/commit": `${near}\n` };
    const queues = { "queue-reach.json": "{}", "queue-reach.commits": `${near}\n${far}\n` };
    for (const event of ["pull_request", "merge_group", ...mac ? [] : ["schedule"]]) {
      assert.equal(chosen(event, {}), "0 --write-reach /out.json");
      assert.equal(chosen(event, mains), "1 --affected-from /main/reach.json --write-reach /out.json");
      assert.equal(chosen(event, { ...mains, "main/commit": far, ...queues }), "1 --affected-from /queue-reach.json --write-reach /out.json");
      assert.equal(chosen(event, { ...mains, ...queues }), "1 --affected-from /main/reach.json --write-reach /out.json");
      // (what main's tests read is not what these read: its snapshot is no baseline, however near)
      assert.equal(chosen(event, { ...mains, "main/ext.sha256": "other\n" }), "0 --write-reach /out.json");
      assert.equal(chosen(event, { ...mains, "main/ext.sha256": "other\n", ...queues }), "1 --affected-from /queue-reach.json --write-reach /out.json");
      // The commits alone, or commits that say none, never stand for a snapshot.
      assert.equal(chosen(event, { "queue-reach.commits": `${near}\n` }), "0 --write-reach /out.json");
      assert.equal(chosen(event, { ...mains, "main/commit": "", ...queues, "queue-reach.commits": "" }), "1 --affected-from /queue-reach.json --write-reach /out.json");
      // A run attempted again tests everything, and so does a self-hosted Mac, which has none of the queue's files.
      if (!mac) assert.match(String(taking.run), /\nif \[ "\$GITHUB_EVENT_NAME" = workflow_dispatch \] \|\| \[ "\$GITHUB_RUN_ATTEMPT" != 1 \]; then exit 0; fi\n/);
      assert.equal(chosen(event, { ...mains, ...queues }, { GITHUB_RUN_ATTEMPT: "2" }), "0 --write-reach /out.json");
      if (mac) assert.equal(chosen(event, { ...mains, ...queues }, { RUNNER_ENVIRONMENT: "self-hosted" }), "0");
    }
    // A run by hand (main's among them) tests everything, whatever snapshot is there.
    assert.equal(chosen("workflow_dispatch", { ...mains, ...queues }), "0 --write-reach /out.json");
    if (mac) assert.equal(chosen("schedule", { ...mains, ...queues }), "0");

    // Main's snapshot is taken only where all it was made with stands: one part changed alone, and it is not.
    const bin = join(dir, "..", `${basename(dir)}-bin`);
    mkdirSync(bin);
    try {
      const own: Record<string, string> = mac
        ? { sw_vers: "27.0", "xcode-select": "/X/Contents/Developer", plutil: "27A1", xcrun: "26A1" }
        : { cat: "24.04", ldd: "2.39", cc: "13.3", git: "2.51", python3: "3.12", sqlite3: "3.45" };
      const keys: Record<string, string> = { ...mac ? {} : { "shell-station": "s1" }, runner: "r1", cli: "c1" };
      const parts: Record<string, string> = { uname: "arch", node: "v24", ...own, ...keys };
      const stub = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
      const madeWith = (change: Record<string, string> = {}, fails = "") => {
        const said = { ...parts, ...change };
        for (const name of Object.keys(own)) stub(name, name === fails ? "exit 1" : `echo ${said[name]}`);
        stub("uname", `case "$*" in -s) echo ${mac ? "Darwin" : "Linux"} ;; *) ${fails === "uname" ? "exit 1" : `echo ${said.uname}`} ;; esac`);
        const answers = Object.keys(keys).map((k) => `"scripts/native.ts key ${k} ${mac ? "darwin-arm64" : "linux-x64"}") ${fails === k ? "exit 1" : `echo ${said[k]}`} ;;`);
        stub("node", `case "$*" in -v) ${fails === "node" ? "exit 1" : `echo ${said.node}`} ;; ${answers.join(" ")} *) exit 9 ;; esac`);
        return spawnSync("bash", ["scripts/host-sessions-made-with.sh"], { cwd: new URL("..", import.meta.url), encoding: "utf8",
          env: { PATH: `${bin}:${process.env.PATH}` } });
      };
      const now = madeWith().stdout;
      assert.match(now, /^[0-9a-f]{64}\n$/);
      assert.equal(madeWith().stdout, now);
      for (const part of Object.keys(parts)) {
        const failed = madeWith({}, part);
        assert.notEqual(failed.status, 0, `${part} cannot be read`);
        assert.equal(failed.stdout, "", part);
        if (part === "xcode-select") continue; // (where Xcode is, not which it is)
        const other = madeWith({ [part]: "other" }).stdout;
        assert.match(other, /^[0-9a-f]{64}\n$/);
        assert.notEqual(other, now, part);
        if (!mac) continue; // (how a run chooses by that hash is asked above)
        const files = { ...mains, "host-sessions-made-with": now };
        assert.equal(chosen("merge_group", { ...files, "main/ext.sha256": now }), "1 --affected-from /main/reach.json --write-reach /out.json");
        assert.equal(chosen("merge_group", { ...files, "main/ext.sha256": other }), "0 --write-reach /out.json", `another ${part}`);
      }
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }

    const line = (more: object) => `${JSON.stringify({ ok: true, total: 1, passed: 1, failed: 0, deps_skipped: 0, tests: [{ name: "a", ok: true }], ...more })}\n`;
    const kept = (guards: boolean, left = 60, first = line({}), guardOut = line({ filtered_out: 4987 })) => {
      put({ "out.json": JSON.stringify({ format: "reach-snap-v1", verified: true, packages: [{}] }), "hs.out": first,
        "guards.out": guardOut, output: "" });
      bash(`reach_out=${dir}/out.json hs_out=${dir}/hs.out guards_out=${dir}/${guards ? "guards" : "no-guards"}.out JOB_END=$(( $(date +%s) + ${left} ))\n${keeps}`,
        { GITHUB_OUTPUT: join(dir, "output") });
      return readFileSync(join(dir, "output"), "utf8").trim();
    };
    assert.equal(kept(false), "keep_reach=true");
    assert.equal(kept(true), "keep_reach=true", "clean filtered guards keep the snapshot");
    assert.equal(kept(false, 3), "keep_reach=false");
    assert.equal(kept(false, 60, line({ isolated_reruns: 1 })), "keep_reach=false");
    assert.equal(kept(false, 60, line({ filtered_out: 1 })), "keep_reach=false", "the main run never filters tests out");
    if (!mac) {
      // Main saves the CAS: with no test left to run, it builds the tests all the same; no other run does.
      const builds = /\n(if \[ "\$GITHUB_REF" = refs\/heads\/main \] && grep [\s\S]*?\nfi\n)/.exec(run)?.[1];
      assert.ok(builds, "the part that builds the tests where none is left to run");
      const built = (ref: string, selection: string, rc = 0) => {
        put({ "hs.out": `{"ok":true,"total":1,"passed":1${selection}}\n` });
        rmSync(join(dir, "host-sessions-build.out"), { force: true });
        const r = spawnSync("bash", ["-c", `set -euo pipefail\nenv() { shift; "$@"; }\npionc() { echo "$*"; return ${rc}; }\nhs_out=${dir}/hs.out\n${builds}`],
          { encoding: "utf8", env: { PATH: process.env.PATH!, RUNNER_TEMP: dir, GITHUB_REF: ref } });
        return [r.status, existsSync(join(dir, "host-sessions-build.out")) ? readFileSync(join(dir, "host-sessions-build.out"), "utf8").trim() : ""];
      };
      const selected = (n: number) => `,"selection":{"mode":"affected","packages":[{"package":"host_sessions","fallback_reason":null,"candidates":10,"selected":${n},"skipped":${10 - n}}]}`;
      const build = "test --json --no-run --package host_sessions pion/station-host --jobs 8";
      assert.deepEqual(built("refs/heads/main", selected(0)), [0, build]);
      assert.deepEqual(built("refs/heads/main", selected(0), 1), [1, build], "a build that fails fails the job");
      for (const [ref, selection] of [["refs/heads/main", selected(1)], ["refs/heads/main", selected(10)], ["refs/heads/main", ""],
        ["refs/pull/1/merge", selected(0)], ["refs/heads/gh-readonly-queue/main/pr-1-a", selected(0)]] as const) assert.deepEqual(built(ref, selection), [0, ""], `${ref} ${selection}`);
      return; // (only the Mac runs guards beside)
    }
    assert.equal(kept(true, 60, line({}), line({ filtered_out: 4987, isolated_reruns: 1 })), "keep_reach=false", "a guard that passed only by itself");
    assert.equal(kept(true, 60, line({}), line({})), "keep_reach=false", "guards without filtered_out");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pipeline: station-host-macos leaves a snapshot only from a queue run's first attempt, and takes the nearest", () => {
  const steps = docs[".github/workflows/pipeline.yml"]!.jobs!["station-host-macos"]!.steps!;
  const at = (name: string) => { const i = steps.findIndex((s) => s.name === name); assert.ok(i >= 0, name); return i; };
  const uploadName = "Keep the station-host-macos reach snapshot for later runs (merge_group)";
  const upload = steps[at(uploadName)]!;
  const wants = String(upload.if).split(" && ");
  for (const want of ["github.event_name == 'merge_group'", "steps.test.outcome == 'success'", "steps.test.outputs.keep_reach == 'true'",
    "steps.queue-reach.outputs.name != ''", "github.run_attempt == 1"]) assert.ok(wants.includes(want), want);
  assert.doesNotMatch(String(upload.if), /\|\|/);
  // What a run off main leaves is an artifact of one day, never a cache.
  const given = (upload as { with?: Record<string, unknown> }).with!;
  assert.equal(upload.uses, "actions/upload-artifact@v7");
  assert.equal(Number(given["retention-days"]), 1);
  assert.equal(String(given.name), "${{ steps.queue-reach.outputs.name }}");
  assert.equal(String(given.path), "${{ runner.temp }}/station-host-macos-reach.json");
  assert.deepEqual(steps.filter((s) => /^actions\/cache(\/save)?@/.test(String(s.uses)) && !String(s.if).includes("github.ref == 'refs/heads/main'")), []);

  const taking = steps[at("Say what the tests are made with, and start taking the merge queue's snapshot")]!;
  assert.equal(taking.id, "queue-reach");
  assert.equal(taking.if, "runner.environment != 'self-hosted'");
  const testAt = at("Run macOS non-sessions host unit tests");
  const order = [at("Resolve host compiler and reach key"), steps.indexOf(taking), testAt, at(uploadName)];
  assert.deepEqual([...order].sort((a, b) => a - b), order, "the name needs the compiler; the tests need the snapshot");
  const run = String(steps[testAt]!.run);
  const chooses = /\n(ext_now=\n[\s\S]*?\nfi\n)source /.exec(run)?.[1];
  assert.ok(chooses, "the part that chooses a snapshot");
  const keeps = /\n(keep=true\n[\s\S]*?keep_reach=\$keep" >> "\$GITHUB_OUTPUT")/.exec(run)?.[1];
  assert.ok(keeps, "the part that says whether the snapshot is kept");
  assert.ok(run.indexOf(keeps) > run.indexOf('missing JSON summary line (host_plugins)'), "asked once the guard passed too");
  const budget = String(steps[at("Check station-host-macos reach save budget (main / workflow_dispatch)")]!.run);
  assert.match(budget, /printf '%s\\n' "\$GITHUB_SHA" > "\$reach_dir\/commit"/, "main's snapshot says its commit, or the queue's is taken over a nearer one");

  const dir = mkdtempSync(join(tmpdir(), "hm-reach-"));
  const bin = join(dir, "..", `${basename(dir)}-bin`);
  const root = new URL("..", import.meta.url);
  const bash = (script: string, env: Record<string, string>) => {
    const r = spawnSync("bash", ["-c", `set -euo pipefail\n${script}`], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH!, RUNNER_TEMP: dir, ...env } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return r.stdout;
  };
  try {
    const [near, far] = ["a".repeat(40), "b".repeat(40)];
    const main = join(dir, "main");
    const put = (files: Record<string, string>) => { for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text); };
    const chosen = (event: string, files: Record<string, string>, more: Record<string, string> = {}) => {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(main, { recursive: true });
      put({ "queue-reach.pid": "", "queue-reach.log": "", "station-host-macos-ext-now": "now\n", ...files });
      const said = bash(`reach_in=${main}/reach.json ext_in=${main}/ext.sha256 reach_out=${dir}/out.json ext_out=${dir}/ext\n` +
        `${chooses}\nprintf 'ARGS %s\\n' "$use_aff \${reach_args[*]-}"`, { GITHUB_EVENT_NAME: event, GITHUB_REF: "refs/heads/x", GITHUB_RUN_ATTEMPT: "1", RUNNER_ENVIRONMENT: "github-hosted", ...more });
      return /^ARGS (.*)$/m.exec(said)![1]!.replaceAll(dir, "").trim();
    };
    const mains = { "main/reach.json": "{}", "main/ext.sha256": "now\n", "main/commit": `${near}\n` };
    const queues = { "queue-reach.json": "{}", "queue-reach.commits": `${near}\n${far}\n` };
    const fromMain = "1 --affected-from /main/reach.json", fromQueue = "1 --affected-from /queue-reach.json";
    // Only a queue run writes one: a pull request's would go nowhere.
    for (const [event, write] of [["pull_request", ""], ["merge_group", " --write-reach /out.json"]] as const) {
      assert.equal(chosen(event, {}), `0${write}`);
      assert.equal(chosen(event, mains), fromMain + write);
      assert.equal(chosen(event, queues), fromQueue + write);
      assert.equal(chosen(event, { ...mains, "main/commit": far, ...queues }), fromQueue + write);
      assert.equal(chosen(event, { ...mains, ...queues }), fromMain + write);
      // (main's was made with other files: it is no baseline, however near)
      for (const ext of ["other\n", ""]) {
        assert.equal(chosen(event, { ...mains, "main/ext.sha256": ext }), `0${write}`);
        assert.equal(chosen(event, { ...mains, "main/ext.sha256": ext, ...queues }), fromQueue + write);
      }
      // The commits alone never stand for a snapshot.
      assert.equal(chosen(event, { "queue-reach.commits": `${near}\n` }), `0${write}`);
      // A run attempted again takes none of the queue's (its step starts no `take`) and leaves none; main's still stands.
      assert.equal(chosen(event, mains, { GITHUB_RUN_ATTEMPT: "2" }), fromMain);
      assert.equal(chosen(event, {}, { GITHUB_RUN_ATTEMPT: "2" }), "0");
    }
    // A run by hand tests everything, whatever snapshot is there; only main's hosted one writes main's.
    const hand = (more: Record<string, string>) => chosen("workflow_dispatch", { ...mains, ...queues }, more);
    assert.equal(hand({ GITHUB_REF: "refs/heads/main" }), "0 --write-reach /out.json");
    assert.equal(hand({}), "0");
    assert.equal(hand({ GITHUB_REF: "refs/heads/main", RUNNER_ENVIRONMENT: "self-hosted" }), "0");

    // The name says all it was made with: one part changed alone, and it is another.
    mkdirSync(bin);
    const parts: Record<string, string> = { uname: "arm64", sw_vers: "27.0", plutil: "27A1", xcrun: "26A1", node: "v24", runner: "r1" };
    const stub = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
    const step = (more: Record<string, string> = {}, change: Record<string, string> = {}, fails = "", file = "scripts/station-bundle.sh") => {
      const said = { ...parts, ...change };
      const says = (part: string) => part === fails ? "exit 1" : `echo ${said[part]}`;
      for (const part of ["sw_vers", "plutil", "xcrun"]) stub(part, says(part));
      stub("xcode-select", "echo /X/Contents/Developer");
      stub("uname", `case "$*" in -s) echo Darwin ;; *) ${says("uname")} ;; esac`);
      stub("node", `case "$*" in -v) ${says("node")} ;; "scripts/native.ts key runner darwin-arm64") ${says("runner")} ;; *) exit 9 ;; esac`);
      stub("perl", `echo "$*" > ${dir}/taken`);
      stub("find", `cat ${dir}/files`);
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);
      put({ files: `${file}\0`, output: "" });
      const r = spawnSync("bash", ["-c", `${String(taking.run)}\nwait`], { cwd: root, encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir,
        GITHUB_OUTPUT: join(dir, "output"), GITHUB_EVENT_NAME: "merge_group", GITHUB_RUN_ATTEMPT: "1", REACH_PREFIX: "prefix", ...more } });
      const name = /^name=(.*)$/m.exec(readFileSync(join(dir, "output"), "utf8"))?.[1];
      return { status: r.status, name, taken: existsSync(join(dir, "taken")) ? readFileSync(join(dir, "taken"), "utf8") : "" };
    };
    const now = step();
    assert.equal(now.status, 0);
    assert.match(now.name!, /^station-host-macos-reach-darwin-arm64-[0-9a-f]{64}$/);
    assert.ok(now.taken.includes(`ci_core_reach.py take ${dir}/queue-reach.json ${now.name}\n`), now.taken);
    assert.equal(step().name, now.name);
    for (const part of Object.keys(parts)) {
      assert.notEqual(step({}, { [part]: "other" }).name, now.name, part);
      const failed = step({}, {}, part);
      assert.notEqual(failed.status, 0, `${part} cannot be read`);
      assert.equal(failed.name, undefined, part);
    }
    assert.notEqual(step({ REACH_PREFIX: "another compiler or shell" }).name, now.name);
    assert.notEqual(step({}, {}, "", "scripts/station-host-macos-cleanup.sh").name, now.name, "another fixture");
    assert.ok(step({ GITHUB_EVENT_NAME: "pull_request" }).taken);
    for (const more of [{ GITHUB_RUN_ATTEMPT: "2" }, { GITHUB_EVENT_NAME: "workflow_dispatch" }]) assert.deepEqual(step(more), { ...now, taken: "" });

    // (`deps_skipped`: the packages these depend on, tested elsewhere)
    const line = (more: object) => `${JSON.stringify({ ok: true, total: 1, passed: 1, failed: 0, deps_skipped: 105, tests: [{ name: "a", ok: true }], ...more })}\n`;
    const guard = (more: object = {}) => line({ deps_skipped: 0, filtered_out: 157, ...more });
    const kept = ({ first = line({}), guards = "", left = 60, snapshot = JSON.stringify({ format: "reach-snap-v1", verified: true, packages: [{}] }) } = {}) => {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);
      put({ "out.json": snapshot, "hm.out": first, output: "", ...guards ? { "guards.out": guards } : {} });
      bash(`reach_out=${dir}/out.json hm_out=${dir}/hm.out guards_out=${dir}/guards.out JOB_END=$(( $(date +%s) + ${left} ))\n${keeps}`, { GITHUB_OUTPUT: join(dir, "output") });
      return readFileSync(join(dir, "output"), "utf8").trim();
    };
    assert.equal(kept(), "keep_reach=true");
    assert.equal(kept({ guards: guard() }), "keep_reach=true");
    for (const no of [{ snapshot: "" }, { snapshot: "{}" }, { left: 3 }, { first: line({ isolated_reruns: 1 }) }, { first: line({ filtered_out: 1 }) },
      { guards: guard({ isolated_reruns: 1 }) }, { guards: line({ deps_skipped: 0 }) }]) assert.equal(kept(no), "keep_reach=false", JSON.stringify(no));
  } finally {
    for (const d of [dir, bin]) rmSync(d, { recursive: true, force: true });
  }
});

test("pipeline: station-host-macos guards external fixtures and static source scanners before --affected-from", () => {
  const job = docs[".github/workflows/pipeline.yml"]!.jobs!["station-host-macos"]!;
  const testStep = job.steps!.find((s) => s.name === "Run macOS non-sessions host unit tests")!;
  const budgetStep = job.steps!.find((s) => s.name === "Check station-host-macos reach save budget (main / workflow_dispatch)")!;
  const keyStep = job.steps!.find((s) => s.name === "Resolve host compiler and reach key")!;
  const run = String(testStep.run ?? "");
  const budget = String(budgetStep.run ?? "");
  const keyRun = String(keyStep.run ?? "");
  assert.match(keyRun, /shell_key=\$\(node scripts\/native\.ts key shell-apple-station darwin-arm64\)/);
  assert.match(keyRun, /pion-station-reach-station-host-macos-darwin-arm64-v2-\$\{toolchain_rev\}-\$\{shell_key\}\$\{pionc_sha\}/);
  assert.match(run, /^set -euo pipefail$/m, "test step fails loudly on missing find paths");
  assert.match(
    run,
    /\[ -s "\$reach_in" \] && \[ -s "\$ext_in" \] && \[ "\$\(cat "\$ext_in"\)" = "\$ext_now" \]/,
    "affected-from requires both reach.json and matching ext.sha256",
  );
  assert.match(run, /reach_args\+=\(--affected-from "\$reach_in"\)\n\s+use_aff=1/, "use_aff is set only with matching ext.sha256");
  assert.match(budget, /if \[ ! -s "\$reach_out" \] \|\| \[ ! -s "\$ext_out" \]; then/, "reach save requires ext.sha256");
  assert.match(budget, /mv "\$ext_out" "\$reach_dir\/ext\.sha256"/, "reach save persists ext.sha256 beside reach.json");
  assert.match(run, /if \[ "\$use_aff" -eq 1 \]; then[\s\S]*required = \{"host_plugins"\}[\s\S]*required\.issubset\(names\)/, "skipped=0 bypass requires host_plugins");
  assert.doesNotMatch(run, /each periodic step has one caller in the station, so none runs twice/, "host_upkeep patrol guard moved to host_static_guards");
  assert.doesNotMatch(run, /parity\(storage-classes\): every top-level name Pion station joins onto <data> is registered in STORAGE_MANIFEST/, "host_upkeep storage-manifest guard moved to host_static_guards");
  assert.doesNotMatch(run, /station-host-macos-guards-upkeep\.out/, "macOS no longer runs separate host_upkeep guard pass");
  assert.match(run, /if \[ "\$run_guards" -eq 1 \]; then[\s\S]*connect \(1\): the runtime listens on nothing: no listener in host_plugins, no import of one in a connect's module/);
  assert.match(run, /assert d\.get\("ok"\) is True and d\.get\("total", 0\) >= 1/, "host_plugins guard fails closed if fewer than 1 test runs");
  const pyMatch = run.match(/if python3 - "\$hm_out" <<'PY'\n([\s\S]*?)\nPY/);
  assert.ok(pyMatch, "embedded host_plugins guard bypass python script");
  const runGuardCheck = (summary: unknown) => {
    const tmp = mkdtempSync(join(tmpdir(), "hm-guard-"));
    try {
      const file = join(tmp, "hm.out");
      writeFileSync(file, `${JSON.stringify(summary)}\n`);
      return spawnSync("python3", ["-c", pyMatch[1]!, file], { encoding: "utf8" });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };
  const basePkgs = [
    { package: "host_native", candidates: 16, selected: 0, skipped: 16 },
    { package: "host_runtime", candidates: 26, selected: 0, skipped: 26 },
    { package: "host_http", candidates: 19, selected: 0, skipped: 19 },
    { package: "host_upkeep", candidates: 1381, selected: 1381, skipped: 0 },
    { package: "host_plugins", candidates: 157, selected: 157, skipped: 0 },
    { package: "host_static_guards", candidates: 29, selected: 0, skipped: 29 },
  ];
  assert.equal(runGuardCheck({ ok: true, total: 1538, selection: { mode: "affected", packages: basePkgs } }).status, 0, "untouched non-guard packages skipped => bypass guards");
  assert.equal(runGuardCheck({ ok: true, total: 1381, selection: { mode: "affected", packages: basePkgs.map((p) => (p.package === "host_upkeep" ? { ...p, selected: 1224, skipped: 157 } : p)) } }).status, 0, "host_upkeep skipped > 0 => bypass guards (static guards live in host_static_guards)");
  assert.equal(runGuardCheck({ ok: true, total: 1537, selection: { mode: "affected", packages: basePkgs.map((p) => (p.package === "host_plugins" ? { ...p, selected: 156, skipped: 1 } : p)) } }).status, 1, "host_plugins skipped > 0 => fail closed");
  assert.equal(runGuardCheck({ ok: true, total: 1381, selection: { mode: "affected", packages: basePkgs.filter((p) => p.package !== "host_plugins") } }).status, 1, "missing host_plugins => fail closed");
  assert.equal(runGuardCheck({ ok: true, total: 1539, selection: { mode: "affected", packages: basePkgs } }).status, 1, "total mismatch => fail closed");
  assert.equal(runGuardCheck({ ok: true, total: 1538, selection: { mode: "all", packages: basePkgs } }).status, 1, "non-affected mode => fail closed");
  assert.equal(runGuardCheck({ ok: false, total: 1538, selection: { mode: "affected", packages: basePkgs } }).status, 1, "ok=false => fail closed");
  assert.equal(runGuardCheck({ ok: true, total: 1381, selection: { mode: "affected", packages: basePkgs.map((p) => (p.package === "host_plugins" ? { ...p, candidates: 0, selected: 0, skipped: 0 } : p)) } }).status, 1, "zero-candidate guard package => fail closed");
  assert.equal(runGuardCheck({ ok: true, total: 1695, selection: { mode: "affected", packages: [...basePkgs, { package: "host_plugins", candidates: 157, selected: 157, skipped: 0 }] } }).status, 1, "duplicate guard package => fail closed");
  const macTestCmds = run.split("\n").filter((l) => /pionc test /.test(l));
  assert.equal(macTestCmds.length, 2, "expected main and host_plugins guard pionc commands");
  for (const line of macTestCmds) {
    assert.match(line, /\bPION_NO_PROVENANCE=1 pionc test /, `inline PION_NO_PROVENANCE=1 on: ${line.trim()}`);
  }
  assert.doesNotMatch(run, /export PION_NO_PROVENANCE/);
  const macSessionsStep = docs[".github/workflows/pipeline.yml"]!.jobs!["station-host-macos-sessions"]!.steps!.find((s) => s.name === "Run macOS host_sessions unit tests")!;
  const macSessionsGuards = readFileSync(new URL("../scripts/host-sessions-guards.sh", import.meta.url), "utf8");
  assert.match(String(macSessionsStep.run ?? ""), /^\s*bash scripts\/host-sessions-guards\.sh /m);
  const macSessionsRun = `${String(macSessionsStep.run ?? "")}\n${macSessionsGuards}`;
  const macSessCmds = macSessionsRun.split("\n").filter((l) => /pionc test /.test(l));
  assert.equal(macSessCmds.length, 2, "expected host_sessions and darwin guard pionc commands");
  for (const line of macSessCmds) {
    assert.match(line, /\bPION_NO_PROVENANCE=1 pionc test /, `inline PION_NO_PROVENANCE=1 on: ${line.trim()}`);
  }
  assert.doesNotMatch(macSessionsRun, /export PION_NO_PROVENANCE/);
});

test("put-*: each waits for its own part's chain alone, never for another part's", () => {
  assert.doesNotMatch(pipeline, /^  put:\n/m, "no one put for every part");
  assert.deepEqual([...pipeline.matchAll(/^  (put-[\w-]+):\n/gm)].map((m) => m[1]).sort(), Object.keys(PUTS).sort());
  for (const [name, p] of Object.entries(PUTS)) {
    const needs = needsOf(jobBlock(pipeline, name));
    assert.deepEqual(needs.sort(), [...COMMON, ...p.chain].sort(), `${name}'s needs`);
    for (const other of PART_JOBS.filter((j) => !p.chain.includes(j))) {
      assert.ok(!needs.includes(other), `${name} waits for ${other}, another part's`);
    }
  }
});

test("put-*: a part whose own chain succeeded is put though another part is still running, failed or was cut", () => {
  for (const name of Object.keys(PUTS)) {
    // the others' results are not in its needs at all: what they do (running, failed, cancelled) cannot reach it
    assert.equal(evalJob(name, {}), true, `${name}: its chain succeeded`);
    // an API or static not planned is no reason to wait
    assert.equal(evalJob(name, { api: "skipped", static: "skipped", "monoid-api": "skipped" }), true, `${name}: api, static skipped`);
  }
});

test("put-*: its part failed, cut or not built, its API not out, a branch or a cancelled run: not put", () => {
  for (const [name, p] of Object.entries(PUTS)) {
    for (const part of p.parts) for (const r of ["failure", "cancelled", "skipped"]) assert.equal(evalJob(name, { [part]: r }), false, `${name}: ${part} ${r}`);
    assert.equal(evalJob(name, { api: "failure" }), false, `${name}: api failed`);
    assert.equal(evalJob(name, { static: "cancelled" }), false, `${name}: static cut`);
    assert.equal(evalJob(name, { plan: "failure" }), false, `${name}: plan failed`);
    assert.equal(evalJob(name, {}, { ref: "refs/heads/feature" }), false, `${name}: a branch`);
    assert.equal(evalJob(name, {}, { cancelled: true }), false, `${name}: run cancelled`);
  }
});

test("put-*: one definition, told its part; what it downloads is its part's alone, and it drops nothing", () => {
  const steps = [...pipeline.matchAll(/^  (put-[\w-]+):\n[\s\S]*?^    steps: (&put-steps|\*put-steps)$/gm)].map((m) => [m[1], m[2]]);
  assert.deepEqual(steps.map(([n]) => n).sort(), Object.keys(PUTS).sort(), "every put-* takes put-steps");
  assert.equal(steps.filter(([, s]) => s === "&put-steps").length, 1, "defined once");
  // the run artifacts the part jobs upload, and which put-* takes each
  const artifacts: Record<string, string> = {
    "release-desktop-win-SHA": "put-win", "release-desktop-win-arm64-SHA": "put-win-arm64",
  };
  const uploads = [...pipeline.matchAll(/uses: actions\/upload-artifact@(\S+)\n\s+with: \{ name: "((?:release|deltas)-[^"]+)"/g)];
  const names = uploads.map(([, version, name]) => {
    assert.equal(version, "v7", `${name} must use actions/upload-artifact@v7`);
    return name!.replace("${{ github.sha }}", "SHA");
  });
  assert.deepEqual(names.sort(), Object.keys(artifacts).sort());
  assert.doesNotMatch(pipeline, /^  deltas-(?:android|desktop(?:-win(?:-arm64)?)?):|&deltas-steps/m);
  assert.match(pipeline, /^  deltas-web:/m);
  for (const name of Object.keys(PUTS)) {
    const block = jobBlock(pipeline, name);
    const sha = (v: string) => v.replace("${{ github.sha }}", "SHA").replace(/^''$/, "");
    assert.doesNotMatch(block, /DELTAS:|env\.DELTAS/);
    const release = sha(block.match(/^      RELEASES: (.+)$/m)![1]!);
    assert.equal(release, Object.keys(artifacts).find((key) => artifacts[key] === name) ?? "");
    const hand = block.match(/^      HANDED: (.+)$/m)![1]!;
    for (const [other, p] of Object.entries(PUTS)) {
      if (other !== name) for (const j of p.chain) assert.ok(!hand.includes(`needs.${j}.`), `${name} unhands ${j}'s`);
    }
    // a `--failed` rerun after monoid-api failed reruns this put with the builds' old hand keys: nothing of theirs dropped
    assert.doesNotMatch(block, /release-put\.sh --drop|DROP:/, `${name} drops a handover`);
  }
  const putSteps = jobBlock(pipeline, "put-android");
  // its release artifact by exact name: one missing fails the put (a pattern matching none passed, its feed left as it was)
  assert.match(putSteps, /uses: actions\/download-artifact@v8\n\s+with: \{ name: "\$\{\{ env\.RELEASES \}\}", path:/);
  assert.doesNotMatch(putSteps, /env\.PART == 'station'/, "station delta merge moved to beta-station.yml");
  // (without the list release-put.sh deletes the staged copies it took back, inline)
  assert.match(putSteps, /run: STILLFAIL_STAGED_LIST="\$RUNNER_TEMP\/staged-keys" sh scripts\/release-put\.sh "\$RUNNER_TEMP\/release"\n/);
});

function clientDeltaSteps() {
  const steps = stepsOf(jobBlock(pipeline, "put-android"));
  const index = steps.findIndex((step) => step.startsWith("      - id: deltas\n"));
  assert.ok(index > 0);
  const [make, put, release] = steps.slice(index, index + 3);
  assert.ok(make && put && release);
  assert.match(put, /^      - id: put-deltas\n/);
  assert.match(release, /^      - id: put-release\n[\s\S]*STILLFAIL_STAGED_LIST=/);
  return { make, put };
}

test("put-*: build deltas without credentials and upload all files before replacing the feed", () => {
  const { make, put } = clientDeltaSteps();
  for (const step of [make, put]) assert.match(step, /^        continue-on-error: true$/m);
  assert.doesNotMatch(make, /CLOUDFLARE_API_TOKEN|secrets\.|^        env:/m);
  assert.match(make, /node scripts\/release-deltas\.ts "\$RUNNER_TEMP\/release" --into "\$RUNNER_TEMP\/deltas" --deadline 150$/m);
  assert.equal(stepIfOf(put), "steps.deltas.outcome == 'success'");
  assert.match(put, /^        env:\n          CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.CLOUDFLARE_API_TOKEN \}\}\n        run:/m);
  assert.doesNotMatch(put, /MONOID_CLOUDFLARE_API_TOKEN/);
  assert.match(put, /sh scripts\/release-put\.sh --files "\$RUNNER_TEMP\/deltas"[\s\S]*cp -a "\$RUNNER_TEMP\/deltas\/\." "\$RUNNER_TEMP\/release\/"/);
});

for (const mode of ["success", "make-fails", "upload-fails", "missing", "empty"]) {
  test("put-*: inline deltas, " + mode, (t) => {
    const { make, put } = clientDeltaSteps();
    const dir = mkdtempSync(join(tmpdir(), "client-deltas-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "scripts"));
    mkdirSync(join(dir, "release"));
    const feed = join(dir, "release", "feed.json");
    writeFileSync(feed, "original");
    // Leave a complete-looking feed even on failure to detect a premature copy.
    writeFileSync(join(dir, "node"), `#!/bin/sh
set -eu
[ "$MODE" != missing ] || exit 0
mkdir "$4"
[ "$MODE" != empty ] || exit 0
echo patch > "$4/app.delta"
printf amended > "$4/feed.json"
[ "$MODE" != make-fails ] || exit 11
`, { mode: 0o755 });
    writeFileSync(join(dir, "scripts/release-put.sh"), `set -eu
touch attempted
[ "$1" = --files ]
[ "$MODE" != upload-fails ] || exit 12
if [ -f "$2/app.delta" ]; then mv "$2/app.delta" uploaded; fi
`);
    const run = (step: string) => {
      const script = step.match(/^        run: \|\n((?: {10}.*\n?)+)/m)![1]!.replace(/^ {10}/gm, "");
      const result = spawnSync("bash", ["-e", "-c", script], {
        cwd: dir, env: { PATH: dir + ":" + process.env.PATH, RUNNER_TEMP: dir, MODE: mode }, encoding: "utf8",
      });
      assert.ifError(result.error);
      assert.equal(result.status, step === make ? (mode === "make-fails" ? 11 : 0) : (mode === "upload-fails" ? 12 : 0), result.stderr);
      return result.status === 0 ? "success" : "failure";
    };
    const outcome = run(make);
    assert.equal(readFileSync(feed, "utf8"), "original");
    if (stepRuns(stepIfOf(put), {}, { "deltas.outcome": outcome })) run(put);
    assert.equal(existsSync(join(dir, "attempted")), mode !== "make-fails" && mode !== "missing");
    assert.equal(existsSync(join(dir, "uploaded")), mode === "success");
    assert.deepEqual(readdirSync(join(dir, "release")), ["feed.json"]);
    assert.equal(readFileSync(feed, "utf8"), mode === "success" ? "amended" : "original");
  });
}

// A rerun of the run's failed jobs, as GitHub does it: each job that failed or was cancelled, and every job that needs
// one of them, runs again; the rest keep their results and outputs (a build's hand key among them).
test("put-*: a `--failed` rerun after monoid-api failed finds every handover its put unhands", () => {
  const bucket = new Set<string>();
  const hands: Record<string, string> = { android: "hand-a", desktop: "hand-d", "desktop-build": "hand-b" };
  for (const k of Object.values(hands)) bucket.add(k);
  const attempt = (results: Record<string, string>) => {
    for (const [name, p] of Object.entries(PUTS)) {
      if (!evalJob(name, results)) continue;
      const block = jobBlock(pipeline, name);
      const unhand = [...block.match(/^      HANDED: (.+)$/m)![1]!.matchAll(/needs\.([\w-]+)\.outputs\.hand/g)].map((m) => hands[m[1]!]!);
      for (const k of unhand) assert.ok(bucket.has(k), `${name}: ${k} gone on this attempt (--unhand exits 1)`);
      if (/release-put\.sh --drop/.test(block)) for (const k of unhand) bucket.delete(k);
      void p;
    }
  };
  attempt({ "monoid-api": "failure" }); // the puts do not look at monoid-api's result: they go out
  attempt({}); // monoid-api rerun green; every put needs it, so each runs again with the builds' old keys
});

test("put-*: a feed never goes backward between rounds: put through the look that refuses an older build, every put-* is inside main's one serialized concurrency group", () => {
  assert.match(pipeline, /^concurrency:\n  group: \$\{\{ github\.event_name == 'pull_request' && format\('pipeline-pr-\{0\}', github\.event\.pull_request\.number\) \|\| \(github\.event_name == 'merge_group' && format\('pipeline-mq-\{0\}', github\.ref\) \|\| format\('pipeline-\{0\}', github\.ref\)\) \}\}\n  cancel-in-progress: \$\{\{ github\.ref != 'refs\/heads\/main' \}\}\n/m,
    "main's runs wait for the one going on, never cancel it");
  for (const name of Object.keys(PUTS)) assert.doesNotMatch(jobBlock(pipeline, name), /^    concurrency:/m, `${name} takes no group of its own`);
  assert.doesNotMatch(after, /release-put\.sh|^  put/m, "no put after the run, outside its group");
  assert.match(jobBlock(pipeline, "put-android"), /sh scripts\/release-put\.sh "\$RUNNER_TEMP\/release"/, "put-steps' feed through the put that refuses an older build");
});

test("done: deployed/beta moves only once every part the plan said to release is out", () => {
  const none = { check_mac: "false", station_tests: "false", tui: "false", station: "false", android_beta: "false", mac_beta: "false", win_beta: "false" };
  const all = { ...none, station: "true", android_beta: "true", mac_beta: "true", win_beta: "true" };
  assert.equal(evalJob("done", {}, { outputs: all }), true, "everything out");
  for (const [name, p] of Object.entries(PUTS)) {
    for (const r of ["failure", "cancelled", "skipped"]) assert.equal(evalJob("done", { [name]: r }, { outputs: all }), false, `${p.planned} planned, ${name} ${r}`);
    // a part the plan left alone: neither it nor its put ran
    const others = Object.entries(PUTS).filter(([, q]) => q.planned === p.planned);
    const skipped = Object.fromEntries(others.flatMap(([n, q]) => [...q.chain, n]).map((j) => [j, "skipped"]));
    assert.equal(evalJob("done", skipped, { outputs: { ...all, [p.planned]: "false" } }), true, `${p.planned} not planned`);
  }
  // Windows means both: one architecture out, the other failed, holds the tag
  assert.equal(evalJob("done", { "desktop-win-arm64": "failure", "put-win-arm64": "skipped" }, { outputs: all }), false, "only x64 out");
  assert.equal(evalJob("done", { "desktop-win": "failure", "put-win": "skipped" }, { outputs: all }), false, "only ARM64 out");
  // the reviewer's case: Windows planned, its updater failed, both builds and the put skipped, planned-out skipped too
  assert.equal(evalJob("done", { "desktop-win": "skipped", "desktop-win-arm64": "skipped", "put-win": "skipped", "put-win-arm64": "skipped" }, { outputs: { ...none, win_beta: "true" } }), false,
    "a planned Windows release skipped behind its updater holds the tag");
});

test("only main builds the changelog, and every put requires it", () => {
  assert.equal(evalJob("changelog-build", {}), true);
  assert.equal(evalJob("changelog-build", {}, { ref: "refs/heads/feature" }), false);
  assert.equal(evalStationJob("changelog-build", {}, { outputs: { station: "false" } }), false);
  assert.equal(evalStationJob("changelog-build", {}, { outputs: { station: "true" } }), true);
  const none = Object.fromEntries(Object.keys(PUTS).map((n) => [n, "skipped"]));
  for (const result of ["failure", "cancelled", "skipped"]) {
    const failed = { "changelog-build": result };
    for (const job of [...Object.keys(PUTS), "done"]) assert.equal(evalJob(job, failed), false, job);
    assert.equal(evalJob("changelog", { ...none, ...failed }), false);
    assert.equal(evalStationJob("put-station", failed), false);
  }
});

test("changelog follows the client puts: runs only when no client put ran", () => {
  const none = Object.fromEntries(Object.keys(PUTS).map((n) => [n, "skipped"]));
  assert.equal(evalJob("changelog", none), true, "nothing released: the changelog alone");
  for (const name of Object.keys(PUTS)) assert.equal(evalJob("changelog", { ...none, [name]: "success" }), false, `${name} put it`);
});

test("the clients wait for no native build, and check-linux for its own", () => {
  const outputs = { android_beta: "true", web_beta: "true", static: "true", bundle: "true", check_linux: "true" };
  // (what the web and Android take is made of Rust: prebuilt, fetched)
  for (const job of ["android", "app-web", "static", "bundle"]) {
    assert.deepEqual(needsOf(jobBlock(pipeline, job)).filter((n) => n.startsWith("natives")), [], job);
    assert.equal(evalJob(job, {}, { outputs, ref: job === "bundle" ? "refs/pull/42/merge" : "refs/heads/main" }), true, job);
  }
  for (const build of ["natives-build-linux", "natives-readers-linux"]) {
    const opts = { outputs, ref: "refs/pull/42/merge" };
    assert.ok(needsOf(jobBlock(pipeline, "check-linux")).includes(build));
    assert.equal(evalJob("check-linux", { [build]: "skipped" }, opts), true);
    for (const result of ["failure", "cancelled"]) assert.equal(evalJob("check-linux", { [build]: result }, opts), false, result);
  }
});

test("jobs independent of Wasm restore only their platform's receipts", () => {
  for (const job of ["check-base", "check-station", "check-station-pr", "check-side-core", "station-host-sessions",
    "ui-windows", "station-win-arm64"]) {
    const target = job === "ui-windows" ? "win32-x64" : job.startsWith("station-win") ? "win32-arm64" : "linux-x64";
    const expected = job === "station-host-sessions"
      ? `with: { targets: ${target}, exclude-parts: 'pion-reader,station-pion', manifests:`
      : `with: { targets: ${target}, manifests:`;
    assert.ok(jobBlock(pipeline, job).includes(expected), job);
  }
});

test("natives-readers-linux runs when planned and station-host-sessions skips reader receipts", () => {
  const readerMatrix = '{"include":[{"target":"linux-x64","parts":"station-pion:linux-x64"}]}';
  for (const opts of [pr, queue]) {
    const withReaders = { ...opts, outputs: { linux_host_readers_matrix: readerMatrix } };
    assert.equal(evalJob("natives-readers-linux", {}, withReaders), true);
    assert.equal(evalJob("natives-readers-linux", { plan: "failure" }, withReaders), false);
    assert.equal(
      evalJob("natives-readers-linux", {}, { ...opts, outputs: { linux_host_readers_matrix: '{"include":[]}' } }),
      false,
    );
  }

  const jobs = docs[".github/workflows/pipeline.yml"]!.jobs!;
  assert.deepEqual(needsOf(jobBlock(pipeline, "station-host-sessions")), ["plan", "natives-build-linux"]);
  const sessionsNatives = jobs["station-host-sessions"]!.steps!.find((step) => step.uses === "./.github/actions/natives")!;
  assert.equal(sessionsNatives.with?.targets, "linux-x64");
  assert.equal(sessionsNatives.with?.["exclude-parts"], "pion-reader,station-pion");
  for (const [buildResult, want] of [["success", "natives-linux-x64 natives-win32-x64"], ["skipped", ""]] as const) {
    const val: unknown = evaluate(String(sessionsNatives.with?.manifests), {
      lookup: (p: string) => p === "needs.natives-build-linux.result" ? buildResult : p === "needs.plan.outputs.branch_manifests" ? "natives-linux-x64 natives-win32-x64" : "",
      cancelled: false,
      needs: [],
    }).value;
    assert.equal(val, want, `station-host-sessions manifests when natives-build-linux=${buildResult}`);
  }

  // GitHub Actions compiles any `run:` containing `${{ ... }}` into `format(...)`, capped at 21,000 chars.
  const planNatives = jobs.plan!.steps!.find((step) => step.id === "natives")!;
  const run = String(planNatives.run ?? "");
  const parts = run.split(/(\$\{\{.*?\}\})/s);
  const exprArgs: string[] = [];
  const fmt = parts.map((p) => {
    if (p.startsWith("${{")) {
      exprArgs.push(p.slice(3, -2).trim());
      return `{${exprArgs.length - 1}}`;
    }
    return p.replaceAll("'", "''").replaceAll("{", "{{").replaceAll("}", "}}");
  }).join("");
  const exprLen = `format('${fmt}', ${exprArgs.join(", ")})`.length;
  assert.ok(exprLen < 21000, `plan natives run expression length ${exprLen} >= 21000`);
});

// Betas go out every half hour: nothing after the marker releases nothing, and a round that failed left its marker, so
// the next one plans the same range (more, when main moved) and releases it.
test("a half-hourly run releases what is after its marker, and nothing when all is out", () => {
  assert.match(pipeline, /^on:\n  schedule:\n    - cron: '\*\/30 \* \* \* \*'\n  pull_request:/m);
  const dir = mkdtempSync(join(tmpdir(), "half-hour-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=lin", "-c", "user.email=lin@example.com", ...args], {
    cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
  try {
    git("init", "-q", "-b", "main");
    mkdirSync(join(dir, "scripts"));
    const shas = ["one", "two", "three"].map((name) => {
      writeFileSync(join(dir, `${name}.txt`), name);
      git("add", "."); git("commit", "-q", "-m", name);
      return git("rev-parse", "HEAD");
    });
    const [released, failed, head] = shas as [string, string, string];
    // The marker as it is, and the plan showing what it was given.
    writeFileSync(join(dir, "scripts/deployed-marker.py"), 'import os; print(os.environ["MARKER"])\n');
    writeFileSync(join(dir, "scripts/plan.sh"), 'echo "range=$range"; echo "files=$(tr "\\n" " ")"\n');
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin/gh"), `#!/bin/sh
# (runs 1x: cut before their plan ended; 2x: only asked for another's jobs again; 7x: planned, then failed)
case $2 in *"head_sha=$GITHUB_SHA&"*) echo "$LEFT" ;; */runs/1?/jobs*) ;; */runs/2?/jobs*) printf 'plan\\nmake-up\\n' ;; */runs/7?/jobs*) echo plan ;; *) exit 1 ;; esac
`, { mode: 0o755 });
    for (const [workflow, name] of [[pipeline, "pipeline"], [betaStation, "beta-station"]] as const) {
      const script = jobBlock(workflow, "plan").match(/      - id: plan\n[\s\S]*?        run: \|\n((?:          .*\n|\n)+)/)![1]!
        .replace(/^ {10}/gm, "").replaceAll("${{ github.event.merge_group.base_sha }}", "");
      const planned = (marker: string, sha: string, event = "schedule", left = "") => {
        const output = join(dir, "output");
        writeFileSync(output, "");
        execFileSync("bash", ["-euo", "pipefail", "-c", script], {
          cwd: dir, encoding: "utf8",
          env: { PATH: `${dir}/bin:${process.env.PATH}`, HOME: dir, MARKER: marker, LEFT: left, GITHUB_REPOSITORY: "AFK-surf/monoid", RUNNER_TEMP: dir, GITHUB_OUTPUT: output, GITHUB_ENV: join(dir, "env"),
            GITHUB_SHA: sha, GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: event },
        });
        return readFileSync(output, "utf8");
      };
      // A round failed at `failed`: the next, at a newer head or the same, starts from what was released.
      assert.match(planned(released, head), new RegExp(`range=${released}\\.\\.${head}\nfiles=three\\.txt two\\.txt \n`), name);
      assert.match(planned(released, failed), /files=two\.txt \n/, name);
      assert.doesNotMatch(planned(released, head), /idle=/, name);
      // All out, or a newer commit out already by hand: nothing.
      for (const marker of [head, failed]) {
        const out = planned(marker, failed);
        assert.match(out, /^files= \n/m, name);
        assert.equal(/^idle=true$/m.test(out), name === "pipeline", name);
      }
      // The same commit again after its round failed: that round's failed jobs, nothing built anew. By hand, as asked.
      if (name === "pipeline") {
        assert.match(planned(released, failed, "schedule", "77"), /^idle=true\nmake_up=77\n[\s\S]*^files= $/m);
        assert.match(planned(released, failed, "schedule", "11 21 77 78"), /^make_up=77$/m);
        // None that put anything: this round builds.
        const fresh = planned(released, failed, "schedule", "11 21");
        assert.doesNotMatch(fresh, /idle=|make_up=/);
        assert.match(fresh, /files=two\.txt \n/);
        assert.doesNotMatch(planned(released, failed, "workflow_dispatch", "77"), /idle=|make_up=/);
        assert.doesNotMatch(planned(failed, failed, "schedule", "77"), /make_up=/);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(evalJob("changelog-build", {}, { outputs: { idle: "true" } }), false);
  assert.equal(evalJob("changelog-build", {}, { outputs: {} }), true);
  assert.equal(evalJob("make-up", {}, { outputs: { idle: "true", make_up: "77" } }), true);
  assert.equal(evalJob("make-up", {}, { outputs: { idle: "true", make_up: "" } }), false);
  assert.equal(evalJob("make-up", {}, { event: "workflow_dispatch", outputs: { make_up: "77" } }), false);
});

test("native status jobs cover every build and main bypasses the join", () => {
  for (const name of ["natives", "gate", "natives-store", "done", "planned-out"]) {
    const needs = needsOf(jobBlock(pipeline, name));
    if (name !== "gate") assert.ok(!needs.includes("natives"), `${name} waits for natives`);
    for (const b of ["natives-build-linux", "natives-readers-linux", "natives-build"]) assert.ok(needs.includes(b), `${name} needs ${b}`);
  }
  for (const build of ["natives-build-linux", "natives-readers-linux", "natives-build"]) {
    const skipped = Object.fromEntries(needsOf(jobBlock(pipeline, "natives")).filter(n => n !== "plan").map(n => [n, "skipped"]));
    assert.equal(evalJob("natives", { ...skipped, [build]: "failure" }), true);
    for (const name of ["done", "planned-out"]) {
      assert.equal(evalJob(name, { [build]: "skipped" }), true, name);
      for (const result of ["failure", "cancelled"]) assert.equal(evalJob(name, { [build]: result }), false, name);
    }
  }
});

// --- beta-station.yml ------------------------------------------------------------------------------------------------
test("beta-station: serialized main concurrency group, main/dispatch only, no job-level concurrency", () => {
  assert.match(betaStation, /^name: beta-station\n/m);
  assert.match(betaStation, /^on:\n  schedule:\n    - cron: '\*\/30 \* \* \* \*'\n  workflow_dispatch:\n/m);
  assert.doesNotMatch(betaStation, /^  pull_request:|^  merge_group:/m);
  assert.match(betaStation, /^concurrency:\n  group: beta-station-\$\{\{ github\.ref \}\}\n  cancel-in-progress: false\n/m);
  assert.match(jobBlock(betaStation, "put-station"), /sh scripts\/release-put\.sh "\$RUNNER_TEMP\/release"/, "its feed through the put that refuses an older build");
  assert.doesNotMatch(jobBlock(betaStation, "put-station"), /^    concurrency:/m);
  assert.ok(jobBlock(betaStation, "plan").includes(
    "get deployed/beta-station --fallback-tag deployed/beta-station --fallback-env deployed/beta --fallback-tag deployed/beta",
  ));
});

test("beta-station: wait-natives gates station-mac when missing_mac_natives is non-empty", () => {
  assert.equal(evalStationJob("wait-natives", {}, { outputs: { station: "true", missing_mac_natives: "runner:darwin-arm64" } }), true);
  assert.equal(evalStationJob("wait-natives", {}, { outputs: { station: "true", missing_mac_natives: "", missing_other_natives: "runner:linux-x64" } }), false);
  assert.equal(evalStationJob("wait-natives", {}, { outputs: { station: "true", missing_mac_natives: "" } }), false);
  assert.equal(evalStationJob("wait-natives", {}, { outputs: { station: "false", missing_mac_natives: "runner:darwin-arm64" } }), false);

  assert.equal(evalStationJob("station", { "wait-natives": "success" }, { outputs: { station: "true" } }), true);
  assert.equal(evalStationJob("station", { "wait-natives": "skipped" }, { outputs: { station: "true" } }), true);
  assert.equal(evalStationJob("station", { "wait-natives": "failure" }, { outputs: { station: "true" } }), false);
  assert.equal(evalStationJob("station", { "wait-natives": "cancelled" }, { outputs: { station: "true" } }), false);
  assert.equal(evalStationJob("station", { "wait-natives": "skipped" }, { outputs: { station: "false" } }), false);
  assert.equal(evalStationJob("station", { "wait-natives": "skipped" }, { ref: "refs/heads/feature", outputs: { station: "true" } }), false);

  const planBlock = jobBlock(betaStation, "plan");
  const allowMatch = planBlock.match(/grep -E '([^']+)'/);
  assert.ok(allowMatch, "plan filters missing_natives with a positive allowlist");
  const allow = new RegExp(allowMatch[1]!);
  for (const spec of [
    "launcher:darwin-arm64", "runner:linux-arm64", "rescue:win32-x64",
    "screen:win32-arm64", "screen-linux:linux-x64", "agent-desktop:win32-x64", "helper:darwin-arm64",
    "cli:darwin-arm64", "mar:linux-x64", "pion-reader:darwin-arm64", "station-pion:darwin-arm64",
    "shell-station:linux-x64", "shell-apple-station:darwin-arm64",
  ]) {
    assert.ok(allow.test(spec), `station allowlist must accept ${spec}`);
  }
  for (const spec of [
    "shell:android-arm64", "shell:ios-arm64", "shell:ios-sim-arm64", "ghostty-vt:ios-arm64",
    "iroh-wasm:wasm32", "archive-rs:linux-x64", "shell-apple:darwin-arm64", "mesh:linux-x64",
  ]) {
    assert.ok(!allow.test(spec), `station allowlist must exclude ${spec}`);
  }

  // Execute plan's partition loop directly against empty, mac-only, other-only, and mixed inputs.
  const partitionMatch = planBlock.match(/missing_mac_natives=\n[\s\S]*?echo "missing_other_natives=\$\{missing_other_natives:-none\}"/);
  assert.ok(partitionMatch, "plan partitions missing_natives into mac and other outputs");
  const tmpOut = mkdtempSync(join(tmpdir(), "beta-plan-part-"));
  try {
    for (const [input, wantMac, wantOther] of [
      ["", "", ""],
      ["station-pion:darwin-arm64 helper:darwin-arm64", "station-pion:darwin-arm64 helper:darwin-arm64", ""],
      ["runner:linux-x64 station-pion:win32-arm64", "", "runner:linux-x64 station-pion:win32-arm64"],
      [
        "station-pion:darwin-arm64 shell-station:linux-x64 runner:win32-x64 shell-apple-station:darwin-arm64 pion-reader:linux-arm64",
        "station-pion:darwin-arm64 shell-apple-station:darwin-arm64",
        "shell-station:linux-x64 runner:win32-x64 pion-reader:linux-arm64",
      ],
    ] as const) {
      const ghOut = join(tmpOut, "out");
      writeFileSync(ghOut, "");
      execFileSync("bash", ["-euo", "pipefail", "-c", `missing_natives="$INPUT"\n${partitionMatch[0]!}`], {
        env: { ...process.env, INPUT: input, GITHUB_OUTPUT: ghOut },
      });
      const lines = Object.fromEntries(readFileSync(ghOut, "utf8").trim().split("\n").map(l => {
        const idx = l.indexOf("=");
        return [l.slice(0, idx), l.slice(idx + 1)];
      }));
      assert.deepEqual(lines, { missing_natives: input, missing_mac_natives: wantMac, missing_other_natives: wantOther });
    }
  } finally {
    rmSync(tmpOut, { recursive: true, force: true });
  }

  const waitBlock = jobBlock(betaStation, "wait-natives");
  const waitScript = readFileSync(new URL("../scripts/wait-natives.sh", import.meta.url), "utf8");
  assert.doesNotMatch(betaStation, /wait-shell\.sh/, "beta-station must not depend on scripts/wait-shell.sh");
  assert.match(waitBlock, /bash scripts\/wait-natives\.sh --deadline "\$JOB_END" --poll-interval 2 -- "\$\{missing_mac\[@\]\}"/);
  assert.match(waitScript, /workflows\/pipeline\.yml\/runs\?branch=main&event=schedule&per_page=5/);
  assert.match(waitScript, /workflows\/main-natives-linux\.yml\/runs\?branch=main&per_page=5/);
});

test("beta-station: only the Mac job uses the keychain and its handoff gates signing", () => {
  const mac = jobBlock(betaStation, "station-mac");
  const macPack = jobBlock(betaStation, "station-mac-pack");
  const merge = jobBlock(betaStation, "station");
  assert.match(mac, /runs-on: macos-26/);
  assert.match(mac, /MACOS_DEVELOPER_ID_KEYCHAIN_B64_1/);
  assert.match(mac, /KEYCHAIN_PASSWORD_AFK/);
  assert.match(mac, /release\.sh station --station-mac-sign/);
  assert.doesNotMatch(mac, /RELEASE_SIGNING_KEY|git-history\.sh|actions\/setup|pnpm|--stage|tar\.xz/);
  assert.match(macPack, /runs-on: ubuntu-24\.04/);
  assert.match(macPack, /needs: \[plan, wait-natives, station-mac\]/);
  assert.match(macPack, /release\.sh station --station-mac-pack/);
  assert.match(macPack, /STILLFAIL_HAND_EXPECT_SHA256="\$\{MAC_SIGN_DIGEST:\?/);
  assert.ok(macPack.includes("needs.station-mac.outputs.hand_sha256"));
  assert.doesNotMatch(macPack, /KEYCHAIN|RELEASE_SIGNING_KEY|git-history\.sh/);
  assert.match(merge, /runs-on: ubuntu-24\.04/);
  assert.doesNotMatch(merge, /KEYCHAIN/);
  assert.match(merge, /RELEASE_SIGNING_KEY/);
  assert.match(merge, /release\.sh station --station-merge/);
  const other = jobBlock(betaStation, "station-other");
  assert.match(other, /runs-on: ubuntu-24\.04/);
  assert.match(other, /needs: \[plan\]/);
  assert.match(other, /^    timeout-minutes: 12$/m);
  assert.match(other, /echo "JOB_END=\$\(\( \$\(date \+%s\) \+ 695 \)\)" >> "\$GITHUB_ENV"/);
  assert.match(other, /bash scripts\/wait-natives\.sh/);
  assert.match(other, /--ready-dir "\$ready_dir"/);
  assert.match(other, /--platforms "linux-x64 linux-arm64 win32-x64 win32-arm64"/);
  assert.match(other, /STILLFAIL_NATIVE_READY_DIR="\$ready_dir"/);
  assert.match(other, /STILLFAIL_MISSING_NATIVES="\$MISSING_OTHER_NATIVES"/);
  assert.match(other, /release\.sh station --station-other/);
  assert.doesNotMatch(other, /KEYCHAIN|RELEASE_SIGNING_KEY|git-history\.sh/);
  assert.equal(evalStationJob("station-other", {}, { outputs: { station: "true" } }), true);
  assert.equal(evalStationJob("station-other", {}, { outputs: { station: "false" } }), false);
  assert.equal(evalStationJob("station-other", {}, { ref: "refs/heads/feature", outputs: { station: "true" } }), false);
  assert.equal(evalStationJob("station-other", { plan: "failure" }, { outputs: { station: "true" } }), false);
  assert.match(mac, /needs: \[plan, wait-natives\]/);
  assert.doesNotMatch(merge, /actions\/(setup|natives)|pnpm/);
  assert.match(merge, /STILLFAIL_HAND_EXPECT_SHA256="\$\{digest:\?/);
  assert.match(merge, /STILLFAIL_UNSTAGE_MATCH="stillfail-station-\$p"/);
  for (const result of ["failure", "cancelled", "skipped"]) {
    assert.equal(evalStationJob("station-mac-pack", { "station-mac": result }, { outputs: { station: "true" } }), false);
  }
  for (const job of ["station-mac-pack", "station-other"]) {
    assert.ok(merge.includes("needs." + job + ".outputs.hand_sha256"));
    for (const result of ["failure", "cancelled", "skipped"]) {
      assert.equal(evalStationJob("station", { [job]: result }, { outputs: { station: "true" } }), false);
    }
  }
  for (const target of ["linux_x64", "linux_arm64", "win32_x64", "win32_arm64"]) {
    assert.ok(other.includes("steps.stage.outputs." + target + "_sha256"));
    assert.ok(merge.includes("needs.station-other.outputs." + target + "_sha256"));
  }
});

test("beta-station: put-station is independent of client jobs, ignores deltas failure/skip, and drops nothing", () => {
  const putBlock = jobBlock(betaStation, "put-station");
  assert.deepEqual(needsOf(putBlock).sort(), ["changelog-build", "deltas-station-mac", "deltas-station-other", "plan", "station"]);
  assert.equal(evalStationJob("put-station", {}), true);
  for (const delta of ["deltas-station-mac", "deltas-station-other"]) {
    for (const r of ["failure", "skipped", "cancelled"]) {
      assert.equal(evalStationJob("put-station", { [delta]: r }), true, `${delta} ${r}`);
    }
  }
  assert.equal(evalStationJob("put-station", { "deltas-station-mac": "failure", "deltas-station-other": "cancelled" }), true);
  for (const r of ["failure", "cancelled", "skipped"]) {
    assert.equal(evalStationJob("put-station", { station: r }), false, `station ${r}`);
  }
  assert.equal(evalStationJob("put-station", { plan: "failure" }), false);
  assert.equal(evalStationJob("put-station", {}, { ref: "refs/heads/feature" }), false);
  assert.equal(evalStationJob("put-station", {}, { cancelled: true }), false);

  assert.doesNotMatch(putBlock, /release-put\.sh --drop|DROP:/, "put-station drops no handover");
  assert.match(putBlock, /DELTAS: deltas-station-\*-\$\{\{ github\.sha \}\}/);
  assert.match(putBlock, /node scripts\/release-deltas\.ts --merge "\$RUNNER_TEMP\/release"/);
  assert.match(putBlock, /STILLFAIL_STAGED_LIST="\$RUNNER_TEMP\/staged-keys" sh scripts\/release-put\.sh "\$RUNNER_TEMP\/release"/);
  for (const job of ["deltas-station-mac", "deltas-station-other"]) {
    assert.match(jobBlock(betaStation, job), /uses: actions\/upload-artifact@v7\n\s+with: \{ name: "deltas-\$\{\{ env\.PART \}\}-\$\{\{ github\.sha \}\}"/);
  }
});

test("beta-station: done-station moves deployed/beta-station only when station=true and put-station succeeded", () => {
  assert.equal(evalStationJob("done-station", { "wait-natives": "skipped" }, { outputs: { station: "true" } }), true);
  assert.equal(evalStationJob("done-station", { "wait-natives": "success" }, { outputs: { station: "true" } }), true);
  assert.equal(evalStationJob("done-station", { "wait-natives": "skipped" }, { outputs: { station: "false" } }), false);
  assert.equal(evalStationJob("done-station", { "wait-natives": "failure" }, { outputs: { station: "true" } }), false);
  assert.equal(evalStationJob("done-station", { "wait-natives": "cancelled" }, { outputs: { station: "true" } }), false);
  for (const r of ["failure", "cancelled", "skipped"]) {
    assert.equal(evalStationJob("done-station", { station: r }, { outputs: { station: "true" } }), false, `station ${r}`);
    assert.equal(evalStationJob("done-station", { "put-station": r }, { outputs: { station: "true" } }), false, `put-station ${r}`);
  }
  assert.equal(evalStationJob("done-station", {}, { cancelled: true, outputs: { station: "true" } }), false);
  assert.equal(evalStationJob("done-station", {}, { ref: "refs/heads/feature", outputs: { station: "true" } }), false);
});

test("beta-station checks planned releases without updating a test station", () => {
  assert.doesNotMatch(betaStation, /station-update/);

  const plannedStationBlock = jobBlock(betaStation, "planned-out-station");
  assert.match(plannedStationBlock, /^    runs-on: ubuntu-24\.04$/m);
  const plannedStationNeeds = needsOf(plannedStationBlock);
  const plannedStationScript = plannedStationBlock.match(/^      - run: \|\n((?: {10}.*\n?)+)/m)![1]!.replace(/^ {10}/gm, "");
  const runPlannedStation = (results: Record<string, string>, outputs: Record<string, string>, opts: { ref?: string; cancelled?: boolean } = {}) => {
    const all: Record<string, string> = Object.fromEntries(plannedStationNeeds.map((n) => [n, "success"]));
    Object.assign(all, results);
    const lookup = (path: string) => {
      if (path === "github.ref") return opts.ref ?? "refs/heads/main";
      const m = path.match(/^needs\.([\w-]+)\.(result|outputs\.([\w-]+))$/);
      assert.ok(m, `unmodelled ${path}`);
      return m[3] ? (m[1] === "plan" ? outputs[m[3]] ?? "false" : "") : all[m[1]!];
    };
    const ctx: Ctx = { lookup, cancelled: !!opts.cancelled, needs: plannedStationNeeds.map((n) => all[n]!) };
    if (!runs(jobIf(plannedStationBlock), ctx)) return "skipped";
    const script = plannedStationScript.replace(/\$\{\{ (.+?) \}\}/g, (_, e) => String(evaluate(e, ctx).value));
    try { execFileSync("sh", ["-c", script], { stdio: "pipe" }); return "success"; } catch { return "failure"; }
  };
  assert.equal(runPlannedStation({ "wait-natives": "skipped" }, { station: "true" }), "success");
  assert.equal(runPlannedStation({ "wait-natives": "skipped", station: "skipped" }, { station: "true" }), "failure");
  assert.equal(runPlannedStation({ "wait-natives": "skipped", station: "skipped" }, { station: "false" }), "success");
  assert.equal(runPlannedStation({ "wait-natives": "skipped", station: "failure" }, { station: "true" }), "success");
  assert.equal(runPlannedStation({ "wait-natives": "failure", station: "skipped" }, { station: "true" }), "skipped");
  assert.equal(runPlannedStation({ "wait-natives": "cancelled", station: "skipped" }, { station: "true" }), "skipped");
});

// --- pipeline-after ----------------------------------------------------------------------------------------------------
type Event = { branch?: string; repo?: string; event?: string; conclusion?: string; released?: "true" | "false" | "error"; timingError?: boolean };

assert.match(after, /^on:\n  workflow_run:\n    workflows: \[pipeline, beta-station\]\n    types: \[completed\]\n    branches: \[main\]\n/m,
  "the trigger itself is limited to main (branch filters match exactly; expressions ignore case)");

function pipelineAfter(e: Event) {
  const branch = e.branch ?? "main";
  // `branches: [main]` on the trigger: a run of any other branch, `Main` too, starts nothing.
  if (branch !== "main") return { started: false, timing: false, released: false, production: false };
  const payload: Record<string, string> = {
    "github.event.workflow_run.head_branch": branch,
    "github.event.workflow_run.head_repository.full_name": e.repo ?? "AFK-surf/monoid",
    "github.repository": "AFK-surf/monoid",
    "github.event.workflow_run.event": e.event ?? "schedule",
    "github.event.workflow_run.conclusion": e.conclusion ?? "success",
  };
  const lookup = (outs: Record<string, string>) => (path: string) => {
    if (path in payload) return payload[path];
    if (path === "needs.timing.outputs.released") return outs.released ?? "";
    throw new Error(`unmodelled ${path}`);
  };
  const timingBlock = jobBlock(after, "timing");
  assert.doesNotMatch(timingBlock, /environment:/, "timing and its released read stay outside production");
  assert.doesNotMatch(after, /^  released:\s*$/m, "released read is merged into timing instead of spawning a second runner");
  // This workflow's own run is never cancelled by a later one (cancel-in-progress: false).
  const timing = runs(jobIf(timingBlock), { cancelled: false, needs: [], lookup: lookup({}) });
  const readIf = timingBlock.match(/- id: read\n\s+if:\s*(.+)/)?.[1]?.trim();
  assert.ok(readIf, "timing has a gated id: read step");
  const released = timing && runs(readIf, { cancelled: false, needs: [], lookup: lookup({}) });
  const prune = jobBlock(after, "release-prune");
  assert.match(prune, /^    needs: timing\n/m);
  assert.match(prune, /^    environment: production\n/m);
  // timing's result and outputs as release-prune's needs see them: skipped when timing did not run, failure when
  // either the read or timing summary failed; outputs.released is set whenever the read step itself succeeded.
  const result = !timing ? "skipped" : (released && e.released === "error") || e.timingError ? "failure" : "success";
  const outs = released && e.released !== "error" ? { released: e.released ?? "true" } : {};
  const production = runs(jobIf(prune), { cancelled: false, needs: [result], lookup: lookup(outs) });
  return { started: true, timing, released, production };
}

test("pipeline-after: main's run with a release prunes it and reports its timing", () => {
  assert.deepEqual(pipelineAfter({}), { started: true, timing: true, released: true, production: true });
  assert.deepEqual(pipelineAfter({ event: "workflow_dispatch" }), { started: true, timing: true, released: true, production: true });
});

test("pipeline-after: another job failed but put succeeded: still pruned", () => {
  assert.equal(pipelineAfter({ conclusion: "failure" }).production, true);
});

test("pipeline-after: timing summary failed after released=true: still pruned", () => {
  assert.deepEqual(pipelineAfter({ released: "true", timingError: true }), { started: true, timing: true, released: true, production: true });
  assert.deepEqual(pipelineAfter({ released: "false", timingError: true }), { started: true, timing: true, released: true, production: false });
});

test("pipeline-after: nothing released: production is never entered", () => {
  assert.deepEqual(pipelineAfter({ released: "false" }), { started: true, timing: true, released: true, production: false });
});

test("pipeline-after: reading the jobs failed: red, never a green skip into or past production", () => {
  assert.equal(pipelineAfter({ released: "error" }).production, false);
  assert.match(jobBlock(after, "timing"), /released=\$\(node scripts\/ci-time\.ts "\$RUN_ID" "\$RUN_ATTEMPT" --released\)\n\s+case "\$released" in true\|false\) ;; \*\) .*exit 1 ;; esac/,
    "the read's failure or a stray answer fails the job before any output is written");
});

test("pipeline-after: a cancelled run prunes nothing but is still timed", () => {
  assert.deepEqual(pipelineAfter({ conclusion: "cancelled" }), { started: true, timing: true, released: false, production: false });
});

test("pipeline-after: a branch, a main look-alike, a fork, a pull request: nothing in production", () => {
  for (const e of [{ branch: "feature" }, { branch: "Main" }, { branch: "MAIN" }] as Event[]) {
    assert.deepEqual(pipelineAfter(e), { started: false, timing: false, released: false, production: false }, JSON.stringify(e));
  }
  assert.deepEqual(pipelineAfter({ repo: "someone/monoid" }), { started: true, timing: false, released: false, production: false });
  assert.deepEqual(pipelineAfter({ event: "pull_request" }), { started: true, timing: false, released: false, production: false });
});

test("the evaluator reads GitHub's rules: case-blind ==, implied success() over needs, contains over fromJSON", () => {
  const ctx: Ctx = { lookup: (p) => ({ "a.b": "Main", "n.r": "skipped" } as Record<string, string>)[p], cancelled: false, needs: ["success"] };
  assert.equal(evaluate("a.b == 'main'", ctx).value, true);
  assert.equal(evaluate(`contains(fromJSON('["success","skipped"]'), n.r)`, ctx).value, true);
  assert.equal(runs("true", { ...ctx, needs: ["failure"] }), false);
  assert.equal(runs("true", { ...ctx, needs: ["skipped"] }), false);
  assert.equal(runs("always() && true", { ...ctx, needs: ["failure"] }), true);
  assert.equal(runs("true", { ...ctx, cancelled: true }), false);
  assert.equal(runs("always() && true", { ...ctx, cancelled: true }), true);
});

// --- the Pion builders' git credentials, and the waits and budgets cut by run time -----------------------------------
const mainNatives = readFileSync(new URL("../.github/workflows/main-natives-linux.yml", import.meta.url), "utf8");
const stationMain = readFileSync(new URL("../.github/workflows/pion-station-main.yml", import.meta.url), "utf8");
const stable = readFileSync(new URL("../.github/workflows/stable.yml", import.meta.url), "utf8");

test("release markers use the workflow token on hosted runners and preserve notification steps", () => {
  for (const [workflow, job, channel, revision] of [
    [pipeline, "done", "beta", "GITHUB_SHA"],
    [betaStation, "done-station", "beta-station", "GITHUB_SHA"],
    [stable, "done", "stable", "RELEASE_REVISION"],
  ] as const) {
    assert.match(workflow, /^  deployments: read$/m);
    const plan = jobBlock(workflow, "plan");
    assert.ok(plan.includes(`scripts/deployed-marker.py get deployed/${channel} --fallback-tag deployed/${channel}`));
    assert.match(plan, /git cat-file -e/);
    const done = jobBlock(workflow, job);
    assert.match(done, /^    runs-on: ubuntu-24\.04$/m);
    assert.match(done, /^      contents: read$/m);
    assert.match(done, /^      deployments: write$/m);
    assert.doesNotMatch(done, /contents: write|git push|git tag|\/git\/refs/);
    assert.match(done, /persist-credentials: false/);
    assert.match(done, /sparse-checkout: scripts\/deployed-marker\.py/);
    for (const block of [plan, done]) assert.ok(block.includes("GH_TOKEN: ${{ github.token }}"));
    assert.ok(done.includes(`python3 scripts/deployed-marker.py set deployed/${channel} "$${revision}"`));
  }
  assert.match(jobBlock(pipeline, "done"), /if: needs\.plan\.outputs\.relay == 'true'/);
  assert.match(jobBlock(stable, "done"), /id-token: write[\s\S]*GITHUB_STEP_SUMMARY[\s\S]*Tell the clouds/);
  assert.ok(jobBlock(stable, "done").includes("RELEASE_REVISION: ${{ needs.plan.outputs.sha }}"));
});

test("workflows never hardcode a self-hosted runner", () => {
  const dir = new URL("../.github/workflows/", import.meta.url);
  for (const name of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
    const workflow = readFileSync(new URL(name, dir), "utf8");
    const lines = workflow.split("\n").map((line) => line.replace(/(?:^|\s)#.*$/, ""));
    for (const [i, line] of lines.entries()) {
      const where = name + ":" + (i + 1) + ": " + line;
      const list = /^(\s*)runs-on:\s*$/.exec(line);
      if (list) {
        for (let j = i + 1; j < lines.length; j++) {
          const item = lines[j]!;
          if (!item.trim()) continue;
          if (!item.startsWith(list[1]!) || !/^\s*-/.test(item)) break;
          assert.doesNotMatch(item, /^\s*-\s*["']?self-hosted\b["']?/, name + ":" + (j + 1) + ": " + item);
        }
      }
      if (/^\s*runs-on:.*self-hosted/.test(line)) {
        assert.match(line, /runs-on: \$\{\{.*vars\.MINI1\b.*\}\}/, where);
      } else if (/\[\s*\\?["']self-hosted\\?["']/.test(line) && !line.includes("runner.environment")) {
        // The plan writes JSON runner labels inside a shell condition.
        const guard = lines.slice(Math.max(0, i - 5), i).reverse().find((l) => l.trim());
        if (!/\bvars\.MINI1\b/.test(line)) assert.match(guard ?? "", /^\s*(?:if|elif)\b.*\bvars\.MINI1\b/, where);
      }
    }
  }
});

test("hosted releases keep the selected revision, SDK and handoffs", () => {
  for (const workflow of [pipeline, stable]) {
    const android = jobBlock(workflow, "android");
    assert.match(android, /^    runs-on: ubuntu-24\.04$/m);
    assert.match(android, /actions\/setup-android-release/);
    assert.match(android, /slot: android, seed: pion-ui-cas-host-linux-x64-v2-/);
    if (workflow === pipeline) {
      assert.match(android, /STILLFAIL_BUILD: \$\{\{ needs\.plan\.outputs\.build_number \}\}/);
      assert.match(android, /case "\$STILLFAIL_BUILD" in ''\|\*\[!0-9\]\*\|0\*\).*exit 1[\s\S]*sh \.github\/release\.sh android/);
      assert.doesNotMatch(android, /scripts\/git-history\.sh/);
    }
  }
  for (const job of ["android", "desktop-build", "station-natives-mac", "site"]) {
    const block = jobBlock(stable, job);
    assert.match(block, /ref: '\$\{\{ needs\.plan\.outputs\.sha \}\}'/);
    if (job !== "station-natives-mac") assert.match(block, /fetch-depth: 0/);
    assert.doesNotMatch(block, /actions\/setup-mac|mode: save/);
  }
  assert.match(jobBlock(stable, "station-natives-mac"), /ensure --publish-store \$MISSING/);
  assert.match(jobBlock(stable, "desktop-build"), /--hand "\$RUNNER_TEMP\/unsigned"/);
  assert.match(jobBlock(stable, "desktop"), /needs\.desktop-build\.outputs\.hand/);
  const warmer = readFileSync(new URL("../.github/workflows/macos-pion-cache.yml", import.meta.url), "utf8");
  assert.doesNotMatch(jobBlock(warmer, "check"), /vars\.MINI1/);
});

test("Android restores APK inputs by version and saves a cold build without stripped libraries, exact only with both brands", () => {
  const sdk = readFileSync(new URL("../.github/actions/setup-android-release/action.yml", import.meta.url), "utf8");
  const inputs = /key: android-apk-linux-x64-v3-\$\{\{ hashFiles\(([^)]+)\)/.exec(sdk)?.[1];
  assert.ok(inputs);
  for (const path of [
    "pion/app/android/apk.lock", "pion/app/android/apk.json", "pion/app/android/app/**",
    "pion/app/android/delta/**", "pion/app/android/host-res/**", "pion/app/pion.lock",
    "pion/app/scripts/android-pion.sh", "pion/app/scripts/platform/apk-proguard-android-optimize.txt",
    "pion/tools/apptools/packages/apk/src/build.pion", "pion/app/TOOLCHAIN", "pion/app/android/mimalloc_android.c",
  ]) assert.ok(inputs.includes(`'${path}'`), path);
  assert.match(sdk, /restore-keys: \|\s+android-apk-linux-x64-v3-\s+android-apk-linux-x64-v2-\s+android-apk-linux-x64-v1-/);

  for (const workflow of [pipeline, stable]) {
    const android = jobBlock(workflow, "android");
    assert.ok(android.includes("ANDROID_PION_SAVE_JNI: ${{ runner.temp }}/android-jni"));
    assert.ok(android.includes(workflow === pipeline
      ? 'unset CLOUDFLARE_API_TOKEN; ANDROID_PION_PREBUILT_JNI="$RUNNER_TEMP/android-jni"'
      : "ANDROID_PION_PREBUILT_JNI: ${{ runner.temp }}/android-jni"));
  }
  const steps = jobBlock(pipeline, "android").split(/^      - /m);
  const budget = steps.find(step => step.startsWith("id: budget"));
  assert.ok(budget);
  assert.match(budget, /github\.ref == 'refs\/heads\/main'/);
  const seconds = Number(/left >= (\d+) \)\); then echo "apk=true"/.exec(budget)?.[1]);
  assert.ok(seconds >= 30 && seconds <= 60);
  const clean = steps.findIndex(step => step.includes("run: rm -rf ~/.cache/stillfail-apk/strip"));
  const save = steps.findIndex(step => step.includes("actions/cache/save@") && step.includes("path: ~/.cache/stillfail-apk"));
  assert.ok(clean >= 0 && clean < save);
  for (const index of [clean, save]) {
    assert.ok(steps[index]!.startsWith("if: steps.budget.outputs.apk == 'true' && steps.sdk.outputs.apk-hit != 'true'"));
  }
  // An exact hit never saves again: a cache missing monoid's dex (its build cut or not begun) never takes the exact
  // key, but goes by run under the restore prefix, which cache-prune counts as the exact key's kind.
  assert.ok(steps[save]!.includes(
    `key: "\${{ (vars.MONOID_CI != 'on' || steps.hand.outputs.built == '1') && steps.sdk.outputs.apk-key || ` +
    `format('android-apk-linux-x64-v3-{0}-{1}', github.run_id, github.run_attempt) }}"`,
  ));
  const hand = steps.find(step => step.startsWith("name: Put its files, and build and sign monoid's"));
  assert.ok(hand);
  assert.match(hand, /if \[ "\$ms" = 0 \]; then\n\s+echo "built=1" >> "\$GITHUB_OUTPUT"/);
  assert.equal(hand.match(/built=1/g)?.length, 1);
});

test("Android releases use the image's SDK and install only missing packages", { skip: process.platform === "win32" }, (t) => {
  const sdk = readFileSync(new URL("../.github/actions/setup-android-release/action.yml", import.meta.url), "utf8");
  assert.doesNotMatch(sdk, /android-ndk-/);
  const script = sdk.split("      run: |\n")[1]!.split("\n    - id: apk")[0]!.replace(/^        /gm, "");
  const dir = mkdtempSync(join(tmpdir(), "android sdk-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = (path: string, contents = "") => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), contents, { mode: 0o755 });
  };
  for (const tool of ["java", "javac", "node", "shasum", "xz", "unzip", "zip", "keytool", "flock"]) file("bin/" + tool);
  const clang = "toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android30-clang";
  file("cmdline-tools/latest/bin/sdkmanager", `#!/bin/bash
set -eu
for pkg in "$@"; do
  echo "$pkg" >> downloads
  case "$pkg" in
    'ndk;28.2.13676358') path="ndk/28.2.13676358/${clang}" ;;
    'build-tools;36.0.0') path=build-tools/36.0.0/apksigner ;;
    'platforms;android-36') path=platforms/android-36/android.jar ;;
    *) exit 1 ;;
  esac
  mkdir -p "$(dirname "$path")"
  touch "$path" && chmod +x "$path"
done
`);
  function run(ndk: string, want: string[], home = "", latest = "") {
    file("downloads");
    file("env");
    execFileSync("bash", ["-eo", "pipefail", "-c", script], {
      cwd: dir,
      env: { PATH: join(dir, "bin") + ":/usr/bin:/bin", HOME: dir, ANDROID_HOME: dir, GITHUB_ENV: join(dir, "env"),
        ANDROID_NDK_HOME: home, ANDROID_NDK_LATEST_HOME: latest },
    });
    assert.equal(readFileSync(join(dir, "downloads"), "utf8").trim(), want.join("\n"));
    const env = readFileSync(join(dir, "env"), "utf8").split("\n");
    assert.equal(env[0], "ANDROID_NDK_HOME=" + join(dir, ndk));
    assert.ok(env.includes("STILLFAIL_BUILD_CACHE=" + join(dir, ".cache/stillfail-apk/build")));
    assert.ok(env.includes("APPTOOLS_CACHE=" + join(dir, ".cache/stillfail-apk/apptools")));
  }
  const release = readFileSync(new URL("../scripts/release.sh", import.meta.url), "utf8");
  file("scripts/release.sh", release);
  file("platforms/android-36/android.jar");
  file("build-tools/37.0.0/apksigner");
  for (const v of ["29.9", "29.10", "explicit", "latest"]) file("ndk/" + v + "/" + clang);
  file("ndk/28.2.13676358/" + clang);
  run("ndk/28.2.13676358", [], join(dir, "ndk/explicit"), join(dir, "ndk/latest"));
  rmSync(join(dir, "ndk/28.2.13676358"), { recursive: true });
  run("ndk/explicit", [], join(dir, "ndk/explicit"), join(dir, "ndk/latest"));
  run("ndk/latest", [], join(dir, "missing"), join(dir, "ndk/latest"));
  for (const v of ["explicit", "latest"]) rmSync(join(dir, "ndk", v), { recursive: true });
  file("ndk/30.0/incomplete");
  run("ndk/29.10", []);
  file("scripts/release.sh", 'apksigner="$ANDROID_HOME/build-tools/36.0.0/apksigner"');
  run("ndk/29.10", ["build-tools;36.0.0"]);
  run("ndk/29.10", []);
  file("scripts/release.sh", release);
  rmSync(join(dir, "ndk"), { recursive: true });
  run("ndk/28.2.13676358", ["ndk;28.2.13676358"]);
  rmSync(join(dir, "build-tools"), { recursive: true });
  run("ndk/28.2.13676358", ["build-tools;36.0.0"]);
});

test("Android releases require every reported signer to match the release key", () => {
  const release = readFileSync(new URL("../scripts/release.sh", import.meta.url), "utf8");
  const check = release.match(/^      want=([a-f0-9]{64})\n[\s\S]*?^      echo "\$apk: signed with .*$/m);
  assert.ok(check);
  const script = check[0];
  const classic = "Signer #1 certificate SHA-256 digest: " + check[1];
  const ranged = "  Signer (minSdkVersion=30) certificate SHA-256 digest: " + check[1] + "\r";
  const other = "0".repeat(64);
  const stamp = "Source Stamp Signer certificate SHA-256 digest: ";
  function verify(report: string, status = 0) {
    const result = spawnSync("sh", ["-eu", "-c", `
      apk=test.apk
      apksigner=signer
      signer() { printf '%s\\n' "$REPORT"; return "$STATUS"; }
      ${script}
    `], { env: { PATH: "/usr/bin:/bin", REPORT: report, STATUS: String(status) }, encoding: "utf8" });
    assert.ifError(result.error);
    return result;
  }
  assert.equal(verify(classic).status, 0);
  assert.equal(verify(ranged).status, 0);
  assert.equal(verify(classic + "\n" + ranged).status, 0);
  const scheme = "APK Signature Scheme v2 certificate SHA-256 digest: ";
  assert.equal(verify(scheme + check[1]).status, 0);
  assert.equal(verify(classic + "\nSigner #2 certificate SHA-256 digest: " + other).status, 1);
  const mixed = classic + "\n" + scheme + other;
  const rejected = verify(mixed);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /apksigner: signer/);
  assert.ok(rejected.stderr.endsWith(mixed + "\n"));
  assert.equal(verify(classic + "\n" + stamp + other).status, 0);
  assert.equal(verify(stamp + check[1]).status, 1);
  assert.equal(verify(classic, 2).status, 2);
});

const pionStation = readFileSync(new URL("../.github/workflows/pion-station.yml", import.meta.url), "utf8");
const PION_TOKEN_ENV = "PION_TOKEN: ${{ secrets.PION_TOKEN }}";
// Each step of a block running `native.ts ensure`, its own lines (a step starts at `      - `).
const ensureSteps = (block: string) => block.split(/^(?=      - )/m).filter((s) => /node scripts\/native\.ts ensure/.test(s));
const jobNames = (text: string) => [...text.matchAll(/^  ([\w-]+):\n/gm)].map((m) => m[1]!);

test("natives: every job that may build pion-reader, station-pion, launcher or cli gives its ensure PION_TOKEN", () => {
  // (a cold pion.lock checkout of the private darkskygit/precomp2 is refused anonymously with HTTP 403: run 49125458235)
  const builders: Record<string, [string, string[]]> = {
    "pipeline.yml": [pipeline, [
      "natives-build-linux", "natives-readers-linux", "natives-mac", "natives-mac-reader", "natives-mac-station-pion",
      "natives-mac-main", "station-host-macos-sessions",
    ]],
    "main-natives-linux.yml": [mainNatives, [
      "publish", "publish-readers", "publish-mac", "publish-mac-reader", "publish-mac-station-pion",
    ]],
    // (stable builds with the release's native.ts: the token reaches the builders once the release has this one)
    "stable.yml": [stable, ["station-natives-linux", "station-natives-mac"]],
  };
  // What builds none of them: Rust alone, or only fetches what a natives job published.
  const others = new Set([
    "publish-mac-station-pion-mq",
    "station-host-sessions", "station-host-macos", "station-host-macos-build",
  ]);
  // Jobs sharing an anchored step list (`steps: *…`) are checked through the job holding the anchor.
  const aliases: Record<string, string> = {
    "natives-build": "hosted-build-steps",
    "station-natives-linux-arm64": "station-natives-linux-steps", "station-natives-win": "station-natives-linux-steps",
    "station-natives-win-arm64": "station-natives-linux-steps",
  };
  for (const [file, [text, jobs]] of Object.entries(builders)) {
    for (const job of jobs) {
      const steps = ensureSteps(jobBlock(text, job));
      assert.ok(steps.length > 0, `${file} ${job} runs native.ts ensure`);
      for (const step of steps) assert.ok(step.includes(PION_TOKEN_ENV), `${file} ${job}: its ensure step's env has PION_TOKEN`);
    }
    for (const job of jobNames(text)) {
      const block = jobBlock(text, job);
      const alias = block.match(/^    steps: \*([\w-]+)$/m)?.[1];
      if (alias) {
        const holder = jobNames(text).find((j) => new RegExp(`^    steps: &${alias}$`, "m").test(jobBlock(text, j)));
        assert.ok(holder, `${file} ${job}: the anchor ${alias} is in this file`);
        if (ensureSteps(jobBlock(text, holder)).length > 0) {
          assert.equal(aliases[job], alias, `${file} ${job}: its shared steps run native.ts ensure, so are known here`);
        }
        continue;
      }
      if (ensureSteps(block).length === 0 || jobs.includes(job)) continue;
      assert.ok(others.has(job), `${file} ${job} runs native.ts ensure: list it with the Pion builders (PION_TOKEN) or as building none`);
    }
  }
  assert.match(jobBlock(pipeline, "natives-build-linux"), /^    steps: &hosted-build-steps$/m);
  assert.match(jobBlock(stable, "station-natives-linux"), /^    steps: &station-natives-linux-steps$/m);
});

test("beta-station: wait-natives and station-other wait out a cold publisher: 12 minutes, 695 s deadline, still failing fast", () => {
  const wait = jobBlock(betaStation, "wait-natives");
  const other = jobBlock(betaStation, "station-other");
  const waitScript = readFileSync(new URL("../scripts/wait-natives.sh", import.meta.url), "utf8");
  for (const [name, block] of [["wait-natives", wait], ["station-other", other]] as const) {
    assert.match(block, /^    timeout-minutes: 12$/m, name);
    assert.match(block, /echo "JOB_END=\$\(\( \$\(date \+%s\) \+ 695 \)\)" >> "\$GITHUB_ENV"/, name);
  }
  assert.ok(695 <= 12 * 60 - 5 - 10, "the deadline ends before the runner cuts the job");
  assert.match(wait, /bash scripts\/wait-natives\.sh --deadline "\$JOB_END" --poll-interval 2 -- "\$\{missing_mac\[@\]\}"/);
  assert.match(waitScript, /grace=30/);
  assert.match(waitScript, /liveness_interval=15/);
  assert.match(waitScript, /poll_interval=2/);
  assert.match(waitScript, /last_liveness=0/);
  assert.ok(waitScript.includes('if [ $(( now - t0 )) -ge "$grace" ] && [ $(( now - last_liveness )) -ge "$liveness_interval" ]; then'));
  assert.match(waitScript, /last_liveness=\$now\s+pipe_json=\$\(gh api/);
  assert.ok(waitScript.includes("sleep $(( rem < poll_interval ? rem : poll_interval ))"));
  assert.match(waitScript, /if \[ "\$pipe_active" = 0 \] && \[ "\$mn_active" = 0 \]; then/);
  const timeouts = readFileSync(new URL("../scripts/ci-timeouts.py", import.meta.url), "utf8");
  assert.match(timeouts, /^    \("beta-station\.yml", "wait-natives"\): 12,$/m);
  assert.match(timeouts, /^    \("beta-station\.yml", "station-other"\): 12,$/m);
});

test("station-host-macos-sessions drops natives-mac-reader and ensures cli:darwin-arm64 in place", () => {
  const block = jobBlock(pipeline, "station-host-macos-sessions");
  assert.deepEqual(needsOf(block), ["plan"]);
  const jobs = docs[".github/workflows/pipeline.yml"]!.jobs!;
  const job = jobs["station-host-macos-sessions"]!;
  assert.doesNotMatch(String(job.if ?? ""), /needs\.natives-mac-reader/);
  for (const opts of [pr, queue, { event: "workflow_dispatch", ref: "refs/heads/main" }]) {
    const withSessions = { ...opts, outputs: { station_host_macos_sessions: "true" } };
    for (const reader of ["failure", "cancelled"] as const) {
      assert.equal(evalJob("station-host-macos-sessions", { "natives-mac-reader": reader }, withSessions), true);
    }
  }

  // The static shell is prebuilt and the runner and CLI are fetched or built in place: no branch receipts to restore.
  assert.ok(!job.steps!.some((step) => step.uses === "./.github/actions/natives"));

  const installStep = job.steps!.find((step) => step.name === "Install native Apple station shell and host tools")!;
  const resolveStep = job.steps!.find((step) => step.name === "Resolve host compiler and reach key")!;
  const testStep = job.steps!.find((step) => step.name === "Run macOS host_sessions unit tests")!;
  const envOf = (step: { env?: Record<string, string> }) => step.env ?? {};
  assert.equal(envOf(installStep).PION_TOKEN, "${{ secrets.PION_TOKEN }}");
  assert.equal(envOf(resolveStep).PION_TOKEN, "${{ secrets.PION_TOKEN }}");
  assert.equal(envOf(testStep).GH_TOKEN, "${{ github.token }}");
  assert.equal(envOf(testStep).PION_TOKEN, "${{ secrets.PION_TOKEN }}");
  const resolveRun = String(resolveStep.run ?? "");
  const testRun = String(testStep.run ?? "");
  assert.ok(resolveRun.includes("ensure-pionc.sh --print-path"), "resolve step resolves host pionc");
  assert.ok(resolveRun.includes("PION_HOST_PIONC=$compiler"), "resolve step exports PION_HOST_PIONC");
  const authAt = testRun.indexOf("GIT_CONFIG_VALUE_0=");
  const pathAt = testRun.indexOf('export PATH="$(dirname "$compiler"):$PATH"');
  const ensureCliAt = testRun.indexOf("node scripts/native.ts ensure cli:darwin-arm64");
  const testAt = testRun.indexOf("pionc test --json --timings --package host_sessions");
  assert.ok(authAt > 0 && pathAt > authAt && ensureCliAt > pathAt && testAt > ensureCliAt,
    "cli:darwin-arm64 fallback must run after PION_TOKEN git auth and PATH setup, and before pionc test");
  const readerHeader = pipeline.slice(pipeline.indexOf("  # Build the Mac reader"), pipeline.indexOf("  natives-mac-reader:"));
  assert.doesNotMatch(readerHeader, /needs only the CLI from this job/);

  // Execute the actual Install step and cold fallback block with a stub `node` for hot, cold, and stale STILLFAIL_CLI paths.
  const tmp = mkdtempSync(join(tmpdir(), "mac-sessions-cli-"));
  try {
    const binDir = join(tmp, "bin");
    const shellDir = join(tmp, "shell");
    const cliDir = join(tmp, "cli");
    mkdirSync(binDir);
    mkdirSync(shellDir);
    mkdirSync(cliDir);
    writeFileSync(join(cliDir, "stillfail-cli"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(cliDir, "stillfail-cli"), 0o755);
    writeFileSync(join(binDir, "node"), `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "$CALL_LOG"
case "$*" in
  "scripts/native.ts fetch shell-apple-station darwin-arm64") echo "$FAKE_SHELL_DIR" ;;
  "scripts/native.ts fetch runner darwin-arm64") echo "$FAKE_SHELL_DIR" ;;
  "scripts/native.ts ensure runner:darwin-arm64") exit 0 ;;
  "scripts/native.ts path runner darwin-arm64") echo "$FAKE_SHELL_DIR" ;;
  "scripts/native.ts fetch cli darwin-arm64")
    if [ "\${FAKE_CLI_PREBUILT:-0}" = "1" ]; then echo "$FAKE_CLI_DIR"; exit 0; fi
    echo "cli darwin-arm64 not prebuilt" >&2
    exit 1
    ;;
  "scripts/native.ts ensure cli:darwin-arm64") exit 0 ;;
  "scripts/native.ts file cli darwin-arm64") echo "$FAKE_CLI_DIR/stillfail-cli" ;;
  *) echo "unexpected node call: $*" >&2; exit 2 ;;
esac
`);
    chmodSync(join(binDir, "node"), 0o755);

    const fallbackMatch = /(if \[ -z "\$\{STILLFAIL_CLI:-\}" \] \|\| \[ ! -x "\$STILLFAIL_CLI" \]; then[\s\S]*?\nfi)/.exec(testRun);
    assert.ok(fallbackMatch, "Run macOS host_sessions unit tests has STILLFAIL_CLI fallback guard");
    const fallbackScript = `${fallbackMatch[1]!}\nprintf '%s' "$STILLFAIL_CLI" > "$RESULT_FILE"\n`;

    const runCase = (name: string, prebuilt: string, presetCli?: string) => {
      const caseDir = join(tmp, name);
      mkdirSync(caseDir);
      const ghEnv = join(caseDir, "github.env");
      const callLog = join(caseDir, "calls.log");
      const resultFile = join(caseDir, "cli.out");
      const runnerTemp = join(caseDir, "tmp");
      mkdirSync(runnerTemp);
      writeFileSync(ghEnv, "");
      writeFileSync(callLog, "");
      const env = {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        RUNNER_TEMP: runnerTemp,
        GITHUB_ENV: ghEnv,
        CALL_LOG: callLog,
        RESULT_FILE: resultFile,
        FAKE_SHELL_DIR: shellDir,
        FAKE_CLI_DIR: cliDir,
        FAKE_CLI_PREBUILT: prebuilt,
      };
      const inst = spawnSync("bash", ["-euo", "pipefail", "-c", String(installStep.run ?? "")], { env, encoding: "utf8" });
      assert.equal(inst.status, 0, `${name} install failed: ${inst.stderr}`);
      const envMap: Record<string, string> = {};
      for (const l of readFileSync(ghEnv, "utf8").trim().split("\n").filter(Boolean)) {
        const i = l.indexOf("=");
        envMap[l.slice(0, i)] = l.slice(i + 1);
      }
      const fbEnv: NodeJS.ProcessEnv = { ...env };
      if (presetCli !== undefined) fbEnv.STILLFAIL_CLI = presetCli;
      else if (envMap.STILLFAIL_CLI) fbEnv.STILLFAIL_CLI = envMap.STILLFAIL_CLI;
      else delete fbEnv.STILLFAIL_CLI;
      const fb = spawnSync("bash", ["-euo", "pipefail", "-c", fallbackScript], {
        env: fbEnv,
        encoding: "utf8",
      });
      assert.equal(fb.status, 0, `${name} fallback failed: ${fb.stderr}`);
      return { envMap, calls: readFileSync(callLog, "utf8").trim().split("\n").filter(Boolean), cli: readFileSync(resultFile, "utf8") };
    };

    const hot = runCase("hot", "1");
    assert.equal(hot.envMap.STILLFAIL_CLI, join(cliDir, "stillfail-cli"));
    assert.equal(hot.cli, join(cliDir, "stillfail-cli"));
    assert.ok(!hot.calls.includes("scripts/native.ts ensure cli:darwin-arm64"), "hot path skips cli ensure");

    const cold = runCase("cold", "0");
    assert.equal(cold.envMap.STILLFAIL_CLI, undefined, "cold install leaves STILLFAIL_CLI unset");
    assert.equal(cold.cli, join(cliDir, "stillfail-cli"));
    assert.ok(cold.calls.includes("scripts/native.ts ensure cli:darwin-arm64"), "cold path runs cli ensure");
    assert.ok(cold.calls.includes("scripts/native.ts file cli darwin-arm64"), "cold path resolves cli path");

    const stale = runCase("stale", "0", join(tmp, "missing-cli"));
    assert.equal(stale.cli, join(cliDir, "stillfail-cli"));
    assert.ok(stale.calls.includes("scripts/native.ts ensure cli:darwin-arm64"), "stale STILLFAIL_CLI triggers cli ensure");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("station-host-sessions, station-host-macos, and station-host-macos-sessions prefetch host tools behind pion-cas and reach setup", () => {
  for (const name of ["station-host-sessions", "station-host-macos", "station-host-macos-sessions"] as const) {
    const block = jobBlock(pipeline, name);
    const isLinux = name === "station-host-sessions";
    const nodeIdx = block.indexOf("uses: ./.github/actions/node");
    const prefetchIdx = block.indexOf(isLinux ? "- name: Prefetch Linux host tools" : "- name: Prefetch macOS host tools");
    const casIdx = block.indexOf("id: pion-cas");
    const keyIdx = block.indexOf("- name: Resolve host compiler and reach key");
    const reachIdx = block.indexOf("id: reach-cache");
    const installIdx = block.indexOf(isLinux ? "- name: Install native Linux station shell and runner" : "- name: Install native Apple station shell and host tools");
    const testIdx = block.indexOf("id: test");
    const stopIdx = block.indexOf(isLinux ? "- name: Stop prefetched Linux host tools" : "- name: Stop prefetched macOS host tools");
    const saveIdx = block.indexOf("mode: save, slot: pipeline-");
    assert.ok(
      nodeIdx > 0 && nodeIdx < prefetchIdx && prefetchIdx < casIdx && casIdx < keyIdx && keyIdx < reachIdx && reachIdx < installIdx && installIdx < testIdx && testIdx < stopIdx && stopIdx < saveIdx,
      `${name}: prefetch lifecycle step order`,
    );
    const prefetch = block.slice(prefetchIdx, casIdx);
    const stop = block.slice(stopIdx, saveIdx);
    assert.match(prefetch, /perl -MPOSIX -e 'setsid\(\); exec @ARGV'/);
    assert.match(prefetch, /env -u GITHUB_ENV -u GITHUB_OUTPUT -u GITHUB_PATH -u GITHUB_STEP_SUMMARY/);
    assert.match(prefetch, /STILLFAIL_NATIVE_INBOX="\$prefetch_inbox"/);
    if (isLinux) {
      assert.match(prefetch, /PREFETCH_LINUX_TOOLS: \$\{\{ \(needs\.natives-build-linux\.result != 'success' \|\| needs\.plan\.outputs\.branch_manifests == ''\) && '1' \|\| '0' \}\}/);
      assert.match(stop, /if: always\(\)/);
      assert.match(stop, /\[ "\$pgid" = "\$pid" \]/);
      assert.match(stop, /kill -TERM -- "-\$pid"/);
    } else {
      assert.match(prefetch, /if: runner\.environment != 'self-hosted'/);
      assert.match(stop, /if: always\(\) && runner\.environment != 'self-hosted'/);
      assert.match(stop, /source scripts\/station-host-macos-cleanup\.sh/);
      assert.match(stop, /stop_tree "\$pid"/);
      if (name === "station-host-macos-sessions") {
        assert.match(prefetch, /wait "\$p_cli" \|\| cli_rc=\$\?/);
        assert.match(prefetch, /cli_rc_file/);
      }
    }
  }
});

test("station-host-macos-build saves its CAS with 35 s left, as its 25 s reserve and ~10 s upload need", () => {
  const build = jobBlock(pipeline, "station-host-macos-build");
  const budget = build.split(/^(?=      - )/m).find((s) => s.includes("id: cas-save-budget"));
  assert.ok(budget, "cas-save-budget step present");
  assert.match(budget, /if \[ "\$left" -ge 35 \]; then/);
  assert.match(budget, /35s needed/);
  assert.doesNotMatch(budget, /\b75\b/);
  assert.match(build, /slot: pipeline-station-host-macos-build, .*reserve: '25' \}/);
});

test("station-host-macos-build runs host_connects/tests' --terminal-hub-core and --terminal-hub-tail once, as four parts", () => {
  const build = jobBlock(pipeline, "station-host-macos-build");
  const count = (re: RegExp) => build.split("\n").filter((l) => re.test(l)).length;
  for (const flag of ["--terminal-hub-core-a", "--terminal-hub-core-b", "--read-lane", "--linux-desktop-media", "--tail-only", "--feishu-wsr", "--r2-parity"]) {
    assert.equal(count(new RegExp(`"\\$hc_bin" ${flag}( |$)`)), 1, `host_connects tests ${flag} once`);
  }
  assert.equal(count(/"\$hc_bin" --terminal-hub-(core|tail)( |$)/), 0, "the whole core or tail is not run beside its parts");
  const main = readFileSync(new URL("../pion/station-host/host_connects/tests/src/main.pion", import.meta.url), "utf8");
  assert.match(build, /\( t_lane=\$\(date \+%s\); rc_l=0; TMPDIR="\$hc_a_tmp" "\$hc_bin" --terminal-hub-core-a --without-feishu-group-r2 \|\| rc_l=\$\?; echo "station-host-macos-build: phase2 hc-a in \$\(\( \$\(date \+%s\) - t_lane \)\)s"; exit "\$rc_l" \) & p_hc_a=/);
  const fast = build.slice(build.indexOf("rc_fast=0"), build.indexOf('exit "$rc_fast"'));
  const flags = [...fast.matchAll(/TMPDIR="\$hc_lane_tmp" "\$hc_bin" (--[\w-]+) \|\| .*rc_fast=1/g)].map((m) => m[1]);
  assert.deepEqual(flags, ["--read-lane", "--linux-desktop-media", "--feishu-wsr", "--r2-parity"]);
  const moved = ["feishu_ws_reliability_e2e", "group_connect_parity_e2e", "r2_parity_e2e_all"];
  const standalone = main.slice(main.indexOf('args[1] == "--feishu-wsr"'), main.indexOf('args[1] == "--wave10b"'));
  assert.deepEqual([...standalone.matchAll(/match test_(\w+)\(w, base\)/g)].map((m) => m[1]), moved);
  assert.ok(main.includes('let on_read_lane = core_a && args.length() == 3 && args[2] == "--without-feishu-group-r2"'));
  const guarded = main.match(/  if !on_read_lane \{\n([\s\S]*?)\n  \}/)?.[1];
  assert.ok(guarded, "core A leaves the read lane cases out only when requested");
  assert.deepEqual([...guarded.matchAll(/run_e2e_step\(w, "(\w+)"/g)].map((m) => m[1]), moved);
  const b = main.slice(main.indexOf("fn run_terminal_hub_core_b("), main.indexOf("fn run_terminal_hub_tail("));
  const bCases = [...b.matchAll(/run_e2e_step\(w, "([a-z0-9_]+)"/g)].map((m) => m[1]);
  assert.deepEqual(bCases, ["comma_ws_inflight_and_surface_scope", "wave7b_cc_feishu_failover_e2e", "account_profile_e2e"]);
  for (const name of bCases) {
    // each of -b's cases is the full core's once, behind a guard -a takes
    const at = main.indexOf(`run_e2e_step(w, "${name}"`, main.indexOf("let core_a = "));
    assert.ok(at >= 0 && at < main.indexOf("fn run_terminal_hub_core_b("), `${name} in the full core`);
    assert.match(main.slice(main.lastIndexOf("\n  if ", at), at), /core_a|without_comma_ws/, `${name} left out of -a`);
  }
});

test("station-host-macos-build slims sparse checkout, prefetches host tools, skips duplicate ensure-pionc, and disables provenance on debug test bins only", () => {
  const build = jobBlock(pipeline, "station-host-macos-build");
  const anchorMatch = build.match(/(?:INPUT_SPARSE_CHECKOUT|sparse-checkout): &station-host-macos-build-paths \|\n((?: {12}.+\n)+)/);
  assert.ok(anchorMatch, "dedicated sparse-checkout anchor defined");
  const patterns = new Set(anchorMatch[1]!.trim().split("\n").map((l) => l.trim()));
  assert.match(build, /sparse-checkout: \*station-host-macos-build-paths/, "retry checkout reuses dedicated anchor");

  const inputs = JSON.parse(readFileSync(new URL("../.github/actions/pion-cas/inputs.json", import.meta.url), "utf8")).host;
  const required = [
    inputs.toolchain,
    ...inputs.sources,
    ...inputs.locks,
    "client/Cargo.toml",
    "client/Cargo.lock",
    "client/shell",
    "libs/mesh-transport/src",
    "libs/mesh-transport/Cargo.toml",
    "vendor/libadb",
    "vendor/iroh",
    "vendor/iroh-mainline-address-lookup",
    "vendor/iroh-mdns-address-lookup",
    "vendor/n0-mainline",
    "vendor/netwatch",
    "vendor/noq-udp",
    "vendor/swarm-discovery",
    "client/i18n/*.ts",
    "client/i18n/catalog/*/station*.json",
    "pion/plugin_registry",
    "pion/plugin_sdk/pion.toml",
    "pion/plugin_sdk/packages/plugin_proto",
    "pion/sched/pion.toml",
    "pion/sched/packages/sched_core",
    "pion/sched/packages/sched_plugin",
    "pion/tools/codecgen",
    "pion/runner",
    "pion/cli/scripts/pe-imports.py",
    "shared/lock.ts",
    "shared/lock-form.ts",
    "shared/pq-sig.ts",
    "shared/release-keys.ts",
    "shared/rules-runtime.ts",
    "station/assets",
    "station/test/fake",
  ].map((p: string) => p.replace(/\/\*\*(\/pion\.lock)?$/, ""));
  const covered = (path: string) => {
    for (const pat of patterns) {
      if (pat.startsWith("!")) continue;
      const root = pat.replace(/\/\*\*$/, "").replace(/^\//, "");
      if (path === root || path.startsWith(`${root}/`)) return true;
    }
    return false;
  };
  for (const req of required) {
    assert.ok(covered(req), `sparse-checkout must keep ${req}`);
  }
  for (const dropped of [
    "station/native",
    "station/side",
    "station/test/golden-corpus",
    "pion/app",
    "pion/client-core",
    "pion/launcher",
    "pion/cli/packages",
    "pion/station-test-harness",
    "client/iroh-wasm",
    "vendor/PermissionFlow",
    "vendor/serve-sim",
    "pion/plugin_sdk/examples",
    "pion/sched/vectors",
  ]) {
    assert.ok(!covered(dropped), `sparse-checkout should drop ${dropped}`);
  }

  const nodeIdx = build.indexOf("uses: ./.github/actions/node");
  const prefetchIdx = build.indexOf("- name: Prefetch macOS host tools");
  const casIdx = build.indexOf("id: pion-cas");
  const installIdx = build.indexOf("- name: Install native Apple station shell and host tools");
  const stopIdx = build.indexOf("- name: Stop prefetched macOS host tools");
  const budgetIdx = build.indexOf("id: cas-save-budget");
  assert.ok(nodeIdx > 0 && nodeIdx < prefetchIdx && prefetchIdx < casIdx && casIdx < installIdx && installIdx < stopIdx && stopIdx < budgetIdx, "prefetch lifecycle step order");

  const prefetch = build.slice(prefetchIdx, casIdx);
  assert.match(prefetch, /if: runner\.environment != 'self-hosted'/);
  assert.match(prefetch, /perl -MPOSIX -e 'setsid\(\); exec @ARGV'/);
  assert.match(prefetch, /env -u GITHUB_ENV -u GITHUB_OUTPUT -u GITHUB_PATH -u GITHUB_STEP_SUMMARY/);

  const stop = build.slice(stopIdx, budgetIdx);
  assert.match(stop, /if: always\(\) && runner\.environment != 'self-hosted'/);
  assert.match(stop, /source scripts\/station-host-macos-cleanup\.sh/);
  assert.match(stop, /stop_tree "\$pid"/);

  assert.match(build, /ensure-pionc\.sh --print-env/);
  assert.doesNotMatch(build.slice(build.indexOf("id: mq-pack")), /ensure-pionc\.sh --print-path/);
  assert.match(prefetch, /PREFETCH_TOOLCHAIN: \$\{\{ github\.ref != 'refs\/heads\/main' && '1' \|\| '0' \}\}/);
  assert.match(prefetch, /ensure-pionc\.sh --print-path/);
  const buildSh = readFileSync(new URL("../pion/station-host/scripts/build.sh", import.meta.url), "utf8");
  for (const name of ["PIONC", "PION_QBE", "PION_TOOLCHAIN_DIR", "PION_RT_DIR", "PION_PINNED_SHA", "PION_BUILD_SHA"]) {
    assert.ok(buildSh.includes(`\${${name}:-}`), `build.sh skip guard checks ${name}`);
  }
  assert.match(buildSh, /"\$\{PION_PINNED_SHA:-\}" = "\$PION_SHA"[\s\S]*"\$\{PION_BUILD_SHA:-\}" = "\$PION_SHA"/);
  assert.match(buildSh, /\[ -n "\$\{PION_PINNED_SHA:-\}" \] && \[ "\$\{PION_PINNED_SHA\}" != "\$PION_SHA" \]/);
  assert.match(buildSh, /env -u PIONC -u PION_QBE -u PION_TOOLCHAIN_DIR -u PION_RT_DIR -u PION_PINNED_SHA -u PION_BUILD_SHA/);

  const mqPack = build.slice(build.indexOf("id: mq-pack"), build.indexOf("- name: Upload merge_group station-pion artifact"));
  const debugBuilds = mqPack.split("\n").filter((l) => /pionc build pion\/station-host\//.test(l));
  assert.equal(debugBuilds.length, 6, "six debug pionc build calls in station-host-macos-build");
  for (const line of debugBuilds) {
    assert.match(line, /^\s+PION_NO_PROVENANCE=1 pionc build pion\/station-host\//, `inline PION_NO_PROVENANCE=1 on: ${line.trim()}`);
  }
  assert.doesNotMatch(mqPack, /export PION_NO_PROVENANCE/);
  assert.doesNotMatch(mqPack, /PION_NO_PROVENANCE=1.*build\.sh/);

  const macCache = readFileSync(new URL("../.github/workflows/macos-pion-cache.yml", import.meta.url), "utf8");
  const warmBuild = macCache.slice(macCache.indexOf("            macos-build)"), macCache.indexOf("          esac"));
  const warmDebugBuilds = warmBuild.split("\n").filter((l) => /pionc build pion\/station-host\//.test(l));
  assert.equal(warmDebugBuilds.length, 6, "six debug pionc build calls in macos-pion-cache.yml macos-build");
  for (const line of warmDebugBuilds) {
    assert.match(line, /^\s+PION_NO_PROVENANCE=1 pionc build pion\/station-host\//, `inline PION_NO_PROVENANCE=1 on: ${line.trim()}`);
  }
  assert.doesNotMatch(warmBuild, /export PION_NO_PROVENANCE/);
  assert.doesNotMatch(warmBuild, /PION_NO_PROVENANCE=1.*build\.sh/);
});

test("pion-station-main: station-host-sessions and station-host-upkeep run every host_upkeep suite, each once", () => {
  const sessions = jobBlock(stationMain, "station-host-sessions");
  const upkeep = jobBlock(stationMain, "station-host-upkeep");
  const gate = "needs.pion-main-unit.outputs.host_upkeep == 'true'";
  assert.ok(sessions.includes(gate) && upkeep.includes(gate), "both run under the plan's host_upkeep");
  assert.match(sessions, /^    needs: \[pion-main-unit, wait-shell\]$/m);
  assert.match(upkeep, /^    needs: \[pion-main-unit, wait-shell\]$/m);
  const suites: [string, RegExp][] = [
    ["hub_rig", /pionc build pion\/station-host\/tests\/hub_rig /],
    ["host_mesh unit", /pionc test --json --timings --package host_mesh pion\/station-host/],
    ["host_connects unit", /pionc test --json --timings --package host_connects pion\/station-host/],
    ["host_upkeep contract", /pionc build pion\/station-host\/host_upkeep\/tests\/contract /],
    ["host_upkeep integration", /node pion\/station-host\/host_upkeep\/tests\/integration\.mjs /],
    ["replica_heap_bounded", /node pion\/station-host\/host_upkeep\/tests\/replica_heap_bounded\.mjs /],
    ["vault build", /pionc build pion\/station-host\/host_vault\/tests -o "\$vault_bin"/],
    ["vault rebox", /"\$vault_bin" "\$rebox_db" rebox/],
    ["vault feature6", /"\$vault_bin" "\$f6_dir" feature6/],
    ["runtime", /pionc run pion\/station-host\/tests\/runtime /],
    ["streams", /pionc run pion\/station-host\/tests\/streams /],
    ["plugins", /pionc run pion\/station-host\/host_plugins\/tests /],
    ["host_upkeep unit", /pionc test --json --timings --package host_upkeep pion\/station-host(?!.*--filter)/],
    ["connects", /pionc build pion\/station-host\/host_connects\/tests /],
    ["devices", /pionc run pion\/station-host\/host_devices\/tests\/integration /],
    ["mesh presence tools", /pionc run pion\/station-host\/host_mesh\/integration -- --presence-tools/],
  ];
  const count = (text: string, re: RegExp) => text.split("\n").filter((l) => re.test(l)).length;
  for (const [name, re] of suites) {
    assert.equal(count(sessions, re) + count(upkeep, re), 1, `${name} runs in exactly one of the two jobs`);
  }
  const upkeepGuard = /pionc test --json --timings --package host_static_guards pion\/station-host --jobs 4 --filter "each periodic step has one caller" --filter "parity\(storage-classes\): every top-level name"/;
  assert.equal(count(sessions, upkeepGuard), 0, "host_upkeep reach guard is not station-host-sessions'");
  assert.equal(count(upkeep, upkeepGuard), 1, "host_upkeep reach guard runs once in station-host-upkeep");
  const guardAt = upkeep.search(upkeepGuard);
  assert.ok(upkeep.slice(Math.max(0, guardAt - 400), guardAt).includes('if [ "$rc_u" -eq 0 ] && [ "$upkeep_use_aff" -eq 1 ]; then'), "host_upkeep reach guard only runs when affected-from is used");
  for (const flag of ["--core-part-a", "--core-part-b --without-feishu-r2-profile", "--feishu-wsr", "--r2-parity", "--account-profile", "--linux-desktop-media-portal", "--linux-desktop-media-rest", "--comma-ws", "--tail-only --without-x11", "--x11-desktop-e2e", "--read-lane-skills", "--wave7b"]) {
    assert.equal(count(upkeep, new RegExp(`"\\$hc_bin" ${flag}( |$)`)), 1, `host_connects tests ${flag} in station-host-upkeep`);
  }
  // station-host-upkeep compiles two things at once at most beside its host_upkeep unit tests' (four cores): the
  // host_upkeep contract and the vault, runtime, streams, plugins, devices and mesh contracts are station-host-sessions'.
  for (const re of [/pionc build pion\/station-host\/host_upkeep\/tests\/contract /, /pionc build pion\/station-host\/host_vault\/tests /,
    /pionc run pion\/station-host\/tests\/runtime /, /pionc run pion\/station-host\/tests\/streams /, /pionc run pion\/station-host\/host_plugins\/tests /,
    /pionc run pion\/station-host\/host_devices\/tests\/integration /, /pionc run pion\/station-host\/host_mesh\/integration -- --presence-tools/]) {
    assert.ok(count(sessions, re) > 0, `${re} in station-host-sessions`);
  }
  // The host_mesh unit tests run in station-host-sessions after the mesh contract, on the CAS it filled;
  // the host_connects unit tests in station-host-upkeep after the host_connects tests built, on the CAS they filled
  // there: neither job compiles more than two things at once.
  const meshUnit = /pionc test --json --timings --package host_mesh pion\/station-host/;
  const connectsUnit = /pionc test --json --timings --package host_connects pion\/station-host/;
  assert.equal(count(upkeep, meshUnit), 0, "host_mesh unit tests are not station-host-upkeep's");
  assert.equal(count(sessions, connectsUnit), 0, "host_connects unit tests are not station-host-sessions'");
  const meshAt = sessions.search(/pionc run pion\/station-host\/host_mesh\/integration -- --presence-tools/);
  assert.ok(meshAt >= 0 && sessions.search(meshUnit) > meshAt, "host_mesh unit tests run after the mesh contract");
  // The mesh contract and the host_mesh unit tests take hub_rig's lane once it no longer builds (written after hub_rig's
  // build and before the host_upkeep contract's lane), not the tail of the vault..devices contracts one after another.
  const hubRigBuilt = sessions.search(/pionc build pion\/station-host\/tests\/hub_rig /);
  const upkeepBuilt = sessions.search(/pionc build pion\/station-host\/host_upkeep\/tests\/contract /);
  for (const [name, at] of [["mesh contract", meshAt], ["host_mesh unit tests", sessions.search(meshUnit)]] as const) {
    assert.ok(hubRigBuilt >= 0 && at > hubRigBuilt && at < upkeepBuilt, `${name} in hub_rig's lane`);
  }
  const devicesAt = sessions.search(/pionc run pion\/station-host\/host_devices\/tests\/integration /);
  assert.ok(devicesAt > upkeepBuilt, "the vault..devices contracts stay in the host_upkeep contract's lane");
  const hcBuilt = upkeep.search(/pionc build pion\/station-host\/host_connects\/tests /);
  assert.ok(hcBuilt >= 0 && upkeep.search(connectsUnit) > hcBuilt, "host_connects unit tests run after the host_connects tests built");
  assert.match(sessions, /archive-rs:linux-x64/);
  // (ARCHIVE_RS, with the runner and the cli, is exported once the natives' own inbox is ensured, before hub_rig's
  // shards or the Node suites start)
  const archiveAt = sessions.search(/\n\s+ARCHIVE_RS=\$\(node scripts\/native\.ts file archive-rs linux-x64\)\n/);
  const exportedAt = sessions.search(/export STILLFAIL_RUNNER STILLFAIL_CLI ARCHIVE_RS\n/);
  assert.ok(archiveAt >= 0 && exportedAt > archiveAt, "station-host-sessions exports ARCHIVE_RS from native.ts");
  for (const lane of [/shards_lane 9>&- & p_shards=\$!/, /suites_lane 9>&- & p_up=\$!/]) {
    assert.ok(sessions.search(lane) > exportedAt, `${lane} starts after the natives' variables are exported`);
  }
  // Both Node suites inherit the scratch directory and deadline, with the build credentials removed.
  const upkeepSuites = [...sessions.matchAll(/node pion\/station-host\/host_upkeep\/tests\/(\S+\.mjs)/g)];
  assert.deepEqual(upkeepSuites.map((m) => m[1]).sort(), ["integration.mjs", "replica_heap_bounded.mjs"]);
  for (const m of upkeepSuites) {
    const before = sessions.slice(0, m.index!);
    assert.match(before, /env -u PION_TOKEN -u GIT_CONFIG_COUNT -u GIT_CONFIG_KEY_0 -u GIT_CONFIG_VALUE_0 \\\n\s+\$\{unit_env\[@\]\+"\$\{unit_env\[@\]\}"\} bash scripts\/with-timeout\.sh "\$deadline" $/);
  }
});

test("pion-station-main: every Linux station-host job and pipeline's host compiler restore the 2-file toolchain key first", () => {
  // pipeline.yml's natives-linux saves the pinned compiler under TOOLCHAIN + the host's pion.lock, pion-main-unit under
  // TOOLCHAIN alone: when cache-prune takes the one-file key, the jobs must still restore the 2-file one rather than
  // bootstrap pionc from source (pionc0 -> 1 -> 2, +44 s).
  const one = "pion-station-toolchain-linux-x64-v1-${{ hashFiles('pion/station/TOOLCHAIN') }}";
  const two = "pion-station-toolchain-linux-x64-v1-${{ hashFiles('pion/station/TOOLCHAIN', 'pion/station-host/pion.lock') }}";
  const hostKeys = (block: string, name: string) => {
    const step = block.split(/^(?=      - )/m).find((s) => s.includes("name: Restore pinned host compiler"));
    assert.ok(step, `${name}: Restore pinned host compiler step`);
    const keys = step.match(/restore-keys: \|\n((?: {12}\S.*\n?)+)/)?.[1]?.split("\n").map((l) => l.trim()).filter(Boolean);
    assert.deepEqual(keys, [two, one, "pion-station-host-toolchain-${{ runner.os }}-"], `${name}: restore-keys`);
  };
  const hostJobs = ["station-host", "station-host-sessions", "station-host-portable", "station-host-linux-bin",
    "station-host-upkeep"];
  for (const job of hostJobs) hostKeys(jobBlock(stationMain, job), job);
  // (station-host-token builds no host, only the client core, with pion/app/TOOLCHAIN's compiler: apptools.yml's key)
  const token = jobBlock(stationMain, "station-host-token");
  assert.ok(token.includes("key: pion-station-toolchain-linux-x64-v1-${{ hashFiles('pion/app/TOOLCHAIN') }}"), "station-host-token: the client core's compiler");
  assert.ok(token.includes('export PION_TOOLCHAIN_FILE="pion/app/TOOLCHAIN"'), "station-host-token: built with pion/app/TOOLCHAIN");
  // and none is missed: each job restoring the host compiler on Linux is one of them
  const restoring = jobNames(stationMain).filter((j) => /name: Restore pinned host compiler/.test(jobBlock(stationMain, j)));
  assert.deepEqual(restoring.sort(), [...hostJobs].sort());
  // pipeline.yml's jobs restoring the host compiler, by the runner they ask for: Linux ones restore the Linux
  // toolchain's keys, macOS ones never do (a Linux pionc restored on a Mac is bootstrapped over again).
  const restoringHost = jobNames(pipeline).filter((j) => /name: Restore pinned host compiler/.test(jobBlock(pipeline, j)));
  const runsOn = (j: string) => jobBlock(pipeline, j).match(/^    runs-on: (.+)$/m)?.[1] ?? "";
  const pipelineLinux = restoringHost.filter((j) => /ubuntu-/.test(runsOn(j)) && !/macos/.test(runsOn(j)));
  const pipelineMac = restoringHost.filter((j) => /macos/.test(runsOn(j)));
  assert.ok(pipelineLinux.length > 0, "pipeline.yml restores the host compiler on Linux");
  assert.deepEqual([...pipelineLinux, ...pipelineMac].sort(), [...restoringHost].sort(), "each is Linux or macOS");
  for (const job of pipelineLinux) hostKeys(jobBlock(pipeline, job), `pipeline.yml ${job}`);
  for (const job of pipelineMac) {
    assert.ok(!jobBlock(pipeline, job).includes("pion-station-toolchain-linux-x64-v1-"), `pipeline.yml ${job}: no Linux toolchain key on macOS`);
  }
  // the one-file savers fall back to the 2-file key too
  for (const job of ["pion-main-unit", "launcher-guards-and-harness"]) {
    const step = jobBlock(stationMain, job).split(/^(?=      - )/m).find((s) => s.includes("name: Cache pinned Pion toolchain"));
    assert.ok(step, `${job}: Cache pinned Pion toolchain step`);
    assert.ok(step.includes(`key: ${one}\n`) && step.includes(`restore-keys: ${two}\n`), `${job}: restore-keys ${two}`);
  }
});

// --- the static sites without the web app -------------------------------------------------------------------------
// The app's page (app-web) and the browser's iroh are the web app's alone: an admin, preview, site-beta or status
// deploy goes without them, but a planned web app never goes without its page (fail-closed).
const stepsOf = (block: string) => block.split(/^(?=      - )/m).slice(1);

for (const job of ["desktop-win", "desktop-win-arm64"]) {
  test(`${job}: isolate both Windows builds and give only the put step the upload token`, () => {
    const block = jobBlock(pipeline, job);
    const steps = stepsOf(block);
    const step = (name: string) => {
      const found = steps.find(s => s.includes(name));
      assert.ok(found, name);
      return found;
    };
    const start = step("id: started");
    assert.ok(start.includes("MQ_PREBUILT_HIT: ${{ steps.mq-prebuilt.outputs.hit }}"));
    assert.match(start, /MONOID_CI.* = on .*&& .*MQ_PREBUILT_HIT.* = true .*then[\s\S]*nohup .*STILLFAIL_VARIANT=monoid-beta/);
    const build = step("id: build\n");
    for (const s of [start, build]) {
      assert.match(s, /STILLFAIL_WIN_RES_DIR="\$RUNNER_TEMP\/monoid-res"/);
      assert.match(s, /STILLFAIL_WIN_BUILT_DIR="\$RUNNER_TEMP\/monoid-built"/);
    }
    assert.match(build, /RELEASE_SIGNING_KEY:/);
    assert.doesNotMatch(build, /CLOUDFLARE_API_TOKEN|win\.sh put/);
    assert.match(build, /STILLFAIL_SETUP_OUT="\$RUNNER_TEMP\/monoid-setup"/);
    assert.match(build, /STILLFAIL_UI_LIB=.*PION_RT_LIB=/);
    assert.match(build, /still_rc=\$\?[\s\S]*wait "\$monoid"[\s\S]*monoid_packed=1/);
    const put = step("name: Put its files");
    assert.match(put, /CLOUDFLARE_API_TOKEN:/);
    assert.doesNotMatch(put, /RELEASE_SIGNING_KEY/);
    assert.match(step("id: monoid-upload"), /steps\.build\.outputs\.monoid_packed[\s\S]*compression-level: 0/);
    assert.match(step(job === "desktop-win" ? "name: What a cut build" : "name: A cut build"), /build-monoid\/winpid.*taskkill/);
    assert.match(block, /monoid: .*steps\.build\.outputs\.monoid_packed.*steps\.monoid-upload\.outcome/);
  });

  test(`${job}: upload the feeds before the immutable put and replace artifacts on reruns`, () => {
    const steps = stepsOf(jobBlock(pipeline, job));
    const build = steps.findIndex((s) => /^        id: build$/m.test(s));
    const put = steps.findIndex((s) => s.includes("sh scripts/release-put.sh --files"));
    const upload = steps.findIndex((s) => s.includes(`name: "release-${job}-` + '${{ github.sha }}"'));
    assert.ok(build >= 0 && upload > build, "upload the signed release after the build");
    assert.ok(put > upload, "upload the run artifact before release-put.sh --files");
    assert.match(steps[upload]!, /^      - uses: actions\/upload-artifact@v7$/m);
    assert.match(steps[upload]!, /, overwrite: true[ ,}]/, "replace the release artifact on reruns");
    const monoid = steps.find((s) => s.includes("id: monoid-upload"));
    assert.match(monoid ?? "", /, overwrite: true[ ,}]/, "replace the optional Monoid artifact on reruns");
  });

  test(`${job}: overlaps mq-prebuilt, app-station, and native-keys fail-closed with helper cleanup`, () => {
    const steps = docs[".github/workflows/pipeline.yml"]!.jobs![job]!.steps!;
    const idx = (pred: (s: (typeof steps)[number]) => boolean) => steps.findIndex(pred);
    const arch = job === "desktop-win" ? "x64" : "arm64";
    const iMsvc = idx(s => s.uses === "./.github/actions/msvc");
    const iUpdater = idx(s => s.uses?.startsWith("actions/download-artifact@") === true && s.with?.name === "desktop-updater-win-${{ github.sha }}");
    const iMqStart = idx(s => s.id === "mq-prebuilt-start");
    const iAppStart = idx(s => s.id === "app-station-start");
    const iNkStart = idx(s => s.id === "native-keys-start");
    const iNk = idx(s => s.id === "native-keys");
    const iNatCache = idx(s => s.uses === "actions/cache@v6" && s.with?.path === "~/AppData/Local/stillfail-native");
    const iMq = idx(s => s.id === "mq-prebuilt");
    const iPionUi = idx(s => s.id === "pion-ui");
    const iBuild = idx(s => s.id === "build");
    const iStopHelpers = idx(s => s.name === "Unfinished background helpers, stopped");
    const iStopBuild = idx(s => s.name === (job === "desktop-win" ? "What a cut build left running, stopped" : "A cut build, stopped"));

    assert.ok(iMqStart >= 0 && iMqStart < iAppStart, `${job}: mq-prebuilt-start must precede app-station-start`);
    assert.ok(iAppStart > 0 && iAppStart < iNkStart && iNkStart < iUpdater && iUpdater < iMsvc, `${job}: app-station, native-keys, and updater must run before msvc`);
    assert.ok(iNk > iMsvc && iNk < iNatCache, `${job}: native-keys collect must sit between msvc and native cache`);
    assert.ok(iMq > iNatCache && iMq < iPionUi, `${job}: mq-prebuilt collect must run before pion-ui`);
    assert.ok(iStopHelpers > iBuild && iStopHelpers < iStopBuild, `${job}: helper cleanup must run before cut build stop`);

    const mqStart = steps[iMqStart]!;
    assert.equal(mqStart.env?.GITHUB_API_URL, "${{ github.api_url }}");
    assert.match(mqStart.run ?? "", new RegExp(`M_OUT="\\$RUNNER_TEMP/mq-win-${arch}-job/out"`));
    assert.match(mqStart.run ?? "", /git fetch -q --depth=16 --filter=blob:none --no-tags origin "\$head_sha"/);
    assert.match(mqStart.run ?? "", new RegExp(`--kind win-${arch} --dest "\\$DEST" --max-depth 16 --timeout 30 --github-output "\\$M_OUT"`));
    assert.match(mqStart.run ?? "", /\n  \(\n[\s\S]*\n  \) > "\$M\/log" 2>&1 \|\| rc=\$\?/);
    assert.match(mqStart.run ?? "", /\/proc\/\$!\/winpid/);

    const mqCollect = steps[iMq]!.run ?? "";
    assert.match(mqCollect, /waitfor\.mjs --deadline 55/);
    assert.match(mqCollect, /\[ "\$rc" = 0 \]/);
    assert.match(mqCollect, /grep -q '\^hit=' "\$M\/out"/);

    const nkStart = steps[iNkStart]!.run ?? "";
    assert.match(nkStart, new RegExp(`scripts/native\\.ts key shell win32-${arch}`));
    assert.match(nkStart, new RegExp(`scripts/native\\.ts key ghostty-vt win32-${arch}`));
    assert.match(nkStart, /\n  \(\n[\s\S]*\n  \) > "\$K\/log" 2>&1 \|\| rc=\$\?/);
    assert.match(nkStart, /\/proc\/\$!\/winpid/);
    const nkCollect = steps[iNk]!.run ?? "";
    assert.match(nkCollect, /waitfor\.mjs --deadline 30/);
    assert.match(nkCollect, /\[ "\$rc" != 0 \] \|\| \[ ! -s "\$K\/key" \]/);
    assert.doesNotMatch(nkCollect, /while \[ ! -f/);

    const appStart = steps[iAppStart]!.run ?? "";
    assert.match(appStart, new RegExp(`node scripts/app-station\\.ts "\\$dw" win32-${arch} beta`));
    assert.match(appStart, /touch "\$d\/\.none"/);
    assert.match(appStart, /\/proc\/\$!\/winpid/);

    const buildRun = steps[iBuild]!.run ?? "";
    const iAsWait = buildRun.indexOf('waitfor.mjs --deadline "$as_wait"');
    const iExportDir = buildRun.indexOf('export STILLFAIL_STATION_DIR="$D"');
    const iMonoid = buildRun.indexOf('if [ "$MONOID_CI" = on ]');
    assert.ok(iAsWait >= 0 && iExportDir > iAsWait && iMonoid > iExportDir, `${job}: collect and export STILLFAIL_STATION_DIR before launching monoid`);
    assert.match(buildRun, /\[ "\$as_rc" = 0 \]/);
    assert.match(buildRun, /\[ -f "\$D\/station\.zip" \] && \[ -s "\$D\/station\.build" \].*\[ ! -f "\$D\/\.none" \]/);
    assert.match(buildRun, /\[ "\$as_wait" -le 120 \]/);

    const stopHelpers = steps[iStopHelpers]!;
    assert.equal(stopHelpers.if, "always()");
    assert.match(stopHelpers.run ?? "", new RegExp(`mq-win-${arch}-job`));
    assert.match(stopHelpers.run ?? "", /native-keys.*app-station/);
    assert.match(stopHelpers.run ?? "", /case "\$wp" in ''\|\*\[!0-9\]\*\|0\) ;; \*\) taskkill \/\/F \/\/T \/\/PID "\$wp"/);

    const nodeStep = steps.find(s => s.uses === "./.github/actions/node");
    assert.ok(nodeStep, `${job}: should use ./.github/actions/node`);
    assert.equal(nodeStep.with?.["allow-preinstalled"], "true", `${job}: should reuse preinstalled Node 24.x`);
  });
}

const stepIfOf = (step: string) => step.match(/^ {6}- if: (.+)$|^ {8}if: (.+)$/m)?.slice(1).find(Boolean);
function stepRuns(cond: string | undefined, outputs: Record<string, string>, steps: Record<string, string> = {}, event = "schedule") {
  if (!cond) return true;
  const lookup = (path: string) => {
    if (path === "github.event_name") return event;
    if (path === "github.ref") return "refs/heads/main";
    const plan = path.match(/^needs\.plan\.outputs\.([\w-]+)$/);
    if (plan) return outputs[plan[1]!] ?? "false";
    const step = path.match(/^steps\.([\w-]+)\.(outputs\.[\w-]+|outcome)$/);
    assert.ok(step, `unmodelled ${path}`);
    return steps[`${step[1]}.${step[2]}`] ?? "";
  };
  return truthy(evaluate(cond, { lookup, cancelled: false, needs: [] }).value);
}
const nativesSteps = (block: string) => stepsOf(block).filter((s) => s.includes("uses: ./.github/actions/natives"));
const pageSteps = (block: string) => stepsOf(block).filter((s) => s.includes("name: \"app-web-${{ github.sha }}\""));

const pionUi = readFileSync(new URL("../.github/workflows/pion-ui.yml", import.meta.url), "utf8");
for (const [file, workflow, job, dir] of [
  ["pipeline.yml", pipeline, "app-web", "web/public/mbui"],
  ["stable.yml", stable, "app-web", "web/public/mbui"],
  ["pion-ui.yml", pionUi, "pion-app-web-build", "$RUNNER_TEMP/web"],
] as const) {
  test(`${file} / ${job} rejects either web Wasm file over 24 MiB`, () => {
    const block = jobBlock(workflow, job);
    const files = ["stillfail_web.wasm", "core.wasm"].map((name) =>
      dir.startsWith("$") ? `"${dir}/${name}"` : `${dir}/${name}`);
    const loop = block.match(/^          for wasm in .*; do\n([\s\S]*?)^          done$/m)?.[0];
    assert.ok(loop);
    const lines = loop.split("\n").map((line) => line.trim());
    assert.deepEqual(lines.slice(0, 3), [
      `for wasm in ${files.join(" ")}; do`,
      'size=$(stat -c %s "$wasm")',
      'if [ "$size" -gt $((24 * 1024 * 1024)) ]; then',
    ]);
    assert.deepEqual(lines.slice(-3), ["exit 1", "fi", "done"]);
    if (workflow === pionUi) assert.ok(block.indexOf(loop) < block.indexOf("ci_mq_artifact.py pack"));
  });
}

test("app-web runs on main only when the web app goes out (web_beta), not for any static part", () => {
  assert.equal(evalJob("app-web", {}, { outputs: { static: "true", web_beta: "false" } }), false);
  assert.equal(evalJob("app-web", {}, { outputs: { static: "true", web_beta: "true" } }), true);
  assert.equal(evalJob("app-web", {}, { ...pr, outputs: { release_smoke: "true" } }), true, "a branch's release smoke");
});

test("static: without the web app it goes with app-web skipped; with it, only after app-web succeeded", () => {
  const admin = { outputs: { static: "true", web_beta: "false" } };
  const web = { outputs: { static: "true", web_beta: "true" } };
  assert.equal(evalJob("static", { "app-web": "skipped" }, admin), true);
  assert.equal(evalJob("static", {}, web), true);
  for (const r of ["skipped", "failure", "cancelled"]) assert.equal(evalJob("static", { "app-web": r }, web), false, `web_beta, app-web ${r}`);
  for (const r of ["failure", "cancelled"]) assert.equal(evalJob("static", { "app-web": r }, admin), false, `admin, app-web ${r}`);
  // a branch's release smoke builds the web app too: never without its page
  assert.equal(evalJob("static", { "app-web": "skipped" }, { ...pr, outputs: { release_smoke: "true" } }), false);
  assert.equal(evalJob("static", {}, { ...pr, outputs: { release_smoke: "true" } }), true);
});

test("static: the browser's iroh and the app's page only for the web app or the release smoke", () => {
  const block = jobBlock(pipeline, "static");
  const gated = [...nativesSteps(block), ...pageSteps(block)];
  assert.equal(gated.length, 3, "natives, the page and its retry");
  for (const step of gated) {
    assert.equal(stepRuns(stepIfOf(step), { web_beta: "false", release_smoke: "false" }, { "page.outcome": "failure" }), false, step);
    for (const outputs of [{ web_beta: "true" }, { release_smoke: "true" }]) {
      assert.equal(stepRuns(stepIfOf(step), outputs, { "page.outcome": "failure" }), true, step);
    }
  }
  assert.match(nativesSteps(block)[0]!, /targets: wasm32/);
  const upload = stepsOf(block).find((s) => s.includes("cloud-web-pion-"))!;
  assert.equal(stepRuns(stepIfOf(upload), { web_beta: "false", parts: "admin" }), false);
  assert.equal(stepRuns(stepIfOf(upload), { web_beta: "true", parts: "web-beta" }), true);
});

test("monoid-static: wasm32 natives and the app's page only when the web app goes out", () => {
  const block = jobBlock(pipeline, "monoid-static");
  assert.ok(needsOf(block).includes("static"), "monoid-static must wait for static to save the Brotli cache");
  const natives = nativesSteps(block);
  assert.equal(natives.length, 1);
  assert.match(natives[0]!, /targets: wasm32, manifests: "\$\{\{ needs\.plan\.outputs\.branch_manifests \}\}"/);
  const gated = [...natives, ...pageSteps(block)];
  assert.equal(gated.length, 3, "natives, the page and its retry");
  for (const step of gated) {
    const steps = { "parts.outputs.parts": "admin ", "page.outcome": "failure" };
    assert.equal(stepRuns(stepIfOf(step), { web_beta: "false" }, steps), false, step);
    assert.equal(stepRuns(stepIfOf(step), { web_beta: "true" }, steps), true, step);
    assert.equal(stepRuns(stepIfOf(step), { web_beta: "true" }, { "page.outcome": "failure" }), false, `no parts: ${step}`);
  }
});

test("bundle: the browser's iroh (wasm32) for the web app, or for deploy.py's default parts when none is named", () => {
  const block = jobBlock(pipeline, "bundle");
  const natives = nativesSteps(block);
  assert.equal(natives.length, 1);
  assert.match(natives[0]!, /targets: wasm32/);
  const gated = [natives[0]!, ...stepsOf(block).filter((s) => /The browser's iroh's key|path: ~\/\.cache\/stillfail-native/.test(s))];
  assert.equal(gated.length, 4, "natives, the key and both cache paths");
  for (const event of ["push", "merge_group"]) {
    for (const step of gated) {
      const runs = (outputs: Record<string, string>) => stepRuns(stepIfOf(step), outputs, {}, event);
      const enabled = step.includes("actions/cache/restore@") ? event === "merge_group"
        : step.includes("actions/cache@") ? event !== "merge_group" : true;
      assert.equal(runs({ api: "true", static: "false", web_beta: "false" }), false, `api alone: ${step}`);
      assert.equal(runs({ api: "false", static: "true", web_beta: "false" }), false, `admin alone: ${step}`);
      assert.equal(runs({ api: "true", static: "true", web_beta: "true" }), enabled, `web-beta: ${step}`);
      // .github/deploy.sh alone: no part named, deploy.py's default parts (the web app's among them) bundled
      assert.equal(runs({ api: "false", static: "false", web_beta: "false" }), enabled, `no part: ${step}`);
    }
  }
  assert.ok(jobBlock(pipeline, "plan").includes("web_beta: ${{ steps.plan.outputs.web_beta }}"), "plan says web_beta");
});

test("check-base and check-linux range=all standalone workflow filters stay identical to plan.sh standalone_wf", () => {
  const planSh = readFileSync(new URL("../scripts/plan.sh", import.meta.url), "utf8");
  const planMatch = planSh.match(/^  local standalone_wf='([^']+)'$/m);
  assert.ok(planMatch, "scripts/plan.sh defines standalone_wf");
  const expected = planMatch[1]!;
  for (const job of ["check-base", "check-linux"]) {
    const block = jobBlock(pipeline, job);
    const m = block.match(/grep '\^\\\.github\/' \| grep -vE '([^']+)' >\/dev\/null; then range=all; fi/);
    assert.ok(m, `${job} filters standalone workflows before forcing range=all`);
    assert.equal(m[1], expected, `${job} standalone workflow regex matches scripts/plan.sh standalone_wf verbatim`);
  }
});

// A fork's cloud checks start by contributions-cloud.yml's paths: a path cloud_inputs has and it lacks would skip them
// without a word. Here, not in check-parts.test.ts: a change to check.sh or to the workflow alone runs this file.
test("contributions-cloud.yml starts for cloud_inputs and itself, no more and no less", () => {
  const root = join(import.meta.dirname, "..");
  const checkSh = readFileSync(join(root, "scripts/check.sh"), "utf8");
  const inputs = checkSh.match(/^cloud_inputs="([^"]+)"$/m)![1]!.trim().split(/\s+/);
  const file = ".github/workflows/contributions-cloud.yml";
  const expected = inputs.map((p) => {
    assert.ok(existsSync(join(root, p)), `${p}, in cloud_inputs, is in the tree`);
    return statSync(join(root, p)).isDirectory() ? `${p}/**` : p;
  });
  // (YAML 1.1 reads the key `on` as true)
  const on = (docs[file] as unknown as Record<string, { pull_request?: { paths?: string[] } }>).true!;
  assert.deepEqual([...on.pull_request!.paths!].sort(), [...expected, file].sort(), `${file}'s pull_request.paths are cloud_inputs`);
});

test("check-station-pr runs only on pull_request when station_tests_pr=true and is required by gate", () => {
  assert.ok(jobBlock(pipeline, "plan").includes("station_tests_pr: ${{ steps.plan.outputs.station_tests_pr }}"), "plan outputs station_tests_pr");
  assert.ok(needsOf(jobBlock(pipeline, "gate")).includes("check-station-pr"), "gate waits for check-station-pr");
  assert.equal(evalJob("check-station-pr", {}, { ...pr, outputs: { station_tests_pr: "true" } }), true, "PR runs check-station-pr when planned");
  assert.equal(evalJob("check-station-pr", {}, { ...pr, outputs: { station_tests_pr: "false" } }), false, "PR skips check-station-pr when not planned");
  assert.equal(evalJob("check-station-pr", {}, { ...queue, outputs: { station_tests_pr: "true" } }), false, "merge_group skips check-station-pr");
  assert.equal(evalJob("check-station-pr", {}, { outputs: { station_tests_pr: "true" } }), false, "main skips check-station-pr");
  assert.equal(evalJob("check-station-pr", {}, { event: "workflow_dispatch", outputs: { station_tests_pr: "true" } }), false, "workflow_dispatch skips check-station-pr");
  assert.equal(evalJob("check-station-pr", { "natives-build-linux": "cancelled" }, { ...pr, outputs: { station_tests_pr: "true" } }), false, "cancelled natives skips check-station-pr");
});

test("deltas-web runs on main when web_beta=true and app-web succeeded, and never blocks done or static", () => {
  const block = jobBlock(pipeline, "deltas-web");
  assert.deepEqual(needsOf(block), ["plan", "app-web", "static"]);
  assert.match(block, /^    continue-on-error: true$/m);
  assert.match(block, /^    timeout-minutes: 5$/m);
  assert.ok(!needsOf(jobBlock(pipeline, "done")).includes("deltas-web"), "done must never wait for deltas-web");
  assert.ok(!needsOf(jobBlock(pipeline, "static")).includes("deltas-web"), "static must never wait for deltas-web");
  assert.equal(evalJob("deltas-web", {}, { outputs: { web_beta: "true" } }), true);
  assert.equal(evalJob("deltas-web", { static: "skipped" }, { outputs: { web_beta: "true" } }), true);
  for (const result of ["failure", "cancelled"]) {
    assert.equal(evalJob("deltas-web", { static: result }, { outputs: { web_beta: "true" } }), false);
  }
  assert.equal(evalJob("deltas-web", {}, { outputs: { web_beta: "false" } }), false);
  assert.equal(evalJob("deltas-web", { "app-web": "skipped" }, { outputs: { web_beta: "true" } }), false);
  assert.equal(evalJob("deltas-web", {}, { ...pr, outputs: { web_beta: "true" } }), false);
  assert.equal(evalJob("deltas-web", {}, { ...queue, outputs: { web_beta: "true" } }), false);

  // Verify every transitive shared/*.ts imported by scripts/web-deltas.ts is listed in sparse-checkout of pipeline.yml & stable.yml
  const visited = new Set<string>();
  const sharedImports = new Set<string>();
  const walk = (relPath: string) => {
    if (visited.has(relPath)) return;
    visited.add(relPath);
    const src = readFileSync(new URL(`../${relPath}`, import.meta.url), "utf8");
    const baseDir = relPath.split("/").slice(0, -1).join("/");
    for (const m of src.matchAll(/from\s+["'](\.[^"']+\.ts)["']/g)) {
      const resolved = new URL(m[1]!, `file:///${baseDir}/`).pathname.slice(1);
      if (resolved.startsWith("shared/")) sharedImports.add(resolved);
      if (resolved.startsWith("scripts/") || resolved.startsWith("shared/")) walk(resolved);
    }
  };
  walk("scripts/web-deltas.ts");
  assert.ok(sharedImports.size >= 3, `expected transitive shared imports, got ${[...sharedImports].join(", ")}`);
  const stable = readFileSync(new URL("../.github/workflows/stable.yml", import.meta.url), "utf8");
  for (const [label, jobText] of [["pipeline.yml", block], ["stable.yml", jobBlock(stable, "deltas-web")]] as const) {
    for (const sharedPath of sharedImports) {
      assert.ok(jobText.includes(`/${sharedPath}`), `${label} deltas-web sparse-checkout missing /${sharedPath}`);
    }
  }
});

// Parse Actions YAML once with Ruby's standard library (also on the Ubuntu runner). The plan job
// runs workflow guards before pnpm install. Resolve aliases before examining individual jobs.
type Step = {
  name?: string;
  env?: Record<string, string>;
  id?: string;
  if?: string;
  uses?: string;
  shell?: string;
  with?: Record<string, string | boolean | number>;
  run?: string;
  "working-directory"?: string;
  "timeout-minutes"?: number;
  "continue-on-error"?: boolean;
};
type WorkflowInputs = { workflow_dispatch?: { inputs?: Record<string, { description?: string; default?: string; options?: string[] }> } };
const docs: Record<string, { on?: WorkflowInputs; true?: WorkflowInputs; env?: Record<string, string | number>; jobs?: Record<string, { if?: string; env?: Record<string, string>; steps?: Step[] }>; runs?: { steps?: Step[] } }> =
  JSON.parse(execFileSync("ruby", ["-ryaml", "-rjson", "-e", [
    'files = Dir[".github/workflows/*.yml", ".github/actions/*/action.yml"]',
    'puts JSON.generate(files.map { |f| [f, YAML.safe_load(File.read(f), aliases: true)] }.to_h)',
  ].join("\n")], { cwd: join(import.meta.dirname, ".."), encoding: "utf8", maxBuffer: 8 << 20 }));

test("main reuses queue stations before setup and keeps build tools for mixed jobs", () => {
  const jobs = docs[".github/workflows/pipeline.yml"]!.jobs!;
  for (const target of ["linux-x64", "linux-arm64", "win32-x64", "win32-arm64"]) {
    const job = target === "linux-x64" ? "natives-build-linux" : "natives-build";
    assert.match(jobBlock(pipeline, job), /^      actions: read/m);
    const steps = jobs[job]!.steps!;
    const mq = steps.find(step => step.id === "mq-station-pion")!;
    const cas = steps.find(step => step.id === "pion-cas")!;
    const build = steps.find(step => step.id === "build")!;
    const save = steps.find(step => step.uses === "./.github/actions/pion-cas" && step.with?.mode === "save")!;
    const setup = steps.find(step => step.uses === "./.github/actions/setup-native-linux")!;
    const zig = steps.filter(step => step.with?.path === "~/.cache/zig");
    const toolchain = steps.filter(step => step.with?.path === "~/.cache/pion-station-toolchain");
    assert.equal(steps[steps.indexOf(mq) - 1]?.uses, "./.github/actions/node");
    assert.ok(steps.indexOf(mq) < steps.indexOf(setup));
    assert.ok(steps.indexOf(mq) < steps.indexOf(cas) && steps.indexOf(cas) < steps.indexOf(build));
    assert.ok(mq["continue-on-error"]);
    assert.match(mq.run!, /ci_mq_native_artifact\.py fetch/);
    assert.match(build.run!, /native\.ts ensure --publish/);
    assert.match(build.run!, /file station-pion linux-arm64/);
    const values: Record<string, string> = {
      "matrix.target": target, "matrix.parts": "station-pion:" + target, "matrix.slot": "default",
      "github.ref": "refs/heads/main", "github.event_name": "schedule", "runner.temp": "/tmp",
      "steps.mq-station-pion.outputs.hit": "true",
      "steps.mq-station-pion.outputs.all_hit": "true",
      "steps.pion-cas.outcome": "skipped",
    };
    const ctx: Ctx = { lookup: key => values[key], cancelled: false, needs: [] };
    function checkTools(expected: boolean) {
      assert.equal(runs(setup.if, ctx), expected);
      for (const caches of [zig, toolchain]) {
        assert.equal(caches.filter(step => runs(step.if, ctx)).length, expected ? 1 : 0);
      }
    }
    checkTools(false);
    const inbox = build.env!.STILLFAIL_NATIVE_INBOX!;
    assert.ok(runs(mq.if, ctx));
    assert.equal(evaluate(inbox, ctx).value, "/tmp/mq-native-inbox");
    assert.ok(!runs(cas.if, ctx) && !runs(save.if, ctx));
    assert.doesNotMatch(JSON.stringify(jobs[job]!.env ?? {}), /PION_NO_PROVENANCE/);
    assert.doesNotMatch(JSON.stringify(build.env ?? {}), /PION_NO_PROVENANCE/);
    assert.doesNotMatch(build.run!, /PION_NO_PROVENANCE/);
    // All-hit standalone pion-reader and updater also skip tools and pion-cas.
    for (const part of ["pion-reader", "updater"]) {
      values["matrix.parts"] = part + ":" + target;
      values["steps.mq-station-pion.outputs.hit"] = "true";
      values["steps.mq-station-pion.outputs.all_hit"] = "true";
      checkTools(false);
      assert.ok(runs(mq.if, ctx) && !runs(cas.if, ctx) && !runs(save.if, ctx), part);
      assert.equal(evaluate(inbox, ctx).value, "/tmp/mq-native-inbox", part);
    }
    // Partial hit (one reused, one missed) keeps inbox AND restores tools + pion-cas.
    values["matrix.parts"] = "pion-reader:" + target + " station-pion:" + target;
    values["steps.mq-station-pion.outputs.hit"] = "true";
    values["steps.mq-station-pion.outputs.all_hit"] = "false";
    values["steps.pion-cas.outcome"] = "success";
    checkTools(true);
    assert.equal(evaluate(inbox, ctx).value, "/tmp/mq-native-inbox");
    assert.ok(runs(mq.if, ctx) && runs(cas.if, ctx) && runs(save.if, ctx));
    // Miss falls back with empty inbox and enables tools + pion-cas (and updater gets isolated slot).
    values["matrix.parts"] = "station-pion:" + target;
    for (const hit of ["false", ""]) {
      values["steps.mq-station-pion.outputs.hit"] = hit;
      values["steps.mq-station-pion.outputs.all_hit"] = hit;
      checkTools(true);
      assert.equal(evaluate(inbox, ctx).value, "");
      assert.ok(runs(cas.if, ctx));
    }
    const slotExpr = String(cas.with!.slot);
    const saveSlotExpr = String(save.with!.slot);
    assert.equal(slotExpr, saveSlotExpr);
    const render = (tmpl: string, c: Ctx) => tmpl.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, e: string) => String(evaluate(e, c).value));
    assert.equal(render(slotExpr, { ...ctx, lookup: k => ({ ...values, "matrix.parts": "updater:" + target })[k] }), "natives-updater-" + target);
    assert.equal(render(slotExpr, { ...ctx, lookup: k => ({ ...values, "matrix.parts": "updater:" + target + " station-pion:" + target })[k] }), "natives-" + target);
    assert.equal(render(slotExpr, { ...ctx, lookup: k => ({ ...values, "matrix.parts": "updater:" + target + " pion-reader:" + target })[k] }), "natives-" + target);
    values["matrix.parts"] = "updater:" + target;
    values["steps.mq-station-pion.outputs.hit"] = "false";
    values["steps.mq-station-pion.outputs.all_hit"] = "false";
    assert.ok(runs(mq.if, ctx) && runs(cas.if, ctx) && runs(save.if, ctx));
    for (const [key, value] of [["github.event_name", "merge_group"], ["github.ref", "refs/heads/topic"],
      ["matrix.parts", "runner:" + target], ["matrix.target", "darwin-arm64"]] as const) {
      const other = { ...values, [key]: value };
      if (key === "matrix.target") other["matrix.parts"] = "station-pion:" + value;
      assert.ok(!runs(mq.if, { ...ctx, lookup: k => other[k] }), value);
    }
  }
});

test("main-natives-linux publish-readers reuses queue station-pion and pion-reader across all 4 targets", () => {
  const job = docs[".github/workflows/main-natives-linux.yml"]!.jobs!["publish-readers"]!;
  assert.match(jobBlock(mainNatives, "publish-readers"), /^      actions: read/m);
  const steps = job.steps!;
  const mq = steps.find(step => step.id === "mq-station-pion")!;
  const setup = steps.find(step => step.uses === "./.github/actions/setup-native-linux")!;
  const toolchain = steps.find(step => step.with?.path === "~/.cache/pion-station-toolchain")!;
  const cas = steps.find(step => step.id === "pion-cas")!;
  const zig = steps.find(step => step.with?.path === "~/.cache/zig")!;
  const build = steps.find(step => step.id === "build")!;
  assert.equal(steps[steps.indexOf(mq) - 1]?.uses, "./.github/actions/node");
  assert.ok(steps.indexOf(mq) < steps.indexOf(setup));
  assert.ok(steps.indexOf(mq) < steps.indexOf(cas) && steps.indexOf(cas) < steps.indexOf(build));
  assert.ok(mq["continue-on-error"]);
  assert.match(mq.run!, /ci_mq_native_artifact\.py fetch/);
  assert.match(build.run!, /native\.ts ensure --publish/);
  const inbox = build.env!.STILLFAIL_NATIVE_INBOX!;
  for (const target of ["linux-x64", "linux-arm64", "win32-x64", "win32-arm64"]) {
    const values: Record<string, string> = {
      "matrix.target": target,
      "matrix.parts": "station-pion:" + target,
      "runner.temp": "/tmp",
      "steps.mq-station-pion.outputs.hit": "true",
      "steps.mq-station-pion.outputs.all_hit": "true",
    };
    const ctx: Ctx = { lookup: key => values[key], cancelled: false, needs: [] };
    const checkTools = (expected: boolean) => {
      for (const s of [setup, toolchain, cas, zig]) assert.equal(runs(s.if, ctx), expected, target);
    };
    // Full hit on station-pion or pion-reader or both skips all setup/cache steps and passes inbox.
    for (const parts of ["station-pion:" + target, "pion-reader:" + target, `pion-reader:${target} station-pion:${target}`]) {
      values["matrix.parts"] = parts;
      assert.ok(runs(mq.if, ctx), parts);
      checkTools(false);
      assert.equal(evaluate(inbox, ctx).value, "/tmp/mq-native-inbox", parts);
    }
    // Partial hit keeps inbox AND restores build tools/caches.
    values["matrix.parts"] = `pion-reader:${target} station-pion:${target}`;
    values["steps.mq-station-pion.outputs.hit"] = "true";
    values["steps.mq-station-pion.outputs.all_hit"] = "false";
    checkTools(true);
    assert.equal(evaluate(inbox, ctx).value, "/tmp/mq-native-inbox", target);
    // Miss falls back with empty inbox and restores build tools/caches.
    for (const hit of ["false", ""]) {
      values["steps.mq-station-pion.outputs.hit"] = hit;
      values["steps.mq-station-pion.outputs.all_hit"] = hit;
      checkTools(true);
      assert.equal(evaluate(inbox, ctx).value, "", target);
    }
    // Non-reader/station-pion parts or darwin-arm64 do not trigger mq-station-pion.
    assert.ok(!runs(mq.if, { ...ctx, lookup: k => ({ ...values, "matrix.parts": "runner:" + target })[k] }), target);
  }
  assert.ok(!runs(mq.if, { lookup: k => ({ "matrix.target": "darwin-arm64", "matrix.parts": "station-pion:darwin-arm64" })[k], cancelled: false, needs: [] }));
});

test("merge queue builds offer optional station-pion (Windows), pion-reader and updater archives", () => {
  const steps = docs[".github/workflows/pipeline.yml"]!.jobs!["natives-build"]!.steps!;
  const pack = steps.find(step => step.id === "mq-pack")!;
  const uploadStation = steps.find(step => step.with?.name === "${{ steps.mq-pack.outputs.station_pion_artifact_name }}")!;
  const uploadReader = steps.find(step => step.with?.name === "${{ steps.mq-pack.outputs.pion_reader_artifact_name }}")!;
  const uploadUpdater = steps.find(step => step.with?.name === "${{ steps.mq-pack.outputs.updater_artifact_name }}")!;
  for (const upload of [uploadStation, uploadReader, uploadUpdater]) {
    assert.ok(steps.findIndex(step => step.id === "build") < steps.indexOf(pack) && steps.indexOf(pack) < steps.indexOf(upload));
    assert.equal(upload.uses, "actions/upload-artifact@v7");
    assert.equal(upload["continue-on-error"], true);
    assert.equal(upload.with?.["retention-days"], 1);
    assert.equal(upload.with?.["compression-level"], 1);
  }
  assert.equal(pack["continue-on-error"], true);
  assert.match(pack.run!, /JOB_END .*< 20/);
  assert.match(pack.run!, /pack_one station-pion station_pion/);
  assert.match(pack.run!, /pack_one pion-reader pion_reader/);
  assert.match(pack.run!, /pack_one updater updater/);
  assert.match(pack.run!, /ci_mq_native_artifact\.py pack/);
  assert.match(pack.run!, /JOB_END .*>= 20/);
  for (const target of ["linux-x64", "linux-arm64", "win32-x64", "win32-arm64"]) {
    for (const event of ["merge_group", "push", "pull_request"]) {
      for (const parts of ["pion-reader", "station-pion", "updater", "pion-reader station-pion", "updater station-pion"]) {
        const values: Record<string, string> = {
          "github.event_name": event, "matrix.target": target,
          "matrix.parts": parts.split(" ").map(part => part + ":" + target).join(" "),
        };
        const ctx: Ctx = { lookup: key => values[key], cancelled: false, needs: [] };
        const winStation = target.startsWith("win32-") && parts.includes("station-pion");
        const hasReader = parts.includes("pion-reader");
        const hasUpdater = parts.includes("updater");
        const eligible = event === "merge_group" && (winStation || hasReader || hasUpdater);
        assert.equal(runs(pack.if, ctx), eligible, `${event} ${target} ${parts}`);
        assert.ok(!runs(uploadStation.if, ctx) && !runs(uploadReader.if, ctx) && !runs(uploadUpdater.if, ctx));
        if (event === "merge_group") {
          if (winStation) values["steps.mq-pack.outputs.station_pion_ready"] = "true";
          if (hasReader) values["steps.mq-pack.outputs.pion_reader_ready"] = "true";
          if (hasUpdater) values["steps.mq-pack.outputs.updater_ready"] = "true";
          assert.equal(runs(uploadStation.if, ctx), winStation);
          assert.equal(runs(uploadReader.if, ctx), hasReader);
          assert.equal(runs(uploadUpdater.if, ctx), hasUpdater);
        }
      }
    }
  }
});

test("only the Ubuntu native uploads opt into four concurrent chunks", () => {
  const jobs = docs[".github/workflows/pipeline.yml"]!.jobs!;
  for (const [name, job] of Object.entries(jobs)) {
    for (const step of job.steps ?? []) {
      if (!step.run?.includes("native-handoff.mjs put")) continue;
      const hosted = /^natives-(build|readers-linux|linux-readers|win-reader)/.test(name);
      assert.equal(step.env?.STILLFAIL_NATIVE_PUT_CONCURRENCY, hosted ? "4" : undefined, name);
    }
  }
});

test("setup only restores caches in the merge queue", () => {
  const steps = docs[".github/actions/setup/action.yml"]!.runs!.steps!;
  const saves = steps.filter((step) => step.uses === "actions/cache@v6");
  assert.equal(saves.length, 6);
  for (const save of saves) {
    assert.match(save.if ?? "", /github\.event_name != 'merge_group'/);
    const restore = steps.find((step) => step.uses === "actions/cache/restore@v6" && step.with?.key === save.with?.key);
    assert.deepEqual(restore?.with, save.with);
    assert.match(restore?.if ?? "", /github\.event_name == 'merge_group'/);
  }
  const jsCache = saves.find((step) => step.with?.key === "${{ steps.js-pnpm.outputs.key }}");
  assert.ok(jsCache, "expected cross-OS pure-JS pnpm tarball cache in setup/action.yml");
  assert.equal(jsCache.with?.enableCrossOsArchive, true);
  assert.equal(jsCache.with?.path, "${{ runner.temp }}/pnpm/pnpm.tgz");
  const pnpmStep = steps.find((step) => (step as { id?: string }).id === "pnpm");
  assert.match(pnpmStep?.run ?? "", /bfcc1bcbad279b13a516c446a75b3c58b6904b45d57a1951411015e50b751a80/);
  assert.match(pnpmStep?.run ?? "", /registry\.npmjs\.org\/pnpm\/-\/pnpm-\$version\.tgz/);
  const stationCloudSave = saves.find((step) => String(step.with?.key ?? "").startsWith("pnpm-station-cloud-"));
  assert.ok(stationCloudSave, "expected pnpm-station-cloud cache key in setup/action.yml");
  assert.match(
    String(stationCloudSave.with?.key),
    /hashFiles\('station\/pnpm-lock\.yaml', 'cloud\/pnpm-lock\.yaml'\)/,
  );
  const psmJobs = docs[".github/workflows/pion-station-main.yml"]!.jobs!;
  const tokenSetup = psmJobs["station-host-token"]!.steps!.find((s) => s.uses === "./.github/actions/setup")!;
  assert.equal(tokenSetup.with?.["pnpm-cache-scope"], "station-cloud");
  assert.equal(tokenSetup.with?.["pnpm-save"], "${{ github.ref == 'refs/heads/main' && 'true' || 'false' }}");
  const portableSetup = psmJobs["station-host-portable"]!.steps!.find((s) => s.uses === "./.github/actions/setup")!;
  assert.equal(portableSetup.with?.["pnpm-cache-scope"], "station-cloud");
  assert.equal(portableSetup.with?.["pnpm-save"], "false");
});

test("merge groups only restore launcher, bundle and Windows desktop caches", () => {
  const jobs = docs[".github/workflows/pipeline.yml"]!.jobs!;
  let count = 0;
  for (const name of ["launcher-windows", "bundle", "desktop-win", "desktop-win-arm64"]) {
    const steps = jobs[name]!.steps!;
    const saves = steps.filter((step) => step.uses === "actions/cache@v6");
    assert.equal(saves.length, 1, name);
    count += saves.length;
    for (const save of saves) {
      if (name === "launcher-windows") {
        // warm-launcher-windows owns writes on main; workflow_dispatch on main must only restore.
        assert.equal(save.if, "github.event_name != 'merge_group' && github.ref != 'refs/heads/main'", name);
        const restore = steps.find((step) => step.uses === "actions/cache/restore@v6" && step.with?.key === save.with?.key);
        assert.deepEqual(restore?.with, save.with, name);
        assert.equal(restore?.if, "github.event_name == 'merge_group' || github.ref == 'refs/heads/main'", name);
        continue;
      }
      assert.match(save.if ?? "", /github\.event_name != 'merge_group'$/, name);
      const restore = steps.find((step) => step.uses === "actions/cache/restore@v6" && step.with?.key === save.with?.key);
      assert.deepEqual(restore?.with, save.with, name);
      assert.equal(restore?.if, save.if!.replace("github.event_name !=", "github.event_name =="), name);
    }
  }
  assert.equal(count, 4);
});

// A merge group's ref (gh-readonly-queue/main/pr-*) is deleted once it merges, so a cache saved there is never read
// again yet counts against the repository's 10 GiB until evicted.
test("merge groups only restore native build, reader and check-rust caches", () => {
  const jobs = docs[".github/workflows/pipeline.yml"]!.jobs!;
  const expected: Record<string, number> = {
    "natives-build-linux": 2, "natives-build": 2, "natives-readers-linux": 2, "check-rust": 1,
  };
  for (const [name, want] of Object.entries(expected)) {
    const steps = jobs[name]!.steps!;
    const saves = steps.filter((step) => step.uses === "actions/cache@v6");
    assert.equal(saves.length, want, name);
    for (const save of saves) {
      assert.match(save.if ?? "", /github\.event_name != 'merge_group'$/, name);
      const twin = save.if!.replace(/github\.event_name != 'merge_group'$/, "github.event_name == 'merge_group'");
      const restore = steps.find((step) => step.uses === "actions/cache/restore@v6" && step.if === twin);
      assert.deepEqual(restore?.with, save.with, `${name}: ${save.with?.key}`);
    }
    assert.ok(!steps.some((step) => step.uses === "actions/cache/save@v6"), name);
  }
});

// Two Zig builds sharing one cache directory race on its archives (LLD: UnableToWriteArchive).
test("tui-linux isolates Zig global and local cache directories per parallel target", () => {
  const steps = docs[".github/workflows/pipeline.yml"]!.jobs!["tui-linux"]!.steps!;
  const run = steps.find((step) => (step as { name?: string }).name === "Build both glibc 2.28 binaries")?.run ?? "";
  const dirs = (target: string) => {
    const lines = run.split("\n");
    const at = lines.findIndex((line) => line.includes(`build-monoid-tui.sh ${target} `));
    const call = at > 0 ? lines[at - 1]! : "";
    return {
      global: /ZIG_GLOBAL_CACHE_DIR="([^"]+)"/.exec(call)?.[1],
      local: /ZIG_LOCAL_CACHE_DIR="([^"]+)"/.exec(call)?.[1],
    };
  };
  const x64 = dirs("linux-x64");
  const arm64 = dirs("linux-arm64");
  for (const d of [x64, arm64]) {
    assert.ok(d.global && d.local, JSON.stringify(d));
    assert.notEqual(d.global, d.local);
  }
  assert.notEqual(x64.global, arm64.global);
  assert.notEqual(x64.local, arm64.local);
});

function createSparseChecker(t: TestContext) {
  const root = join(import.meta.dirname, "..");
  // A directory match alone misses later exclusions and re-inclusions. Ask Git for the effective set.
  const tmp = mkdtempSync(join(tmpdir(), "station-sparse-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, maxBuffer: 8 << 20 });
  const allFiles = tracked.toString().split("\0");
  const trackedFiles = new Set(allFiles);
  const sets = new Map<string, Set<string>>();
  function selected(patterns: string) {
    const cached = sets.get(patterns);
    if (cached) return cached;
    const path = join(tmp, "rules");
    writeFileSync(path, patterns);
    const files = execFileSync("git", ["sparse-checkout", "check-rules", "--no-cone", "--rules-file", path, "-z"],
      { cwd: root, input: tracked, encoding: "utf8", maxBuffer: 8 << 20 });
    const result = new Set(files.split("\0"));
    sets.set(patterns, result);
    return result;
  }
  const hashInputs = new Map<string, string[]>();
  // The checkout is fixed for this test. List each part once, then check it against every job's own rules.
  const checkout = tree(root);
  const byPart = new Map<string, ReturnType<typeof inputsByGit>>();
  function nativeInputs(part: string) {
    let files = byPart.get(part);
    if (!files) {
      const paths = inputsOf(part);
      files = inputsIn(checkout, paths) ?? inputsByGit(paths);
      byPart.set(part, files);
    }
    return files;
  }
  function checkHashes(
    value: unknown,
    filesInTree: Set<string>,
    onMissing: (file: string) => void,
    skip?: (file: string) => boolean,
  ) {
    for (const match of JSON.stringify(value).matchAll(/hashFiles\(([^()]*)\)/g)) {
      const args = match[1]!;
      let files = hashInputs.get(args);
      if (!files) {
        const patterns = [...args.matchAll(/'([^']+)'/g)].map(m => m[1]!);
        const specs = patterns.map(p => p.startsWith("!") ? ":(exclude,glob)" + p.slice(1) : ":(glob)" + p);
        files = execFileSync("git", ["ls-files", "-z", "--", ...specs], { cwd: root, encoding: "utf8" })
          .split("\0").filter(Boolean);
        hashInputs.set(args, files);
      }
      for (const file of files) {
        if (skip?.(file)) continue;
        if (!filesInTree.has(file)) onMissing(file);
      }
    }
  }
  return { root, allFiles, trackedFiles, selected, nativeInputs, checkHashes };
}

test("sparse checkouts include local actions and the modules their jobs run", t => {
  const { root, allFiles, trackedFiles, selected, nativeInputs, checkHashes: checkHashInputs } = createSparseChecker(t);
  const missing = new Set<string>();
  const runnerInputs = nativeInputs("runner");
  const launcherInputs = nativeInputs("launcher");
  const hostInputs = [...runnerInputs, ...launcherInputs, ...["mesh", "cli", "rescue"].flatMap(nativeInputs)];
  const readerInputs = [...runnerInputs, ...["pion-reader", "mesh", "archive-rs", "cli"].flatMap(nativeInputs)];
  const shellInputs = nativeInputs("shell-station");
  const rootFiles = allFiles.filter(path => path && !path.includes("/"));
  const manifest = "pion/station-host/e2e/blackbox-suites.json";
  const { suites } = JSON.parse(readFileSync(join(root, manifest), "utf8")) as {
    suites: { node_internal?: { pion_refs: (string | { file: string })[] }[] }[];
  };
  const pionTests = new Set(suites.flatMap(s => s.node_internal ?? []).flatMap(item => item.pion_refs)
    .map(ref => typeof ref === "string" ? ref.split("::")[0]!.trim() : ref.file));
  const inputs = new Map<string, string[]>();
  function dependencies(file: string) {
    if (inputs.has(file)) return inputs.get(file)!;
    const source = readFileSync(join(root, file), "utf8");
    const paths: string[] = [];
    // Runtime imports (including side effects), re-exports and scripts located relative to import.meta.url.
    const refs = /^\s*(?:import|export)\s+(?!type\b)(?:(?:[\w$]+,?\s*)?(?:\{[^}]*\}|\*[^'"\n]*)?\s*from\s*)?["'](\.\.?\/[^"']+)["']/gm;
    for (const m of source.matchAll(refs)) {
      paths.push(posix.join(posix.dirname(file), m[1]!));
    }
    if (file.startsWith("station/")) {
      for (const m of source.matchAll(/\bimport\(\s*["'](\.\.?\/[^"']+)["']/g)) {
        const path = posix.join(posix.dirname(file), m[1]!);
        if (trackedFiles.has(path)) paths.push(path);
      }
    }
    // Ignore generated siblings used only in bundles (e.g. repo-rules-hook.mjs).
    for (const m of source.matchAll(/new URL\(\s*["'](\.\.?\/[^"']+)["'],\s*import\.meta\.url/g)) {
      const path = posix.join(posix.dirname(file), m[1]!);
      if (path !== "." && path !== "./" && existsSync(join(root, path))) paths.push(path);
    }
    for (const m of source.matchAll(/\breadFile(?:Sync)?\(\s*["']([\w./-]+\/[\w./-]+)["']/g)) {
      if (existsSync(join(root, m[1]!))) paths.push(m[1]!);
    }
    inputs.set(file, paths);
    return paths;
  }

  // Follow native sources and Node helpers rooted at a script's own directory, including a second directory
  // binding like setup.sh's SYS_NATIVE. Never execute a workflow's shell to expand variables.
  function shellFiles(file: string) {
    if (inputs.has(file)) return inputs.get(file)!;
    const dirs = new Map<string, string>();
    const paths = new Set<string>();
    for (const line of readFileSync(join(root, file), "utf8").split("\n")) {
      if (/^\s*#/.test(line)) continue;
      const here = line.match(/^\s*(\w+)="?\$\([^)]*dirname (?:-- )?"\$0"\)([\w./-]*)" && pwd\)"?\s*$/);
      if (here) dirs.set(here[1]!, posix.join(posix.dirname(file), here[2]!));
      for (const m of line.matchAll(/(?:(\w+)="?|")\$(\w+)\/([\w./-]+)"/g)) {
        const base = dirs.get(m[2]!);
        if (!base) continue;
        const path = posix.join(base, m[3]!);
        if (m[1]) dirs.set(m[1], path);
        if (/\.(?:c|cc|cpp|h|m|mm|mjs|ts)$/.test(path) && existsSync(join(root, path))) paths.add(path);
      }
    }
    inputs.set(file, [...paths]);
    return inputs.get(file)!;
  }

  for (const [workflow, doc] of Object.entries(docs)) {
    for (const [job, { steps = [] }] of Object.entries(doc.jobs ?? {})) {
      let shard = "";
      let dirs: string[] = [];
      let cone = true;
      let selectedFiles: Set<string> | undefined;
      let prefix = "";
      const seen = new Set<string>();
      const mainCheckout = workflow === ".github/workflows/pion-station-main.yml" &&
        ["station-host-portable", "station-host-linux-bin", "station-host-e2e", "station-host-engines",
          "station-host-rows-parity", "c-sys-shims-macos", "c-sys-shims-windows", "wait-shell", "launcher-guards-and-harness"].includes(job);
      let portableX64 = false;
      let casScope = "";
      let pnpmScope = "";
      let setupNative = false;
      function visit(file: string) {
        if (seen.has(file)) return;
        seen.add(file);
        if (selectedFiles && file.endsWith("/")) {
          const children = allFiles.filter(path => path.startsWith(file));
          assert.ok(children.length, file);
          for (const path of children) if (!selectedFiles.has(path)) missing.add(workflow + " / " + job + " needs " + path);
          return;
        }
        // Cone mode includes root files and files immediately inside each ancestor directory.
        const parent = posix.dirname(file);
        const included = selectedFiles?.has(file) ?? dirs.some(d => file.startsWith(d + "/") || (cone
          ? parent === "." || d.startsWith(parent + "/")
          : posix.matchesGlob(file, d)));
        if (!included) {
          missing.add(workflow + " / " + job + " needs " + file);
          return;
        }
        const action = docs[file]?.runs;
        if (action) {
          if (mainCheckout && file === ".github/actions/node/action.yml") visit(".node-version");
          for (const step of action.steps ?? []) {
            if (selectedFiles && mainCheckout && file === ".github/actions/setup/action.yml") {
              if (!setupNative && step.if?.includes("inputs.native == 'true'")) continue;
              const scopeMatch = step.if?.match(/steps\.pnpm\.outputs\.scope == '([^']*)'/);
              if (scopeMatch && scopeMatch[1] !== pnpmScope) continue;
            }
            if (casScope && file === ".github/actions/pion-cas/action.yml" && step.id === "key") {
              const dir = ".github/actions/pion-cas/";
              visit(dir + "hash.mjs");
              visit(dir + "inputs.json");
              const { toolchain, sources, locks } = JSON.parse(readFileSync(join(root, dir, "inputs.json"), "utf8"))[casScope];
              for (const paths of [[toolchain], sources, locks]) checkHashes(`hashFiles('${paths.join("', '")}')`, selectedFiles!);
            } else check(step);
          }
        } else if (/\.(?:ts|m?js)$/.test(file)) {
          for (const dep of dependencies(file)) visit(dep);
        } else if (file.endsWith(".sh")) {
          for (const dep of shellFiles(file)) visit(dep);
        }
      }
      function checkHashes(value: unknown, filesInTree: Set<string>) {
        checkHashInputs(
          value,
          filesInTree,
          file => missing.add(job + " cache key needs " + file),
          file => portableX64 && file.startsWith("pion/station-host/") && file.endsWith("_test.pion"),
        );
      }
      const sparseDirs = (paths: string) => paths.trim().split(/\s*\n\s*/)
        .filter(p => p && !p.startsWith("#")).map(p => p.replace(/^\/|\/$/g, ""));
      function check(step: Step) {
        if (step.uses?.startsWith("actions/checkout@")) {
          // stable.yml checks out its CI actions beside a full checkout of the release revision.
          prefix = step.with?.path ? step.with.path + "/" : "";
          let paths = step.with?.["sparse-checkout"];
          selectedFiles = undefined;
          const mode = step.with?.["sparse-checkout-cone-mode"] ?? true;
          const coneFor = (target: string) => typeof mode === "boolean" ? mode : String(evaluate(String(mode), {
            lookup: key => key === "matrix.shard" ? shard : key === "matrix.target" ? target : undefined,
            cancelled: false, needs: [],
          }).value) !== "false";
          const nativeBuild = job.startsWith("natives-build");
          if ((shard || nativeBuild) && typeof paths === "string") {
            if (nativeBuild) assert.equal(coneFor("linux-arm64"), true);
            const env = doc.jobs![job]!.env!;
            paths = String(evaluate(paths, {
              lookup: key => key === "matrix.shard" ? shard : key.startsWith("env.") ? env[key.slice(4)] : undefined,
              cancelled: false, needs: [],
            }).value);
          }
          if (job === "station-host-portable" && typeof paths === "string") {
            const expression = paths;
            const env = doc.jobs![job]!.env!;
            const pathsFor = (target: string) => evaluate(expression, {
              lookup: (key) => key === "matrix.target" ? target : key.startsWith("env.") ? env[key.slice(4)] : undefined,
              cancelled: false, needs: [],
            }).value;
            // ARM builds and packs the host. The x64 checkout also runs every E2E command below.
            cone = coneFor("linux-arm64");
            assert.equal(cone, false, job + " linux-arm64");
            selectedFiles = selected(String(pathsFor("linux-arm64")));
            portableX64 = false;
            casScope = "host";
            dirs = String(pathsFor("linux-arm64")).trim().split(/\s+/);
            seen.clear();
            for (const file of ["pion/client-core/test/ci-node-tmp.sh", "pion/station-host/scripts/build.sh",
              "scripts/acquire-shell-station.sh", "scripts/with-timeout.sh", "scripts/ci_mq_native_artifact.py",
              ".github/actions/node/action.yml", ".github/actions/pion-cas/action.yml"]) visit(file);
            for (const part of ["station-pion", "shell-station"]) {
              for (const [file] of nativeInputs(part)) visit(file);
            }
            portableX64 = true;
            paths = String(pathsFor("linux-x64"));
          }
          dirs = typeof paths !== "string" ? [] : sparseDirs(paths);
          const target = job === "natives-build" ? "linux-arm64" : "linux-x64";
          cone = coneFor(target);
          if (workflow === ".github/workflows/pipeline.yml" && job === "desktop-build" && typeof paths === "string") {
            assert.equal(cone, false);
            selectedFiles = selected(paths);
            for (const next of steps) if (!next.if?.includes("steps.mac-reuse.outputs.hit != 'true'")) checkHashes(next, selectedFiles);
          }
          seen.clear();
          if (mainCheckout) {
            assert.equal(mode, false, job);
            assert.equal(typeof paths, "string", job);
            selectedFiles = selected(String(paths));
            if (job.startsWith("c-sys-shims-")) {
              visit("pion/station/packages/host_shim/native/");
              visit("pion/station-main/packages/station_sys/native/");
            }
          }
          if (workflow === ".github/workflows/pipeline.yml" &&
              ["check-station", "check-station-pr", "station-win-arm64", "mac-build"].includes(job)) {
            assert.equal(cone, false, job);
            assert.equal(typeof paths, "string", job);
            selectedFiles = selected(String(paths));
            // The native binaries come from the cache. Their keys use the Git index, including sparse entries.
            for (const file of [".node-version", "package.json", "pnpm-lock.yaml", "cloud/pnpm-lock.yaml",
              "station/package.json", "station/pnpm-lock.yaml", "station/pnpm-workspace.yaml", "station/test/setup-env.mjs",
              "scripts/native.ts", "pion/rules/js/rules.wasm"]) visit(file);
            if (job.startsWith("check-station")) {
              // The PR job can select any test. Follow file imports and check the recursive source scans separately:
              // a URL for the Pion root does not require every app and client file below it.
              const pending = allFiles.filter(f => /^station\/test\/.*\.test\.ts$/.test(f));
              const checked = new Set<string>();
              for (const file of pending) {
                if (checked.has(file)) continue;
                checked.add(file);
                assert.ok(selectedFiles.has(file), job + " needs " + file);
                if (/\.(?:ts|m?js)$/.test(file)) {
                  for (const dep of dependencies(file)) if (trackedFiles.has(dep)) pending.push(dep);
                }
              }
              for (const file of allFiles) {
                if (/^pion\/station-host\/.*\.pion$/.test(file) && !file.endsWith("_test.pion")) visit(file);
              }
              for (const file of ["station/test/", "station/assets/", "pion/station/packages/",
                "pion/station-main/packages/", "pion/rules/packages/", "client/i18n/catalog/", "scripts/station-slice.sh",
                ".github/workflows/pion-station-main.yml", "pion/app/scripts/check-hygiene.sh",
                "pion/app/native/station_uninstall.h", "pion/app/native/station_uninstall_test.c"]) visit(file);
            } else {
              for (const file of ["station/assets/", "bin/", "scripts/installers.ts"]) visit(file);
              if (job === "mac-build") {
                visit("scripts/with-timeout.sh");
                visit("scripts/mq-mac-station-pion.sh");
                visit("scripts/ci_mq_native_artifact.py");
                visit("station/test/station-bundle-builders.test.ts");
              } else {
                for (const name of ["lifecycle", "turns", "terminal", "model_server"]) visit("pion/station-host/tests/windows_" + name + ".mjs");
                for (const name of ["runner-windows", "job-cli"]) visit("station/test/" + name + ".test.ts");
              }
            }
          }
          if (workflow === ".github/workflows/pipeline.yml" && typeof paths === "string" &&
              (job === "check-base" || job === "natives-build-linux" || job === "station-host-sessions" || job.startsWith("station-host-macos"))) {
            assert.equal(cone, false, job);
            selectedFiles = selected(paths);
            for (const file of [".node-version", "package.json"]) visit(file);
            const parts = job === "check-base" ? ["station-pion", "pion-reader", "shell-station", "mesh", "runner"]
              : nativeBuild ? ["station-pion", "pion-reader", "shell-station", "updater"]
              : job === "station-host-macos-build" ? ["runner", "shell-apple-station", "station-pion"]
              : ["runner", "cli", "shell-apple-station", "station-pion"];
            for (const part of parts) for (const [file] of nativeInputs(part)) visit(file);
            if (nativeBuild) {
              const updaterPaths = doc.jobs![job]!.env!.UPDATER_PATHS!;
              const prevCone = cone, prevSelected = selectedFiles, prevDirs = dirs;
              cone = false;
              selectedFiles = selected(updaterPaths);
              dirs = sparseDirs(updaterPaths);
              for (const [file] of nativeInputs("updater")) visit(file);
              for (const file of [
                ".node-version", "package.json",
                ".github/actions/node/action.yml",
                ".github/actions/setup-native-linux/action.yml",
                ".github/actions/pion-cas/action.yml",
                ".github/actions/pion-cas/hash.mjs",
                ".github/actions/pion-cas/inputs.json",
                "scripts/native.ts", "scripts/with-timeout.sh",
                "scripts/native-handoff.mjs", "scripts/ci_mq_native_artifact.py",
                "pion/updater/scripts/build.sh", "pion/updater/pion.lock",
                "pion/station/TOOLCHAIN", "pion/station/scripts/ensure-pionc.sh",
                "pion/station-host/pion.lock",
              ]) assert.ok(selectedFiles.has(file), `${job} UPDATER_PATHS needs ${file}`);
              cone = prevCone;
              selectedFiles = prevSelected;
              dirs = prevDirs;
            }
            if (job === "check-base") {
              // plan-covers walks manifests and test-sleeps opens tracked test sources.
              for (const file of allFiles) if (/^pion\/(.*\/)?(pion\.toml|tests\/.+)$/.test(file)) {
                assert.ok(selectedFiles.has(file), file);
              }
            }
            if (nativeBuild) {
              for (const file of allFiles) if (file.startsWith("pion/station-host/") && file.endsWith("/pion.lock")) visit(file);
            }
            if (job.startsWith("station-host-")) {
              const required = job === "station-host-macos-build"
                ? ["pion/station-host/", "station/assets/", "station/test/fake/"]
                : ["pion/station-host/", "station/assets/", "station/test/fake/", "station/test/fixtures/",
                  "station/test/golden-corpus/",
                  "station/test/front-wire-golden.json", "station/test/replica-patch-golden.json"];
              for (const file of required) visit(file);
              if (job !== "station-host-macos-build") {
                // Pion reads these two files as text. It does not run their imports.
                for (const file of ["station/test/golden-corpus-gates.test.ts", "station/side/pion-scale-gate.test.ts"]) {
                  assert.ok(selectedFiles.has(file), file);
                }
              }
            }
          }
          if (workflow === ".github/workflows/pion-ui.yml") {
            assert.equal(cone, false, job);
            assert.equal(typeof paths, "string", job);
            selectedFiles = selected(String(paths));
            // Check every tracked input to the workflow's hashFiles calls, including each lockfile
            // under a package. A missing file silently changes the cache key on the hosted runner.
            checkHashes(steps, selectedFiles);
            if (job !== "plan") visit("pion/app/TOOLCHAIN_SEED");
            visit("pion/app/TOOLCHAIN");
            if (job === "pion-ui-check") {
              visit(".github/test_win_warm.py");
              visit("scripts/native.ts");
              visit("shared/shapes/");
            }
            if (job === "pion-client-core-test" || job === "pion-client-core-contract") {
              for (const file of ["client/math/font.json", "pion/ui/packages/sf_assets_data/src/math_glyphs.gz",
                "pion/station/packages/sqlite_ffi/native/station_sqlite.c"]) visit(file);
            }
          }
          if (job === "station-host-portable" || job === "station-host-token" || shard.startsWith("blackbox-")) {
            assert.equal(cone, false, job);
            selectedFiles = selected(String(paths));
            for (const file of ["package.json", "pnpm-lock.yaml", "station/pnpm-lock.yaml", "cloud/pnpm-lock.yaml"]) visit(file);
            if (!shard) {
              visit("pion/app/TOOLCHAIN");
              visit("pion/client-core/pion.toml");
              visit("pion/client-core/pion.lock");
              const parts = ["mesh", "shell", "iroh-relay"];
              if (job === "station-host-portable") parts.push("station-pion", "shell-station");
              for (const part of parts) for (const [file] of nativeInputs(part)) visit(file);
            }
          }
          if (workflow === ".github/workflows/pion-station.yml" &&
              (job === "wait-shell" || job === "build-linux" || job.startsWith("gate-"))) {
            assert.equal(cone, false, job);
            selectedFiles = selected(String(paths));
            for (const file of rootFiles) if (!selectedFiles.has(file)) missing.add(workflow + " / " + job + " needs " + file);
            const gate = job.startsWith("gate-");
            for (const [file] of gate ? readerInputs : shellInputs) visit(file);
            if (job !== "wait-shell") {
              for (const file of ["station/pnpm-lock.yaml", "cloud/pnpm-lock.yaml"]) visit(file);
            }
            if (gate) {
              // The tests enumerate fixtures and read the browser hooks from Pion source.
              for (const dir of ["station/test/golden-corpus/", "station/test/fixtures/", "station/test/fake/",
                "pion/station-host/host_connects/src/"]) visit(dir);
              visit("station/test/setup-env.mjs");
              visit("pion/rules/js/rules.wasm");
            } else if (job === "build-linux") {
              for (const dir of ["pion/station/", "pion/station-test-harness/", "pion/base/", "pion/rules/"]) visit(dir);
            }
          }
          if (job === "station-host-token") {
            const manifest = "pion/station-host/tests/ci-tap-suites.json";
            visit(manifest);
            visit("pion/station-host/tests/ci-tap-suites.mjs");
            const suites = JSON.parse(readFileSync(join(root, manifest), "utf8")) as Record<string, { files: string[] }>;
            for (const [name, suite] of Object.entries(suites)) {
              if (name.startsWith("token:")) for (const file of suite.files) visit(file);
            }
            visit("pion/app/TOOLCHAIN");
            visit("e2e/pion-core-driver.ts");
            visit("station/test/fake/claude");
            visit("cloud/pnpm-lock.yaml");
          }
          if (job === "station-host-sessions") {
            for (const part of ["cli", "archive-rs", "shell-station"]) {
              for (const [file] of nativeInputs(part)) visit(file);
            }
            visit("station/assets/agents/colab-sandbox.mjs");
            visit("station/assets/screens/scrcpy-server");
            visit("station/test/fixtures/vault-vectors.json");
            visit("station/test/front-wire-golden.json");
            visit("station/test/replica-patch-golden.json");
          }
          if (job === "station-host-linux-bin") {
            // When host_token runs, station-host-linux-bin also builds fb241_pion_bridge from this emitter.
            visit("pion/client-core/test/fb241-core-pion-e2e.test.mjs");
            visit("pion/station/TOOLCHAIN");
            visit("pion/station-host/host_vault/tests/pion.lock");
          }
          if (job === "launcher-guards-and-harness") {
            // Toolchain restore key, and W10-0's two host fixtures (one the launcher's black box reads too).
            visit("pion/station-host/pion.lock");
            visit("pion/station-host/host_main/src/main.pion");
            visit("pion/station-host/host_upkeep/tests/integration.mjs");
          }
          if (shard || job === "station-host-engines" || job === "station-host-rows-parity") {
            for (const [file] of hostInputs) visit(file);
            visit("pion/station-host/tests/ci-tap-suites.mjs");
            visit("pion/station-host/tests/ci-tap-suites.json");
            visit("pion/rules/js/rules.wasm");
            visit("cloud/pnpm-lock.yaml");
            if (job === "station-host-rows-parity") {
              visit("pion/station/packages/builders_legacy/src/activity.pion");
              visit("pion/station/packages/builders_search/src/search_sidecar_epoch.pion");
            }
            if (shard.startsWith("blackbox-")) {
              // Match run-node-http-blackbox.mjs discovery, including suites absent from the manifest.
              const dir = "pion/station-host/tests/e2e";
              for (const name of readdirSync(join(root, dir))) {
                if (name.startsWith("blackbox-http-") && name.endsWith(".test.ts")) visit(posix.join(dir, name));
              }
              visit(manifest);
              // run-node-http-blackbox.mjs reads only suite_file and test_names from the manifest, never pion_refs,
              // so the shard needs no checkout of the referenced files: only check that each one exists.
              for (const file of pionTests) assert.ok(existsSync(join(root, file)), file);
            } else if (shard) {
              for (const file of ["pion/station-host/host_plugins/testdata/kv_counter.wasm",
                "pion/plugin_sdk/examples/kv_counter/manifest.json", "pion/plugin_sdk/examples/sched_vn_affinity/manifest.json",
                "pion/sched/packages/sched_plugin/testdata/sched_vn_affinity.wasm", "pion/sched/vectors/plugin_conformance.json"]) visit(file);
            }
          }
        }
        if (!dirs.length) return;
        if (selectedFiles && mainCheckout) checkHashes(step, selectedFiles);
        if (step.uses === "./.github/actions/setup") {
          pnpmScope = String(step.with?.["pnpm-cache-scope"] ?? "");
          setupNative = String(step.with?.native ?? false) !== "false";
        }
        if (selectedFiles && mainCheckout && step.uses === "./.github/actions/pion-cas") {
          const slot = String(step.with?.slot);
          casScope = slot.includes("station-host-token") ? "core" : /station-host|station-pion/.test(slot) ? "host" : "station";
        }
        if (step.uses?.startsWith("./" + prefix)) visit(posix.join(step.uses.slice(2 + prefix.length), "action.yml"));
        for (const line of (step.run ?? "").replaceAll("\\\n", " ").split("\n")) {
          if (/^\s*#/.test(line)) continue;
          // Directly or through scripts/git-sparse-expand.sh (which retries the lazy blob fetch).
          if (/\b(?:sparse-checkout|git-sparse-expand\.sh) disable\b/.test(line)) { dirs = []; break; }
          if (/scripts\/git-sparse-expand\.sh set\b/.test(line) && step.env?.SPARSE_PATHS) {
            visit("scripts/git-sparse-expand.sh");
            dirs = sparseDirs(step.env.SPARSE_PATHS);
            assert.ok(dirs.length);
            selectedFiles = selected(step.env.SPARSE_PATHS);
            seen.clear();
          }
          // A sparse checkout widened in place (`git sparse-checkout add /a/ /b`): the steps after it read those too.
          const added = line.match(/\b(?:sparse-checkout|git-sparse-expand\.sh) add\s+(.+)$/)?.[1];
          if (added) {
            dirs = [...dirs, ...added.trim().split(/\s+/).filter(p => !p.startsWith("-")).map(p => p.replace(/^\/|\/$/g, ""))];
            continue;
          }
          // The acquisition script can build these parts locally when the artifact is absent.
          if (line.includes("scripts/acquire-pipeline-natives.sh linux-x64")) {
            if (/\brunner\b/.test(line)) for (const [path] of runnerInputs) visit(path);
            if (/\blauncher\b/.test(line)) for (const [path] of launcherInputs) visit(path);
          }
          // The replica gate also passes test paths through a shell loop.
          if (workflow === ".github/workflows/pion-station.yml" && selectedFiles) {
            for (const [path] of line.matchAll(/(?:station\/test|pion\/station-host\/tests\/e2e)\/[\w.-]+\.test\.ts\b/g)) visit(path);
          }
          const cwd = line.match(/\bcd\s+([\w./-]+)\s*&&/)?.[1] ?? step["working-directory"] ?? ".";
          const shell = line.matchAll(/\b(?:bash|sh)\s+(?:-[\w-]+\s+)*["']?([\w./-]+\.sh)\b/g);
          const node = /\bnode\s/.test(line) ? line.matchAll(/(?:^|[\s"'=])([\w./-]+\.(?:ts|mjs))(?=[\s"')]|$)/g) : [];
          for (const m of [...shell, ...node]) {
            const file = posix.join(cwd, m[1]!);
            if (!file.startsWith(prefix)) continue;
            const local = file.slice(prefix.length);
            if (existsSync(join(root, local))) visit(local);
          }
        }
      }
      for (shard of job === "station-host-e2e" ? ["faults", "moves", "blackbox-0"] : [""]) {
        for (const step of steps) check(step);
      }
    }
  }
  assert.ok(!missing.size, [...missing].join("\n"));
});

// --- natives-mac / publish-mac -----------------------------------------------------------------------------------------
test("natives-mac and publish-mac build plan's Apple parts in one job and hand them on", () => {
  const jobs: [string, string, string][] = [["pipeline.yml", jobBlock(pipeline, "natives-mac"), "natives_mac_runner"], ["main-natives-linux.yml", jobBlock(mainNatives, "publish-mac"), "mac_runner"]];
  for (const [file, block, runner] of jobs) {
    assert.match(block, /^    timeout-minutes: 5$/m, file);
    assert.match(block, new RegExp(`runs-on: \\$\\{\\{ fromJSON\\(needs\\.plan\\.outputs\\.${runner}\\) \\}\\}`), file);
    assert.match(block, /MISSING_MAC: \$\{\{ needs\.plan\.outputs\.missing_mac_list \}\}/, file);
    assert.match(block, /contains\(needs\.plan\.outputs\.missing_mac_list, 'runner:'\) \|\| contains\(needs\.plan\.outputs\.missing_mac_list, 'launcher:'\)/, file);
    for (const step of ensureSteps(block)) assert.ok(step.includes(PION_TOKEN_ENV), `${file}: ensure has PION_TOKEN`);
  }
  assert.deepEqual(needsOf(jobBlock(pipeline, "natives-mac-reader")), ["plan"]);
  const natives = jobBlock(pipeline, "natives-mac");
  assert.match(natives, /MANIFEST: natives-mac\n/);
  assert.match(natives, /native-handoff\.mjs put "\$RUNNER_TEMP\/natives" "\$RUNNER_TEMP\/\$\{MANIFEST\}\.r2\.json"/);
  assert.match(natives, /name: "\$\{\{ env\.MANIFEST \}\}-\$\{\{ github\.sha \}\}"/);
  for (const job of ["check-mac", "desktop-build"]) assert.match(jobBlock(pipeline, job), /needs\.natives-mac\.result == 'success' && 'natives-mac' \|\| ''/, job);
  assert.match(jobBlock(mainNatives, "publish-mac-reader"), /needs: \[plan, publish-mac\]/);
});

test("only the prebuild workflow builds Rust native parts: no other job restores a Cargo target for one", () => {
  for (const [file, text] of [["pipeline.yml", pipeline], ["main-natives-linux.yml", mainNatives], ["pion-station.yml", pionStation]] as const) {
    assert.doesNotMatch(text, /native-(shell|mesh|rescue|mac)-cargo-/, file);
  }
  const lists = [...pipeline.matchAll(/^  BRANCH_\w+: (.+)$/gm)].flatMap((m) => m[1]!.split(" "));
  assert.ok(lists.length > 0);
  assert.deepEqual(lists.filter((p) => /^(shell|mesh|rescue|screen|archive-rs|station-load|iroh-wasm)/.test(p)), []);
});

test("only main's static web deployment saves the shared Brotli cache", () => {
  for (const [workflow, job] of [["pipeline", "static"], ["pipeline", "monoid-static"], ["pipeline", "deltas-web"], ["stable", "deltas-web"]] as const) {
    const steps = docs[`.github/workflows/${workflow}.yml`]!.jobs![job]!.steps!;
    const caches = steps.filter(step => step.with?.path === "${{ runner.temp }}/stillfail-web-br");
    const [restore, save] = caches;
    assert.equal(caches.length, job === "static" ? 2 : 1);
    assert.equal(restore?.uses, "actions/cache/restore@v6");
    assert.equal(restore?.with?.key, "web-br-q11-v1-${{ github.sha }}");
    assert.equal(restore?.with?.["restore-keys"], "web-br-q11-v1-");
    if (job === "static") {
      assert.equal(save?.uses, "actions/cache/save@v6");
      assert.equal(save?.with?.key, restore?.with?.key);
      assert.equal(save?.if, "github.ref == 'refs/heads/main' && needs.plan.outputs.web_beta == 'true' && steps.web-br-cache.outputs.cache-hit != 'true'");
      assert.equal(stepRuns(restore?.if, {}), false);
      assert.equal(stepRuns(restore?.if, { release_smoke: "true" }), true);
      assert.equal(stepRuns(restore?.if, { web_beta: "true" }), true);
    }
    if (job === "monoid-static") {
      assert.equal(stepRuns(restore?.if, { web_beta: "true" }), false);
      assert.equal(stepRuns(restore?.if, {}, { "parts.outputs.parts": "admin" }), false);
      assert.equal(stepRuns(restore?.if, { web_beta: "true" }, { "parts.outputs.parts": "web-beta" }), true);
    }
  }
});

test("a sparse checkout widened over the network retries its lazy blob fetch", () => {
  // `git sparse-checkout set|add|disable|reapply` in a blobless clone fetches the newly included blobs with no retries
  // of its own (one `curl 56` reset failed main's pion-station); scripts/git-sparse-expand.sh retries it. Only a local
  // one (GIT_NO_LAZY_FETCH=1, which never fetches) may call git directly.
  const dir = new URL("../.github/workflows/", import.meta.url);
  const bare = /\bgit\b(?:\s+-c\s+\S+)*\s+sparse-checkout\s+(?:set|add|disable|reapply)\b/;
  const wrapped: string[] = [];
  for (const name of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
    const lines = readFileSync(new URL(name, dir), "utf8").split("\n").map((line) => line.replace(/(?:^|\s)#.*$/, ""));
    for (const [i, line] of lines.entries()) {
      const op = line.match(/scripts\/git-sparse-expand\.sh (set|add|disable)\b/)?.[1];
      if (op) wrapped.push(`${name} ${op}`);
      if (!bare.test(line) || /\bGIT_NO_LAZY_FETCH=1\s+git\b/.test(line)) continue;
      assert.fail(`${name}:${i + 1}: use bash scripts/git-sparse-expand.sh instead: ${line.trim()}`);
    }
  }
  assert.ok(wrapped.includes("pipeline.yml set"));
  assert.ok(wrapped.includes("pion-station-main.yml add"));
  assert.ok(wrapped.filter((op) => op === "pion-station.yml set").length >= 2);
});

test("core workflows bound Git HTTP low-speed stalls at workflow level", () => {
  for (const name of ["pipeline.yml", "pion-ui.yml", "pion-station.yml", "pion-station-main.yml", "beta-station.yml"]) {
    const env = docs[`.github/workflows/${name}`]?.env;
    assert.ok(env, `${name}: missing top-level env block`);
    assert.ok(Number(env.GIT_HTTP_LOW_SPEED_LIMIT) > 0, `${name}: missing positive top-level env.GIT_HTTP_LOW_SPEED_LIMIT`);
    assert.ok(Number(env.GIT_HTTP_LOW_SPEED_TIME) > 0, `${name}: missing positive top-level env.GIT_HTTP_LOW_SPEED_TIME`);
  }
});

test("networked pionc fetch calls in workflows go through scripts/pion-fetch-retry.sh", () => {
  // Bare `pionc fetch` has no per-attempt timeout or retry, so one stalled git-remote-https connection hangs past a
  // 3m Pion job limit. Route networked fetches through scripts/pion-fetch-retry.sh; only explicit --offline calls stay direct.
  const dir = new URL("../.github/workflows/", import.meta.url);
  const bare = /(?:^|[\s"'/;(&|])(?:\$PIONC|\$\{PIONC\}|[\w./$-]*pionc(?:\.exe)?)["']?\s+fetch\b/;
  let wrapped = 0;
  for (const name of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
    const lines = readFileSync(new URL(name, dir), "utf8").split("\n").map((line) => line.replace(/(?:^|\s)#.*$/, ""));
    for (const [i, line] of lines.entries()) {
      if (/\bbash\s+(?:"?\$RUNNER_TEMP\/|scripts\/)pion-fetch-retry\.sh\b/.test(line)) wrapped++;
      if (!bare.test(line) || /\s--offline\b/.test(line)) continue;
      assert.fail(`${name}:${i + 1}: use bash scripts/pion-fetch-retry.sh instead: ${line.trim()}`);
    }
  }
  assert.ok(wrapped >= 15, `expected at least 15 workflow pionc fetches to use pion-fetch-retry.sh, saw ${wrapped}`);
});

test("stable.yml: station-natives-* restore R2-staged pipeline natives before toolchain setup", () => {
  const stableDoc = docs[".github/workflows/stable.yml"]!;
  const planJob = stableDoc.jobs!["plan"] as { outputs?: Record<string, string> };
  assert.equal(planJob.outputs?.pipeline_run, "${{ steps.plan.outputs.pipeline_run }}");

  const handoffSrc = readFileSync(new URL("../scripts/native-handoff.mjs", import.meta.url), "utf8");
  const handoffMatch = handoffSrc.match(/\/\^(natives[^\n]+)\\\.r2\\\.json\$\//);
  assert.ok(handoffMatch, "native-handoff.mjs manifest regex present");

  const jobs = [
    "station-natives-linux",
    "station-natives-linux-arm64",
    "station-natives-win",
    "station-natives-win-arm64",
    "station-natives-mac",
  ];
  for (const name of jobs) {
    const job = stableDoc.jobs![name] as {
      permissions?: Record<string, string>;
      steps?: Array<{ id?: string; name?: string; if?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, string> }>;
    };
    assert.equal(job.permissions?.contents, "write", `${name}: contents: write`);
    assert.equal(job.permissions?.actions, "read", `${name}: actions: read`);

    const steps = job.steps ?? [];
    const missingIdx = steps.findIndex((s) => s.id === "missing");
    const stagedIdx = steps.findIndex((s) => s.id === "staged");
    const ensureIdx = steps.findIndex((s) => s.name === "Build and publish what neither has");
    assert.ok(missingIdx >= 0, `${name}: missing step present`);
    assert.equal(stagedIdx, missingIdx + 1, `${name}: staged step runs right after missing`);
    assert.ok(ensureIdx > stagedIdx + 1, `${name}: toolchain steps sit between staged and ensure`);

    const staged = steps[stagedIdx]!;
    assert.equal(staged.if, "steps.missing.outputs.list != ''", `${name}: staged runs when missing list is non-empty`);
    assert.equal(staged.env?.PIPELINE_RUN, "${{ needs.plan.outputs.pipeline_run }}", `${name}: staged receives PIPELINE_RUN`);
    assert.equal(staged.env?.RELEASE_SHA, "${{ needs.plan.outputs.sha }}", `${name}: staged receives RELEASE_SHA`);
    assert.equal(staged.env?.MISSING, "${{ steps.missing.outputs.list }}", `${name}: staged receives MISSING`);

    const workflowRegexMatch = (staged.run ?? "").match(/manifest_re="\^(natives[^\n"]+)-\$\{RELEASE_SHA\}\$"/);
    assert.ok(workflowRegexMatch, `${name}: manifest_re present in staged step`);
    assert.equal(workflowRegexMatch![1], handoffMatch![1], `${name}: manifest_re stays in sync with scripts/native-handoff.mjs`);

    const toolchainSteps = steps.slice(stagedIdx + 1, ensureIdx);
    assert.ok(toolchainSteps.length > 0, `${name}: has toolchain setup steps`);
    for (const step of toolchainSteps) {
      assert.match(step.if ?? "", /steps\.staged\.outputs\.need_build != ''/, `${name}: toolchain step gated on staged need_build`);
      assert.doesNotMatch(step.if ?? "", /steps\.missing\.outputs\.list/, `${name}: toolchain step must not bypass staged need_build`);
      if (step.uses?.includes("setup-native-linux")) {
        assert.equal(step.with?.parts, "${{ steps.staged.outputs.need_build }}", `${name}: setup-native-linux receives need_build`);
      }
    }
    assert.equal(steps[ensureIdx]!.if, "steps.missing.outputs.list != ''", `${name}: ensure step still publishes restored inbox archives`);
  }
});

test("stable.yml: station-natives-* staged step sets STILLFAIL_NATIVE_INBOX and need_build fail-open", { skip: process.platform === "win32" }, () => {
  const stableDoc = docs[".github/workflows/stable.yml"]!;
  const linuxSteps = stableDoc.jobs!["station-natives-linux"]!.steps as Array<{ id?: string; run?: string }>;
  const stagedScript = linuxSteps.find((s) => s.id === "staged")?.run;
  assert.ok(stagedScript, "staged step script present");

  const sha = "a".repeat(40);
  const keyA = "1".repeat(24);
  const keyB = "2".repeat(24);
  const runCase = (opts: {
    pipelineRun: string;
    ghApiExit?: number;
    handoffExit?: number;
    restoredFiles?: string[];
  }) => {
    const dir = mkdtempSync(join(tmpdir(), "stable-staged-"));
    try {
      const binDir = join(dir, "bin");
      const runnerTemp = join(dir, "temp");
      const ghEnv = join(dir, "github_env");
      const ghOut = join(dir, "github_output");
      const targetLog = join(dir, "targets.txt");
      const downloadLog = join(dir, "downloads.txt");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(runnerTemp, { recursive: true });
      mkdirSync(join(dir, "scripts"), { recursive: true });
      writeFileSync(ghEnv, "");
      writeFileSync(ghOut, "");

      writeFileSync(join(dir, "scripts", "native.ts"), `
const [, , cmd, part, target] = process.argv;
if (cmd !== "key") process.exit(2);
if (part === "pion-reader" && target === "linux-x64") console.log(${JSON.stringify(keyA)});
else if (part === "launcher" && target === "win32-x64") console.log(${JSON.stringify(keyB)});
else process.exit(1);
`);

      const handoffStub = `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const [op, inbox, , flag, targets] = process.argv.slice(2);
if (op !== "get" || flag !== "--targets") process.exit(2);
writeFileSync(${JSON.stringify(targetLog)}, targets ?? "");
for (const name of ${JSON.stringify(opts.restoredFiles ?? [])}) writeFileSync(join(inbox, name), "tar");
process.exit(${opts.handoffExit ?? 0});
`;

      writeFileSync(join(binDir, "git"), `#!/usr/bin/env bash
if [ "$1" = "cat-file" ]; then exit 0; fi
if [ "$1" = "show" ]; then cat <<'EOF'
${handoffStub}
EOF
exit 0; fi
exit 0
`, { mode: 0o755 });

      writeFileSync(join(binDir, "gh"), `#!/usr/bin/env bash
if [ "$1" = "api" ]; then
  if [ "${opts.ghApiExit ?? 0}" != "0" ]; then echo "HTTP 403" >&2; exit ${opts.ghApiExit ?? 0}; fi
  printf '%s\\n' "natives-linux-x64-readers-${sha}" "natives-win32-x64-other-${sha}" "cloud-web-pion-${sha}"
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "download" ]; then
  art=""
  out=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -n) art="$2"; shift 2 ;;
      -D) out="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  printf '%s\\n' "$art" >> ${JSON.stringify(downloadLog)}
  printf '[]' > "$out/\${art%-${sha}}.r2.json"
  exit 0
fi
exit 1
`, { mode: 0o755 });

      const res = spawnSync("bash", ["-eo", "pipefail", "-c", stagedScript], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          RUNNER_TEMP: runnerTemp,
          GITHUB_ENV: ghEnv,
          GITHUB_OUTPUT: ghOut,
          GITHUB_SHA: sha,
          GITHUB_REPOSITORY: "AFK-surf/monoid",
          RELEASE_SHA: sha,
          PIPELINE_RUN: opts.pipelineRun,
          MISSING: " pion-reader:linux-x64 launcher:win32-x64",
        },
      });
      return {
        status: res.status,
        stdout: res.stdout,
        stderr: res.stderr,
        githubEnv: readFileSync(ghEnv, "utf8").trim(),
        githubOut: readFileSync(ghOut, "utf8").trim(),
        targets: existsSync(targetLog) ? readFileSync(targetLog, "utf8").trim() : "",
        downloads: existsSync(downloadLog) ? readFileSync(downloadLog, "utf8").trim().split("\n").filter(Boolean) : [],
        inbox: join(runnerTemp, "native-inbox"),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  // All missing parts restored: inbox exported, need_build empty, targets deduplicated, unrelated artifact ignored.
  const full = runCase({
    pipelineRun: "999",
    restoredFiles: [`pion-reader-linux-x64-${keyA}.tar.gz`, `launcher-win32-x64-${keyB}.tar.gz`],
  });
  assert.equal(full.status, 0, full.stderr);
  assert.equal(full.githubEnv, `STILLFAIL_NATIVE_INBOX=${full.inbox}`);
  assert.equal(full.githubOut, "need_build=");
  assert.equal(full.targets, "linux-x64,win32-x64");
  assert.deepEqual(full.downloads, [`natives-linux-x64-readers-${sha}`, `natives-win32-x64-other-${sha}`]);

  // Partial restore: inbox exported, only un-restored part remains in need_build.
  const partial = runCase({
    pipelineRun: "999",
    restoredFiles: [`pion-reader-linux-x64-${keyA}.tar.gz`],
  });
  assert.equal(partial.status, 0, partial.stderr);
  assert.equal(partial.githubEnv, `STILLFAIL_NATIVE_INBOX=${partial.inbox}`);
  assert.equal(partial.githubOut, "need_build=launcher:win32-x64");

  // Empty PIPELINE_RUN: skips API/download and falls back to building full missing list.
  const noRun = runCase({ pipelineRun: "" });
  assert.equal(noRun.status, 0, noRun.stderr);
  assert.equal(noRun.githubEnv, "");
  assert.equal(noRun.githubOut, "need_build=pion-reader:linux-x64 launcher:win32-x64");
  assert.deepEqual(noRun.downloads, []);

  // Fail-open when gh api or native-handoff.mjs fails: warns and falls back to cold build.
  const apiFail = runCase({ pipelineRun: "999", ghApiExit: 1 });
  assert.equal(apiFail.status, 0, apiFail.stderr);
  assert.match(apiFail.stdout, /::warning::staged natives: failed to list artifacts/);
  assert.equal(apiFail.githubEnv, "");
  assert.equal(apiFail.githubOut, "need_build=pion-reader:linux-x64 launcher:win32-x64");

  const r2Fail = runCase({ pipelineRun: "999", handoffExit: 1 });
  assert.equal(r2Fail.status, 0, r2Fail.stderr);
  assert.match(r2Fail.stdout, /::warning::staged natives: native-handoff\.mjs get failed/);
  assert.equal(r2Fail.githubEnv, "");
  assert.equal(r2Fail.githubOut, "need_build=pion-reader:linux-x64 launcher:win32-x64");
});

test("pion-ui: cold-pin CAS prewarm probes cache-matched-key, uses 1d artifact, feeds all 6 ui_suites jobs, and keeps sfreplay_flows 100% covered", () => {
  const planJob = jobBlock(pionUi, "plan");
  assert.match(planJob, /cold_ui_pin:\s*\$\{\{\s*steps\.cold-pin\.outputs\.cold_ui_pin\s*\}\}/);
  assert.match(planJob, /lookup-only:\s*true/);
  assert.match(planJob, /steps\.cas-probe\.outputs\.cache-matched-key/);

  const coldCas = jobBlock(pionUi, "pion-ui-cold-cas");
  assert.match(coldCas, /timeout-minutes:\s*3\b/);
  assert.match(coldCas, /needs\.plan\.outputs\.ui_suites == 'true' && needs\.plan\.outputs\.cold_ui_pin == 'true' && github\.event_name != 'schedule'/);
  assert.match(coldCas, /retention-days:\s*1\b/);
  assert.doesNotMatch(coldCas, /uses:\s*actions\/cache\/save@/);
  assert.match(coldCas, /name:\s*pion-ui-cold-cas\b/);

  const uiSuiteJobs = [
    "pion-app-sfpages",
    "pion-app-pages-test",
    "pion-app-ui-motion",
    "pion-app-pages-motion",
    "pion-app-realsize",
    "pion-app-replay-flows",
  ];
  for (const jobName of uiSuiteJobs) {
    const block = jobBlock(pionUi, jobName);
    assert.match(block, /needs:\s*\[plan,\s*pion-ui-cold-cas\]/, `${jobName} must depend on pion-ui-cold-cas`);
    assert.match(
      block,
      /\(needs\.pion-ui-cold-cas\.result == 'success' \|\| needs\.pion-ui-cold-cas\.result == 'skipped'\)/,
      `${jobName} must allow pion-ui-cold-cas success or skipped`,
    );
    assert.match(block, /if:\s*needs\.pion-ui-cold-cas\.result != 'success'/, `${jobName} must skip CAS cache restore when prewarmed`);
    assert.match(block, /if:\s*needs\.pion-ui-cold-cas\.result == 'success'[\s\S]*uses:\s*actions\/download-artifact@v8[\s\S]*name:\s*pion-ui-cold-cas/, `${jobName} must download pion-ui-cold-cas artifact`);
    assert.match(block, /COLD_CAS_PREWARMED:\s*\$\{\{\s*needs\.pion-ui-cold-cas\.result == 'success'\s*\}\}/, `${jobName} must bypass find -newer early-exit when prewarmed`);
  }

  const uiCheck = jobBlock(pionUi, "pion-ui-check");
  assert.match(uiCheck, /needs:\s*\[plan,\s*pion-ui-cold-cas\]/, "pion-ui-check must depend on pion-ui-cold-cas");
  assert.match(
    uiCheck,
    /\(needs\.pion-ui-cold-cas\.result == 'success' \|\| needs\.pion-ui-cold-cas\.result == 'skipped'\)/,
    "pion-ui-check must allow pion-ui-cold-cas success or skipped",
  );
  assert.match(uiCheck, /id:\s*cas-cache\n\s+if:\s*needs\.pion-ui-cold-cas\.result != 'success'/, "pion-ui-check must skip CAS cache restore when prewarmed");
  assert.match(
    uiCheck,
    /if:\s*needs\.pion-ui-cold-cas\.result == 'success'[\s\S]*uses:\s*actions\/download-artifact@v8[\s\S]*name:\s*pion-ui-cold-cas[\s\S]*tar --zstd -xf "\$RUNNER_TEMP\/cold-cas\/pion-ui-cold-cas\.tar\.zst" -C "\$HOME\/\.cache\/pion"[\s\S]*: > "\$RUNNER_TEMP\/pion-ui-cas-start"/,
    "pion-ui-check must download and unpack pion-ui-cold-cas before marking pion-ui-cas-start",
  );
  assert.match(
    uiCheck,
    /id:\s*save-budget\n\s+if:[^\n]*\(steps\.cas-cache\.outcome == 'success' \|\| needs\.pion-ui-cold-cas\.result == 'success'\) && steps\.cas-cache\.outputs\.cache-hit != 'true'/,
    "pion-ui-check save-budget must run when prewarmed cold CAS skipped cas-cache restore",
  );
  assert.match(
    uiCheck,
    /COLD_CAS_PREWARMED:\s*\$\{\{\s*needs\.pion-ui-cold-cas\.result == 'success'\s*\}\}[\s\S]*\[ "\$\{COLD_CAS_PREWARMED:-\}" != "true" \] && \[ -z "\$\(find/,
    "pion-ui-check must bypass find -newer early-exit when prewarmed",
  );

  const gate = jobBlock(pionUi, "pion-ui-gate");
  assert.match(gate, /- pion-ui-cold-cas\b/);
  assert.match(gate, /RES_COLD_CAS:\s*\$\{\{\s*needs\.pion-ui-cold-cas\.result\s*\}\}/);
  assert.match(gate, /"pion-ui-cold-cas:\$RES_COLD_CAS"/);

  // sfreplay_flows full coverage: 1,2,3,4/4 + 1/2 on replay-flows, 2/2 on realsize, none on pages-test or pages-motion.
  assert.match(jobBlock(pionUi, "pion-app-replay-flows"), /ci_run_replay_motion\.sh --fused 1,2,3,4\/4 1\/2/);
  assert.doesNotMatch(jobBlock(pionUi, "pion-app-pages-test"), /sfreplay_flows/);
  assert.match(jobBlock(pionUi, "pion-app-realsize"), /ci_run_replay_motion\.sh 2\/2/);
  assert.doesNotMatch(jobBlock(pionUi, "pion-app-pages-motion"), /sfreplay_flows/);
});

test("pion-ui-check: with no CAS of its own for the pin it takes pion-app-host-build's, and a run on main then saves its own", () => {
  // A pin bump whose first run on main misses the save leaves pion-ui-cas-linux-x64-v10 empty while ui-motion's slot is
  // full: plan's probe then says warm, no prewarm comes, and a job that knew its own slot alone built cold every run,
  // too late to save each time. Of the other slots host-build's holds the most of what this job compiles (163 of the 179
  // rows of its longest build; ui-motion's 44), and is saved by the same first run.
  const steps = docs[".github/workflows/pion-ui.yml"]!.jobs!["pion-ui-check"]!.steps!;
  const restore = steps.find((s) => s.id === "cas-cache")!;
  const save = steps.find((s) => s.name?.startsWith("Save Pion CAS"))!;
  const sha = "${{ steps.pin.outputs.pion_sha }}-";
  const lock = "${{ hashFiles('pion/ui/pion.lock', 'pion/app/pion.lock') }}-";
  const own = "pion-ui-cas-linux-x64-v10-";
  const host = "pion-ui-cas-host-linux-x64-v2-";
  assert.equal(restore.with!.key, `${own}${sha}${lock}\${{ steps.pin.outputs.src_hash }}`);
  // (only the exact key makes cache-hit true, so a run that took host-build's still saves this job's own under that key)
  assert.equal(save.with!.key, restore.with!.key);
  assert.equal(save.with!.path, restore.with!.path);
  const keys = String(restore.with!["restore-keys"]).trim().split("\n").map((k) => k.trim());
  // host-build saves with --drop-ssa --drop-bin, so any slot of this job's own for the compiler, other lockfiles' too,
  // goes before it: without ssa/ and bin/ the wasm32 builds start cold (~75 s). Its one key takes any lockfiles: one with
  // these named would have to stand before `${own}${sha}` (test_cas_restore_takes_the_same_lockfiles_first).
  assert.deepEqual(keys, [`${own}${sha}${lock}`, `${own}${sha}`, `${host}${sha}`]);
  // Each slot is one some job of this workflow saves, at the same path: actions/cache keys a cache's version
  // on its path, so another path would never match.
  const saved = Object.values(docs[".github/workflows/pion-ui.yml"]!.jobs!).flatMap((j) => j.steps ?? [])
    .filter((s) => s.uses === "actions/cache/save@v6");
  for (const key of keys) {
    assert.ok(key.includes(sha), `${key}: never another compiler's`);
    const slot = key.slice(0, key.indexOf("${{"));
    const writer = saved.filter((s) => String(s.with?.key).startsWith(`${slot}\${{`));
    assert.ok(writer.length > 0 && writer.every((s) => s.with!.path === restore.with!.path), `${slot} is saved here`);
  }
});

test("pion-ui-check: save-budget saves after another slot's restore or a prewarm, down to 15 s before the job's end", () => {
  const step = docs[".github/workflows/pion-ui.yml"]!.jobs!["pion-ui-check"]!.steps!.find((s) => s.id === "save-budget")!;
  const run = (c: { left: number; prewarmed?: boolean; built?: string }) => {
    const dir = mkdtempSync(join(tmpdir(), "ui-check-budget-"));
    try {
      const cas = join(dir, ".cache/pion/cas");
      for (const d of ["ssa", "bin", "obj", "sig", "ccver"]) mkdirSync(join(cas, d), { recursive: true });
      const marker = join(dir, "pion-ui-cas-start");
      writeFileSync(join(cas, "obj/restored"), "another job's row");
      writeFileSync(marker, "");
      if (c.built) writeFileSync(join(cas, c.built), "this run's row");
      const at = (f: string, t: number) => utimesSync(join(dir, f), t, t);
      at(".cache/pion/cas/obj/restored", 1000);
      at("pion-ui-cas-start", 2000);
      if (c.built) at(`.cache/pion/cas/${c.built}`, 3000);
      writeFileSync(join(dir, "out"), "");
      writeFileSync(join(dir, "pionc"), `#!/bin/sh\necho "$@" > "${dir}/packed"\n`, { mode: 0o755 });
      const r = spawnSync("bash", ["-e", "-c", `date() { echo 1000000; }\n${step.run}`], {
        encoding: "utf8",
        env: { PATH: process.env.PATH!, HOME: dir, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, "out"), PIONC: join(dir, "pionc"),
          JOB_START_EPOCH: "999800", JOB_END: String(1000000 + c.left), PION_CACHE_MAX_MB: "1024",
          COLD_CAS_PREWARMED: String(c.prewarmed ?? false) },
      });
      assert.equal(r.status, 0, r.stderr);
      return { out: readFileSync(join(dir, "out"), "utf8").trim().split("\n"), packed: existsSync(join(dir, "packed")) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const saves = { out: ["ok=true"], packed: true };
  const late = { out: ["skipped_budget=true", "ok=false"], packed: false };
  // The restored rows are older than the marker; what this job built over them is what it saves for.
  assert.deepEqual(run({ left: 24, built: "sig/new" }), saves);
  assert.deepEqual(run({ left: 15, built: "ssa/new" }), saves);
  assert.deepEqual(run({ left: 14, built: "sig/new" }), late);
  assert.deepEqual(run({ left: 60 }), { out: ["ok=false"], packed: false });
  // The prewarm's rows are not this slot's yet, whatever was built after them.
  assert.deepEqual(run({ left: 24, prewarmed: true }), saves);
  assert.deepEqual(run({ left: 14, prewarmed: true }), late);
});

test("pion-ui: merge_group cold-pin client-core CAS prewarm probes v2 prefix, writes reach sidecars, preserves testbin/.syms, and skips warm runs", () => {
  const planJob = jobBlock(pionUi, "plan");
  assert.match(planJob, /cold_client_core_pin:\s*\$\{\{\s*steps\.cold-core-pin\.outputs\.cold_client_core_pin\s*\}\}/);
  assert.match(
    planJob,
    /if:\s*\(steps\.plan\.outputs\.ui_suites == 'true' \|\| \(\(steps\.plan\.outputs\.client_core_test == 'true' \|\| steps\.plan\.outputs\.host_win == 'true'\) && github\.event_name == 'merge_group'\)\) && github\.event_name != 'schedule'/,
  );
  assert.match(
    planJob,
    /id:\s*core-cas-probe\n[\s\S]*?lookup-only:\s*true[\s\S]*?key:\s*pion-ui-cas-client-core-linux-x64-v2-\$\{\{\s*steps\.pin\.outputs\.pion_sha\s*\}\}-probe[\s\S]*?restore-keys:\s*\|\n\s*pion-ui-cas-client-core-linux-x64-v2-\$\{\{\s*steps\.pin\.outputs\.pion_sha\s*\}\}-/,
  );
  assert.match(planJob, /steps\.core-cas-probe\.outputs\.cache-matched-key/);

  const coreCold = jobBlock(pionUi, "pion-client-core-cold-cas");
  assert.match(coreCold, /timeout-minutes:\s*3\b/);
  assert.match(
    coreCold,
    /github\.event_name == 'merge_group' && needs\.plan\.result == 'success' && needs\.plan\.outputs\.client_core_test == 'true' && needs\.plan\.outputs\.cold_client_core_pin == 'true'/,
  );
  assert.match(coreCold, /ci_core_tests\.py" \\\n\s*--release --no-run --write-reach "\$RUNNER_TEMP\/no-run-reach\.json" --jobs "\$\(nproc\)" pion\/client-core/);
  assert.match(coreCold, /rm -f "\$RUNNER_TEMP\/no-run-reach\.json"/);
  assert.match(coreCold, /cache pack-ci --drop-ssa --used-since "\$JOB_START_EPOCH"/);
  assert.doesNotMatch(coreCold, /--drop-testbin|--drop-bin/);
  assert.match(coreCold, /retention-days:\s*1\b/);
  assert.match(coreCold, /if-no-files-found:\s*error\b/);
  assert.doesNotMatch(coreCold, /uses:\s*actions\/cache\/save@/);
  assert.match(coreCold, /name:\s*pion-client-core-cold-cas\b/);

  const coreTest = jobBlock(pionUi, "pion-client-core-test");
  assert.match(coreTest, /needs:\s*\[plan,\s*pion-client-core-cold-cas\]/);
  assert.match(
    coreTest,
    /\(needs\.pion-client-core-cold-cas\.result == 'success' \|\| needs\.pion-client-core-cold-cas\.result == 'skipped'\)/,
  );
  assert.match(coreTest, /id:\s*cas-cache\n\s*if:\s*needs\.pion-client-core-cold-cas\.result != 'success'/);
  assert.match(
    coreTest,
    /if:\s*needs\.pion-client-core-cold-cas\.result == 'success'[\s\S]*uses:\s*actions\/download-artifact@v8[\s\S]*name:\s*pion-client-core-cold-cas/,
  );
  assert.match(
    coreTest,
    /Keep a cut round's finished test objects from the orphan sweep\n\s*if:\s*steps\.cas-cache\.outputs\.cache-hit != 'true' && needs\.pion-client-core-cold-cas\.result != 'success'/,
  );

  const gate = jobBlock(pionUi, "pion-ui-gate");
  assert.match(gate, /- pion-client-core-cold-cas\b/);
  assert.match(gate, /RES_CORE_COLD_CAS:\s*\$\{\{\s*needs\.pion-client-core-cold-cas\.result\s*\}\}/);
  assert.match(gate, /"pion-client-core-cold-cas:\$RES_CORE_COLD_CAS"/);
});

test("pion-ui: merge_group cold-pin Windows CAS prewarm probes REST on main, avoids zstd/cache save, and wires both host jobs", () => {
  assert.ok(
    Buffer.byteLength(pionUi, "utf8") < 512000,
    `pion-ui.yml is ${Buffer.byteLength(pionUi, "utf8")} bytes (GitHub Actions hard limit: 512000 bytes)`,
  );
  const prewarmScript = readFileSync(
    new URL("../pion/app/scripts/ci_win_cold_cas_prewarm.sh", import.meta.url),
    "utf8",
  );
  assert.match(prewarmScript, /DEADLINE=150\b/);
  assert.match(prewarmScript, /PION_TARGET="amd64_win"/);
  assert.match(prewarmScript, /PION_TARGET="arm64_win"/);
  const stageFlag = '--target "$PION_TARGET" --emit-staticlib "$RUNNER_TEMP/prewarm-stillfail-${ARCH}.a" pion/app/packages/stillfail';
  const fullCmd = 'build-stillfail.sh windows "$RUNNER_TEMP/libstillfail_win_${ARCH}.a"';
  const stageIdx = prewarmScript.indexOf(stageFlag);
  const fullIdx = prewarmScript.indexOf(fullCmd);
  assert.ok(stageIdx >= 0, `ci_win_cold_cas_prewarm.sh: missing stillfail checkpoint (${stageFlag})`);
  assert.ok(fullIdx >= 0, `ci_win_cold_cas_prewarm.sh: missing full prewarm (${fullCmd})`);
  assert.ok(stageIdx < fullIdx, "ci_win_cold_cas_prewarm.sh: stillfail checkpoint must run before build-stillfail.sh windows");
  assert.match(prewarmScript, /if \[ "\$stage_rc" -ne 0 \] && \[ "\$stage_rc" -ne 124 \]; then[\s\S]*?exit 1/);
  assert.match(prewarmScript, /if \[ "\$rc" -ne 0 \] && \[ "\$rc" -ne 124 \]; then[\s\S]*?exit 1/);
  assert.match(prewarmScript, /taskkill \/\/F/);
  assert.match(prewarmScript, /-newer "\$RUNNER_TEMP\/cas-build-start"/);
  assert.match(prewarmScript, /cache pack-ci --drop-ssa --drop-testbin --drop-bin "\$\{used_since\[@\]\}"/);
  assert.match(prewarmScript, /if \[ "\$rc" -eq 0 \]; then\s+used_since=\(--used-since "\$JOB_START_EPOCH"\)/);
  assert.doesNotMatch(prewarmScript, /check-native-host\.sh|fetch-webview2|win_native_tests|zstd/);

  const planJob = jobBlock(pionUi, "plan");
  assert.match(planJob, /cold_win_x64_pin:\s*\$\{\{\s*steps\.cold-win-pin\.outputs\.cold_win_x64_pin\s*\}\}/);
  assert.match(planJob, /cold_win_arm64_pin:\s*\$\{\{\s*steps\.cold-win-pin\.outputs\.cold_win_arm64_pin\s*\}\}/);
  assert.doesNotMatch(planJob, /pion-ui-cas-host-win/);
  assert.match(planJob, /id:\s*cold-win-pin[\s\S]*GH_TOKEN:\s*\$\{\{\s*github\.token\s*\}\}[\s\S]*ci_plan_pion_ui\.py --probe-win-cas --github-output "\$GITHUB_OUTPUT"/);

  const gate = jobBlock(pionUi, "pion-ui-gate");
  for (const [hostJob, coldJob, arch, cap, gateEnv] of [
    ["pion-app-host-windows", "pion-app-host-windows-cold-cas", "x64", "400", "RES_HOST_WIN_COLD_CAS"],
    ["pion-app-host-windows-arm64", "pion-app-host-windows-arm64-cold-cas", "arm64", "400", "RES_HOST_WIN_ARM64_COLD_CAS"],
  ] as const) {
    const cold = jobBlock(pionUi, coldJob);
    assert.match(cold, /timeout-minutes:\s*3\b/, coldJob);
    assert.match(cold, /runs-on:\s*windows-latest\b/, coldJob);
    assert.match(cold, new RegExp(`PION_CACHE_MAX_MB:\\s*"${cap}"`), coldJob);
    assert.match(
      cold,
      new RegExp(`github\\.event_name == 'merge_group' && needs\\.plan\\.result == 'success' && needs\\.plan\\.outputs\\.host_win == 'true' && needs\\.plan\\.outputs\\.cold_win_${arch}_pin == 'true'`),
      coldJob,
    );
    assert.match(cold, new RegExp(`run:\\s*bash pion/app/scripts/ci_win_cold_cas_prewarm\\.sh ${arch}\\b`), coldJob);
    assert.doesNotMatch(cold, /check-native-host\.sh|fetch-webview2|win_native_tests|zstd/, coldJob);
    assert.doesNotMatch(cold, /uses:\s*actions\/cache\/save@/, coldJob);
    assert.match(cold, /uses:\s*actions\/upload-artifact@v7/, coldJob);
    assert.match(cold, new RegExp(`name:\\s*pion-app-host-win-${arch}-cold-cas\\b`), coldJob);
    assert.match(cold, /compression-level:\s*1\b/, coldJob);
    assert.match(cold, /retention-days:\s*1\b/, coldJob);
    assert.match(cold, /if-no-files-found:\s*error\b/, coldJob);

    const host = jobBlock(pionUi, hostJob);
    assert.match(host, new RegExp(`PION_CACHE_MAX_MB:\\s*"${cap}"`), hostJob);
    assert.match(host, new RegExp(`needs:\\s*\\[plan,\\s*${coldJob}\\]`), hostJob);
    assert.match(host, new RegExp(`\\(needs\\.${coldJob}\\.result == 'success' \\|\\| needs\\.${coldJob}\\.result == 'skipped'\\)`), hostJob);
    assert.match(host, new RegExp(`id:\\s*cas-cache\\n\\s*if:\\s*needs\\.${coldJob}\\.result != 'success'`), hostJob);
    assert.match(
      host,
      new RegExp(`if:\\s*needs\\.${coldJob}\\.result == 'success'[\\s\\S]*uses:\\s*actions\\/download-artifact@v8[\\s\\S]*name:\\s*pion-app-host-win-${arch}-cold-cas`),
      hostJob,
    );
    assert.match(host, new RegExp(`Unpack prewarmed cold Windows ${arch === "x64" ? "x64" : "ARM64"} CAS[\\s\\S]*cas`), hostJob);

    assert.match(gate, new RegExp(`- ${coldJob}\\b`), coldJob);
    assert.match(gate, new RegExp(`${gateEnv}:\\s*\\$\\{\\{\\s*needs\\.${coldJob}\\.result\\s*\\}\\}`), coldJob);
    assert.match(gate, new RegExp(`"${coldJob}:\\$${gateEnv}"`), coldJob);
  }
});

test("pion-ui: test_check_android_java whole-lane path gate fails closed and keeps full input list", () => {
  const planJob = jobBlock(pionUi, "plan");
  assert.match(planJob, /py_java:\s*\$\{\{\s*steps\.py-java\.outputs\.py_java\s*\}\}/);
  assert.match(planJob, /id:\s*py-java\n/);
  assert.match(planJob, /changed\.z\.ok/);
  assert.match(planJob, /sys\.exit\(1 if hit else 0\)/);
  assert.match(planJob, /then\s*\n\s*echo "py_java=false" >> "\$GITHUB_OUTPUT"\s*\n\s*else\s*\n\s*echo "py_java=true" >> "\$GITHUB_OUTPUT"/);
  for (const required of [
    "pion/app/scripts/check-android-java.py",
    "pion/app/scripts/test_check_android_java.py",
    "pion/app/scripts/android-pion.sh",
    "pion/app/scripts/env.sh",
    "pion/app/pion.lock",
    ".github/workflows/pion-ui.yml",
    "pion/app/android/",
  ]) {
    assert.ok(planJob.includes(required), `py-java gate missing input ${required}`);
  }
  const uiCheck = jobBlock(pionUi, "pion-ui-check");
  assert.match(uiCheck, /PY_JAVA:\s*\$\{\{\s*needs\.plan\.outputs\.py_java\s*\}\}/);
  assert.ok(uiCheck.includes('if [ "${PY_JAVA:-true}" = "false" ]; then skipped py_java; fi'));
  const skipBody = uiCheck.match(/skipped\(\) \{([^}]+)\}/)?.[1];
  assert.ok(skipBody, "missing early Python skip helper");
  assert.ok(skipBody.includes('echo "$1: skipped (unchanged inputs)" > "$rtmp/$1.log"'));
  assert.ok(skipBody.includes('echo "$1: skipped" > "$rtmp/t_$1.txt"'));
  assert.doesNotMatch(uiCheck, /STILLFAIL_SKIP_ANDROID_JAVA_E2E/);
  // Host build reuses plan.outputs.py_java fail-closed to skip Android Java cache restore and compile gate when inputs are unchanged.
  const hostBuild = jobBlock(pionUi, "pion-app-host-build");
  assert.match(hostBuild, /id:\s*android-java-cache\n\s+if:\s*needs\.plan\.result != 'success' \|\| needs\.plan\.outputs\.py_java != 'false'/);
  assert.match(hostBuild, /PY_JAVA:\s*\$\{\{\s*needs\.plan\.outputs\.py_java\s*\}\}/);
  assert.match(hostBuild, /"\$\{PY_JAVA:-true\}"\s*=\s*"false"/);
  assert.match(hostBuild, /Phase Android Java compile gate: skipped \(unchanged inputs\)/);
  assert.doesNotMatch(hostBuild, /STILLFAIL_SKIP_ANDROID_JAVA_E2E/);
});

test("hardened checkout steps bound promisor hangs with 1m timeout, .git cleanup, and retry", () => {
  const fullWorkflows = new Set([
    ".github/workflows/pion-station-main.yml",
    ".github/workflows/pion-ui.yml",
    ".github/workflows/preview.yml",
    ".github/workflows/beta-station.yml",
  ]);
  const checkedWorkflows = [...fullWorkflows, ".github/workflows/pipeline.yml"];
  let hardenedCount = 0;

  for (const wf of checkedWorkflows) {
    const doc = docs[wf];
    assert.ok(doc?.jobs, `${wf}: missing parsed jobs`);
    for (const [jobName, job] of Object.entries(doc.jobs)) {
      const steps = job.steps ?? [];
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i]!;
        if (step.id === "checkout" || step.id === "checkout-main") {
          hardenedCount++;
          const isSeeded = step.uses === undefined && step.shell === "bash" && step.env?.SEED_DIR === ".git-pack-seed";
          assert.ok(
            step.uses === "actions/checkout@v7" || isSeeded,
            `${wf} / ${jobName}: id=${step.id} must use actions/checkout@v7 or seeded bash checkout`,
          );
          assert.equal(step["timeout-minutes"], 1, `${wf} / ${jobName}: primary checkout must set timeout-minutes: 1`);
          assert.equal(step["continue-on-error"], true, `${wf} / ${jobName}: primary checkout must set continue-on-error: true`);

          const expectedIf = step.if
            ? (step.if.includes("||") ? `(${step.if}) && steps.${step.id}.outcome != 'success'` : `${step.if} && steps.${step.id}.outcome != 'success'`)
            : `steps.${step.id}.outcome != 'success'`;
          const expectedRm = isSeeded
            ? "rm -rf .git .git-pack-seed"
            : step.with?.path ? `rm -rf ${step.with.path}/.git` : "rm -rf .git";

          const cleanup = steps[i + 1];
          assert.ok(cleanup, `${wf} / ${jobName}: missing cleanup step after id=checkout`);
          assert.equal(cleanup.if, expectedIf, `${wf} / ${jobName}: cleanup if mismatch`);
          assert.equal(cleanup.shell, "bash", `${wf} / ${jobName}: cleanup must set shell: bash`);
          assert.equal(cleanup.run?.trim(), expectedRm, `${wf} / ${jobName}: cleanup must run ${expectedRm}`);

          const retry = steps[i + 2];
          assert.ok(retry, `${wf} / ${jobName}: missing retry checkout step after cleanup`);
          assert.equal(retry.uses, "actions/checkout@v7", `${wf} / ${jobName}: retry must use actions/checkout@v7`);
          assert.equal(retry.if, expectedIf, `${wf} / ${jobName}: retry if mismatch`);
          assert.equal(retry["timeout-minutes"], 1, `${wf} / ${jobName}: retry checkout must set timeout-minutes: 1`);
          assert.notEqual(retry["continue-on-error"], true, `${wf} / ${jobName}: retry checkout must fail closed`);
          if (isSeeded) {
            assert.equal(retry.with?.["sparse-checkout-cone-mode"], false, `${wf} / ${jobName}: seeded retry must be non-cone`);
            assert.equal(retry.with?.["sparse-checkout"], step.env?.INPUT_SPARSE_CHECKOUT, `${wf} / ${jobName}: seeded sparse-checkout mismatch`);
          } else {
            assert.deepEqual(retry.with, step.with, `${wf} / ${jobName}: retry checkout with: must match primary`);
          }
          i += 2;
          continue;
        }
        if (step.uses?.startsWith("actions/checkout@")) {
          if (fullWorkflows.has(wf) || step.with?.["sparse-checkout"] !== undefined) {
            assert.fail(`${wf} / ${jobName}: step ${i + 1} (${step.uses}) must use id: checkout timeout+retry guard`);
          }
        }
      }
    }
  }
  assert.ok(hardenedCount >= 90, `expected >= 90 hardened checkout steps across the 5 workflows, got ${hardenedCount}`);
});

test("beta-station plans and waits for natives from the sparse checkout", () => {
  assert.doesNotMatch(betaStation, /git-sparse-expand\.sh/);
  const jobs = docs[".github/workflows/beta-station.yml"]!.jobs!;
  for (const name of ["plan", "wait-natives", "station"]) {
    const checkouts = jobs[name]!.steps!.filter((s) => s.uses?.startsWith("actions/checkout@"));
    assert.equal(checkouts.length, 2, name);
    for (const step of checkouts) {
      assert.equal(step.with?.["sparse-checkout-cone-mode"], false);
      assert.deepEqual(String(step.with?.["sparse-checkout"]).trim().split("\n"),
        name === "station" ? ["/.github/actions/node/", "/.github/release.sh", "/scripts/", "/shared/", "/.node-version"] :
        ["/.github/actions/node/", "/scripts/", "/.node-version", "/package.json", "/pion/station/TOOLCHAIN"]);
    }
  }
});

test("each station shard downloads only delta inputs and shares one worker pool", () => {
  const macBlock = jobBlock(betaStation, "deltas-station-mac");
  const otherBlock = jobBlock(betaStation, "deltas-station-other");
  const deltaScript = readFileSync(new URL("../scripts/station-deltas.sh", import.meta.url), "utf8");
  assert.equal(docs[".github/workflows/beta-station.yml"]!.jobs!["deltas-station"], undefined);
  assert.ok(deltaScript.includes("win32-*) ext=zip ;; *) ext=tar.gz ;;"));
  assert.ok(deltaScript.includes('STILLFAIL_UNSTAGE_MATCH="stillfail-station-$p.$ext"'));
  assert.doesNotMatch(deltaScript, /tar\.xz/);
  assert.ok(deltaScript.includes('STILLFAIL_HAND_EXPECT_SHA256="${2:?'));
  assert.ok(deltaScript.includes('restore mac "${MAC_DIGEST:-}" "${MAC_HAND:-}"'));
  assert.ok(deltaScript.includes('restore other "${OTHER_DIGEST:-}" "${OTHER_HAND:-}"'));
  assert.ok(deltaScript.includes('--station-build "$BUILD_NUMBER" --channel beta'));
  assert.ok(deltaScript.includes('platform_args+=(--platform "$p" --expect-sha256 "$p=${hashes[$p]}")'));
  assert.ok(deltaScript.includes('(unset CLOUDFLARE_API_TOKEN; bash scripts/with-timeout.sh "@$deadline_end" node scripts/release-deltas.ts'));
  assert.equal(deltaScript.match(/node scripts\/release-deltas\.ts/g)?.length, 1);
  assert.match(deltaScript, /node scripts\/release-deltas\.ts .*"\$\{platform_args\[@\]\}"/);
  assert.equal(deltaScript.match(/release-put\.sh --files/g)?.length, 2);

  assert.deepEqual(needsOf(macBlock), ["plan", "wait-natives", "station-mac-pack"]);
  assert.deepEqual(needsOf(otherBlock), ["plan", "station-other"]);
  assert.match(macBlock, /PART: station-darwin-arm64/);
  assert.match(macBlock, /PLATFORMS: "darwin-arm64"/);
  assert.doesNotMatch(macBlock, /OTHER_HAND|STATION_LINUX|STATION_WIN32/);
  assert.doesNotMatch(otherBlock, /MAC_HAND|STATION_MAC_SHA256/);
  assert.deepEqual([...otherBlock.matchAll(/- name: (\S+)\n +platforms: "([^"]+)"/g)].map(m => m.slice(1)), [
    ["linux-x64-win32-arm64", "linux-x64 win32-arm64"],
    ["linux-arm64-win32-x64", "linux-arm64 win32-x64"],
  ]);
  for (const block of [macBlock, otherBlock]) {
    assert.match(block, /run: bash scripts\/station-deltas\.sh/);
    assert.doesNotMatch(block, /pion\/app\/android|tar\.xz/);
    assert.match(block, /compression-level: 0/);
  }
  const opts = { outputs: { station: "true" } };
  for (const result of ["success", "skipped", "failure", "cancelled"]) {
    assert.equal(evalStationJob("deltas-station-mac", { "station-mac-pack": result }, opts), result === "success");
    assert.equal(evalStationJob("deltas-station-mac", { "wait-natives": result }, opts), ["success", "skipped"].includes(result));
    assert.equal(evalStationJob("deltas-station-other", { "station-other": result }, opts), result === "success");
    assert.equal(evalStationJob("deltas-station-other", { "station-mac": result, "station-mac-pack": result, "wait-natives": result }, opts), true);
  }
});

const deltaScript = readFileSync(new URL("../scripts/station-deltas.sh", import.meta.url), "utf8");
for (const shard of [
  { label: "mac", platforms: ["darwin-arm64"], handEnv: "MAC" },
  { label: "other", platforms: ["linux-x64", "win32-arm64"], handEnv: "OTHER" },
] as const) {
  for (const mode of ["success", "retry", "wrong hash"]) {
    test(`station delta archive upload (${shard.label}): ${mode}`, { skip: process.platform !== "linux" }, t => {
      const dir = mkdtempSync(join(tmpdir(), "delta-upload-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      mkdirSync(join(dir, "scripts"));
      writeFileSync(join(dir, "scripts/station-deltas.sh"), deltaScript, { mode: 0o755 });
      const digest = createHash("sha256").update("package").digest("hex");
      const extOf = (p: string) => (p.startsWith("win32-") ? "zip" : "tar.gz");
      const keys = shard.platforms.map((p) => `station/archive/beta/42-${digest}-${p}.${extOf(p)}`);
      const fragments = shard.platforms.map((p) => `station-beta.deltas.${p}.json`);
      const script = (name: string, body: string) => writeFileSync(join(dir, "scripts", name), body);
      script("with-timeout.sh", 'shift; exec "$@"');
      script("release-put.sh", `set -eu
test "$CLOUDFLARE_API_TOKEN" = fixture
case "$1" in
  --unhand) test "$3" = "${shard.handEnv.toLowerCase()}"; mkdir -p "$2/beta" ;;
  --unstage) printf package > "$2/beta/$STILLFAIL_UNSTAGE_MATCH" ;;
  --files)
    cd "$2"
    echo "$2" >> "$RUNNER_TEMP/calls"
    if [ "$2" = "$RUNNER_TEMP/archives" ]; then
      for key in ${keys.join(" ")}; do test "$(cat "$key")" = package; done
      if [ "$MODE" = retry ]; then exit 1; fi
    fi
    for file in station/archive/beta/*; do
      [ -f "$file" ] || continue
      echo "$file" >> "$RUNNER_TEMP/uploaded"
      rm "$file"
    done ;;
  *) exit 2 ;;
esac`);
      script("release-deltas.ts", `import { mkdirSync, writeFileSync } from "node:fs";
if ("CLOUDFLARE_API_TOKEN" in process.env) process.exit(1);
mkdirSync("deltas/station/archive/beta", { recursive: true });
for (const key of ${JSON.stringify(keys)}) {
  writeFileSync("deltas/" + key, "package");
  writeFileSync("deltas/" + key + ".delta", "delta");
}
for (const frag of ${JSON.stringify(fragments)}) {
  writeFileSync("deltas/" + frag, "{}");
}`);
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH, RUNNER_TEMP: dir, BUILD_NUMBER: "42", MODE: mode,
        PLATFORMS: shard.platforms.join(" "), CLOUDFLARE_API_TOKEN: "fixture",
      };
      if (shard.handEnv === "MAC") {
        env.MAC_HAND = "mac";
        env.MAC_DIGEST = "digest";
        env.STATION_MAC_SHA256 = mode === "wrong hash" ? "0".repeat(64) : digest;
      } else {
        env.OTHER_HAND = "other";
        env.OTHER_DIGEST = "digest";
        env.STATION_LINUX_X64_SHA256 = mode === "wrong hash" ? "0".repeat(64) : digest;
        env.STATION_WIN32_ARM64_SHA256 = mode === "wrong hash" ? "0".repeat(64) : digest;
      }
      execFileSync("bash", ["scripts/station-deltas.sh"], { cwd: dir, env });
      if (mode === "wrong hash") {
        assert.ok(!existsSync(join(dir, "calls")));
        assert.deepEqual(readdirSync(join(dir, "deltas")), []);
        return;
      }
      assert.equal(readFileSync(join(dir, "calls"), "utf8"), `${dir}/archives\n${dir}/deltas\n`);
      const expected = keys.flatMap((k) => [k, k + ".delta"]).sort();
      assert.deepEqual(readFileSync(join(dir, "uploaded"), "utf8").trim().split("\n").sort(), expected);
      for (const frag of fragments) {
        assert.equal(readFileSync(join(dir, "deltas", frag), "utf8"), "{}");
      }
      assert.deepEqual(readdirSync(join(dir, "deltas/station/archive/beta")), []);
    });
  }
}

// The directory actions/upload-artifact drops from several paths: the longest one all of them share, a pattern
// counting from the directory before its first wildcard.
function artifactRoot(paths: string[]): string {
  assert.ok(paths.length > 1, "one path alone has a root of its own");
  const parts = paths.map(path => {
    const all = path.split("/");
    const wild = all.findIndex(part => /[*?[]/.test(part));
    return wild < 0 ? all : all.slice(0, wild);
  });
  const differs = parts[0]!.findIndex((part, i) => parts.some(other => other[i] !== part));
  return parts[0]!.slice(0, differs < 0 ? undefined : differs).join("/");
}

test("artifactRoot shrinks and grows with the paths uploaded", () => {
  assert.equal(artifactRoot(["pion/app/out/*.exe", "pion/app/e2e/win"]), "pion/app");
  assert.equal(artifactRoot(["pion/app/out/*.exe", "pion/app/e2e/win", "pion/updater/native"]), "pion");
  assert.equal(artifactRoot(["pion/app/out/*.exe", "pion/app/out/*.sha256"]), "pion/app/out");
});

test("preview runs the ARM64 installer from the build artifact with its relative inputs", t => {
  const jobs = docs[".github/workflows/preview.yml"]!.jobs!;
  const name = "app-windows-arm64-${{ github.sha }}";
  const upload = jobs["windows-arm64"]!.steps!.find(s => s.uses?.startsWith("actions/upload-artifact@") && s.with?.name === name);
  const paths = String(upload?.with?.path).trim().split("\n");
  assert.deepEqual(paths, [
    "pion/app/out/setup-arm64/*.exe", "pion/app/out/setup-arm64/*.exe.raw.sha256",
    "pion/app/out/reports-arm64/reports_test_win-arm64.exe", "pion/app/out/reports-arm64/reports_test_win-x64.exe",
    "pion/app/e2e/win", "pion/app/scripts/waitfor.mjs",
  ]);
  const steps = jobs["windows-arm64-setup"]!.steps!;
  assert.match(steps[0]!.run!, /Add-MpPreference -ExclusionPath/);
  assert.ok(!steps.some(s => s.uses?.startsWith("actions/checkout@") || s.run?.includes("rm -rf .git")));
  const download = steps.find(s => s.uses?.startsWith("actions/download-artifact@"));
  assert.equal(download?.with?.name, name);
  // Where an uploaded path is once downloaded, under runner.temp: the steps below must read it there.
  const root = artifactRoot(paths);
  const into = String(download?.with?.path).replace(/^\$\{\{ runner\.temp \}\}\//, "");
  const landed = (path: string) => posix.join(into, posix.relative(root, path));
  assert.equal(landed("pion/app"), "setup/app");
  const runs = steps.map(s => s.run).join("\n");
  for (const path of paths.slice(2, 4)) assert.ok(runs.includes(`"$RUNNER_TEMP/${landed(path)}"`));
  assert.ok(runs.includes('exe=$(ls "$RUNNER_TEMP"/setup/app/out/setup-arm64/stillfail-setup-*.exe)'));
  assert.ok(runs.includes('bash "$RUNNER_TEMP/setup/app/e2e/win/setup.sh" "$exe"'));
  const logs = steps.find(s => s.uses?.startsWith("actions/upload-artifact@"));
  assert.deepEqual(String(logs?.with?.path).trim().split("\n"), [
    "${{ runner.temp }}/setup/app/out/setup-arm64/*.log", "${{ runner.temp }}/setup/app/out/setup-arm64/result.txt",
  ]);

  const dir = mkdtempSync(join(tmpdir(), "arm64-setup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const path of paths.slice(4)) cpSync(join(import.meta.dirname, "..", path), join(dir, landed(path)), { recursive: true });
  const d = join(dir, "setup/app/e2e/win");
  const setup = readFileSync(join(d, "setup.sh"), "utf8");
  assert.ok(setup.includes('"$D/../../scripts/waitfor.mjs"'));
  assert.ok(existsSync(join(d, "../../scripts/waitfor.mjs")));
});

test("preview publishes each successful Windows build only on main pushes", () => {
  const preview = readFileSync(new URL("../.github/workflows/preview.yml", import.meta.url), "utf8");
  const jobs = docs[".github/workflows/preview.yml"]!.jobs!;
  assert.match(jobBlock(preview, "windows-arm64-setup"), /^    needs: windows-arm64$/m);
  assert.deepEqual(jobs["publish-win"]!.steps, jobs["publish-win-arm64"]!.steps);
  const events = [["push", "main"], ["push", "topic"], ["pull_request", "main"], ["workflow_dispatch", "main"]] as const;
  for (const [part, build] of [["win", "windows"], ["win-arm64", "windows-arm64"]] as const) {
    const block = jobBlock(preview, `publish-${part}`);
    assert.equal(block.match(/^    needs: (.+)$/m)?.[1], build);
    const job = jobs[`publish-${part}`]!;
    assert.equal(job.env?.PART, part);
    const downloads = job.steps!.filter(s => s.uses?.startsWith("actions/download-artifact@"));
    assert.equal(downloads.length, 1);
    const download = downloads[0]!;
    assert.equal(download.if, undefined);
    assert.equal(download.with?.name, "preview-${{ env.PART }}-${{ github.sha }}");
    assert.equal(download.with?.path, "${{ runner.temp }}/${{ env.PART }}/hand");
    const name = String(download.with?.name).replace("${{ env.PART }}", part);
    assert.ok(jobs[build]!.steps!.some(s => s.uses?.startsWith("actions/upload-artifact@") && s.with?.name === name));
    const publish = job.steps!.at(-1)!;
    assert.equal(publish.if, undefined);
    assert.equal(publish.run?.trim(), 'STILLFAIL_CACHE="$RUNNER_TEMP/$PART" bash pion/app/scripts/beta.sh publish-windows "$PART" 4');

    const condition = jobIf(block);
    for (const result of ["success", "failure", "skipped", "cancelled"]) {
      for (const [event, ref] of events) for (const owner of ["AFK-surf", "fork"]) for (const cancelled of [false, true]) {
        const values: Record<string, string> = {
          "github.repository_owner": owner, "github.ref": "refs/heads/" + ref, "github.event_name": event,
          [`needs.${build}.result`]: result,
        };
        const expected = !cancelled && owner === "AFK-surf" && event === "push" && ref === "main" && result === "success";
        assert.equal(runs(condition, { needs: [result], cancelled, lookup: key => values[key] }), expected);
      }
    }
  }
});

test("preview Windows jobs use depth-1 non-cone sparse checkout, overlap pre-build lookups fail-closed, save caches on main only, and beta.sh reuses setup.raw concurrently", () => {
  const preview = readFileSync(new URL("../.github/workflows/preview.yml", import.meta.url), "utf8");
  const jobs = docs[".github/workflows/preview.yml"]!.jobs!;
  const requiredSparseLines = [
    "/.node-version",
    "/package.json",
    "/pion/station/pion.toml",
    "/pion/plugin_registry/pion.toml",
    "/pion/plugin_sdk/pion.toml",
    "!/pion/app/e2e/*",
    "/pion/app/e2e/win/",
    "!/pion/app/screens/",
    "!/pion/app/android/",
    "!/pion/app/ios/",
    "!/pion/client-core/test/",
    "!*_test.pion",
    "/pion/app/packages/core/src/no_engine_native_test.pion",
    "/pion/app/packages/core/src/pion_client_core_e2e_test.pion",
    "/pion/app/packages/sf_smoke/src/core_bridge_test.pion",
    "/pion/app/packages/sfreplay/src/platform_native_test.pion",
    "/pion/app/packages/sfscreens/src/platform_native_test.pion",
    "/pion/app/packages/stillfail/src/crash_pending_test.pion",
  ];
  assert.match(jobBlock(preview, "linux"), /sparse-checkout: &preview-app-paths/);
  for (const jobName of ["windows", "windows-arm64"] as const) {
    const steps = jobs[jobName]!.steps!;
    const checkouts = steps.filter(s => s.uses?.startsWith("actions/checkout@"));
    assert.equal(checkouts.length, 2, `${jobName} should have primary + retry checkout`);
    for (const co of checkouts) {
      assert.equal(co.with?.["fetch-depth"], 1, `${jobName} checkout must use fetch-depth: 1`);
      assert.equal(co.with?.["sparse-checkout-cone-mode"], false, `${jobName} checkout must disable cone mode`);
      const lines = String(co.with?.["sparse-checkout"]).trim().split("\n").map(l => l.trim());
      for (const req of requiredSparseLines) {
        assert.ok(lines.includes(req), `${jobName} sparse-checkout missing ${req}`);
      }
    }
    const idx = (pred: (s: Step) => boolean) => steps.findIndex(pred);
    const iMqStart = idx(s => s.id === "mq-prebuilt-start");
    const iNodeStart = idx(s => s.id === "native-keys-start");
    const iMsvc = idx(s => s.uses === "./.github/actions/msvc");
    const iNk = idx(s => s.id === "native-keys");
    const iNatCache = idx(s => s.id === "win-natives-cache");
    const iMqCollect = idx(s => s.id === "mq-prebuilt");
    const iPionUi = idx(s => s.id === "pion-ui");
    const iCleanup = idx(s => s.name === "Unfinished background helpers, stopped");
    assert.ok(iMqStart >= 0 && iMqStart < iMsvc, `${jobName} mq-prebuilt-start must run before msvc`);
    assert.ok(iNodeStart >= 0 && iNodeStart < iMsvc, `${jobName} native-keys-start must run before msvc`);
    assert.ok(iNk > iMsvc && iNk < iNatCache, `${jobName} native-keys collect must sit between msvc and cache restore`);
    assert.ok(iMqCollect > iMsvc && iMqCollect < iPionUi, `${jobName} mq-prebuilt collect must run before pion-ui`);
    assert.ok(iCleanup > iMqCollect && String(steps[iCleanup]!.if).includes("always()"), `${jobName} must stop unfinished helpers on always()`);
    assert.match(steps[iMqStart]!.run!, /--depth=16 --filter=blob:none --no-tags origin "\$head_sha"/);
    assert.match(steps[iMqStart]!.run!, /M_OUT="\$RUNNER_TEMP\/mq-win-(?:x64|arm64)-job\/out"/);
    assert.match(steps[iMqStart]!.run!, /--github-output "\$M_OUT"/);
    assert.match(steps[iMqStart]!.run!, /\n  \(\n[\s\S]*\n  \) > "\$M\/log" 2>&1 \|\| rc=\$\?/);
    assert.match(steps[iNodeStart]!.run!, /\n  \(\n[\s\S]*\n  \) > "\$K\/log" 2>&1 \|\| rc=\$\?/);
    const nodeStep = steps.find(s => s.uses === "./.github/actions/node");
    assert.ok(nodeStep, `${jobName} should use ./.github/actions/node`);
    assert.equal(nodeStep.with?.["allow-preinstalled"], "true", `${jobName} should reuse preinstalled Node 24.x`);
    assert.match(steps[iMqCollect]!.run!, /\[ "\$rc" = 0 \]/);
    assert.match(steps[iMqCollect]!.run!, /grep -q '\^hit=' "\$M\/out"/);
    assert.match(steps[iNk]!.run!, /\[ "\$rc" != 0 \] \|\| \[ ! -s "\$K\/key" \]/);
    for (const s of steps) {
      if (s.uses === "actions/cache@v6" || s.uses === "actions/cache/save@v6") {
        assert.match(String(s.if), /github\.ref == 'refs\/heads\/main'/, `${jobName} cache save step must be main-only`);
      }
    }
  }
  const beta = readFileSync(new URL("../pion/app/scripts/beta.sh", import.meta.url), "utf8");
  const winFn = beta.split("\nwin() {\n")[1]!.split("\n}\n")[0]!;
  assert.match(winFn, /if \[ -s "\$setup\.raw" \]; then\n\s+cp "\$setup\.raw" "\$exe\.raw" && raw=\$exe\.raw\n\s+elif \[ "\$arch" = x64 \] && "\$exe" --raw "\$exe\.raw"/);
  assert.match(winFn, /release-deltas\.ts" --zst "\$raw" "\$RELEASE_DIR\/\$part\/\$name\.raw\.zst" &/);
  assert.match(winFn, /wait "\$zst_pid" \|\| zst_rc=\$\?/);
  assert.match(winFn, /\[ "\$sign_rc" = 0 \] \|\| exit "\$sign_rc"/);
  assert.match(winFn, /\[ "\$cp_rc" = 0 \] \|\| exit "\$cp_rc"/);
  assert.match(winFn, /\[ "\$zst_rc" = 0 \] \|\| exit "\$zst_rc"/);
});

test("plan overlaps full-tree fetch and base guards with natives, preserves set -e, cleans up on early exit, and propagates each failure", () => {
  const planJob = jobBlock(pipeline, "plan");
  assert.ok(!planJob.includes("      - name: Inline lightweight guards"));
  const block = planJob.split("      - id: natives\n")[1]!.split("      # On main, restore cached Windows Pion updaters")[0]!;
  assert.match(block, /STILLFAIL_CHECK_PART: ts/);
  assert.match(block, /STILLFAIL_NO_PREP: '1'/);
  assert.match(block, /STILLFAIL_CHECK_BASE_RUNS: \$\{\{ steps\.plan\.outputs\.check_base \}\}/);
  assert.match(block, /PLAN_CHECK_BASE: \$\{\{ steps\.plan\.outputs\.check_base \}\}/);
  assert.match(block, /PLAN_CHECK_LINUX: \$\{\{ steps\.plan\.outputs\.check_linux \}\}/);
  assert.match(block, /PLAN_RANGE: \$\{\{ steps\.plan\.outputs\.range \}\}/);
  assert.match(block, /MINI1: \$\{\{ vars\.MINI1 \}\}/);
  assert.match(block, /^        run: bash scripts\/plan-job\.sh$/m);
  const rawScript = readFileSync(new URL("../scripts/plan-job.sh", import.meta.url), "utf8");
  assert.match(rawScript, /\[ "\$GITHUB_REF" != refs\/heads\/main \] && \[ "\$GITHUB_EVENT_NAME" != workflow_dispatch \] && \{ \[ "\$\{PLAN_CHECK_BASE:-\}" = false \] \|\| \[ "\$\{PLAN_CHECK_LINUX:-\}" = false \]; \}/);
  assert.match(rawScript, /^# >>> natives\n[\s\S]*\n# <<< natives$/m);
  const scriptWithStub = (nativesBody: string) =>
    rawScript.replace(/# >>> natives\n[\s\S]*?\n# <<< natives/, `# >>> natives\n${nativesBody}\n# <<< natives`);
  const repoRoot = join(import.meta.dirname, "..");
  const dir = mkdtempSync(join(tmpdir(), "inline-guards-"));
  try {
    for (const linux of ["true", "false"]) for (const fail of ["", "stable", "changelog", "undone", "fetch", "hang", "hang-once", "sparse", "ts"]) {
      if (linux === "true" && (fail === "fetch" || fail.startsWith("hang") || fail === "sparse" || fail === "ts")) continue;
      const body = scriptWithStub("echo natives-ran >> \"$RUNNER_TEMP/trace\"\necho natives-ran\ntouch \"$RUNNER_TEMP/natives-ran\"");
      const r = spawnSync("bash", ["-euo", "pipefail", "-c", `
        sleep() { :; }
        timeout() {
          [ "$1 $2 $3 $4" = "-k 5 45 git" ] || return 2
          shift 3
          case "$FAIL" in
            hang) echo fetch >> "$RUNNER_TEMP/trace"; return 124 ;;
            hang-once) if [ ! -e "$RUNNER_TEMP/hung" ]; then : > "$RUNNER_TEMP/hung"; echo fetch >> "$RUNNER_TEMP/trace"; return 124; fi ;;
          esac
          "$@"
        }
        git() {
          case "$1" in
            merge-base) echo parent ;;
            rev-parse) echo tree ;;
            -c)
              while [ "\${1:-}" = -c ]; do shift 2; done
              if [ "$1" = fetch ]; then
                echo fetch >> "$RUNNER_TEMP/trace"
                echo fetch
                [ "$FAIL" != fetch ]
              elif [ "$1" = sparse-checkout ] && [ "$2" = disable ]; then
                [ -f "$RUNNER_TEMP/natives-ran" ] || { echo sparse-before-natives >> "$RUNNER_TEMP/trace"; exit 9; }
                echo sparse >> "$RUNNER_TEMP/trace"
                echo sparse
                [ "$FAIL" != sparse ]
              else return 2; fi ;;
            *) return 0 ;;
          esac
        }
        guard() { echo "$1" >> "$RUNNER_TEMP/trace"; echo "$1"; [ "$1" != "$FAIL" ]; }
        python3() { [ "$*" = "-m unittest discover -s .github -p test_stable_plan.py" ] && guard stable; }
        node() { [ "$*" = "scripts/changelog.ts --refuse parent..HEAD" ] && guard changelog; }
        sh() {
          case "$*" in
            "scripts/undone.sh parent HEAD") guard undone ;;
            "scripts/check.sh full parent..head") guard ts ;;
            *) return 2 ;;
          esac
        }
        ${body}
      `], { cwd: repoRoot, encoding: "utf8", env: { ...process.env, RUNNER_TEMP: dir, GITHUB_REF: "refs/pull/1/merge", GITHUB_EVENT_NAME: "pull_request", FAIL: fail, PLAN_CHECK_BASE: "false", PLAN_CHECK_LINUX: linux, PLAN_RANGE: "parent..head" } });
      const trace = existsSync(join(dir, "trace")) ? readFileSync(join(dir, "trace"), "utf8").trim().split("\n").filter(Boolean) : [];
      rmSync(join(dir, "trace"), { force: true });
      rmSync(join(dir, "natives-ran"), { force: true });
      rmSync(join(dir, "hung"), { force: true });
      assert.equal(r.status, fail && fail !== "hang-once" ? 1 : 0, r.stderr + r.stdout);
      assert.deepEqual(r.stdout.match(/^tree-fetch: .*$/gm) ?? [], {
        fetch: [1, 2, 3].map((i) => `tree-fetch: attempt ${i} of 3 failed (exit 1)`),
        hang: [1, 2, 3].map((i) => `tree-fetch: attempt ${i} of 3 was still running after 45 s: stopped`),
        "hang-once": ["tree-fetch: attempt 1 of 3 was still running after 45 s: stopped"],
      }[fail] ?? []);
      const want = linux === "true"
        ? ["changelog", "natives-ran", "stable", "undone"]
        : fail === "fetch" || fail === "hang"
          ? ["changelog", "fetch", "fetch", "fetch", "natives-ran", "stable", "undone"]
          : fail === "hang-once"
            ? ["changelog", "fetch", "fetch", "natives-ran", "sparse", "stable", "ts", "undone"]
          : fail === "sparse"
            ? ["changelog", "fetch", "natives-ran", "sparse", "stable", "undone"]
            : ["changelog", "fetch", "natives-ran", "sparse", "stable", "ts", "undone"];
      assert.deepEqual([...trace].sort(), want, `linux=${linux} fail=${fail}`);
      if (linux === "false" && fail === "") {
        assert.ok(trace.indexOf("fetch") < trace.indexOf("sparse"), "fetch before sparse");
        assert.ok(trace.indexOf("natives-ran") < trace.indexOf("sparse"), "natives before sparse");
        assert.ok(trace.indexOf("sparse") < trace.indexOf("ts"), "sparse before ts");
      }
      if (fail === "fetch" || fail === "hang") assert.ok(!trace.includes("sparse") && !trace.includes("ts"), "fetch failure skips sparse and ts");
      if (fail === "sparse") assert.ok(!trace.includes("ts"), "sparse failure skips ts");
    }

    // Verify early failure inside the natives subshell keeps set -e active and kills the in-flight fetch child.
    const pidFile = join(dir, "fetch.pid");
    const readyFifo = join(dir, "fetch.ready");
    execFileSync("mkfifo", [readyFifo]);
    const body = scriptWithStub('read -r _ < "$READY_FIFO"\nfalse\necho SHOULD_NOT_RUN');
    const r = spawnSync("bash", ["-euo", "pipefail", "-c", `
      timeout() { shift 3; "$@"; }
      git() {
        case "$1" in
          merge-base) echo parent ;;
          rev-parse) echo tree ;;
          -c)
            while [ "\${1:-}" = -c ]; do shift 2; done
            if [ "$1" = fetch ]; then
              exec /bin/sh -c 'echo "$$" > "$PID_FILE"; echo ready > "$READY_FIFO"; exec sleep 30'
            fi ;;
          *) return 0 ;;
        esac
      }
      python3() { return 0; }
      node() { return 0; }
      sh() { return 0; }
      ${body}
    `], { cwd: repoRoot, encoding: "utf8", timeout: 10000, env: { ...process.env, RUNNER_TEMP: dir, GITHUB_REF: "refs/pull/1/merge", GITHUB_EVENT_NAME: "pull_request", PID_FILE: pidFile, READY_FIFO: readyFifo, PLAN_CHECK_BASE: "false", PLAN_CHECK_LINUX: "false", PLAN_RANGE: "parent..head" } });
    assert.equal(r.signal, null, "expected early natives failure test not to time out");
    assert.notEqual(r.status, 0, "expected early natives failure to exit non-zero");
    assert.ok(!r.stdout.includes("SHOULD_NOT_RUN"), "set -e must stay active inside the natives subshell");
    assert.ok(existsSync(pidFile), "expected background fetch stub to record its PID");
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(pid > 0, "expected positive fetch PID");
    assert.throws(() => process.kill(pid, 0), "expected background fetch child to be terminated on cleanup");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("plan names the base owner and only check-linux can skip its check cache", () => {
  const plan = jobBlock(pipeline, "plan");
  assert.ok(plan.includes("STILLFAIL_CHECK_BASE_RUNS: ${{ steps.plan.outputs.check_base }}"));
  for (const output of ["check_linux_cache", "check_linux_bounded"]) {
    assert.ok(plan.includes(output + ": ${{ steps.plan.outputs." + output + " }}"));
  }
  const linux = jobBlock(pipeline, "check-linux");
  const cache = linux.split(/^      - /m).filter(s => s.includes("~/.cache/stillfail-check"));
  assert.equal(cache.length, 4);
  for (const step of cache) assert.ok(step.includes("if: needs.plan.outputs.check_linux_cache != 'false'"));
  assert.ok(jobBlock(pipeline, "plan").includes("bash scripts/git-history.sh main"));
  assert.ok(!jobBlock(pipeline, "plan").includes("git-history.sh --bounded"));
  const base = jobBlock(pipeline, "check-base");
  assert.ok(base.includes("bash scripts/git-history.sh --undone main"));
  assert.ok(base.includes("bash scripts/git-history.sh --tags main"));
  assert.ok(base.includes("bash scripts/git-history.sh main"));
  assert.ok(!base.includes("git-history.sh --bounded"));
});

test("monoid.yml default parts exist in cloud/deploy.py and its parts step rejects unknown or empty parts", () => {
  const doc = docs[".github/workflows/monoid.yml"]!;
  const input = (doc.on ?? doc.true)?.workflow_dispatch?.inputs?.parts;
  assert.ok(input?.default && input.description);
  assert.doesNotMatch(input.description, /\bshare\b/);
  const parts = input.default.trim().split(/\s+/);
  assert.ok(parts.length > 0);
  assert.ok(!parts.includes("share"));

  const deployParts = JSON.parse(execFileSync("python3", [
    "-c",
    'import importlib.util, json; s = importlib.util.spec_from_file_location("deploy", "cloud/deploy.py"); m = importlib.util.module_from_spec(s); s.loader.exec_module(m); print(json.dumps(list(m.PARTS)))',
  ], { cwd: join(import.meta.dirname, ".."), encoding: "utf8", env: { ...process.env, STILLFAIL_CLOUD: "" } })) as string[];
  const known = new Set(deployParts);
  for (const part of parts) assert.ok(known.has(part), `unknown default part in monoid.yml: ${part}`);

  const script = doc.jobs!.deploy!.steps!.find((s) => s.id === "parts")!.run!;
  const dir = mkdtempSync(join(tmpdir(), "monoid-parts-"));
  try {
    const out = join(dir, "out");
    const run = (raw: string) => {
      writeFileSync(out, "");
      return {
        res: spawnSync("bash", ["--noprofile", "--norc", "-eu", "-c", script], {
          cwd: dir,
          encoding: "utf8",
          env: { ...process.env, BASH_ENV: "", ENV: "", RAW_PARTS: raw, GITHUB_OUTPUT: out },
        }),
        output: readFileSync(out, "utf8"),
      };
    };

    const ok = run(input.default);
    assert.equal(ok.res.status, 0, ok.res.stderr);
    assert.equal(ok.output, "has_relay=true\nhas_api=true\nstatic_core_parts=web web-beta preview\nhas_admin=true\n");

    const all = run(deployParts.join(" "));
    assert.equal(all.res.status, 0, all.res.stderr);
    assert.equal(all.output, "has_relay=true\nhas_api=true\nstatic_core_parts=web web-beta preview status site site-beta\nhas_admin=true\n");

    for (const [bad, want] of [["relay api share admin", "share"], ["*", "*"]] as const) {
      const r = run(bad);
      assert.equal(r.res.status, 1, `expected failure for ${bad}`);
      assert.equal(r.res.stderr.trim(), `::error::unknown deploy part: ${want}`);
      assert.equal(r.output, "");
    }
    for (const empty of ["", "   "]) {
      const r = run(empty);
      assert.equal(r.res.status, 1, `expected failure for ${JSON.stringify(empty)}`);
      assert.match(r.res.stderr, /::error::deploy parts must not be empty/);
      assert.equal(r.output, "");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy-enterprise.yml deploys org only to monoid and rejects org on stillfail", () => {
  const doc = docs[".github/workflows/deploy-enterprise.yml"]!;
  const inputs = (doc.on ?? doc.true)?.workflow_dispatch?.inputs;
  assert.match(inputs?.target?.description ?? "", /\borg\b.*\bmonoid\b/i);
  assert.match(inputs?.cloud?.description ?? "", /\borg\b.*\bmonoid\b/i);

  const steps = doc.jobs!.deploy!.steps!;
  assert.ok(!steps.some((s) => s.name === "Deploy org to stillfail"));
  for (const name of [
    "Deploy api to stillfail",
    "Deploy admin to stillfail",
    "Deploy api to monoid",
    "Deploy admin to monoid",
  ]) {
    assert.ok(steps.some((s) => s.name === name), name);
  }

  const orgSteps = steps.filter((s) => /deploy-enterprise\.sh[^\n]*\borg\b/.test(s.run ?? ""));
  assert.equal(orgSteps.length, 1);
  const org = orgSteps[0]!;
  assert.equal(org.name, "Deploy org to monoid");
  assert.equal(org.env?.STILLFAIL_CLOUD, "monoid");

  const guard = steps.find((s) => s.if?.includes("inputs.target == 'org'") && s.if?.includes("inputs.cloud == 'stillfail'"));
  assert.ok(guard, "missing fail-fast guard for target=org and cloud=stillfail");
  assert.ok(guard.run, "fail-fast guard must define run");
  const checkoutIdx = steps.findIndex((s) => s.uses?.startsWith("actions/checkout"));
  assert.ok(checkoutIdx >= 0 && steps.indexOf(guard) < checkoutIdx);

  const targets = ["all", "api-admin", "api", "admin", "org"];
  const clouds = ["both", "stillfail", "monoid"];
  for (const target of targets) {
    for (const cloud of clouds) {
      const evalCtx = (monoidCi: string): Ctx => {
        const values: Record<string, string> = {
          "inputs.target": target,
          "inputs.cloud": cloud,
          "vars.MONOID_CI": monoidCi,
        };
        return { cancelled: false, needs: [], lookup: (path) => values[path] };
      };
      assert.equal(
        runs(guard.if, evalCtx("on")),
        target === "org" && cloud === "stillfail",
        `guard mismatch for target=${target} cloud=${cloud}`,
      );
      for (const monoidCi of ["on", "off", ""]) {
        const wantOrg = (target === "all" || target === "org") && (cloud === "monoid" || (cloud === "both" && monoidCi === "on"));
        assert.equal(
          runs(org.if, evalCtx(monoidCi)),
          wantOrg,
          `org mismatch for target=${target} cloud=${cloud} MONOID_CI=${monoidCi}`,
        );
      }
    }
  }

  const res = spawnSync("bash", ["--noprofile", "--norc", "-eu", "-c", guard.run], {
    encoding: "utf8",
    env: { ...process.env, BASH_ENV: "", ENV: "" },
  });
  assert.equal(res.status, 1);
  assert.equal(res.stderr.trim(), "::error::org console only deploys to monoid (org.monoid.build)");
});

test("pion-ui: linux-linker action, py_plan/py_sharded/py_git_mq fail-closed gates, and strict main-only save guards", () => {
  const planJob = jobBlock(pionUi, "plan");
  const uiCheck = jobBlock(pionUi, "pion-ui-check");
  const gateSpecs = [
    {
      out: "py_plan",
      id: "py-plan",
      env: "PY_PLAN",
      inputs: [
        ".github/workflows/pion-ui.yml",
        ".github/workflows/testflight.yml",
        "pion/app/scripts/ci_plan_pion_ui.py",
        "pion/app/scripts/test_ci_plan_pion_ui.py",
        "pion/app/scripts/build-stillfail.sh",
        "pion/app/scripts/check-toolchain.sh",
        "scripts/native.ts",
        ".github/actions/",
        "pion/app/web/",
        "/pion.toml",
        "/pion.lock",
      ],
    },
    {
      out: "py_sharded",
      id: "py-sharded",
      env: "PY_SHARDED",
      inputs: [
        "pion/app/scripts/ci_run_sharded_tests.py",
        "pion/app/scripts/test_ci_run_sharded_tests.py",
        "pion/app/scripts/replay-flows-weights.json",
        "pion/app/TOOLCHAIN",
        "pion/app/TOOLCHAIN_SEED",
        "pion/app/scripts/check-toolchain.sh",
        "pion/app/scripts/ci_build_pion_toolchain.sh",
        "pion/app/packages/sfreplay_flows/",
        ".github/actions/linux-linker/",
      ],
    },
    {
      out: "py_git_mq",
      id: "py-git-mq",
      env: "PY_GIT_MQ",
      inputs: [
        "pion/app/scripts/ci_mq_artifact.py",
        "pion/app/scripts/test_ci_mq_artifact.py",
        "pion/app/scripts/ci_mac_reuse.py",
        "pion/app/scripts/test_ci_mac_reuse.py",
        "pion/app/scripts/ci_plan_pion_ui.py",
        "scripts/git-sparse-expand.sh",
        "scripts/with-timeout.sh",
        ".github/workflows/pipeline.yml",
        "pion/updater/packages/",
        "pion/base/packages/base_codec/",
        ".github/actions/natives/",
      ],
    },
    {
      out: "py_git_co",
      id: "py-git-co",
      env: "PY_GIT_CO",
      inputs: [
        "pion/app/scripts/test_prune_pion_git_cache.py",
        "pion/app/scripts/prune_pion_git_cache.py",
        "pion/app/scripts/test_pion_git_checkouts.py",
        "pion/app/scripts/pion_git_checkouts.sh",
        "pion/app/scripts/win_git_cache.py",
        ".github/ensure-win-unzip.sh",
        ".github/workflows/pion-ui.yml",
        ".github/actions/pion-ui/action.yml",
        "pion/app/pion.lock",
        "pion/ui/pion.lock",
      ],
    },
    {
      out: "py_git_sh",
      id: "py-git-sh",
      env: "PY_GIT_SH",
      inputs: [
        "pion/app/scripts/check-shell-syntax.py",
        "pion/app/scripts/test_check_shell_syntax.py",
        ".github/workflows/pion-ui.yml",
        'p.startswith("pion/app/scripts/") and p.endswith(".sh")',
      ],
    },
    {
      out: "core_calls",
      id: "core-calls",
      env: "CORE_CALLS",
      inputs: [
        "pion/app/pion.lock",
        "pion/base/packages/shell/native/win_pthread.h",
        ".github/workflows/pion-ui.yml",
        "pion/client-core/packages/core_runtime/native/",
        "pion/client-core/packages/core_abi/native/",
      ],
    },
    {
      out: "static_b",
      id: "static-b",
      env: "STATIC_B",
      inputs: [
        "pion/client-core/packages/core_runtime/native/core_data_dir.h",
        ".github/workflows/pion-ui.yml",
        "pion/client-core/packages/core_abi/native/",
        "pion/app/packages/core/native/",
        "pion/app/packages/sfreplay/native/",
        "pion/app/packages/sfscreens/native/",
        "pion/app/packages/stillfail/native/",
        "pion/app/packages/stillfail_host/native/",
        "pion/app/packages/sf_smoke/native/",
        "pion/app/native/",
      ],
    },
    {
      out: "static_c",
      id: "static-c",
      env: "STATIC_C",
      inputs: [
        "pion/client-core/packages/core_runtime/native/core_data_dir.h",
        "bin/stillfail.ps1",
        ".github/workflows/pion-ui.yml",
        "pion/client-core/packages/core_abi/native/",
        "pion/app/packages/core/native/",
        "pion/app/packages/stillfail_host/native/",
        "pion/app/native/",
      ],
    },
  ];
  for (const g of gateSpecs) {
    assert.match(planJob, new RegExp(`${g.out}:\\s*\\$\\{\\{\\s*steps\\.${g.id}\\.outputs\\.${g.out}\\s*\\}\\}`));
    const m = planJob.match(new RegExp(`id: ${g.id}\\n[\\s\\S]*?(?=\\n      - name:|$)`));
    assert.ok(m, `missing step id: ${g.id}`);
    const step = m[0];
    assert.match(step, /changed\.z\.ok/);
    assert.match(step, /sys\.exit\(1 if hit else 0\)/);
    assert.match(step, new RegExp(`then\\s*\\n\\s*echo "${g.out}=false" >> "\\$GITHUB_OUTPUT"\\s*\\n\\s*else\\s*\\n\\s*echo "${g.out}=true" >> "\\$GITHUB_OUTPUT"`));
    for (const inp of g.inputs) {
      assert.ok(step.includes(inp), `${g.id} missing input ${inp}`);
    }
    assert.match(uiCheck, new RegExp(`${g.env}:\\s*\\$\\{\\{\\s*needs\\.plan\\.outputs\\.${g.out}\\s*\\}\\}`));
    assert.match(uiCheck, new RegExp(`"\\$\\{${g.env}:-true\\}"\\s*=\\s*"false"`));
  }

  // Zero loose workflow_dispatch cache save guards anywhere in pion-ui.yml.
  assert.doesNotMatch(pionUi, /github\.ref\s*==\s*'refs\/heads\/main'\s*\|\|\s*github\.event_name\s*==\s*'workflow_dispatch'/);
  assert.doesNotMatch(pionUi, /refs\/heads\/main\s*\]\s*\|\|\s*\[\s*"\$GITHUB_EVENT_NAME"\s*=\s*workflow_dispatch\s*\]/);
  const pionUiDoc = docs[".github/workflows/pion-ui.yml"]!;
  for (const [jobName, job] of Object.entries(pionUiDoc.jobs ?? {})) {
    for (const step of job.steps ?? []) {
      if (step.uses?.startsWith("actions/cache/save@")) {
        assert.equal(step.uses, "actions/cache/save@v6", `${jobName}: ${step.name}`);
        assert.match(
          step.if ?? "",
          /github\.ref == 'refs\/heads\/main'/,
          `${jobName}: ${step.name} cache save must gate on refs/heads/main`,
        );
        if ((step.if ?? "").includes("github.event_name")) {
          assert.match(
            step.if ?? "",
            /github\.event_name == 'schedule'/,
            `${jobName}: ${step.name} cache save must keep schedule warm-cache allowed`,
          );
        }
      }
    }
  }

  // All 15 Linux x86_64 link jobs use ./.github/actions/linux-linker and check out the action.
  const linkerJobs = [
    "pion-ui-check",
    "pion-ui-cold-cas",
    "pion-app-sfpages",
    "pion-app-pages-test",
    "pion-app-sfapp-smoke",
    "pion-rules-sched",
    "pion-app-ui-motion",
    "pion-app-pages-motion",
    "pion-app-realsize",
    "pion-app-fullstack",
    "pion-app-replay-flows",
    "pion-app-host-build",
    "pion-client-core-cold-cas",
    "pion-client-core-test",
    "pion-client-core-contract",
  ];
  assert.doesNotMatch(pionUi, /for ld_name in lld gold/);
  for (const jobName of linkerJobs) {
    const blk = jobBlock(pionUi, jobName);
    assert.equal((blk.match(/- uses: \.\/\.github\/actions\/linux-linker\b/g) ?? []).length, 1, jobName);
    assert.ok(
      blk.includes("/.github/**") || blk.includes("/.github/actions/linux-linker/**"),
      `${jobName}: sparse-checkout must include /.github/actions/linux-linker/**`,
    );
  }
  const linkerAction = readFileSync(".github/actions/linux-linker/action.yml", "utf8");
  assert.match(linkerAction, /uses: actions\/cache\/restore@v6/);
  assert.match(linkerAction, /uses: actions\/cache\/save@v6/);
  assert.match(linkerAction, /key: pion-linux-linker-x64-v1-mold-2\.42\.1/);
  assert.match(linkerAction, /github\.ref == 'refs\/heads\/main'/);
  const linkerScript = readFileSync(".github/actions/linux-linker/setup-linux-linker.sh", "utf8");
  assert.match(linkerScript, /6ff270c9bf07d2bec5c98aa324eb7c4daf6a1a4d815c05ff1708049616047855/);
  assert.match(linkerScript, /x86_64/);
  assert.match(linkerScript, /Using fast linker:/);
});

test("pipeline.yml and pion-station-main.yml only write persistent caches on refs/heads/main", () => {
  const gatedOnMain = (steps: Step[], cond: string, seen = new Set<string>()): boolean => {
    if (/github\.ref == 'refs\/heads\/main'/.test(cond)) return true;
    for (const m of cond.matchAll(/steps\.([\w-]+)\.outputs\.[\w-]+\s*==\s*'true'/g)) {
      const id = m[1]!;
      if (seen.has(id)) continue;
      seen.add(id);
      const producer = steps.find((step) => (step as { id?: string }).id === id);
      if (producer && gatedOnMain(steps, producer.if ?? "", seen)) return true;
    }
    return false;
  };
  for (const wf of [".github/workflows/pipeline.yml", ".github/workflows/pion-station-main.yml"]) {
    const jobs = docs[wf]!.jobs!;
    for (const [jobName, job] of Object.entries(jobs)) {
      const steps = job.steps ?? [];
      for (const step of steps) {
        if (!step.uses?.startsWith("actions/cache/save@")) continue;
        assert.equal(step.uses, "actions/cache/save@v6", `${wf}::${jobName}`);
        assert.ok(
          gatedOnMain(steps, step.if ?? ""),
          `${wf}::${jobName} save step (${step.with?.key}) must gate on refs/heads/main directly or via its producer step`,
        );
      }
    }
  }
  const checkMainRestoreTwin = (wf: string, jobName: string, steps: Step[], save: Step) => {
    const cond = save.if ?? "";
    assert.match(cond, /github\.ref == 'refs\/heads\/main'/, `${wf}::${jobName} (${save.with?.key})`);
    const twinIf = cond.replace("github.ref == 'refs/heads/main'", "github.ref != 'refs/heads/main'");
    const restore = steps.find(
      (step) => step.uses === "actions/cache/restore@v6" && step.if === twinIf && step.with?.key === save.with?.key,
    );
    assert.deepEqual(restore?.with, save.with, `${wf}::${jobName} (${save.with?.key}) must keep restore-only twin`);
  };
  let psmBoth = 0;
  for (const [jobName, job] of Object.entries(docs[".github/workflows/pion-station-main.yml"]!.jobs!)) {
    const steps = job.steps ?? [];
    for (const save of steps.filter((step) => step.uses === "actions/cache@v6")) {
      psmBoth++;
      checkMainRestoreTwin(".github/workflows/pion-station-main.yml", jobName, steps, save);
    }
  }
  assert.equal(psmBoth, 8, "expected 8 split actions/cache@v6 steps in pion-station-main.yml");
  const mainOnlyPipelineJobs = [
    "natives-mac-reader",
    "natives-mac-station-pion",
    "station-host-sessions",
  ];
  for (const jobName of mainOnlyPipelineJobs) {
    const steps = docs[".github/workflows/pipeline.yml"]!.jobs![jobName]!.steps!;
    const saves = steps.filter((step) => step.uses === "actions/cache@v6");
    assert.equal(saves.length, 1, `pipeline.yml::${jobName}`);
    checkMainRestoreTwin(".github/workflows/pipeline.yml", jobName, steps, saves[0]!);
  }
  // Hosted macOS station-host jobs prefetch the prebuilt toolchain on non-main instead of a serial cache restore step.
  for (const jobName of ["station-host-macos", "station-host-macos-sessions", "station-host-macos-build"]) {
    const steps = docs[".github/workflows/pipeline.yml"]!.jobs![jobName]!.steps!;
    const saves = steps.filter((step) => step.uses === "actions/cache@v6");
    assert.equal(saves.length, 1, `pipeline.yml::${jobName}`);
    assert.match(saves[0]!.if ?? "", /github\.ref == 'refs\/heads\/main'/, `pipeline.yml::${jobName}`);
    const tcRestores = steps.filter(
      (step) => step.uses === "actions/cache/restore@v6" && step.with?.key === saves[0]!.with?.key,
    );
    assert.equal(tcRestores.length, 0, `pipeline.yml::${jobName} skips serial non-main toolchain cache restore`);
    const prefetch = steps.find((step) => step.name === "Prefetch macOS host tools");
    assert.equal(
      prefetch?.env?.PREFETCH_TOOLCHAIN,
      "${{ github.ref != 'refs/heads/main' && '1' || '0' }}",
      `pipeline.yml::${jobName} prefetches toolchain on non-main`,
    );
  }
});

test("seeded sparse checkouts use portable cross-OS pack-seed cache with main push 2h-bucket writer", () => {
  assert.equal(existsSync(join(import.meta.dirname, "../.github/actions/checkout-seeded/action.yml")), false);
  const jobs = docs[".github/workflows/pipeline.yml"]!.jobs!;
  for (const name of ["check-base", "check-station", "station-host-sessions", "station-host-macos", "station-host-macos-sessions", "station-host-macos-build"]) {
    const steps = jobs[name]!.steps!;
    const idx = steps.findIndex((s) => s.id === "checkout");
    assert.ok(idx > 0, name);
    const restore = steps[idx - 1]!;
    const seeded = steps[idx]!;
    const retry = steps[idx + 2]!;
    assert.equal(restore.id, "pack-seed", name);
    assert.equal(restore.uses, "actions/cache/restore@v6", name);
    assert.equal(restore.with?.path, ".git-pack-seed", name);
    assert.equal(restore.with?.enableCrossOsArchive, true, name);
    assert.equal(restore.with?.["restore-keys"], "pion-git-pack-seed-v1-", name);
    assert.equal(restore["continue-on-error"], true, name);
    assert.equal(restore["timeout-minutes"], 1, name);
    assert.equal(restore.if, seeded.if, name);
    assert.equal(seeded.env?.SEED_DIR, ".git-pack-seed", name);
    assert.equal(retry.uses, "actions/checkout@v7", name);
    assert.equal(retry.with?.["sparse-checkout"], seeded.env?.INPUT_SPARSE_CHECKOUT, name);
  }

  const writerSteps = jobs["station-host-sessions"]!.steps!;
  const mainCheckout = writerSteps.find((s) => s.id === "checkout-main")!;
  const readerSeed = writerSteps.find((s) => s.id === "pack-seed")!;
  const readerCheckout = writerSteps.find((s) => s.id === "checkout")!;
  assert.equal(mainCheckout.uses, "actions/checkout@v7");
  assert.equal(mainCheckout.if, "github.event_name != 'pull_request' && github.event_name != 'merge_group'");
  assert.equal(readerSeed.if, "github.event_name == 'pull_request' || github.event_name == 'merge_group'");
  assert.equal(readerCheckout.if, readerSeed.if);
  const keyStep = writerSteps.find((s) => s.id === "pack-seed-key")!;
  const checkStep = writerSteps.find((s) => s.id === "pack-seed-check")!;
  const buildStep = writerSteps.find((s) => s.id === "pack-seed-build")!;
  const saveStep = writerSteps.find((s) => s.uses === "actions/cache/save@v6" && s.with?.path === ".git-pack-seed")!;
  for (const [label, step] of [["key", keyStep], ["check", checkStep], ["build", buildStep], ["save", saveStep]] as const) {
    assert.ok(step, `missing pack-seed ${label} step`);
    assert.match(step.if ?? "", /github\.ref == 'refs\/heads\/main'/, label);
    assert.match(step.if ?? "", /github\.event_name == 'schedule'/, label);
  }
  assert.equal(checkStep.uses, "actions/cache/restore@v6");
  assert.equal(checkStep.with?.path, ".git-pack-seed");
  assert.equal(checkStep.with?.enableCrossOsArchive, true);
  assert.equal(checkStep.with?.["lookup-only"], true);
  assert.match(buildStep.if ?? "", /steps\.pack-seed-check\.outputs\.cache-hit != 'true'/);
  assert.equal(buildStep.run?.trim(), "bash scripts/build-git-pack-seed.sh");
  const buildScript = readFileSync(join(import.meta.dirname, "../scripts/build-git-pack-seed.sh"), "utf8");
  assert.doesNotMatch(buildScript, /\bgit\s+(?:-C\s+\S+\s+)?gc\b/);
  assert.match(buildScript, /gc\.auto 0/);
  assert.match(saveStep.if ?? "", /steps\.pack-seed-check\.outputs\.cache-hit != 'true'/);
  assert.match(saveStep.if ?? "", /steps\.pack-seed-build\.outputs\.ok == 'true'/);
  assert.equal(saveStep.with?.enableCrossOsArchive, true);
  assert.equal(saveStep.with?.key, "${{ steps.pack-seed-key.outputs.key }}");

  const psmJobs = docs[".github/workflows/pion-station-main.yml"]!.jobs!;
  for (const name of [
    "station-host",
    "station-host-sessions",
    "station-host-portable",
    "station-host-linux-bin",
    "station-host-e2e",
    "station-host-token",
    "station-host-upkeep",
    "station-host-engines",
    "station-host-rows-parity",
    "launcher-guards-and-harness",
  ]) {
    const steps = psmJobs[name]!.steps!;
    const idx = steps.findIndex((s) => s.id === "checkout");
    assert.ok(idx > 0, `pion-station-main/${name}`);
    const restore = steps[idx - 1]!;
    const seeded = steps[idx]!;
    const cleanup = steps[idx + 1]!;
    const retry = steps[idx + 2]!;
    assert.equal(restore.id, "pack-seed", `pion-station-main/${name}`);
    assert.equal(restore.uses, "actions/cache/restore@v6", `pion-station-main/${name}`);
    assert.equal(restore.with?.path, ".git-pack-seed", `pion-station-main/${name}`);
    assert.equal(restore.with?.enableCrossOsArchive, true, `pion-station-main/${name}`);
    assert.equal(restore.with?.["restore-keys"], "pion-git-pack-seed-v1-", `pion-station-main/${name}`);
    assert.equal(restore["continue-on-error"], true, `pion-station-main/${name}`);
    assert.equal(restore["timeout-minutes"], 1, `pion-station-main/${name}`);
    assert.equal(restore.if, undefined, `pion-station-main/${name}`);
    assert.equal(seeded.env?.SEED_DIR, ".git-pack-seed", `pion-station-main/${name}`);
    assert.equal(
      seeded.env?.INPUT_REF,
      "${{ github.event_name == 'pull_request' && github.event.pull_request.head.sha || github.sha }}",
      `pion-station-main/${name}: INPUT_REF must never be empty`,
    );
    assert.equal(cleanup.run?.trim(), "rm -rf .git .git-pack-seed", `pion-station-main/${name}`);
    assert.equal(retry.uses, "actions/checkout@v7", `pion-station-main/${name}`);
    assert.equal(retry.with?.["sparse-checkout"], seeded.env?.INPUT_SPARSE_CHECKOUT, `pion-station-main/${name}`);
  }
  for (const name of ["pion-main-unit", "wait-shell", "c-sys-shims-macos", "c-sys-shims-windows"]) {
    const checkout = psmJobs[name]!.steps!.find((s) => s.id === "checkout")!;
    assert.equal(checkout.uses, "actions/checkout@v7", `pion-station-main/${name} stays unseeded`);
  }
  // pion-main-unit's own checkout stays small; only its later expansion takes the seed, where there is one.
  const mainUnit = psmJobs["pion-main-unit"]!.steps!;
  const expandAt = mainUnit.findIndex((s) => s.name === "Expand working tree when station jobs are planned");
  const expand = mainUnit[expandAt]!;
  const expandSeed = mainUnit[expandAt - 1]!;
  assert.equal(expandSeed.uses, "actions/cache/restore@v6");
  assert.equal(expandSeed.with?.path, ".git-pack-seed");
  assert.equal(expandSeed.with?.["restore-keys"], "pion-git-pack-seed-v1-");
  assert.equal(expandSeed["continue-on-error"], true);
  assert.equal(expandSeed["timeout-minutes"], 1);
  assert.equal(expandSeed.if, expand.if);

  // The anti-drift grep reads the station's sources: every plan with a station job runs it once, in station-host where
  // that is planned (its checkout has them), else in pion-main-unit. A plan with none of them expands nothing.
  const drift = "-k test_ignored_shared_client_and_github_files_anti_drift";
  const driftSteps = psmJobs["station-host"]!.steps!.filter((s) => s.run?.includes(drift));
  assert.equal(driftSteps.length, 1);
  assert.equal(driftSteps[0]!.if, undefined);
  assert.ok(psmJobs["station-host"]!.if!.includes("needs.pion-main-unit.outputs.host_unit == 'true'"));
  const inMainUnit = expand.run!.match(/if \[ "\$\{\{ steps\.plan\.outputs\.host_unit \}\}" != true \]; then\n([^\n]*)\nfi\n?$/)?.[1];
  assert.ok(inMainUnit?.includes(drift), "the expansion ends in the grep, for a plan without station-host");
  const planned = ["main_unit", "c_shims", "test_harness", "host_unit", "host_upkeep", "host_engines", "host_token", "host_e2e",
    "host_portable_x64", "host_portable_arm64", "host_rows_parity", "host_linux_bin_cache"];
  const outputs = (...on: string[]) => Object.fromEntries(planned.map((k) => [`plan.outputs.${k}`, String(on.includes(k))]));
  assert.equal(stepRuns(expand.if, {}, outputs()), false);
  assert.equal(stepRuns(expand.if, {}, outputs("host_unit")), false);
  for (const key of planned.filter((k) => k !== "host_unit")) {
    assert.equal(stepRuns(expand.if, {}, outputs(key)), true, key);
    assert.equal(stepRuns(expand.if, {}, outputs(key, "host_unit")), key === "main_unit" || key === "c_shims", `${key} beside host_unit`);
  }

  // Regression: trailing /** overrides /* + !/*/* in non-cone sparse-checkout (plain /station/ and /bin/ do not).
  const sparseMatch = buildScript.match(/cat <<'SPARSE'\n([\s\S]*?)\nSPARSE/);
  assert.ok(sparseMatch, "build-git-pack-seed.sh SPARSE heredoc present");
  const td = mkdtempSync(join(tmpdir(), "pack-seed-rules-"));
  // Strip GIT_* so running under .githooks (pre-commit/pre-push) never targets the caller's repo.
  const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  try {
    execFileSync("git", ["-C", td, "init", "-q"], { env: gitEnv });
    const expectedIn = [
      "station/assets/a.mjs",
      "station/test/b.test.ts",
      "bin/stillfail",
      "cloud/src/c.ts",
      "cloud/src/nested/d.ts",
      "client/i18n/en.ts",
      "client/i18n/catalog/en/common.json",
    ];
    const expectedOut = ["other/skip.txt"];
    for (const rel of [...expectedIn, ...expectedOut]) {
      mkdirSync(dirname(join(td, rel)), { recursive: true });
      writeFileSync(join(td, rel), "x");
    }
    execFileSync("git", ["-C", td, "add", "."], { env: gitEnv });
    execFileSync(
      "git",
      ["-C", td, "-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"],
      { env: gitEnv },
    );
    execFileSync("git", ["-C", td, "config", "core.sparseCheckout", "true"], { env: gitEnv });
    writeFileSync(
      join(td, ".git/info/sparse-checkout"),
      `${readerCheckout.env?.INPUT_SPARSE_CHECKOUT ?? ""}\n${sparseMatch[1]}\n`,
    );
    execFileSync("git", ["-C", td, "read-tree", "-mu", "HEAD"], { env: gitEnv });
    for (const rel of expectedIn) {
      assert.equal(existsSync(join(td, rel)), true, `pack-seed rules must include ${rel}`);
    }
    for (const rel of expectedOut) {
      assert.equal(existsSync(join(td, rel)), false, `pack-seed rules must exclude ${rel}`);
    }
  } finally {
    rmSync(td, { recursive: true, force: true });
  }
});

test("pipeline station-host-sessions uses linux-linker before pion-cas and inline PION_NO_PROVENANCE=1 on tests", () => {
  const steps = docs[".github/workflows/pipeline.yml"]!.jobs!["station-host-sessions"]!.steps!;
  const linkerIdx = steps.findIndex((s) => s.uses === "./.github/actions/linux-linker");
  const casIdx = steps.findIndex((s) => s.id === "pion-cas");
  assert.ok(linkerIdx > 0 && linkerIdx < casIdx, "linux-linker must run before pion-cas");
  assert.equal(steps.filter((s) => s.uses === "./.github/actions/linux-linker").length, 1);
  const testRun = steps.find((s) => s.id === "test")!.run!;
  const testCmds = testRun.split("\n").filter((l) => /pionc test /.test(l));
  assert.equal(testCmds.length, 3, "expected host_sessions, its build with none to run, and host_static_guards");
  for (const line of testCmds) {
    assert.match(line, /^\s*env PION_NO_PROVENANCE=1 /, `inline PION_NO_PROVENANCE=1 on: ${line.trim()}`);
  }
  assert.doesNotMatch(testRun, /export PION_NO_PROVENANCE/);
  assert.ok(
    String(steps.find((s) => s.id === "checkout-main")!.with?.["sparse-checkout"] ?? "").includes(".github/actions"),
    "sparse-checkout must include .github/actions for linux-linker",
  );
});

test("pion-ui.yml seeded sparse checkouts use pion-ui-pack-seed cache with plan main/schedule writer", () => {
  const jobs = docs[".github/workflows/pion-ui.yml"]!.jobs!;
  const seededJobs = [
    "pion-ui-check",
    "pion-ui-cold-cas",
    "pion-app-sfpages",
    "pion-app-web-build",
    "pion-app-pages-test",
    "pion-app-sfapp-smoke",
    "pion-app-ui-motion",
    "pion-app-pages-motion",
    "pion-app-realsize",
    "pion-app-fullstack",
    "pion-app-replay-flows",
    "pion-app-host-build",
    "pion-app-host-windows",
    "pion-app-host-windows-cold-cas",
    "pion-app-host-windows-arm64",
    "pion-app-host-windows-arm64-cold-cas",
    "pion-client-core-cold-cas",
    "pion-client-core-test",
    "pion-client-core-contract",
  ];
  for (const name of seededJobs) {
    const steps = jobs[name]!.steps!;
    const idx = steps.findIndex((s) => s.id === "checkout");
    assert.ok(idx > 0, name);
    const restore = steps[idx - 1]!;
    const seeded = steps[idx]!;
    const retry = steps[idx + 2]!;
    assert.equal(restore.id, "pack-seed", name);
    assert.equal(restore.uses, "actions/cache/restore@v6", name);
    assert.equal(restore.with?.path, ".git-pack-seed", name);
    assert.equal(restore.with?.enableCrossOsArchive, true, name);
    assert.equal(restore.with?.["restore-keys"], "pion-ui-pack-seed-v1-", name);
    assert.equal(restore["continue-on-error"], true, name);
    assert.equal(restore["timeout-minutes"], 1, name);
    assert.equal(restore.if, seeded.if, name);
    assert.equal(seeded.env?.SEED_DIR, ".git-pack-seed", name);
    assert.equal(retry.uses, "actions/checkout@v7", name);
    assert.equal(retry.with?.["sparse-checkout"], seeded.env?.INPUT_SPARSE_CHECKOUT, name);
  }
  for (const excluded of ["plan", "pion-rules-sched"]) {
    const steps = jobs[excluded]!.steps!;
    assert.ok(!steps.some((s) => s.id === "pack-seed" || s.env?.SEED_DIR === ".git-pack-seed"), excluded);
  }

  const checkSteps = jobs["pion-ui-check"]!.steps!;
  assert.ok(!checkSteps.some((s) => s.id === "checkout-main"), "pion-ui-check should use unified seeded checkout");
  assert.ok(
    !checkSteps.some((s) => String(s.id ?? "").startsWith("pack-seed-") || s.uses === "actions/cache/save@v6" && s.with?.path === ".git-pack-seed"),
    "pion-ui-check must not write pack-seed",
  );
  assert.equal(checkSteps.find((s) => s.id === "pack-seed")!.if, undefined);
  assert.equal(checkSteps.find((s) => s.id === "checkout")!.if, undefined);

  const planSteps = jobs["plan"]!.steps!;
  const planSparse = String(planSteps.find((s) => s.id === "checkout")!.with?.["sparse-checkout"] ?? "");
  for (const needed of ["/scripts/build-ui-pack-seed.sh", "/pion/app/scripts/ci_plan_pion_ui.py", "/.github/workflows/pion-ui.yml"]) {
    assert.ok(planSparse.includes(needed), `plan sparse-checkout must include ${needed}`);
  }
  const keyStep = planSteps.find((s) => s.id === "pack-seed-key")!;
  const checkStep = planSteps.find((s) => s.id === "pack-seed-check")!;
  const buildStep = planSteps.find((s) => s.id === "pack-seed-build")!;
  const saveStep = planSteps.find((s) => s.uses === "actions/cache/save@v6" && s.with?.path === ".git-pack-seed")!;
  for (const [label, step] of [["key", keyStep], ["check", checkStep], ["build", buildStep], ["save", saveStep]] as const) {
    assert.ok(step, `missing ui pack-seed ${label} step in plan`);
    assert.match(step.if ?? "", /github\.ref == 'refs\/heads\/main'/, label);
    assert.match(step.if ?? "", /\(github\.event_name == 'push' \|\| github\.event_name == 'schedule'\)/, label);
  }
  assert.equal(checkStep.uses, "actions/cache/restore@v6");
  assert.equal(checkStep["timeout-minutes"], 1);
  assert.equal(checkStep.with?.path, ".git-pack-seed");
  assert.equal(checkStep.with?.enableCrossOsArchive, true);
  assert.equal(checkStep.with?.["lookup-only"], true);
  assert.match(buildStep.if ?? "", /steps\.pack-seed-check\.outputs\.cache-hit != 'true'/);
  assert.equal(buildStep.run?.trim(), "bash scripts/build-ui-pack-seed.sh");
  const buildScript = readFileSync(join(import.meta.dirname, "../scripts/build-ui-pack-seed.sh"), "utf8");
  assert.doesNotMatch(buildScript, /\bgit\s+(?:-C\s+\S+\s+)?gc\b/);
  assert.match(buildScript, /gc\.auto 0/);
  assert.match(buildScript, /core\.sparseCheckoutCone false/);
  assert.match(buildScript, /JOB_START_EPOCH \+ 150/);
  assert.match(buildScript, /from ci_plan_pion_ui import checkouts/);
  assert.doesNotMatch(buildScript, /^\/[^\s]+\/$/m, "non-cone directory rules must use /**, not trailing /");
  assert.match(saveStep.if ?? "", /steps\.pack-seed-check\.outputs\.cache-hit != 'true'/);
  assert.match(saveStep.if ?? "", /steps\.pack-seed-build\.outputs\.ok == 'true'/);
  assert.equal(saveStep.with?.enableCrossOsArchive, true);
  assert.equal(saveStep.with?.key, "${{ steps.pack-seed-key.outputs.key }}");

  const contractSteps = jobs["pion-client-core-contract"]!.steps!;
  const contractPin = contractSteps.find((s) => s.id === "pin")!;
  const contractCasKey = contractSteps.find((s) => s.id === "cas-key")!;
  assert.match(contractPin.run ?? "", /ci_src_hash\.py\s+\\\s*\n\s*--exclude-wbtests/);
  assert.match(contractCasKey.run ?? "", /steps\.pin\.outputs\.src_hash/);
  assert.doesNotMatch(contractCasKey.run ?? "", /hashFiles\(/);
});

test("darwin-arm64 station-pion builds capture nm symbol maps before strip and upload them as artifacts", () => {
  const buildSh = readFileSync(new URL("../pion/station-host/scripts/build.sh", import.meta.url), "utf8");
  const symmapIdx = buildSh.indexOf('if [ "$target" = "darwin-arm64" ] && { [ -n "${STATION_HOST_SYMMAP:-}" ] || [ -n "${STATION_HOST_SYMMAP_DIR:-}" ]; }; then');
  const stripIdx = buildSh.indexOf('strip "$out"');
  assert.ok(symmapIdx >= 0, "build.sh checks STATION_HOST_SYMMAP / STATION_HOST_SYMMAP_DIR for darwin-arm64");
  assert.ok(stripIdx > symmapIdx, "build.sh writes the symbol map before stripping the darwin-arm64 binary");
  assert.match(buildSh.slice(symmapIdx, stripIdx), /LC_ALL=C nm -n "\$out" \| gzip -n -c > "\$symmap\.tmp"/);
  assert.match(buildSh.slice(symmapIdx, stripIdx), /mv -f "\$symmap\.tmp" "\$symmap"/);

  const checkUploadStep = (
    label: string,
    step: { uses?: string; "continue-on-error"?: unknown; with?: Record<string, unknown> } | undefined,
  ) => {
    assert.ok(step, `${label}: upload step present`);
    assert.equal(step.uses, "actions/upload-artifact@v7", `${label}: uses actions/upload-artifact@v7`);
    assert.equal(step["continue-on-error"], true, `${label}: continue-on-error is true`);
    assert.equal(step.with?.["if-no-files-found"], "ignore", `${label}: if-no-files-found is ignore`);
    assert.match(String(step.with?.name ?? ""), /^station-pion-symmap-darwin-arm64-/, `${label}: artifact name prefix`);
  };

  const pipelineJobs = docs[".github/workflows/pipeline.yml"]!.jobs!;
  const hostBuildSteps = pipelineJobs["station-host-macos-build"]!.steps!;
  const hostBuildStep = hostBuildSteps.find((s) => s.id === "mq-pack")!;
  assert.match(
    String(hostBuildStep.run ?? ""),
    /STATION_HOST_SYMMAP_DIR="\$RUNNER_TEMP\/symmaps" bash pion\/station-host\/scripts\/build\.sh darwin-arm64 "\$binary" & p_bin=\$!/,
  );
  assert.match(String(hostBuildStep.run ?? ""), /pion_rt_allocator_slab_sample/);
  assert.doesNotMatch(String(hostBuildStep.run ?? ""), /gzip -dc.*\|.*grep -q/);
  checkUploadStep(
    "pipeline.yml station-host-macos-build",
    hostBuildSteps.find((s) => s.name === "Upload merge_group station-pion symbol map (darwin-arm64)"),
  );

  const nativeMacSteps = pipelineJobs["natives-mac-station-pion"]!.steps!;
  const nativeBuildStep = nativeMacSteps.find((s) => s.name === "Get or build the Mac's Pion station (station-pion)")!;
  assert.equal(nativeBuildStep.env?.STATION_HOST_SYMMAP_DIR, "${{ runner.temp }}/symmaps");
  checkUploadStep(
    "pipeline.yml natives-mac-station-pion",
    nativeMacSteps.find((s) => s.name === "Upload darwin-arm64 station-pion symbol map"),
  );

  const stableJobs = docs[".github/workflows/stable.yml"]!.jobs!;
  const stableMacSteps = stableJobs["station-natives-mac"]!.steps!;
  const stableBuildStep = stableMacSteps.find((s) => s.name === "Build and publish what neither has")!;
  assert.equal(stableBuildStep.env?.STATION_HOST_SYMMAP_DIR, "${{ runner.temp }}/symmaps");
  assert.equal(stableBuildStep.env?.PIPELINE_RUN, undefined);
  assert.doesNotMatch(String(stableBuildStep.run ?? ""), /rm\s+-f.*station-pion-darwin-arm64/);
  assert.doesNotMatch(String(stableBuildStep.run ?? ""), /station-pion-darwin-arm64-\*\.tar\.gz/);
  checkUploadStep(
    "stable.yml station-natives-mac",
    stableMacSteps.find((s) => s.name === "Upload darwin-arm64 station-pion symbol map"),
  );

  const symmapJob = stableJobs["station-pion-symmap-mac"] as {
    needs?: unknown;
    "runs-on"?: unknown;
    "timeout-minutes"?: unknown;
    "continue-on-error"?: unknown;
    permissions?: Record<string, string>;
    steps?: Array<{
      id?: string;
      name?: string;
      if?: string;
      uses?: string;
      run?: string;
      env?: Record<string, string>;
      "continue-on-error"?: unknown;
      with?: Record<string, unknown>;
    }>;
  } | undefined;
  assert.ok(symmapJob, "stable.yml defines station-pion-symmap-mac");
  assert.deepEqual(symmapJob.needs, ["plan"]);
  assert.equal(symmapJob["runs-on"], "macos-26");
  assert.equal(symmapJob["continue-on-error"], true);
  assert.ok(Number(symmapJob["timeout-minutes"]) >= 10, "station-pion-symmap-mac timeout-minutes >= 10");
  assert.deepEqual(symmapJob.permissions, { contents: "read", actions: "read" });

  const stableStation = stableJobs["station"] as { needs?: unknown; if?: unknown };
  const stationNeeds = Array.isArray(stableStation.needs) ? stableStation.needs : [stableStation.needs];
  assert.ok(!stationNeeds.includes("station-pion-symmap-mac"), "station.needs excludes station-pion-symmap-mac");
  assert.doesNotMatch(String(stableStation.if ?? ""), /station-pion-symmap-mac/);

  const symmapSteps = symmapJob.steps ?? [];
  const checkStep = symmapSteps.find((s) => s.id === "symmap");
  assert.match(String(checkStep?.run ?? ""), /gh api --paginate/);
  assert.match(String(checkStep?.run ?? ""), /station-pion-symmap-darwin-arm64-/);

  const supportStep = symmapSteps.find((s) => s.id === "support");
  assert.match(String(supportStep?.run ?? ""), /grep -q 'STATION_HOST_SYMMAP' pion\/station-host\/scripts\/build\.sh/);

  const tcRestore = symmapSteps.find(
    (s) => s.uses === "actions/cache/restore@v6" && s.with?.path === "~/.cache/pion-station-toolchain",
  );
  assert.ok(tcRestore, "station-pion-symmap-mac restores pion-station-toolchain cache");

  const symmapBuild = symmapSteps.find((s) => s.id === "build");
  assert.equal(symmapBuild?.env?.STATION_HOST_SYMMAP_DIR, "${{ runner.temp }}/symmaps");
  assert.doesNotMatch(String(symmapBuild?.run ?? ""), /native\.ts ensure|--publish|rm\s+-f/);
  assert.match(String(symmapBuild?.run ?? ""), /pion\/station-host\/scripts\/build\.sh darwin-arm64/);

  const symmapUpload = symmapSteps.find((s) => s.name === "Upload darwin-arm64 station-pion symbol map");
  checkUploadStep("stable.yml station-pion-symmap-mac", symmapUpload);
  assert.equal(symmapUpload?.with?.name, "station-pion-symmap-darwin-arm64-${{ needs.plan.outputs.sha }}");
  assert.equal(symmapUpload?.with?.["retention-days"], 90);
  assert.equal(symmapUpload?.with?.["compression-level"], 0);
});

test("darwin-arm64 symmap generation is best-effort under set -euo pipefail", (t) => {
  const buildSh = readFileSync(new URL("../pion/station-host/scripts/build.sh", import.meta.url), "utf8");
  const startMarker = 'if [ "$target" = "darwin-arm64" ] && { [ -n "${STATION_HOST_SYMMAP:-}" ] || [ -n "${STATION_HOST_SYMMAP_DIR:-}" ]; }; then';
  const startIdx = buildSh.indexOf(startMarker);
  assert.ok(startIdx >= 0, "build.sh contains darwin-arm64 symmap block");
  const endIdx = buildSh.indexOf("\nfi\n", startIdx);
  assert.ok(endIdx > startIdx, "build.sh closes darwin-arm64 symmap block");
  const symmapBlock = buildSh.slice(startIdx, endIdx + "\nfi\n".length);

  const dir = mkdtempSync(join(tmpdir(), "symmap-best-effort-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binDir = join(dir, "bin");
  mkdirSync(binDir);
  const fakeOut = join(dir, "stillfail-station-pion");
  writeFileSync(fakeOut, "binary");
  const fakeNm = join(binDir, "nm");

  const runCase = (name: string, nmScript: string) => {
    writeFileSync(fakeNm, nmScript, { mode: 0o755 });
    const symmapDir = join(dir, name);
    const script = `set -euo pipefail\ntarget=darwin-arm64\nout="$1"\nSTATION_HOST_SYMMAP_DIR="$2"\n${symmapBlock}\necho "AFTER_SYMMAP"\n`;
    const res = spawnSync("/usr/bin/env", ["bash", "-c", script, "symmap-test", fakeOut, symmapDir], {
      env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: dir },
      encoding: "utf8",
    });
    assert.ifError(res.error);
    return { res, symmapPath: join(symmapDir, "station-pion-darwin-arm64.nm.gz") };
  };

  // Failure path: nm writes partial output and exits 1; outer script continues with no leftover .tmp or target file.
  const failed = runCase(
    "fail",
    "#!/bin/sh\nprintf '0000000100000000 T _partial\\n'\nexit 1\n",
  );
  assert.equal(failed.res.status, 0, failed.res.stderr);
  assert.match(failed.res.stdout, /AFTER_SYMMAP/);
  assert.match(failed.res.stderr, /build\.sh: warning: failed to generate symbol map .*station-pion-darwin-arm64\.nm\.gz; continuing build/);
  assert.equal(existsSync(`${failed.symmapPath}.tmp`), false, "failed symmap leaves no .tmp file");
  assert.equal(existsSync(failed.symmapPath), false, "failed symmap leaves no truncated target file");

  // Success path: nm emits sample symbols and exits 0; target archive matches and .tmp is cleaned up.
  const sample = "0000000100001000 T _main\n0000000100002000 T _helper\n";
  const ok = runCase(
    "ok",
    `#!/bin/sh\nprintf '${sample.replace(/\n/g, "\\n")}'\n`,
  );
  assert.equal(ok.res.status, 0, ok.res.stderr);
  assert.match(ok.res.stdout, /AFTER_SYMMAP/);
  assert.equal(ok.res.stderr, "");
  assert.equal(existsSync(ok.symmapPath), true, "successful symmap writes target archive");
  assert.equal(existsSync(`${ok.symmapPath}.tmp`), false, "successful symmap cleans .tmp file");
  assert.equal(gunzipSync(readFileSync(ok.symmapPath)).toString("utf8"), sample);
});

test("darwin-arm64 desktop-mac builds capture nm symbol maps and UUIDs before strip and upload them as artifacts", () => {
  const macAppSh = readFileSync(new URL("../pion/app/scripts/mac-app.sh", import.meta.url), "utf8");
  const symmapIdx = macAppSh.indexOf('if [ -n "${DESKTOP_MAC_SYMMAP_DIR:-}" ]; then');
  const stripIdx = macAppSh.indexOf('strip -S -x "$APPDIR/Contents/MacOS/$EXE"');
  const copyIdx = macAppSh.indexOf('cp "$BIN" "$APPDIR/Contents/MacOS/$EXE"');
  assert.ok(copyIdx >= 0, "mac-app.sh copies $BIN into the app bundle");
  assert.ok(symmapIdx > copyIdx, "mac-app.sh captures symmap after copying $BIN");
  assert.ok(stripIdx > symmapIdx, "mac-app.sh captures symmap and UUID before stripping the app binary");
  const block = macAppSh.slice(symmapIdx, stripIdx);
  assert.match(block, /LC_ALL=C nm -n "\$BIN" \| gzip -n -c > "\$symmap\.tmp"/);
  assert.match(block, /mv -f "\$symmap\.tmp" "\$symmap"/);
  assert.match(block, /bin_dir=\$\(dirname "\$BIN"\)/);
  assert.match(block, /bin_base=\$\(basename "\$BIN"\)/);
  assert.match(block, /\(cd "\$bin_dir" && dwarfdump --uuid "\$bin_base"\) > "\$uuidfile\.tmp"/);
  assert.doesNotMatch(block, /dwarfdump --uuid "\$BIN"/);
  assert.match(block, /mv -f "\$uuidfile\.tmp" "\$uuidfile"/);

  const checkDesktopSymmapUpload = (
    label: string,
    step: Step | undefined,
    expectedName: string,
    expectedPath: string,
  ) => {
    assert.ok(step, `${label}: upload step present`);
    assert.equal(step.uses, "actions/upload-artifact@v7", `${label}: uses actions/upload-artifact@v7`);
    assert.equal(step["continue-on-error"], true, `${label}: continue-on-error is true`);
    assert.equal((step as { "timeout-minutes"?: unknown })["timeout-minutes"], 1, `${label}: timeout-minutes is 1`);
    assert.equal(step.with?.name, expectedName, `${label}: artifact name`);
    assert.equal(step.with?.path, expectedPath, `${label}: artifact path`);
    assert.equal(step.with?.["if-no-files-found"], "ignore", `${label}: if-no-files-found is ignore`);
    assert.equal(step.with?.["retention-days"], 90, `${label}: retention-days is 90`);
    assert.equal(step.with?.["compression-level"], 0, `${label}: compression-level is 0`);
  };

  const pipelineJobs = docs[".github/workflows/pipeline.yml"]!.jobs!;
  const betaBuildSteps = pipelineJobs["desktop-build"]!.steps!;
  const betaBundleStep = betaBuildSteps.find((s) => s.name === "Bundle the beta Mac app for signing")!;
  const betaBundleRun = String(betaBundleStep.run ?? "");
  assert.match(betaBundleRun, /symmap_dir="\$RUNNER_TEMP\/mac-unsigned\/symmaps"/);
  assert.match(betaBundleRun, /symmap_dir="\$RUNNER_TEMP\/symmaps"/);
  assert.match(betaBundleRun, /\[ "\$\{STILLFAIL_BUILT:-\}" != 1 \]/);
  assert.match(betaBundleRun, /\[ -z "\$symmap_dir" \] \|\| rm -rf "\$symmap_dir"/);
  assert.match(betaBundleRun, /DESKTOP_MAC_SYMMAP_DIR="\$symmap_dir"/);
  const betaMacUnsignedIdx = betaBuildSteps.findIndex((s) => s.with?.name === "mac-unsigned-${{ github.sha }}");
  const betaBuildLastSaveIdx = betaBuildSteps.reduce(
    (last, s, idx) => (s.uses === "actions/cache/save@v6" || (s.uses === "./.github/actions/pion-ui" && s.with?.mode === "save") ? idx : last),
    -1,
  );
  const betaBuildUploadIdx = betaBuildSteps.findIndex((s) => s.name === "Upload darwin-arm64 desktop-mac symbol map");
  const betaBuildBudgetIdx = betaBuildSteps.findIndex((s) => (s as { id?: string }).id === "symmap-budget");
  assert.ok(betaMacUnsignedIdx >= 0 && betaBuildLastSaveIdx > betaMacUnsignedIdx);
  assert.equal(betaBuildUploadIdx, betaBuildSteps.length - 1, "desktop-build uploads symmaps at the end of the job");
  assert.equal(betaBuildBudgetIdx, betaBuildUploadIdx - 1, "desktop-build checks JOB_END immediately before uploading symmaps");
  assert.ok(betaBuildBudgetIdx > betaBuildLastSaveIdx, "desktop-build checks symmap budget after cache saves");
  const betaBuildBudget = betaBuildSteps[betaBuildBudgetIdx]!;
  const betaBuildUpload = betaBuildSteps[betaBuildUploadIdx];
  const betaBuildCond = "github.ref == 'refs/heads/main' && runner.environment != 'self-hosted' && steps.mac-reuse.outputs.hit != 'true'";
  assert.equal(betaBuildBudget.if, betaBuildCond);
  assert.equal(betaBuildBudget["continue-on-error"], true);
  assert.ok(
    betaBuildSteps.some((s) => String(s.run ?? "").includes('echo "JOB_END=$(( $(date +%s) +')),
    "pipeline.yml desktop-build records JOB_END",
  );
  checkDesktopSymmapUpload(
    "pipeline.yml desktop-build",
    betaBuildUpload,
    "desktop-mac-symmap-beta-darwin-arm64-${{ github.sha }}",
    "${{ runner.temp }}/symmaps",
  );
  assert.equal(betaBuildUpload?.if, `${betaBuildCond} && steps.symmap-budget.outputs.run == 'true'`);

  const betaDesktopSteps = pipelineJobs["desktop"]!.steps!;
  const betaHandIdx = betaDesktopSteps.findIndex((s) => (s as { id?: string }).id === "hand");
  const betaDesktopBudgetIdx = betaDesktopSteps.findIndex((s) => (s as { id?: string }).id === "symmap-budget");
  const betaDesktopUploadIdx = betaDesktopSteps.findIndex((s) => s.name === "Upload darwin-arm64 desktop-mac symbol map");
  assert.ok(betaHandIdx >= 0);
  assert.equal(betaDesktopBudgetIdx, betaHandIdx + 1, "desktop checks JOB_END after signing, notarization, and handoff");
  assert.equal(betaDesktopUploadIdx, betaDesktopBudgetIdx + 1, "desktop uploads symmaps immediately after budget check");
  const betaDesktopBudget = betaDesktopSteps[betaDesktopBudgetIdx]!;
  const betaDesktopUpload = betaDesktopSteps[betaDesktopUploadIdx];
  const betaDesktopCond = "github.ref == 'refs/heads/main' && needs.desktop-build.outputs.hand != ''";
  assert.equal(betaDesktopBudget.if, betaDesktopCond);
  assert.equal(betaDesktopBudget["continue-on-error"], true);
  assert.ok(
    betaDesktopSteps.some((s) => String(s.run ?? "").includes('echo "JOB_END=$(( now + 5 * 60 - 5 ))" >> "$GITHUB_ENV"')),
    "pipeline.yml desktop records JOB_END",
  );
  checkDesktopSymmapUpload(
    "pipeline.yml desktop",
    betaDesktopUpload,
    "desktop-mac-symmap-beta-darwin-arm64-${{ github.sha }}",
    ".ci/mac-unsigned/symmaps",
  );
  assert.equal(betaDesktopUpload?.if, `${betaDesktopCond} && steps.symmap-budget.outputs.run == 'true'`);

  const stableJobs = docs[".github/workflows/stable.yml"]!.jobs!;
  const stableBuildSteps = stableJobs["desktop-build"]!.steps!;
  const stableBuildStep = stableBuildSteps.find((s) => s.name === "Build the unsigned stable Mac app")!;
  const stableBuildRun = String(stableBuildStep.run ?? "");
  assert.match(stableBuildRun, /rm -rf "\$RUNNER_TEMP\/unsigned\/symmaps"/);
  assert.match(stableBuildRun, /DESKTOP_MAC_SYMMAP_DIR="\$RUNNER_TEMP\/unsigned\/symmaps"/);

  const stableDesktopSteps = stableJobs["desktop"]!.steps!;
  assert.match(
    String(stableDesktopSteps[0]?.run ?? ""),
    /echo "JOB_END=\$\(\( \$\(date \+%s\) \+ 10 \* 60 - 5 \)\)" >> "\$GITHUB_ENV"/,
    "stable.yml desktop records 10m JOB_END in its first step",
  );
  const stableSignIdx = stableDesktopSteps.findIndex(
    (s) => s.name === "Sign, notarize and publish the stable Mac app with its original signing identity",
  );
  const stableBudgetIdx = stableDesktopSteps.findIndex((s) => (s as { id?: string }).id === "symmap-budget");
  const stableUploadIdx = stableDesktopSteps.findIndex((s) => s.name === "Upload darwin-arm64 desktop-mac symbol map");
  assert.ok(stableSignIdx >= 0 && stableBudgetIdx > stableSignIdx, "stable desktop checks JOB_END after sign and publish");
  assert.equal(stableUploadIdx, stableBudgetIdx + 1, "stable desktop uploads symmaps immediately after budget check");
  const stableBudget = stableDesktopSteps[stableBudgetIdx]!;
  assert.equal(stableBudget.if, undefined);
  assert.equal(stableBudget["continue-on-error"], true);
  checkDesktopSymmapUpload(
    "stable.yml desktop",
    stableDesktopSteps[stableUploadIdx],
    "desktop-mac-symmap-stable-darwin-arm64-${{ needs.plan.outputs.sha }}",
    "${{ runner.temp }}/unsigned/symmaps",
  );
  assert.equal(stableDesktopSteps[stableUploadIdx]?.if, "steps.symmap-budget.outputs.run == 'true'");
});

test("desktop-mac symmap-budget steps require at least 90 s remaining JOB_END", (t) => {
  const targets = [
    { wf: ".github/workflows/pipeline.yml", job: "desktop-build" },
    { wf: ".github/workflows/pipeline.yml", job: "desktop" },
    { wf: ".github/workflows/stable.yml", job: "desktop" },
  ] as const;
  const dir = mkdtempSync(join(tmpdir(), "desktop-mac-symmap-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  for (const [idx, { wf, job }] of targets.entries()) {
    const step = docs[wf]!.jobs![job]!.steps!.find((s) => (s as { id?: string }).id === "symmap-budget");
    assert.ok(step?.run, `${wf}::${job} defines symmap-budget run script`);

    const runBudget = (label: string, jobEndOffsetSec: number | null) => {
      const outputFile = join(dir, `${idx}-${job}-${label}.out`);
      const env: Record<string, string> = {
        PATH: "/usr/bin:/bin",
        HOME: dir,
        GITHUB_OUTPUT: outputFile,
      };
      if (jobEndOffsetSec !== null) {
        env.JOB_END = String(Math.floor(Date.now() / 1000) + jobEndOffsetSec);
      }
      const res = spawnSync("/usr/bin/env", ["bash", "-euo", "pipefail", "-c", String(step.run)], {
        env,
        encoding: "utf8",
      });
      assert.ifError(res.error);
      assert.equal(res.status, 0, `${wf}::${job} (${label}): ${res.stderr}`);
      return { res, output: readFileSync(outputFile, "utf8").trim() };
    };

    const enough = runBudget("enough", 120);
    assert.equal(enough.output, "run=true", `${wf}::${job}: 120 s left enables upload`);

    const short = runBudget("short", 89);
    assert.equal(short.output, "run=false", `${wf}::${job}: 89 s left skips upload`);
    assert.match(short.res.stdout, /skipping desktop-mac symbol map upload/);

    const unset = runBudget("unset", null);
    assert.equal(unset.output, "run=false", `${wf}::${job}: unset JOB_END skips upload`);
    assert.match(unset.res.stdout, /skipping desktop-mac symbol map upload/);
  }
});

test("darwin-arm64 desktop-mac symmap and UUID capture are best-effort under set -euo pipefail", (t) => {
  const macAppSh = readFileSync(new URL("../pion/app/scripts/mac-app.sh", import.meta.url), "utf8");
  const startMarker = '  if [ -n "${DESKTOP_MAC_SYMMAP_DIR:-}" ]; then';
  const startIdx = macAppSh.indexOf(startMarker);
  assert.ok(startIdx >= 0, "mac-app.sh contains desktop-mac symmap block");
  const endIdx = macAppSh.indexOf("\n  fi\n", startIdx);
  assert.ok(endIdx > startIdx, "mac-app.sh closes desktop-mac symmap block");
  const symmapBlock = macAppSh.slice(startIdx, endIdx + "\n  fi\n".length);

  const dir = mkdtempSync(join(tmpdir(), "desktop-mac-symmap-best-effort-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binDir = join(dir, "bin");
  mkdirSync(binDir);
  const fakeBin = join(dir, "stillfail");
  writeFileSync(fakeBin, "binary");
  const fakeNm = join(binDir, "nm");
  const fakeDwarfdump = join(binDir, "dwarfdump");

  const runCase = (
    name: string,
    nmScript: string,
    dwarfdumpScript: string,
    variant = "beta",
    symmapDir = join(dir, name),
  ) => {
    const argsLog = join(dir, `${name}.dwarfdump-args`);
    writeFileSync(fakeNm, nmScript, { mode: 0o755 });
    writeFileSync(fakeDwarfdump, dwarfdumpScript.replaceAll("__ARGS_LOG__", argsLog), { mode: 0o755 });
    const script = `set -euo pipefail\nVARIANT="$3"\nBIN="$1"\nDESKTOP_MAC_SYMMAP_DIR="$2"\n${symmapBlock}\necho "AFTER_SYMMAP"\n`;
    const res = spawnSync("/usr/bin/env", ["bash", "-c", script, "desktop-mac-symmap-test", fakeBin, symmapDir, variant], {
      cwd: dir,
      env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: dir },
      encoding: "utf8",
    });
    assert.ifError(res.error);
    const resolvedDir = symmapDir.startsWith("/") ? symmapDir : join(dir, symmapDir);
    return {
      res,
      dwarfdumpArgs: existsSync(argsLog) ? readFileSync(argsLog, "utf8").trim() : "",
      symmapPath: join(resolvedDir, `desktop-mac-${variant}-darwin-arm64.nm.gz`),
      uuidPath: join(resolvedDir, `desktop-mac-${variant}-darwin-arm64.uuid`),
    };
  };

  const sampleSymbols = "0000000100001000 T _main\n0000000100002000 T _helper\n";
  const sampleUuid = "UUID: 01234567-89AB-CDEF-0123-456789ABCDEF (arm64) stillfail\n";
  const recordingDwarfdump = `#!/bin/sh\nprintf '%s' "$*" > '__ARGS_LOG__'\nprintf '${sampleUuid.replace(/\n/g, "\\n")}'\n`;

  // (a) nm writes partial output and exits 1; outer script continues, leaves no .nm.gz or .tmp, and dwarfdump still writes .uuid.
  const nmFailed = runCase(
    "nm-fail",
    "#!/bin/sh\nprintf '0000000100000000 T _partial\\n'\nexit 1\n",
    recordingDwarfdump,
  );
  assert.equal(nmFailed.res.status, 0, nmFailed.res.stderr);
  assert.match(nmFailed.res.stdout, /AFTER_SYMMAP/);
  assert.match(
    nmFailed.res.stderr,
    /mac-app\.sh: warning: failed to generate symbol map .*desktop-mac-beta-darwin-arm64\.nm\.gz; continuing build/,
  );
  assert.equal(existsSync(`${nmFailed.symmapPath}.tmp`), false, "failed nm leaves no .nm.gz.tmp file");
  assert.equal(existsSync(nmFailed.symmapPath), false, "failed nm leaves no truncated .nm.gz file");
  assert.equal(existsSync(nmFailed.uuidPath), true, "dwarfdump still writes .uuid when nm fails");
  assert.equal(existsSync(`${nmFailed.uuidPath}.tmp`), false, "successful dwarfdump cleans .uuid.tmp file");
  assert.equal(nmFailed.dwarfdumpArgs, "--uuid stillfail", "dwarfdump receives basename without path separator");
  assert.equal(readFileSync(nmFailed.uuidPath, "utf8"), sampleUuid);

  // (b) dwarfdump fails and exits 1; .nm.gz stays intact, leaves no .uuid or .uuid.tmp, and outer script continues.
  const uuidFailed = runCase(
    "uuid-fail",
    `#!/bin/sh\nprintf '${sampleSymbols.replace(/\n/g, "\\n")}'\n`,
    "#!/bin/sh\nprintf '%s' \"$*\" > '__ARGS_LOG__'\nprintf 'UUID: PARTIAL'\nexit 1\n",
  );
  assert.equal(uuidFailed.res.status, 0, uuidFailed.res.stderr);
  assert.match(uuidFailed.res.stdout, /AFTER_SYMMAP/);
  assert.match(
    uuidFailed.res.stderr,
    /mac-app\.sh: warning: failed to capture binary UUID .*desktop-mac-beta-darwin-arm64\.uuid; continuing build/,
  );
  assert.equal(existsSync(uuidFailed.symmapPath), true, "nm .nm.gz stays intact when dwarfdump fails");
  assert.equal(existsSync(`${uuidFailed.symmapPath}.tmp`), false, "successful nm cleans .nm.gz.tmp file");
  assert.equal(gunzipSync(readFileSync(uuidFailed.symmapPath)).toString("utf8"), sampleSymbols);
  assert.equal(uuidFailed.dwarfdumpArgs, "--uuid stillfail", "failed dwarfdump still received basename");
  assert.equal(existsSync(uuidFailed.uuidPath), false, "failed dwarfdump leaves no .uuid file");
  assert.equal(existsSync(`${uuidFailed.uuidPath}.tmp`), false, "failed dwarfdump leaves no .uuid.tmp file");

  // (c) Both succeed for beta; .nm.gz and .uuid match expected output with no leftover .tmp files.
  const ok = runCase(
    "ok",
    `#!/bin/sh\nprintf '${sampleSymbols.replace(/\n/g, "\\n")}'\n`,
    recordingDwarfdump,
  );
  assert.equal(ok.res.status, 0, ok.res.stderr);
  assert.match(ok.res.stdout, /AFTER_SYMMAP/);
  assert.equal(ok.res.stderr, "");
  assert.equal(existsSync(ok.symmapPath), true, "successful symmap writes .nm.gz");
  assert.equal(existsSync(`${ok.symmapPath}.tmp`), false, "successful symmap cleans .nm.gz.tmp");
  assert.equal(gunzipSync(readFileSync(ok.symmapPath)).toString("utf8"), sampleSymbols);
  assert.equal(existsSync(ok.uuidPath), true, "successful dwarfdump writes .uuid");
  assert.equal(existsSync(`${ok.uuidPath}.tmp`), false, "successful dwarfdump cleans .uuid.tmp");
  assert.equal(ok.dwarfdumpArgs, "--uuid stillfail", "dwarfdump receives basename without path separator");
  assert.equal(readFileSync(ok.uuidPath, "utf8"), sampleUuid);

  // (d) VARIANT=stable with a relative DESKTOP_MAC_SYMMAP_DIR writes stable-named files and passes basename to dwarfdump.
  const stableOk = runCase(
    "stable-ok",
    `#!/bin/sh\nprintf '${sampleSymbols.replace(/\n/g, "\\n")}'\n`,
    recordingDwarfdump,
    "stable",
    "stable-rel",
  );
  assert.equal(stableOk.res.status, 0, stableOk.res.stderr);
  assert.match(stableOk.res.stdout, /AFTER_SYMMAP/);
  assert.equal(stableOk.res.stderr, "");
  assert.equal(existsSync(stableOk.symmapPath), true, "stable symmap writes desktop-mac-stable-darwin-arm64.nm.gz");
  assert.equal(existsSync(`${stableOk.symmapPath}.tmp`), false, "stable symmap cleans .nm.gz.tmp");
  assert.equal(gunzipSync(readFileSync(stableOk.symmapPath)).toString("utf8"), sampleSymbols);
  assert.equal(existsSync(stableOk.uuidPath), true, "stable dwarfdump writes desktop-mac-stable-darwin-arm64.uuid");
  assert.equal(existsSync(`${stableOk.uuidPath}.tmp`), false, "stable dwarfdump cleans .uuid.tmp");
  assert.equal(stableOk.dwarfdumpArgs, "--uuid stillfail", "stable dwarfdump receives basename without path separator");
  assert.equal(readFileSync(stableOk.uuidPath, "utf8"), sampleUuid);
});

test("pion-station-main delegates the 7 non-mesh tail suites to zero-pnpm station-host-linux-bin", () => {
  const repoRoot = join(import.meta.dirname, "..");
  const wf = readFileSync(join(repoRoot, ".github/workflows/pion-station-main.yml"), "utf8");
  const doc = docs[".github/workflows/pion-station-main.yml"]!;
  const jobs = doc.jobs!;

  const portableEnv = (jobs["station-host-portable"] as { env?: Record<string, string> }).env ?? {};
  const hostBuildPaths = portableEnv.HOST_BUILD_PATHS ?? "";
  assert.match(hostBuildPaths, /^\/station\/test\/child-processes\.ts$/m);
  assert.doesNotMatch(hostBuildPaths, /station\/package\.json/);
  assert.doesNotMatch(hostBuildPaths, /station\/pnpm-lock\.yaml/);

  const linuxBin = jobs["station-host-linux-bin"]!;
  const linuxBinSteps = linuxBin.steps!;
  assert.equal(
    linuxBinSteps.some((s) => s.uses === "./.github/actions/setup" || /\bpnpm\b/.test(s.run ?? "")),
    false,
    "station-host-linux-bin must stay zero-setup and zero-pnpm",
  );
  const buildIdx = linuxBinSteps.findIndex((s) => s.id === "build-linux-bin");
  const tailIdx = linuxBinSteps.findIndex((s) => s.id === "tail-suites");
  const uploadIdx = linuxBinSteps.findIndex((s) => s.name === "Upload shared Linux station-host binary");
  assert.ok(buildIdx >= 0 && tailIdx > buildIdx && uploadIdx > tailIdx, "tail-suites must run after build and before upload");
  const tailStep = linuxBinSteps[tailIdx]!;
  assert.equal(tailStep.if, undefined, "tail-suites must also run when only host_linux_bin_cache is true");
  const tailRun = tailStep.run ?? "";
  for (const suite of ["peers.mjs", "uploads", "slack_cards", "plugin_mcp", "cards.mjs", "events.mjs", "lifecycle.mjs"]) {
    assert.ok(tailRun.includes(suite), `tail-suites missing ${suite}`);
  }
  const cardsPos = tailRun.indexOf("node pion/station-host/tests/cards.mjs");
  const eventsPos = tailRun.indexOf("node pion/station-host/tests/events.mjs");
  assert.ok(cardsPos >= 0 && eventsPos > cardsPos, "cards.mjs must finish before events.mjs starts");
  assert.doesNotMatch(tailRun.slice(cardsPos, eventsPos), /&\s*(?:$|\n)/, "cards.mjs must not run in background");
  const waitPeersPos = tailRun.indexOf('wait "$p_peers"');
  const lifePos = tailRun.indexOf("node pion/station-host/tests/lifecycle.mjs");
  assert.ok(waitPeersPos >= 0 && lifePos > waitPeersPos, "lifecycle.mjs must run after peers.mjs exits");

  const triggerMatch = /needs\.pion-main-unit\.result == 'success' && \(needs\.pion-main-unit\.outputs\.host_e2e == 'true'[^)]+\)/.exec(
    linuxBin.if ?? "",
  );
  assert.ok(triggerMatch, "station-host-linux-bin if must include the shared trigger predicate");
  const expectedExpr = `\${{ ${triggerMatch[0]} }}`;
  const hostSteps = jobs["station-host"]!.steps!;
  const hostStep = hostSteps.find((s) => s.id === "host")!;
  const dumpStep = hostSteps.find((s) => s.name === "Dump unprinted station-host suite log tails on failure or cancellation")!;
  assert.equal(hostStep.env?.HAS_LINUX_BIN, expectedExpr);
  assert.equal(dumpStep.env?.HAS_LINUX_BIN, expectedExpr);

  const gate = jobs["pion-station-main-gate"]!;
  const gateNeeds = (gate as { needs?: string | string[] }).needs;
  assert.ok(Array.isArray(gateNeeds) && gateNeeds.includes("station-host-linux-bin"));
  const gateCheck = gate.steps!.find((s) => s.name === "Check pion-station-main job results")!;
  assert.equal(gateCheck.env?.RES_STATION_HOST_LINUX_BIN, "${{ needs.station-host-linux-bin.result }}");
  assert.match(gateCheck.run ?? "", /station-host-linux-bin:\$RES_STATION_HOST_LINUX_BIN/);
  assert.match(gateCheck.run ?? "", /\[ "\$res" != "success" \] && \[ "\$res" != "skipped" \]/);

  const peersSrc = readFileSync(join(repoRoot, "pion/station-host/tests/peers.mjs"), "utf8");
  assert.doesNotMatch(peersSrc, /createRequire|station\/package\.json|from\s+["']ws["']|\(["']ws["']\)/);
  assert.match(wf, /station-host-linux-bin:/);
});

test("stable-updater-cache.yml saves the Mac updater under the paths and key stable.yml's desktop-build restores", () => {
  const cacheOf = (step: Step | undefined) => ({ path: step?.with?.path, key: step?.with?.key });
  const restored = docs[".github/workflows/stable.yml"]!.jobs!["desktop-build"]!.steps!.find(s => s.id === "updater");
  const mac = docs[".github/workflows/stable-updater-cache.yml"]!.jobs!.mac! as { needs?: unknown; "runs-on"?: string; steps?: Step[] };
  const want = cacheOf(restored);
  assert.match(String(want.key), /^app-mac-updater-v2-\$\{\{ hashFiles\(/);
  assert.deepEqual(cacheOf(mac.steps!.find(s => s.id === "updater")), want);
  const saves = mac.steps!.filter(s => s.uses?.startsWith("actions/cache/save@"));
  assert.deepEqual(saves.map(cacheOf), [want]);
  // One Mac builds and saves it, whatever becomes of the Windows jobs.
  assert.equal(mac["runs-on"], "macos-26");
  assert.equal(mac.needs, undefined);
  // The checkout has every file the key is made of.
  const dirs = String(mac.steps!.find(s => s.uses?.startsWith("actions/checkout@"))!.with!["sparse-checkout"]).trim().split("\n");
  for (const [, file] of String(want.key).matchAll(/'([^']+)'/g)) {
    assert.ok(dirs.some(d => file === d || file!.startsWith(d + "/")), `${file} is checked out`);
  }
});

test("mac-app.sh builds the updater with its own pinned pionc when PIONC names the app's", () => {
  const macAppSh = readFileSync(new URL("../pion/app/scripts/mac-app.sh", import.meta.url), "utf8");
  const from = macAppSh.indexOf('  if [ -n "${INVAR_UPDATER_BIN:-}" ]');
  const block = macAppSh.slice(from, macAppSh.indexOf("  UPDATER_MINOS=", from));
  assert.ok(from > 0 && block.includes("pion/updater/scripts/build.sh"), "mac-app.sh builds the updater");
  const dir = mkdtempSync(join(tmpdir(), "mac-updater-pionc-"));
  try {
    const put = (path: string, text: string, mode = 0o644) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text, { mode });
    };
    const pin = "a".repeat(40);
    const files = ["bin/pionc", "bin/qbe", "lib/libpionrt.a", "share/pion/runtime/pion_rt.c", "share/pion/runtime/pion_rt.h"];
    const toolchain = (root: string, sha: string) => {
      for (const f of files) put(`${root}/${f}`, `${sha} ${f}\n`, 0o755);
      put(`${root}/TOOLCHAIN_SHA`, sha + "\n");
      put(`${root}/SHA256SUMS`, files.map(f => `${createHash("sha256").update(`${sha} ${f}\n`).digest("hex")}  ${f}\n`).join(""));
    };
    toolchain(`cache/pion-station-toolchain/${pin}`, pin);
    toolchain("app-toolchain", "b".repeat(40));
    put("src/pion/station/TOOLCHAIN", pin + "\n");
    put("src/pion/station/scripts/ensure-pionc.sh", readFileSync(new URL("../pion/station/scripts/ensure-pionc.sh", import.meta.url), "utf8"));
    // The build itself stands in: it asks ensure-pionc.sh for its compiler as pion/updater/scripts/build.sh does.
    put("src/pion/updater/scripts/build.sh", `set -eu
env_out=$(sh "$(dirname "$0")/../../station/scripts/ensure-pionc.sh" --print-env)
eval "$env_out"
printf '%s\\n' "$PION_BUILD_SHA" "$PIONC" "$PION_QBE" "$PION_RT_DIR" "\${PION_RT_SRC:-none}" "$PION_REQUIRE_PINNED" > "$2"
chmod +x "$2"
`);
    for (const f of ["updater/pion.toml", "updater/pion.lock", "updater/packages/updater_cli/pion.toml", "updater/packages/updater_cli/src/a.pion",
      "base/packages/base_codec/pion.toml", "base/packages/base_codec/src/a.pion"]) put(`src/pion/${f}`, "x\n");
    mkdirSync(join(dir, "out"));
    const app = join(dir, "app-toolchain");
    const run = spawnSync("bash", ["-c", `set -euo pipefail\n${block}\nprintf '%s\\n' "$PIONC" "$PION_QBE" "$PION_RT_SRC"; cat "$UPDATER_BIN"`], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH, HOME: dir, XDG_CACHE_HOME: join(dir, "cache"), SF_SRC: join(dir, "src"), OUT: join(dir, "out"),
        MACOSX_DEPLOYMENT_TARGET: "12.0", PIONC: `${app}/bin/pionc`, PION_QBE: `${app}/bin/qbe`, PION_RT_SRC: `${app}/share/pion/runtime/pion_rt.c`,
      },
    });
    assert.equal(run.status, 0, run.stderr);
    const real = execFileSync("sh", ["-c", 'cd "$1" && pwd -P', "sh", join(dir, "cache/pion-station-toolchain", pin)], { encoding: "utf8" }).trim();
    assert.deepEqual(run.stdout.trim().split("\n"), [
      // the app's own build keeps its compiler
      `${app}/bin/pionc`, `${app}/bin/qbe`, `${app}/share/pion/runtime/pion_rt.c`,
      pin, `${real}/bin/pionc`, `${real}/bin/qbe`, `${real}/share/pion/runtime`, "none", "1",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the api job's sparse checkout holds every file the API's Worker is bundled of", () => {
  const block = /sparse-checkout: &cloud-api-paths \|\n((?: {12}\S+\n)+)/.exec(pipeline)![1]!;
  const held = block.trim().split(/\s+/);
  const root = new URL("..", import.meta.url).pathname, seen = new Set<string>(), todo = ["cloud/src/index.ts"];
  for (let file = todo.pop(); file; file = todo.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    // (a type's import is no file of the bundle)
    if (/\.(ts|mjs|js)$/.test(file)) for (const [, from] of readFileSync(join(root, file), "utf8").matchAll(/^(?:import(?! type)|export(?! type)|\})[^"\n]*?(?:from )?"(\.[^"]+)"/gm)) {
      const at = posix.join(dirname(file), from!);
      todo.push([at, `${at}.ts`, `${at}/index.ts`].find((p) => existsSync(join(root, p)) && statSync(join(root, p)).isFile())!);
    }
  }
  for (const file of ["web/public/privacy.html", "web/public/en/privacy.html", "shared/legal.ts", "pion/rules/js/rules.wasm"]) assert.ok(seen.has(file), `${file} is followed`);
  // (a cone also holds the files of each directory above the ones it names)
  const isHeld = (f: string) => held.some((d) => f.startsWith(d + "/") || d.startsWith(dirname(f) + "/"));
  assert.deepEqual([...seen].filter((f) => !isHeld(f)), []);
});
