import assert from "node:assert/strict";
import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { bundledInstallScript, installScript, releaseType, sharedRelease } from "../src/install.ts";
import { machine } from "./_install-helpers.ts";

test("the installer braces every variable that words follow, so no shell takes a character for part of its name", () => {
  const script = installScript("https://ember.test");
  // A $name right before a non-ASCII character: under set -u some shells read the character's first byte as the name's.
  assert.deepEqual(script.match(/\$[A-Za-z_][A-Za-z0-9_]*(?=[^\x00-\x7f])/g) ?? [], []);
  assert.match(script, /程序：\$\{app\}（/);
});

test("joining from a shell whose PATH lacks ~/.local/bin says how to run the command and prints the line to add, literally", () => {
  const script = installScript("https://app.monoid.build", "stable", "en");
  const block = /\n(if \[ -n "\$token" \] \|\| \[ -n "\$token_file" \]; then\n  case ":\$PATH:" in[\s\S]*?\nfi)\n/.exec(script)?.[1];
  assert.ok(block, "the PATH hint's block");
  const home = mkdtempSync(join(tmpdir(), "path-hint-"));
  try {
    // A PATH with a space in it, as a Mac's often has: none of it may end up in what the person is told to add.
    const run = (path: string, shell: string) => spawnSync("/bin/sh", ["-c", `token=t token_file= os=Linux product=monoid HOME='${home}' SHELL='${shell}'\nPATH='${path}'\n${block}`], { encoding: "utf8" });
    const said = run(`/usr/bin:/bin:${home}/my tools/bin`, "/bin/zsh");
    assert.equal(said.status, 0, said.stderr);
    const lines = said.stdout.split("\n");
    assert.match(lines[0]!, new RegExp(`${home}/\\.local/bin isn't on this terminal's PATH yet.*run ${home}/\\.local/bin/monoid for now.*to ~/\\.zshrc`));
    assert.equal(lines[1], `    echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc`);
    assert.equal(run(`/usr/bin:/bin`, "/bin/bash").stdout.split("\n")[1], `    echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc`);
    assert.equal(run(`/usr/bin:${home}/.local/bin:/bin`, "/bin/zsh").stdout, "", "nothing said where it is on PATH");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("without a token the installer only updates a station already in a workspace", () => {
  const script = installScript("https://ember.test");
  assert.match(script, /if \[ -z "\$token" \] && \[ -z "\$token_file" \] && \{ \[ -n "\$pairing" \] \|\| \[ ! -f "\$cur\/mesh\/cloud.json" \]; \} && ! ask_code; then/);
  assert.match(script, /^if \[ -n "\$token" \] \|\| \[ -n "\$token_file" \]; then\n  joined_at=/m);
});

test("Linux with glibc older than 2.28 stops before downloading and points to the docs; musl and glibc 2.28 pass", () => {
  const stub = (m: ReturnType<typeof machine>, name: string, body: string) =>
    writeFileSync(join(m.root, "stub", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const installWith = (setup: (m: ReturnType<typeof machine>) => void) => {
    const m = machine("linux");
    try {
      setup(m);
      return m.run(["tok"]);
    } finally {
      m.done();
    }
  };

  // getconf names the glibc version on glibc systems.
  const old = installWith((m) => stub(m, "getconf", 'echo "glibc 2.17"'));
  assert.equal(old.status, 1, old.out);
  assert.match(old.out, /Linux 上的 station 需要 glibc 2\.28 或更新版本，而当前机器是 glibc 2\.17/);
  assert.match(old.out, /README\.md#get-started/);
  assert.doesNotMatch(old.said, /\/releases\//, "nothing downloaded");

  // ldd names it when getconf is missing; GNU libc's own ldd and Debian/Ubuntu's both parse.
  for (const line of ["ldd (GNU libc) 2.17", "ldd (Ubuntu GLIBC 2.27-3ubuntu1) 2.27"]) {
    const viaLdd = installWith((m) => {
      stub(m, "getconf", "exit 1");
      stub(m, "ldd", `echo "${line}"`);
    });
    assert.equal(viaLdd.status, 1, `${line}: ${viaLdd.out}`);
    assert.match(viaLdd.out, /glibc 2\.28/, `${line}: ${viaLdd.out}`);
    assert.doesNotMatch(viaLdd.said, /\/releases\//, `${line}: nothing downloaded`);
  }

  // musl is not mistaken for an old glibc.
  const musl = installWith((m) => {
    stub(m, "getconf", "exit 1");
    stub(m, "ldd", 'echo "musl libc (x86_64)"\necho "Version 1.2.4"');
  });
  assert.equal(musl.status, 0, musl.out);
  assert.match(musl.said, /\/releases\/stillfail-station-linux-x64/);

  // glibc 2.28 itself passes.
  const min = installWith((m) => stub(m, "getconf", 'echo "glibc 2.28"'));
  assert.equal(min.status, 0, min.out);
  assert.match(min.said, /\/releases\/stillfail-station-linux-x64/);
});

test("the glibc-too-old message is in every locale and points to the docs", () => {
  for (const lang of ["en", "zh", "zh-TW", "ja", "ko"] as const) {
    const script = installScript("https://ember.test", "stable", lang);
    assert.match(script, /glibc 2\.28/, lang);
    assert.match(script, /README\.md#get-started/, lang);
  }
});

test("given a pairing code the installer tells the app the machine is here, then enrolls with the code as it was given", () => {
  const m = machine("linux");
  try {
    const done = m.run(["k7m-4x2"], {}, installScript("https://ember.test"));
    assert.equal(done.status, 0, done.out);
    const lines = done.said.split("\n");
    const told = lines.findIndex((l) => l.includes("https://ember.test/v1/pair/arrived"));
    assert.ok(told >= 0 && lines[told]!.includes('"slot":"K7"') && lines[told]!.includes('"os":"Linux"'), done.said);
    assert.ok(told < lines.findIndex((l) => l.includes("/releases/")), "told before the download");
    // (the cloud hears the slot alone)
    assert.ok(!/M4X2|m-4x2/i.test(lines[told]!), lines[told]);
    assert.ok(lines.some((l) => l.endsWith("station enroll https://ember.test k7m-4x2 --stay")), done.said);
  } finally {
    m.done();
  }
});

test("a pairing code nobody waits with stops the install before the download, and a token is told to no app", { skip: process.platform !== "linux" && "no setsid" }, () => {
  const m = machine("linux");
  try {
    const curl = join(m.root, "stub", "curl");
    writeFileSync(curl, readFileSync(curl, "utf8").replace("#!/bin/sh\n", '#!/bin/sh\ncase "$*" in */v1/pair/arrived*) echo "curl $*" >> "$HOME/said"; printf " 404"; exit 0 ;; esac\n'), { mode: 0o755 });
    // (a space before the status, as the installer asks curl to write it)
    // (setsid: no terminal to ask another code at, whatever runs the test)
    const wrong = spawnSync("setsid", ["-w", "sh", "-c", installScript("https://ember.test"), "sh", "K7M4X2"], { env: { HOME: m.home, PATH: `${join(m.root, "stub")}:/usr/bin:/bin:/usr/sbin:/sbin` } as unknown as NodeJS.ProcessEnv, encoding: "utf8" });
    assert.equal(wrong.status, 3, wrong.stdout + wrong.stderr);
    assert.match(wrong.stderr, /配对码不对，或已经失效/);
    assert.ok(!readFileSync(join(m.home, "said"), "utf8").includes("/releases/"));
    const token = "A".repeat(43);
    const joined = m.run([token], {}, installScript("https://ember.test"));
    assert.equal(joined.status, 0, joined.out);
    assert.equal(joined.said.split("/v1/pair/arrived").length, 2, "only the code's own");
  } finally {
    m.done();
  }
});

test("the address a person types asks for the code even where a station is in another workspace, and again for one mistyped", { skip: process.platform !== "linux" && "util-linux's script" }, () => {
  const m = machine("linux");
  try {
    mkdirSync(join(m.home, ".stillfail", "mesh"), { recursive: true });
    writeFileSync(join(m.home, ".stillfail", "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    const done = m.typed("k7m4x\nk7m-4x2\n", installScript("https://ember.test", "stable", "en", true));
    assert.equal(done.out.split("Enter the 6-character code").length, 3, done.out);
    assert.match(done.said, /station enroll https:\/\/ember\.test k7m-4x2 --stay/);
    assert.ok(existsSync(join(m.home, ".stillfail", "app", "VERSION")), "installed in the made-up home, nowhere else");
    assert.ok(!done.said.includes(process.env.STILLFAIL_DATA ?? "/data/station"), done.said);
    assert.match(installScript("https://ember.test"), /^pairing=""$/m);
  } finally {
    m.done();
  }
});

test("a running station joins one more workspace before it is stopped for its update, and refused goes on as it was", () => {
  const m = machine();
  const data = join(m.home, ".stillfail");
  let pid = 0;
  try {
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin":"https://app.still.fail","workspace":"w1"}');
    assert.equal(m.run().status, 0, "installed, with its service");
    writeFileSync(join(data, "app", "VERSION"), "old\n");
    const fake = join(m.root, "stillfail-station");
    writeFileSync(fake, `#!/bin/sh\ntrap 'echo idle > "${data}/run/drained"; echo "station drained" >> "$HOME/said"' USR1\ntouch "${m.root}/listening"\nwhile :; do sleep 0.2; done\n`, { mode: 0o755 });
    pid = Number(execFileSync("sh", ["-c", `"${fake}" --data "${data}" </dev/null >/dev/null 2>&1 & echo $!`], { encoding: "utf8", env: { HOME: m.home, PATH: "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv }));
    while (!existsSync(join(m.root, "listening"))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    mkdirSync(join(data, "run"), { recursive: true });
    writeFileSync(join(data, "run", "station.json"), `{"pid": ${pid}, "startedAt": 1700000000000, "handoff": 1, "drain": 1, "channel": 1}`);

    // Refused in the app: the release's own command says so (its exit 4); nothing was stopped or put in place.
    writeFileSync(join(m.home, "refuse"), "4");
    writeFileSync(join(m.home, "said"), "");
    const refused = m.run(["k7m-4x2"]);
    assert.notEqual(refused.status, 0, refused.out);
    assert.match(refused.said, /station enroll https:\/\/app\.still\.fail k7m-4x2 --stay/);
    assert.doesNotMatch(refused.said, /launchctl (bootout|bootstrap)|station drained/);
    assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "old\n");
    assert.doesNotThrow(() => process.kill(pid, 0), "runs on");

    // A code that is over (its exit 3) is said on, for the container's entrypoint; and where the temporary directory
    // runs no programs (a mount's noexec, here a chmod that gives no right to run), the release runs from the data's.
    writeFileSync(join(m.home, "refuse"), "3");
    writeFileSync(join(m.home, "ran"), "");
    const chmod = join(m.root, "stub", "chmod");
    writeFileSync(chmod, '#!/bin/sh\ncase "$*" in *can-run) exit 0 ;; esac\nexec /bin/chmod "$@"\n', { mode: 0o755 });
    const over = m.run(["k7m-4x2"]);
    rmSync(chmod);
    assert.equal(over.status, 3, over.out);
    const ran = readFileSync(join(m.home, "ran"), "utf8");
    assert.ok(ran.startsWith(`${data}/joining.`) && ran.endsWith("/bin/stillfail\n"), ran);
    assert.deepEqual(readdirSync(data).filter((n) => n.startsWith("joining.")), [], "not left behind");
    assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "old\n");
    assert.doesNotThrow(() => process.kill(pid, 0), "runs on");

    // Let in: joined as it runs, then updated as any other time.
    rmSync(join(m.home, "refuse"));
    writeFileSync(join(m.home, "said"), "");
    const joined = m.run(["k7m-4x2"]);
    assert.equal(joined.status, 0, joined.out);
    const lines = joined.said.split("\n");
    const at = (what: RegExp) => lines.findIndex((l) => what.test(l));
    assert.ok(at(/station enroll/) >= 0 && at(/station enroll/) < at(/station drained/) && at(/station drained/) < at(/launchctl bootout/), joined.said);
    assert.equal(lines.filter((l) => /station enroll/.test(l)).length, 1, joined.said);
    assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "new\n");
  } finally {
    if (pid) { try { process.kill(pid, "SIGKILL"); } catch {} }
    m.done();
  }
});

test("a station taken out of its workspace enrolls anew as it runs, and is then stopped and started, never left as up to date", () => {
  const m = machine();
  const data = join(m.home, ".stillfail");
  let pid = 0;
  try {
    mkdirSync(join(data, "mesh"), { recursive: true });
    mkdirSync(join(data, "run"), { recursive: true });
    assert.equal(m.run(["A".repeat(43)]).status, 0);
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin":"https://app.still.fail","workspace":"w1","removed_at":1700000000}');
    const fake = join(m.root, "stillfail-station");
    writeFileSync(fake, "#!/bin/sh\nwhile :; do sleep 0.2; done\n", { mode: 0o755 });
    pid = Number(execFileSync("sh", ["-c", `"${fake}" --data "${data}" </dev/null >/dev/null 2>&1 & echo $!`], { encoding: "utf8" }));
    writeFileSync(join(data, "run", "station.json"), `{"pid": ${pid}, "startedAt": 1700000000000}`);
    writeFileSync(join(m.home, "said"), "");
    const done = m.run(["A".repeat(43)]);
    assert.equal(done.status, 0, done.out);
    const lines = done.said.split("\n");
    const at = (what: RegExp) => lines.findIndex((l) => what.test(l));
    assert.ok(at(/station enroll/) >= 0 && at(/station enroll/) < at(/launchctl bootout/) && at(/launchctl bootout/) < at(/launchctl bootstrap/), done.said);
  } finally {
    if (pid) { try { process.kill(pid, "SIGKILL"); } catch {} }
    m.done();
  }
});

test("in a container a station taken out of its workspace is stopped once the machine enrolled anew, so its entrypoint starts the new release", () => {
  const m = machine("linux", false);
  const data = join(m.home, ".stillfail");
  const container = { STILLFAIL_CONTAINER: "1" };
  let pid = 0;
  try {
    assert.equal(m.run(["A".repeat(43)], container).status, 0);
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin":"https://app.still.fail","workspace":"w1","removed_at":1700000000}');
    writeFileSync(join(data, "app", "VERSION"), "old\n");
    assert.ok(!existsSync(join(data, "stillfail.pid")), "nothing but run/station.json says which it is");
    pid = running(m, data, true);
    writeFileSync(join(m.home, "said"), "");
    const done = m.run(["A".repeat(43)], container);
    assert.equal(done.status, 0, done.out);
    assert.match(done.said, /station enroll/);
    assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "new\n");
    assert.throws(() => process.kill(pid, 0), /ESRCH/, "the one that ran before is stopped");
    pid = 0;
  } finally {
    if (pid) { try { process.kill(pid, "SIGKILL"); } catch {} }
    m.done();
  }
});

test("the installer passes only the enrollment file path to the station CLI", () => {
  const script = installScript("https://ember.test");
  assert.match(script, /set -- "\$1" --token-file "\$token_file"/);
  assert.doesNotMatch(script, /cat "\$token_file"/);
});

test("an update hands over to the new release only when the running station says it can and its service is unchanged", () => {
  const script = installScript("https://ember.test");
  assert.match(script, /if \[ -n "\$pid" \] && \[ -z "\$anew" \] && \[ -n "\$\(said handoff\)" \] && \[ -n "\$\(said renew\)" \] && same_service && \[ -z "\$force_restart" \]; then/);
  // The caller's PATH is not a change: an update from another shell (an agent's, the station's own) still hands over.
  assert.match(script, /without_path\(\) \{ sed -e 's#<key>PATH<\/key><string>\[\^<\]\*<\/string>##' -e '\/\^Environment=PATH=\/d'/);
  assert.match(script, /kill -USR2 "\$pid"/);
  // Otherwise drained first (when it can be), then restarted as before.
  assert.match(script, /if \[ -z "\$handed" \] && \[ -n "\$pid" \] && \[ -z "\$anew" \] && \[ -n "\$\(said drain\)" \]/);
  assert.match(script, /kill -USR1 "\$pid"/);
  assert.match(script, /KillMode=process/);
  assert.match(script, /OOMPolicy=continue/);
});

test("an update started inside the station restarts it in the background, and one to the running release does nothing", () => {
  const script = installScript("https://ember.test");
  // The drain waits for the caller's own turn: waiting on it there would wait on itself.
  assert.match(script, /if \[ -z "\$handed" \] && \[ -n "\$pid" \] && inside_station; then/);
  assert.match(script, /set -m\n(  #.*\n)*  \( trap '' HUP[\s\S]*?my_lock_pid=\$\(cat "\$lock_dir\/pid"[\s\S]*?restart_and_finish\n  \) > "\$cur\/run\/update\.log" 2>&1 < \/dev\/null &\n  bg_pid=\$!/);
  assert.match(script, /cmp -s "\$tmp\/stillfail\/VERSION" "\$app\/VERSION" && same_service; \}; \} && \[ -z "\$force_restart" \]; then/);
});

test("the releases bucket serves the station's releases and the apps' builds, and nothing else", () => {
  assert.equal(releaseType("stillfail-station-linux-x64.tar.gz"), "application/gzip");
  assert.equal(releaseType("stillfail-station-linux-x64.tar.xz"), "application/x-xz");
  assert.equal(releaseType("beta/stillfail-station-darwin-arm64.tar.xz"), "application/x-xz");
  assert.equal(sharedRelease("stillfail-station-darwin-arm64.tar.xz"), true);
  assert.equal(sharedRelease("beta/stillfail-station-linux-arm64.tar.xz"), true);
  // The last release from before the rename, for installers from before it.
  assert.equal(releaseType("ember-station-linux-x64.tar.gz"), null);
  assert.equal(releaseType("other-station-linux-x64.tar.gz"), null);
  // The Node a release runs on, kept apart from it once per version, with its checksum.
  assert.equal(releaseType("node/node-v24.21.0-linux-x64.tar.gz"), "application/gzip");
  assert.equal(releaseType("node/node-v24.21.0-darwin-arm64.tar.gz.sha256"), "text/plain; charset=utf-8");
  assert.equal(releaseType("node/node-latest-linux-x64.tar.gz"), null);
  assert.equal(releaseType("node/other.tar.gz"), null);
  assert.equal(releaseType("desktop/stillfail-mac.yml"), "text/yaml; charset=utf-8");
  assert.equal(releaseType("desktop/stillfail-0.1.1092-arm64-mac.zip"), "application/zip");
  assert.equal(releaseType("desktop/stillfail-0.1.1092-arm64-mac.dmg"), "application/x-apple-diskimage");
  assert.equal(releaseType("desktop/monoid-beta-0.1.1092-arm64-mac.dmg"), "application/x-apple-diskimage");
  assert.equal(releaseType("desktop/stillfail-0.1.1092-arm64-mac.zip.blockmap"), "application/octet-stream");
  // The Mac app's own updater's feeds (the app's, in the Electron app's place), naming the zips above.
  assert.equal(releaseType("mac/latest.json"), "application/json");
  assert.equal(releaseType("mac/beta/latest.json"), "application/json");
  assert.equal(releaseType("mac/other/latest.json"), null);
  // and the Windows one's (the app's, the beta's first), naming the installers below.
  assert.equal(releaseType("win/latest.json"), "application/json");
  assert.equal(releaseType("win/beta/latest.json"), "application/json");
  assert.equal(releaseType("win/other/latest.json"), null);
  // The Windows app's: its feed (named by the channel alone), its installer and that one's blockmap.
  assert.equal(releaseType("desktop/stillfail.yml"), "text/yaml; charset=utf-8");
  assert.equal(releaseType("desktop/stillfail-beta.yml"), "text/yaml; charset=utf-8");
  assert.equal(releaseType("desktop/web/stillfail-beta-web.json"), "application/json");
  assert.equal(releaseType("desktop/web/stillfail-beta-web-0.1.3000.tar.gz"), "application/gzip");
  assert.equal(releaseType("desktop/web/../station.json"), null);
  assert.equal(releaseType("desktop/stillfail-0.1.2400-x64-win.exe"), "application/vnd.microsoft.portable-executable");
  assert.equal(releaseType("desktop/stillfail-beta-0.1.2400-x64-win.exe.blockmap"), "application/octet-stream");
  // Windows on ARM64's (desktop-win-arm64): its installer, its signature, its raw form and deltas, beside x64's; no
  // blockmap (no Electron app of its own ever had one)
  assert.equal(releaseType("desktop/stillfail-0.1.2400-arm64-win.exe"), "application/vnd.microsoft.portable-executable");
  assert.equal(releaseType("desktop/stillfail-beta-0.1.2400-arm64-win.exe.sig"), "application/json");
  assert.equal(releaseType("desktop/monoid-beta-0.1.2400-arm64-win.exe.raw.zst"), "application/zstd");
  assert.equal(releaseType("desktop/stillfail-0.1.2400-arm64-win.exe.from-2399.delta"), "application/octet-stream");
  assert.equal(releaseType("desktop/stillfail-beta-0.1.2400-arm64-win.exe.blockmap"), null);
  assert.equal(releaseType("desktop/stillfail-0.1.2400-riscv64-win.exe"), null);
  for (const feed of ["win-arm64/latest.json", "win-arm64/beta/latest.json", "win-arm64/mbui/latest.json"]) assert.equal(releaseType(feed), "application/json", feed);
  for (const feed of ["win-arm64/other/latest.json", "win-x86/latest.json", "win-arm64/beta/beta/latest.json"]) assert.equal(releaseType(feed), null, feed);
  assert.equal(releaseType("win/stillfail-mbui-8147-arm64-win.exe"), "application/vnd.microsoft.portable-executable");
  assert.equal(releaseType("desktop/other.yml"), null);
  // The old app's feed is not served: it is replaced by hand.
  assert.equal(releaseType("desktop/latest-mac.yml"), null);
  assert.equal(releaseType("desktop/ember-0.1.1092-arm64-mac.zip"), null);
  assert.equal(releaseType("desktop/other-mac.yml"), null);
  // The modules' packages are gone (with the station's modules): nothing under modules/.
  for (const file of ["modules/media/media.json", "modules/media/media-0.1.3600.tar.gz"]) assert.equal(releaseType(file), null, file);
  // The prebuilt native parts (scripts/native.ts prebuild / --publish-store), by part, target and key.
  assert.equal(releaseType("natives/shell-win32-x64-e873ee4f2e77b28f78c16a38.tar.gz"), "application/gzip");
  assert.equal(releaseType("natives/engine-win32-x64-95311552b24140105c1a54aa.tar.gz"), "application/gzip");
  assert.equal(releaseType("natives/shell-win32-arm64-4ba2cc5ac5d9329e644c1d6e.tar.gz"), "application/gzip");
  assert.equal(releaseType("natives/engine-win32-arm64-85a157ed45fbabe0ffa6a002.tar.gz"), "application/gzip");
  assert.equal(releaseType("natives/ghostty-vt-win32-arm64-48a70fb6d46d0e20a8b0ce0a.tar.gz"), "application/gzip");
  assert.equal(releaseType("natives/shell-apple-ios-arm64-8c6004703d257fe6647bfbf4.tar.gz"), "application/gzip");
  assert.equal(releaseType("natives/shell-apple-ios-sim-arm64-1f35f3549d224a71d4f46a5b.tar.gz"), "application/gzip");
  assert.equal(releaseType("natives/ghostty-vt-ios-arm64-8f7b0b02bd7ae453ab1000ef.tar.gz"), "application/gzip");
  for (const file of ["natives/shell-win32-x64-e873.tar.gz", "natives/shell-other-e873ee4f2e77b28f78c16a38.tar.gz", "natives/../station.json", "natives/x/shell-win32-x64-e873ee4f2e77b28f78c16a38.tar.gz"]) {
    assert.equal(releaseType(file), null, file);
  }
  // The relays' iroh-relay (.github/workflows/relay.yml), by the iroh commit it is built from.
  assert.equal(releaseType("relay/iroh-relay-43a6892ffe0689de0cf2545e3a8f3d567146b408-linux-x64"), "application/octet-stream");
  for (const file of ["relay/iroh-relay-43a6892f-linux-x64", "relay/iroh-relay-43a6892ffe0689de0cf2545e3a8f3d567146b408-darwin-arm64", "relay/../station.json"]) {
    assert.equal(releaseType(file), null, file);
  }
  assert.equal(releaseType("relay/dht-node-43a6892ffe0689de0cf2545e3a8f3d567146b408-linux-x64"), "application/octet-stream");
  assert.equal(releaseType("relay/dht-node-43a6892f-linux-x64"), null);
  assert.equal(releaseType("android/latest.json"), "application/json");
  assert.equal(releaseType("station.json"), "application/json");
  assert.equal(releaseType("android/stillfail-1124.apk"), "application/vnd.android.package-archive");
  // Builds from before the rename keep being served: the latest.json of then names them.
  assert.equal(releaseType("android/ember-890.apk"), null);
  // monoid's apps, in its own bucket
  for (const name of ["android/monoid-beta-7300.apk", "android/monoid-7300.apk", "desktop/monoid-beta-0.1.7300-arm64-mac.zip", "desktop/monoid-0.1.7300-x64-win.exe", "desktop/monoid-beta-0.1.7300-x64-win.exe.sig"]) {
    assert.notEqual(releaseType(name), null, name);
  }
  assert.equal(releaseType("android/other-890.apk"), null);
  assert.equal(releaseType("android/../secret"), null);
  assert.equal(releaseType("desktop/other.zip"), null);
  // Signed station included-changes manifests (channel-free, content-addressed).
  assert.equal(releaseType("station/included/11125-0123456789abcdef.json"), "application/json");
  assert.equal(sharedRelease("station/included/11125-0123456789abcdef.json"), true);
  assert.equal(releaseType("station/included/11125-bad.json"), null);
  assert.equal(sharedRelease("station/included/11125-bad.json"), false);
  // Independent slow release channel for stillfail-rescue.
  assert.equal(releaseType("rescue.json"), "application/json");
  assert.equal(sharedRelease("rescue.json"), true);
  assert.equal(releaseType("rescue/stillfail-rescue-0.1.12345-linux-x64"), "application/octet-stream");
  assert.equal(releaseType("rescue/stillfail-rescue-0.1.12345-linux-arm64"), "application/octet-stream");
  assert.equal(releaseType("rescue/stillfail-rescue-0.1.12345-darwin-arm64"), "application/octet-stream");
  assert.equal(releaseType("rescue/stillfail-rescue-0.1.12345-win32-x64.exe"), "application/vnd.microsoft.portable-executable");
  assert.equal(releaseType("rescue/stillfail-rescue-0.1.12345-win32-arm64.exe"), "application/vnd.microsoft.portable-executable");
  assert.equal(sharedRelease("rescue/stillfail-rescue-0.1.12345-linux-x64"), true);
  for (const bad of ["rescue/../station.json", "rescue/stillfail-rescue-0.1.12345-win32-x64", "rescue/stillfail-rescue-0.1.12345-win32-arm64", "rescue/stillfail-rescue-0.1.12345-win32-x86.exe", "rescue/other-linux-x64"]) {
    assert.equal(releaseType(bad), null, bad);
  }
});

test("install.sh does not short-circuit upToDate when OVERRIDE exists, and cleans app.before-replace on official update", () => {
  const script = installScript("https://ember.test");
  assert.match(script, /\[ ! -f "\$app\/OVERRIDE" \] && \[ -f "\$app\/VERSION" \] && \{ \[ -n "\$other_in" \] \|\| \{ cmp -s "\$tmp\/stillfail\/VERSION" "\$app\/VERSION"/);
  assert.match(script, /rm -rf "\$app\.old" "\$data\/app\.before-replace"/);
});

test("the Mac service preserves XML characters in its data directory and PATH", () => {
  const m = machine();
  try {
    const data = join(m.root, "station & <work>");
    const extra = join(m.root, "tools & <local>");
    const done = m.run(["tok"], { STILLFAIL_DATA: data, PATH: `${join(m.root, "stub")}:${extra}:/usr/bin:/bin:/usr/sbin:/sbin` });
    assert.equal(done.status, 0, done.out);
    // Parse the service launchd would read, rather than only checking the XML's spelling.
    const plist = JSON.parse(execFileSync("python3", ["-c", "import json, plistlib, sys; print(json.dumps(plistlib.load(open(sys.argv[1], 'rb'))))", join(m.home, "Library/LaunchAgents/fail.still.station.plist")], { encoding: "utf8" }));
    assert.deepEqual(plist.ProgramArguments, [join(data, "app/bin/stillfail"), "start"]);
    assert.equal(plist.EnvironmentVariables.STILLFAIL_DATA, data);
    assert.ok(plist.EnvironmentVariables.PATH.split(":").includes(extra));
    assert.equal(plist.StandardOutPath, join(data, "stillfail.log"));
    assert.equal(plist.StandardErrorPath, join(data, "stillfail.log"));
  } finally {
    m.done();
  }
});

test("in WSL the station runs without Windows' PATH, and Windows keeps WSL up from its sign-in on", () => {
  const m = machine("wsl");
  try {
    const done = m.run(["tok"], { WSL_DISTRO_NAME: "Ubuntu", PATH: `${join(m.root, "stub")}:/usr/bin:/bin:/mnt/c/Program Files/nodejs:/mnt/c/Windows` });
    assert.equal(done.status, 0, done.out);
    const unit = readFileSync(join(m.home, ".config/systemd/user/stillfail-station.service"), "utf8");
    const path = /^Environment=PATH=(.*)$/m.exec(unit)?.[1] ?? "";
    assert.match(path, /\/usr\/bin/);
    assert.doesNotMatch(path, /\/mnt\//, "none of Windows' directories");
    const keeper = join(m.root, "c/Users/kim/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/stillfail-station-Ubuntu.vbs");
    assert.equal(readFileSync(keeper, "utf8"), 'CreateObject("WScript.Shell").Run "wsl.exe -d ""Ubuntu"" --exec sleep 3153600000", 0, False\r\n');
    // Started now too, as at the next sign-in.
    assert.match(done.said, /cmd\.exe \/c wscript\.exe C:\\Users\\kim\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\stillfail-station-Ubuntu\.vbs/);
    assert.match(done.out, /stillfail-station-Ubuntu\.vbs/);
    assert.match(done.said, /systemctl --user enable stillfail-station\.service/);
  } finally {
    m.done();
  }
  const bare = machine("wsl", false);
  try {
    // No systemd: run in the background, and told how to turn it on (no keeper: nothing would start it with WSL).
    const done = bare.run(["tok"], { WSL_DISTRO_NAME: "Ubuntu" });
    assert.equal(done.status, 0, done.out);
    assert.match(done.out, /\/etc\/wsl\.conf/);
    assert.doesNotMatch(done.said, /wscript/);
  } finally {
    bare.done();
  }
  const linux = machine("linux");
  try {
    // Another Linux keeps its PATH as it is and hears nothing of WSL.
    const done = linux.run(["tok"], { PATH: `${join(linux.root, "stub")}:/usr/bin:/bin:/mnt/tools/bin` });
    assert.equal(done.status, 0, done.out);
    assert.match(readFileSync(join(linux.home, ".config/systemd/user/stillfail-station.service"), "utf8"), /^Environment=PATH=.*:\/mnt\/tools\/bin/m);
    // (its own words: the test's directory, named at random, may hold the letters too, as install-test-6JZWSL did)
    assert.doesNotMatch(done.out.replaceAll(linux.root, ""), /WSL/);
  } finally {
    linux.done();
  }
});

test("a directory it writes in that a sudo made root's stops the install before the download, saying how to give it back", { skip: process.getuid?.() === 0 && "root writes anywhere" }, () => {
  const m = machine("linux");
  try {
    // ~/.config made by an earlier sudo command (2026-11-17: mkdir's "Permission denied" once the machine had joined).
    mkdirSync(join(m.home, ".config"));
    chmodSync(join(m.home, ".config"), 0o555);
    const done = m.run(["tok"]);
    assert.equal(done.status, 1, done.out);
    assert.match(done.out, new RegExp(`无法写入 ${join(m.home, ".config")}：.*sudo chown -R \\S+ ${join(m.home, ".config")}`));
    // Nothing done yet: not downloaded, not joined.
    assert.doesNotMatch(done.said, /curl|enroll/);
    assert.ok(!existsSync(join(m.home, ".stillfail", "app")));
    chmodSync(join(m.home, ".config"), 0o755);
    assert.equal(m.run(["tok"]).status, 0);
  } finally {
    chmodSync(join(m.home, ".config"), 0o755);
    m.done();
  }
});

test("with both places there the new one is used and the old one left; a fresh machine gets only the new one", () => {
  const both = machine();
  try {
    mkdirSync(join(both.home, ".ember"), { recursive: true });
    writeFileSync(join(both.home, ".ember", "config.json"), "old");
    mkdirSync(join(both.home, ".stillfail", "mesh"), { recursive: true });
    writeFileSync(join(both.home, ".stillfail", "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    const done = both.run();
    assert.equal(done.status, 0, done.out);
    assert.ok(lstatSync(join(both.home, ".ember")).isDirectory());
    assert.equal(readFileSync(join(both.home, ".ember", "config.json"), "utf8"), "old");
    assert.ok(existsSync(join(both.home, ".stillfail", "app", "VERSION")));
  } finally {
    both.done();
  }
  const fresh = machine();
  try {
    const done = fresh.run(["tok"]);
    assert.equal(done.status, 0, done.out);
    assert.ok(existsSync(join(fresh.home, ".stillfail", "app", "VERSION")));
    assert.ok(!existsSync(join(fresh.home, ".ember")));
    assert.match(done.said, /stillfail station enroll https:\/\/app\.still\.fail tok --stay/);
  } finally {
    fresh.done();
  }
});

test("monoid's installer goes on with the still.fail station already here, whatever is left of it, never a second beside it", () => {
  const monoid = installScript("https://app.monoid.build");
  const left: Record<string, (home: string) => void> = {
    "in a workspace": (home) => {
      mkdirSync(join(home, ".stillfail", "mesh"), { recursive: true });
      writeFileSync(join(home, ".stillfail", "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    },
    // (one that only runs tasks in a workspace it joined is a whole one still)
    ...Object.fromEntries([2, 0].map((indent) => [`in two workspaces, indent ${indent}`, (home: string) => {
      mkdirSync(join(home, ".stillfail", "mesh"), { recursive: true });
      writeFileSync(join(home, ".stillfail", "mesh", "cloud.json"), JSON.stringify({ origin: "https://app.still.fail", workspace: "w1", workspace_name: 'a "rig": {', joined: [{ workspace: "w2", rig: { owner: "u2" } }] }, null, indent));
    }])),
    "run by the app alone": (home) => mkdirSync(join(home, ".stillfail", "bundled", "1500"), { recursive: true }),
    "its data on another disk": (home) => {
      mkdirSync(join(home, "disk"));
      symlinkSync(join(home, "disk"), join(home, ".stillfail"));
    },
  };
  for (const [what, put] of Object.entries(left)) {
    const m = machine();
    try {
      put(m.home);
      const done = m.run(["tok"], {}, monoid);
      const old = join(m.home, ".stillfail");
      assert.equal(done.status, 0, `${what}: ${done.out}`);
      assert.ok(existsSync(join(old, "app", "VERSION")), what);
      assert.ok(!existsSync(join(m.home, ".monoid")), `${what}: no second station`);
      assert.ok(done.said.includes(`data=${old} stillfail station enroll https://app.monoid.build tok --stay`), `${what}: ${done.said}`);
      assert.ok(existsSync(join(m.home, "Library", "LaunchAgents", "fail.still.station.plist")), what);
      assert.ok(!existsSync(join(m.home, "Library", "LaunchAgents", "build.monoid.station.plist")), what);
      assert.ok(done.out.includes(`STILLFAIL_DATA=${join(m.home, ".monoid")}`), `${what}: how to have one apart is said`);
      assert.match(done.out, /已有 still\.fail 的 station.*命令仍是 stillfail/, `${what}: whose station and command it is`);
    } finally {
      m.done();
    }
  }
});

test("monoid's installer keeps to ~/.monoid where it has a station, on a fresh machine and for one that only runs tasks", () => {
  const monoid = installScript("https://app.monoid.build");
  const still = (home: string) => {
    mkdirSync(join(home, ".stillfail", "mesh"), { recursive: true });
    writeFileSync(join(home, ".stillfail", "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
  };
  const cases: Record<string, { put: (home: string) => void; args: string[] }> = {
    "both there": {
      put: (home) => {
        still(home);
        mkdirSync(join(home, ".monoid", "mesh"), { recursive: true });
        writeFileSync(join(home, ".monoid", "mesh", "cloud.json"), '{"origin": "https://app.monoid.build"}');
      },
      args: ["tok"],
    },
    fresh: { put: () => {}, args: ["tok"] },
    // (a directory with nothing of a station in it is none)
    "an empty ~/.stillfail": { put: (home) => mkdirSync(join(home, ".stillfail")), args: ["tok"] },
    "only runs tasks": { put: still, args: ["tok", "rig:9d2e6a41c07b"] },
    // (what is there only runs tasks: a whole station is one apart; the file on one line, over many, and laid out by hand)
    ...Object.fromEntries([(t: string) => t, (t: string) => JSON.stringify(JSON.parse(t), null, 2), (t: string) => t.replace('"rig":{', '"rig"\t\r\n :\n\t{')].map((laid, i) => [`a ~/.stillfail that only runs tasks, laid out ${i}`, {
      put: (home: string) => {
        still(home);
        const cloud = { origin: "https://app.still.fail", workspace: "w1", workspace_name: 'ends in \\ and "[', peers: [{ id: "p1" }], rig: { owner: "u1" } };
        writeFileSync(join(home, ".stillfail", "mesh", "cloud.json"), laid(JSON.stringify(cloud)));
      },
      args: ["tok"],
    }])),
    // (a home copied from a Linux: its service is none of this Mac's)
    "another system's service": {
      put: (home) => {
        mkdirSync(join(home, ".config", "systemd", "user"), { recursive: true });
        writeFileSync(join(home, ".config", "systemd", "user", "stillfail-station.service"), "");
      },
      args: ["tok"],
    },
  };
  for (const [what, { put, args }] of Object.entries(cases)) {
    const m = machine();
    try {
      put(m.home);
      const done = m.run(args, {}, monoid);
      assert.equal(done.status, 0, `${what}: ${done.out}`);
      assert.ok(existsSync(join(m.home, ".monoid", "app", "VERSION")), what);
      assert.ok(!existsSync(join(m.home, ".stillfail", "app")), what);
    } finally {
      m.done();
    }
  }
});

test("another product's station is installed beside still.fail's where STILLFAIL_DATA says: its own data, command and service", () => {
  const both = machine();
  try {
    mkdirSync(join(both.home, ".stillfail", "mesh"), { recursive: true });
    writeFileSync(join(both.home, ".stillfail", "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    const done = both.run(["tok"], { STILLFAIL_DATA: join(both.home, ".monoid") }, installScript("https://app.monoid.build"));
    assert.equal(done.status, 0, done.out);
    assert.ok(existsSync(join(both.home, ".monoid", "app", "VERSION")));
    assert.ok(!existsSync(join(both.home, ".stillfail", "app")), "still.fail's left as it was");
    assert.equal(readlinkSync(join(both.home, ".local", "bin", "monoid")), join(both.home, ".monoid", "app", "bin", "stillfail"));
    assert.ok(!existsSync(join(both.home, ".local", "bin", "stillfail")) && !existsSync(join(both.home, ".local", "bin", "ember")));
    const plist = readFileSync(join(both.home, "Library", "LaunchAgents", "build.monoid.station.plist"), "utf8");
    assert.match(plist, new RegExp(`<key>STILLFAIL_DATA</key><string>${join(both.home, ".monoid")}</string>`));
    assert.ok(!existsSync(join(both.home, "Library", "LaunchAgents", "fail.still.station.plist")));
    // enrolled in its own data, not still.fail's: called as `stillfail`, the command would take ~/.stillfail
    assert.ok(done.said.includes(`data=${join(both.home, ".monoid")} stillfail station enroll https://app.monoid.build tok --stay`), done.said);
    // still.fail's service is never stopped for it
    assert.doesNotMatch(done.said, /launchctl bootout \S*fail\.still\.station|org\.3720\.ember\.station/);
  } finally {
    both.done();
  }
});

test("the release says which channel it came from, for the station to go back from the beta", () => {
  const m = machine();
  try {
    const beta = m.run(["tok"], { STILLFAIL_CHANNEL: "beta" });
    assert.equal(beta.status, 0, beta.out);
    assert.match(beta.said, /curl .*\/releases\/beta\/stillfail-station-darwin-arm64\.tar\.xz/);
    assert.equal(readFileSync(join(m.home, ".stillfail", "app", "CHANNEL"), "utf8"), "beta\n");
    // In a workspace now: updated without a token, on a channel it does not know (the stable one).
    mkdirSync(join(m.home, ".stillfail", "mesh"), { recursive: true });
    writeFileSync(join(m.home, ".stillfail", "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    const stable = m.run([], { STILLFAIL_CHANNEL: "anything" });
    assert.equal(stable.status, 0, stable.out);
    assert.equal(readFileSync(join(m.home, ".stillfail", "app", "CHANNEL"), "utf8"), "stable\n");
  } finally {
    m.done();
  }
});

test("a handover the new release cannot take leaves the station running on the old release, not restarted", () => {
  const m = machine();
  const data = join(m.home, ".stillfail");
  let pid = 0;
  try {
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    assert.equal(m.run().status, 0, "installed, with its service");
    writeFileSync(join(data, "app", "VERSION"), "old\n");
    // The running station, as ps tells it: asked to hand over (SIGUSR2), it says its new Node did not come up.
    const fake = join(m.root, "stillfail-station");
    writeFileSync(
      fake,
      `#!/bin/sh\ntrap 'echo "the new release did not start" > "${data}/run/handoff-failed"' USR2\ntouch "${m.root}/listening"\nwhile :; do sleep 0.2; done\n`,
      { mode: 0o755 },
    );
    // Not this process's child (the installer runs while this waits, so none is reaped here): one that has ended goes.
    pid = Number(execFileSync("sh", ["-c", `"${fake}" --data "${data}" </dev/null >/dev/null 2>&1 & echo $!`], { encoding: "utf8" }));
    while (!existsSync(join(m.root, "listening"))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    mkdirSync(join(data, "run"), { recursive: true });
    const said = `{"pid": ${pid}, "startedAt": 1700000000000, "handoff": 1, "drain": 1, "renew": 1}`;
    writeFileSync(join(data, "run", "station.json"), said);
    writeFileSync(join(m.home, "said"), "");

    const update = m.run();
    assert.equal(update.status, 1, update.out);
    assert.match(update.out, /the new release did not start/);
    assert.match(update.out, /无法交接.*station 继续使用原版本运行|Couldn't hand over.*keeps running the previous version/);
    assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "old\n", "the old release back in its place");
    assert.ok(!existsSync(join(data, "app.old")) && !existsSync(join(data, "app.failed")));
    assert.ok(process.kill(pid, 0), "the station still runs");
    assert.doesNotMatch(update.said, /launchctl (bootout|bootstrap)/, "and is not restarted");
    assert.equal(readFileSync(join(data, "run", "station.json"), "utf8"), said);
  } finally {
    if (pid) { try { process.kill(pid, "SIGKILL"); } catch {} }
    m.done();
  }
});

test("a station whose launcher would not become the new release's own is restarted once, not handed over", () => {
  const m = machine();
  const data = join(m.home, ".stillfail");
  let pid = 0;
  try {
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    assert.equal(m.run().status, 0, "installed, with its service");
    writeFileSync(join(data, "app", "VERSION"), "old\n");
    // A launcher from before (its station.json says no renew): it hands over to new Nodes, itself never changed.
    const fake = join(m.root, "stillfail-station");
    writeFileSync(
      fake,
      `#!/bin/sh\ntrap 'echo handover >> "${m.root}/told"' USR2\ntrap 'echo drain >> "${m.root}/told"; echo idle > "${data}/run/drained"' USR1\ntouch "${m.root}/listening"\nwhile :; do sleep 0.2; done\n`,
      { mode: 0o755 },
    );
    pid = Number(execFileSync("sh", ["-c", `"${fake}" --data "${data}" </dev/null >/dev/null 2>&1 & echo $!`], { encoding: "utf8" }));
    while (!existsSync(join(m.root, "listening"))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    mkdirSync(join(data, "run"), { recursive: true });
    writeFileSync(join(data, "run", "station.json"), `{"pid": ${pid}, "startedAt": 1700000000000, "handoff": 1, "drain": 1, "channel": 1}`);
    writeFileSync(join(m.home, "said"), "");

    const update = m.run();
    assert.equal(update.status, 0, update.out);
    assert.equal(readFileSync(join(m.root, "told"), "utf8"), "drain\n", "drained, never asked to hand over");
    assert.match(update.said, /launchctl bootout/);
    assert.match(update.said, /launchctl bootstrap/);
    assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "new\n");
  } finally {
    if (pid) { try { process.kill(pid, "SIGKILL"); } catch {} }
    m.done();
  }
});

// still.fail's container (station/docker): its entrypoint runs the station, starting it again whenever it ends, once
// no install holds run/install.lock.
test("in still.fail's container the installer starts no station, and a restart only ends the running one, the entrypoint starting the new release", () => {
  const m = machine("linux", false);
  const data = join(m.home, ".stillfail");
  const container = { STILLFAIL_CONTAINER: "1" };
  let pid = 0;
  try {
    const fresh = m.run(["tok"], container);
    assert.equal(fresh.status, 0, fresh.out);
    assert.match(fresh.said, /stillfail station enroll https:\/\/app\.still\.fail tok --stay/);
    assert.doesNotMatch(fresh.said, /stillfail start/, "started by the entrypoint, not here");
    assert.ok(!existsSync(join(data, "stillfail.pid")));
    assert.match(fresh.out, /still\.fail 的容器|still\.fail's container/);
    assert.doesNotMatch(fresh.out, /systemd/);

    // A launcher from before (no renew): restarted, by ending it; the entrypoint starts the new release.
    writeFileSync(join(data, "app", "VERSION"), "old\n");
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    const fake = join(m.root, "stillfail-station");
    writeFileSync(
      fake,
      `#!/bin/sh\ntrap 'echo drain >> "${m.root}/told"; echo idle > "${data}/run/drained"' USR1\ntrap 'echo end >> "${m.root}/told"; exit 0' TERM\ntouch "${m.root}/listening"\nwhile :; do sleep 0.2; done\n`,
      { mode: 0o755 },
    );
    pid = Number(execFileSync("sh", ["-c", `"${fake}" --data "${data}" </dev/null >/dev/null 2>&1 & echo $!`], { encoding: "utf8" }));
    while (!existsSync(join(m.root, "listening"))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    mkdirSync(join(data, "run"), { recursive: true });
    writeFileSync(join(data, "run", "station.json"), `{"pid": ${pid}, "startedAt": 1700000000000, "handoff": 1, "drain": 1}`);
    writeFileSync(join(m.home, "said"), "");

    // A new code on the volume before its station runs, over (exit 3): said on to the entrypoint, nothing changed.
    const receipt = readFileSync(join(data, "run", "station.json"), "utf8");
    rmSync(join(data, "run", "station.json"));
    writeFileSync(join(m.home, "refuse"), "3");
    const over = m.run(["k7m-4x2"], container);
    assert.equal(over.status, 3, over.out);
    assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "old\n");
    rmSync(join(m.home, "refuse"));
    writeFileSync(join(data, "run", "station.json"), receipt);
    writeFileSync(join(m.home, "said"), "");

    const update = m.run([], container);
    assert.equal(update.status, 0, update.out);
    assert.equal(readFileSync(join(m.root, "told"), "utf8"), "drain\nend\n", "drained, then ended");
    assert.doesNotMatch(update.said, /stillfail start/);
    assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "new\n");
    assert.ok(!existsSync(join(data, "run", "install.lock")), "the lock let go of, for the entrypoint to start it");
  } finally {
    if (pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    m.done();
  }
});

// Two at once (the station updating itself as CI's `stillfail update` ran, 2026-11-04) each put aside the app the other
// had just put in, and the release that could not start was put back as the old one.
test("an install waits for the one under way, and takes over one whose installer is gone", () => {
  const m = machine();
  const data = join(m.home, ".stillfail");
  try {
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    assert.equal(m.run().status, 0, "installed, with its service");
    const lock = join(data, "run", "install.lock");

    // Another install under way: this one does nothing until it has ended.
    writeFileSync(join(data, "app", "VERSION"), "old\n");
    writeFileSync(join(m.home, "said"), "");
    mkdirSync(lock);
    const other = execFileSync("sh", ["-c", `(sleep 1; echo "the other install ended" >> "${m.home}/said"; rm -rf "${lock}") </dev/null >/dev/null 2>&1 & echo $!`], { encoding: "utf8" });
    writeFileSync(join(lock, "pid"), other);
    let update = m.run();
    assert.equal(update.status, 0, update.out);
    const ended = update.said.indexOf("the other install ended");
    assert.ok(ended >= 0 && ended < update.said.indexOf("launchctl bootout"), update.said);
    assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "new\n");
    assert.ok(!existsSync(lock), "and let go of when done");

    // One whose installer is gone (killed mid-way): taken over.
    writeFileSync(join(data, "app", "VERSION"), "old\n");
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), execFileSync("sh", ["-c", "sh -c 'exit 0' & echo $!; wait"], { encoding: "utf8" }));
    update = m.run();
    assert.equal(update.status, 0, update.out);
    assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "new\n");
    assert.ok(!existsSync(lock));
  } finally {
    m.done();
  }
});

const sha256Of = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

test("the installer a release carries names the product of the cloud it is told, and the command its station has", () => {
  const monoid = "https://app.monoid.build";
  const cases: [origin: string, home: string, name: string, command: string][] = [
    ["https://app.still.fail", ".stillfail", "still.fail", "stillfail"],
    [monoid, ".monoid", "monoid", "monoid"],
    // (come from still.fail: monoid's now, its command still.fail's as before)
    [monoid, ".stillfail", "monoid", "stillfail"],
  ];
  for (const [origin, home, name, command] of cases) {
    const what = `${origin} ~/${home}`;
    const m = machine();
    let pid = 0;
    try {
      const data = join(m.home, home);
      mkdirSync(join(data, "mesh"), { recursive: true });
      writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin }));
      const update = () => m.run([], { STILLFAIL_ORIGIN: origin, STILLFAIL_DATA: data, STILLFAIL_INSTALL_LANG: "en" }, bundledInstallScript("en"));
      const installed = update();
      assert.equal(installed.status, 0, `${what}: ${installed.out}`);
      assert.ok(installed.out.includes(`Downloading ${name} station`), `${what}: ${installed.out}`);
      assert.ok(installed.out.includes(`${name} station is installed`) || installed.out.includes(`${name} station updated`), `${what}: ${installed.out}`);
      assert.ok(installed.out.includes(`Status: ${command} status`), `${what}: ${installed.out}`);
      // (running, as what is up to date is)
      const fake = join(m.root, "stillfail-station");
      writeFileSync(fake, `#!/bin/sh\ntouch "${m.root}/listening"\nwhile :; do sleep 0.2; done\n`, { mode: 0o755 });
      pid = Number(execFileSync("sh", ["-c", `"${fake}" --data "${data}" </dev/null >/dev/null 2>&1 & echo $!`], { encoding: "utf8" }));
      while (!existsSync(join(m.root, "listening"))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      mkdirSync(join(data, "run"), { recursive: true });
      writeFileSync(join(data, "run", "station.json"), `{"pid": ${pid}, "startedAt": 1700000000000}`);
      const again = update();
      assert.ok(again.out.includes(`${name} station is already up to date`), `${what}: ${again.out}`);
      if (name !== "still.fail") assert.doesNotMatch(installed.out + again.out, /still\.fail/, what);
    } finally {
      if (pid > 0) process.kill(pid);
      m.done();
    }
  }
});

test("a station updating itself installs only the release its signed words name, by that release's own installer", () => {
  const m = machine();
  const data = join(m.home, ".stillfail");
  try {
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    // The release carries its installer (scripts/installers.ts), here one that says it ran and what it was handed.
    const own = bundledInstallScript("zh").replace("set -eu\n", 'set -eu\necho "its own installer: $STILLFAIL_INSTALLER_HANDED $(basename "$STILLFAIL_ARCHIVE")" >> "$HOME/said"\n');
    const release = join(m.root, "release", "stillfail");
    writeFileSync(join(release, "bin", "install.zh.sh"), own);
    execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", join(m.root, "release"), "stillfail"]);
    const sha = sha256Of(join(m.root, "release.tar.gz"));
    const bundled = bundledInstallScript("zh");
    const told = { STILLFAIL_ORIGIN: "https://releases.test", STILLFAIL_INSTALL_LANG: "zh" };

    // Not where the station names (no STILLFAIL_ORIGIN): nothing.
    assert.notEqual(m.run([], {}, bundled).status, 0);
    // A download that is not the signed release: not installed.
    const bad = m.run([], { ...told, STILLFAIL_RELEASE_SHA256: "0".repeat(64) }, bundled);
    assert.equal(bad.status, 1, bad.out);
    assert.match(bad.out, /与签名不符/);
    assert.ok(!existsSync(join(data, "app")), "nothing installed");
    assert.match(bad.said, /curl .*https:\/\/releases\.test\/releases\/stillfail-station-darwin-arm64\.tar\.gz/);

    // The signed one: downloaded once, then installed by the installer it carries, handed the download.
    writeFileSync(join(m.home, "said"), "");
    const good = m.run([], { ...told, STILLFAIL_RELEASE_SHA256: sha }, bundled);
    assert.equal(good.status, 0, good.out);
    assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "new\n");
    assert.match(good.said, /its own installer: 1 stillfail\.tar\.gz/);
    assert.equal(good.said.match(/^curl /gm)?.length, 1, good.said);
    // The download it was handed is gone with its directory.
    assert.deepEqual(readdirSync("/tmp").filter((f) => f.startsWith("stillfail-handed.") && existsSync(join("/tmp", f, "stillfail.tar.gz")) && sha256Of(join("/tmp", f, "stillfail.tar.gz")) === sha), []);
  } finally {
    m.done();
  }
});

test("a download broken on the way (curl's exit 35, a gateway's 503) is tried again; a refusal, or one broken every time, fails the install", () => {
  /// curl answering, in turn, `said`: "35" a TLS connection broken (SSL_ERROR_SYSCALL), an HTTP status as curl -f
  /// fails on it (exit 22, the status written by -w), "ok" the release written to -o; "ok" once they run out.
  const answering = (m: ReturnType<typeof machine>, said: string[]) => {
    writeFileSync(join(m.root, "answers"), said.join("\n") + "\n");
    writeFileSync(join(m.root, "stub", "curl"), `#!/bin/sh
echo "curl $*" >> "$HOME/said"
now=$(head -n 1 "${join(m.root, "answers")}"); sed -i.x 1d "${join(m.root, "answers")}"
case "\${now:-ok}" in
  35) echo "curl: (35) LibreSSL SSL_connect: SSL_ERROR_SYSCALL in connection to app.still.fail:443" >&2; exit 35 ;;
  [0-9][0-9][0-9]) printf %s "$now"; exit 22 ;;
esac
while [ $# -gt 0 ]; do [ "$1" = -o ] && cp "${join(m.root, "release.tar.gz")}" "$2"; shift; done
printf 200
`, { mode: 0o755 });
  };
  const pauses = { STILLFAIL_DOWNLOAD_PAUSES: "0 0 0" };
  for (const [name, said, ok, tries, agains] of [
    ["broken twice", ["35", "35"], true, 3, 2],
    ["a gateway's 503, then broken", ["503", "35"], true, 3, 2],
    ["broken every time", ["35", "35", "35", "35"], false, 4, 3],
    ["not found (.tar.xz falls back to .tar.gz)", ["404", "404"], false, 2, 0],
    ["tar.xz 404 falls back to tar.gz", ["404"], true, 2, 0],
    ["a server's error", ["500"], false, 1, 0],
  ] as const) {
    const m = machine();
    try {
      answering(m, [...said]);
      const done = m.run(["tok"], pauses);
      assert.equal(done.status === 0, ok, `${name}: ${done.out}`);
      assert.equal(done.said.match(/^curl /gm)?.length, tries, `${name}: ${done.said}`);
      assert.equal(done.out.match(/下载中断，0 秒后重试/g)?.length ?? 0, agains, `${name}: ${done.out}`);
      // (what to do, said last: after curl's own words)
      const told = /没能从 https:\/\/app\.still\.fail 下载 still\.fail station。检查网络后，重新运行安装命令\s*$/;
      assert.equal(told.test(done.out), !ok, `${name}: ${done.out}`);
      assert.equal(existsSync(join(m.home, ".stillfail", "app", "VERSION")), ok, name);
    } finally {
      m.done();
    }
  }
});

test("an install that cannot download says from where and what to do, by the name of its cloud's product", () => {
  for (const [origin, name] of [["https://app.still.fail", "still.fail"], ["https://app.monoid.build", "monoid"]] as const) {
    const m = machine();
    try {
      writeFileSync(join(m.root, "stub", "curl"), "#!/bin/sh\necho 'curl: (6) Could not resolve host' >&2\nexit 6\n", { mode: 0o755 });
      const done = m.run(["tok"], { STILLFAIL_DOWNLOAD_PAUSES: "0" }, installScript(origin, "stable", "en"));
      assert.equal(done.status, 1, done.out);
      assert.ok(done.out.endsWith(`Couldn't download the ${name} station from ${origin}. Check the network, then run the install command again\n`), done.out);
      if (name !== "still.fail") assert.doesNotMatch(done.out, /still\.fail/);
    } finally {
      m.done();
    }
  }
});

test("a station updating itself downloads its build's own archive, never what the channel's name holds by then", () => {
  /// A cloud whose files are `served` (path under /releases/ → the file it serves, or an HTTP status it fails with);
  /// curl's stand-in says what it was asked and answers as the cloud would.
  const cloud = (m: ReturnType<typeof machine>, served: Record<string, string | number>) => {
    writeFileSync(join(m.root, "served"), Object.entries(served).map(([path, what]) => `${path} ${what}`).join("\n") + "\n");
    writeFileSync(join(m.root, "stub", "curl"), `#!/bin/sh
echo "curl $*" >> "$HOME/said"
url=""; out=""
while [ $# -gt 0 ]; do case "$1" in https://*) url=$1 ;; -o) out=$2; shift ;; esac; shift; done
what=$(awk -v p="\${url#https://releases.test/releases/}" '$1 == p { print $2 }' "${join(m.root, "served")}")
case "$what" in
  '') printf 404; exit 22 ;;
  [0-9][0-9][0-9]) printf %s "$what"; exit 22 ;;
esac
cp "$what" "$out"
printf 200
`, { mode: 0o755 });
  };
  const pauses = { STILLFAIL_DOWNLOAD_PAUSES: "0 0 0" };
  for (const channel of ["beta", "stable"] as const) {
    const named = `${channel === "beta" ? "beta/" : ""}stillfail-station-darwin-arm64.tar.gz`;
    for (const [name, own, ok, asked] of [
      // A newer release put under the channel's name while this one updates: its own archive still installs at once.
      ["the channel's name already holds a newer release", "ok", true, ["own"]],
      // An archive kept by no name yet (pruned, or a cloud from before): the channel's name, as before.
      ["its own archive not kept", 404, true, ["own", "named"]],
      ["the cloud failing its own archive", 500, false, ["own"]],
    ] as const) {
      const m = machine();
      const data = join(m.home, ".stillfail");
      try {
        mkdirSync(join(data, "mesh"), { recursive: true });
        writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
        const signed = join(m.root, "release.tar.gz");
        const sha = sha256Of(signed);
        // What the channel's name holds: the signed release, or (once a newer one is out) another one.
        const newer = join(m.root, "newer.tar.gz");
        writeFileSync(join(m.root, "release", "stillfail", "VERSION"), "newer\n");
        execFileSync("tar", ["-czf", newer, "-C", join(m.root, "release"), "stillfail"]);
        const ownPath = `station/archive/${channel}/8164-${sha}-darwin-arm64.tar.gz`;
        cloud(m, { [ownPath]: own === "ok" ? signed : own, [named]: own === "ok" ? newer : signed });
        const told = { STILLFAIL_ORIGIN: "https://releases.test", STILLFAIL_INSTALL_LANG: "zh", STILLFAIL_CHANNEL: channel, STILLFAIL_RELEASE_SHA256: sha, STILLFAIL_RELEASE_BUILD: "8164", ...pauses };
        const done = m.run([], told, bundledInstallScript("zh"));
        assert.equal(done.status === 0, ok, `${channel}, ${name}: ${done.out}`);
        const urls = [...done.said.matchAll(/^curl .*?(https:\/\/\S+)/gm)].map((u) => u[1]);
        assert.deepEqual(urls, asked.map((a) => `https://releases.test/releases/${a === "own" ? ownPath : named}`), `${channel}, ${name}: ${done.said}`);
        if (ok) assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "new\n", `${channel}, ${name}`);
        else assert.ok(!existsSync(join(data, "app")), `${channel}, ${name}: nothing installed`);
        assert.doesNotMatch(done.out, /与签名不符/, `${channel}, ${name}`);
      } finally {
        m.done();
      }
    }
  }
  // A build that is no number (or none): never put in a path; the channel's name, as before.
  for (const build of ["../123", "12a", "", "8164\n", "8164\n/x"]) {
    const m = machine();
    try {
      mkdirSync(join(m.home, ".stillfail", "mesh"), { recursive: true });
      writeFileSync(join(m.home, ".stillfail", "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
      const sha = sha256Of(join(m.root, "release.tar.gz"));
      cloud(m, { "stillfail-station-darwin-arm64.tar.gz": join(m.root, "release.tar.gz") });
      const done = m.run([], { STILLFAIL_ORIGIN: "https://releases.test", STILLFAIL_INSTALL_LANG: "zh", STILLFAIL_RELEASE_SHA256: sha, STILLFAIL_RELEASE_BUILD: build, ...pauses }, bundledInstallScript("zh"));
      assert.equal(done.status, 0, `${JSON.stringify(build)}: ${done.out}`);
      assert.deepEqual([...done.said.matchAll(/^curl .*?(https:\/\/\S+)/gm)].map((u) => u[1]), ["https://releases.test/releases/stillfail-station-darwin-arm64.tar.gz"], `${JSON.stringify(build)}: ${done.said}`);
    } finally {
      m.done();
    }
  }
  // A hash that is not one (upper case, a newline after it): no archive of its own asked for either.
  for (const hash of ["A".repeat(64), "a".repeat(64) + "\n", "a".repeat(63) + "\n"]) {
    const m = machine();
    try {
      mkdirSync(join(m.home, ".stillfail", "mesh"), { recursive: true });
      writeFileSync(join(m.home, ".stillfail", "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
      cloud(m, { "stillfail-station-darwin-arm64.tar.gz": join(m.root, "release.tar.gz") });
      const done = m.run([], { STILLFAIL_ORIGIN: "https://releases.test", STILLFAIL_INSTALL_LANG: "zh", STILLFAIL_RELEASE_SHA256: hash, STILLFAIL_RELEASE_BUILD: "8164", ...pauses }, bundledInstallScript("zh"));
      assert.equal(done.status, 1, `${JSON.stringify(hash)}: ${done.out}`);
      assert.deepEqual([...done.said.matchAll(/^curl .*?(https:\/\/\S+)/gm)].map((u) => u[1]), ["https://releases.test/releases/stillfail-station-darwin-arm64.tar.gz"], `${JSON.stringify(hash)}: ${done.said}`);
    } finally {
      m.done();
    }
  }
});

test("a station hands its installer the release's raw tar a delta made: checked by its hash, unpacked and handed on, nothing downloaded", () => {
  const m = machine();
  const data = join(m.home, ".stillfail");
  try {
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    const own = bundledInstallScript("zh").replace("set -eu\n", 'set -eu\necho "its own installer: $STILLFAIL_INSTALLER_HANDED $STILLFAIL_RELEASE_SHA256" >> "$HOME/said"\n');
    const release = join(m.root, "release", "stillfail");
    writeFileSync(join(release, "bin", "install.zh.sh"), own);
    // The tar itself (station/src/updates/release.ts: what a delta makes), under the name a handed archive has.
    execFileSync("tar", ["-cf", join(m.root, "release.tar"), "-C", join(m.root, "release"), "stillfail"]);
    const sha = sha256Of(join(m.root, "release.tar"));
    const handed = mkdtempSync(join(tmpdir(), "stillfail-handed."));
    writeFileSync(join(handed, "stillfail.tar.gz"), readFileSync(join(m.root, "release.tar")));
    const told = { STILLFAIL_ORIGIN: "https://releases.test", STILLFAIL_INSTALL_LANG: "zh", STILLFAIL_RELEASE_SHA256: sha, STILLFAIL_ARCHIVE: join(handed, "stillfail.tar.gz") };
    const done = m.run([], told, bundledInstallScript("zh"));
    assert.equal(done.status, 0, done.out);
    assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "new\n");
    assert.match(done.said, new RegExp(`its own installer: 1 ${sha}`), "handed on with the same hash");
    assert.doesNotMatch(done.said, /^curl /m, "nothing downloaded");
    assert.ok(!existsSync(handed), "taken, its directory removed");
  } finally {
    m.done();
  }
});

test("a station updating itself runs on the Node its signed words name, the machine's own only when it is that one", () => {
  const m = machine();
  const data = join(m.home, ".stillfail");
  try {
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    const release = join(m.root, "release", "stillfail");
    writeFileSync(join(release, "NODE_VERSION"), "24.21.0\n");
    execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", join(m.root, "release"), "stillfail"]);
    // The Node, as node-dist.sh keeps it (bin/node in a tarball): a stand-in that says its version.
    const dist = join(m.root, "node");
    mkdirSync(join(dist, "bin"), { recursive: true });
    writeFileSync(join(dist, "bin", "node"), '#!/bin/sh\necho v24.21.0\n', { mode: 0o755 });
    execFileSync("tar", ["-czf", join(m.root, "node.tar.gz"), "-C", dist, "bin/node"]);
    const stub = join(m.root, "stub");
    writeFileSync(join(stub, "curl"), `#!/bin/sh\necho "curl $*" >> "$HOME/said"\nwhile [ $# -gt 1 ]; do\n  case "$1" in */releases/node/*) node=yes ;; esac\n  [ "$1" = -o ] && { [ -n "\${node:-}" ] && cp "${join(m.root, "node.tar.gz")}" "$2" || cp "${join(m.root, "release.tar.gz")}" "$2"; }\n  shift\ndone\n`, { mode: 0o755 });
    const told = { STILLFAIL_ORIGIN: "https://releases.test", STILLFAIL_RELEASE_SHA256: sha256Of(join(m.root, "release.tar.gz")) };
    const bundled = bundledInstallScript("zh");

    const bad = m.run([], { ...told, STILLFAIL_NODE_SHA256: "0".repeat(64) }, bundled);
    assert.equal(bad.status, 1, bad.out);
    assert.match(bad.out, /Node 24\.21\.0 校验失败/);
    assert.deepEqual(readdirSync(join(data, "node")), [], "nothing of it left");
    // No .sha256 asked for: the signed hash is the binary's own.
    assert.doesNotMatch(bad.said, /\.sha256/);

    // A machine's own node of that version that is not that very binary is not taken.
    const ownBin = join(m.root, "own");
    mkdirSync(ownBin);
    writeFileSync(join(ownBin, "node"), '#!/bin/sh\n# another build\necho v24.21.0\n', { mode: 0o755 });
    const good = m.run([], { ...told, STILLFAIL_NODE_SHA256: sha256Of(join(dist, "bin", "node")), PATH: `${stub}:${ownBin}:/usr/bin:/bin:/usr/sbin:/sbin` }, bundled);
    assert.equal(good.status, 0, good.out);
    assert.equal(readFileSync(join(data, "node", "v24.21.0", "bin", "node"), "utf8"), readFileSync(join(dist, "bin", "node"), "utf8"));
    assert.match(good.said, /curl .*\/releases\/node\/node-v24\.21\.0-darwin-arm64\.tar\.gz/);
  } finally {
    m.done();
  }
});

test("a station updating itself to the MoonBit station (no NODE_VERSION, no main.js) fetches no Node and links none", () => {
  const m = machine();
  const data = join(m.home, ".stillfail");
  try {
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    // what a release from before left: its Node, kept beside the data
    mkdirSync(join(data, "node", "v24.21.0", "bin"), { recursive: true });
    writeFileSync(join(data, "node", "v24.21.0", "bin", "node"), "#!/bin/sh\necho v24.21.0\n", { mode: 0o755 });
    const release = join(m.root, "release", "stillfail");
    mkdirSync(join(release, "station"), { recursive: true });
    writeFileSync(join(release, "station", "stillfail-reader"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", join(m.root, "release"), "stillfail"]);
    const stub = join(m.root, "stub");
    writeFileSync(join(stub, "curl"), `#!/bin/sh\necho "curl $*" >> "$HOME/said"\nwhile [ $# -gt 1 ]; do\n  [ "$1" = -o ] && cp "${join(m.root, "release.tar.gz")}" "$2"\n  shift\ndone\n`, { mode: 0o755 });
    // signed as scripts/release-sign.ts signs a release with no Node: a node hash of zeros, never read
    const told = { STILLFAIL_ORIGIN: "https://releases.test", STILLFAIL_RELEASE_SHA256: sha256Of(join(m.root, "release.tar.gz")), STILLFAIL_NODE_SHA256: "0".repeat(64) };
    const done = m.run([], told, bundledInstallScript("zh"));
    assert.equal(done.status, 0, done.out);
    assert.match(done.said, /curl .*\/releases\/stillfail-station-darwin-arm64\.tar\.gz/);
    assert.doesNotMatch(done.said, /releases\/node\//, "no Node asked for");
    const app = join(data, "app");
    assert.ok(existsSync(join(app, "station", "stillfail-reader")));
    for (const gone of ["node", "NODE_VERSION", join("station", "main.js")]) assert.throws(() => lstatSync(join(app, gone)), gone);
    // the Node a release from before ran on, taken away once it runs on none (while <data>/node itself stays for own-Node/global)
    assert.equal(existsSync(join(data, "node", "v24.21.0")), false);
    assert.deepEqual(readdirSync(join(data, "node")), []);
  } finally {
    m.done();
  }
});

test("a Node another install put there meanwhile is the one kept, and nothing half-made is left beside it", () => {
  const m = machine();
  const data = join(m.home, ".stillfail");
  try {
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    const release = join(m.root, "release", "stillfail");
    writeFileSync(join(release, "NODE_VERSION"), "24.21.0\n");
    execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", join(m.root, "release"), "stillfail"]);
    // A stand-in that, asked its version from where this install unpacked it, has the other install (the station's own
    // update, say) finish first: node/v24.21.0 is there by the time this one would move its own in.
    const dist = join(m.root, "node");
    mkdirSync(join(dist, "bin"), { recursive: true });
    const theirs = '#!/bin/sh\necho v24.21.0 # theirs\n';
    writeFileSync(join(dist, "bin", "node"), `#!/bin/sh\nd="$(cd "$(dirname "$0")/../.." && pwd)/v24.21.0"\n[ -x "$d/bin/node" ] || { mkdir -p "$d/bin"; printf '%s' '${theirs}' > "$d/bin/node"; chmod +x "$d/bin/node"; }\necho v24.21.0\n`, { mode: 0o755 });
    execFileSync("tar", ["-czf", join(m.root, "node.tar.gz"), "-C", dist, "bin/node"]);
    const stub = join(m.root, "stub");
    writeFileSync(join(stub, "curl"), `#!/bin/sh\nwhile [ $# -gt 1 ]; do\n  case "$1" in */releases/node/*) node=yes ;; esac\n  [ "$1" = -o ] && { [ -n "\${node:-}" ] && cp "${join(m.root, "node.tar.gz")}" "$2" || cp "${join(m.root, "release.tar.gz")}" "$2"; }\n  shift\ndone\n`, { mode: 0o755 });
    const run = m.run([], {
      STILLFAIL_ORIGIN: "https://releases.test", STILLFAIL_RELEASE_SHA256: sha256Of(join(m.root, "release.tar.gz")),
      STILLFAIL_NODE_SHA256: sha256Of(join(dist, "bin", "node")), PATH: `${stub}:/usr/bin:/bin:/usr/sbin:/sbin`,
    }, bundledInstallScript("zh"));
    assert.equal(run.status, 0, run.out);
    assert.deepEqual(readdirSync(join(data, "node")), ["v24.21.0"]);
    assert.deepEqual(readdirSync(join(data, "node", "v24.21.0")), ["bin"]);
    assert.equal(readFileSync(join(data, "node", "v24.21.0", "bin", "node"), "utf8"), theirs);
  } finally {
    m.done();
  }
});

/**
 * Releases on a `machine()`'s feed, made one at a time (`serve`): the curl stand-in gives the one served for the
 * release and a Node of `version` (bin/node, saying it) for the Node; a Node release names it in NODE_VERSION, a
 * MoonBit station's (`node: null`) has none and its reader. What is installed is the bundled installer, as a station
 * updating itself runs it, the release and its Node signed (a release with none signs a Node hash of zeros).
 */
function feed(m: ReturnType<typeof machine>, version = "24.21.0") {
  const dist = join(m.root, "node");
  mkdirSync(join(dist, "bin"), { recursive: true });
  writeFileSync(join(dist, "bin", "node"), `#!/bin/sh\necho v${version}\n`, { mode: 0o755 });
  execFileSync("tar", ["-czf", join(m.root, "node.tar.gz"), "-C", dist, "bin/node"]);
  const stub = join(m.root, "stub");
  writeFileSync(join(stub, "curl"), `#!/bin/sh\necho "curl $*" >> "$HOME/said"\nwhile [ $# -gt 1 ]; do\n  case "$1" in */releases/node/*) node=yes ;; esac\n  [ "$1" = -o ] && { [ -n "\${node:-}" ] && cp "${join(m.root, "node.tar.gz")}" "$2" || cp "${join(m.root, "release.tar.gz")}" "$2"; }\n  shift\ndone\n`, { mode: 0o755 });
  const serve = (name: string, node: string | null, installer?: string) => {
    const at = join(m.root, `release-${name}`);
    const release = join(at, "stillfail");
    mkdirSync(join(release, "bin"), { recursive: true });
    writeFileSync(join(release, "bin", "stillfail"), '#!/bin/sh\necho "stillfail $*" >> "$HOME/said"\n', { mode: 0o755 });
    writeFileSync(join(release, "VERSION"), `${name}\n`);
    if (node !== null) writeFileSync(join(release, "NODE_VERSION"), `${node}\n`);
    else {
      mkdirSync(join(release, "station"), { recursive: true });
      writeFileSync(join(release, "station", "stillfail-reader"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    if (installer !== undefined) writeFileSync(join(release, "bin", "install.zh.sh"), installer);
    execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", at, "stillfail"]);
    return {
      STILLFAIL_ORIGIN: "https://releases.test", STILLFAIL_INSTALL_LANG: "zh",
      STILLFAIL_RELEASE_SHA256: sha256Of(join(m.root, "release.tar.gz")),
      STILLFAIL_NODE_SHA256: node !== null ? sha256Of(join(dist, "bin", "node")) : "0".repeat(64),
    };
  };
  return { serve };
}

/// A running station as ps tells it, answering a handover (SIGUSR2) as `took` says: its new release taken over (the
/// launcher the same process, run/station.json saying it started anew) or failed (run/handoff-failed).
function running(m: ReturnType<typeof machine>, data: string, took: boolean): number {
  const fake = join(m.root, "stillfail-station");
  const listening = join(m.root, "listening");
  rmSync(listening, { force: true });
  const run = join(data, "run");
  writeFileSync(
    fake,
    `#!/bin/sh
n=0
say() { printf '{"pid": %s, "startedAt": %s, "handoff": 1, "drain": 1, "renew": 1}' $$ "$1" > "${run}/station.json"; }
took() { n=$((n + 1)); say $((1700000000000 + n)); }
failed() { echo "the new release did not start" > "${run}/handoff-failed"; }
mkdir -p "${run}"
say 1700000000000
trap ${took ? "took" : "failed"} USR2
touch "${listening}"
while :; do sleep 0.2; done
`,
    { mode: 0o755 },
  );
  // Not this process's child (the installer runs while this waits, so none is reaped here).
  const pid = Number(execFileSync("sh", ["-c", `"${fake}" --data "${data}" </dev/null >/dev/null 2>&1 & echo $!`], { encoding: "utf8" }));
  while (!existsSync(listening)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  return pid;
}

test("a Node release updated to the MoonBit station keeps its Node while that handover fails, prunes it once one took over, and a Node release installed again after it fetches and links its Node anew", () => {
  const m = machine();
  const data = join(m.home, ".stillfail");
  const app = join(data, "app");
  const nodeAt = join(data, "node", "v24.21.0", "bin", "node");
  const pids: number[] = [];
  try {
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    const f = feed(m);
    const bundled = bundledInstallScript("zh");
    // a Node release, its Node fetched and linked
    const first = m.run([], f.serve("node-1", "24.21.0"), bundled);
    assert.equal(first.status, 0, first.out);
    assert.ok(existsSync(nodeAt));
    assert.equal(realpathSync(join(app, "node")), realpathSync(join(data, "node", "v24.21.0")));

    // the MoonBit station's release, whose handover fails: the release before back, on the Node it runs on
    pids.push(running(m, data, false));
    writeFileSync(join(m.home, "said"), "");
    const failed = m.run([], f.serve("mb-1", null), bundled);
    assert.equal(failed.status, 1, failed.out);
    assert.match(failed.out, /the new release did not start/);
    assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "node-1\n", "the release before back in its place");
    assert.ok(existsSync(nodeAt), "its Node not pruned");
    assert.equal(realpathSync(join(app, "node")), realpathSync(join(data, "node", "v24.21.0")), "and still linked");
    assert.equal(readFileSync(join(app, "NODE_VERSION"), "utf8"), "24.21.0\n");
    assert.doesNotMatch(failed.said, /releases\/node\//, "no Node asked for");
    try { process.kill(pids.pop()!, "SIGKILL"); } catch {}

    // the same release taken over: no Node left once the station runs on none
    pids.push(running(m, data, true));
    rmSync(join(data, "run", "handoff-failed"), { force: true });
    const taken = m.run([], f.serve("mb-2", null), bundled);
    assert.equal(taken.status, 0, taken.out);
    assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "mb-2\n");
    assert.ok(existsSync(join(app, "station", "stillfail-reader")));
    assert.throws(() => lstatSync(join(app, "node")), "no Node linked");
    assert.equal(existsSync(join(data, "node", "v24.21.0")), false, "the Node pruned");
    assert.deepEqual(readdirSync(join(data, "node")), [], "legacy runtime Node pruned");
    assert.ok(!existsSync(join(app + ".old")));

    // back to a Node release (a downgrade, the stable channel's of the day before): its Node fetched, checked and linked
    writeFileSync(join(m.home, "said"), "");
    const back = m.run([], f.serve("node-2", "24.21.0"), bundled);
    assert.equal(back.status, 0, back.out);
    assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "node-2\n");
    assert.match(back.said, /curl .*\/releases\/node\/node-v24\.21\.0-darwin-arm64\.tar\.gz/);
    assert.ok(existsSync(nodeAt));
    assert.equal(realpathSync(join(app, "node")), realpathSync(join(data, "node", "v24.21.0")));
    assert.equal(execFileSync(join(app, "node", "bin", "node"), { encoding: "utf8" }), "v24.21.0\n");
    assert.deepEqual(readdirSync(join(data, "node")), ["v24.21.0"], "nothing half-made beside it");
  } finally {
    for (const pid of pids) { try { process.kill(pid, "SIGKILL"); } catch {} }
    m.done();
  }
});

test("a station from before the MoonBit station's release (17902afdac's bundled installer) updates to one with no Node: handed to the release's own installer, no Node fetched or linked, the Node before pruned", () => {
  const m = machine();
  const data = join(m.home, ".stillfail");
  const app = join(data, "app");
  try {
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    // what a release from before left: its Node, kept beside the data
    mkdirSync(join(data, "node", "v24.21.0", "bin"), { recursive: true });
    writeFileSync(join(data, "node", "v24.21.0", "bin", "node"), "#!/bin/sh\necho v24.21.0\n", { mode: 0o755 });
    // The installer a station of then carries (`bundledInstallScript("zh")` at 17902afdac, the last main before #7109:
    // `git show 17902afdac:cloud/src/install.ts`), and the release's own (this one's, scripts/installers.ts), saying it ran.
    const before = readFileSync(join(import.meta.dirname, "install-17902afdac.zh.sh"), "utf8");
    assert.match(before, /prune_node\(\) \{\n {2}\[ -n "\$node_dir" \] \|\| return 0\n/, "the installer of then: no Node pruned when a release names none");
    const own = bundledInstallScript("zh").replace("set -eu\n", 'set -eu\necho "its own installer: $STILLFAIL_INSTALLER_HANDED" >> "$HOME/said"\n');
    const told = feed(m).serve("mb", null, own);
    const done = m.run([], told, before);
    assert.equal(done.status, 0, done.out);
    assert.match(done.said, /its own installer: 1/);
    assert.equal(done.said.match(/^curl /gm)?.length, 1, done.said);
    assert.doesNotMatch(done.said, /releases\/node\//, "no Node asked for");
    assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "mb\n");
    assert.ok(existsSync(join(app, "station", "stillfail-reader")));
    for (const gone of ["node", "NODE_VERSION"]) assert.throws(() => lstatSync(join(app, gone)), gone);
    assert.equal(existsSync(join(data, "node", "v24.21.0")), false, "the Node of before taken away by the release's own installer");
    assert.deepEqual(readdirSync(join(data, "node")), []);
  } finally {
    m.done();
  }
});

test("prune_node removes only legacy v[0-9]* runtime dirs and always preserves node-v* and global (whether node_dir is set or empty)", () => {
  const script = installScript("https://ember.test", "stable", "en");
  const fn = /^prune_node\(\) \{[\s\S]*?^\}$/m.exec(script)?.[0];
  assert.ok(fn, "prune_node function found");
  const root = mkdtempSync(join(tmpdir(), "prune-node-"));
  const decoy = join(root, "decoy-station");
  mkdirSync(join(decoy, "node", "v20.0.0"), { recursive: true });
  writeFileSync(join(decoy, "node", "v20.0.0", "keep"), "untouched");
  try {
    for (const mode of ["with-node-dir", "empty-node-dir"] as const) {
      const cur = join(root, mode);
      const nodeRoot = join(cur, "node");
      mkdirSync(join(nodeRoot, "v22.19.0", "bin"), { recursive: true });
      mkdirSync(join(nodeRoot, "v24.21.0", "bin"), { recursive: true });
      mkdirSync(join(nodeRoot, "node-v24.22.1-linux-x64", "bin"), { recursive: true });
      mkdirSync(join(nodeRoot, "global", "bin"), { recursive: true });
      writeFileSync(join(nodeRoot, "node-v24.22.1-linux-x64", "bin", "npm"), "own-npm");
      writeFileSync(join(nodeRoot, "global", "bin", "codex"), "global-codex");
      const nodeDir = mode === "with-node-dir" ? join(nodeRoot, "v24.21.0") : "";
      const res: SpawnSyncReturns<string> = spawnSync(
        "/bin/sh",
        ["-c", `set -eu\ncur='${cur}'\nnode_dir='${nodeDir}'\n${fn}\nprune_node\n`],
        {
          // Whitelisted env only (plus a decoy STILLFAIL_DATA to prove prune_node never touches it).
          env: { HOME: cur, PATH: "/usr/bin:/bin", STILLFAIL_DATA: decoy } as unknown as NodeJS.ProcessEnv,
          encoding: "utf8",
        },
      );
      assert.equal(res.status, 0, `${mode}: ${res.stderr}`);
      assert.equal(existsSync(join(nodeRoot, "v22.19.0")), false, `${mode}: old legacy v22 pruned`);
      assert.equal(existsSync(join(nodeRoot, "v24.21.0")), mode === "with-node-dir", `${mode}: current v24 kept iff node_dir set`);
      assert.equal(readFileSync(join(nodeRoot, "node-v24.22.1-linux-x64", "bin", "npm"), "utf8"), "own-npm", `${mode}: station own-Node preserved`);
      assert.equal(readFileSync(join(nodeRoot, "global", "bin", "codex"), "utf8"), "global-codex", `${mode}: global npm packages preserved`);
    }
    assert.equal(readFileSync(join(decoy, "node", "v20.0.0", "keep"), "utf8"), "untouched", "decoy STILLFAIL_DATA untouched");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
