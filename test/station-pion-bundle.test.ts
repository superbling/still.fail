import assert from "node:assert/strict";
import { promisify } from "node:util";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { filesOf, inputsIn, key, readInputsOffListing, tree } from "../scripts/native.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function makeBundleSandbox(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "station-pion-bundle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = (rel: string, content = "fixture") => {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    return abs;
  };
  mkdirSync(join(root, "scripts"), { recursive: true });
  cpSync(join(repoRoot, "scripts/station-bundle.sh"), join(root, "scripts/station-bundle.sh"));
  for (const rel of [
    "bin/stillfail",
    "bin/stillfail.cmd",
    "bin/stillfail.ps1",
    ".node-version",
    "natives/stillfail-station",
    "natives/stillfail-station.exe",
    "natives/stillfail-station-w.exe",
    "natives/stillfail-runner",
    "natives/stillfail-rescue",
    "natives/stillfail-rescue.exe",
    "natives/stillfail-screen.exe",
    "natives/stillfail-screen-linux",
    "natives/agent-desktop.exe",
    "natives/ghostty-vt.dll",
    "natives/stillfail-pion",
    "natives/stillfail-pion.exe",
    "natives/stillfail-cli",
    "natives/stillfail-cli.exe",
    "natives/still.fail Helper.app/Contents/MacOS/helper",
    "natives/monoid Helper.app/Contents/MacOS/helper",
    "station/dist/colab-sandbox.mjs",
    "station/dist/browser-run.mjs",
    "station/dist/skills/example.md",
  ]) {
    file(rel);
  }
  const fakeStationPionUnix = file("natives/stillfail-station-pion", "orig-station-pion-unix");
  const fakeStationPionWin = file("natives/stillfail-station-pion.exe", "orig-station-pion-win32");
  file("natives/stillfail-updater", "orig-updater");
  file("natives/stillfail-updater.exe", "orig-updater-win32");
  file("natives/mar", "orig-mar");
  file("natives/mar.exe", "orig-mar-win32");

  // Mock `node` honoring STILLFAIL_STATION_PION for `native.ts file station-pion <target>`.
  file(
    "mock-bin/node",
    `#!/bin/sh
set -eu
if [ "$2" = files ]; then script=$1; target=$3; shift 3; for part do "$0" "$script" file "$part" "$target"; done; exit 0; fi
case "$1" in
  */native.ts)
    [ "$2" != check-win ] || exit 0
    case "$3" in
      launcher) name=stillfail-station; case "$4" in win32-*) name=stillfail-station.exe ;; esac ;;
      runner) name=stillfail-runner ;;
      rescue) name=stillfail-rescue; case "$4" in win32-*) name=stillfail-rescue.exe ;; esac ;;
      helper) name='still.fail Helper.app' ;;
      pion-reader) name=stillfail-pion; case "$4" in win32-*) name=stillfail-pion.exe ;; esac ;;
      cli) name=stillfail-cli; case "$4" in win32-*) name=stillfail-cli.exe ;; esac ;;
      updater) name=stillfail-updater; case "$4" in win32-*) name=stillfail-updater.exe ;; esac ;;
      mar) name=mar; case "$4" in win32-*) name=mar.exe ;; esac ;;
      station-pion)
        if [ -n "\${STILLFAIL_STATION_PION:-}" ]; then
          printf '%s\\n' "$STILLFAIL_STATION_PION"
          exit 0
        fi
        name=stillfail-station-pion
        case "$4" in win32-*) name=stillfail-station-pion.exe ;; esac
        ;;
      screen) name=stillfail-screen.exe ;;
      screen-linux) name=stillfail-screen-linux ;;
      agent-desktop) name=agent-desktop.exe ;;
      *) exit 1 ;;
    esac
    printf '%s/natives/%s\\n' "$BUNDLE_TEST_ROOT" "$name"
    ;;
  */installers.ts) : ;;
  *) exit 1 ;;
esac
`,
  );
  file("mock-bin/git", `#!/bin/sh
if [ "$3" = rev-list ] && [ -n "\${STILLFAIL_BUILD:-}" ]; then exit 1; fi
printf '123\\n'\n`);
  chmodSync(join(root, "mock-bin/node"), 0o755);
  chmodSync(join(root, "mock-bin/git"), 0o755);
  return { root, file, fakeStationPionUnix, fakeStationPionWin };
}

test("station-bundle.sh uses the planned build without counting commits and rejects invalid numbers", { skip: process.platform === "win32" }, (t) => {
  const { root, fakeStationPionUnix } = makeBundleSandbox(t);
  const bundle = (build?: string) => spawnSync("/bin/sh", [join(root, "scripts/station-bundle.sh"), join(root, "out"), "linux-x64"], {
    encoding: "utf8",
    env: {
      ...process.env,
      BUNDLE_TEST_ROOT: root,
      STILLFAIL_STATION_BUILT: "1",
      STILLFAIL_STATION_PION: fakeStationPionUnix,
      STILLFAIL_BUILD: build,
      PATH: `${join(root, "mock-bin")}:${process.env.PATH ?? ""}`,
    },
  });
  for (const build of [undefined, "", "456"]) {
    const result = bundle(build);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(root, "out/stillfail/BUILD"), "utf8"), `${build || "123"}\n`);
  }
  for (const build of ["0", "01", "-1", "12a"]) {
    const result = bundle(build);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /invalid STILLFAIL_BUILD/);
  }
});

test("station-bundle.sh bundles stillfail-station-pion for every platform including Windows' .exe", { skip: process.platform === "win32" }, (t) => {
  const { root, fakeStationPionUnix, fakeStationPionWin } = makeBundleSandbox(t);
  for (const platform of ["darwin-arm64", "linux-x64", "linux-arm64", "win32-x64", "win32-arm64"] as const) {
    const out = join(root, `out-${platform}`);
    const isWin = platform.startsWith("win32-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      BUNDLE_TEST_ROOT: root,
      STILLFAIL_STATION_BUILT: "1",
      STILLFAIL_STATION_PION: isWin ? fakeStationPionWin : fakeStationPionUnix,
      PATH: `${join(root, "mock-bin")}:${process.env.PATH ?? ""}`,
    };
    delete env.STILLFAIL_SIGN_STATION;
    execFileSync("/bin/sh", [join(root, "scripts/station-bundle.sh"), out, platform], { env });
    const bundled = join(out, "stillfail/station", isWin ? "stillfail-station-pion.exe" : "stillfail-station-pion");
    assert.ok(existsSync(bundled), `${platform}: expected ${bundled}`);
    assert.equal(readFileSync(bundled, "utf8"), isWin ? "orig-station-pion-win32" : "orig-station-pion-unix", `${platform}: bytes`);
    const release = join(out, "stillfail/mesh/target/release");
    assert.ok(existsSync(join(release, isWin ? "stillfail-station.exe" : "stillfail-station")), platform);
    assert.equal(existsSync(join(release, "stillfail-station-w.exe")), isWin, platform);
    const bundledRescue = join(out, "stillfail/rescue", isWin ? "stillfail-rescue.exe" : "stillfail-rescue");
    assert.ok(existsSync(bundledRescue), `${platform}: expected ${bundledRescue}`);
    const updater = join(out, "stillfail/station", isWin ? "stillfail-updater.exe" : "stillfail-updater");
    assert.equal(readFileSync(updater, "utf8"), isWin ? "orig-updater-win32" : "orig-updater", platform);
    const bundledMar = join(out, "stillfail/station/mar");
    if (isWin) {
      assert.equal(existsSync(bundledMar), false, `${platform}: unexpected ${bundledMar}`);
      assert.equal(readFileSync(`${bundledMar}.exe`, "utf8"), "orig-mar-win32", `${platform}: mar.exe bytes`);
    } else {
      assert.ok(existsSync(bundledMar), `${platform}: expected ${bundledMar}`);
      assert.equal(readFileSync(bundledMar, "utf8"), "orig-mar", `${platform}: mar bytes`);
    }
  }
});

test("station-bundle.sh signs stillfail-station-pion with fail.still.station-pion on darwin-arm64 and restores ad-hoc binary on signing failure", { skip: process.platform === "win32" }, (t) => {
  const { root, file, fakeStationPionUnix } = makeBundleSandbox(t);
  const signLog = join(root, "sign-args.txt");

  // 1. Successful signing: verify exact file + identifier pair passed to .github/sign-station.sh.
  file(
    ".github/sign-station.sh",
    `#!/bin/sh
set -eu
: > "${signLog}"
while [ $# -ge 2 ]; do
  printf '%s|%s\\n' "$1" "$2" >> "${signLog}"
  shift 2
done
`,
  );
  const outOk = join(root, "out-signed");
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    BUNDLE_TEST_ROOT: root,
    STILLFAIL_STATION_BUILT: "1",
    STILLFAIL_STATION_PION: fakeStationPionUnix,
    STILLFAIL_SIGN_STATION: "1",
    PATH: `${join(root, "mock-bin")}:${process.env.PATH ?? ""}`,
  };
  execFileSync("/bin/sh", [join(root, "scripts/station-bundle.sh"), outOk, "darwin-arm64"], { env: baseEnv });
  const pairs = readFileSync(signLog, "utf8").trim().split("\n");
  const expectedTarget = `${join(outOk, "stillfail/station/stillfail-station-pion")}|fail.still.station-pion`;
  assert.ok(pairs.includes(expectedTarget), `expected ${expectedTarget} in sign-station.sh args:\n${pairs.join("\n")}`);
  assert.ok(pairs.includes(`${join(outOk, "stillfail/station/stillfail-runner")}|fail.still.runner`));
  assert.ok(pairs.includes(`${join(outOk, "stillfail/mesh/target/release/stillfail-station")}|fail.still.station`));
  const expectedRescue = `${join(outOk, "stillfail/rescue/stillfail-rescue")}|fail.still.rescue`;
  assert.ok(pairs.includes(expectedRescue), `expected ${expectedRescue} in sign-station.sh args:\n${pairs.join("\n")}`);
  assert.ok(pairs.includes(`${join(outOk, "stillfail/station/stillfail-updater")}|fail.still.updater`));
  const expectedMar = `${join(outOk, "stillfail/station/mar")}|fail.still.mar`;
  assert.ok(pairs.includes(expectedMar), `expected ${expectedMar} in sign-station.sh args:\n${pairs.join("\n")}`);

  // 2. Failed signing after mutating the target binary: fallback branch must re-copy the original ad-hoc binary.
  file(
    ".github/sign-station.sh",
    `#!/bin/sh
set -eu
while [ $# -ge 2 ]; do
  if [ "$2" = "fail.still.station-pion" ] || [ "$2" = "fail.still.updater" ] || [ "$2" = "fail.still.mar" ]; then
    printf 'corrupted-partial-signature' > "$1"
  fi
  shift 2
done
exit 1
`,
  );
  const outFail = join(root, "out-fallback");
  execFileSync("/bin/sh", [join(root, "scripts/station-bundle.sh"), outFail, "darwin-arm64"], { env: baseEnv });
  assert.equal(
    readFileSync(join(outFail, "stillfail/station/stillfail-station-pion"), "utf8"),
    "orig-station-pion-unix",
    "signing failure fallback must restore original station-pion binary",
  );
  assert.equal(readFileSync(join(outFail, "stillfail/station/stillfail-updater"), "utf8"), "orig-updater");
  assert.equal(
    readFileSync(join(outFail, "stillfail/station/mar"), "utf8"),
    "orig-mar",
    "signing failure fallback must restore original mar binary",
  );
});

test("station-bundle.sh holds what the Helpers have alike once, in the tar too, unless they are signed later", { skip: process.platform === "win32" }, (t) => {
  const { root, file, fakeStationPionUnix } = makeBundleSandbox(t);
  const helpers = ["monoid Helper.app", "still.fail Helper.app"] as const;
  for (const app of helpers) {
    file(`natives/${app}/Contents/MacOS/agent-desktop`, "tool".repeat(5000));
    file(`natives/${app}/Contents/Info.plist`, app);
  }
  const bundled = (name: string, env: NodeJS.ProcessEnv) => {
    const out = join(root, name);
    execFileSync("/bin/sh", [join(root, "scripts/station-bundle.sh"), out, "darwin-arm64"], {
      env: {
        ...process.env, BUNDLE_TEST_ROOT: root, STILLFAIL_STATION_BUILT: "1", STILLFAIL_STATION_PION: fakeStationPionUnix,
        STILLFAIL_SIGN_STATION: "", STILLFAIL_SIGN_RECORD: "", PATH: `${join(root, "mock-bin")}:${process.env.PATH ?? ""}`, ...env,
      },
    });
    const same = (dir: string, path: string) => {
      const [a, b] = helpers.map((app) => join(dir, "stillfail/station", app, "Contents", path)) as [string, string];
      return { one: statSync(a).ino === statSync(b).ino, a: readFileSync(a, "utf8"), b: readFileSync(b, "utf8") };
    };
    return { out, same };
  };
  const { out, same } = bundled("out-shared", {});
  const tar = join(root, "station.tar");
  const unpacked = join(root, "unpacked");
  mkdirSync(unpacked);
  execFileSync("tar", ["-cf", tar, "-C", out, "stillfail"]);
  execFileSync("tar", ["-xf", tar, "-C", unpacked]);
  for (const dir of [out, unpacked]) {
    assert.deepEqual(same(dir, "MacOS/agent-desktop"), { one: true, a: "tool".repeat(5000), b: "tool".repeat(5000) });
    assert.deepEqual(same(dir, "Info.plist"), { one: false, a: helpers[0], b: helpers[1] });
  }
  assert.equal(readFileSync(tar, "latin1").split("tool".repeat(5000)).length, 2, "the tar holds it once");
  file(".github/sign-station.sh", "#!/bin/sh\n");
  const later = bundled("out-later", { STILLFAIL_SIGN_STATION: "1", STILLFAIL_SIGN_RECORD: join(root, "pairs") });
  assert.equal(later.same(later.out, "MacOS/agent-desktop").one, false);
});

// What a change is held to: the parts' keys at the commit it branched from main (`git merge-base origin/main HEAD`),
// never main's head now. Main moves on: a change there that means to change a key (#11550 keyed pion/base's manifest)
// would else fail every branch behind it for what it did not do. On main itself (HEAD is main's, or behind it) there
// is nothing to hold: each change met this in its pull request. Null where HEAD has nothing of its own beyond main.
// (git asked with none of the GIT_* a hook or worktree caller sets, so it reads the repository at cwd alone)
const ownGit = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
function keyBase(cwd: string): string | null {
  const git = (...a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8", env: ownGit() });
  const main = git("rev-parse", "--verify", "--quiet", "origin/main^{commit}");
  assert.equal(main.status, 0, "no origin/main here: fetch main's history (bash scripts/git-history.sh main)");
  const base = git("merge-base", "origin/main", "HEAD");
  assert.equal(base.status, 0, `no merge base of origin/main and HEAD here (a shallow checkout?): fetch main's history (bash scripts/git-history.sh main): ${base.stderr}`);
  const head = git("rev-parse", "HEAD").stdout.trim();
  return base.stdout.trim() === head ? null : base.stdout.trim();
}

/** A copy of `script` (native.ts's text) that keys this checkout's files, written into `dir`. */
function keying(dir: string, name: string, script: string): string {
  const patched = script.replace('const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");', `const ROOT = ${JSON.stringify(repoRoot)};`);
  assert.notEqual(patched, script, "expected ROOT's declaration in scripts/native.ts");
  const path = join(dir, name);
  writeFileSync(path, patched);
  return path;
}
const exec = promisify(execFile);
const keyBy = async (script: string, part: string, target: string) =>
  (await exec(process.execPath, [script, "key", part, target], { cwd: repoRoot })).stdout.trim();

// The station's parts, readers and shells of every target (Windows on ARM64's station parts are new targets beside
// them, the keys of those before stay theirs). station-pion is the station host on every platform, its own inputs and
// recipe; not the engine's (its sources moved to client/hermes-host/engine with the MoonBit app, its key changed once there).
// A change that means to change one of these keys says so here, by what it brings in that its base lacks (the base's
// text without it, the head's with it), and holds the key to that one difference.
const STATION = ["darwin-arm64", "linux-x64", "linux-arm64", "win32-x64"];
const KEYED: [string, string][] = [
  ["runner", "win32-arm64"],
  ["launcher", "win32-arm64"],
  ...["launcher", "mesh", "runner", "rescue", "pion-reader"].flatMap((p) => STATION.map((t): [string, string] => [p, t])),
  ["screen", "win32-x64"], ["agent-desktop", "win32-x64"], ["agent-desktop", "darwin-arm64"],
  ["shell-station", "linux-x64"], ["shell-station", "linux-arm64"], ["shell-station", "win32-x64"], ["shell-station", "win32-arm64"],
  ["shell-apple-station", "darwin-arm64"],
  ["shell", "win32-x64"], ["shell", "win32-arm64"],
  ["ghostty-vt", "win32-x64"], ["ghostty-vt", "win32-arm64"],
  ["shell-apple", "darwin-arm64"], ["shell-apple", "ios-arm64"], ["shell-apple", "ios-sim-arm64"],
];

test("existing targets' cache keys remain byte-for-byte identical to those at the change's merge base with main", async (t) => {
  const base = keyBase(repoRoot);
  if (base === null) {
    t.skip("HEAD has no commit of its own beyond main's: each change met this in its pull request");
    return;
  }
  const show = spawnSync("git", ["show", `${base}:scripts/native.ts`], { cwd: repoRoot, encoding: "utf8", env: ownGit() });
  assert.equal(show.status, 0, `scripts/native.ts at the merge base ${base}: ${show.stderr}`);
  const tmp = mkdtempSync(join(tmpdir(), "native-base-keys-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  // Apply only the shell test split to an older base. Readers embed the production shell key.
  let source = show.stdout;
  if (!source.includes('"shell-tests-win"')) {
    const exclusions = [
      ":(exclude,glob)client/shell/src/**/*tests.rs",
      ":(exclude,glob)client/shell/tests/**",
      ":(exclude,glob)client/shell/**/*.md",
    ];
    source = source.replaceAll('inputs: ["client/shell",', 'inputs: ["client/shell", ' + exclusions.map((p) => JSON.stringify(p)).join(", ") + ",")
      .replace('"stillfail_shell.dll.lib", "tests"', '"stillfail_shell.dll.lib"')
      .replace("cargo: shellTests(t)", 'cargo: ["build", "--lib", "--release", "--locked", "-p", "stillfail-shell", "--target", WIN_TRIPLE(t), "--message-format=json-render-diagnostics"]');
  }
  // Apply only the client shell profile change (`--release` -> `--profile release-client`) to an older base.
  if (!source.includes('const CLIENT_PROFILE = "release-client";')) {
    source = source
      .replace(
        'const shellWinBuild = (t: Target) => ["build", "--lib", "--release", "--locked", "-p", "stillfail-shell", "--target", WIN_TRIPLE(t), "--message-format=json-render-diagnostics"];',
        'const shellWinBuild = (t: Target) => ["build", "--lib", "--profile", "release-client", "--locked", "-p", "stillfail-shell", "--target", WIN_TRIPLE(t), "--message-format=json-render-diagnostics"];',
      )
      .replace(
        'cargo: ["build", "--lib", "--release", "--locked", "-p", "stillfail-shell", "--target", WIN_TRIPLE(t), "--message-format=json-render-diagnostics"]',
        'cargo: ["build", "--lib", "--profile", "release-client", "--locked", "-p", "stillfail-shell", "--target", WIN_TRIPLE(t), "--message-format=json-render-diagnostics"]',
      );
  }
  // Apply only the static shells' move to the client profile to an older base.
  source = source.replaceAll('"rustc", "--locked", "--release", "-p", "stillfail-shell"', '"rustc", "--locked", "--profile", CLIENT_PROFILE, "-p", "stillfail-shell"');
  // Add only the patched DHT lookup (client/Cargo.toml) to an older base's shell. Readers embed the shell key.
  if (!source.includes('"vendor/iroh-mainline-address-lookup"')) {
    source = source.replace('"client/Cargo.lock", "vendor/libadb", ...VENDORED]', '"client/Cargo.lock", "vendor/libadb", "vendor/iroh-mainline-address-lookup", ...VENDORED]');
  }
  // Give only the stations' SQLite its own flags (a page cache for each connection) on an older base. Readers embed the shell key.
  if (!source.includes("const STATION_SQLITE = ")) {
    const flags = '{ LIBSQLITE3_FLAGS: "-USQLITE_ENABLE_MEMORY_MANAGEMENT" }';
    for (const [was, now] of [
      ["recipe: (t) => ({ cargo: shellStation(t) }),", `recipe: (t) => ({ cargo: shellStation(t), c: ${flags} }),`],
      ["cargo: shellAppleStation(t), min: APPLE_MIN[t], c: appleCOldest(t) }),", `cargo: shellAppleStation(t), min: APPLE_MIN[t], c: { ...appleCOldest(t), ...${flags} } }),`],
    ] as const) {
      assert.equal(source.split(was).length, 2, `the merge base's recipe: ${was}`);
      source = source.replace(was, now);
    }
  }
  const baseScript = keying(tmp, "native-base.ts", source);
  // (the reader serves the usage summary pion/rules' usage_summary computes: where the merge base does not key it by that
  // package, its key is the base's inputs with that package added, every other input and its recipe the base's)
  const SUMMARY = [
    "pion/rules/packages/usage_summary",
    ":(exclude,glob)pion/rules/packages/usage_summary/**/*_test.pion",
    ":(exclude,glob)pion/rules/packages/usage_summary/**/AGENTS.md",
    ":(exclude,glob)pion/rules/packages/usage_summary/**/CLAUDE.md",
    ":(exclude,glob)pion/rules/packages/usage_summary/**/README.md",
  ].map((line) => `  ${JSON.stringify(line)},\n`).join("");
  const PERSON_MATCH = [
    "pion/rules/packages/person_match",
    ":(exclude,glob)pion/rules/packages/person_match/**/*_test.pion",
    ":(exclude,glob)pion/rules/packages/person_match/**/AGENTS.md",
    ":(exclude,glob)pion/rules/packages/person_match/**/CLAUDE.md",
    ":(exclude,glob)pion/rules/packages/person_match/**/README.md",
  ].map((line) => `  ${JSON.stringify(line)},\n`).join("");
  let readerSource = source;
  if (!show.stdout.includes('"pion/rules/packages/usage_summary"')) {
    const list = /const PION_READER_INPUTS = \[\n[\s\S]*?\n\];/.exec(readerSource)?.[0];
    assert.ok(list?.includes('  "pion/station/packages",\n'), "the merge base's PION_READER_INPUTS lists pion/station/packages");
    readerSource = readerSource.replace(list!, list!.replace('  "pion/station/packages",\n', '  "pion/station/packages",\n' + SUMMARY));
  }
  if (!show.stdout.includes('"pion/rules/packages/person_match"')) {
    const list = /const PION_READER_INPUTS = \[\n[\s\S]*?\n\];/.exec(readerSource)?.[0];
    const anchor = '  ":(exclude,glob)pion/rules/packages/usage_summary/**/README.md",\n';
    assert.ok(list?.includes(anchor), "the merge base's PION_READER_INPUTS lists pion/rules/packages/usage_summary");
    readerSource = readerSource.replace(list!, list!.replace(anchor, anchor + PERSON_MATCH));
  }
  const readerScript = readerSource === source ? baseScript : keying(tmp, "native-base-reader.ts", readerSource);
  // Only the Rust-to-Pion cutover changes the runner recipe. Keep the base's Ghostty wrapper and other keys.
  let runnerScript = baseScript;
  const rustRunner = /runner: withGhosttyVt\(\{ \.\.\.stationCrate\("station\/native\/runner".*$/m;
  if (rustRunner.test(show.stdout)) {
    const inputs = [
      "pion/runner/packages", "pion/runner/pion.toml", "pion/runner/pion.lock", "pion/runner/scripts/build.sh",
      "pion/station/TOOLCHAIN", "pion/station/scripts/ensure-pionc.sh",
      "pion/station/packages/host_shim/native/job_memory_fence.h", "pion/cli/scripts/pe-imports.py",
      ...["*_test.pion", "*_test.c", "AGENTS.md", "CLAUDE.md", "README.md"].map((f) => `:(exclude,glob)pion/runner/packages/**/${f}`),
    ];
    runnerScript = keying(tmp, "native-base-runner.ts", show.stdout.replace(rustRunner, `runner: withGhosttyVt({
      files: (t) => [exe("stillfail-runner")(t)], targets: STATION_BINS, publish: STATION_BINS,
      env: "STILLFAIL_RUNNER", rust: false, inputs: ${JSON.stringify(inputs)}, recipe: () => ({ pion: "native release" }),
    }),`));
  } else if (!source.includes('"pion/station/packages/host_shim/native/replace_file_win.h"')) {
    // Add only the header the runner shares with the station (how a file is replaced) to an older base's runner.
    const program = '      "pion/station/packages/host_shim/native/runner_program_win.h",\n';
    assert.equal(source.split(program).length, 2, "the merge base's runner lists runner_program_win.h");
    runnerScript = keying(tmp, "native-base-runner.ts", source.replace(program, program + '      "pion/station/packages/host_shim/native/replace_file_win.h",\n'));
  }
  // Only the Rust-to-Pion cutover changes the launcher recipe. Keep all other keys.
  let launcherScript = baseScript;
  const rustLauncher = /launcher: withHidden\(stationCrate\("station\/native\/launcher".*$/m;
  if (rustLauncher.test(show.stdout)) {
    const inputs = [
      "pion/launcher/launcher", "pion/launcher/pion.toml", "pion/launcher/pion.lock", "pion/launcher/scripts/build.sh",
      "pion/station/TOOLCHAIN", "pion/station/scripts/ensure-pionc.sh",
      "pion/cli/scripts/pe-imports.py",
      ...["*_test.pion", "*_test.c", "AGENTS.md", "CLAUDE.md", "README.md"].map((f) => `:(exclude,glob)pion/launcher/launcher/**/${f}`),
    ];
    launcherScript = keying(tmp, "native-base-launcher.ts", show.stdout.replace(rustLauncher, `launcher: {
      files: (t) => WIN(t) ? ["stillfail-station.exe", "stillfail-station-w.exe"] : ["stillfail-station"], targets: STATION_BINS, publish: STATION_BINS,
      env: "STILLFAIL_LAUNCHER", rust: false, inputs: ${JSON.stringify(inputs)}, recipe: () => ({ pion: "native release" }),
    },`));
  }
  // macOS's rescue is stripped whole once linked: only its recipe there says so.
  let rescueScript = baseScript;
  if (!source.includes('"ld, strip"')) {
    const crate = /rescue: \{ \.\.\.(stationCrate\("station\/native\/rescue", .*\])\), targets:/.exec(source)?.[1];
    assert.ok(crate, "the merge base's rescue is a stationCrate");
    rescueScript = keying(tmp, "native-base-rescue.ts", source.replace(`rescue: { ...${crate}), targets:`,
      `rescue: { ...${crate}), recipe: (t) => ({ ...(${crate}).recipe(t) as object), ...(t === "darwin-arm64" ? { strip: "ld, strip" } : {}) }), targets:`));
  }
  readInputsOffListing();
  const baseModules = new Map<string, { key: typeof key; readInputsOffListing?: () => void }>();
  const loadBase = async (script: string) => {
    let mod = baseModules.get(script);
    if (!mod) {
      mod = await import(pathToFileURL(script).href);
      mod!.readInputsOffListing?.();
      baseModules.set(script, mod!);
    }
    return mod!;
  };
  for (const [part, target] of KEYED) {
    const script = part === "pion-reader" ? readerScript : part === "launcher" ? launcherScript : part === "runner" ? runnerScript : part === "rescue" ? rescueScript : baseScript;
    const baseKey = (await loadBase(script)).key;
    assert.equal(key(part, target as never), baseKey(part, target as never), `${part}:${target} cache key changed from the merge base ${base.slice(0, 10)}`);
  }
  // Keep one CLI subprocess smoke check so `native.ts key <part> <target>` stays verified end-to-end.
  const cliSample = KEYED.find(([part]) => part !== "pion-reader" && part !== "launcher" && part !== "runner" && part !== "rescue")!;
  assert.equal(key(cliSample[0], cliSample[1] as never), await keyBy(baseScript, cliSample[0], cliSample[1]), `${cliSample[0]}:${cliSample[1]} CLI cache key changed from the merge base ${base.slice(0, 10)}`);
});

test("the keys are held to the merge base, not main's head: main keying anew fails no branch behind it; a branch keying anew fails", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "native-base-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  // A repository whose main changed native.ts's keying after a branch left it, the branch touching other files alone.
  const repo = join(tmp, "repo");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=lin", "-c", "user.email=lin@example.com", ...a], { cwd: repo, encoding: "utf8", env: ownGit() }).trim();
  const current = readFileSync(join(repoRoot, "scripts/native.ts"), "utf8");
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "scripts/native.ts"), current);
  git("add", "-A"); git("commit", "-qm", "base");
  const baseCommit = git("rev-parse", "HEAD");
  git("checkout", "-qb", "branch");
  writeFileSync(join(repo, "other.txt"), "the branch's own change\n");
  git("add", "-A"); git("commit", "-qm", "branch");
  git("checkout", "-q", "main");
  const rekeyed = current.replace('  "pion/base/packages/base_codec",\n', '  "pion/base/packages/base_codec",\n  "pion/base/AGENTS.md",\n');
  assert.notEqual(rekeyed, current);
  writeFileSync(join(repo, "scripts/native.ts"), rekeyed);
  git("commit", "-qam", "main keys the reader anew");
  git("update-ref", "refs/remotes/origin/main", "main");
  git("checkout", "-q", "branch");
  // The branch is held to the base it left from, whose native.ts is its own: no key differs.
  assert.equal(keyBase(repo), baseCommit);
  const branchScript = keying(tmp, "native-branch.ts", git("show", `${baseCommit}:scripts/native.ts`));
  const mainScript = keying(tmp, "native-main.ts", git("show", "origin/main:scripts/native.ts"));
  const rekeyedScript = keying(tmp, "native-rekeyed.ts", rekeyed);
  const [branchKey, mainKey, rekeyedKey] = await Promise.all([branchScript, mainScript, rekeyedScript]
    .map((script) => keyBy(script, "pion-reader", "linux-x64")));
  const listed = tree(repoRoot);
  const currentKey = key("pion-reader", "linux-x64", (paths) => inputsIn(listed, paths)!);
  assert.equal(branchKey, currentKey);
  // Holding the branch to main's head would fail for a change on main alone.
  assert.notEqual(mainKey, currentKey);
  assert.notEqual(rekeyedKey, branchKey);
  // On main (HEAD main's own), nothing is held.
  git("checkout", "-q", "main");
  assert.equal(keyBase(repo), null);
});

test("a change to scripts/native.ts alone runs the key check, the root's tests or not", () => {
  // scripts/check.sh runs the root's tests (this file among them) only for changes to test/, client/, web/src/core/ or
  // package.json: a change to native.ts alone reaches this check through its own step.
  const check = readFileSync(join(repoRoot, "scripts/check.sh"), "utf8");
  const line = check.split("\n").findIndex((l) => /step .*node --test test\/station-pion-bundle\.test\.ts/.test(l));
  assert.ok(line > 0, "scripts/check.sh has a step running test/station-pion-bundle.test.ts");
  const gate = /touches '([^']+)'/.exec(check.split("\n")[line - 1] ?? "")?.[1];
  assert.ok(gate, "its step is gated by touches '<paths>' on the line before");
  for (const f of ["scripts/native.ts", "test/station-pion-bundle.test.ts"]) assert.match(f, new RegExp(gate!), `${f} selects it`);
  assert.doesNotMatch("scripts/plan.sh", new RegExp(gate!));
});

test("files returns file's exact paths in order, or no paths on failure", async t => {
  const cache = mkdtempSync(join(tmpdir(), "native files "));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const target = "win32-arm64";
  const parts = ["launcher", "mesh", "runner", "rescue", "cli", "updater", "mar", "station-pion", "screen", "agent-desktop"];
  const options = {
    cwd: repoRoot, encoding: "utf8" as const, env: { ...process.env, STILLFAIL_NATIVE: "offline", STILLFAIL_NATIVE_CACHE: cache },
  };
  const run = (...args: string[]) => spawnSync(process.execPath, ["scripts/native.ts", ...args], options);
  const listed = tree(repoRoot);
  const expectedPaths: string[] = [];
  for (const part of parts) {
    const dir = join(cache, part, target + "-" + key(part, target, (paths) => inputsIn(listed, paths)!));
    const files = filesOf(part, target);
    expectedPaths.push(join(dir, files[0]!) + "\n");
    for (const name of ["manifest.json", ...files]) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), "{}");
    }
  }
  const single = run("file", parts[0]!, target);
  assert.equal(single.status, 0, single.stderr);
  assert.equal(single.stdout, expectedPaths[0]);
  const batch = run("files", target, ...parts);
  assert.equal(batch.status, 0, batch.stderr);
  assert.equal(batch.stdout, expectedPaths.join(""));
  const bad = run("files", target, "launcher", "helper");
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /helper has no target/);
});
