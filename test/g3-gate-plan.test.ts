import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { planBatch, planMatrix } from "./plan-matrix.ts";
import { inputsIn, inputsOf, tree } from "../scripts/native.ts";
// @ts-expect-error: hash.mjs is plain JavaScript
import { hashScope } from "../.github/actions/pion-cas/hash.mjs";

// The Pion station's real-process closed loop (G3, station/side/pion-station-sessions-host-e2e.test.ts) as a merge
// check: scripts/check.sh's part station runs it (pipeline.yml's check-base, in gate.needs) for a change to what it
// runs, with the binaries it runs planned by scripts/plan.sh. Each pionc CAS slot has one writer (.github/actions/pion-cas).

const root = fileURLToPath(new URL("..", import.meta.url));
const check = readFileSync(join(root, "scripts/check.sh"), "utf8");
const pipeline = readFileSync(join(root, ".github/workflows/pipeline.yml"), "utf8");

const quoted = (name: string) => {
  const m = new RegExp(`^ *${name}='(.*)'$`, "m").exec(check);
  assert.ok(m, `scripts/check.sh says ${name}`);
  return m[1]!;
};
const g3Paths = quoted("g3_paths");
const g3But = quoted("g3_paths_but");
// (as check.sh's touches_but asks it: grep -E, not JavaScript's regular expressions; batched for speed)
const g3Batch = (paths: string[]): Set<string> => {
  if (paths.length === 0) return new Set();
  const r = spawnSync("sh", ["-c", '{ grep -E "$1" || true; } | { grep -vE "$2" || true; }', "_", g3Paths, g3But], {
    input: `${paths.join("\n")}\n`, encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  return new Set(r.stdout.split("\n").filter(Boolean));
};
const plan = (path: string) => {
  const run = spawnSync("bash", [join(root, "scripts/plan.sh")], {
    input: `${path}\n`, encoding: "utf8", env: { ...process.env, range: "x..y", GITHUB_REF: "refs/heads/branch", GITHUB_EVENT_NAME: "push" },
  });
  assert.equal(run.status, 0, run.stderr);
  return Object.fromEntries(run.stdout.trim().split("\n").map((l) => l.split("=", 2) as [string, string]));
};
// [changed path, runs G3, plan's station (station-pion:linux-x64 and pion-reader:linux-x64 built when missing)]
const cases: [string, boolean, boolean][] = [
  ["pion/station-main/packages/station_cli/src/cli.pion", true, true],
  ["pion/station-main/packages/station_sessions_host/src/actors_host.pion", true, true],
  ["pion/station-main/pion.lock", true, true],
  ["pion/station-host/scripts/build.sh", true, true],
  ["pion/station-host/pion.lock", true, true],
  ["pion/station-host/host_sessions/src/member_reads.pion", true, true],
  ["pion/station/packages/js_json/src/date_and_ops.pion", true, true],
  ["pion/station/TOOLCHAIN", true, true],
  ["pion/station/scripts/ensure-pionc.sh", true, true],
  ["pion/rules/packages/lock/src/lock.pion", true, true],
  ["pion/sched/packages/sched_core/src/decide.pion", true, true],
  ["pion/base/packages/base_codec/src/codec.pion", true, true],
  // (the helpers the host's generated codecs call, linked into it; the generator itself is not)
  ["pion/tools/codecgen/packages/codecgen_rt/src/codecgen_rt.pion", true, true],
  ["pion/tools/codecgen/pion.toml", true, true],
  ["pion/runner/packages/stillfail_runner/src/main.pion", true, true],
  ["pion/runner/scripts/build.sh", true, true],
  ["pion/runner/tests/native.c", false, false],
  ["pion/launcher/launcher/src/main.pion", true, true],
  ["pion/launcher/scripts/build.sh", true, true],
  ["pion/launcher/tests/native.c", false, false],
  ["station/native/mesh/src/lib.rs", true, true],
  ["client/shell/src/lib.rs", true, true],
  ["libs/mesh-transport/src/lib.rs", true, true],
  ["client/i18n/catalog/en/station.json", true, true],
  // (the binaries' keys do not read the test: they come from the release, published by main)
  ["station/side/pion-station-sessions-host-e2e.test.ts", true, false],
  ["station/test/sessions-host-ops.json", true, false],
  ["scripts/g3-timeout.mjs", true, false],
  // (their own unit tests run in pion-station-main.yml's and pion-station.yml's jobs; their notes run nothing)
  ["pion/station-main/packages/station_cli/src/station_cli_test.pion", false, false],
  ["pion/station/packages/js_json/src/js_json_test.pion", false, false],
  ["pion/station-main/AGENTS.md", false, false],
  ["pion/station-host/AGENTS.md", false, false],
  ["pion/tools/codecgen/packages/codecgen_rt/AGENTS.md", false, false],
  ["pion/tools/codecgen/packages/codecgen/src/emit.pion", false, false],
  ["pion/station-host/tests/e2e/comma-worker.test.ts", false, false],
  ["pion/station-main/scripts/ci_plan_pion_station_main.py", false, false],
  ["pion/station/scripts/ci_plan_pion_station.py", false, false],
  ["pion/station/scripts/test_ci_plan_pion_station.py", false, false],
  ["station/side/pion-station-e2e.test.ts", false, false],
  ["pion/client-core/packages/sync/src/sync.pion", false, false],
];

test("G3 runs for every change to what it runs, and plan builds the binaries a change gives new keys", async () => {
  const matched = g3Batch(cases.map(([path]) => path));
  const plans = await planMatrix(cases.map(([changed]) => ({
    changed, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/branch", range: "x..y",
  })));
  cases.forEach(([path, runs, station], i) => {
    assert.equal(matched.has(path), runs, `G3 for ${path}`);
    assert.equal(plans[i]!.flags.station, String(station), `plan's station for ${path}`);
  });
});

test("plan.sh reads the G3 paths from check.sh and scopes non-G3 check_base", async () => {
  const patterns = spawnSync("bash", ["-ec", 'PLAN_SOURCE=1; . scripts/plan.sh; echo "$_plan_g3_paths"; echo "$_plan_g3_paths_but"'], {
    cwd: root, encoding: "utf8",
  });
  assert.equal(patterns.status, 0, patterns.stderr);
  assert.deepEqual(patterns.stdout.trim().split("\n"), [g3Paths, g3But]);

  const batch = planBatch("pull_request");
  const { checkPlan, verify } = batch.group();


  for (const path of [
    "shared/shapes/lock.ts",
    "cloud/src/index.ts",
    "client/i18n/catalog/en/core-misc.json",
  ]) {
    for (const ev of ["pull_request", "merge_group"]) {
      checkPlan(path, { GITHUB_EVENT_NAME: ev }, (out) => {
        assert.equal(out.check_base, "true", `${ev} check_base true for ${path}`);
        assert.equal(out.check_base_g3, "false", `${ev} check_base_g3 false for non-G3 ${path}`);
      });
    }
  }

  for (const path of [
    "pion/station-host/host_sessions/src/actor.pion",
    "station/side/pion-station-sessions-host-e2e.test.ts",
  ]) {
    for (const ev of ["pull_request", "merge_group"]) {
      checkPlan(path, { GITHUB_EVENT_NAME: ev }, (out) => {
        assert.equal(out.check_base, "true", `${ev} check_base true for ${path}`);
        assert.equal(out.check_base_g3, "true", `${ev} check_base_g3 true for G3 ${path}`);
      });
    }
  }

  checkPlan("shared/shapes/lock.ts", { range: "all" }, (flags) => assert.equal(
    flags.check_base_g3,
    "true",
    "range=all enables check_base_g3",
  ));
  checkPlan("shared/shapes/lock.ts", { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "schedule" }, (flags) => assert.equal(
    flags.check_base_g3,
    "true",
    "push to main enables check_base_g3",
  ));
  await batch.run();
  verify();
});

test("plan has G3's binaries built whenever check-base widens its range to all for a change to CI's own files", async () => {
  // check-base's own words for it (pipeline.yml, base-inputs): what they widen runs every step, G3 among them.
  const start = pipeline.indexOf("\n  check-base:\n");
  const widen = /ci_changed" \| (grep '\^\\\.github\/' \| grep -vE '[^']+' >\/dev\/null); then range=all; fi/.exec(pipeline.slice(start))![1]!;
  const cli = ".github/workflows/release-link-cli.yml";
  const files: [string[], boolean][] = [
    [[".github/workflows/deploy-link.yml"], true],
    [[".github/workflows/pipeline.yml"], true],
    [[".github/actions/node/action.yml"], true],
    // (a rules file is taken out before plan picks its parts, not before check-base reads what changed)
    [[".github/AGENTS.md", "shared/shapes/lock.ts"], true],
    [[cli, ".github/workflows/deploy-link.yml"], true],
    [[cli], false],
    [[cli, "cloud/monoid-link/cli_release.py", "cloud/monoid-link/cli_release_test.py"], false],
    [[".github/workflows/relay.yml"], false],
  ];
  const range = `${"a".repeat(40)}..${"b".repeat(40)}`;
  const events = ["pull_request", "merge_group"];
  const plans = await planMatrix(events.flatMap((GITHUB_EVENT_NAME) => files.map(([paths]) => ({
    changed: paths.join("\n"), range, GITHUB_REF: "refs/heads/branch", GITHUB_EVENT_NAME,
  }))));
  events.forEach((event, e) => files.forEach(([paths, all], i) => {
    const what = `${event}: ${paths.join(" ")}`;
    const { flags } = plans[e * files.length + i]!;
    const widened = spawnSync("bash", ["-c", widen], { input: `${paths.join("\n")}\n` }).status === 0;
    assert.equal(widened, all, `${what}: check-base's range`);
    if (all) assert.equal(flags.check_base, "true", `${what}: check_base`);
    // (native-missing-plan.test.ts: this flag alone has station-pion:linux-x64 built ahead)
    assert.equal(flags.check_base_g3, String(all), `${what}: check_base_g3`);
    if (paths.includes(cli)) assert.equal(flags.check_linux, "true", `${what}: check_linux`);
  }));
  // Its workflow alone still has the command line release's own guards run (check.sh's part ts, check-linux's).
  const guards = /  if touches '([^']+)'; then\n    prep cloud deps cloud\n.*cli_release_test\.py/.exec(check)?.[1];
  assert.ok(guards, "check.sh runs cli_release_test.py");
  assert.equal(spawnSync("grep", ["-qE", guards], { input: `${cli}\n` }).status, 0);
});

test("G3 runs for a change to any file the binaries it runs are built from (scripts/native.ts's inputs)", () => {
  // (in one grep: every input file of station-pion, pion-reader, the shell they link, mesh and runner g3_paths leaves
  // out, or g3_paths_but takes back)
  const g3Parts = ["station-pion", "pion-reader", "shell-station", "mesh", "runner"];
  const partPaths = g3Parts.map((part) => inputsOf(part));
  const positivePaths = [...new Set(partPaths.flat().filter((p) => !p.startsWith(":(exclude")))];
  const listed = positivePaths.some((p) => p.startsWith(":"))
    ? tree(root)
    : (() => {
        const gitOut = (args: string[]) => {
          const r = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
          assert.equal(r.status, 0, r.stderr);
          return r.stdout;
        };
        const staged: [string, string][] = [];
        for (const line of gitOut(["ls-files", "-s", "-z", "--", ...positivePaths]).split("\0")) {
          if (!line) continue;
          const [meta, path] = line.split("\t");
          staged.push([path!, meta!.split(" ")[1]!]);
        }
        const tracked = gitOut(["diff-files", "--name-only", "-z", "--", ...positivePaths]).split("\0").filter(Boolean);
        const untracked = gitOut(["ls-files", "-o", "--exclude-standard", "-z", "--", ...positivePaths]).split("\0").filter(Boolean);
        return { root, staged, dirty: [...new Set([...tracked, ...untracked])], hashes: new Map<string, string>() };
      })();
  const files = [...new Set(partPaths.flatMap((paths) => inputsIn(listed, paths)!.map(([file]) => file)))];
  assert.ok(files.length > 500, `${files.length} input files`);
  assert.ok(files.includes("pion/tools/codecgen/packages/codecgen_rt/src/codecgen_rt.pion"), "station-pion is built from codecgen_rt");
  assert.ok(files.includes("pion/tools/codecgen/pion.toml"), "station-pion is built from the manifest pionc reads above codecgen_rt");
  // (codecgen_rt names its dependencies by path, so the workspace above it decides none of them)
  assert.doesNotMatch(readFileSync(join(root, "pion/tools/codecgen/packages/codecgen_rt/pion.toml"), "utf8"), /workspace\s*=\s*true/);
  const run = spawnSync("sh", ["-c", '{ grep -vE "$1"; } ; true', "_", g3Paths], { input: `${files.join("\n")}\n`, encoding: "utf8" });
  const missed = run.stdout.split("\n").filter(Boolean);
  const taken = spawnSync("sh", ["-c", 'grep -E "$1" || true', "_", g3But], { input: `${files.join("\n")}\n`, encoding: "utf8" })
    .stdout.split("\n").filter(Boolean);
  assert.deepEqual(missed, [], "inputs G3 does not run for");
  assert.deepEqual(taken, [], "inputs g3_paths_but leaves out");
  const sampled = files.filter((_, i) => i % 50 === 0);
  const sampledG3 = g3Batch(sampled);
  for (const file of sampled) assert.ok(sampledG3.has(file), file);
});

test("G3 runs in check-base, in gate.needs, with the binaries this run built and the sessions host on", () => {
  const job = (name: string) => {
    const start = pipeline.indexOf(`\n  ${name}:\n`);
    assert.ok(start >= 0, `pipeline.yml has ${name}`);
    const end = pipeline.slice(start + 1).search(/\n  [a-z0-9-]+:\n/);
    return pipeline.slice(start, end < 0 ? undefined : start + 1 + end);
  };
  const gate = /needs: \[([^\]]+)\]/.exec(job("gate"))![1]!.split(",").map((s) => s.trim());
  assert.ok(gate.includes("check-base"), "gate waits for check-base");
  const base = job("check-base");
  assert.match(base, /STILLFAIL_CHECK_PART: station core/);
  assert.match(base, /uses: \.\/\.github\/actions\/natives\n/);
  assert.match(base, /if: \$\{\{ !cancelled\(\) && needs\.plan\.result == 'success' && contains\(fromJSON\('\["success","skipped"\]'\), needs\.natives-build-linux\.result\) && contains\(fromJSON\('\["success","skipped"\]'\), needs\.natives-readers-linux\.result\) && \(\(github\.ref != 'refs\/heads\/main' && needs\.plan\.outputs\.check_base == 'true'\) \|\| github\.event_name == 'workflow_dispatch'\) \}\}/);
  const baseNeeds = /needs: \[([^\]]+)\]/.exec(base)![1]!.split(",").map((s) => s.trim());
  assert.deepEqual(baseNeeds, ["plan", "natives-build-linux", "natives-readers-linux"]);
  // (a branch's natives: what station=true wants of Linux, and the runner always; the mesh part is the prebuild workflow's)
  const planJob = readFileSync(join(root, "scripts/plan-job.sh"), "utf8");
  assert.match(pipeline, /run: bash scripts\/plan-job\.sh\n/);
  assert.match(planJob, /plan_has\(\) \{ \[\[ \$plan_raw == \*\$'\\n'"\$1=true"\$'\\n'\* \]\]; \}/);
  const want = /if plan_has station; then\n\s+want="\$want ([^"]+)"/.exec(planJob);
  assert.ok(want, "plan's natives step wants the station's parts when station=true");
  for (const part of ["pion-reader:linux-x64", "station-pion:linux-x64"]) assert.ok(want[1]!.split(" ").includes(part), part);
  const branch = /^ {2}BRANCH_NATIVES: (.+)$/m.exec(pipeline)![1]!.split(" ");
  assert.ok(branch.includes("runner:linux-x64"));
  // (the step: every binary it runs by native.ts, the sessions host said on, the leak guard of station tests, 15 s)
  const step = check.split("\n").find((l) => l.includes('remembered "tests: Pion station sessions host (G3)"'));
  assert.ok(step, "check.sh runs G3");
  const gateStart = check.lastIndexOf("  if part station &&", check.indexOf(step));
  assert.ok(gateStart >= 0);
  const host = check.slice(gateStart, check.indexOf(step) + step.length);
  assert.match(host, /^  if part station && .*touches_but "\$g3_paths" "\$g3_paths_but"; then\n(?: *#.*\n)* *remembered /);
  assert.doesNotMatch(host, /prep station|after station/);
  assert.match(step, /STILLFAIL_PION_SESSIONS_HOST=1 STILLFAIL_STATION_HOST=1 node \.\.\/scripts\/g3-timeout\.mjs 120000 -- node \.\.\/scripts\/native\.ts run mesh runner pion-reader station-pion -- /);
  assert.match(step, /--import \.\/test\/setup-env\.mjs --test --test-reporter=tap --test-timeout=15000 side\/pion-station-sessions-host-e2e\.test\.ts > "\$tap"/);
  assert.match(step, /grep -qx "# skipped 0" "\$tap" \|\| \{/);
  assert.match(check, /if part station && \[ -n "\$g3_host" \] && touches_but "\$g3_paths" "\$g3_paths_but"; then/);
});

test("each writable pionc CAS slot has one bounded save step after its restore", () => {
  for (const file of ["pipeline.yml", "pion-station-main.yml"]) {
    const yml = readFileSync(join(root, ".github/workflows", file), "utf8");
    // (a step: from its "      - " to the next one's; the CAS's are those using the action)
    const steps = yml.split(/\n(?= {6}- )/).filter((s) => /^ {8}uses: \.\/\.github\/actions\/pion-cas$|^ {6}- uses: \.\/\.github\/actions\/pion-cas$/m.test(s));
    const restores = new Map<string, number>(), saves = new Map<string, number>(), readonlyRestores = new Set<string>();
    for (const s of steps) {
      const m = /with: \{ (mode: (save|restore), )?slot: (?:"([^"]+)"|([^,} ]+))/.exec(s);
      assert.ok(m, `${file}: a pion-cas step says its slot\n${s}`);
      const mode = m[2], slot = m[3] ?? m[4]!;
      if (mode === "save") {
        saves.set(slot, (saves.get(slot) ?? 0) + 1);
        assert.match(s, /timeout-minutes: 1\n/, `${file}: a save is bounded\n${s}`);
        assert.match(s, /if: always\(\) && !cancelled\(\)/, `${file}: a save runs after a failed build too\n${s}`);
        assert.match(s, /key: "\$\{\{ steps\.pion-cas\.outputs\.key \}\}", hit: "\$\{\{ steps\.pion-cas\.outputs\.hit \}\}"/, `${file}: a save takes restore's key\n${s}`);
      } else if (mode === "restore") {
        // Explicit `mode: restore` without `id: pion-cas` is a read-only borrower of another job's slot (no extra slot, no save).
        assert.doesNotMatch(s, /id: pion-cas\n/, `${file}: a read-only restore omits id: pion-cas\n${s}`);
        readonlyRestores.add(slot);
      } else {
        restores.set(slot, (restores.get(slot) ?? 0) + 1);
        assert.match(s, /id: pion-cas\n/, `${file}: a restore is the step its save reads\n${s}`);
      }
    }
    assert.ok(restores.size > 0, `${file} keeps pionc's CAS`);
    assert.deepEqual([...saves.keys()].sort(), [...restores.keys()].sort(), `${file}: a save for every restore`);
    for (const slot of readonlyRestores) assert.ok(saves.has(slot), `${file}: read-only restore borrows an existing saved slot (${slot})`);
    // (hosted build/reader steps are YAML anchors shared across natives-build-linux/natives-build and the 5 reader/harness
    // jobs: plan builds a target's Pion parts in one of those jobs a run, never two)
    for (const [slot, n] of [...restores, ...saves]) assert.equal(n, 1, `${file}: slot ${slot} once`);
  }
  // (main alone saves: a branch's entries pushed others out of a full cache and were evicted in minutes themselves)
  const action = readFileSync(join(root, ".github/actions/pion-cas/action.yml"), "utf8");
  assert.match(action, /if \[ "\$GITHUB_REF" != refs\/heads\/main \]; then\n\s+echo "pion-cas: not saving on a branch/);
});

test("station-host-linux-bin builds the shared host once with slot station-host-e2e-faults-0 and downstream consumers drop pion-cas", () => {
  const workflow = readFileSync(join(root, ".github/workflows/pion-station-main.yml"), "utf8");
  const jobBlockOf = (name: string) => workflow.split(`\n  ${name}:\n`)[1]?.split(/\n  [\w-]+:\n/)[0];
  const builder = jobBlockOf("station-host-linux-bin");
  assert.ok(builder, "station-host-linux-bin job exists");
  const steps = builder.split(/\n(?= {6}- )/).filter((s) => s.includes("uses: ./.github/actions/pion-cas"));
  assert.equal(steps.length, 2, "one restore and one save");
  const [restore, save] = steps;
  assert.ok(restore && save);
  assert.doesNotMatch(restore, /^\s*(?:- )?if:/m, "builder always restores");
  assert.match(restore, /^        with: \{ slot: station-host-e2e-faults-0, seed: station-host \}$/m);
  assert.match(save, /^        with: \{ mode: save, slot: station-host-e2e-faults-0, key: "\$\{\{ steps\.pion-cas\.outputs\.key \}\}", hit: "\$\{\{ steps\.pion-cas\.outputs\.hit \}\}" \}$/m);
  assert.equal(save.split("\n")[0]?.trim(), "- if: always() && !cancelled() && github.ref == 'refs/heads/main'");
  for (const consumer of ["station-host-e2e", "station-host-engines", "station-host-rows-parity"]) {
    const block = jobBlockOf(consumer);
    assert.ok(block, `${consumer} job exists`);
    assert.doesNotMatch(block, /uses: \.\/\.github\/actions\/pion-cas/, `${consumer} must not restore or save pion-cas`);
    assert.match(block, /uses: actions\/download-artifact@v8/, `${consumer} downloads the shared host binary`);
    assert.doesNotMatch(block, /fb241-pion-bridge-linux-x64-/, `${consumer} must not download the token-only fb241 bridge artifact`);
  }
  assert.match(builder, /BUILD_FB241_BRIDGE: \$\{\{ needs\.pion-main-unit\.outputs\.host_token == 'true' && '1' || '0' \}\}/);
  assert.match(builder, /name: fb241-pion-bridge-linux-x64-\$\{\{ github\.sha \}\}/);
  const tokenBlock = jobBlockOf("station-host-token");
  assert.ok(tokenBlock, "station-host-token job exists");
  assert.match(tokenBlock, /name: fb241-pion-bridge-linux-x64-\$\{\{ github\.sha \}\}/);
});

const casAction = join(root, ".github/actions/pion-cas");
const casInputs = JSON.parse(readFileSync(join(casAction, "inputs.json"), "utf8"));

test("pion-cas scopes station-host git checkouts & sources separately, verifies subdir manifests, and drops bare repos/", (t) => {
  const action = readFileSync(join(root, ".github/actions/pion-cas/action.yml"), "utf8");
  const extractStep = (stepId: string) => {
    const marker = `    - id: ${stepId}\n`;
    const start = action.indexOf(marker);
    assert.ok(start >= 0, `action.yml has step ${stepId}`);
    const rest = action.slice(start + marker.length);
    const nextStep = rest.search(/\n    - /);
    const block = nextStep < 0 ? rest : rest.slice(0, nextStep);
    const runIdx = block.indexOf("\n      run: |\n");
    assert.ok(runIdx >= 0, `step ${stepId} has run block`);
    const script = block
      .slice(runIdx + "\n      run: |\n".length)
      .split("\n")
      .map((l) => (l.startsWith("        ") ? l.slice(8) : l))
      .join("\n");
    return { block, script };
  };

  const { block: scopeStep, script: scopeScript } = extractStep("scope");
  const { block: keyStep, script: keyScript } = extractStep("key");
  const { script: gitBudgetScript } = extractStep("git-budget");
  const restore = "inputs.mode == 'restore'";
  for (const step of [scopeStep, keyStep]) {
    assert.equal(step.split("\n")[0]?.trim(), `if: ${restore}`);
    assert.ok(step.includes("SLOT: ${{ inputs.slot }}"));
  }
  assert.ok(keyStep.includes("SCOPE: ${{ steps.scope.outputs.scope }}"));
  assert.doesNotMatch(keyStep, /hashFiles\(/);
  const fixture = mkdtempSync(join(tmpdir(), "pion-cas-inputs-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const put = (path: string, text = path) => {
    const file = join(fixture, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };

  const cleanGitEnv = (): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of [
      "GIT_DIR",
      "GIT_INDEX_FILE",
      "GIT_WORK_TREE",
      "GIT_COMMON_DIR",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    ]) {
      delete env[k];
    }
    return env;
  };

  const runKeyCli = (slot: string, parts = "", cwd = fixture, actionDir = casAction) => {
    const tmp = mkdtempSync(join(tmpdir(), "pion-cas-key-"));
    try {
      const ghEnv = join(tmp, "env");
      const ghOut = join(tmp, "out");
      const scopeOut = join(tmp, "scope");
      writeFileSync(ghEnv, "");
      writeFileSync(ghOut, "");
      const env = { ...cleanGitEnv(), GITHUB_ENV: ghEnv, SLOT: slot, PARTS: parts };
      const selected = spawnSync("bash", ["-euo", "pipefail", "-c", scopeScript], {
        cwd,
        encoding: "utf8",
        env: { ...env, GITHUB_OUTPUT: scopeOut },
      });
      assert.equal(selected.status, 0, selected.stderr);
      assert.equal(readFileSync(ghEnv, "utf8"), "");
      const scope = /^scope=(host|station|core|updater)$/.exec(readFileSync(scopeOut, "utf8").trim())?.[1];
      assert.ok(scope, "scope step selects host, station, core or updater");
      const res = spawnSync("bash", ["-euo", "pipefail", "-c", keyScript], {
        cwd,
        encoding: "utf8",
        env: {
          ...env,
          GITHUB_OUTPUT: ghOut,
          SCOPE: scope,
          SEED: "other",
          GITHUB_ACTION_PATH: actionDir,
        },
      });
      assert.equal(res.status, 0, res.stderr);
      const maxMb = /^PION_CACHE_MAX_MB=(\d+)$/m.exec(readFileSync(ghEnv, "utf8"))?.[1];
      const parsed = Object.fromEntries(
        readFileSync(ghOut, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => {
            const i = l.indexOf("=");
            return [l.slice(0, i), l.slice(i + 1)];
          }),
      );
      if (maxMb) parsed._max_mb = maxMb;
      return parsed;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };

  // Run the real action.yml scope + key shell steps with hashScope computed in-process to avoid ~40 cold node forks.
  const runKey = (slot: string, parts = "", cwd = fixture, actionDir = casAction) => {
    const tmp = mkdtempSync(join(tmpdir(), "pion-cas-key-"));
    try {
      const ghEnv = join(tmp, "env");
      const ghOut = join(tmp, "out");
      const scopeOut = join(tmp, "scope");
      writeFileSync(ghEnv, "");
      writeFileSync(ghOut, "");
      const inputsFile = join(actionDir, "inputs.json");
      const combined = [
        `GITHUB_OUTPUT=${JSON.stringify(scopeOut)}`,
        scopeScript,
        `test ! -s "$GITHUB_ENV"`,
        `scope=$(sed -n 's/^scope=//p' ${JSON.stringify(scopeOut)})`,
        `printf 'SCOPE=%s\\n' "$scope"`,
      ].join("\n");
      const env = { ...cleanGitEnv(), GITHUB_ENV: ghEnv, SLOT: slot, PARTS: parts, SEED: "other", GITHUB_ACTION_PATH: actionDir };
      const selected = spawnSync("bash", ["-euo", "pipefail", "-c", combined], { cwd, encoding: "utf8", env });
      assert.equal(selected.status, 0, selected.stderr);
      const scope = /^SCOPE=(host|station|core|updater)$/m.exec(selected.stdout)?.[1];
      assert.ok(scope, "scope step selects host, station, core or updater");
      const precomputed = hashScope(scope, cwd, inputsFile, env);
      const keyRes = spawnSync(
        "bash",
        ["-euo", "pipefail", "-c", `node() { printf '%s\\n' "$__TEST_HASH"; }\n${keyScript}`],
        { cwd, encoding: "utf8", env: { ...env, GITHUB_OUTPUT: ghOut, SCOPE: scope, __TEST_HASH: precomputed } },
      );
      assert.equal(keyRes.status, 0, keyRes.stderr);
      const maxMb = /^PION_CACHE_MAX_MB=(\d+)$/m.exec(readFileSync(ghEnv, "utf8"))?.[1];
      const parsed = Object.fromEntries(
        readFileSync(ghOut, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => {
            const i = l.indexOf("=");
            return [l.slice(0, i), l.slice(i + 1)];
          }),
      );
      if (maxMb) parsed._max_mb = maxMb;
      return parsed;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };

  // Golden digests from actions/runner v2.338.2 with the original hashFiles arguments.
  const empty = runKeyCli("station-host");
  assert.equal(empty.key, "pion-cas-v2-station-host--");
  assert.equal(empty.git_key, "pion-station-git-host-v3-");
  for (const path of [
    "station/TOOLCHAIN", "station/.dot", "station/A", "station/a-dir/x", "station/a-file", "station/pion.lock",
    "station-main/child/pion.lock", "station-test-harness/pion.lock", "station-host/pion.lock",
    "station-host/a/pion.lock", "station-host/a/test_test.pion", "station-host/extra/Pion.LOCK",
    "tools/codecgen/packages/codecgen_rt/source", "tools/codecgen/pion.toml", "tools/codecgen/ignored",
    "sched/packages/sched_core/source", "rules/pion.lock", "base/pion.lock", "app/TOOLCHAIN",
    "client-core/pion.toml", "client-core/pion.lock", "client-core/packages/lib/pion.lock",
  ]) put("pion/" + path);
  const tc = "810d1c71844066b3d4fa6f047d260ec7c1a9c7982fec17ed4bf68c3141bd0cf0";
  const hostSources = "842fb3fe69509178a1172d583518e468c7d984903ae998ca8d013569ad58dc50";
  const stationSources = "f20d7fe9ce712850ba523448dedb174a61bb0f4390f273bd1ce8d3a11eb67da4";
  for (const [slot, parts] of [
    ["station-host", ""],
    ["pipeline-station-host-macos", ""],
    ["natives-mac-station-pion-darwin-arm64", ""],
    ["natives-linux-x64", "pion-reader:linux-x64 station-pion:linux-x64"],
  ] as const) {
    const out = slot === "natives-linux-x64" ? runKeyCli(slot, parts) : runKey(slot, parts);
    assert.equal(out.git_scope, "host", `${slot} (${parts}) scope`);
    assert.equal(out.git_prefix, "pion-station-git-host-v3-");
    assert.equal(out.git_seed_prefix, "");
    assert.equal(out.git_key, `pion-station-git-host-v3-187b218e2519c7260fd1cf9930919dea294ff5296a4cc0bdf3fbf7e84b217648`);
    assert.equal(out.key, `pion-cas-v2-${slot}-${tc}-${hostSources}`);
    assert.equal(out.seed_key, `pion-cas-v2-other-${tc}-${hostSources}`);
    // Matches chk cache-prune's `k.starts_with("pion-station-git-") && n >= 4 && is_version_tag(parts[n - 1])`
    assert.match(out.git_prefix!, /^pion-station-git-[a-z-]+-v3-$/);
  }

  for (const [slot, parts] of [
    ["main-unit-linux-x64", ""],
    ["station-test-harness-linux-x64", ""],
    ["natives-mac-reader-darwin-arm64", ""],
    ["natives-linux-x64", "harness:linux-x64"],
    ["natives-linux-x64", "pion-reader:linux-x64"],
  ] as const) {
    const out = slot === "natives-linux-x64" && parts === "pion-reader:linux-x64" ? runKeyCli(slot, parts) : runKey(slot, parts);
    assert.equal(out.git_scope, "station", `${slot} (${parts}) scope`);
    assert.equal(out.git_prefix, "pion-station-git-v2-");
    assert.equal(out.git_seed_prefix, "");
    assert.equal(out.git_key, `pion-station-git-v2-787761148813b0b91f02e598f468c03f8a29d24a966bf4c92242038a98732b90`);
    assert.equal(out.key, `pion-cas-v2-${slot}-${tc}-${stationSources}`);
  }

  const coreOut = runKeyCli("station-host-token");
  assert.equal(coreOut.git_scope, "core", "station-host-token scope");
  assert.equal(coreOut.git_prefix, "pion-client-core-git-v2-");
  assert.equal(coreOut.git_seed_prefix, "");
  assert.equal(coreOut.git_key, `pion-client-core-git-v2-38411fa5edb462e479a8d704c847c2737a5b325e107b78b1579a0958440cb646`);
  assert.equal(coreOut.key, `pion-cas-v2-station-host-token-0cd2a62a0e7c7dd19cd1a83f75bc1b030996b2a71f82354c32a923f3fd02145b-47c1215b5f3e3a99e36b09d5a3cac95f0afe32f16f505b4b10179c5c23ebe242`);

  // Standalone updater scope (isolated cache budget 128 MB, shared pion-updater-git-v1- key, seeded from station).
  const updaterDir = mkdtempSync(join(tmpdir(), "pion-cas-updater-"));
  try {
    mkdirSync(join(updaterDir, "pion/station"), { recursive: true });
    mkdirSync(join(updaterDir, "pion/updater"), { recursive: true });
    mkdirSync(join(updaterDir, "pion/base/packages/base_codec"), { recursive: true });
    writeFileSync(join(updaterDir, "pion/station/TOOLCHAIN"), "tc\n");
    writeFileSync(join(updaterDir, "pion/updater/pion.lock"), "lock\n");
    writeFileSync(join(updaterDir, "pion/updater/main.pion"), "fn main() {}\n");
    writeFileSync(join(updaterDir, "pion/base/pion.toml"), "[package]\n");
    writeFileSync(join(updaterDir, "pion/base/packages/base_codec/lib.pion"), "pub fn ok() {}\n");
    for (const [slot, parts] of [
      ["natives-updater-win32-x64", ""],
      ["natives-win32-x64", "updater:win32-x64"],
    ] as const) {
      const out = runKey(slot, parts, updaterDir);
      assert.equal(out.git_scope, "updater", `${slot} (${parts}) scope`);
      assert.equal(out._max_mb, "128", `${slot} (${parts}) budget`);
      assert.equal(out.git_prefix, "pion-updater-git-v1-");
      assert.equal(out.git_seed_prefix, "pion-station-git-v2-");
      assert.match(out.git_key!, /^pion-updater-git-v1-[0-9a-f]{64}$/);
      assert.match(out.key!, new RegExp(`^pion-cas-v2-${slot}-[0-9a-f]{64}-[0-9a-f]{64}$`));
    }
    assert.equal(runKey("natives-win32-x64", "updater:win32-x64 station-pion:win32-x64", updaterDir).git_scope, "host");
    assert.equal(runKey("natives-win32-x64", "updater:win32-x64 pion-reader:win32-x64", updaterDir).git_scope, "station");
    // Real repo lock digest matches pion-updater-git-v1-<locks> (never pin the live lockfile hash).
    const realUpdater = runKeyCli("natives-updater-win32-x64", "updater:win32-x64", root);
    const expectedLocksHash = hashScope("updater", root, undefined, cleanGitEnv()).split(":")[2];
    assert.match(expectedLocksHash!, /^[0-9a-f]{64}$/);
    assert.equal(realUpdater.git_key, `pion-updater-git-v1-${expectedLocksHash}`);
  } finally {
    rmSync(updaterDir, { recursive: true, force: true });
  }

  const reordered = structuredClone(casInputs);
  reordered.host.sources.reverse();
  put("hash.mjs", readFileSync(join(casAction, "hash.mjs"), "utf8"));
  put("inputs.json", JSON.stringify(reordered));
  const reversed = runKey("station-host", "", fixture, fixture);
  assert.match(reversed.key!, new RegExp(`^pion-cas-v2-station-host-${tc}-[a-f0-9]{64}$`));
  assert.notEqual(reversed.key, `pion-cas-v2-station-host-${tc}-${hostSources}`);

  // A sparse station checkout omits tests. File links contribute their bytes once per path.
  rmSync(join(fixture, "pion/station-host/a/test_test.pion"));
  const sparse = runKey("station-host");
  assert.equal(sparse.key, `pion-cas-v2-station-host-${tc}-06413e1086bbe4af38182296d14ca702718289b1a2025d1f1711a21e79e30393`);
  assert.equal(runKey("main-unit-linux-x64").key, `pion-cas-v2-main-unit-linux-x64-${tc}-${stationSources}`);

  // Non-compile extensions in inputs.excludeExtensions (case-insensitive) do not bust source keys.
  const sparseHashes = hashScope("host", fixture, undefined, cleanGitEnv());
  const excludedSamples = [
    "station-host/tests/e2e/launcher-install-guards-parity.test.ts",
    "station-host/tests/e2e/UPPER.TS",
    "station-host/tests/peers.mjs",
    "station-host/tests/steady/codex.cjs",
    "station-host/AGENTS.md",
    "station-host/host_sessions/codecs.py",
    "station-host/host_upkeep/codecs.sh",
    "station-host/proofs/Check.lean",
    "station-host/protocol/lock.spthy",
  ];
  for (const rel of excludedSamples) put("pion/" + rel, "v1");
  assert.equal(hashScope("host", fixture, undefined, cleanGitEnv()), sparseHashes, "excluded non-compile files must not change host key");
  for (const rel of excludedSamples) put("pion/" + rel, "v2-edited");
  assert.equal(hashScope("host", fixture, undefined, cleanGitEnv()), sparseHashes, "editing excluded non-compile files must not change host key");
  put("pion/station-main/scripts/ci_plan_pion_station_main.py", "edited");
  assert.equal(hashScope("station", fixture, undefined, cleanGitEnv()).slice(0, -65), `${tc}:${stationSources}`);
  put("pion/client-core/packages/core_runtime/README.md", "edited");
  assert.equal(runKey("station-host-token").key, coreOut.key);
  const badScope = spawnSync(process.execPath, [join(casAction, "hash.mjs"), "excludeExtensions"], {
    cwd: fixture,
    encoding: "utf8",
  });
  assert.notEqual(badScope.status, 0, "excludeExtensions must not be accepted as a CAS scope");
  // Compile inputs (including .c, .h, .m, .wasm, .json, pion.toml, pion.lock, and unknown extensions) MUST change the key.
  for (const [i, rel] of [
    "station-host/host_sessions/src/new.pion",
    "station-host/host_vault/native/new.c",
    "station-host/host_vault/native/new.h",
    "station-host/host_vault/native/new.m",
    "station-host/host_plugins/testdata/new.wasm",
    "station-host/tests/e2e/new.json",
    "station-host/host_sessions/pion.toml",
    "station-host/host_sessions/new.unknownext",
  ].entries()) {
    const before = hashScope("host", fixture, undefined, cleanGitEnv());
    put("pion/" + rel, `compile-v${i}`);
    const after = hashScope("host", fixture, undefined, cleanGitEnv());
    assert.notEqual(after, before, `${rel} must change host key`);
    rmSync(join(fixture, "pion/" + rel));
  }
  assert.equal(hashScope("host", fixture, undefined, cleanGitEnv()), sparseHashes, "removing added compile inputs restores host key");
  put("pion/station-host/extra/Pion.LOCK", "edited");
  assert.notEqual(hashScope("host", fixture, undefined, cleanGitEnv()).split(":")[1], sparseHashes.split(":")[1]);
  assert.equal(hashScope("host", fixture, undefined, cleanGitEnv()).split(":")[2], sparseHashes.split(":")[2]);
  if (process.platform !== "win32") {
    symlinkSync("../station", join(fixture, "pion/station-host/linked-dir"));
    symlinkSync("../station/A", join(fixture, "pion/station-host/linked-file"));
    const linked = runKey("station-host");
    assert.equal(linked.key, `pion-cas-v2-station-host-${tc}-205425b4c7265bb75537ca7414d1a45442531681888c3d1931a97b299cfbef01`);
    assert.equal(linked.git_key, sparse.git_key);
    // Runner v2.338.2 stats matched links and fails before emitting a partial key.
    symlinkSync("missing", join(fixture, "pion/station-host/dangling"));
    assert.throws(() => runKey("station-host"), /ENOENT.*dangling/);
  }

  // Divergent host net rev: host scope switches toolchain segment to the 40-hex net rev (still valid is_long_hex for cache_prune).
  const divergeDir = mkdtempSync(join(tmpdir(), "pion-cas-diverge-"));
  try {
    const hostNetRev = "b".repeat(40);
    mkdirSync(join(divergeDir, "pion/station"), { recursive: true });
    mkdirSync(join(divergeDir, "pion/station-host"), { recursive: true });
    writeFileSync(join(divergeDir, "pion/station/TOOLCHAIN"), `${"c".repeat(40)}\n`);
    writeFileSync(join(divergeDir, "pion/station-host/pion.lock"), `[[package]]\nname = "net"\nrev = "${hostNetRev}"\nsubdir = "std/net"\n`);
    const hostOut = runKey("station-host", "", divergeDir);
    assert.equal(hostOut.prefix, `pion-cas-v2-station-host-${hostNetRev}-`);
    assert.equal(hostOut.key, `pion-cas-v2-station-host-${hostNetRev}-71f453d86cf1fbb61d5b8f4d36708fc107a96d80c8dd979fd80d6106f6d44e2b`);
    const stationOut = runKey("main-unit-linux-x64", "", divergeDir);
    assert.equal(stationOut.prefix, `pion-cas-v2-main-unit-linux-x64-30708bd220da54e69e7abc641e5bee37ccda7dfe83c7c0ef8e7f6ccf8f85bf6d-`);
  } finally {
    rmSync(divergeDir, { recursive: true, force: true });
  }

  // Parse actual pion/station-host lockfile (rev, subdir) pairs to test git-budget end-to-end.
  const hostLock = readFileSync(join(root, "pion/station-host/pion.lock"), "utf8");
  const hostPairs: [string, string][] = [];
  for (const block of hostLock.split("[[package]]").slice(1)) {
    const rev = /^rev = "([0-9a-f]{40})"$/m.exec(block)?.[1];
    const subdir = /^subdir = "([^"]*)"$/m.exec(block)?.[1] ?? "";
    if (rev) hostPairs.push([rev, subdir]);
  }
  assert.ok(hostPairs.some(([, sd]) => sd === "std/net"), "host lockfile includes AFK-surf/pion std/net");

  const runGitBudget = (home: string, scope: "host" | "station" | "updater", cwd: string = root) => {
    const ghOut = join(home, "gh-out");
    writeFileSync(ghOut, "");
    const res = spawnSync("bash", ["-euo", "pipefail", "-c", gitBudgetScript], {
      cwd,
      encoding: "utf8",
      env: {
        ...cleanGitEnv(),
        HOME: home,
        GITHUB_REF: "refs/heads/main",
        GITHUB_OUTPUT: ghOut,
        JOB_END: String(Math.floor(Date.now() / 1000) + 120),
        RESERVE: "20",
        PION_CAS_GIT_SCOPE: scope,
      },
    });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    return { out: readFileSync(ghOut, "utf8").trim(), stdout: res.stdout };
  };

  const fakeHome = mkdtempSync(join(tmpdir(), "pion-cas-git-"));
  try {
    const gitRoot = join(fakeHome, ".cache/pion/git");
    const checkouts = join(gitRoot, "checkouts");
    const sparse = join(gitRoot, "sparse");
    const repos = join(gitRoot, "repos");
    const reposV2 = join(gitRoot, "repos-v2");
    const trash = join(gitRoot, "trash");
    const pins = join(gitRoot, "pins");
    const pinsFlock = join(gitRoot, "pins.flock");
    const rootTmp = join(gitRoot, "partial.tmp.123");
    mkdirSync(join(repos, "mirror.git"), { recursive: true });
    writeFileSync(join(repos, "mirror.git/HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(reposV2, "mirror.git"), { recursive: true });
    writeFileSync(join(reposV2, "mirror.git/HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(trash, "old-tree"), { recursive: true });
    writeFileSync(join(trash, "old-tree/junk"), "x");
    mkdirSync(pins, { recursive: true });
    writeFileSync(join(pins, "p1"), "1");
    writeFileSync(pinsFlock, "");
    mkdirSync(rootTmp, { recursive: true });

    // Negative proof 1: leave out std/net manifest -> must refuse to save without mutating mirrors/staging.
    for (const [rev, subdir] of hostPairs) {
      if (subdir === "std/net") continue;
      const dir = subdir ? join(checkouts, rev, subdir) : join(checkouts, rev);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "pion.toml"), 'name = "pkg"\n');
      writeFileSync(join(checkouts, `${rev}.ro`), "1\n");
    }
    const staleRev = "f".repeat(40);
    mkdirSync(join(checkouts, staleRev), { recursive: true });
    writeFileSync(join(checkouts, `${staleRev}.ro`), "1\n");

    const miss = runGitBudget(fakeHome, "host");
    assert.equal(miss.out, "ok=false");
    assert.match(miss.stdout, /incomplete host checkouts: missing 1 /);
    assert.ok(existsSync(repos), "refused save must not mutate repos/");
    assert.ok(existsSync(reposV2), "refused save must not mutate repos-v2/");

    // Negative proof 2: sparse/<rev>/std/net/pion.toml exists, but sparse/<rev>.ro lacks `sub:std/net` seal -> refuse.
    const [pionRev] = hostPairs.find(([, sd]) => sd === "std/net")!;
    mkdirSync(join(sparse, pionRev, "std/net"), { recursive: true });
    writeFileSync(join(sparse, pionRev, "std/net/pion.toml"), 'name = "net"\n');
    writeFileSync(join(sparse, `${pionRev}.ro`), "sub:std/http\n");
    writeFileSync(join(sparse, `${pionRev}.used`), "1\n");
    writeFileSync(join(sparse, `${pionRev}.flock`), "");
    mkdirSync(join(sparse, staleRev), { recursive: true });
    writeFileSync(join(sparse, `${staleRev}.ro`), "sub:packages/old\n");
    writeFileSync(join(sparse, `${staleRev}.used`), "1\n");
    assert.ok(!existsSync(join(checkouts, pionRev, "std/net/pion.toml")), "std/net only in sparse/");
    assert.ok(!existsSync(join(sparse, pionRev, "pion.toml")), "pion rev has no root pion.toml");

    const unsealed = runGitBudget(fakeHome, "host");
    assert.equal(unsealed.out, "ok=false");
    assert.match(unsealed.stdout, /incomplete host checkouts: missing 1 /);
    assert.ok(existsSync(reposV2), "unsealed sparse refusal must not drop repos-v2/");

    // Positive proof: add `sub:std/net` seal to sparse/<rev>.ro -> must save, drop repos/, repos-v2/, trash/, pins/,
    // pins.flock, *.tmp.*, stale checkouts/sparse + markers + .flock, and keep active checkouts/sparse + .ro/.used.
    writeFileSync(join(sparse, `${pionRev}.ro`), "sub:std/http\nsub:std/net\n");
    const hit = runGitBudget(fakeHome, "host");
    assert.equal(hit.out, "ok=true");
    assert.match(hit.stdout, /pion-cas: saving host git /);
    assert.ok(!existsSync(repos), "bare repos/ mirrors dropped before cache save");
    assert.ok(!existsSync(reposV2), "bare repos-v2/ mirrors dropped before cache save");
    assert.ok(!existsSync(trash), "trash/ dropped before cache save");
    assert.ok(!existsSync(pins), "pins/ dropped before cache save");
    assert.ok(!existsSync(pinsFlock), "pins.flock dropped before cache save");
    assert.ok(!existsSync(rootTmp), "root *.tmp.* dropped before cache save");
    assert.ok(!existsSync(join(checkouts, staleRev)), "stale checkout pruned");
    assert.ok(!existsSync(join(checkouts, `${staleRev}.ro`)), "stale .ro marker pruned");
    assert.ok(!existsSync(join(sparse, staleRev)), "stale sparse checkout pruned");
    assert.ok(!existsSync(join(sparse, `${staleRev}.ro`)), "stale sparse .ro marker pruned");
    assert.ok(!existsSync(join(sparse, `${staleRev}.used`)), "stale sparse .used marker pruned");
    assert.ok(!existsSync(join(sparse, `${pionRev}.flock`)), "ephemeral .flock file pruned");
    assert.ok(existsSync(join(sparse, pionRev, "std/net/pion.toml")), "host sparse pion checkout kept");
    assert.ok(existsSync(join(sparse, `${pionRev}.ro`)), "host sparse .ro marker kept");
    assert.ok(existsSync(join(sparse, `${pionRev}.used`)), "host sparse .used marker kept");
    assert.ok(existsSync(join(checkouts, `${pionRev}.ro`)), "host checkouts .ro marker kept");
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }

  // Negative proof 3: root package (empty subdir) must NEVER be satisfied by sparse/<rev>/pion.toml alone.
  const rootPkgRepo = mkdtempSync(join(tmpdir(), "pion-cas-rootpkg-repo-"));
  const rootPkgHome = mkdtempSync(join(tmpdir(), "pion-cas-rootpkg-home-"));
  try {
    const rootRev = "a".repeat(40);
    mkdirSync(join(rootPkgRepo, "pion/station-host"), { recursive: true });
    writeFileSync(
      join(rootPkgRepo, "pion/station-host/pion.lock"),
      `[[package]]\nname = "rootpkg"\nrev = "${rootRev}"\n`,
    );
    const gi = spawnSync("git", ["init", "-q"], { cwd: rootPkgRepo, encoding: "utf8", env: cleanGitEnv() });
    assert.equal(gi.status, 0, gi.stderr);
    const ga = spawnSync("git", ["add", "pion/station-host/pion.lock"], { cwd: rootPkgRepo, encoding: "utf8", env: cleanGitEnv() });
    assert.equal(ga.status, 0, ga.stderr);

    const gitRoot = join(rootPkgHome, ".cache/pion/git");
    mkdirSync(join(gitRoot, "sparse", rootRev), { recursive: true });
    writeFileSync(join(gitRoot, "sparse", rootRev, "pion.toml"), 'name = "rootpkg"\n');
    writeFileSync(join(gitRoot, "sparse", `${rootRev}.ro`), "sub:\n");
    const sparseRootMiss = runGitBudget(rootPkgHome, "host", rootPkgRepo);
    assert.equal(sparseRootMiss.out, "ok=false");
    assert.match(sparseRootMiss.stdout, /incomplete host checkouts: missing 1 /);

    mkdirSync(join(gitRoot, "checkouts", rootRev), { recursive: true });
    writeFileSync(join(gitRoot, "checkouts", rootRev, "pion.toml"), 'name = "rootpkg"\n');
    const fullRootHit = runGitBudget(rootPkgHome, "host", rootPkgRepo);
    assert.equal(fullRootHit.out, "ok=true");
  } finally {
    rmSync(rootPkgRepo, { recursive: true, force: true });
    rmSync(rootPkgHome, { recursive: true, force: true });
  }

  // Redundant full checkout eviction: drop checkouts/<rev> (+ .ro/.used) only when sealed sparse/<rev> covers
  // every required (rev, subdir) pair for that rev; otherwise keep checkouts/<rev> intact.
  const dedupRepo = mkdtempSync(join(tmpdir(), "pion-cas-dedup-repo-"));
  const dedupHome = mkdtempSync(join(tmpdir(), "pion-cas-dedup-home-"));
  try {
    const revAll = "1".repeat(40);
    const revPartial = "2".repeat(40);
    const revUnsealed = "3".repeat(40);
    mkdirSync(join(dedupRepo, "pion/station-host"), { recursive: true });
    writeFileSync(
      join(dedupRepo, "pion/station-host/pion.lock"),
      [
        `[[package]]\nname = "a1"\nrev = "${revAll}"\nsubdir = "packages/a1"\n`,
        `[[package]]\nname = "a2"\nrev = "${revAll}"\nsubdir = "packages/a2"\n`,
        `[[package]]\nname = "p1"\nrev = "${revPartial}"\nsubdir = "packages/p1"\n`,
        `[[package]]\nname = "p2"\nrev = "${revPartial}"\nsubdir = "packages/p2"\n`,
        `[[package]]\nname = "u1"\nrev = "${revUnsealed}"\nsubdir = "packages/u1"\n`,
      ].join(""),
    );
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: dedupRepo, encoding: "utf8", env: cleanGitEnv() }).status, 0);
    assert.equal(spawnSync("git", ["add", "pion/station-host/pion.lock"], { cwd: dedupRepo, encoding: "utf8", env: cleanGitEnv() }).status, 0);

    const g = join(dedupHome, ".cache/pion/git");
    for (const [rev, subs] of [[revAll, ["packages/a1", "packages/a2"]], [revPartial, ["packages/p1", "packages/p2"]], [revUnsealed, ["packages/u1"]]] as const) {
      for (const sd of subs) {
        mkdirSync(join(g, "checkouts", rev, sd), { recursive: true });
        writeFileSync(join(g, "checkouts", rev, sd, "pion.toml"), "name = \"x\"\n");
      }
      writeFileSync(join(g, "checkouts", `${rev}.ro`), "1\n");
      writeFileSync(join(g, "checkouts", `${rev}.used`), "1\n");
    }
    for (const sd of ["packages/a1", "packages/a2"]) {
      mkdirSync(join(g, "sparse", revAll, sd), { recursive: true });
      writeFileSync(join(g, "sparse", revAll, sd, "pion.toml"), "name = \"x\"\n");
    }
    writeFileSync(join(g, "sparse", `${revAll}.ro`), "sub:packages/a1\nsub:packages/a2\n");
    writeFileSync(join(g, "sparse", `${revAll}.used`), "1\n");
    mkdirSync(join(g, "sparse", revPartial, "packages/p1"), { recursive: true });
    writeFileSync(join(g, "sparse", revPartial, "packages/p1/pion.toml"), "name = \"x\"\n");
    writeFileSync(join(g, "sparse", `${revPartial}.ro`), "sub:packages/p1\n");
    mkdirSync(join(g, "sparse", revUnsealed, "packages/u1"), { recursive: true });
    writeFileSync(join(g, "sparse", revUnsealed, "packages/u1/pion.toml"), "name = \"x\"\n");
    writeFileSync(join(g, "sparse", `${revUnsealed}.ro`), "sub:packages/other\n");

    const res = runGitBudget(dedupHome, "host", dedupRepo);
    assert.equal(res.out, "ok=true", res.stdout);
    assert.ok(!existsSync(join(g, "checkouts", revAll)), "redundant full checkout dropped when sparse covers all subdirs");
    assert.ok(!existsSync(join(g, "checkouts", `${revAll}.ro`)), "redundant full checkout .ro dropped");
    assert.ok(!existsSync(join(g, "checkouts", `${revAll}.used`)), "redundant full checkout .used dropped");
    assert.ok(existsSync(join(g, "sparse", revAll, "packages/a1/pion.toml")), "sealed sparse tree kept");
    assert.ok(existsSync(join(g, "sparse", `${revAll}.ro`)), "sealed sparse .ro kept");
    assert.ok(existsSync(join(g, "sparse", `${revAll}.used`)), "sealed sparse .used kept");
    assert.ok(existsSync(join(g, "checkouts", revPartial, "packages/p2/pion.toml")), "partial sparse keeps full checkout");
    assert.ok(existsSync(join(g, "checkouts", `${revPartial}.ro`)), "partial sparse keeps full checkout .ro");
    assert.ok(existsSync(join(g, "checkouts", revUnsealed, "packages/u1/pion.toml")), "unsealed sparse keeps full checkout");
    assert.ok(existsSync(join(g, "checkouts", `${revUnsealed}.ro`)), "unsealed sparse keeps full checkout .ro");
  } finally {
    rmSync(dedupRepo, { recursive: true, force: true });
    rmSync(dedupHome, { recursive: true, force: true });
  }

  // A revision list past what two pipe buffers hold (4096 x 41 B = 167.9 KB > 2 x 64 KiB): a `printf | grep -q`
  // lookup under pipefail fails with SIGPIPE (141) whenever grep matches early and exits, so a live entry named
  // near the top was deleted. Every named entry must stay, wherever it sorts; near-misses must still go.
  const manyRepo = mkdtempSync(join(tmpdir(), "pion-cas-many-repo-"));
  const manyHome = mkdtempSync(join(tmpdir(), "pion-cas-many-home-"));
  try {
    const manyRevs = Array.from({ length: 4096 }, (_, i) => (i + 1).toString(16).padStart(40, "0"));
    mkdirSync(join(manyRepo, "pion/station-host"), { recursive: true });
    writeFileSync(
      join(manyRepo, "pion/station-host/pion.lock"),
      manyRevs.map((rev, i) => `[[package]]\nname = "p${i}"\nrev = "${rev}"\n`).join("\n"),
    );
    for (const args of [["init", "-q"], ["add", "pion/station-host/pion.lock"]]) {
      const g = spawnSync("git", args, { cwd: manyRepo, encoding: "utf8", env: cleanGitEnv() });
      assert.equal(g.status, 0, g.stderr);
    }
    const gitRoot = join(manyHome, ".cache/pion/git");
    const checkouts = join(gitRoot, "checkouts");
    const sparse = join(gitRoot, "sparse");
    for (const rev of manyRevs) {
      mkdirSync(join(checkouts, rev), { recursive: true });
      writeFileSync(join(checkouts, rev, "pion.toml"), 'name = "pkg"\n');
    }
    const [first, middle, last] = [manyRevs[0]!, manyRevs[2048]!, manyRevs[4095]!];
    const kept: string[] = [];
    for (const rev of [first, middle, last]) {
      writeFileSync(join(checkouts, `${rev}.ro`), "1\n");
      mkdirSync(join(sparse, rev), { recursive: true });
      writeFileSync(join(sparse, `${rev}.ro`), "sub:\n");
      writeFileSync(join(sparse, `${rev}.used`), "1\n");
      kept.push(join(checkouts, `${rev}.ro`), join(sparse, rev), join(sparse, `${rev}.ro`), join(sparse, `${rev}.used`));
    }
    // Names close to a live revision that no lockfile names: truncated, extended, wrong suffixes, a marker as a dir.
    const dropped = [
      join(checkouts, first.slice(0, 39)), join(sparse, first.slice(0, 39)), join(sparse, `${first}0`),
      join(sparse, `${first.slice(1)}.used`), join(sparse, `${last}0.ro`), join(sparse, `${last}.ro.bak`),
      join(sparse, `${middle}.used.ro`), join(sparse, `${middle}.flock`), join(sparse, `${first}.used.d`),
      join(sparse, "not-a-rev"),
    ];
    for (const p of dropped) {
      if (p.endsWith(".d") || !/\.(ro|used|flock|bak)$/.test(p)) mkdirSync(p, { recursive: true });
      else writeFileSync(p, "1\n");
    }
    const hit = runGitBudget(manyHome, "host", manyRepo);
    assert.equal(hit.out, "ok=true");
    assert.match(hit.stdout, /\(4096 revs\)/);
    const lost = manyRevs.filter((rev) => !existsSync(join(checkouts, rev, "pion.toml")));
    assert.deepEqual(lost, [], "every named checkout kept");
    for (const p of kept) assert.ok(existsSync(p), `kept ${p}`);
    for (const p of dropped) assert.ok(!existsSync(p), `dropped ${p}`);
  } finally {
    rmSync(manyRepo, { recursive: true, force: true });
    rmSync(manyHome, { recursive: true, force: true });
  }

  // The reader, station and test harness share one cache. Omit exactly one manifest across all their locks.
  const lockGlobs = ["station", "station-main", "station-test-harness"].flatMap(dir => [
    `pion/${dir}/pion.lock`, `pion/${dir}/**/pion.lock`,
  ]);
  const locks = spawnSync("git", ["ls-files", "-z", "--", ...lockGlobs], {
    cwd: root, env: cleanGitEnv(), encoding: "utf8",
  });
  assert.equal(locks.status, 0, locks.stderr);
  const manifests = new Map<string, [string, string]>();
  for (const file of locks.stdout.split("\0").filter(Boolean)) {
    const lock = readFileSync(join(root, file), "utf8").replaceAll("\r", "");
    for (const block of lock.split("[[package]]").slice(1)) {
      const rev = /^rev = "([0-9a-f]{40})"$/m.exec(block)?.[1];
      if (!rev) continue;
      const subdir = (/^subdir = "([^"]*)"$/m.exec(block)?.[1] ?? "").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
      manifests.set(rev + "\t" + subdir, [rev, subdir]);
    }
  }
  const stationPairs = [...manifests.values()];
  assert.ok(stationPairs.length > 0, "station cache has pinned manifests");
  const fakeStationHome = mkdtempSync(join(tmpdir(), "pion-cas-station-git-"));
  try {
    const gitRoot = join(fakeStationHome, ".cache/pion/git");
    const checkouts = join(gitRoot, "checkouts");
    const repos = join(gitRoot, "repos");
    mkdirSync(join(repos, "mirror.git"), { recursive: true });
    for (const [rev, subdir] of stationPairs.slice(1)) {
      const dir = subdir ? join(checkouts, rev, subdir) : join(checkouts, rev);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "pion.toml"), 'name = "pkg"\n');
    }
    const miss = runGitBudget(fakeStationHome, "station");
    assert.equal(miss.out, "ok=false");
    assert.match(miss.stdout, /incomplete station checkouts: missing 1 /);

    const [firstRev, firstSubdir] = stationPairs[0]!;
    const firstDir = firstSubdir ? join(checkouts, firstRev, firstSubdir) : join(checkouts, firstRev);
    mkdirSync(firstDir, { recursive: true });
    writeFileSync(join(firstDir, "pion.toml"), 'name = "pkg"\n');
    const hit = runGitBudget(fakeStationHome, "station");
    assert.equal(hit.out, "ok=true");
    assert.ok(!existsSync(repos), "station scope also drops bare repos/");
  } finally {
    rmSync(fakeStationHome, { recursive: true, force: true });
  }

  // Updater scope verifies pion/updater/pion.lock (including sparse packages/updater_sys sealed in .ro).
  const updaterLock = readFileSync(join(root, "pion/updater/pion.lock"), "utf8");
  const updaterPairs: [string, string][] = [];
  for (const block of updaterLock.split("[[package]]").slice(1)) {
    const rev = /^rev = "([0-9a-f]{40})"$/m.exec(block)?.[1];
    const subdir = /^subdir = "([^"]*)"$/m.exec(block)?.[1] ?? "";
    if (rev) updaterPairs.push([rev, subdir]);
  }
  const updaterSys = updaterPairs.find(([, sd]) => sd === "packages/updater_sys");
  assert.ok(updaterSys, "updater lockfile includes packages/updater_sys");
  const fakeUpdaterHome = mkdtempSync(join(tmpdir(), "pion-cas-updater-git-"));
  try {
    const gitRoot = join(fakeUpdaterHome, ".cache/pion/git");
    const checkouts = join(gitRoot, "checkouts");
    const sparse = join(gitRoot, "sparse");
    const repos = join(gitRoot, "repos");
    mkdirSync(join(repos, "mirror.git"), { recursive: true });
    for (const [rev, subdir] of updaterPairs) {
      if (subdir === "packages/updater_sys") continue;
      const dir = subdir ? join(checkouts, rev, subdir) : join(checkouts, rev);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "pion.toml"), 'name = "pkg"\n');
    }
    const miss = runGitBudget(fakeUpdaterHome, "updater");
    assert.equal(miss.out, "ok=false");
    assert.match(miss.stdout, /incomplete updater checkouts: missing 1 /);
    assert.ok(existsSync(repos), "refused updater save must not mutate repos/");

    mkdirSync(join(sparse, updaterSys[0], "packages/updater_sys"), { recursive: true });
    writeFileSync(join(sparse, updaterSys[0], "packages/updater_sys/pion.toml"), 'name = "updater_sys"\n');
    writeFileSync(join(sparse, `${updaterSys[0]}.ro`), "sub:packages/other\n");
    const unsealed = runGitBudget(fakeUpdaterHome, "updater");
    assert.equal(unsealed.out, "ok=false");
    assert.match(unsealed.stdout, /incomplete updater checkouts: missing 1 /);

    writeFileSync(join(sparse, `${updaterSys[0]}.ro`), "sub:packages/updater_sys\n");
    const hit = runGitBudget(fakeUpdaterHome, "updater");
    assert.equal(hit.out, "ok=true");
    assert.match(hit.stdout, /pion-cas: saving updater git /);
    assert.ok(!existsSync(repos), "updater scope drops bare repos/");
  } finally {
    rmSync(fakeUpdaterHome, { recursive: true, force: true });
  }

  // Sparse checkout regression: skip-worktree lockfile absent from the working tree must keep the
  // exact same locks hash in hash.mjs and let git-budget read the indexed blob instead of exiting 2.
  const sparseRepo = mkdtempSync(join(tmpdir(), "pion-cas-sparse-repo-"));
  const sparseHome = mkdtempSync(join(tmpdir(), "pion-cas-sparse-home-"));
  try {
    const revStation = "1".repeat(40);
    const revHarness = "2".repeat(40);
    const git = (...args: string[]) => {
      const g = spawnSync("git", args, {
        cwd: sparseRepo,
        encoding: "utf8",
        env: {
          ...cleanGitEnv(),
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });
      assert.equal(g.status, 0, `${args.join(" ")}: ${g.stderr}`);
      return g.stdout.trim();
    };
    mkdirSync(join(sparseRepo, "pion/station"), { recursive: true });
    mkdirSync(join(sparseRepo, "pion/station-main"), { recursive: true });
    mkdirSync(join(sparseRepo, "pion/station-test-harness"), { recursive: true });
    writeFileSync(join(sparseRepo, "pion/station/TOOLCHAIN"), "tc\n");
    // Omit trailing newline to verify file boundary delimiter prevents merging across lockfiles.
    writeFileSync(join(sparseRepo, "pion/station/pion.lock"), `[[package]]\nname = "a"\nrev = "${revStation}"`);
    writeFileSync(join(sparseRepo, "pion/station-main/pion.lock"), `[[package]]\nname = "a"\nrev = "${revStation}"\n`);
    writeFileSync(
      join(sparseRepo, "pion/station-test-harness/pion.lock"),
      `[[package]]\nname = "h"\nrev = "${revHarness}"\nsubdir = "pkg/h"\n`,
    );
    git("init", "-q");
    git("add", "pion");
    git("commit", "-q", "-m", "init");

    const fullKey = runKeyCli("natives-linux-x64", "pion-reader:linux-x64", sparseRepo);
    git("update-index", "--skip-worktree", "pion/station-test-harness/pion.lock");
    rmSync(join(sparseRepo, "pion/station-test-harness"), { recursive: true, force: true });

    const sparseKey = runKeyCli("natives-linux-x64", "pion-reader:linux-x64", sparseRepo);
    assert.equal(sparseKey.git_key, fullKey.git_key, "sparse checkout must keep exact full-checkout locks hash");

    const gitRoot = join(sparseHome, ".cache/pion/git");
    mkdirSync(join(gitRoot, "checkouts", revStation), { recursive: true });
    writeFileSync(join(gitRoot, "checkouts", revStation, "pion.toml"), 'name = "a"\n');

    const miss = runGitBudget(sparseHome, "station", sparseRepo);
    assert.equal(miss.out, "ok=false");
    assert.match(miss.stdout, /incomplete station checkouts: missing 1 of 2/);

    mkdirSync(join(gitRoot, "checkouts", revHarness, "pkg/h"), { recursive: true });
    writeFileSync(join(gitRoot, "checkouts", revHarness, "pkg/h/pion.toml"), 'name = "h"\n');
    const hit = runGitBudget(sparseHome, "station", sparseRepo);
    assert.equal(hit.out, "ok=true");
    assert.match(hit.stdout, /pion-cas: saving station git /);

    // Unreadable sparse blob (missing from object store) fails closed cleanly in both hash.mjs and git-budget.
    const deadOid = "deadbeef".repeat(5);
    git("update-index", "--no-skip-worktree", "pion/station-test-harness/pion.lock");
    git("update-index", "--cacheinfo", `100644,${deadOid},pion/station-test-harness/pion.lock`);
    git("update-index", "--skip-worktree", "pion/station-test-harness/pion.lock");
    const badHash = spawnSync(process.execPath, [join(casAction, "hash.mjs"), "station"], {
      cwd: sparseRepo,
      encoding: "utf8",
      env: cleanGitEnv(),
    });
    assert.notEqual(badHash.status, 0, "hash.mjs must fail closed when a sparse lockfile blob is missing");
    assert.match(badHash.stderr, /Missing or non-blob lockfile.*station-test-harness\/pion\.lock/);

    const badBudget = runGitBudget(sparseHome, "station", sparseRepo);
    assert.equal(badBudget.out, "ok=false");
    assert.match(badBudget.stdout, /could not read pion\/station-test-harness\/pion\.lock/);
  } finally {
    rmSync(sparseRepo, { recursive: true, force: true });
    rmSync(sparseHome, { recursive: true, force: true });
  }
});

test("station-host-sessions and macOS station-host shards split unit/sessions/build, exclude external tests, and block gate per shard", async () => {
  const batch = planBatch("workflow_dispatch", "");
  const { checkPlan, verify } = batch.group();


  // Every host_unit path (including i18n, codecgen, and mb-harness counterexamples) must enable station_host_sessions.
  for (const p of [
    "pion/station-host/host_sessions/src/waiting_timers_test.pion",
    "client/i18n/catalog/zh/station.json",
    "pion/tools/codecgen/pion.toml",
    "station/test/mb-harness.ts",
  ]) {
    checkPlan(p, {}, (flags) => assert.equal(flags.station_host_sessions, "true", `${p} must enable station_host_sessions`));
  }
  // On main's half-hourly run, keep all 4 macOS flags false. Run station_host_sessions only when its inputs changed, so it refreshes main CAS and reach snapshots without wasting runs on unrelated pushes.
  for (const p of ["station/native/mesh/src/lib.rs", "scripts/check.sh"]) {
    checkPlan(p, { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "schedule" }, (out) => {
      assert.equal(out.station_host_sessions, "false", `main push touching ${p} must skip station_host_sessions`);
      assert.equal(out.station_host_macos, "false");
      assert.equal(out.station_host_macos_unit, "false");
      assert.equal(out.station_host_macos_sessions, "false");
      assert.equal(out.station_host_macos_build, "false");
    });
  }
  for (const p of ["pion/station-host/host_sessions/src/foo.pion", "scripts/plan.sh"]) {
    checkPlan(p, { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "schedule" }, (out) => {
      assert.equal(out.station_host_sessions, "true", `main push touching ${p} must run station_host_sessions`);
      assert.equal(out.station_host_macos, "false");
      assert.equal(out.station_host_macos_unit, "false");
      assert.equal(out.station_host_macos_sessions, "false");
      assert.equal(out.station_host_macos_build, "false");
    });
  }
  {
    checkPlan("station/native/mesh/src/lib.rs", { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "workflow_dispatch" }, (out) => {
      assert.equal(out.station_host_sessions, "true", "main workflow_dispatch must keep station_host_sessions enabled");
    });
  }
  // External dependency tests/docs/testdata must not trigger macOS station-host shards or station_host_sessions.
  for (const p of [
    "pion/station/packages/js_json/src/js_json_test.pion",
    "pion/station-main/packages/station_cli/src/station_cli_test.pion",
    "pion/station-main/packages/station_sys/native/station_sys_test.c",
    "pion/rules/packages/lock/src/lock_test.pion",
    "pion/sched/packages/sched_plugin/testdata/sample.json",
    "pion/base/packages/base_codec/src/lib_test.pion",
    "pion/station/packages/smoke/README.md",
  ]) {
    checkPlan(p, { GITHUB_EVENT_NAME: "merge_group" }, (out) => {
      assert.equal(out.station_host_macos, "false", `${p} skips station_host_macos`);
      assert.equal(out.station_host_macos_unit, "false", `${p} skips station_host_macos_unit`);
      assert.equal(out.station_host_macos_sessions, "false", `${p} skips station_host_macos_sessions`);
      assert.equal(out.station_host_macos_build, "false", `${p} skips station_host_macos_build`);
      assert.equal(out.station_host_sessions, "false", `${p} skips station_host_sessions`);
    });
  }
  // External dependency production code triggers all 3 macOS shards + station_host_sessions.
  for (const path of ["pion/station-main/packages/station_cli/src/cli.pion", "pion/runner/packages/stillfail_runner/src/main.pion", "pion/launcher/launcher/src/main.pion"]) {
    checkPlan(path, { GITHUB_EVENT_NAME: "merge_group" }, (out) => {
      assert.equal(out.station_host_macos, "true");
      assert.equal(out.station_host_macos_unit, "true");
      assert.equal(out.station_host_macos_sessions, "true");
      assert.equal(out.station_host_macos_build, "true");
      assert.equal(out.station_host_sessions, "true");
    });
  }
  // host_sessions unit test triggers only macOS sessions + Linux station_host_sessions.
  {
    checkPlan("pion/station-host/host_sessions/src/waiting_timers_test.pion", { GITHUB_EVENT_NAME: "merge_group" }, (out) => {
      assert.equal(out.station_host_macos, "true");
      assert.equal(out.station_host_macos_unit, "false");
      assert.equal(out.station_host_macos_sessions, "true");
      assert.equal(out.station_host_macos_build, "false");
      assert.equal(out.station_host_sessions, "true");
    });
  }
  // host_main production source triggers unit + build, skipping sessions (both macOS and Linux).
  {
    checkPlan("pion/station-host/host_main/src/main.pion", { GITHUB_EVENT_NAME: "merge_group" }, (out) => {
      assert.equal(out.station_host_macos, "true");
      assert.equal(out.station_host_macos_unit, "true");
      assert.equal(out.station_host_macos_sessions, "false");
      assert.equal(out.station_host_macos_build, "true");
      assert.equal(out.station_host_sessions, "false");
    });
  }
  // Non-sessions host_* unit test triggers only macOS unit shard.
  {
    checkPlan("pion/station-host/host_upkeep/src/config_test.pion", { GITHUB_EVENT_NAME: "merge_group" }, (out) => {
      assert.equal(out.station_host_macos, "true");
      assert.equal(out.station_host_macos_unit, "true");
      assert.equal(out.station_host_macos_sessions, "false");
      assert.equal(out.station_host_macos_build, "false");
      assert.equal(out.station_host_sessions, "false");
    });
  }
  // Integration/contract tests and build.sh trigger only macOS build shard.
  for (const p of [
    "pion/station-host/tests/hub_rig/src/main.pion",
    "pion/station-host/host_upkeep/tests/contract/src/main.pion",
    "pion/station-host/host_connects/tests/src/main.pion",
    "pion/station-host/host_mesh/integration/src/main.pion",
    "pion/station-host/scripts/build.sh",
  ]) {
    checkPlan(p, { GITHUB_EVENT_NAME: "merge_group" }, (out) => {
      assert.equal(out.station_host_macos, "true", `${p} enables station_host_macos`);
      assert.equal(out.station_host_macos_unit, "false", `${p} skips unit`);
      assert.equal(out.station_host_macos_sessions, "false", `${p} skips sessions`);
      assert.equal(out.station_host_macos_build, "true", `${p} enables build`);
      assert.equal(out.station_host_sessions, "false", `${p} skips Linux sessions`);
    });
  }
  // pull_request disables all 4 macOS flags while keeping station_host_sessions where needed.
  {
    checkPlan("pion/station-host/host_sessions/src/waiting_timers_test.pion", { GITHUB_EVENT_NAME: "pull_request" }, (out) => {
      assert.equal(out.station_host_macos, "false");
      assert.equal(out.station_host_macos_unit, "false");
      assert.equal(out.station_host_macos_sessions, "false");
      assert.equal(out.station_host_macos_build, "false");
      assert.equal(out.station_host_sessions, "true");
    });
  }


  await batch.run();
  verify();

  const jobBlock = (name: string) => {
    const start = pipeline.indexOf(`\n  ${name}:\n`);
    assert.ok(start >= 0, `pipeline.yml has ${name}`);
    const end = pipeline.slice(start + 1).search(/\n  [a-z0-9-]+:\n/);
    return pipeline.slice(start, end < 0 ? undefined : start + 1 + end);
  };

  const macosJobs: [string, string][] = [
    ["station-host-macos", "station_host_macos_unit"],
    ["station-host-macos-sessions", "station_host_macos_sessions"],
    ["station-host-macos-build", "station_host_macos_build"],
  ];
  const allJobs = ["station-host-sessions", ...macosJobs.map(([j]) => j)];
  const gateBlock = jobBlock("gate");
  const gateNeeds = /needs: \[([^\]]+)\]/.exec(gateBlock)![1]!.split(",").map((s) => s.trim());
  for (const name of allJobs) {
    assert.ok(gateNeeds.includes(name), `gate.needs must include ${name}`);
  }
  assert.match(jobBlock("station-host-sessions"), /needs\.plan\.outputs\.station_host_sessions == 'true'/);
  assert.match(jobBlock("station-host-sessions"), /pionc test --json --timings --package host_sessions pion\/station-host/);
  for (const [name, flag] of macosJobs) {
    assert.match(jobBlock(name), new RegExp(`needs\\.plan\\.outputs\\.${flag} == 'true'`), `${name} must trigger on ${flag}`);
  }
  assert.match(jobBlock("station-host-macos"), /pionc test --json --timings --exclude host_sessions pion\/station-host/);
  assert.match(jobBlock("station-host-macos-sessions"), /pionc test --json --timings --package host_sessions pion\/station-host/);

  // Execute gate's actual result-check script against synthetic results to verify fail, cancel, and unexpected skip per shard all exit non-zero.
  const runMatch = /STATION_HOST_SESSIONS_REQUIRED: \$\{\{ needs\.plan\.outputs\.station_host_sessions \}\}\n {8}run: \|\n([\s\S]*?)\n {6}- /.exec(gateBlock);
  assert.ok(runMatch, "gate has STATION_HOST_SESSIONS_REQUIRED check step");
  const gateScript = runMatch[1]!
    .split("\n")
    .map((l) => (l.startsWith("          ") ? l.slice(10) : l))
    .join("\n");

  const runGate = (
    results: Record<string, { result: string }>,
    flags: { unit: string; sessions: string; build: string; linuxSessions: string; bundle?: string },
  ) =>
    spawnSync("bash", ["-euo", "pipefail", "-c", gateScript], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        RESULTS: JSON.stringify(results),
        STATION_HOST_MACOS_UNIT_REQUIRED: flags.unit,
        STATION_HOST_MACOS_SESSIONS_REQUIRED: flags.sessions,
        STATION_HOST_MACOS_BUILD_REQUIRED: flags.build,
        STATION_HOST_SESSIONS_REQUIRED: flags.linuxSessions,
        MAC_BUNDLE_FROM_HOST: flags.bundle ?? "false",
      },
    });

  const allOk = Object.fromEntries(allJobs.map((k) => [k, { result: "success" }]));
  assert.equal(runGate(allOk, { unit: "true", sessions: "true", build: "true", linuxSessions: "true" }).status, 0);
  const allSkipped = Object.fromEntries(allJobs.map((k) => [k, { result: "skipped" }]));
  assert.equal(runGate(allSkipped, { unit: "false", sessions: "false", build: "false", linuxSessions: "false" }).status, 0);

  const required = { unit: "false", sessions: "false", build: "true", linuxSessions: "false", bundle: "true" };
  assert.notEqual(runGate(allOk, required).status, 0, "the required bundle is missing");
  for (const result of ["success", "failure", "cancelled", "skipped"]) {
    assert.equal(runGate({ ...allOk, "mac-build-from-host": { result } }, required).status === 0, result === "success");
  }

  // Each shard independently blocks gate when planned and not success, while unplanned shards may be skipped.
  const shardSpecs: [string, keyof { unit: string; sessions: string; build: string; linuxSessions: string }][] = [
    ["station-host-sessions", "linuxSessions"],
    ["station-host-macos", "unit"],
    ["station-host-macos-sessions", "sessions"],
    ["station-host-macos-build", "build"],
  ];
  for (const [jobName, flagKey] of shardSpecs) {
    const flags = { unit: "false", sessions: "false", build: "false", linuxSessions: "false", [flagKey]: "true" };
    const onlyThisOk = { ...allSkipped, [jobName]: { result: "success" } };
    assert.equal(runGate(onlyThisOk, flags).status, 0, `only ${jobName} planned and succeeding must pass gate`);
    for (const badResult of ["failure", "cancelled", "skipped"]) {
      const mutated = { ...allSkipped, [jobName]: { result: badResult } };
      assert.notEqual(
        runGate(mutated, flags).status,
        0,
        `planned ${jobName} with result=${badResult} must fail gate even when other shards are unplanned`,
      );
    }
  }
});

test("plan.sh scopes check_rust_matrix to affected Rust crates and pipeline.yml skips cached desktop-updater-win", async () => {
  const batch = planBatch("push");
  const { checkPlan, verify } = batch.group();

  const checkCrates = (paths: string[], expected: string[], env = {}) => {
    checkPlan(paths, env, (out) => {
      const parsed = JSON.parse(out.check_rust_matrix!) as { include: { crate: string; dir: string }[] };
      assert.equal(out.check_rust, String(parsed.include.length > 0), `check_rust agrees with matrix for ${paths.join(",")}`);
      assert.deepEqual(parsed.include.map((e) => e.crate), expected);
    });
  };

  checkCrates(["docs/development.md"], []);
  checkCrates(["station/native/rescue/AGENTS.md"], []);
  checkCrates(["station/native/rescue/src/main.rs"], ["rescue"]);
  checkCrates(["station/native/screen/src/lib.rs"], ["screen"]);
  checkCrates(["station/native/screen-linux/src/lib.rs"], ["screen-linux"]);
  checkCrates(["client/shell/src/lib.rs"], ["client"]);
  checkCrates(["client/shell/src/mesh.rs"], ["mesh", "client"]);
  checkCrates(["client/shell/src/screen_dgram.rs"], ["mesh", "client"]);
  checkCrates(["libs/mesh-transport/src/lib.rs"], ["mesh", "mesh-transport", "client"]);
  checkCrates(["vendor/noq-udp/src/lib.rs"], ["mesh", "client"]);
  const allSix = ["mesh", "rescue", "screen", "screen-linux", "mesh-transport", "client"];
  checkCrates([".github/actions/setup-native-linux/action.yml"], allSix);
  checkCrates(["docs/development.md"], allSix, { range: "all" });

  // pipeline.yml wires check_rust_matrix into check-rust and skips desktop-updater-win when plan cached & uploaded it.

  await batch.run();
  verify();

  assert.match(pipeline, /check_rust_matrix: \$\{\{ steps\.plan\.outputs\.check_rust_matrix \}\}/);
  assert.match(pipeline, /matrix: \$\{\{ fromJSON\(needs\.plan\.outputs\.check_rust_matrix\) \}\}/);
  assert.match(pipeline, /win_updater_cached: \$\{\{ steps\.win-updater-ready\.outputs\.ready \}\}/);
  assert.match(pipeline, /needs\.plan\.outputs\.win_updater_cached != 'true'/);
  // Best-effort restore/upload in plan must never fail plan on transient cache/artifact errors.
  assert.match(pipeline, /- id: win-updater-cache\n[^\n]+\n        continue-on-error: true/);
  assert.match(pipeline, /- id: win-updater-upload\n[^\n]+\n        continue-on-error: true/);
});

test("scripts/check.sh does not duplicate root test/**/*.test.ts steps when pnpm test already ran", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: { test?: string } };
  assert.match(
    pkg.scripts?.test ?? "",
    /node (--test\b|test\/run-files\.mjs\b).*test\/\*\*\/\*\.test\.ts/,
    "root pnpm test must cover test/**/*.test.ts for scripts/check.sh tests_ran deduplication to remain sound",
  );
  const check = readFileSync(join(root, "scripts/check.sh"), "utf8");
  const lines = check.split("\n");
  assert.match(check, /\btests_ran=1\n\s+step "tests" .* pnpm test/);
  let matched = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!/\bstep\b.*\bnode --test\b.*\s+test\/[^\s"';]+\.test\.ts(?:[\s;]|$)/.test(line)) continue;
    matched++;
    // Inspect only the inline `if ...; then step ...` or the immediately enclosing `if`/`else`
    // block, stopping at any preceding `fi` so an adjacent guarded block can never mask a missing guard.
    let guarded = /\[\s*\$tests_ran\s*=\s*0\s*\]/.test(line);
    if (!guarded) {
      let sawElse = false;
      for (let j = i - 1; j >= Math.max(0, i - 6); j--) {
        const prev = (lines[j] ?? "").trim();
        if (prev === "fi" || /\bfi$/.test(prev)) break;
        if (prev === "else") {
          sawElse = true;
          continue;
        }
        if (/^if\b/.test(prev)) {
          if (/\[\s*\$tests_ran\s*=\s*0\s*\]/.test(prev) || (sawElse && /^\s*if\s+\[\s*\$tests_ran\s*=\s*1\s*\];\s*then$/.test(prev))) {
            guarded = true;
          }
          break;
        }
      }
    }
    assert.ok(
      guarded,
      `scripts/check.sh:${i + 1} runs a root test/*.test.ts file without guarding on $tests_ran = 0 (duplicates pnpm test): ${line.trim()}`,
    );
  }
  assert.ok(matched >= 13, `expected at least 13 root test/*.test.ts steps in scripts/check.sh, saw ${matched}`);
  // Files outside test/**/*.test.ts (scripts/*.test.ts, *.test.mjs, station/test/*.test.ts) must still run when tests_ran=1.
  assert.match(check, /if \[ \$tests_ran = 1 \]; then\n\s+step "release included-changes manifest test" node --test scripts\/release-included\.test\.ts/);
  assert.match(check, /node --test scripts\/gate-rerun-check\.test\.mjs/);
  assert.match(check, /node --test test\/pion-station-e2e-gate-cleanup\.test\.mjs/);
  assert.match(check, /node --test station\/test\/pion-station-hygiene\.test\.ts/);
});

test("macos-pion-cache.yml stays in sync with pipeline.yml hosted macOS station-host cache slots and plan.sh standalone list", () => {
  const warmer = readFileSync(join(root, ".github/workflows/macos-pion-cache.yml"), "utf8");
  const pionCas = readFileSync(join(root, ".github/actions/pion-cas/action.yml"), "utf8");
  for (const slot of [
    "pipeline-station-host-macos",
    "pipeline-station-host-macos-sessions",
    "pipeline-station-host-macos-build",
  ]) {
    assert.ok(pipeline.includes(`slot: ${slot}`), `pipeline.yml must declare ${slot}`);
    assert.ok(warmer.includes(`slot: "${slot}"`) || warmer.includes(`slot: ${slot}`), `macos-pion-cache.yml must warm ${slot}`);
  }
  const toolchainKey = "pion-station-host-toolchain-${{ runner.os }}-${{ hashFiles('pion/station-host/pion.lock') }}";
  assert.ok(pipeline.includes(toolchainKey), "pipeline.yml must use expected macOS host toolchain key");
  assert.ok(warmer.includes(toolchainKey), "macos-pion-cache.yml must warm exact macOS host toolchain key");
  assert.match(warmer, /runs-on:\s*macos-26/);
  assert.match(warmer, /timeout-minutes:\s*5/);
  assert.match(warmer, /if: steps\.install\.outputs\.ready == 'true' && steps\.warm\.outcome == 'success'/);
  assert.match(warmer, /github\.ref == 'refs\/heads\/main'/);

  // The warmer must compute host hashes through pion-cas/hash.mjs so excludeExtensions and sparse locks never drift.
  assert.ok(!warmer.includes("HOST_SOURCES:"), "macos-pion-cache.yml must not duplicate hashFiles for HOST_SOURCES");
  assert.ok(!warmer.includes("HOST_GIT_LOCKS:"), "macos-pion-cache.yml must not duplicate hashFiles for HOST_GIT_LOCKS");
  assert.ok(warmer.includes("node .github/actions/pion-cas/hash.mjs host"));
  assert.ok(pionCas.includes("git_key=pion-station-git-host-v3-$locks") && warmer.includes("git_key=pion-station-git-host-v3-$host_git_locks"));
  assert.ok(pionCas.includes("key=pion-cas-v2-$SLOT-$tc-$sources") && warmer.includes("pion-cas-v2-pipeline-station-host-macos-$tc-$host_sources"));
  assert.match(warmer, /^  schedule:\n(?:    #.*\n)*    - cron: '23 \* \* \* \*'$/m);
  const lookupBlocks = warmer.split("\n      - ").filter((step) => step.startsWith("id: hit-"));
  assert.equal(lookupBlocks.length, 6, "expected 6 lookup-only cache probes in check job");
  const expectedLookupPaths: Record<string, string> = {
    "hit-git": "~/.cache/pion/git",
    "hit-tc": "~/.cache/pion-station-toolchain",
    "hit-macos": "~/.cache/pion/cas",
    "hit-sessions": "~/.cache/pion/cas",
    "hit-build": "~/.cache/pion/cas",
    "hit-reach-macos": "~/.cache/pion-reach/station-host-macos-darwin-arm64",
  };
  for (const blk of lookupBlocks) {
    const id = blk.match(/id: (hit-[a-z-]+)/)?.[1] ?? "";
    const path = blk.match(/path: ([^\n]+)/)?.[1]?.trim() ?? "";
    assert.equal(path, expectedLookupPaths[id], `lookup-only step ${id} must use verbatim save path`);
    assert.match(blk, /^          lookup-only: true$/m);
  }
  assert.match(warmer, /id: hit-reach-macos[\s\S]*?restore-keys:\s*\|\s*\n\s*\$\{\{ steps\.keys\.outputs\.reach_macos_prefix \}\}\n/);
  assert.match(warmer, /sparse-checkout: &station-host-paths \|[\s\S]*?\n {12}client\n/, "macos-pion-cache.yml sparse-checkout must include client/Cargo.toml and client/Cargo.lock");
  const checkJob = warmer.slice(warmer.indexOf("\n  check:\n"), warmer.indexOf("\n  warm:\n"));
  assert.match(checkJob, /- uses: \.\/\.github\/actions\/node/, "check job must use pinned Node 24 for scripts/native.ts");
  const keysStep = warmer.match(/id: keys[\s\S]*?run: \|\n((?: {10}.*\n)+)/)?.[1];
  assert.ok(keysStep, "keys step script present in macos-pion-cache.yml");
  const keysScript = keysStep.split("\n").map((l) => l.slice(10)).join("\n");
  const reachTmp = mkdtempSync(join(tmpdir(), "w488-reach-keys-"));
  try {
    const rev = "a".repeat(40);
    const shellKey = "b".repeat(24);
    mkdirSync(join(reachTmp, "pion/station-host"), { recursive: true });
    mkdirSync(join(reachTmp, "pion/station"), { recursive: true });
    mkdirSync(join(reachTmp, "bin"), { recursive: true });
    writeFileSync(join(reachTmp, "pion/station-host/pion.lock"), `[[package]]\nname = "net"\nrev = "${rev}"\n`);
    writeFileSync(join(reachTmp, "pion/station/TOOLCHAIN"), `${rev}\n`);
    writeFileSync(
      join(reachTmp, "bin/node"),
      `#!/bin/sh
if [ "$1" = ".github/actions/pion-cas/hash.mjs" ] && [ "$2" = "host" ]; then
  echo "hash_not_rev:srcs:locks"
  exit 0
fi
[ "$1" = "scripts/native.ts" ] && [ "$2" = "key" ] && [ "$3" = "shell-apple-station" ] && [ "$4" = "darwin-arm64" ] || exit 1
echo ${shellKey}
`,
      { mode: 0o755 },
    );
    const outPath = join(reachTmp, "gh.out");
    const runKeys = spawnSync("bash", ["-c", keysScript], {
      cwd: reachTmp,
      env: { ...process.env, PATH: `${join(reachTmp, "bin")}:${process.env.PATH ?? ""}`, LOCK_HASH: "lockh", GITHUB_OUTPUT: outPath },
      encoding: "utf8",
    });
    assert.equal(runKeys.status, 0, runKeys.stderr);
    const kv = Object.fromEntries(readFileSync(outPath, "utf8").trim().split("\n").map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i), l.slice(i + 1)];
    }));
    assert.equal(kv.git_key, "pion-station-git-host-v3-locks");
    assert.equal(kv.cas_macos, "pion-cas-v2-pipeline-station-host-macos-hash_not_rev-srcs");
    assert.equal(kv.cas_sessions, "pion-cas-v2-pipeline-station-host-macos-sessions-hash_not_rev-srcs");
    assert.equal(kv.cas_build, "pion-cas-v2-pipeline-station-host-macos-build-hash_not_rev-srcs");
    assert.equal(kv.reach_macos_prefix, `pion-station-reach-station-host-macos-darwin-arm64-v2-${rev}-${shellKey}`, "reach_macos_prefix must use 40-char git rev and 24-char shell_key");
  } finally {
    rmSync(reachTmp, { recursive: true, force: true });
  }

  const planner = warmer.match(/slots=\$\(node -e '([\s\S]*?)'\)/)?.[1];
  assert.ok(planner);
  const slotsFor = (event: string, missed: string[] = [], branch = "") => {
    const env: Record<string, string> = { GITHUB_EVENT_NAME: event, BRANCH_SHA: branch };
    for (const key of ["GIT", "TC", "MACOS", "SESSIONS", "BUILD", "REACH_MACOS"]) {
      env[`HIT_${key}`] = missed.includes(key) ? "" : "true";
    }
    const ran = spawnSync(process.execPath, ["-e", planner], { env, encoding: "utf8" });
    assert.equal(ran.status, 0, ran.stderr);
    return JSON.parse(ran.stdout) as { name: string; slot: string; seed: string; refresh_reach?: boolean }[];
  };
  const macosSlot = { name: "macos", slot: "pipeline-station-host-macos", seed: "pipeline-station-host-macos-build" };
  const sessionsSlot = { name: "macos-sessions", slot: "pipeline-station-host-macos-sessions", seed: "pipeline-station-host-macos" };
  const buildSlot = { name: "macos-build", slot: "pipeline-station-host-macos-build", seed: "pipeline-station-host-macos" };
  for (const event of ["push", "schedule", "workflow_dispatch"]) {
    assert.deepEqual(slotsFor(event), [], `${event}: six cache hits must leave no macOS jobs`);
    assert.deepEqual(slotsFor(event, ["REACH_MACOS"]), [{ ...macosSlot, refresh_reach: true }], `${event}: a station-host-macos reach miss alone must schedule macos with refresh_reach`);
    assert.deepEqual(slotsFor(event, ["GIT"]), [macosSlot], `${event}: a shared cache miss alone must schedule macos`);
  }
  // Every source change misses all three CAS keys at once. A push leaves host_sessions' slot to the hourly run.
  const sources = ["MACOS", "SESSIONS", "BUILD"];
  assert.deepEqual(slotsFor("push", sources), [macosSlot, buildSlot], "a push must not schedule macos-sessions");
  assert.deepEqual(slotsFor("push", ["SESSIONS"]), [], "a push must not schedule macos-sessions for its own miss");
  for (const event of ["schedule", "workflow_dispatch"]) {
    assert.deepEqual(slotsFor(event, sources), [macosSlot, sessionsSlot, buildSlot], `${event} must schedule every missed slot`);
    assert.deepEqual(slotsFor(event, ["SESSIONS"]), [sessionsSlot], `${event} must schedule macos-sessions with no reach to refresh`);
  }
  // A branch's compiler: every slot it misses, and none for the git checkouts and the compiler's archive it does not save.
  const branchSha = "b".repeat(40);
  assert.deepEqual(slotsFor("workflow_dispatch", ["GIT", "TC", "REACH_MACOS", ...sources], branchSha), [{ ...macosSlot, refresh_reach: true }, sessionsSlot, buildSlot]);
  assert.deepEqual(slotsFor("workflow_dispatch", ["GIT", "TC"], branchSha), []);

  // `ref` runs with main's secrets and saves main's caches: a branch of this repository alone, by its commit.
  const stepOf = (id: string) => warmer.split("\n      - ").find((step) => step.includes(`\n        id: ${id}\n`) || step.startsWith(`id: ${id}\n`)) ?? "";
  const scriptOf = (step: string) => step.slice(step.indexOf("run: |\n") + 7).split("\n").map((l) => l.slice(10)).join("\n");
  assert.match(warmer, /\(github\.ref == 'refs\/heads\/main' \|\|\n.*startsWith\(github\.ref, 'refs\/heads\/release\/'\) && inputs\.ref == ''\)\)/);
  assert.match(warmer, /^  group: macos-pion-cache-\$\{\{ inputs\.ref \|\| github\.ref \}\}$/m);
  assert.match(stepOf("branch"), /if: inputs\.ref != ''/);
  assert.match(stepOf("branch"), /REF: \$\{\{ inputs\.ref \}\}/);
  const refs = warmer.split("\n").filter((l) => l.includes("inputs.ref"));
  assert.equal(refs.length, 4, "the input itself is read by the group, two conditions and one variable: never put into a script or a checkout");
  const checkouts = warmer.split("\n      - ").filter((step) => step.startsWith("uses: actions/checkout@"));
  assert.deepEqual(checkouts.map((step) => /^          ref: (.+)$/m.exec(step)?.[1]), ["${{ steps.branch.outputs.sha }}", "${{ needs.check.outputs.sha }}"]);
  const refTmp = mkdtempSync(join(tmpdir(), "mac-cache-ref-"));
  try {
    // (GitHub's answer, by the path asked for)
    writeFileSync(join(refTmp, "gh"), `#!/bin/sh\n[ "$1" = api ] || exit 1\necho "$2" >> "$ASKED"\nprintf '%s\\n' "$ANSWER"\n`, { mode: 0o755 });
    const resolve_ = (ref: string, answer: string) => {
      const [asked, out] = [join(refTmp, "asked"), join(refTmp, "out")];
      writeFileSync(asked, "");
      writeFileSync(out, "");
      const ran = spawnSync("bash", ["-c", scriptOf(stepOf("branch"))], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${refTmp}:${process.env.PATH ?? ""}`, REF: ref, ANSWER: answer, ASKED: asked, GITHUB_OUTPUT: out, GITHUB_REPOSITORY: "o/r" },
      });
      return { ok: ran.status === 0, asked: readFileSync(asked, "utf8"), out: readFileSync(out, "utf8") };
    };
    for (const ref of ["build/station-pion-e8a9a060", "Fix_1.2"]) {
      assert.deepEqual(resolve_(ref, `refs/heads/${ref} commit ${branchSha}`), { ok: true, asked: `repos/o/r/git/ref/heads/${ref}\n`, out: `sha=${branchSha}\n` });
    }
    for (const ref of ["fork-pr-17779", "FORK-PR-1", "a/../../pulls/1", "a b", "a?x=1", "a\nb", "$(id)", "-x", "/a", "refs/heads/a#"]) {
      assert.deepEqual(resolve_(ref, `refs/heads/${ref} commit ${branchSha}`), { ok: false, asked: "", out: "" }, `refused before GitHub is asked: ${JSON.stringify(ref)}`);
    }
    for (const answer of ["", `refs/heads/ab commit ${branchSha}`, `refs/tags/a commit ${branchSha}`, `refs/heads/a tag ${branchSha}`, "refs/heads/a commit main", `refs/heads/a commit ${branchSha}0`, `refs/heads/a commit ${branchSha}\nrefs/heads/a2 commit ${branchSha}`]) {
      assert.deepEqual(resolve_("a", answer), { ok: false, asked: "repos/o/r/git/ref/heads/a\n", out: "" }, `no commit of the branch: ${JSON.stringify(answer)}`);
    }
  } finally {
    rmSync(refTmp, { recursive: true, force: true });
  }
  assert.match(warmer, /matrix\.refresh_reach == true/, "install step must run when refresh_reach is set");
  assert.match(warmer, /^    if: needs\.check\.result == 'success' && needs\.check\.outputs\.slots != '\[\]'$/m);

  // Keep macos-build pionc build targets in exact lockstep with pipeline.yml's station-host-macos-build.
  const buildJobStart = pipeline.indexOf("\n  station-host-macos-build:\n");
  assert.ok(buildJobStart >= 0, "pipeline.yml has station-host-macos-build");
  const buildJobEnd = pipeline.slice(buildJobStart + 1).search(/\n  [a-z0-9-]+:\n/);
  const buildJob = pipeline.slice(buildJobStart, buildJobEnd < 0 ? undefined : buildJobStart + 1 + buildJobEnd);
  const extractTargets = (src: string) =>
    [...src.matchAll(/pionc build (pion\/station-host\/[^\s]+)/g)].map((m) => m[1]!).sort();
  const pipelineTargets = extractTargets(buildJob);
  const warmerTargets = extractTargets(warmer);
  assert.ok(pipelineTargets.length >= 6, `expected >= 6 pionc build targets in station-host-macos-build, got ${pipelineTargets.length}`);
  assert.deepEqual(warmerTargets, pipelineTargets, "macos-pion-cache.yml macos-build targets must match pipeline.yml");

  // GitHub scopes a manual release save to the branch. The pipeline must restore the same key and path.
  const dispatch = "github.event_name == 'workflow_dispatch' && startsWith(github.ref, 'refs/heads/release/')";
  assert.ok(warmer.slice(0, warmer.indexOf("runs-on:")).includes(dispatch));
  const save = warmer.split("- name: Save release branch Pion CAS")[1]!.split("\n      - ")[0]!;
  assert.ok(save.includes(dispatch));
  assert.ok(save.includes("steps.warm.outcome == 'success' && steps.pion-cas.outputs.hit != 'true'"));
  assert.ok(save.includes("uses: actions/cache/save@v6"));
  assert.ok(save.includes("path: ~/.cache/pion/cas"));
  assert.ok(save.includes("key: ${{ steps.pion-cas.outputs.key }}"));

  // A zero-match filter succeeds without linking a test binary.
  const filters = [...warmer.matchAll(/^ +warm_package (\w+) "([^"]+)"/gm)];
  assert.deepEqual(
    filters.map((m) => m[1]).sort(),
    [
      "host_connects",
      "host_devices",
      "host_http",
      "host_main",
      "host_mesh",
      "host_native",
      "host_passwords",
      "host_plugins",
      "host_runtime",
      "host_upkeep",
      "host_vault",
    ],
  );
  const srcDirs = [...new Set(filters.map(([, pkg]) => join(root, "pion/station-host", pkg!, "src")))];
  const scan = spawnSync("grep", ["-rHE", "--include=*.pion", '^test "', ...srcDirs], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.ok(scan.status === 0 || scan.status === 1, scan.stderr);
  const srcSet = new Set(srcDirs);
  const testsBySrc = new Map<string, string[]>();
  for (const line of scan.stdout.split("\n")) {
    const m = /^(.+?):test "([^"]+)"/.exec(line);
    if (!m) continue;
    const dir = dirname(m[1]!);
    if (!srcSet.has(dir)) continue;
    let names = testsBySrc.get(dir);
    if (!names) testsBySrc.set(dir, names = []);
    names.push(m[2]!);
  }
  for (const [, pkg, filter] of filters) {
    const names = testsBySrc.get(join(root, "pion/station-host", pkg!, "src")) ?? [];
    assert.equal(names.filter((name) => name.includes(filter!)).length, 1, pkg);
  }

  // Keep macOS host_sessions and station-host-macos ext_now fixture lists in lockstep between pipeline.yml and macos-pion-cache.yml.
  const extractExtList = (src: string) => {
    const m = /ext_now=\$\(\s*find \\\n([\s\S]*?)^\s*-type f -print0/m.exec(src);
    assert.ok(m, "missing ext_now find block");
    return m[1]!.split("\n").map((l) => l.replace(/\\\s*$/, "").trim()).filter(Boolean);
  };
  const macUnitJobStart = pipeline.indexOf("\n  station-host-macos:\n");
  assert.ok(macUnitJobStart >= 0, "pipeline.yml has station-host-macos");
  const macUnitJobEnd = pipeline.slice(macUnitJobStart + 1).search(/\n  [a-z0-9-]+:\n/);
  const macUnitJob = pipeline.slice(macUnitJobStart, macUnitJobEnd < 0 ? undefined : macUnitJobStart + 1 + macUnitJobEnd);
  const warmerMacosBlock = warmer.slice(warmer.indexOf("            macos)\n"), warmer.indexOf("            macos-sessions)\n"));
  const warmerSessionsBlock = warmer.slice(warmer.indexOf("            macos-sessions)\n"), warmer.indexOf("            macos-build)\n"));
  assert.deepEqual(extractExtList(warmerMacosBlock), extractExtList(macUnitJob), "station-host-macos ext_now list must stay synced between pipeline.yml and macos-pion-cache.yml");
  assert.match(warmerMacosBlock, /--exclude host_sessions pion\/station-host --jobs 8 --write-reach "\$reach_out" \$\{reach_args\[@\]\+"\$\{reach_args\[@\]\}"\}/, "macos-pion-cache.yml must publish darwin-arm64 station-host-macos reach snapshot on main with optional incremental --affected-from");
  assert.match(warmerMacosBlock, /select_reach_args "station-host-macos" "\$prev_reach" "\$prev_ext" "\$ext_now"/);
  assert.match(macUnitJob, /--affected-from "\$reach_in"/, "station-host-macos must consume darwin-arm64 reach snapshot");
  assert.match(warmerMacosBlock, /pion-station-reach-station-host-macos-darwin-arm64-v2-\$\{tc_sha\}-\$\{shell_key\}\$\{pionc_sha\}/);
  assert.match(macUnitJob, /pion-station-reach-station-host-macos-darwin-arm64-v2-\$\{toolchain_rev\}-\$\{shell_key\}\$\{pionc_sha\}/);

  const macSessionsJobStart = pipeline.indexOf("\n  station-host-macos-sessions:\n");
  assert.ok(macSessionsJobStart >= 0, "pipeline.yml has station-host-macos-sessions");
  const macSessionsJobEnd = pipeline.slice(macSessionsJobStart + 1).search(/\n  [a-z0-9-]+:\n/);
  const macSessionsJob = pipeline.slice(macSessionsJobStart, macSessionsJobEnd < 0 ? undefined : macSessionsJobStart + 1 + macSessionsJobEnd);
  // A run's snapshot, main's by hand among them, says what it was made with by one script.
  assert.match(macSessionsJob, /made_with=\$\(bash scripts\/host-sessions-made-with\.sh\)\n/);
  // The warmer only compiles host_sessions: the queue has tested it. It leaves the reach each queue job would make again.
  const [warmerReachRun, warmerSessionsSlot] = warmerSessionsBlock.split("\n              else\n") as [string, string];
  assert.match(warmerReachRun, /^ +if \[ "\$\{\{ matrix\.refresh_reach \}\}" = "true" \]; then$/m);
  assert.match(warmerSessionsSlot, /^ +PION_NO_PROVENANCE=1 pionc test --json --no-run --package host_sessions pion\/station-host --jobs 8 \\\n +--write-reach "\$RUNNER_TEMP\/host-sessions-built\.json" /m);
  assert.equal([...warmerSessionsSlot.matchAll(/pionc test /g)].length, 1, "one compile, no test run");
  assert.doesNotMatch(warmerSessionsSlot, /^ +warm_package |GITHUB_REF|reach_prefix|--affected-from/m, "main and release branches warm alike, and save no snapshot");
  // But for a branch's compiler, of which the queue has none: then one job tests it as the queue does and saves the
  // snapshot under the name the queue restores it by, only if every test passed the first time.
  const reachJob = warmer.slice(warmer.indexOf("\n  sessions-reach:\n"));
  assert.match(reachJob, /^    needs: \[check, warm\]\n    if: \$\{\{ !cancelled\(\) && needs\.check\.outputs\.sha != '' && contains\(fromJSON\('\["success","skipped"\]'\), needs\.warm\.result\) \}\}$/m);
  assert.match(reachJob, /^    steps: \*warm-steps$/m);
  assert.ok(reachJob.includes(`- { name: ${sessionsSlot.name}, slot: ${sessionsSlot.slot}, seed: ${sessionsSlot.seed}, refresh_reach: true }`));
  assert.equal([...warmer.matchAll(/refresh_reach: true/g)].length, 2, "station-host-macos' slot and sessions-reach alone");
  const queueTest = /PION_NO_PROVENANCE=1 pionc test .*--package host_sessions .*--jobs 8/.exec(macSessionsJob)?.[0];
  assert.ok(queueTest && warmerReachRun.includes(queueTest), "tests host_sessions as the queue does");
  assert.match(warmerReachRun, /ci_core_reach\.py check "\$reach_dir\/reach\.json" "\$hs_out"\n +echo "sessions_reach_prefix=/);
  const nameOf = (src: string) => /pion-station-reach-host-sessions-darwin-arm64-v[0-9]+-/.exec(src)?.[0];
  assert.ok(nameOf(macSessionsJob) && nameOf(warmerReachRun) === nameOf(macSessionsJob));
  const kept = /^ +path: (~\/\.cache\/pion-reach\/host-sessions-.+)$/m;
  const saveSessionsReach = warmer.split("\n      - ").find((step) => step.startsWith("name: Save host_sessions reach cache"))!;
  assert.equal(kept.exec(saveSessionsReach)?.[1], kept.exec(macSessionsJob)?.[1], "saved at the path the queue restores");
  assert.match(saveSessionsReach, /if: steps\.warm\.outputs\.sessions_reach_prefix != ''/);
  assert.equal([...warmer.matchAll(/pion-station-reach-host-sessions/g)].length, 1, "no other step probes, restores or saves a snapshot of host_sessions");
  assert.match(macSessionsJob, /--affected-from "\$reach_in"/, "station-host-macos-sessions must consume darwin-arm64 reach snapshot");
  // The pipeline's jobs check out what their snapshots are taken and checked with. Each workflow keeps its checkout mode.
  const pipelinePathsMatch = /sparse-checkout-cone-mode: false\n {10}sparse-checkout: &station-host-paths \|\n((?: {12}.*\n)+)/.exec(pipeline);
  assert.ok(pipelinePathsMatch, "pipeline.yml defines non-cone &station-host-paths");
  const pipelinePaths = pipelinePathsMatch[1]!.split("\n").map((l) => l.trim()).filter(Boolean);
  for (const script of ["ci_core_reach.py", "ci_mq_artifact.py", "ci_plan_pion_ui.py"]) {
    assert.ok(pipelinePaths.includes(`/pion/app/scripts/${script}`), `pipeline.yml checks out ${script}`);
  }
  const warmerPathsMatch = /sparse-checkout: &station-host-paths \|\n((?: {12}.*\n)+)/.exec(warmer);
  assert.ok(warmerPathsMatch, "macos-pion-cache.yml defines cone-mode &station-host-paths");
  assert.doesNotMatch(warmer, /sparse-checkout-cone-mode:\s*false/, "macos-pion-cache.yml uses cone mode");
  const warmerPaths = warmerPathsMatch[1]!.split("\n").map((l) => l.trim()).filter(Boolean);
  for (const entry of warmerPaths) {
    assert.doesNotMatch(entry, /\.(py|sh|ts|mjs|js|json|toml|lock|yml|yaml)$/, `macos-pion-cache.yml cone-mode entry must be a directory: ${entry}`);
  }
  const coneTmp = mkdtempSync(join(tmpdir(), "mac-cone-"));
  // (a git hook running this hands it GIT_DIR: kept, `git init` made this checkout's shared repository bare)
  const hookDir = join(coneTmp, "hook.git");
  const coneEnv = Object.fromEntries(Object.entries({ ...process.env, GIT_DIR: hookDir }).filter(([k]) => !k.startsWith("GIT_")));
  try {
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: coneTmp, encoding: "utf8", env: coneEnv }).status, 0);
    assert.equal(spawnSync("git", ["sparse-checkout", "init", "--cone"], { cwd: coneTmp, encoding: "utf8", env: coneEnv }).status, 0);
    const coneSet = spawnSync("git", ["sparse-checkout", "set", "--", ...warmerPaths], { cwd: coneTmp, encoding: "utf8", env: coneEnv });
    assert.equal(coneSet.status, 0, `macos-pion-cache.yml &station-host-paths must be valid cone-mode directories: ${coneSet.stderr}`);
    assert.ok(!existsSync(hookDir), "git is kept from the repository a hook names");
  } finally {
    rmSync(coneTmp, { recursive: true, force: true });
  }
  assert.match(macSessionsJob, /pion-station-reach-host-sessions-darwin-arm64-v3-\$\{toolchain_rev\}-\$\{shell_key\}\$\{pionc_sha\}/);

  // Verify incremental reach-key and prev-reach restore wiring match the save path verbatim and align with pipeline.yml.
  const reachKeyBlk = warmer.split("\n      - ").find((step) => step.includes("\n        id: reach-key\n"));
  assert.ok(reachKeyBlk, "reach-key step present in macos-pion-cache.yml");
  assert.match(reachKeyBlk, /if: github\.ref == 'refs\/heads\/main' && matrix\.name == 'macos' && steps\.install\.outputs\.ready == 'true'/);
  assert.match(reachKeyBlk, /prefix="pion-station-reach-station-host-macos-darwin-arm64-v2-\$\{tc_sha\}-\$\{shell_key\}\$\{pionc_sha\}"/);
  const prevReachBlk = warmer.split("\n      - ").find((step) => step.includes("\n        id: prev-reach\n"));
  const saveReachBlk = warmer.split("\n      - ").find((step) => step.startsWith("name: Save darwin-arm64 reach cache (main)\n"));
  assert.ok(prevReachBlk, "prev-reach step present in macos-pion-cache.yml");
  assert.ok(saveReachBlk, "Save darwin-arm64 reach cache (main) step present in macos-pion-cache.yml");
  assert.match(prevReachBlk, /if: github\.ref == 'refs\/heads\/main' && matrix\.name == 'macos' && steps\.install\.outputs\.ready == 'true' && steps\.reach-key\.outputs\.prefix != ''/);
  assert.match(prevReachBlk, /uses: actions\/cache\/restore@v6/);
  const prevReachPath = prevReachBlk.match(/^          path: (.+)$/m)?.[1]?.trim();
  const saveReachPath = saveReachBlk.match(/^          path: (.+)$/m)?.[1]?.trim();
  assert.ok(prevReachPath && saveReachPath, "both prev-reach and save-reach must declare path");
  assert.equal(prevReachPath, saveReachPath, "prev-reach restore path must match Save darwin-arm64 reach cache (main) path verbatim");
  assert.match(warmerMacosBlock, /prev_reach="\$HOME\/\.cache\/pion-reach\/station-host-macos-darwin-arm64\/reach\.json"/);
  assert.match(warmerMacosBlock, /prev_ext="\$HOME\/\.cache\/pion-reach\/station-host-macos-darwin-arm64\/ext\.sha256"/);
  assert.match(prevReachBlk, /key: \$\{\{ steps\.reach-key\.outputs\.prefix \}\}-prev-probe\n/);
  assert.match(prevReachBlk, /restore-keys:\s*\|\s*\n\s*\$\{\{ steps\.reach-key\.outputs\.prefix \}\}-$/m);
  assert.match(warmer, /PREV_REACH_KEY: \$\{\{ steps\.prev-reach\.outputs\.cache-matched-key \}\}/);

  // Execute the extracted fail-closed select_reach_args helper under bash across invalid and valid baselines.
  const warmRun = warmer.match(/id: warm[\s\S]*?run: \|\n((?: {10}.*\n)+)/)?.[1];
  assert.ok(warmRun, "warm run script present in macos-pion-cache.yml");
  const warmScript = warmRun.split("\n").map((l) => l.slice(10)).join("\n");
  const helperMatch = /(select_reach_args\(\) \{[\s\S]*?\n\})/.exec(warmScript);
  assert.ok(helperMatch, "select_reach_args helper present in warm script");
  const selTmp = mkdtempSync(join(tmpdir(), "mac-reach-sel-"));
  try {
    const extNow = "c".repeat(64);
    const validEfp = "d".repeat(64);
    const validSnap = JSON.stringify({ format: "reach-snap-v1", verified: true, packages: [{ package: "host_main", env_fp: validEfp }] });
    const cases: { name: string; reachBody: string | null; extBody: string | null; prevKey?: string; check: (out: string, rp: string) => void }[] = [
      { name: "missing-reach", reachBody: null, extBody: `${extNow}\n`, check: (out) => { assert.match(out, /reason=missing_prev_reach/); assert.match(out, /^ARGS=$/m); } },
      { name: "missing-ext", reachBody: validSnap, extBody: null, check: (out) => { assert.match(out, /reason=missing_prev_ext/); assert.match(out, /^ARGS=$/m); } },
      { name: "ext-mismatch", reachBody: validSnap, extBody: `${"e".repeat(64)}\n`, check: (out) => { assert.match(out, /reason=ext_mismatch/); assert.match(out, /^ARGS=$/m); } },
      { name: "ext-extra-nl", reachBody: validSnap, extBody: `${extNow}\n\n`, check: (out) => { assert.match(out, /reason=ext_mismatch/); assert.match(out, /^ARGS=$/m); } },
      { name: "ext-cr", reachBody: validSnap, extBody: `${extNow}\r\n`, check: (out) => { assert.match(out, /reason=ext_mismatch/); assert.match(out, /^ARGS=$/m); } },
      { name: "bad-json", reachBody: "{not-json", extBody: `${extNow}\n`, check: (out) => { assert.match(out, /reason=invalid_prev_reach:invalid_json:/); assert.match(out, /^ARGS=$/m); } },
      { name: "bad-format", reachBody: JSON.stringify({ format: "other", verified: true, packages: [{ env_fp: validEfp }] }), extBody: `${extNow}\n`, check: (out) => { assert.match(out, /reason=invalid_prev_reach:bad_format:/); assert.match(out, /^ARGS=$/m); } },
      { name: "unverified", reachBody: JSON.stringify({ format: "reach-snap-v1", verified: false, packages: [{ env_fp: validEfp }] }), extBody: `${extNow}\n`, check: (out) => { assert.match(out, /reason=invalid_prev_reach:unverified:False/); assert.match(out, /^ARGS=$/m); } },
      { name: "empty-packages", reachBody: JSON.stringify({ format: "reach-snap-v1", verified: true, packages: [] }), extBody: `${extNow}\n`, check: (out) => { assert.match(out, /reason=invalid_prev_reach:empty_packages/); assert.match(out, /^ARGS=$/m); } },
      { name: "upper-env-fp", reachBody: JSON.stringify({ format: "reach-snap-v1", verified: true, packages: [{ env_fp: "D".repeat(64) }] }), extBody: `${extNow}\n`, check: (out) => { assert.match(out, /reason=invalid_prev_reach:bad_env_fp/); assert.match(out, /^ARGS=$/m); } },
      { name: "short-env-fp", reachBody: JSON.stringify({ format: "reach-snap-v1", verified: true, packages: [{ env_fp: "d".repeat(63) }] }), extBody: `${extNow}\n`, check: (out) => { assert.match(out, /reason=invalid_prev_reach:bad_env_fp/); assert.match(out, /^ARGS=$/m); } },
      {
        name: "valid",
        reachBody: validSnap,
        extBody: `${extNow}\n`,
        prevKey: "pion-station-reach-station-host-macos-darwin-arm64-v2-prev-1-1",
        check: (out, rp) => {
          assert.match(out, /reach mode: incremental \(station-host-macos, prev=pion-station-reach-station-host-macos-darwin-arm64-v2-prev-1-1\)/);
          assert.ok(out.includes(`ARGS=--affected-from ${rp}`), out);
        },
      },
    ];
    const argv: string[] = [];
    const rps = new Map<string, string>();
    for (const c of cases) {
      const dir = join(selTmp, c.name);
      mkdirSync(dir, { recursive: true });
      const rp = join(dir, "reach.json");
      const ep = join(dir, "ext.sha256");
      if (c.reachBody !== null) writeFileSync(rp, c.reachBody);
      if (c.extBody !== null) writeFileSync(ep, c.extBody);
      rps.set(c.name, rp);
      argv.push(c.name, rp, ep, extNow, c.prevKey ?? "snap-1");
    }
    const res = spawnSync(
      "bash",
      [
        "-c",
        `set -euo pipefail\n${helperMatch[1]}\nwhile [ "$#" -ge 5 ]; do\n  _n=$1; _rp=$2; _ep=$3; _ext=$4; _k=$5; shift 5\n  reach_args=()\n  printf '__PROBE_START__:%s\\n' "$_n"\n  set +e\n  select_reach_args "station-host-macos" "$_rp" "$_ep" "$_ext" "$_k"\n  _rc=$?\n  set -e\n  printf 'ARGS=%s\\n' "\${reach_args[*]-}"\n  printf '__PROBE_END__:%s:%s\\n' "$_n" "$_rc"\ndone`,
        "--",
        ...argv,
      ],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    const outputs = new Map<string, { out: string; rc: number }>();
    for (const m of res.stdout.matchAll(/^__PROBE_START__:([^\n]+)\n([\s\S]*?)^__PROBE_END__:\1:(\d+)$/gm)) {
      outputs.set(m[1]!, { out: m[2]!, rc: Number(m[3]!) });
    }
    assert.equal(outputs.size, cases.length, `expected ${cases.length} probe results, got ${outputs.size}`);
    for (const c of cases) {
      const got = outputs.get(c.name);
      assert.ok(got, `${c.name}: missing probe output`);
      assert.equal(got.rc, 0, `${c.name}: ${res.stderr}`);
      c.check(got.out, rps.get(c.name)!);
    }
  } finally {
    rmSync(selTmp, { recursive: true, force: true });
  }

  // Every c_sources entry and transitive local #include "..." header in pion/station-host/**/pion.toml must be covered
  // by macos-pion-cache.yml on.push.paths so reach.json env_fp changes always trigger a main re-warm.
  const pathsMatch = /^    paths:\n((?:      - .+\n)+)/m.exec(warmer);
  assert.ok(pathsMatch, "macos-pion-cache.yml push.paths present");
  const pushPaths = pathsMatch[1]!.split("\n").map((l) => l.trim().replace(/^-\s*/, "").replace(/^['"]|['"]$/g, "")).filter(Boolean);
  const pathCovers = (rel: string) => pushPaths.some((p) => {
    if (p.endsWith("/**")) {
      const prefix = p.slice(0, -3);
      return rel === prefix || rel.startsWith(`${prefix}/`);
    }
    return rel === p;
  });
  const walkTomls = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((ent) => {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) return walkTomls(full);
    return ent.name === "pion.toml" ? [full] : [];
  });
  const missingCachePaths: string[] = [];
  for (const tomlPath of walkTomls(join(root, "pion/station-host"))) {
    const txt = readFileSync(tomlPath, "utf8");
    const pkgDir = dirname(tomlPath);
    for (const arrMatch of txt.matchAll(/^\s*c_sources\s*=\s*\[([\s\S]*?)\]/gm)) {
      for (const sMatch of arrMatch[1]!.matchAll(/"([^"]+)"/g)) {
        const entry = resolve(pkgDir, sMatch[1]!);
        const stack = [entry];
        const seen = new Set<string>();
        while (stack.length > 0) {
          const cur = stack.pop()!;
          if (seen.has(cur) || !existsSync(cur)) continue;
          seen.add(cur);
          const rel = relative(root, cur).replaceAll("\\", "/");
          if (!pathCovers(rel) && !missingCachePaths.includes(rel)) missingCachePaths.push(rel);
          const ctxt = readFileSync(cur, "utf8");
          for (const inc of ctxt.matchAll(/^\s*#\s*include\s+"([^"]+)"/gm)) {
            const cand = resolve(dirname(cur), inc[1]!);
            if (cand.startsWith(`${root}/`) && existsSync(cand)) stack.push(cand);
          }
        }
      }
    }
  }
  assert.deepEqual(missingCachePaths.sort(), [], "macos-pion-cache.yml on.push.paths must cover all station-host c_sources and local headers");

  const out = plan(".github/workflows/macos-pion-cache.yml");
  assert.equal(out.station_tests, "false");
  assert.equal(out.launcher_windows, "false");
  assert.equal(out.station_host_macos, "false");
  assert.equal(out.check_mac, "false");
});

test("plan.sh tiers bundle, skips noop check-base/check-linux with inline guards, and excludes Pion tests from beta releases", async () => {
  const batch = planBatch("merge_group");
  const { checkPlan, verify } = batch.group();


  // 1. bundle skips pure Pion changes and defers non-cloud/deploy.sh changes to merge_group on pull_request.
  for (const p of ["pion/app/packages/sfapp/src/app.pion", "pion/ui/packages/sf_widgets/src/btn.pion", "AGENTS.md"]) {
    checkPlan([p], {}, (flags) => assert.equal(flags.bundle, "false", `merge_group bundle false for ${p}`));
    checkPlan([p], { GITHUB_EVENT_NAME: "pull_request" }, (flags) => assert.equal(flags.bundle, "false", `PR bundle false for ${p}`));
  }
  for (const p of ["web/src/app.ts", "client/i18n/catalog/en/ui.json", "docs/releases/0.1.0.md", "website/index.html", "package.json"]) {
    checkPlan([p], {}, (flags) => assert.equal(flags.bundle, "true", `merge_group bundle true for ${p}`));
    checkPlan([p], { GITHUB_EVENT_NAME: "pull_request" }, (flags) => assert.equal(flags.bundle, "false", `PR bundle deferred for ${p}`));
  }
  for (const p of ["cloud/src/index.ts", "cloud/deploy.py", ".github/deploy.sh"]) {
    checkPlan([p], {}, (flags) => assert.equal(flags.bundle, "true", `merge_group bundle true for ${p}`));
    checkPlan([p], { GITHUB_EVENT_NAME: "pull_request" }, (flags) => assert.equal(flags.bundle, "true", `PR bundle kept for ${p}`));
  }

  // 3. check_base and check_linux skip only for proven-safe whitelisted paths, with conservative exclusions.
  const safeSkipPaths = [
    "AGENTS.md",
    "pion/app/AGENTS.md",
    "pion/app/packages/sfapp/src/app.pion",
    "pion/app/packages/settings/src/usage_real.pion",
    "pion/app/packages/sfrealsize/src/foo.pion",
    "pion/app/packages/sfbase/src/topic_policy_gen.pion",
    "pion/app/packages/sfbase/src/topic_policy_parity_test.pion",
    "pion/ui/packages/sf_widgets/src/btn.pion",
    "pion/ui/packages/sf_assets_data/src/math_glyphs.pion",
    "pion/client-core/packages/sync/src/row_cache.pion",
    "pion/client-core/packages/passwords/src/vault.pion",
    "pion/client-core/packages/passwords/pion.toml",
    "pion/client-core/packages/views/src/card_shown_parity_test.pion",
    "pion/client-core/packages/sync/src/plugins_parity_test.pion",
    "pion/client-core/packages/protocol/src/topic_policy_parity_test.pion",
    "pion/client-core/packages/sql_native/pion.toml",
    "pion/app/packages/sfapp/pion.toml",
    "pion/ui/packages/sf_widgets/pion.toml",
    "pion/base/packages/sql/pion.toml",
    "pion/base/packages/sql/src/db.pion",
    "pion/app/pion.toml",
    "pion/app/pion.lock",
    "pion/ui/pion.toml",
    "pion/ui/pion.lock",
    "pion/fullstack/pion.toml",
    "pion/fullstack/pion.lock",
    "pion/client-core/pion.toml",
    "pion/client-core/pion.lock",
    "pion/base/pion.lock",
    "pion/app/packages/stillfail_host/native/foo.c",
    "pion/ui/packages/sf_widgets/native/bar.h",
    "pion/app/packages/stillfail_host/native/baz.m",
    "pion/client-core/packages/sql_native/native/sql_native_os.c",
    "pion/app/scripts/ci_plan_pion_ui.py",
    "pion/app/scripts/test_ci_plan_pion_ui.py",
    "pion/app/scripts/mac-app.sh",
    "pion/app/scripts/mac-dmg-layout.py",
    "pion/app/scripts/test-stillfail-web.mjs",
    "pion/app/scripts/trace.mjs",
    "pion/app/scripts/trace_test.mjs",
    "pion/app/scripts/gen-carried.mjs",
    "pion/app/scripts/cold-start-web.mjs",
    "pion/app/scripts/memory-idb.mjs",
    "pion/station/scripts/ci_plan_pion_station.py",
    "pion/station/scripts/test_ci_plan_pion_station.py",
    "pion/station/packages/sql_db/src/sql_db_test.pion",
    "pion/rules/packages/lock/src/lock_test.pion",
    "pion/sched/packages/sched_core/src/decide_test.pion",
    "pion/plugin_sdk/packages/plugin_proto/src/wire_test.pion",
    "pion/plugin_registry/packages/plugin_registry/src/approval_test.pion",
    "pion/client-core/test/core-alloc-budget.txt",
    "pion/client-core/test/scale-rpc-support.mjs",
    "pion/client-core/test/pion-scale-known.mjs",
    ".github/workflows/pion-ui.yml",
    ".github/workflows/pion-station.yml",
    ".github/workflows/pion-station-main.yml",
    ".github/workflows/mq-cancel-stale.yml",
    ".github/workflows/preview.yml",
    ".github/workflows/beta-station.yml",
    "docs/development.md",
    "docs/releases/0.1.0.md",
    "README.md",
  ];
  for (const p of safeSkipPaths) {
    checkPlan([p], { GITHUB_EVENT_NAME: "pull_request" }, (pr) => {
      assert.equal(pr.check_base, "false", `PR check_base false for ${p}`);
      assert.equal(pr.check_linux, "false", `PR check_linux false for ${p}`);
    });
    checkPlan([p], {}, (mq) => {
      assert.equal(mq.check_base, "false", `merge_group check_base false for ${p}`);
      assert.equal(mq.check_linux, "false", `merge_group check_linux false for ${p}`);
    });
  }
  const conservativePaths = [
    "pion/client-core/test/core-alloc-budget.txt",
    "pion/client-core/test/scale-rpc-support.mjs",
    "pion/client-core/packages/sql_native/native/sql_native_os.c",
    "pion/station/scripts/ci_plan_pion_station.py",
    "pion/station/packages/sql_db/src/sql_db_test.pion",
    "pion/rules/packages/lock/src/lock.pion",
    "pion/station/packages/sql_db/src/sql_db.pion",
    ".github/workflows/pion-ui.yml",
    ".github/workflows/pion-station.yml",
    ".github/workflows/pion-station-main.yml",
    ".github/workflows/mq-cancel-stale.yml",
    ".github/workflows/preview.yml",
    ".github/workflows/beta-station.yml",
  ];
  for (const p of conservativePaths) {
    checkPlan([p], { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "schedule" }, (onMain) => {
      assert.equal(onMain.check_base, "true", `main check_base true for ${p}`);
      assert.equal(onMain.check_linux, "true", `main check_linux true for ${p}`);
    });
    checkPlan([p], { GITHUB_EVENT_NAME: "workflow_dispatch" }, (onDispatch) => {
      assert.equal(onDispatch.check_base, "true", `workflow_dispatch check_base true for ${p}`);
      assert.equal(onDispatch.check_linux, "true", `workflow_dispatch check_linux true for ${p}`);
    });
    checkPlan([p], { range: "all", GITHUB_EVENT_NAME: "pull_request" }, (onAll) => {
      assert.equal(onAll.check_base, "true", `range=all check_base true for ${p}`);
      assert.equal(onAll.check_linux, "true", `range=all check_linux true for ${p}`);
    });
  }
  {
    checkPlan(["pion/station-host/host_sessions/src/foo_test.pion"], { GITHUB_EVENT_NAME: "pull_request" }, (hostTest) => {
      assert.equal(hostTest.check_base, "false");
      assert.equal(hostTest.check_linux, "false");
    });
    checkPlan(["pion/station-host/host_upkeep/native/command_win_test.c"], { GITHUB_EVENT_NAME: "pull_request" }, (hostCTest) => {
      assert.equal(hostCTest.check_base, "false");
      assert.equal(hostCTest.check_linux, "false");
    });
    checkPlan(["pion/station-main/packages/station_sys/native/station_sys_test.c"], { GITHUB_EVENT_NAME: "pull_request" }, (mainCTest) => {
      assert.equal(mainCTest.check_base, "false");
      assert.equal(mainCTest.check_linux, "true");
    });
    checkPlan(["pion/station-host/host_sessions/src/foo.pion"], { GITHUB_EVENT_NAME: "pull_request" }, (hostSrc) => {
      assert.equal(hostSrc.check_base, "true");
      assert.equal(hostSrc.check_linux, "false");
    });
    checkPlan(["pion/station-main/packages/station_cli/src/cli.pion"], { GITHUB_EVENT_NAME: "pull_request" }, (mainSrc) => {
      assert.equal(mainSrc.check_base, "true");
      assert.equal(mainSrc.check_linux, "false");
    });
    for (const p of [
      "pion/station/packages/sql_db/src/sql_db.pion",
      "pion/rules/packages/lock/src/lock.pion",
      "pion/sched/packages/sched_core/src/decide.pion",
      "pion/plugin_sdk/packages/plugin_proto/src/wire.pion",
      "pion/plugin_registry/packages/plugin_registry/src/registry.pion",
    ]) {
      checkPlan([p], { GITHUB_EVENT_NAME: "pull_request" }, (pr) => {
        assert.equal(pr.check_base, "true", `PR check_base true for ${p}`);
        assert.equal(pr.check_linux, "false", `PR check_linux false for ${p}`);
      });
      checkPlan([p], {}, (mq) => {
        assert.equal(mq.check_base, "true", `merge_group check_base true for ${p}`);
        assert.equal(mq.check_linux, "false", `merge_group check_linux false for ${p}`);
      });
    }
    for (const p of [
      "pion/station/scripts/ci_plan_pion_station.py",
      "pion/station/scripts/test_ci_plan_pion_station.py",
    ]) {
      checkPlan([p], { GITHUB_EVENT_NAME: "pull_request" }, (pr) => {
        assert.equal(pr.station_tests, "false", `PR station_tests false for ${p}`);
        assert.equal(pr.check_base, "false", `PR check_base false for ${p}`);
        assert.equal(pr.check_linux, "false", `PR check_linux false for ${p}`);
      });
      checkPlan([p], {}, (mq) => {
        assert.equal(mq.station_tests, "false", `merge_group station_tests false for ${p}`);
        assert.equal(mq.check_base, "false", `merge_group check_base false for ${p}`);
        assert.equal(mq.check_linux, "false", `merge_group check_linux false for ${p}`);
      });
    }
    checkPlan(["pion/station-main/scripts/ci_plan_pion_station_main.py"], { GITHUB_EVENT_NAME: "pull_request" }, (mainPlan) => {
      assert.equal(mainPlan.check_base, "false");
      assert.equal(mainPlan.check_linux, "false");
    });
    checkPlan(["pion/station-main/scripts/ci_plan_pion_station_main.py"], {}, (mainPlanQueue) => {
      assert.equal(mainPlanQueue.station_host_macos, "false");
      assert.equal(mainPlanQueue.station_host_sessions, "false");
    });
    for (const wf of [
      ".github/workflows/mq-cancel-stale.yml",
      ".github/workflows/pion-station-main.yml",
      ".github/workflows/pion-plugin-sdk.yml",
      ".github/workflows/stable.yml",
    ]) {
      checkPlan([wf], {}, (wfQueue) => {
        assert.equal(wfQueue.station_tests, "false", `${wf} skips station_tests`);
        assert.equal(wfQueue.launcher_windows, "false", `${wf} skips launcher_windows`);
        assert.equal(wfQueue.win_installer_test, "false", `${wf} skips win_installer_test`);
        assert.equal(wfQueue.check_mac, "false", `${wf} skips check_mac`);
        assert.equal(wfQueue.station_host_macos, "false", `${wf} skips station_host_macos`);
        assert.equal(wfQueue.station_host_sessions, "false", `${wf} skips station_host_sessions`);
      });
    }
  }
  // Counterexamples that must keep check_base and/or check_linux enabled.
  for (const p of [
    "pion/base/packages/base_codec/src/codec.pion",
    "pion/base/packages/base_codec/pion.toml",
    "pion/base/packages/wire/src/wire.pion",
    "pion/base/packages/wire/pion.toml",
    "pion/station-main/packages/station_cli/src/release_keys.pion",
    "pion/client-core/test/chat-counts-scale.ts",
    "cloud/package.json",
    "cloud/pnpm-lock.yaml",
    "cloud/README.md",
    "web/README.md",
    "client/README.md",
  ]) {
    checkPlan([p], { GITHUB_EVENT_NAME: "pull_request" }, (out) => {
      assert.equal(out.check_base, "true", `check_base must stay true for ${p}`);
      assert.equal(out.check_linux, "true", `check_linux must stay true for ${p}`);
    });
  }
  // Empirically verified zero-prep pure_safe / base_safe / linux_safe additions and exclusions.
  for (const p of [
    "pion/base/README.md",
    "pion/client-core/README.md",
    "scripts/mq-cancel-stale.py",
    "scripts/test-mq-cancel-stale.py",
    "pion/client-core/scripts/maint-sql.mjs",
    "pion/client-core/scripts/core-perf-bench.mjs",
    "pion/client-core/scripts/write-classes.json",
    "pion/client-core/scripts/build-e2e-stdio.sh",
  ]) {
    for (const ev of ["pull_request", "merge_group"]) {
      checkPlan([p], { GITHUB_EVENT_NAME: ev }, (out) => {
        assert.equal(out.check_base, "false", `${ev} check_base false for ${p}`);
        assert.equal(out.check_linux, "false", `${ev} check_linux false for ${p}`);
      });
    }
  }
  // Pion tests/ paths keep check_base false but must run check_linux because check.sh test-sleeps needs root deps.
  for (const p of [
    "pion/app/tests/replay/sample.trace",
    "pion/station-host/tests/steady/README.md",
    "pion/station-host/tests/e2e/all-runtimes-handover.test.ts",
    "pion/station-host/tests/steady/handover.test.ts",
  ]) {
    for (const ev of ["pull_request", "merge_group"]) {
      checkPlan([p], { GITHUB_EVENT_NAME: ev }, (out) => {
        assert.equal(out.check_base, "false", `${ev} check_base false for ${p}`);
        assert.equal(out.check_linux, "true", `${ev} check_linux must stay true (test-sleeps needs root deps) for ${p}`);
      });
    }
  }
  // Nested pion/*/tests/ (such as read_lane_routes_gen.pion) alone or mixed with host src must run check_linux,
  // while pure host src/ stays check_linux=false.
  for (const ev of ["pull_request", "merge_group"]) {
    checkPlan(["pion/station-host/host_sessions/src/codex.pion"], { GITHUB_EVENT_NAME: ev }, (pureHostSrc) => {
      assert.equal(pureHostSrc.check_linux, "false", `${ev} pure host_sessions/src stays check_linux=false`);
    });
    checkPlan(["pion/station-host/host_connects/tests/src/read_lane_routes_gen.pion"], { GITHUB_EVENT_NAME: ev }, (nestedTestOnly) => {
      assert.equal(nestedTestOnly.check_linux, "true", `${ev} nested host_connects/tests must run check_linux`);
    });
    checkPlan(["pion/station-host/host_sessions/src/codex.pion", "pion/station-host/host_connects/tests/src/read_lane_routes_gen.pion"], { GITHUB_EVENT_NAME: ev }, (mixedHostAndNestedTest) => {
      assert.equal(mixedHostAndNestedTest.check_linux, "true", `${ev} host src + nested host_connects/tests must run check_linux`);
    });
  }
  for (const p of [
    "pion/base/pion.toml",
    "pion/station-host/host_main/native/lifecycle.c",
    "pion/station-host/host_connects/native/connects_net.c",
  ]) {
    for (const ev of ["pull_request", "merge_group"]) {
      checkPlan([p], { GITHUB_EVENT_NAME: ev }, (out) => {
        assert.equal(out.check_base, "true", `${ev} check_base must stay true (G3) for ${p}`);
        assert.equal(out.check_base_g3, "true", `${ev} check_base_g3 must stay true for ${p}`);
        assert.equal(out.check_linux, "false", `${ev} check_linux false for ${p}`);
      });
    }
  }
  for (const p of [
    "station/test/runner.test.ts",
    "station/test/setup-env.mjs",
    "station/test/run-files.mjs",
    "station/test/pion-station-hygiene.test.ts",
    "station/test/sessions-host-ops.json",
  ]) {
    for (const ev of ["pull_request", "merge_group"]) {
      checkPlan([p], { GITHUB_EVENT_NAME: ev }, (out) => {
        assert.equal(out.check_base, "true", `${ev} check_base must stay true (station typecheck) for ${p}`);
        assert.equal(out.check_linux, "true", `${ev} check_linux must stay true (test-sleeps needs root deps) for ${p}`);
      });
    }
  }
  for (const p of [
    "pion/tui/pion.toml",
    "pion/tui/pion.lock",
    "pion/tui/packages/monoid_app/pion.toml",
    "pion/tui/README.md",
    "pion/client-core/scripts/gen-pc-scale-fixture.mjs",
  ]) {
    for (const ev of ["pull_request", "merge_group"]) {
      checkPlan([p], { GITHUB_EVENT_NAME: ev }, (out) => {
        assert.equal(out.check_base, "false", `${ev} check_base false for ${p}`);
        assert.equal(out.check_linux, "true", `${ev} check_linux must stay true (needs prep/node_modules) for ${p}`);
      });
    }
  }
  // Mixed safe + unsafe paths, main push, workflow_dispatch, and range=all stay conservative.
  {
    checkPlan(["pion/app/packages/sfapp/src/app.pion", "cloud/src/index.ts"], { GITHUB_EVENT_NAME: "pull_request" }, (mixed) => {
      assert.equal(mixed.check_base, "true");
      assert.equal(mixed.check_linux, "true");
    });
    checkPlan(["pion/app/packages/sfapp/src/app.pion"], { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "schedule" }, (onMain) => {
      assert.equal(onMain.check_base, "true");
      assert.equal(onMain.check_linux, "true");
    });
    checkPlan(["pion/app/packages/sfapp/src/app.pion"], { GITHUB_EVENT_NAME: "workflow_dispatch" }, (onDispatch) => {
      assert.equal(onDispatch.check_base, "true");
      assert.equal(onDispatch.check_linux, "true");
    });
    checkPlan(["pion/app/packages/sfapp/src/app.pion"], { range: "all", GITHUB_EVENT_NAME: "pull_request" }, (onAll) => {
      assert.equal(onAll.check_base, "true");
      assert.equal(onAll.check_linux, "true");
    });
  }

  // 4. web-beta / android_beta / mac_beta / win_beta exclude Pion unit tests, CI plan scripts, and READMEs, but keep toolchains and real sources/scripts.
  for (const p of [
    "pion/app/packages/sfapp/src/app_test.pion",
    "pion/ui/packages/sf_widgets/src/btn_test.pion",
    "pion/client-core/packages/store/src/store_test.c",
    "pion/app/scripts/ci_plan_pion_ui.py",
    "pion/app/scripts/test_ci_plan_pion_ui.py",
    "pion/app/packages/sfapp/README.md",
  ]) {
    checkPlan([p], { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "schedule" }, (out) => {
      assert.ok(!out.parts!.split(" ").includes("web-beta"), `web-beta skipped for ${p}`);
      assert.equal(out.android_beta, "false", `android_beta skipped for ${p}`);
      assert.equal(out.mac_beta, "false", `mac_beta skipped for ${p}`);
      assert.equal(out.win_beta, "false", `win_beta skipped for ${p}`);
    });
  }
  for (const p of ["pion/app/packages/sfapp/src/app.pion", "pion/app/TOOLCHAIN", "pion/app/TOOLCHAIN_SEED"]) {
    checkPlan([p], { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "schedule" }, (out) => {
      assert.ok(out.parts!.split(" ").includes("web-beta"), `web-beta enabled for ${p}`);
      assert.equal(out.android_beta, "true", `android_beta enabled for ${p}`);
      assert.equal(out.mac_beta, "true", `mac_beta enabled for ${p}`);
      assert.equal(out.win_beta, "true", `win_beta enabled for ${p}`);
    });
  }
  checkPlan(["pion/app/scripts/android-pion.sh"], { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "schedule" }, (flags) => assert.equal(flags.android_beta, "true"));
  for (const path of ["pion/station/TOOLCHAIN", "pion/station/scripts/ensure-pionc.sh"]) {
    checkPlan([path], { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "schedule" }, (stationTc) => {
      assert.equal(stationTc.mac_beta, "true");
      assert.equal(stationTc.mac_updater, "true");
      assert.equal(stationTc.win_beta, "true");
    });
  }

  // 5. i18n precision for station/station_tests/api.
  for (const p of [
    "client/i18n/catalog/en/web-pages.json",
    "client/i18n/catalog/zh/web-main.json",
    "client/i18n/catalog/ja/web-login.json",
    "client/i18n/catalog/en/desktop.json",
    "client/i18n/catalog/ko/android-misc.json",
    "client/i18n/catalog/zh-TW/core-views.json",
  ]) {
    checkPlan([p], {}, (mq) => {
      assert.equal(mq.station_tests, "false", `station_tests false for ${p}`);
      assert.equal(mq.station, "false", `station false for ${p}`);
      assert.equal(mq.api, "false", `api false for ${p}`);
      assert.equal(mq.bundle, "true", `merge_group bundle true for ${p}`);
    });
  }
  for (const p of [
    "client/i18n/catalog/en/station.json",
    "client/i18n/catalog/zh/station.refused.json",
    "client/i18n/brand.ts",
    "client/i18n/notice-code.ts",
    "client/i18n/notice-codes.json",
    "client/i18n/notice-edit-vectors.json",
  ]) {
    checkPlan([p], {}, (mq) => {
      assert.equal(mq.station_tests, "true", `merge_group station_tests true for ${p}`);
      assert.equal(mq.station, "true", `merge_group station true for ${p}`);
    });
    checkPlan([p], { GITHUB_EVENT_NAME: "pull_request" }, (pr) => {
      assert.equal(pr.station_tests, "false", `PR station_tests deferred for ${p}`);
      assert.equal(pr.station, "true", `PR station true for ${p}`);
    });
  }
  for (const p of [
    "client/i18n/catalog/en/common.json",
    "client/i18n/catalog/zh/cloud.json",
    "client/i18n/brand.ts",
  ]) {
    checkPlan([p], { GITHUB_EVENT_NAME: "pull_request" }, (pr) => {
      assert.equal(pr.api, "true", `api true for ${p}`);
    });
  }
  for (const p of [
    "client/i18n/catalog/en/common.json",
    "client/i18n/catalog/zh/cloud.json",
  ]) {
    checkPlan([p], { GITHUB_EVENT_NAME: "pull_request" }, (pr) => {
      assert.equal(pr.station_tests, "false", `station_tests false for ${p}`);
      assert.equal(pr.station, "false", `station false for ${p}`);
    });
  }

  // 6. win_installer_test exact transitive closure and pion_scale test/doc exclusions.
  for (const p of [
    "cloud/package.json",
    "cloud/test/install-windows.test.ts",
    "cloud/src/install-windows.ts",
    "cloud/src/i18n.ts",
    "cloud/src/here.ts",
    "client/i18n/brand.ts",
    "client/i18n/catalog/en/common.json",
    "client/i18n/catalog/zh/cloud.json",
    "bin/stillfail.ps1",
    ".node-version",
    "scripts/plan.sh",
    ".github/workflows/pipeline.yml",
  ]) {
    checkPlan([p], {}, (flags) => assert.equal(flags.win_installer_test, "true", `merge_group win_installer_test true for ${p}`));
    checkPlan([p], { GITHUB_EVENT_NAME: "pull_request" }, (flags) => assert.equal(flags.win_installer_test, "false", `PR win_installer_test false for ${p}`));
  }
  for (const p of [
    "station/src/cli.ts",
    "station/src/sessions/hub.ts",
    "bin/stillfail",
    "client/i18n/catalog/en/station.json",
    "client/i18n/catalog/en/web-pages.json",
    "cloud/src/api.ts",
    ".github/workflows/mq-cancel-stale.yml",
  ]) {
    checkPlan([p], {}, (flags) => assert.equal(flags.win_installer_test, "false", `merge_group win_installer_test false for ${p}`));
  }

  for (const p of [
    "pion/client-core/packages/sync/src/row_cache_test.pion",
    "pion/client-core/packages/views/src/list_wbtest_test.pion",
    "pion/base/packages/sql/src/db_test.pion",
    "pion/rules/packages/lock/README.md",
    "pion/sched/packages/sched_core/AGENTS.md",
    "pion/plugin_sdk/packages/plugin_proto/src/proto_test.pion",
    "pion/plugin_registry/packages/plugin_registry/CLAUDE.md",
    "pion/station/packages/sqlite_ffi/src/sqlite_test.pion",
  ]) {
    checkPlan([p], {}, (flags) => assert.equal(flags.pion_scale, "false", `pion_scale false for ${p}`));
  }
  for (const p of [
    "pion/client-core/test/pion-scale-gate.mjs",
    "pion/client-core/scripts/maint-sql.mjs",
    "pion/client-core/scripts/pion-scale-corpus-gen.mjs",
    "web/src/core/wasm-sql.ts",
    "scripts/scale-gate.ts",
  ]) {
    checkPlan([p], {}, (flags) => assert.equal(flags.pion_scale, "true", `merge_group pion_scale true for direct path ${p}`));
    checkPlan([p], { GITHUB_EVENT_NAME: "pull_request" }, (flags) => assert.equal(flags.pion_scale, "true", `PR pion_scale true for direct path ${p}`));
  }
  for (const p of [
    "pion/client-core/packages/sync/src/row_cache.pion",
    "pion/client-core/pion.toml",
    "pion/client-core/pion.lock",
    "pion/base/packages/sql/src/db.pion",
    "pion/rules/packages/lock/src/lock.pion",
    "pion/sched/packages/sched_core/src/decide.pion",
    "pion/plugin_sdk/packages/plugin_proto/src/proto.pion",
    "pion/plugin_registry/packages/plugin_registry/src/registry.pion",
    "pion/station/packages/sqlite_ffi/src/sqlite.pion",
  ]) {
    checkPlan([p], {}, (flags) => assert.equal(flags.pion_scale, "true", `merge_group pion_scale true for indirect path ${p}`));
    checkPlan([p], { GITHUB_EVENT_NAME: "pull_request" }, (flags) => assert.equal(flags.pion_scale, "false", `PR pion_scale deferred for indirect path ${p}`));
  }

  // pipeline.yml wiring + STILLFAIL_NO_PREP=1 guard in scripts/check.sh.
  assert.match(pipeline, /bundle: \$\{\{ steps\.plan\.outputs\.bundle \}\}/);
  assert.match(pipeline, /check_base: \$\{\{ steps\.plan\.outputs\.check_base \}\}/);
  assert.match(pipeline, /check_linux: \$\{\{ steps\.plan\.outputs\.check_linux \}\}/);
  assert.match(pipeline, /needs\.plan\.outputs\.bundle == 'true'/);
  assert.match(pipeline, /\(github\.ref != 'refs\/heads\/main' && needs\.plan\.outputs\.check_linux == 'true'\) \|\| github\.event_name == 'workflow_dispatch'/);
  assert.match(pipeline, /STILLFAIL_CHECK_PART: ts\n\s+STILLFAIL_NO_PREP: '1'/);
  const planJobSh = readFileSync(join(root, "scripts/plan-job.sh"), "utf8");
  assert.match(pipeline, /PLAN_RANGE: \$\{\{ steps\.plan\.outputs\.range \}\}\n\s+MINI1: \$\{\{ vars\.MINI1 \}\}\n\s+run: bash scripts\/plan-job\.sh/);
  assert.match(planJobSh, /source scripts\/plan-inline-guards\.sh/);
  assert.match(planJobSh, /plan_guards_finish "\$\{PLAN_RANGE:-\}"/);
  const inlineGuards = readFileSync(join(root, "scripts/plan-inline-guards.sh"), "utf8");
  assert.match(inlineGuards, /sh scripts\/check\.sh full "\$range"/);
  assert.match(inlineGuards, /sh scripts\/undone\.sh "\$base" HEAD/);
  assert.match(check, /prep\(\) \{\n  \[ -z "\$\{STILLFAIL_NO_PREP:-\}" \] \|\| \{ echo "check\.sh: STILLFAIL_NO_PREP=1 forbids prep\/wasm_pkg \(\$\*\)" >&2; exit 1; \}/);
  assert.match(check, /wasm_pkg\(\) \{\n  \[ -z "\$\{STILLFAIL_NO_PREP:-\}" \] \|\| \{ echo "check\.sh: STILLFAIL_NO_PREP=1 forbids prep\/wasm_pkg \(\$\*\)" >&2; exit 1; \}/);

  // 7. pull_request three-tier station_tests split (targeted check-station-pr for changed station/test/*.test.ts,
  // full 8-shard check-station for harness/CI changes and merge_group) + station_host_sessions tiering,
  // preserving full merge_group coverage and keeping check_base enabled for deferred paths.
  for (const p of [
    "scripts/check.sh",
    "scripts/station-slice.sh",
    "station/test/run-files.mjs",
    "station/test/setup-env.mjs",
    ".github/workflows/pipeline.yml",
  ]) {
    checkPlan([p], {}, (mq) => {
      assert.equal(mq.station_tests, "true", `merge_group station_tests true for harness/CI path ${p}`);
      assert.equal(mq.station_tests_pr, "false", `merge_group station_tests_pr false for ${p}`);
    });
    checkPlan([p], { GITHUB_EVENT_NAME: "pull_request" }, (pr) => {
      assert.equal(pr.station_tests, "true", `PR station_tests kept for harness/CI path ${p}`);
      assert.equal(pr.station_tests_pr, "false", `PR station_tests_pr false when full station_tests runs for ${p}`);
    });
  }
  {
    checkPlan(["station/src/cli.ts"], {}, (mqSrc) => {
      assert.equal(mqSrc.station_tests, "true", "merge_group station_tests true for station/src/cli.ts");
      assert.equal(mqSrc.station_tests_pr, "false", "merge_group station_tests_pr false for station/src/cli.ts");
    });
    checkPlan(["station/src/cli.ts"], { GITHUB_EVENT_NAME: "pull_request" }, (prSrc) => {
      assert.equal(prSrc.station_tests, "false", "PR station_tests deferred to merge_group for station/src/cli.ts");
      assert.equal(prSrc.station_tests_pr, "false", "PR station_tests_pr false when no station/test/*.test.ts changed");
      assert.equal(prSrc.check_base, "true", "PR check_base stays true for station/src/cli.ts");
    });

    checkPlan(["station/test/foo.test.ts"], {}, (mqTest) => {
      assert.equal(mqTest.station_tests, "true", "merge_group station_tests true for station/test/foo.test.ts");
      assert.equal(mqTest.station_tests_pr, "false", "merge_group station_tests_pr false for station/test/foo.test.ts");
    });
    checkPlan(["station/test/foo.test.ts"], { GITHUB_EVENT_NAME: "pull_request" }, (prTest) => {
      assert.equal(prTest.station_tests, "false", "PR station_tests deferred to merge_group for station/test/foo.test.ts");
      assert.equal(prTest.station_tests_pr, "true", "PR station_tests_pr true for station/test/foo.test.ts");
      assert.equal(prTest.check_base, "true", "PR check_base stays true for station/test/foo.test.ts");
      assert.equal(prTest.check_linux, "true", "PR check_linux stays true (test-sleeps needs root deps) for station/test/foo.test.ts");
    });
  }
  for (const p of [
    "shared/lock.ts",
    "pion/station/packages/sql_db/src/sql_db.pion",
    "pion/base/packages/base_codec/src/json.pion",
    "scripts/native.ts",
    "client/shell/src/net.rs",
    "client/i18n/catalog/zh/station.json",
  ]) {
    checkPlan([p], {}, (mq) => {
      assert.equal(mq.station_tests, "true", `merge_group station_tests true for indirect path ${p}`);
      assert.equal(mq.station_tests_pr, "false", `merge_group station_tests_pr false for indirect path ${p}`);
    });
    checkPlan([p], { GITHUB_EVENT_NAME: "pull_request" }, (pr) => {
      assert.equal(pr.station_tests, "false", `PR station_tests deferred for indirect path ${p}`);
      assert.equal(pr.station_tests_pr, "false", `PR station_tests_pr false for indirect path ${p}`);
    });
  }
  // Non-station .github/actions/* precision: no false-positive station/Windows/check triggers while keeping actual consumers.
  for (const ev of ["pull_request", "merge_group"]) {
    checkPlan([".github/actions/pion-ui/action.yml"], { GITHUB_EVENT_NAME: ev }, (pionUi) => {
      assert.equal(pionUi.station_tests, "false", `${ev} station_tests false for actions/pion-ui`);
      assert.equal(pionUi.station_tests_pr, "false", `${ev} station_tests_pr false for actions/pion-ui`);
      assert.equal(pionUi.launcher_windows, "false", `${ev} launcher_windows false for actions/pion-ui`);
      assert.equal(pionUi.check_base, "false", `${ev} check_base false for actions/pion-ui`);
      assert.equal(pionUi.check_linux, "false", `${ev} check_linux false for actions/pion-ui`);
      assert.equal(pionUi.pion_scale, "true", `${ev} pion_scale true for actions/pion-ui`);
      assert.equal(pionUi.side_core, "true", `${ev} side_core true for actions/pion-ui`);
      assert.equal(pionUi.tui, "true", `${ev} tui true for actions/pion-ui`);
      assert.equal(pionUi.mac_beta, "true", `${ev} mac_beta true for actions/pion-ui`);
      assert.equal(pionUi.win_beta, "true", `${ev} win_beta true for actions/pion-ui`);
      assert.equal(pionUi.release_smoke, ev === "merge_group" ? "true" : "false", `${ev} release_smoke for actions/pion-ui`);
    });

    for (const act of [".github/actions/apt/action.yml", ".github/actions/ensure-sqlite-dev/action.yml"]) {
      checkPlan([act], { GITHUB_EVENT_NAME: ev }, (out) => {
        assert.equal(out.station_tests, "false", `${ev} station_tests false for ${act}`);
        assert.equal(out.station_tests_pr, "false", `${ev} station_tests_pr false for ${act}`);
        assert.equal(out.launcher_windows, "false", `${ev} launcher_windows false for ${act}`);
        assert.equal(out.check_base, "false", `${ev} check_base false for ${act}`);
        assert.equal(out.check_linux, "false", `${ev} check_linux false for ${act}`);
      });
    }
  }

  for (const p of [
    "pion/station-host/host_sessions/src/actor.pion",
    ".github/workflows/pipeline.yml",
  ]) {
    checkPlan([p], {}, (flags) => assert.equal(flags.station_host_sessions, "true", `merge_group station_host_sessions true for direct path ${p}`));
    checkPlan([p], { GITHUB_EVENT_NAME: "pull_request" }, (flags) => assert.equal(flags.station_host_sessions, "true", `PR station_host_sessions kept for direct path ${p}`));
  }
  for (const p of [
    "station/src/main.ts",
    "pion/station-host/host_upkeep/src/copies.pion",
    "pion/station/packages/sql_db/src/sql_db.pion",
    "scripts/native.ts",
  ]) {
    checkPlan([p], {}, (flags) => assert.equal(flags.station_host_sessions, "true", `merge_group station_host_sessions true for indirect path ${p}`));
    checkPlan([p], { GITHUB_EVENT_NAME: "pull_request" }, (flags) => assert.equal(flags.station_host_sessions, "false", `PR station_host_sessions deferred for indirect path ${p}`));
  }

  for (const p of [
    "shared/lock.ts",
    "pion/station/packages/sql_db/src/sql_db.pion",
    "scripts/native.ts",
  ]) {
    checkPlan([p], { GITHUB_EVENT_NAME: "pull_request" }, (pr) => {
      assert.equal(pr.check_base, "true", `PR check_base must stay true after indirect tiering for ${p}`);
    });
  }

  // 8. Non-shipped Pion test/bench/CLI packages skip beta releases and tui while preserving shipped packages and core_gate's pion_scale.
  for (const p of [
    "pion/client-core/packages/core_gate/src/main.pion",
    "pion/client-core/packages/alloc_gate/src/main.pion",
    "pion/app/packages/sfrealsize/src/a.pion",
    "pion/app/packages/sfstorybook/src/a.pion",
    "pion/app/packages/sfreplay_flows/src/a.pion",
  ]) {
    checkPlan([p], { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "schedule" }, (onMain) => {
      assert.ok(!onMain.parts!.split(" ").includes("web-beta"), `web-beta skipped for non-shipped ${p}`);
      assert.equal(onMain.android_beta, "false", `android_beta skipped for non-shipped ${p}`);
      assert.equal(onMain.mac_beta, "false", `mac_beta skipped for non-shipped ${p}`);
      assert.equal(onMain.win_beta, "false", `win_beta skipped for non-shipped ${p}`);
      assert.equal(onMain.tui, "false", `tui skipped for non-shipped ${p}`);
    });
  }
  checkPlan(["pion/client-core/packages/core_gate/src/main.pion"], {}, (flags) => assert.equal(flags.pion_scale, "true", "merge_group pion_scale true for core_gate"));
  checkPlan(["pion/client-core/packages/core_gate/src/main.pion"], { GITHUB_EVENT_NAME: "pull_request" }, (flags) => assert.equal(
    flags.pion_scale,
    "false",
    "PR pion_scale deferred to merge_group for core_gate",
  ));
  for (const p of [
    "pion/client-core/packages/alloc_gate/src/main.pion",
    "pion/client-core/packages/live_shell_smoke/src/main.pion",
    "pion/client-core/packages/sqlite_shell/src/main.pion",
  ]) {
    checkPlan([p], {}, (flags) => assert.equal(flags.pion_scale, "false", `merge_group pion_scale false for ${p}`));
    checkPlan([p], { GITHUB_EVENT_NAME: "pull_request" }, (flags) => assert.equal(flags.pion_scale, "false", `PR pion_scale false for ${p}`));
  }
  for (const p of [
    "pion/app/packages/gallery/src/gallery.pion",
    "pion/app/packages/sfapp/src/app.pion",
    "pion/client-core/packages/views/src/format_view.pion",
  ]) {
    checkPlan([p], { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "schedule" }, (onMain) => {
      assert.ok(onMain.parts!.split(" ").includes("web-beta"), `web-beta enabled for shipped ${p}`);
      assert.equal(onMain.android_beta, "true", `android_beta enabled for shipped ${p}`);
      assert.equal(onMain.mac_beta, "true", `mac_beta enabled for shipped ${p}`);
      assert.equal(onMain.win_beta, "true", `win_beta enabled for shipped ${p}`);
    });
  }
  await batch.run();
  verify();
});

test("station_win_arm64_tests decouples station-win-arm64-tests from pion/station-host, pion/station-main, and installers", async () => {
  const batch = planBatch("merge_group");
  const { checkPlan, verify } = batch.group();


  for (const p of [
    "pion/station-host/host_sessions/src/slack_cards.pion",
    "pion/station-host/host_upkeep/src/copies.pion",
    "pion/station-main/packages/station_ops/src/foo.pion",
    "pion/station-main/packages/station_jobs/src/walk.pion",
    "cloud/src/install-windows.ts",
    "station/src/terminals/terminals.ts",
  ]) {
    checkPlan(p, {}, (out) => {
      assert.equal(out.station, "true", `merge_group station true for ${p}`);
      assert.equal(out.station_win_arm64_tests, "false", `merge_group station_win_arm64_tests false for ${p}`);
    });
  }

  for (const p of [
    "station/test/kill-groups.ts",
    "station/test/runner-windows.test.ts",
    "station/test/setup-env.mjs",
    "station/test/support/mesh/endpoint.ts",
    "pion/station-main/packages/station_jobs/src/jobs.pion",
    "pion/cli/packages/cli/src/main.pion",
    "pion/station/packages/reader_serve/src/foo.pion",
    "pion/rules/packages/usage_summary/src/usage.pion",
    "pion/rules/packages/person_match/src/person_match.pion",
    "pion/base/packages/base_codec/src/codec.pion",
  ]) {
    checkPlan(p, {}, (flags) => assert.equal(flags.station_win_arm64_tests, "true", `merge_group station_win_arm64_tests true for ${p}`));
    checkPlan(p, { GITHUB_EVENT_NAME: "pull_request" }, (flags) => assert.equal(
      flags.station_win_arm64_tests,
      "false",
      `pull_request station_win_arm64_tests false for ${p}`,
    ));
  }

  checkPlan("docs/development.md", { range: "all" }, (flags) => assert.equal(
    flags.station_win_arm64_tests,
    "true",
    "range=all enables station_win_arm64_tests",
  ));
  checkPlan("pion/station/packages/reader_serve/src/reader_serve_test.pion", {}, (flags) => assert.equal(
    flags.station_win_arm64_tests,
    "false",
    "pion-reader unit test does not trigger station_win_arm64_tests",
  ));
  assert.match(pipeline, /station_win_arm64_tests: \$\{\{ steps\.plan\.outputs\.station_win_arm64_tests \}\}/);
  assert.match(pipeline, /needs\.plan\.outputs\.station_win_arm64_tests == 'true'/);
  await batch.run();
  verify();
});

test("station/src and station/native Rust keep check-linux (timers/listeners need root deps), check-base (with plan-covers), and check-rust", async () => {
  const batch = planBatch("pull_request");
  const { checkPlan, verify } = batch.group();


  for (const p of [
    "station/src/cli.ts",
    "station/src/store/usage-cache.ts",
    "station/src/api/routes/chats.ts",
    "station/src/mesh/cred.ts",
    "station/test/support/vault/crypto.ts",
  ]) {
    for (const ev of ["pull_request", "merge_group"]) {
      checkPlan(p, { GITHUB_EVENT_NAME: ev }, (out) => {
        assert.equal(out.check_base, "true", `${ev} check_base must stay true for ${p}`);
        assert.equal(out.check_linux, "true", `${ev} check_linux must stay true (timers/listeners need root deps) for ${p}`);
      });
    }
  }

  for (const p of [
    "station/native/rescue/src/main.rs",
    "station/native/screen/src/lib.rs",
  ]) {
    for (const ev of ["pull_request", "merge_group"]) {
      checkPlan(p, { GITHUB_EVENT_NAME: ev }, (out) => {
        assert.equal(out.check_base, "true", `${ev} check_base must stay true for ${p}`);
        assert.equal(out.check_linux, "true", `${ev} check_linux must stay true (listeners needs root deps) for ${p}`);
        assert.equal(out.check_rust, "true", `${ev} check_rust must stay true for ${p}`);
      });
    }
  }

  for (const p of ["cloud/src/index.ts", "shared/lock.ts", "scripts/plan.sh"]) {
    for (const ev of ["pull_request", "merge_group"]) {
      checkPlan(p, { GITHUB_EVENT_NAME: ev }, (out) => {
        assert.equal(out.check_linux, "true", `${ev} check_linux must stay true for ${p}`);
      });
    }
  }

  assert.match(
    check,
    /if part station && \[ "\$\{plan_covers_ran:-0\}" = 0 \] && touches '\^station\/src\/' && ! \{ \[ "\$\{STILLFAIL_CHECK_LINUX_RUNS:-0\}" = 1 \] && touches "\$ts_plan_covers_paths"; \}; then\n\s+prep station deps station\n\s+step "what is deployed for each file" after station index node scripts\/plan-covers\.ts\n\s+plan_covers_ran=1/,
  );
  await batch.run();
  verify();
});

test("station_host_macos excluded pion/station/packages stay outside station-host transitive closure", async () => {
  const parseDeps = (manifestPath: string, sections: Set<string>) => {
    const out: { name: string; relPath: string | null; workspace: boolean }[] = [];
    let inSec = false;
    for (const raw of readFileSync(manifestPath, "utf8").split("\n")) {
      const line = raw.split("#", 1)[0]!.trim();
      if (line.startsWith("[")) {
        inSec = sections.has(line);
        continue;
      }
      if (!inSec || !line) continue;
      const mPath = /^([A-Za-z0-9_-]+)\s*=\s*\{[^}]*path\s*=\s*"([^"]+)"/.exec(line);
      if (mPath) {
        out.push({ name: mPath[1]!, relPath: mPath[2]!, workspace: false });
        continue;
      }
      const mWs = /^([A-Za-z0-9_-]+)\s*=\s*\{[^}]*workspace\s*=\s*true/.exec(line);
      if (mWs) {
        out.push({ name: mWs[1]!, relPath: null, workspace: true });
      }
    }
    return out;
  };

  const wsDirs = [
    "pion/station-host",
    "pion/station",
    "pion/station-main",
    "pion/rules",
    "pion/sched",
    "pion/base",
    "pion/plugin_registry",
    "pion/plugin_sdk",
    "pion/tools/codecgen",
  ].map((rel) => join(root, rel));
  const wsDepsMap = new Map<string, Map<string, string>>();
  for (const wsDir of wsDirs) {
    const m = join(wsDir, "pion.toml");
    if (!existsSync(m)) continue;
    const deps = new Map<string, string>();
    for (const d of parseDeps(m, new Set(["[workspace.dependencies]"]))) {
      if (d.relPath) deps.set(d.name, join(wsDir, d.relPath));
    }
    wsDepsMap.set(wsDir, deps);
  }
  const findWs = (dir: string) => {
    let cur = dir;
    while (cur.startsWith(root) && cur !== root) {
      if (wsDepsMap.has(cur)) return cur;
      const parent = join(cur, "..");
      if (parent === cur) break;
      cur = parent;
    }
    return null;
  };

  const hostWs = join(root, "pion/station-host");
  const hostToml = readFileSync(join(hostWs, "pion.toml"), "utf8");
  const mMem = /members\s*=\s*\[([^\]]+)\]/.exec(hostToml);
  assert.ok(mMem, "pion/station-host/pion.toml defines workspace members");
  const members = [...mMem[1]!.matchAll(/"([^"]+)"/g)].map((m) => join(hostWs, m[1]!));
  const buildTargets = [
    "pion/station-host/host_connects/tests",
    "pion/station-host/host_upkeep/tests/contract",
    "pion/station-host/tests/hub_rig",
    "pion/station-host/host_mesh/integration",
    "pion/station-host/tests/runtime",
    "pion/station-host/tests/streams",
  ].map((rel) => join(root, rel));

  const visited = new Set<string>();
  const stack = [...members, ...buildTargets];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const manifest = join(cur, "pion.toml");
    if (!existsSync(manifest)) continue;
    const ws = findWs(cur);
    const wsDeps = ws ? wsDepsMap.get(ws) : undefined;
    for (const d of parseDeps(manifest, new Set(["[dependencies]", "[dev-dependencies]"]))) {
      if (d.relPath) stack.push(join(cur, d.relPath));
      else if (d.workspace && wsDeps?.has(d.name)) stack.push(wsDeps.get(d.name)!);
    }
  }

  const planSh = readFileSync(join(root, "scripts/plan.sh"), "utf8");
  const exclMatch = /station_host_all=true/.exec(planSh);
  assert.ok(exclMatch, "plan.sh defines station_host_all");
  const batch = planBatch("merge_group");
  const { checkPlan, verify } = batch.group();
  const excludedPkgs = ["smoke"];
  for (const pkg of excludedPkgs) {
    const pkgDir = join(root, "pion/station/packages", pkg);
    assert.ok(existsSync(join(pkgDir, "pion.toml")), `excluded package ${pkg} exists`);
    assert.ok(!visited.has(pkgDir), `excluded package pion/station/packages/${pkg} entered station-host transitive closure`);
    checkPlan(`pion/station/packages/${pkg}/src/main.pion`, {}, (out) => {
      assert.equal(out.station_host_macos, "false", `${pkg} skips station_host_macos`);
      assert.equal(out.station_host_macos_unit, "false", `${pkg} skips station_host_macos_unit`);
      assert.equal(out.station_host_macos_sessions, "false", `${pkg} skips station_host_macos_sessions`);
      assert.equal(out.station_host_macos_build, "false", `${pkg} skips station_host_macos_build`);
    });
  }

  for (const pkg of ["admit", "front", "front_wire", "packed", "reader_cli", "sessions_agents"]) {
    assert.ok(visited.has(join(root, "pion/station/packages", pkg)), `${pkg} is in station-host transitive closure`);
    checkPlan(`pion/station/packages/${pkg}/src/lib.pion`, {}, (out) => {
      assert.equal(out.station_host_macos, "true", `${pkg} triggers station_host_macos`);
    });
  }
  await batch.run();
  verify();
});

test("a planned base job can take the shared parser gates without changing G3", async () => {
  const range = "a".repeat(40) + ".." + "b".repeat(40);
  const host = "pion/station-host/host_sessions/src/codex.pion";
  const nested = "pion/station-host/tests/e2e/rows-parity.test.ts";
  const inputs = ["station/src/cli.ts", "pion/launcher/tests/blackbox/tests/windows.rs", "station/test/foo.test.ts",
    host + "\n" + nested, nested, "pion/station-main/packages/station_sys/native/station_sys_test.c"];
  const events = ["pull_request", "merge_group"];
  const plans = await planMatrix(events.flatMap(GITHUB_EVENT_NAME =>
    ["", range].flatMap(r => inputs.map(changed => ({
      changed, range: r, GITHUB_REF: "refs/heads/branch", GITHUB_EVENT_NAME,
    })))));
  for (const [index, event] of events.entries()) {
    const start = index * 2 * inputs.length;
    for (const [i, path] of inputs.entries()) {
      const old = plans[start + i]!.flags;
      const flags = plans[start + inputs.length + i]!.flags;
      assert.equal(flags.check_base, old.check_base, event + " " + path);
      assert.equal(flags.check_base_g3, old.check_base_g3, event + " " + path);
      assert.equal(flags.check_linux, String(path === nested), event + " " + path);
    }
  }
});

test("pion-station-main Linux reach writers refresh incrementally with fail-closed validation and matching save paths", () => {
  const wf = readFileSync(join(root, ".github/workflows/pion-station-main.yml"), "utf8");
  const jobs = [
    {
      name: "station-host",
      stepId: "host",
      saveName: "Save station-host reach cache (main / workflow_dispatch)",
      label: "station-host",
      helperMarker: 'select_reach_args "station-host" "$reach_in" "-" "-"',
    },
    {
      name: "station-host-sessions",
      stepId: "sessions",
      saveName: "Save station-host-mesh reach cache (main / workflow_dispatch)",
      label: "host_mesh",
      helperMarker: 'select_reach_args "host_mesh" "$mesh_reach_dir/host_mesh.json" "$mesh_reach_dir/ext.sha256" "$mesh_ext_now"',
    },
    {
      name: "station-host-upkeep",
      stepId: "upkeep",
      saveName: "Save station-host-upkeep reach cache (main / workflow_dispatch)",
      label: "host_upkeep",
      helperMarker: 'select_reach_args "host_upkeep" "$upkeep_reach_dir/host_upkeep.json" "$upkeep_reach_dir/ext.sha256" "$upkeep_ext_now"',
    },
  ] as const;

  const expectedKeyIf =
    "if: (github.event_name == 'pull_request' || github.event_name == 'merge_group') || (github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch'))";
  const expectedRestoreIf =
    "if: ((github.event_name == 'pull_request' || github.event_name == 'merge_group') || (github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch'))) && steps.reach-key.outputs.prefix != ''";
  let canonicalHelper = "";

  for (const job of jobs) {
    const start = wf.indexOf(`\n  ${job.name}:\n`);
    assert.ok(start >= 0, `missing job ${job.name}`);
    const rest = wf.slice(start + 1);
    const nextJob = rest.search(/\n  [a-z0-9-]+:\n/);
    const block = nextJob < 0 ? rest : rest.slice(0, nextJob);
    const steps = block.split("\n      - ");

    const reachKeyBlk = steps.find((s) => s.includes("\n        id: reach-key\n"));
    const reachCacheBlk = steps.find((s) => s.includes("\n        id: reach-cache\n"));
    const mainStepBlk = steps.find((s) => s.includes(`\n        id: ${job.stepId}\n`));
    const saveReachBlk = steps.find((s) => s.startsWith(`name: ${job.saveName}\n`));
    assert.ok(reachKeyBlk && reachCacheBlk && mainStepBlk && saveReachBlk, `${job.name}: missing reach steps`);
    assert.ok(reachKeyBlk.includes(expectedKeyIf), `${job.name}: reach-key must run on PR/MQ and main push/dispatch`);
    assert.ok(reachCacheBlk.includes(expectedRestoreIf), `${job.name}: reach-cache must restore on PR/MQ and main push/dispatch`);

    const restorePath = reachCacheBlk.match(/^          path: (.+)$/m)?.[1]?.trim();
    const savePath = saveReachBlk.match(/^          path: (.+)$/m)?.[1]?.trim();
    assert.ok(restorePath && savePath, `${job.name}: missing restore/save path`);
    assert.equal(restorePath, savePath, `${job.name}: reach-cache restore path must match save path verbatim`);
    assert.match(mainStepBlk, /PREV_REACH_KEY: \$\{\{ steps\.reach-cache\.outputs\.cache-matched-key \}\}/, `${job.name}: PREV_REACH_KEY wired`);

    const runBody = mainStepBlk.match(/run: \|\n((?: {10}.*\n)+)/)?.[1];
    assert.ok(runBody, `${job.name}: main step run script missing`);
    const script = runBody.split("\n").map((l) => l.slice(10)).join("\n");
    const helperMatch = /(select_reach_args\(\) \{[\s\S]*?\n\})/.exec(script);
    assert.ok(helperMatch, `${job.name}: select_reach_args helper missing`);
    if (!canonicalHelper) {
      canonicalHelper = helperMatch[1]!;
    } else {
      assert.equal(helperMatch[1], canonicalHelper, `${job.name}: select_reach_args helper drifted`);
    }
    const helperUses = script.split(job.helperMarker).length - 1;
    assert.equal(helperUses, 2, `${job.name}: select_reach_args must guard both PR/MQ and main push/dispatch`);
    if (job.name === "station-host-upkeep") {
      const connectsUses = script.split('select_reach_args "host_connects" "$upkeep_reach_dir/host_connects.json" "-" "-"').length - 1;
      assert.equal(connectsUses, 2, "station-host-upkeep: host_connects must use select_reach_args in both branches");
      assert.match(
        script,
        /select_reach_args "host_upkeep"[\s\S]*?\[ "\$\{#selected_reach_args\[@\]\}" -eq 0 \] \|\| upkeep_use_aff=1/,
        "station-host-upkeep: main incremental runs must set upkeep_use_aff=1 for sibling-tree guards",
      );
    }
  }

  const selTmp = mkdtempSync(join(tmpdir(), "linux-reach-sel-"));
  try {
    const extNow = "c".repeat(64);
    const validEfp = "d".repeat(64);
    const validSnap = JSON.stringify({ format: "reach-snap-v1", verified: true, packages: [{ package: "host_main", env_fp: validEfp }] });
    const cases: { name: string; reachBody: string | null; extBody: string | null; useExt?: boolean; prevKey?: string; check: (out: string, rp: string) => void }[] = [
      { name: "missing-reach", reachBody: null, extBody: `${extNow}\n`, check: (out) => assert.match(out, /reason=missing_prev_reach[\s\S]*^ARGS=$/m) },
      { name: "missing-ext", reachBody: validSnap, extBody: null, check: (out) => assert.match(out, /reason=missing_prev_ext[\s\S]*^ARGS=$/m) },
      { name: "ext-mismatch", reachBody: validSnap, extBody: `${"e".repeat(64)}\n`, check: (out) => assert.match(out, /reason=ext_mismatch[\s\S]*^ARGS=$/m) },
      { name: "ext-extra-nl", reachBody: validSnap, extBody: `${extNow}\n\n`, check: (out) => assert.match(out, /reason=ext_mismatch[\s\S]*^ARGS=$/m) },
      { name: "ext-cr", reachBody: validSnap, extBody: `${extNow}\r\n`, check: (out) => assert.match(out, /reason=ext_mismatch[\s\S]*^ARGS=$/m) },
      { name: "bad-json", reachBody: "{bad", extBody: `${extNow}\n`, check: (out) => assert.match(out, /reason=invalid_prev_reach:invalid_json:[\s\S]*^ARGS=$/m) },
      { name: "bad-format", reachBody: JSON.stringify({ format: "x", verified: true, packages: [{ env_fp: validEfp }] }), extBody: `${extNow}\n`, check: (out) => assert.match(out, /reason=invalid_prev_reach:bad_format:[\s\S]*^ARGS=$/m) },
      { name: "unverified", reachBody: JSON.stringify({ format: "reach-snap-v1", verified: false, packages: [{ env_fp: validEfp }] }), extBody: `${extNow}\n`, check: (out) => assert.match(out, /reason=invalid_prev_reach:unverified:False[\s\S]*^ARGS=$/m) },
      { name: "empty-packages", reachBody: JSON.stringify({ format: "reach-snap-v1", verified: true, packages: [] }), extBody: `${extNow}\n`, check: (out) => assert.match(out, /reason=invalid_prev_reach:empty_packages[\s\S]*^ARGS=$/m) },
      { name: "upper-env-fp", reachBody: JSON.stringify({ format: "reach-snap-v1", verified: true, packages: [{ env_fp: "D".repeat(64) }] }), extBody: `${extNow}\n`, check: (out) => assert.match(out, /reason=invalid_prev_reach:bad_env_fp[\s\S]*^ARGS=$/m) },
      { name: "short-env-fp", reachBody: JSON.stringify({ format: "reach-snap-v1", verified: true, packages: [{ env_fp: "d".repeat(63) }] }), extBody: `${extNow}\n`, check: (out) => assert.match(out, /reason=invalid_prev_reach:bad_env_fp[\s\S]*^ARGS=$/m) },
      { name: "noext-unverified", reachBody: JSON.stringify({ format: "reach-snap-v1", verified: false, packages: [{ env_fp: validEfp }] }), extBody: null, useExt: false, check: (out) => assert.match(out, /reason=invalid_prev_reach:unverified:False[\s\S]*^ARGS=$/m) },
      {
        name: "valid-ext",
        reachBody: validSnap,
        extBody: `${extNow}\n`,
        prevKey: "snap-ext-1",
        check: (out, rp) => {
          assert.ok(out.includes("reach mode: incremental (host_test, prev=snap-ext-1)"), out);
          assert.ok(out.includes(`ARGS=--affected-from ${rp}`), out);
        },
      },
      {
        name: "valid-noext",
        reachBody: validSnap,
        extBody: null,
        useExt: false,
        prevKey: "snap-noext-1",
        check: (out, rp) => {
          assert.ok(out.includes("reach mode: incremental (host_test, prev=snap-noext-1)"), out);
          assert.ok(out.includes(`ARGS=--affected-from ${rp}`), out);
        },
      },
    ];
    const argv: string[] = [];
    const rps = new Map<string, string>();
    for (const c of cases) {
      const useExt = c.useExt ?? true;
      const dir = join(selTmp, c.name);
      mkdirSync(dir, { recursive: true });
      const rp = join(dir, "reach.json");
      const ep = useExt ? join(dir, "ext.sha256") : "-";
      if (c.reachBody !== null) writeFileSync(rp, c.reachBody);
      if (useExt && c.extBody !== null) writeFileSync(ep, c.extBody);
      rps.set(c.name, rp);
      argv.push(c.name, rp, ep, useExt ? extNow : "-", c.prevKey ?? "snap-1");
    }
    const res = spawnSync(
      "bash",
      [
        "-c",
        `set -euo pipefail\n${canonicalHelper}\nwhile [ "$#" -ge 5 ]; do\n  _n=$1; _rp=$2; _ep=$3; _ext=$4; _k=$5; shift 5\n  selected_reach_args=(stale)\n  printf '__PROBE_START__:%s\\n' "$_n"\n  set +e\n  select_reach_args "host_test" "$_rp" "$_ep" "$_ext" "$_k"\n  _rc=$?\n  set -e\n  printf 'ARGS=%s\\n' "\${selected_reach_args[*]-}"\n  printf '__PROBE_END__:%s:%s\\n' "$_n" "$_rc"\ndone`,
        "--",
        ...argv,
      ],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    const outputs = new Map<string, { out: string; rc: number }>();
    for (const m of res.stdout.matchAll(/^__PROBE_START__:([^\n]+)\n([\s\S]*?)^__PROBE_END__:\1:(\d+)$/gm)) {
      outputs.set(m[1]!, { out: m[2]!, rc: Number(m[3]!) });
    }
    assert.equal(outputs.size, cases.length, `expected ${cases.length} probe results, got ${outputs.size}`);
    for (const c of cases) {
      const got = outputs.get(c.name);
      assert.ok(got, `${c.name}: missing probe output`);
      assert.equal(got.rc, 0, `${c.name}: ${res.stderr}`);
      c.check(got.out, rps.get(c.name)!);
    }
  } finally {
    rmSync(selTmp, { recursive: true, force: true });
  }
});
