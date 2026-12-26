// Two installers on one machine, one of them waiting for a person: whoever waits for a code or a yes holds nothing, so
// the other installs at once. A made-up machine (_install-helpers.ts); its release's `station enroll` answers as the
// test says, by the code it is given.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { installScript } from "../src/install.ts";
import { machine, running } from "./_install-helpers.ts";

const os = process.platform === "darwin" ? "mac" : "linux";
const ASKS = /Enter the 6-character code/;
const WAITS = /Another installer \(pid \d+\) is at work/;

/** A terminal of its own for a command: over once that ends (python3's own spawn waits for the keys to end too, on macOS). */
const TERMINAL = `
import os, pty, sys
def says(fd):
    said = os.read(fd, 4096)
    if not said: raise OSError
    return said
sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:], says)))`;

/**
 * A machine with no station yet. Its `station enroll`: OVER42 is over (exit 3); ASK234 waits for the test's word
 * (`answer`), as it does for the yes in the app; NO2345 is refused (4); any other joins. `held` has the one that starts the service wait
 * for `letGo`, under the installer's lock. `noWaits` has an installer that sleeps (it waits for another) end there.
 * `cloud`: where its pairing calls go, really asked; else nobody answers them.
 */
function twoAt(context: TestContext, cloud?: string) {
  const script = installScript(cloud ?? "https://ember.test", "stable", "en");
  const m = machine(os);
  const stub = join(m.root, "stub");
  const file = join(m.root, "install.sh");
  writeFileSync(file, script.replaceAll("/etc/systemd/system", m.sysEtc).replaceAll("/run/systemd/system", m.sysRun).replaceAll("/usr/lib/systemd/system", m.sysLib));
  if (cloud) {
    const downloads = readFileSync(join(stub, "curl"), "utf8").replace("#!/bin/sh\n", "");
    writeFileSync(join(stub, "curl"), `#!/bin/sh\ncase "$*" in *"${cloud}/v1/pair/"*) exec /usr/bin/curl "$@" ;; esac\n[ ! -f "$HOME/offline" ] || exit 6\n${downloads}`, { mode: 0o755 });
  }
  const fifo = (name: string) => (execFileSync("mkfifo", [join(m.root, name)]), join(m.root, name));
  const [answer, go] = [fifo("answer"), fifo("go")];
  writeFileSync(
    join(m.root, "release", "stillfail", "bin", "stillfail"),
    `#!/bin/sh
echo "enroll $4 by $PPID" >> "$HOME/said"
case "$4" in
  OVER42) exit 3 ;;
  NO2345) exit 4 ;;
  ASK234) echo "confirm in the app"; read -r said < "${answer}"; [ "$said" = yes ] || exit 4 ;;
esac
mkdir -p "$STILLFAIL_DATA/mesh"
[ -f "$STILLFAIL_DATA/mesh/secret.key" ] || echo "made by $PPID" > "$STILLFAIL_DATA/mesh/secret.key"
echo "$4 $(cat "$STILLFAIL_DATA/mesh/secret.key")" >> "$HOME/joined"
printf '{"workspace":"w1"}' > "$STILLFAIL_DATA/mesh/cloud.json"
`,
    { mode: 0o755 },
  );
  execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", join(m.root, "release"), "stillfail"]);
  const service = os === "mac" ? "launchctl" : "systemctl";
  const starts = os === "mac" ? "bootstrap*station.plist" : "restart*station.service";
  writeFileSync(
    join(stub, service),
    `#!/bin/sh
echo "${service} $*" >> "$HOME/said"
[ "$1" = print ] && exit 1
case "$*" in *${starts}) if [ -f "$HOME/hold" ]; then rm "$HOME/hold"; echo "holding the lock"; read -r said < "${go}"; fi ;; esac
exit 0
`,
    { mode: 0o755 },
  );
  const env = { HOME: m.home, PATH: `${stub}:/usr/bin:/bin:/usr/sbin:/sbin`, STILLFAIL_START_WAIT: "0", STILLFAIL_DOWNLOAD_PAUSES: "" } as unknown as NodeJS.ProcessEnv;
  const under: (() => void)[] = [];
  context.after(() => { for (const end of under) end(); m.done(); });
  /** An installer in a terminal of its own; `closed` closes that terminal's window. */
  const at = (code: string) => {
    // (python3's own terminal: macOS's script takes no pipe of Node's for its keys)
    const child = spawn("/usr/bin/python3", ["-c", TERMINAL, "sh", file, code], { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let heard = () => {};
    let ended = false;
    const hears = (d: Buffer) => { out += d; heard(); };
    child.stdout.on("data", hears);
    child.stderr.on("data", hears);
    const end = new Promise<number | null>((r) => child.on("close", (c) => { ended = true; heard(); r(c); }));
    under.push(() => { if (!ended) child.kill("SIGKILL"); });
    return {
      out: () => out,
      end,
      types: (line: string) => child.stdin.write(`${line}\n`),
      closed: () => { child.kill("SIGKILL"); return end; },
      says: (what: RegExp) => new Promise<void>((resolve, reject) => {
        heard = () => {
          if (what.test(out)) resolve();
          else if (ended) reject(new Error(`ended without saying ${what}: ${out}`));
        };
        heard();
      }),
    };
  };
  // (what it asks the cloud, and the machine its name, is no change to the machine)
  const said = () => (existsSync(join(m.home, "said")) ? readFileSync(join(m.home, "said"), "utf8").replace(/^(curl|uname) .*\n/gm, "") : "");
  const data = join(m.home, ".stillfail");
  /** One whole station: the release in place, joined, started, nothing of an installer's left. */
  const whole = () => {
    assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "new\n");
    assert.ok(existsSync(join(data, "app", "bin", "stillfail")));
    assert.ok(existsSync(join(data, "mesh", "cloud.json")));
    assert.deepEqual(readdirSync(data).filter((n) => /^app\.|^joining\./.test(n)), []);
    assert.ok(!existsSync(join(data, "run", "install.lock")), "the lock is let go of");
    assert.match(said(), new RegExp(`${service} .*${starts.replaceAll("*", ".*")}`));
  };
  return {
    m, data, at, said, whole, stub, file,
    noWaits: () => writeFileSync(join(stub, "sleep"), '#!/bin/sh\necho "waits for another"\nkill "$PPID"\n', { mode: 0o755 }),
    waits: () => rmSync(join(stub, "sleep")),
    hold: () => writeFileSync(join(m.home, "hold"), ""),
    answer: (word: string) => writeFileSync(answer, `${word}\n`),
    letGo: () => writeFileSync(go, "go\n"),
  };
}

test("an installer asking for another code holds up no other, and once given one leaves one whole station", async (at) => {
  const t = twoAt(at);
  const first = t.at("OVER42");
  await first.says(ASKS);
  t.noWaits();
  const second = t.at("K7M4X2");
  assert.equal(await second.end, 0, second.out());
  assert.doesNotMatch(second.out(), WAITS);
  t.whole();
  first.types("K7M4X3");
  assert.equal(await first.end, 0, first.out());
  t.whole();
});

test("one given its code after another put its own release in leaves that one in place, joined", async (at) => {
  const t = twoAt(at);
  const first = t.at("OVER42");
  await first.says(ASKS);
  const second = t.at("K7M4X2");
  assert.equal(await second.end, 0, second.out());
  // The other's was a later release, and its station runs.
  writeFileSync(join(t.data, "app", "VERSION"), "later\n");
  const pid = running(t.m, t.data, true);
  at.after(() => process.kill(pid, "SIGKILL"));
  const before = t.said();
  first.types("K7M4X3");
  assert.equal(await first.end, 0, first.out());
  assert.match(t.said().slice(before.length), /^enroll K7M4X3 by \d+\n/);
  assert.equal(readFileSync(join(t.data, "app", "VERSION"), "utf8"), "later\n", "never written over by what was downloaded before it");
  assert.doesNotThrow(() => process.kill(pid, 0), "runs on");
});

test("an installer waiting for a yes in the app holds up no other", async (at) => {
  const t = twoAt(at);
  const first = t.at("ASK234");
  await first.says(/confirm in the app/);
  t.noWaits();
  const second = t.at("K7M4X2");
  assert.equal(await second.end, 0, second.out());
  t.whole();
  t.answer("yes");
  assert.equal(await first.end, 0, first.out());
  t.whole();
});

test("an installer whose window was closed holds up no other", async (at) => {
  const t = twoAt(at);
  for (const [code, says] of [["OVER42", ASKS], ["ASK234", /confirm in the app/]] as const) {
    const first = t.at(code);
    await first.says(says);
    await first.closed();
    const second = t.at("K7M4X2");
    assert.equal(await second.end, 0, second.out());
    assert.doesNotMatch(second.out(), WAITS);
    t.whole();
  }
});

test("while one puts the station in place, one given its code meanwhile says it waits, touches nothing and then goes on", async (at) => {
  const t = twoAt(at);
  const first = t.at("OVER42");
  await first.says(ASKS);
  t.hold();
  t.noWaits();
  const second = t.at("K7M4X2");
  await second.says(/holding the lock/);
  const holder = readFileSync(join(t.data, "run", "install.lock", "pid"), "utf8").trim();
  const before = t.said();
  t.waits();
  first.types("K7M4X3");
  await first.says(WAITS);
  assert.ok(first.out().includes(`(pid ${holder})`), first.out());
  // Its own joining alone: no service, no release touched, and the lock still the holder's.
  assert.match(t.said().slice(before.length), /^enroll K7M4X3 by \d+\n$/);
  assert.equal(readFileSync(join(t.data, "run", "install.lock", "pid"), "utf8").trim(), holder);
  t.letGo();
  assert.equal(await second.end, 0, second.out());
  assert.equal(await first.end, 0, first.out());
  assert.equal(first.out().match(new RegExp(WAITS, "g"))!.length, 1, "said once");
  t.whole();
});

test("a machine whose code was refused is left as it was", async (at) => {
  const t = twoAt(at);
  const first = t.at("NO2345");
  assert.notEqual(await first.end, 0, first.out());
  assert.ok(!existsSync(join(t.data, "app")) && !existsSync(join(t.data, "run", "install.lock")), first.out());
  assert.doesNotMatch(t.said(), /launchctl|systemctl .*(stop|start|enable)/);
});

test("a run directory that cannot be written ends the install and says whose it is, never a wait", { skip: process.getuid?.() === 0 && "root writes anywhere" }, async (at) => {
  const t = twoAt(at);
  const run = join(t.data, "run");
  mkdirSync(run, { recursive: true });
  chmodSync(run, 0o555);
  t.noWaits();
  const only = t.at("K7M4X2");
  assert.equal(await only.end, 1, only.out());
  assert.match(only.out(), /Can't write to .*\/\.stillfail\/run: it belongs to /);
  assert.doesNotMatch(t.said(), /enroll/, "said before anything is joined");
});

test("a lock that cannot be made says why, and one let go of between two looks is no such thing", async (at) => {
  const cloud = await hearing(at);
  const t = twoAt(at, cloud.url);
  const mkdir = (body: string) => writeFileSync(join(t.stub, "mkdir"), `#!/bin/sh\ncase "$*" in *install.lock) ${body} ;; esac\nexec /bin/mkdir "$@"\n`, { mode: 0o755 });
  t.noWaits();
  mkdir('echo "mkdir: $1: No space left on device" >&2; exit 1');
  const full = t.at("K7M4X2");
  assert.equal(await full.end, 1, full.out());
  assert.match(full.out(), /can't make or clear the install lock in .*No space left on device/);
  assert.deepEqual(await cloud.said(1, 1), ["K7 1 failed unwritable"]);
  // Held as this one asked, gone as it looked.
  mkdir('if [ ! -f "$HOME/seen" ]; then : > "$HOME/seen"; echo "mkdir: $1: File exists" >&2; exit 1; fi');
  const next = t.at("K7M4X2");
  assert.equal(await next.end, 0, next.out());
  assert.doesNotMatch(next.out(), /install lock/);
  t.whole();
});

test("a Node made ready while a person is asked goes among the kept ones under the lock alone, never over another's", async (at) => {
  const t = twoAt(at);
  writeFileSync(join(t.m.root, "release", "stillfail", "NODE_VERSION"), "1.2.3\n");
  execFileSync("tar", ["-czf", join(t.m.root, "release.tar.gz"), "-C", join(t.m.root, "release"), "stillfail"]);
  writeFileSync(join(t.stub, "node"), "#!/bin/sh\necho v1.2.3\n", { mode: 0o755 });
  const kept = () => readdirSync(join(t.data, "node")).filter((n) => n.startsWith("v"));
  const first = t.at("OVER42");
  await first.says(ASKS);
  assert.deepEqual(kept(), []);
  // (one that was cut off)
  const gone = spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim();
  mkdirSync(join(t.data, "node", `.part-v1.2.3.${gone}`));
  const second = t.at("K7M4X2");
  assert.equal(await second.end, 0, second.out());
  assert.deepEqual(kept(), ["v1.2.3"]);
  assert.equal(readdirSync(join(t.data, "node")).length, 2, "the first one's own is left to it");
  const inode = statSync(join(t.data, "node", "v1.2.3")).ino;
  first.types("K7M4X3");
  assert.equal(await first.end, 0, first.out());
  assert.deepEqual(readdirSync(join(t.data, "node")), ["v1.2.3"]);
  assert.equal(statSync(join(t.data, "node", "v1.2.3")).ino, inode);
  t.whole();
});

test("what an installer cut off left behind, not this user's to remove, ends no install", { skip: process.getuid?.() === 0 && "root removes anything" }, async (at) => {
  const t = twoAt(at);
  // (a temporary directory whose mount runs no programs: the release joins from a copy beside the data)
  writeFileSync(join(t.stub, "chmod"), '#!/bin/sh\ncase "$*" in *can-run) exit 0 ;; esac\nexec /bin/chmod "$@"\n', { mode: 0o755 });
  const gone = spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim();
  const left = join(t.data, `joining.${gone}`);
  mkdirSync(join(left, "bin"), { recursive: true });
  writeFileSync(join(left, "bin", "stillfail"), "");
  chmodSync(join(left, "bin"), 0o555);
  const only = t.at("K7M4X2");
  assert.equal(await only.end, 0, only.out());
  assert.ok(existsSync(join(left, "bin", "stillfail")));
  chmodSync(join(left, "bin"), 0o755);
  rmSync(left, { recursive: true });
  t.whole();
});

test("an installer that ends before its turn takes the Node it made ready away with it", async (at) => {
  const t = twoAt(at);
  writeFileSync(join(t.m.root, "release", "stillfail", "NODE_VERSION"), "1.2.3\n");
  execFileSync("tar", ["-czf", join(t.m.root, "release.tar.gz"), "-C", join(t.m.root, "release"), "stillfail"]);
  writeFileSync(join(t.stub, "node"), "#!/bin/sh\necho v1.2.3\n", { mode: 0o755 });
  const first = t.at("ASK234");
  await first.says(/confirm in the app/);
  assert.match(readdirSync(join(t.data, "node")).join(), /^\.part-v1\.2\.3\.\d+$/);
  t.answer("no");
  assert.equal(await first.end, 1, first.out());
  assert.deepEqual(readdirSync(join(t.data, "node")), []);
});

/**
 * The cloud an installer tells how it gets on: each `arrived` gives it a key (`k1`, `k2` … as hex) unless `old`, and what is
 * said by a key is kept, in the order the installer counted it. `silent` never answers that. `ends` waits for an end said.
 */
async function hearing(context: TestContext, { old = false, silent = false } = {}) {
  const arrived: Record<string, unknown>[] = [];
  const told: { slot: string; install: string; k: number; step: string; reason?: string }[] = [];
  let answered = 0;
  const waiters = new Set<() => void>();
  const cancels = new Set<() => void>();
  const notify = () => {
    for (const wake of [...waiters]) wake();
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const said = JSON.parse(body);
      if (req.url === "/v1/pair/arrived") {
        arrived.push(said);
        return void res.end(JSON.stringify(old ? { ok: true } : { ok: true, install: `${arrived.length}`.padStart(32, "0") }));
      }
      assert.equal(req.url, "/v1/pair/install");
      told.push(said);
      notify();
      if (silent) return;
      answered++;
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  context.after(() => {
    for (const cancel of [...cancels]) cancel();
    server.closeAllConnections();
    server.close();
  });
  const steps = (run: number) => told.filter((t) => Number(t.install) === run).sort((a, b) => a.k - b.k).map((t) => [t.slot, t.k, t.step, ...(t.reason ? [t.reason] : [])].join(" "));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    arrived, told, steps,
    answered: () => answered,
    /** What run `run` said, once it said `count` things. */
    said: (run: number, count: number) => {
      const current = steps(run);
      if (current.length >= count) return Promise.resolve(current);
      return new Promise<string[]>((resolve, reject) => {
        const signal = AbortSignal.timeout(10_000);
        const cleanup = () => {
          waiters.delete(wake);
          cancels.delete(onCancel);
          signal.removeEventListener("abort", onAbort);
        };
        const wake = () => {
          const got = steps(run);
          if (got.length >= count) {
            cleanup();
            resolve(got);
          }
        };
        const onAbort = () => {
          cleanup();
          reject(new Error(
            `timed out waiting for install report run=${run} count=${count}; ` +
            `arrived=${JSON.stringify(arrived)} told=${JSON.stringify(told)}`,
          ));
        };
        const onCancel = () => {
          cleanup();
          reject(new Error(
            `server closed waiting for install report run=${run} count=${count}; ` +
            `arrived=${JSON.stringify(arrived)} told=${JSON.stringify(told)}`,
          ));
        };
        waiters.add(wake);
        cancels.add(onCancel);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

test("an installer tells the app that it waits for another, goes on, and is done", async (at) => {
  const cloud = await hearing(at);
  const t = twoAt(at, cloud.url);
  t.hold();
  const holder = t.at("K7M4X2");
  await holder.says(/holding the lock/);
  const first = t.at("H3M4X3");
  await first.says(WAITS);
  t.letGo();
  assert.equal(await holder.end, 0, holder.out());
  assert.equal(await first.end, 0, first.out());
  assert.deepEqual(cloud.arrived.map((a) => [a.slot, a.says]), [["K7", true], ["H3", true]]);
  assert.deepEqual(await cloud.said(1, 1), ["K7 1 done"]);
  assert.deepEqual(await cloud.said(2, 3), ["H3 1 waiting", "H3 2 installing", "H3 3 done"]);
  t.whole();
});

test("an installer that fails tells the app why, where a person can do something about it", async (at) => {
  const cloud = await hearing(at);
  const t = twoAt(at, cloud.url);
  const fails = async (code: string) => {
    const one = t.at(code);
    assert.notEqual(await one.end, 0, one.out());
    return (await cloud.said(cloud.arrived.length, 1)).join();
  };
  assert.equal(await fails("NO2345"), "NO 1 failed other");
  writeFileSync(join(t.m.home, "offline"), "");
  assert.equal(await fails("K7M4X2"), "K7 1 failed network");
  rmSync(join(t.m.home, "offline"));
  if (process.getuid?.() !== 0) {
    mkdirSync(join(t.data, "run"), { recursive: true });
    chmodSync(join(t.data, "run"), 0o555);
    assert.equal(await fails("K7M4X2"), "K7 1 failed unwritable");
    chmodSync(join(t.data, "run"), 0o755);
  }
});

test("what an installer tells the app as it ends is on its way before its terminal closes", async (at) => {
  const cloud = await hearing(at);
  const tell = /^tell_app\(\) \{$[\s\S]*?^\}$/m.exec(installScript(cloud.url, "stable", "en"))![0];
  const ends = `set -eu\norigin=${cloud.url} install_key=1 install_slot=K7 install_said=0\n${tell}\ntell_app failed unwritable\n`;
  // (each holds descriptor 3, as all it begins does: that closed, its word was heard, or never will be)
  await Promise.all(Array.from({ length: 20 }, () => new Promise((over) => {
    const one = spawn("/usr/bin/python3", ["-c", TERMINAL, "sh", "-c", ends], { stdio: ["ignore", "ignore", "inherit", "pipe"] });
    (one.stdio[3] as Readable).resume();
    one.on("close", over);
  })));
  assert.deepEqual(cloud.steps(1), Array(20).fill("K7 1 failed unwritable"));
});

test("an installer that gave up on another says so to the app", async (at) => {
  const cloud = await hearing(at);
  const t = twoAt(at, cloud.url);
  // (its fifteen minutes passed at the first look)
  writeFileSync(t.file, readFileSync(t.file, "utf8").replaceAll("-ge 900", "-ge 0"));
  t.hold();
  const holder = t.at("K7M4X2");
  await holder.says(/holding the lock/);
  const second = t.at("H3M4X3");
  assert.equal(await second.end, 1, second.out());
  assert.deepEqual(await cloud.said(2, 2), ["H3 1 waiting", "H3 2 failed busy"]);
  t.letGo();
  assert.equal(await holder.end, 0, holder.out());
  assert.deepEqual(await cloud.said(1, 1), ["K7 1 done"]);
});

test("a machine that joined and then failed to install joins with the same key by another code", async (at) => {
  const cloud = await hearing(at);
  const t = twoAt(at, cloud.url);
  const script = readFileSync(t.file, "utf8");
  writeFileSync(t.file, script.replaceAll("-ge 900", "-ge 0"));
  t.hold();
  const holder = t.at("K7M4X2");
  await holder.says(/holding the lock/);
  // (it joins, then gives up on the one at work)
  const failed = t.at("H3M4X3");
  assert.equal(await failed.end, 1, failed.out());
  assert.deepEqual(await cloud.said(2, 2), ["H3 1 waiting", "H3 2 failed busy"]);
  t.letGo();
  assert.equal(await holder.end, 0, holder.out());
  const again = t.at("P9M4X4");
  assert.equal(await again.end, 0, again.out());
  assert.deepEqual(await cloud.said(3, 1), ["P9 1 done"]);
  // A station's key is who it is.
  const joined = readFileSync(join(t.m.home, "joined"), "utf8").trim().split("\n").map((l) => [l.slice(0, 6), l.slice(7)]);
  assert.deepEqual(joined.map(([code]) => code), ["K7M4X2", "H3M4X3", "P9M4X4"]);
  assert.equal(new Set(joined.map(([, key]) => key)).size, 1, "one key by every code");
  t.whole();
});

test("an installer given another code tells the app that shows that one", async (at) => {
  const cloud = await hearing(at);
  const t = twoAt(at, cloud.url);
  const first = t.at("OVER42");
  await first.says(ASKS);
  first.types("k7m-4x3");
  assert.equal(await first.end, 0, first.out());
  assert.deepEqual(cloud.arrived.map((a) => a.slot), ["OV", "K7"]);
  assert.deepEqual(await cloud.said(2, 1), ["K7 1 done"]);
  assert.deepEqual(cloud.steps(1), []);
});

test("a cloud that never answers how the install gets on costs it no time, and one from before is told nothing", async (at) => {
  const silent = await hearing(at, { silent: true });
  const t = twoAt(at, silent.url);
  const one = t.at("K7M4X2");
  assert.equal(await one.end, 0, one.out());
  t.whole();
  assert.deepEqual(await silent.said(1, 1), ["K7 1 done"]);
  assert.equal(silent.answered(), 0, "ended with nothing answered");

  const old = await hearing(at, { old: true });
  const u = twoAt(at, old.url);
  const two = u.at("K7M4X2");
  assert.equal(await two.end, 0, two.out());
  u.whole();
  assert.deepEqual([old.arrived.length, old.told], [1, []]);
});
