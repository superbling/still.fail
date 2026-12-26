// What one changed file plans (scripts/plan.sh), for the paths the pure-Pion app is built and tested from.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { before, test } from "node:test";
import { planBatch } from "./plan-matrix.ts";

const batch = planBatch("push", "");
type Group = ReturnType<typeof batch.group>;
function planTest(name: string, prepare: (checkPlan: Group["checkPlan"]) => void) {
  const { checkPlan, verify } = batch.group();
  prepare(checkPlan);
  test(name, verify);
}

planTest("the station and its Mac bundle follow the updater's release inputs", (checkPlan) => {
  for (const [file, expected] of [
    ["pion/updater/packages/updater_cli/src/main.pion", "true"],
    ["pion/updater/scripts/build.sh", "true"],
    ["pion/base/packages/base_codec/src/codec.pion", "true"],
    ["pion/updater/scripts/test.sh", "false"],
    ["pion/updater/packages/updater_cli/src/wal_test.pion", "false"],
    ["pion/updater/AGENTS.md", "false"],
  ] as const) {
    checkPlan(file, {}, (flags) => {
      assert.equal(flags.station, expected, file);
      assert.equal(flags.mac_build_macos, expected, file);
    });
  }
});

planTest("the station's bundle is built on a Mac for its builders' test and what that takes, and for no other support module", (checkPlan) => {
  for (const [file, expected] of [
    ["station/test/station-bundle-builders.test.ts", "true"],
    ["station/test/fixtures/node-store.sql", "true"],
    ["station/test/support/read/every-builder.ts", "true"],
    ["station/test/support/read/reader.ts", "true"],
    ["station/test/support/store/fresh.ts", "true"],
    ["station/test/support/mesh/endpoint.ts", "false"],
    ["station/test/support/agents/runner.ts", "false"],
  ] as const) checkPlan(file, {}, (flags) => assert.equal(flags.mac_build_macos, expected, file));
});

planTest("what signs the station's Mac programs publishes the station again", (checkPlan) => {
  checkPlan(".github/sign-station.sh", {}, (flags) => assert.equal(flags.station, "true"));
});

planTest("a station host source change runs both the queue host and the Windows station checks", (checkPlan) => {
  const file = "pion/station-host/host_main/src/actors.pion";
  checkPlan(file, { GITHUB_EVENT_NAME: "merge_group", GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-1" }, (queue) => {
    assert.equal(queue.station, "true");
    assert.equal(queue.station_host_macos_build, "true");
  });
  checkPlan(file, { GITHUB_EVENT_NAME: "pull_request" }, (flags) => assert.equal(flags.station_host_macos_build, "false"));
});

planTest("the queue reruns Linux checks and adds platform checks without changing the station release", (checkPlan) => {
  const files = [
    ".github/workflows/pipeline.yml", "client/shell/src/lib.rs", "station/native/helper/main.swift",
    "station/test/runner-windows.test.ts", "cloud/test/install-windows.test.ts", "client/delta-apply.ts",
  ].join("\n");
  const rows = new Map<string, Record<string, string>>();
  checkPlan(files, { GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/1/merge" }, (flags) => rows.set("pr", flags));
  checkPlan(files, { GITHUB_EVENT_NAME: "merge_group", GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-1" }, (flags) => rows.set("queue", flags));
  checkPlan(files, { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "schedule" }, (flags) => rows.set("main", flags));
  checkPlan(files, { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "workflow_dispatch" }, (manual) => {
    const pr = rows.get("pr")!, queue = rows.get("queue")!, main = rows.get("main")!;
    for (const flag of ["check_mac", "station_host_macos", "mac_build_macos", "release_smoke", "windows_natives", "launcher_windows", "station_windows_test", "win_installer_test"]) {
      assert.equal(pr[flag], "false", flag);
      assert.equal(queue[flag], "true", flag);
    }
    for (const flag of ["station_host_sessions", "check_rust", "station_tests", "pion_scale", "side_core"]) {
      assert.equal(pr[flag], "true", flag);
      assert.equal(queue[flag], "true", flag);
    }
    assert.equal(queue.check_rust_matrix, pr.check_rust_matrix);
    assert.ok(JSON.parse(queue.check_rust_matrix!).include.length > 0);
    assert.equal(main.station_host_sessions, "true", "station_host_sessions");
    assert.equal(manual.station_host_sessions, "true", "station_host_sessions");
    assert.equal(main.station_host_macos, "false", "station_host_macos");
    assert.equal(manual.station_host_macos, "true", "station_host_macos");
    for (const p of [pr, queue, main, manual]) assert.equal(p.station, "true");
  });
});

planTest("the APK's packer and the tools it is built with release Android's beta", (checkPlan) => {
  for (const f of ["pion/tools/apptools/packages/apk/src/build.pion", "pion/tools/apptools/packages/apk/src/sys.pion", "pion/tools/apptools/pion.toml", "pion/tools/apptools/pion.lock"]) {
    checkPlan(f, {}, (flags) => assert.equal(flags.android_beta, "true", f));
  }
});

planTest("the iOS app's own files run the Mac's checks", (checkPlan) => {
  checkPlan("pion/app/ios/Info.plist", {}, (flags) => assert.equal(flags.check_mac, "true"));
});

planTest("the Helper's own tests run in the queue, for it, what it is built of, and what runs them", (checkPlan) => {
  const queue = { GITHUB_EVENT_NAME: "merge_group", GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-1" };
  for (const f of ["station/native/helper/Tests/StillfailHelperTests/SystemAudioTests.swift", "vendor/PermissionFlow/Package.swift", "vendor/serve-sim/Package.swift", "scripts/helper-tests.ts", ".github/workflows/pipeline.yml"]) {
    checkPlan(f, queue, (flags) => assert.equal(flags.helper_tests, "true", f));
    checkPlan(f, { GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/1/merge" }, (flags) => assert.equal(flags.helper_tests, "false", f));
  }
  for (const f of ["scripts/lex.ts", "pion/app/ios/Info.plist", ".github/workflows/preview.yml", "station/native/screen/src/main.rs"]) {
    checkPlan(f, queue, (flags) => assert.equal(flags.helper_tests, "false", f));
  }
});

planTest("the core's end to end runs run on a branch", (checkPlan) => {
  checkPlan("e2e/locks.ts", {}, (flags) => assert.equal(flags.side_core, "true"));
  checkPlan("e2e/pion-core-driver.ts", {}, (flags) => assert.equal(flags.side_core, "true"));
  checkPlan("pion/client-core/packages/core_runtime/native/core_runtime_stdio.c", {}, (flags) => assert.equal(flags.side_core, "true"));
  checkPlan("scripts/e2e-local.sh", {}, (flags) => assert.equal(flags.side_core, "true"));
  // (the builds the runs' devices say are held to these floors: a raise alone must run them, #13686 did not)
  checkPlan("pion/station-host/host_mesh/src/member_builds.pion", {}, (flags) => assert.equal(flags.side_core, "true"));
  checkPlan("shared/moved-from.ts", {}, (flags) => assert.equal(flags.side_core, "true"));
  // (the station's side of the locks the runs hold it to; not their own unit tests)
  for (const f of ["pion/station-main/packages/station_cloud/src/vault_lock", "pion/station-main/packages/station_vault/src/device_keys",
    "pion/station-host/host_mesh/src/member_lock_parts", "pion/station-host/host_mesh/src/peer_lock_sync", "pion/station-host/host_mesh/src/peer_person_sync"]) {
    checkPlan(`${f}.pion`, {}, (flags) => assert.equal(flags.side_core, "true", f));
    checkPlan(`${f}_test.pion`, {}, (flags) => assert.equal(flags.side_core, "false", f));
  }
});

planTest("station host inputs select the matching Mac shards and Linux session tests on a branch", (checkPlan) => {
  checkPlan("scripts/station-host-macos-cleanup.sh", {}, (flags) => assert.equal(flags.station_host_macos, "true"));
  for (const script of ["scripts/host-sessions-guards.sh", "scripts/host-sessions-made-with.sh"]) {
    checkPlan(script, {}, (flags) => {
      assert.equal(flags.station_host_macos_sessions, "true", script);
      assert.equal(flags.station_host_sessions, "true", script);
    });
  }
  const check = (path: string, expectedMac: string, expectedSessions = expectedMac) => {
    checkPlan(`pion/station-host/${path}`, {}, (p) => {
      assert.equal(p.station_host_macos, expectedMac, path);
      assert.equal(p.station_host_sessions, expectedSessions, path);
    });
  };
  for (const path of [
    "tests/e2e/peer-pool-live.test.ts",
    "tests/blackbox/example.test.ts",
    "tests/ci-tap-suites.json",
    "tests/run-node-http-blackbox.mjs",
    "e2e/blackbox-suites.json",
  ]) check(path, "false");
  for (const path of [
    "host_sessions/src/member_reads.pion",
    "pion.toml",
    "pion.lock",
  ]) check(path, "true", "true");
  for (const path of [
    "host_upkeep/tests/integration.mjs",
    "scripts/build.sh",
    "tests/hub_rig/src/main.pion",
    "tests/runtime/src/main.pion",
    "tests/streams/src/main.pion",
  ]) {
    check(path, "true", "false");
    checkPlan(`pion/station-host/${path}`, {}, (flags) => assert.equal(flags.station_host_macos_build, "true", path));
  }
});

planTest("the station host's Windows tests alone run them on Windows, releasing no station", (checkPlan) => {
  for (const f of [
    "station/test/runner-windows.test.ts",
    "station/test/job-cli.test.ts",
    "station/test/ui-live.test.ts",
    "station/test/support/mesh/endpoint.ts",
    "scripts/windows-checks.ts",
    "cloud/test/install-windows-waiting.test.ts",
    "pion/station-host/tests/windows_lifecycle.mjs",
    "pion/station-host/tests/windows_station.mjs",
    "pion/station-host/tests/windows_terminal.mjs",
    "pion/station-host/tests/windows_turns.mjs",
    "pion/station-host/tests/windows_model_server.mjs",
    "pion/station-host/tests/e2e/member-door.ts",
    "pion/station-host/host_upkeep/native/command_win_test.c",
    "pion/station-host/host_upkeep/native/memory_watch_win_test.c",
    "pion/station-host/host_upkeep/native/runner_proc_win_test.c",
    "pion/station-host/host_upkeep/native/share_files_win_test.c",
    "pion/station-host/host_connects/native/drive_write_win_test.c",
    "pion/station-host/host_runtime/native/tree_win_test.c",
    "pion/station-host/host_main/native/identity_win_test.c",
    "pion/station-host/host_native/native/net_wake_win_test.c",
    "pion/station-host/host_sessions/native/runner_socket_win_test.c",
  ]) {
    checkPlan(f, {}, (p) => {
      assert.equal(p.station_windows_test, "true", f);
      assert.equal(p.station, "false", f);
    });
  }
  checkPlan("pion/station-host/tests/lifecycle.mjs", {}, (flags) => assert.equal(flags.station_windows_test, "false"));
  checkPlan("station/test/temp-dir.test.ts", {}, (flags) => assert.equal(flags.station_windows_test, "false"));
});

planTest("the web beta includes changes to the static build, the packer and its file list", (checkPlan) => {
  checkPlan("cloud/build-static.ts", {}, (flags) => assert.equal(flags.parts, "web-beta admin preview"));
  checkPlan("cloud/pack-web.ts", {}, (flags) => assert.equal(flags.parts, "web-beta"));
  checkPlan("shared/brotli-cache.ts", {}, (flags) => assert.equal(flags.parts, "web-beta"));
  checkPlan("shared/brotli-cache.ts", {}, (flags) => assert.equal(flags.bundle, "true"));
  // (the console's Worker imports the web's: web-assets, compat and guests deploy both)
  checkPlan("cloud/src/web-assets.ts", {}, (flags) => assert.equal(flags.parts, "web-beta admin"));
  checkPlan("cloud/src/guests.ts", {}, (flags) => assert.equal(flags.parts, "web-beta admin"));
  // (the console's Worker: its own, which the API's deploy does not carry)
  checkPlan("cloud/src/admin-web.ts", {}, (flags) => assert.equal(flags.parts, "admin"));
  checkPlan("cloud/src/admin-web.ts", {}, (flags) => assert.equal(flags.api, "false"));
  // (the privacy policy goes out with the API: cloud/src/privacy.ts)
  for (const f of ["web/public/privacy.html", "web/public/en/privacy.html", "shared/legal.ts"]) checkPlan(f, {}, (flags) => assert.equal(flags.api, "true", f));
  checkPlan("web/public/terms.html", {}, (flags) => assert.equal(flags.api, "false"));
  // (and the test channel's site makes its legal pages with it: website/build.mjs)
  checkPlan("shared/legal.ts", {}, (flags) => assert.match(flags.parts!, /\bsite-beta\b/));
});

planTest("web_beta says whether the web app goes out: only then do the static jobs wait for app-web and the browser's iroh", (checkPlan) => {
  for (const f of ["web/src/admin/app.tsx", "website/index.html", "cloud/src/preview.ts", "cloud/status/index.html"]) {
    checkPlan(f, {}, (p) => {
      assert.equal(p.static, "true", f);
      assert.equal(p.web_beta, "false", f);
      assert.doesNotMatch(p.parts!, /\bweb-beta\b/, f);
    });
  }
  for (const f of ["web/src/app/boot.ts", "docs/releases/0.1.0.md", "pion/app/packages/sfapp/src/app.pion"]) {
    checkPlan(f, {}, (p) => {
      assert.equal(p.static, "true", f);
      assert.equal(p.web_beta, "true", f);
      assert.match(p.parts!, /\bweb-beta\b/, f);
    });
  }
  checkPlan("station/assets/agents/repo-rules-hook.mjs", {}, (flags) => assert.equal(flags.web_beta, "false"));
});

planTest("changes to the SQLite WASM build or its hosts run the Pion scale gate on branches", (checkPlan) => {
  for (const file of [
    "web/src/core/sql-meter.ts",
    "web/src/core/wasm-sql.ts",
    "pion/client-core/test/chat-counts-scale.ts",
    "pion/client-core/scripts/pion-scale-corpus-gen.mjs",
    "pion/client-core/test/scale/core.ts",
    "pion/client-core/test/scale/real-size.ts",
    "package.json",
    "pnpm-lock.yaml",
    ".node-version",
  ]) {
    checkPlan(file, {}, (flags) => assert.equal(flags.pion_scale, "true", file));
    checkPlan(file, { GITHUB_REF: "refs/heads/main" }, (flags) => assert.equal(flags.pion_scale, "false", file));
  }
  checkPlan("client/i18n/brand.ts", {}, (flags) => assert.equal(flags.pion_scale, "false"));
});

planTest("shared client helpers do not select side-core", (checkPlan) => {
  for (const file of ["base64", "calendar", "format", "json", "whitespace"]) {
    const path = `client/${file}.ts`;
    checkPlan(path, {}, (branch) => {
      assert.equal(branch.side_core, "false", path);
    });
  }
});

const parts = (p: Record<string, string>) => (p.parts ?? "").split(" ").filter(Boolean);

planTest("the shared gate driver runs the scale gate without shipping an app or the TUI", (checkPlan) => {
  checkPlan("pion/client-core/packages/core_gate/src/frame_told.pion", {}, (p) => {
    assert.equal(p.pion_scale, "true");
    assert.ok(!parts(p).includes("web-beta"));
    for (const flag of ["android_beta", "mac_beta", "win_beta", "tui"]) assert.equal(p[flag], "false", flag);
  });
});

planTest("the shared modules only the deleted TypeScript core bundled deploy no web, console or app", (checkPlan) => {
  for (const f of ["shared/pq-sig.ts", "shared/hub-stream-frame.ts", "shared/tofu-form.ts", "shared/moved-from.ts", "shared/rig-form.ts", "shared/inbox-state.ts"]) {
    checkPlan(f, {}, (p) => {
      assert.deepEqual(parts(p), [], f);
      for (const flag of ["android_beta", "mac_beta", "win_beta"]) assert.equal(p[flag], "false", `${f} ${flag}`);
      // (what still reads them: the station, and the cloud's API and relay for the keys)
      assert.equal(p.station, "true", f);
    });
  }
  checkPlan("shared/pq-sig.ts", {}, (flags) => assert.equal(flags.api, "true"));
  checkPlan("shared/pq-sig.ts", {}, (flags) => assert.equal(flags.relay, "true"));
  checkPlan("shared/hub-stream-frame.ts", {}, (flags) => assert.equal(flags.api, "false"));
  // (the console's whitespace, through client/whitespace.ts)
  checkPlan("shared/whitespace.ts", {}, (flags) => assert.ok(parts(flags).includes("admin")));
});

planTest("the console and the web app deploy only for what each is built from", (checkPlan) => {
  checkPlan("web/src/admin/console.tsx", {}, (console_) => {
    assert.deepEqual(parts(console_), ["admin"]);
  });
  for (const f of ["web/src/app/boot.ts", "web/src/core/pion-worker.ts", "client/shell/src/lib.rs", "web/public/mbui/app.js", "web/app.html", "client/iroh-wasm/src/lib.rs"]) {
    checkPlan(f, {}, (flags) => assert.ok(!parts(flags).includes("admin"), f));
  }
  checkPlan("web/src/app/boot.ts", {}, (boot) => {
    assert.ok(parts(boot).includes("web-beta"));
  });
  checkPlan("client/shell/src/lib.rs", {}, (shell) => {
    assert.ok(!parts(shell).includes("web-beta"));
    for (const flag of ["android_beta", "mac_beta", "win_beta"]) assert.equal(shell[flag], "true", flag);
  });
  for (const f of ["web/src/ui.tsx", "web/ui/src/parts.tsx", "web/src/login/page.tsx", "web/src/styles/index.ts", "client/format.ts", "client/i18n/catalog/en/web-login.json", "web/public/favicon.svg", "web/vite.config.ts", "web/admin-build.ts"]) {
    checkPlan(f, {}, (flags) => assert.ok(parts(flags).includes("admin"), f));
  }
  // (vite.config.ts imports admin-build.ts in both builds)
  checkPlan("web/admin-build.ts", {}, (flags) => assert.ok(parts(flags).includes("web-beta")));
});

planTest("what signs and makes deltas of the desktop betas releases them, never Android's for the keys, nor the web", (checkPlan) => {
  for (const f of ["shared/release-keys.ts", "shared/release-signed.ts", "shared/delta.ts", "scripts/release-included.ts", "scripts/changelog.ts"]) {
    checkPlan(f, {}, (p) => {
      for (const flag of ["mac_beta", "win_beta", "station"]) assert.equal(p[flag], "true", `${f} ${flag}`);
      for (const part of ["web-beta", "admin"]) assert.ok(!parts(p).includes(part), `${f} ${part}`);
    });
  }
  checkPlan("shared/release-keys.ts", {}, (flags) => assert.equal(flags.android_beta, "false"));
  checkPlan("shared/release-signed.ts", {}, (flags) => assert.equal(flags.android_beta, "false"));
  checkPlan("shared/delta.ts", {}, (flags) => assert.equal(flags.android_beta, "true"));
});

planTest("the preview host deploys for every file it is made of, the annotate bundle alone", (checkPlan) => {
  for (const f of ["web/src/annotate/frame.ts", "cloud/src/previewSocket.ts", "cloud/src/i18n.ts", "cloud/src/here.ts", "client/i18n/brand.ts", "client/i18n/catalog/en/cloud.json", "client/i18n/catalog/zh/common.json", "cloud/package.json", "cloud/pnpm-lock.yaml", "package.json", "pnpm-lock.yaml"]) {
    checkPlan(f, {}, (p) => {
      assert.ok(parts(p).includes("preview"), f);
      assert.equal(p.bundle, "true", f);
    });
  }
  checkPlan("web/src/annotate/frame.ts", {}, (flags) => assert.deepEqual(parts(flags), ["preview"]));
  for (const f of ["client/i18n/catalog/en/station.json", "cloud/src/index.ts"]) checkPlan(f, {}, (flags) => assert.ok(!parts(flags).includes("preview"), f));
});

planTest("the browser's iroh deploys the web for its vendored crates and native.ts, not for the shell's alone", (checkPlan) => {
  for (const f of ["vendor/netwatch/src/lib.rs", "vendor/noq-udp/src/lib.rs", "vendor/n0-mainline/Cargo.toml", "vendor/iroh-mainline-address-lookup/src/lib.rs", "vendor/iroh-mdns-address-lookup/src/lib.rs", "vendor/swarm-discovery/src/lib.rs", "scripts/native.ts"]) {
    checkPlan(f, {}, (p) => {
      assert.ok(parts(p).includes("web-beta"), f);
      assert.equal(p.bundle, "true", f);
    });
  }
  checkPlan("vendor/libadb/src/lib.rs", {}, (adb) => {
    assert.ok(!parts(adb).includes("web-beta"));
    assert.equal(adb.bundle, "false");
    for (const flag of ["android_beta", "mac_beta", "win_beta", "station"]) assert.equal(adb[flag], "true", flag);
  });
});

planTest("a branch runs only the inline base guards when Linux runs and check-base selects no steps", (checkPlan) => {
  const file = "test/pipeline-gates.test.ts";
  for (const GITHUB_EVENT_NAME of ["pull_request", "merge_group"]) {
    const env = { GITHUB_EVENT_NAME, range: "base..head" };
    const empty = [file, "web/src/admin/console.ts", "pion/app/android/app/src/main/AndroidManifest.xml",
      ".github/workflows/rules.yml\npion/rules/protocol/check.sh"];
    const nonempty = [
      "cloud/src/index.ts", "test/admin-words.ts", "web/src/admin/views/new.ts", "station/side/example.test.ts",
      "station/test/example.test.ts", "scripts/reader-skips.ts", "test/reader-skips.test.ts",
      "pion/rules/packages/lock/src/lock.pion", "pion/cli/scripts/test.sh", "scripts/check.sh",
      "cloud/AGENTS.md", "station/CLAUDE.md", ".github/AGENTS.md", ".github/workflows/pipeline.yml",
      "unknown/file.ts",
    ];
    const paths = [...empty, ...nonempty.map((p) => file + "\n" + p)];
    paths.forEach((path, i) => checkPlan(path, env, (flags, raw) => {
      assert.equal(flags.check_linux, "true", path);
      assert.equal(flags.check_base, String(i >= empty.length), path);
      // Compare the full CLI response on both sides of the shortcut.
      if (i === 0 || i === empty.length) {
        assert.equal(raw, execFileSync("bash", ["scripts/plan.sh"], {
          input: path + "\n", encoding: "utf8", env: { ...process.env, GITHUB_REF: "refs/heads/branch", ...env },
        }));
      }
    }));
    checkPlan(file, { ...env, range: "all" }, (flags) => assert.equal(flags.check_base, "true"));
    checkPlan(file, { ...env, range: "" }, (flags) => assert.equal(flags.check_base, "true"));
    checkPlan(file, { ...env, GITHUB_REF: "refs/heads/main" }, (flags) => assert.equal(flags.check_base, "true"));
    checkPlan(file, { ...env, GITHUB_EVENT_NAME: "workflow_dispatch" }, (flags) => assert.equal(flags.check_base, "true"));
  }
});

planTest("only branch checks with two exact endpoints can move more work into plan", (checkPlan) => {
  const range = "a".repeat(40) + ".." + "b".repeat(40);
  const file = "pion/station-main/packages/station_sys/native/station_sys.c";
  for (const GITHUB_EVENT_NAME of ["pull_request", "merge_group"]) {
    const env = { range, GITHUB_EVENT_NAME };
    checkPlan(file, env, (flags) => assert.equal(flags.check_linux, "false"));
    for (const other of ["unknown/input", ".github/AGENTS.md", ".github/workflows/rules.yml",
      "scripts/station-slice.sh", "scripts/native.ts", "pion/client-core/scripts/gen-pc-scale-fixture.mjs",
      "station/test/pion-station-hygiene.test.ts", "cloud/src/index.ts"]) {
      checkPlan(file + "\n" + other, env, (flags) => assert.equal(flags.check_linux, "true", other));
    }
    for (const invalid of ["", "all", "x..y", range.replace("..", "...")]) {
      checkPlan(file, { ...env, range: invalid }, (flags) => {
        assert.equal(flags.check_linux, "true");
        assert.equal(flags.check_linux_bounded, "false");
      });
    }
    checkPlan(file, { ...env, GITHUB_REF: "refs/heads/main" }, (flags) => assert.equal(flags.check_linux, "true"));
    for (const extra of ["docs/releases/0.1.1.md", "scripts/changelog.ts", ".github/workflows/pipeline.yml"]) {
      checkPlan(file + "\n" + extra, env, (flags) => assert.equal(flags.check_linux_bounded, "false", extra));
    }
    checkPlan("test/plan-paths.test.ts", env, (flags) => assert.equal(flags.check_linux_cache, "false"));
    checkPlan("cloud/src/index.ts", env, (flags) => assert.equal(flags.check_linux_cache, "true"));
    checkPlan(".github/workflows/pipeline.yml", env, (flags) => assert.equal(flags.check_linux_cache, "true"));
  }
  checkPlan(file, { range, GITHUB_EVENT_NAME: "workflow_dispatch" }, (flags) => assert.equal(flags.check_linux, "true"));
});

planTest("new base shortcuts require exact endpoints, a Linux job and no selected base steps", (checkPlan) => {
  const range = "a".repeat(40) + ".." + "b".repeat(40);
  for (const GITHUB_EVENT_NAME of ["pull_request", "merge_group"]) {
    const env = { GITHUB_EVENT_NAME, range };
    for (const file of ["client/i18n/catalog/en/web-pages.json", "pion/launcher/scripts/test-launcher.sh",
      "pion/client-core/test/chat-counts-scale.ts", "web/public/terms.html"]) {
      const changed = file + "\ntest/pipeline-gates.test.ts";
      checkPlan(changed, env, (flags) => {
        assert.equal(flags.check_linux, "true", file);
        assert.equal(flags.check_base, "false", file);
      });
      for (const invalid of ["base..head", "all", range.replace("..", "...")]) {
        checkPlan(changed, { ...env, range: invalid }, (flags) => assert.equal(flags.check_base, "true", file));
      }
    }
    for (const path of ["client/i18n/catalog/en/station.json", "client/i18n/catalog/en/cloud.json",
      "pion/launcher/launcher/src/main.pion", "unknown/file", ".github/workflows/pipeline.yml"]) {
      checkPlan("web/public/terms.html\n" + path, env, (flags) => assert.equal(flags.check_base, "true", path));
    }
  }
});

planTest("enterprise deploy bridge files stay standalone without triggering unrelated suites", (checkPlan) => {
  for (const file of [".github/workflows/deploy-enterprise.yml", ".github/deploy-enterprise.sh"]) {
    checkPlan(file, { GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/1/merge" }, (flags) => {
      for (const flag of ["station_tests", "launcher_windows", "check_mac"]) {
        assert.equal(flags[flag], "false", `${file} ${flag}`);
      }
    });
  }
  const checkSh = readFileSync(new URL("../scripts/check.sh", import.meta.url), "utf8");
  const rule = checkSh.match(/if \[ \$tests_ran = 0 \] && touches '([^']+)'; then\s+step "[^"]+" node --test test\/deploy-enterprise-sh\.test\.ts\s+fi/);
  assert.ok(rule, "scripts/check.sh triggers test/deploy-enterprise-sh.test.ts");
  const re = new RegExp(rule[1]!);
  assert.equal(re.test(".github/deploy-enterprise.sh"), true);
  assert.equal(re.test("test/deploy-enterprise-sh.test.ts"), true);
  assert.equal(re.test(".github/deploy.sh"), false);
});

before(batch.run);
