import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { accessSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, test } from "node:test";
import { promisify } from "node:util";
import { crc32 } from "node:zlib";
import { bundledWindowsInstallScript, windowsInstallScript } from "../src/install-windows.ts";

function makeStoredZip(entries: { name: string; data: Buffer | string }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const crc = crc32(dataBuf) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, dataBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + dataBuf.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

function findExecutable(name: string): string | undefined {
  const isWin = process.platform === "win32";
  const exts = isWin
    ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
    : [""];
  const check = (candidate: string): string | undefined => {
    try {
      if (!statSync(candidate).isFile()) return undefined;
      if (!isWin) accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      return undefined;
    }
  };
  if (name.includes("/") || (isWin && name.includes("\\"))) {
    return check(name) ?? (isWin ? exts.map((ext) => check(name + ext)).find(Boolean) : undefined);
  }
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const hit = isWin
      ? exts.map((ext) => check(join(dir, name + ext))).find(Boolean) ?? check(join(dir, name))
      : check(join(dir, name));
    if (hit) return hit;
  }
  return undefined;
}

const hasWinPowershell = process.platform === "win32" && Boolean(findExecutable("powershell"));
/** PowerShell here, if any: Windows' own, or pwsh (STILLFAIL_PWSH names one elsewhere). */
const powershell =
  (process.env.STILLFAIL_PWSH && findExecutable(process.env.STILLFAIL_PWSH)
    ? process.env.STILLFAIL_PWSH
    : undefined) ??
  (hasWinPowershell ? "powershell" : undefined) ??
  (findExecutable("pwsh") ? "pwsh" : undefined);
const hasCmd = Boolean(powershell) && process.platform === "win32" && Boolean(findExecutable("cmd"));
const execFileAsync = promisify(execFile);
const q = (s: string) => s.replaceAll("'", "''");
const psValue = (v: string | undefined) => (v === undefined || v === "" ? "$null" : `'${q(v)}'`);

// First in a script a new PowerShell runs. Windows PowerShell finds the module of a cmdlet it has not loaded by reading
// every module of the machine, unless a cache of them is there: 17-33 s on GitHub's Windows. By name it reads none.
const loadCmdlets = "Import-Module Microsoft.PowerShell.Management, Microsoft.PowerShell.Utility";

type PsResult = { status: number; stdout: string; stderr: string };

async function runPs(
  exe: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeout?: number } = {},
): Promise<PsResult> {
  try {
    const { stdout, stderr } = await execFileAsync(exe, args, {
      encoding: "utf8" as const,
      maxBuffer: 10 * 1024 * 1024,
      ...options,
    });
    return { status: 0, stdout, stderr };
  } catch (e) {
    const err = e as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return {
      status: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr || err.message || String(e),
    };
  }
}

// One persistent PowerShell per executable, so that its start is paid once and not per test.
type SharedPsWorker = {
  dir: string;
  proc: ReturnType<typeof spawn>;
  stderr: string;
  buf: string;
  seq: number;
  exited: Promise<void>;
  dead: Error | null;
  waiter: { token: string; resolve: () => void; reject: (err: Error) => void } | null;
  queue: Promise<void>;
};

const sharedWorkers = new Map<string, SharedPsWorker>();

function getSharedWorker(exe: string): SharedPsWorker {
  const existing = sharedWorkers.get(exe);
  if (existing && !existing.dead) return existing;
  const dir = mkdtempSync(join(tmpdir(), "install-ps-worker-"));
  const host = join(dir, "worker.ps1");
  writeFileSync(
    host,
    "\ufeff" +
      [
        "$ErrorActionPreference = 'Stop'",
        loadCmdlets,
        "while ($null -ne ($__job = [Console]::In.ReadLine())) {",
        "  if ($__job -eq 'EXIT') { break }",
        "  try { & $__job } catch { [Console]::Error.WriteLine($_.ToString()) }",
        "}",
      ].join("\n") +
      "\n",
  );
  const proc = spawn(exe, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", host], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const worker: SharedPsWorker = {
    dir,
    proc,
    stderr: "",
    buf: "",
    seq: 0,
    exited: new Promise<void>((resolve) => {
      proc.once("close", () => resolve());
      proc.once("error", () => resolve());
    }),
    dead: null,
    waiter: null,
    queue: Promise.resolve(),
  };
  const fail = (err: Error) => {
    if (worker.dead) return;
    worker.dead = err;
    const w = worker.waiter;
    worker.waiter = null;
    if (w) w.reject(err);
  };
  proc.stderr?.on("data", (chunk: Buffer) => {
    worker.stderr += chunk.toString("utf8");
  });
  proc.stdout?.on("data", (chunk: Buffer) => {
    worker.buf += chunk.toString("utf8");
    let nl: number;
    while ((nl = worker.buf.indexOf("\n")) >= 0) {
      const line = worker.buf.slice(0, nl).replace(/\r$/, "");
      worker.buf = worker.buf.slice(nl + 1);
      if (worker.waiter && line === worker.waiter.token) {
        const w = worker.waiter;
        worker.waiter = null;
        w.resolve();
      }
    }
  });
  proc.once("error", (err) => fail(err));
  proc.once("close", (code, signal) => {
    fail(new Error(`shared PowerShell exited (${code ?? signal}): ${worker.stderr.trim()}`));
  });
  sharedWorkers.set(exe, worker);
  return worker;
}

function runSharedPs(
  exe: string,
  target: { file: string } | { command: string },
  options: { envOverrides?: Record<string, string | undefined>; timeout?: number } = {},
): Promise<PsResult> {
  const worker = getSharedWorker(exe);
  const run = async (): Promise<PsResult> => {
    const id = ++worker.seq;
    const token = `__PS_JOB_DONE_${id}__`;
    const innerFile = "file" in target ? target.file : join(worker.dir, `inner-${id}.ps1`);
    const wrapperFile = join(worker.dir, `wrap-${id}.ps1`);
    const outFile = join(worker.dir, `out-${id}.txt`);
    const errFile = join(worker.dir, `err-${id}.txt`);
    const exitFile = join(worker.dir, `exit-${id}.txt`);
    if ("command" in target) {
      writeFileSync(innerFile, "\ufeff" + target.command + "\n");
    }
    const overrides = Object.entries(options.envOverrides ?? {});
    const applyEnv = overrides.map(
      ([k, v]) => `[Environment]::SetEnvironmentVariable('${q(k)}', ${psValue(v)}, 'Process')`,
    );
    writeFileSync(
      wrapperFile,
      "\ufeff" +
        [
          `$__out = '${q(outFile)}'`,
          `$__err = '${q(errFile)}'`,
          `$__exit = '${q(exitFile)}'`,
          "$__code = 0",
          "$__errText = ''",
          "$__outLines = @()",
          "$__savedCwd = (Get-Location).Path",
          "$__savedEnv = @{}",
          "$__curEnv = [Environment]::GetEnvironmentVariables('Process')",
          "foreach ($__k in $__curEnv.Keys) { $__savedEnv[[string]$__k] = [string]$__curEnv[$__k] }",
          ...applyEnv,
          "try {",
          "  $ErrorActionPreference = 'Continue'",
          `  $__outLines = @(& '${q(innerFile)}' | ForEach-Object { [string]$_ })`,
          "} catch {",
          "  $__code = 1",
          "  $__errText = $_.ToString()",
          "} finally {",
          "  $__afterEnv = [Environment]::GetEnvironmentVariables('Process')",
          "  foreach ($__k in @($__afterEnv.Keys)) { if (-not $__savedEnv.ContainsKey([string]$__k)) { [Environment]::SetEnvironmentVariable([string]$__k, $null, 'Process') } }",
          "  foreach ($__k in $__savedEnv.Keys) { [Environment]::SetEnvironmentVariable($__k, $__savedEnv[$__k], 'Process') }",
          "  try { Set-Location -LiteralPath $__savedCwd } catch {}",
          "}",
          "[IO.File]::WriteAllText($__out, ($__outLines -join \"`n\"), [Text.UTF8Encoding]::new($false))",
          "[IO.File]::WriteAllText($__err, $__errText, [Text.UTF8Encoding]::new($false))",
          "[IO.File]::WriteAllText($__exit, [string]$__code, [Text.UTF8Encoding]::new($false))",
          `[Console]::Out.WriteLine('${token}')`,
          "[Console]::Out.Flush()",
        ].join("\n") +
        "\n",
    );
    try {
      if (worker.dead) throw worker.dead;
      const done = new Promise<void>((resolve, reject) => {
        const timer =
          options.timeout !== undefined
            ? setTimeout(() => {
                if (worker.waiter?.token !== token) return;
                worker.waiter = null;
                worker.proc.kill();
                reject(new Error(`shared PowerShell timed out after ${options.timeout} ms`));
              }, options.timeout)
            : undefined;
        worker.waiter = {
          token,
          resolve: () => {
            if (timer) clearTimeout(timer);
            resolve();
          },
          reject: (err) => {
            if (timer) clearTimeout(timer);
            reject(err);
          },
        };
      });
      worker.proc.stdin!.write(wrapperFile + "\n");
      await done;
      const status = Number.parseInt(readFileSync(exitFile, "utf8").trim(), 10) || 0;
      const stdout = readFileSync(outFile, "utf8");
      const stderr = readFileSync(errFile, "utf8");
      return { status, stdout, stderr };
    } catch (err) {
      return { status: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
    } finally {
      if ("command" in target) rmSync(innerFile, { force: true });
      for (const f of [wrapperFile, outFile, errFile, exitFile]) rmSync(f, { force: true });
    }
  };
  const next = worker.queue.then(run, run);
  worker.queue = next.then(
    () => {},
    () => {},
  );
  return next;
}

describe("Windows installer", { concurrency: 4 }, () => {

after(async () => {
  const workers = [...sharedWorkers.values()];
  sharedWorkers.clear();
  for (const w of workers) {
    try {
      if (!w.dead && w.proc.stdin?.writable) w.proc.stdin.end("EXIT\n");
    } catch {}
    const timer = setTimeout(() => {
      try { w.proc.kill(); } catch {}
    }, 2000);
    await w.exited;
    clearTimeout(timer);
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test("the Windows installer has every placeholder filled, in both languages and channels", () => {
  for (const lang of ["zh", "en"] as const) {
    for (const channel of ["stable", "beta"] as const) {
      const script = windowsInstallScript("https://ember.test", channel, lang);
      assert.doesNotMatch(script, /__[A-Z]+_*/);
      assert.match(script, new RegExp(`\\$channel = if \\(\\$env:STILLFAIL_CHANNEL\\) \\{ \\$env:STILLFAIL_CHANNEL \\} else \\{ '${channel}' \\}`));
    }
  }
  // A message with values is PowerShell's -f over them, its quotes doubled.
  assert.match(windowsInstallScript("https://ember.test", "stable", "en"), /\('[^']*\{0\}[^']*' -f \$nodeVersion\)/);
});

test("the Windows installer a release carries says the product of the cloud it is told, a station come from still.fail's as still.fail's", () => {
  for (const lang of ["zh", "en"] as const) {
    const script = bundledWindowsInstallScript(lang);
    // (what is said: neither the comments, nor the task names and homes the script goes by)
    const said = script.split("\n").filter((l) => /^\s*[^#\s]/.test(l) && /still\.fail/.test(l) && !/\$productName = 'still\.fail'|HasStation \$before 'still\.fail'/.test(l));
    assert.equal(said.length, 1, said.join("\n"));
    assert.match(said[0]!, /stillfail[^']*STILLFAIL_DATA=\{1\}/);
    // The cloud's name is taken before the station's own home may make $productName another's.
    const named = script.indexOf("$cloudName = $productName");
    assert.ok(named > script.indexOf("$productName = 'monoid'") && named < script.indexOf("$leafData -eq '.stillfail'"));
  }
  const script = bundledWindowsInstallScript("en");
  assert.ok(script.includes("Say (('{0} station updated; running agents weren''t interrupted' -f $cloudName))"));
  assert.ok(script.includes("Say (('{0} station is already up to date ({1}); no update needed' -f $cloudName, $short))"));
});

test("the installer a Windows release carries is the cloud's, its cloud the one the station names", () => {
  for (const lang of ["zh", "en"] as const) {
    const script = bundledWindowsInstallScript(lang);
    assert.ok(script.startsWith(String.fromCharCode(0xfeff)), "with a BOM");
    assert.doesNotMatch(script, /__[A-Z]+_*/);
    assert.match(script, /^\$origin = \$env:STILLFAIL_ORIGIN\nif \(-not \$origin\) \{/m);
    assert.match(script, new RegExp(`\\$lang = if \\(\\$env:STILLFAIL_INSTALL_LANG\\) \\{ \\$env:STILLFAIL_INSTALL_LANG \\} else \\{ '${lang}' \\}`));
  }
  const script = windowsInstallScript("https://ember.test");
  // The release's hash, when the station gives it, checked before it is opened; its own installer handed it, once.
  assert.match(script, /if \(\$env:STILLFAIL_RELEASE_SHA256 -and \(Get-FileHash -Algorithm SHA256 \$zip\)\.Hash -ne \$env:STILLFAIL_RELEASE_SHA256\) \{ Fail/);
  const hashIdx = script.indexOf("STILLFAIL_RELEASE_SHA256 -and (Get-FileHash");
  assert.ok(hashIdx < script.indexOf('Extract-ZipMember $zip "stillfail/bin/install.$lang.ps1"'));
  assert.ok(hashIdx < script.indexOf("Expand-ZipFast $zip $tmp"));
  assert.ok(script.includes("-match '[\\\\/]stillfail-handed-[0-9a-f]+[\\\\/]stillfail\\.zip$'"));
  assert.match(script, /if \(\$env:STILLFAIL_RELEASE_SHA256 -and -not \$env:STILLFAIL_INSTALLER_HANDED -and \$lang -match '\\A\[A-Za-z0-9_-\]\+\\z'\) \{\s*\$itsOwn = Join-Path \$tmp 'install-handed\.ps1'\s*if \(Extract-ZipMember \$zip "stillfail\/bin\/install\.\$lang\.ps1" \$itsOwn\)/);
  // node.exe checked by its signed hash when there is one.
  assert.match(script, /if \(\$signedNode -and \(Get-FileHash -Algorithm SHA256 \(Join-Path \$part 'node\.exe'\)\)\.Hash -ne \$signedNode\) \{ Fail/);
});

test("a Windows machine joins before the install lock is asked for and before anything of it is stopped or replaced", () => {
  const script = windowsInstallScript("https://ember.test");
  assert.equal(script.match(/\$enrollCode = JoinStation/g)?.length, 1, "joined once");
  const early = script.indexOf("  $enrollCode = JoinStation $new\n  if ($enrollCode -ne 0) { exit $enrollCode }\n");
  assert.ok(early > 0);
  for (const later of ["$lockDir = Join-Path $run 'install.lock'", "if (Ask 'handover')", "if (Ask 'drain')", "Stop-ScheduledTask -TaskName $task", "try { Swap }"]) assert.ok(script.indexOf(later) > early, later);
  // What the station's command says is shown, never taken for the function's answer.
  assert.match(script, /enroll \$origin \$asked --stay --data \$data @pin \| Out-Host\n    \$code = \$LASTEXITCODE/);
});

test("the station's logon task runs elevated only when -Admin is asked for, and keeps it over updates", () => {
  const script = windowsInstallScript("https://ember.test");
  // Opt-in: the -Admin switch, STILLFAIL_ADMIN, or a windows.json that kept admin.
  assert.match(script, /param\(\[string\]\$Token = '', \[string\]\$Lock = '', \[string\]\$Rig = '', \[switch\]\$Admin\)/);
  assert.match(script, /\$adminRun = \$Admin -or \(\$apart\.admin -eq \$true\) -or \(\$env:STILLFAIL_ADMIN -eq '1'\)/);
  assert.match(script, /\$runLevel = if \(\$adminRun\) \{ 'Highest' \} else \{ 'Limited' \}/);
  // The one place the run level is set is the parameter, never a hard-coded Limited/Highest.
  assert.match(script, /-LogonType Interactive -RunLevel \$runLevel\b/);
  assert.doesNotMatch(script, /-RunLevel (Highest|Limited)\b/);
  // Kept in windows.json so the station's own updates stay elevated, and carried over the release handoff.
  assert.match(script, /if \(\$adminRun\) \{ \$kept\.admin = \$true \}/);
  assert.match(script, /if \(\$adminRun\) \{ \$env:STILLFAIL_ADMIN = '1' \}/);
});

test("the Windows installer keeps its state in its own scope", () => {
  // It runs as a script block (`& ([scriptblock]::Create(...))`): $script: and $global: there are its caller's, so a
  // function setting one leaves the installer's variable as it was.
  assert.deepEqual(windowsInstallScript("https://ember.test").match(/\$(script|global):\w+/gi) ?? [], []);
});

test("what the installer and the uninstaller stop is every program a Windows release runs from its directory, the Pion reader too", () => {
  // `$ours`: the processes of the release, by name, ended before its files are replaced or taken away; one left running
  // holds its .exe open, and the swap or the removal fails (stillfail-cli.exe too: `stillfail start` waits in it).
  const names = (script: string) => [...script.match(/\$ours = \{[^\n]*-and \$_\.Name -in ([^}]*) \}/)![1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  const installer = names(windowsInstallScript("https://ember.test"));
  assert.deepEqual(installer, [
    "node.exe",
    "stillfail-station.exe",
    "stillfail-station-w.exe",
    "stillfail-reader.exe",
    "stillfail-pion.exe",
    "stillfail-station-pion.exe",
    "stillfail-cli.exe",
  ]);
  // bin/stillfail.ps1's `uninstall` stops the same plus stillfail-rescue.exe (pion/app/native/station_uninstall.h
  // carries it word for word, pion/app/native/station_uninstall_test.c holds them the same).
  assert.deepEqual(names(readFileSync(new URL("../../bin/stillfail.ps1", import.meta.url), "utf8")), [
    ...installer,
    "stillfail-rescue.exe",
  ]);
});

test("the Windows installer searches no modules for its cmdlets or for a program not on PATH", { skip: !powershell && "no PowerShell" }, async () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  const load = script.match(/^'Microsoft\.PowerShell\.Management'.* \| ForEach-Object .*$/m)![0];
  const find = script.match(/^function FindProgram\(.*$/m)![0];
  // Loaded before the first cmdlet, and every program looked for by FindProgram.
  assert.ok(script.indexOf(load) < script.indexOf("Remove-Item"));
  assert.equal(script.match(/^(?!\s*#).*Get-Command/gm), null);
  const dir = mkdtempSync(join(tmpdir(), "install-modules-"));
  try {
    // A module of the machine with a command of that name: found by who looks through the modules. And one that throws.
    for (const [name, body] of [["Probe.Found", "function stillfail-probe { }"], ["Probe.Broken", "throw 'broken'"]]) {
      mkdirSync(join(dir, name!));
      writeFileSync(join(dir, name!, `${name}.psm1`), `${body}\n`);
    }
    // Programs on PATH, as npm's shims are.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "probe-cmd.cmd"), "@exit /b 0\r\n");
    writeFileSync(join(bin, "probe-ps1.ps1"), "exit 0\n");
    const file = join(dir, "run.ps1");
    writeFileSync(file, "\ufeff" + [
      "$ErrorActionPreference = 'Stop'",
      // (no cmdlet before the load, nor between it and what it loaded: one would load its own module)
      "$env:PATH = [IO.Path]::Combine($env:TEST_DIR, 'bin') + [IO.Path]::PathSeparator + $env:PATH",
      "$env:PSModulePath = $env:TEST_DIR + [IO.Path]::PathSeparator + $env:PSModulePath",
      load.replace("'Microsoft.PowerShell.Management'", "'Probe.NotThere', 'Probe.Broken', 'Microsoft.PowerShell.Management'"),
      "'loaded ' + [bool](Get-Module Microsoft.PowerShell.Management) + ' ' + [bool](Get-Module Microsoft.PowerShell.Utility)",
      find,
      // (from here on the machine's modules are these two alone: Get-Command below takes no scan of the rest)
      "$env:PSModulePath = $env:TEST_DIR",
      "'cmd ' + (Split-Path -Leaf (FindProgram probe-cmd.cmd).Source)",
      "'ps1 ' + (Split-Path -Leaf (FindProgram probe-ps1).Source)",
      "Set-Alias probe-alias probe-ps1",
      "'alias ' + (FindProgram probe-alias).Name",
      "if ($IsWindows -ne $false) { 'bare ' + (Split-Path -Leaf (FindProgram probe-cmd).Source) }",
      "'program ' + [bool](& { Set-StrictMode -Version Latest; FindProgram stillfail-probe })",
      "'module ' + [bool](Get-Command stillfail-probe -ErrorAction SilentlyContinue)",
    ].join("\n"));
    const ran = await runPs(powershell!, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], { env: { ...process.env, TEST_DIR: dir } });
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
    assert.equal(ran.stderr, "");
    assert.deepEqual(ran.stdout.trim().split(/\r?\n/), ["loaded True True", "cmd probe-cmd.cmd", "ps1 probe-ps1.ps1", "alias probe-alias", ...(process.platform === "win32" ? ["bare probe-cmd.cmd"] : []), "program False", "module True"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Windows installer checks for Git Bash and warns before and after install when missing (FB-54, FB-143)", () => {
  for (const lang of ["zh", "en"] as const) {
    const script = windowsInstallScript("https://ember.test", "stable", lang);
    assert.match(script, /^function Test-GitBash \{/m);
    assert.match(script, /CLAUDE_CODE_GIT_BASH_PATH/);
    assert.match(script, /Git\\bin\\sh\.exe/);
    assert.match(script, /git-scm\.com\/download\/win/);
    assert.match(script, /FindProgram winget/);
    assert.match(script, /winget install --id Git\.Git -e --source winget/);
    // Pre-install reminder runs before download, skipped on handoff and silent self-updates (STILLFAIL_RELEASE_SHA256).
    const preIdx = script.indexOf("if (-not $env:STILLFAIL_INSTALLER_HANDED -and -not $env:STILLFAIL_RELEASE_SHA256 -and -not (Test-GitBash))");
    const dlIdx = script.indexOf("Step 'download'");
    const postIdx = script.indexOf("if (-not (Test-GitBash))");
    assert.ok(preIdx > 0, "pre-install Git Bash check missing");
    assert.ok(dlIdx > preIdx, "pre-install Git Bash check must run before download");
    assert.ok(postIdx > dlIdx, "post-install Git Bash check must run after install");
    const noGitCount = script.match(/git-scm\.com\/download\/win/g)?.length ?? 0;
    assert.equal(noGitCount, 2, "expected both pre-install and post-install Git Bash reminders");
  }
});

test("the monoid Windows installer goes on with the still.fail station already here", { skip: powershell ? false : "no PowerShell here" }, async () => {
  const script = windowsInstallScript("https://app.monoid.build");
  const fn = (name: string) => script.match(new RegExp(`^function ${name}\\(.*?^}$`, "ms"))![0];
  const dir = mkdtempSync(join(tmpdir(), "install-ps-home-"));
  try {
    const at = (name: string, ...files: string[]) => {
      const home = join(dir, name);
      mkdirSync(home);
      for (const file of files) mkdirSync(join(home, file), { recursive: true });
      return home;
    };
    const homes: [string, string, string][] = [
      [at("run-by-the-app", ".stillfail/bundled"), "", ".stillfail"],
      [at("installed", ".stillfail/app"), "", ".stillfail"],
      [at("both", ".stillfail/app", ".monoid/app"), "", ".monoid"],
      [at("fresh"), "", ".monoid"],
      [at("empty", ".stillfail"), "", ".monoid"],
      [at("tasks", ".stillfail/app"), "9d2e6a41c07b", ".monoid"],
      [at("only-tasks", ".stillfail/mesh"), "", ".monoid"],
      [at("its-task", ".stillfail"), "", ".stillfail"],
      [at("its-task-named", ".stillfail"), "", ".stillfail"],
      [at("its-task-slashes", ".stillfail"), "", ".stillfail"],
      [at("another-homes-task", ".stillfail"), "", ".monoid"],
    ];
    const cloud = { origin: "https://app.still.fail", workspace: "w1", joined: [{ workspace: "w2", rig: { owner: "u2" } }] };
    writeFileSync(join(homes[1]![0], ".stillfail", "app", "x"), "");
    mkdirSync(join(homes[1]![0], ".stillfail", "mesh"));
    writeFileSync(join(homes[1]![0], ".stillfail", "mesh", "cloud.json"), JSON.stringify(cloud, null, 2));
    writeFileSync(join(dir, "only-tasks", ".stillfail", "mesh", "cloud.json"), JSON.stringify({ ...cloud, rig: { owner: "u1" } }, null, 2));
    writeFileSync(join(dir, "its-task-named", ".stillfail", "windows.json"), '{ "task": "mine" }');
    // (the machine's tasks, by name, in place of Windows' own: what each runs)
    const tasks = (home: string) => {
      const of = (name: string, data: string) => `if ($TaskPath -eq '\\' -and $TaskName -eq '${name}') { return @{ Actions = @(@{ Execute = 'station-w.exe'; Arguments = 'run --data "${q(data)}"'; WorkingDirectory = $null }) } }`;
      const said: Record<string, string> = {
        [join(dir, "its-task")]: of("still.fail station", join(home, ".stillfail")),
        [join(dir, "its-task-named")]: of("mine", join(home, ".stillfail")),
        [join(dir, "its-task-slashes")]: of("still.fail station", `${home.replaceAll("\\", "/")}\\.stillfail`),
        [join(dir, "another-homes-task")]: of("still.fail station", join(home, ".stillfail-test")),
      };
      return `function Get-ScheduledTask { param($TaskPath, $TaskName) ${said[home] ?? ""}; throw 'no such task' }`;
    };
    const file = join(dir, "home.ps1");
    writeFileSync(file, "\ufeff" + ["$product = 'monoid'; $productName = 'monoid'", "function Say([string]$t) { [Console]::Error.WriteLine($t) }", fn("HasStation"), fn("OnlyTasks"), fn("StationHome"),
      ...homes.map(([home, rig]) => `${tasks(home)}\n$Rig = '${rig}'; [Console]::Out.WriteLine((StationHome '${q(home)}'))`)].join("\n"));
    const ran = await runPs(powershell!, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file]);
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(ran.stdout.trim().split(/\r?\n/), homes.map(([home, , own]) => join(home, own)));
    assert.ok(ran.stderr.includes(`STILLFAIL_DATA=${join(homes[0]![0], ".monoid")}`), ran.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the monoid Windows installer keeps still.fail's command for ~/.stillfail", () => {
  const script = windowsInstallScript("https://app.monoid.build", "beta", "zh");
  assert.match(script, /\$leafData -eq '\.stillfail'.*\$product = 'stillfail'; \$productName = 'still\.fail'/);
  assert.match(script, /\$leafData -eq '\.monoid'.*\$product = 'monoid'; \$productName = 'monoid'/);
  // Both pre-lock and in-lock task derivation use $productName after home-based ownership resolution.
  assert.ok(script.indexOf("$leafData -eq '.stillfail'") < script.indexOf("else { $task = DefaultTask }"));
  // The tasks take the new name only once the station serves, and before rescue's is looked after by that name.
  assert.equal(script.match(/^\s*CleanupOld\n\$startedAs = \$task\n\$task = RenameTasks\n\$rescueTask = "\$task rescue"\nEnsureRescue\n(?:#.*\n)+if \(\$handed -or \(\$byTask -and \$task -ne \$startedAs\)\) \{ WatchLauncher \}\nWriteServiceTemplateRev$/m)?.length, 1);
  assert.equal(script.match(/\$task = RenameTasks\n/g)?.length, 2);
});

/** Where the script takes back the word that one before it left for it. */
const takenBack = (script: string) => script.match(/^\$revAsked = ServiceTemplateRev\n.*\n.*$/m)![0];

test("a launcher handed over is given this release's task program, and nothing else is stopped for it", { skip: powershell ? false : "no PowerShell here" }, async () => {
  const script = windowsInstallScript("https://app.monoid.build", "stable", "en");
  const fn = (name: string) => script.match(new RegExp(`^function ${name}(?:\\(.*?)? \\{.*?^\\}$`, "ms"))![0];
  const dir = mkdtempSync(join(tmpdir(), "install-ps-watch-"));
  const given = ["stop", "end 11", "end 12", "start"];
  // `goes`: how often the task still says it runs once stopped; `comes`: which start brings a program that stays.
  const cases: { name: string; before?: string; did: string[]; rev: string; said?: string }[] = [
    { name: "a program from before", did: given, rev: "4" },
    { name: "still under way for a while once stopped", before: "$goes = 6", did: given, rev: "4" },
    { name: "renamed: its program is the old task's", before: "$rev = '3'; $state = 'Ready'", did: given, rev: "4" },
    { name: "has it", before: "$rev = '4'", did: [], rev: "4" },
    { name: "has it since the revision before, whose program is the same", before: "$rev = '3'", did: [], rev: "4" },
    { name: "turned off", before: "$on = $false", did: [], rev: "4" },
    { name: "no task", before: "$there = $false", did: [], rev: "4" },
    { name: "the rename still to do", before: "$rename.left = $true", did: [], rev: "4 again" },
    { name: "the rename refused", before: "$rename.refused = $true", did: given, rev: "4 again" },
    // (the rename is asked for until it is done)
    { name: "and refused again", before: "$rename.refused = $true; $rev = '4 again'", did: given, rev: "4 again" },
    { name: "still to do the second time", before: "$rename.left = $true; $rev = '4 again'", did: given, rev: "4 again" },
    { name: "asked for again", before: "$rev = '4 again'", did: given, rev: "4" },
    { name: "asked for again, kept by one without the rights", before: "$rev = '4 again kept'", did: given, rev: "4" },
    { name: "asked for again by the revision before", before: "$rev = '3 again'", did: given, rev: "4" },
    { name: "and refused once more", before: "$rename.refused = $true; $rev = '4 again kept'", did: given, rev: "4 again" },
    { name: "it comes the second time", before: "$comes = 2", did: [...given, "stop", "start"], rev: "4" },
    // (the next update by this script once more, and no reason to keep every one after going by it)
    { name: "it never stays", before: "$comes = 9", did: [...given, "stop", "start", "stop", "start"], rev: "4 again", said: "it did not stay" },
    { name: "refused", before: "$refuse = $true", did: [...given.slice(0, 3), "stop", "stop"], rev: "4 again", said: "the task could not be run" },
    { name: "one with more rights stays", before: "$goes = 999; $ends = $false", did: given.slice(0, 3), rev: "4 again", said: "the one before could not be ended" },
    { name: "and stays again", before: "$rev = '4 again'; $goes = 999; $ends = $false", did: given.slice(0, 3), rev: "4", said: "the one before could not be ended" },
    { name: "turned off meanwhile", before: "$comes = 9; $off = 1", did: given, rev: "4" },
  ];
  try {
    const file = join(dir, "watch.ps1");
    writeFileSync(
      file,
      "\ufeff" +
        [
          "$ErrorActionPreference = 'Stop'",
          "function Start-Sleep { param($Milliseconds) }",
          "function Get-ScheduledTask { param($TaskName, $ErrorAction) if (-not $there) { return }; if ($now.stopped -and $now.state -eq 'Running') { if ($now.goes -gt 0) { $now.goes-- } else { $now.state = 'Ready' } }; [pscustomobject]@{ State = $now.state; Settings = [pscustomobject]@{ Enabled = ($on -and -not ($off -and $now.starts -ge $off)) } } }",
          "function Stop-ScheduledTask { param($TaskName, $ErrorAction) [void]$log.Add('stop'); $now.stopped = $true; $now.goes = $goes }",
          "function Stop-Process { param($Id, [switch]$Force, $ErrorAction) [void]$log.Add('end ' + $Id); if ($ends) { $now.pids = @($now.pids | Where-Object { $_ -ne $Id }) } }",
          // One that runs is not run a second time, and nothing says so
          "function Start-ScheduledTask { param($TaskName, $ErrorAction) if ($refuse) { throw 'Access is denied.' }; [void]$log.Add('start'); $now.starts++; if ($now.state -ne 'Running' -and $now.starts -ge $comes) { $now.state = 'Running'; $now.stopped = $false; $now.pids = @($now.pids) + 20 } }",
          "function Get-Process { param($Name, $ErrorAction) $now.pids | ForEach-Object { [pscustomobject]@{ Id = $_ } } }",
          "$ours = { foreach ($p in $now.pids) { [pscustomobject]@{ Name = 'stillfail-station-w.exe'; ProcessId = $p } }; foreach ($p in @('stillfail-station.exe', 10), @('stillfail-station-pion.exe', 9)) { [pscustomobject]@{ Name = $p[0]; ProcessId = $p[1] } } }",
          script.match(/^\$watch = .*$/m)![0], script.match(/^\$shells = .*$/m)![0],
          script.match(/^function ServiceTemplateRev .*$/m)![0], fn("WatchLauncher"), fn("WriteServiceTemplateRev"),
          ...cases.flatMap(({ before }, i) => [
            "& {",
            `$data = '${q(join(dir, String(i)))}'; $run = Join-Path $data 'run'; New-Item -ItemType Directory -Force $run | Out-Null; $task = 'monoid station'; $watch.failed = $false; $watch.again = $false`,
            "$rename = @{ left = $false; refused = $false }; $log = New-Object Collections.ArrayList; $state = 'Running'; $rev = '2'; $on = $true; $there = $true; $refuse = $false; $goes = 0; $comes = 1; $ends = $true; $off = 0",
            before ?? "",
            "$now = @{ state = $state; stopped = $false; goes = 0; starts = 0; pids = @(11, 12) }; $file = Join-Path $run 'service-template-rev'; Set-Content $file $rev",
            // Should this one end before it is through, one more by this script comes, and then the station's own way.
            // Nothing of the rename is known yet where this stands
            "$then = $rename; $rename = @{ left = $false; refused = $false }", takenBack(script), "if ((ServiceTemplateRev) -ne $(if ($rev -eq '4 again') { '4 again kept' } else { $rev -replace '^4 again kept$', '4' })) { throw 'not taken back' }; $rename = $then",
            "WatchLauncher",
            "WriteServiceTemplateRev",
            "$said = Join-Path $data 'stillfail.log'",
            "@{ did = @($log); rev = $(if (Test-Path $file) { (Get-Content -Raw $file).Trim() } else { '' }); said = $(if (Test-Path $said) { (Get-Content -Raw $said) -replace '^.*next sign-in: |\\s+$' } else { '' }) } | ConvertTo-Json -Compress",
            "}",
          ]),
        ].join("\n"),
    );
    const ran = await runSharedPs(powershell!, { file });
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
    const seen = ran.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(seen.length, cases.length);
    for (const [i, { name, did, rev, said }] of cases.entries()) assert.deepEqual(seen[i], { did, rev, said: said ?? "" }, name);
    // (called where the release is there already too: what it finds the program by is made before)
    assert.ok(script.indexOf("\n$ours = {") < script.search(/^ +WatchLauncher$/m));
    // Whatever ends the launcher to start it itself ends the program that would start it again first.
    const stop = script.slice(script.indexOf("$stoppedPrev = $true"));
    assert.ok(stop.indexOf("$_.Name -eq 'stillfail-station-w.exe'") > 0 && stop.indexOf("$_.Name -eq 'stillfail-station-w.exe'") < stop.indexOf("Stop-Process -Id $station.ProcessId"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a ~/.stillfail station on monoid's cloud has its tasks renamed as they are, the old ones let go of last, or left as they were", { skip: powershell ? false : "no PowerShell here" }, async () => {
  const script = windowsInstallScript("https://app.monoid.build", "stable", "en");
  const fn = (name: string) => script.match(new RegExp(`^function ${name}(?:\\(.*?)? \\{.*?^\\}$`, "ms"))![0];
  const dir = mkdtempSync(join(tmpdir(), "install-ps-rename-"));
  try {
    const xml = (name: string, more = "") => `<Task><RegistrationInfo><URI>\\${name}</URI></RegistrationInfo><RunLevel>HighestAvailable</RunLevel>${more}</Task>`;
    type Case = { name: string; before?: string; after: Record<string, string>; task: string; left: boolean; json?: string | null };
    const both = { "monoid station": xml("monoid station", "<Enabled>false</Enabled>"), "monoid station rescue": xml("monoid station rescue") };
    const kept = { "still.fail station": xml("still.fail station", "<Enabled>false</Enabled>"), "still.fail station rescue": xml("still.fail station rescue") };
    const cases: Case[] = [
      { name: "renamed", after: both, task: "monoid station", left: false, json: "monoid station" },
      { name: "no rescue", before: "$tasks.Remove('still.fail station rescue')", after: { "monoid station": both["monoid station"] }, task: "monoid station", left: false, json: "monoid station" },
      { name: "its own cloud", before: "$cloudName = 'still.fail'", after: kept, task: "still.fail station", left: false },
      { name: "a home of its own", before: "$product = 'monoid'", after: kept, task: "still.fail station", left: false },
      { name: "named by a person", before: "$task = 'mine'", after: kept, task: "mine", left: false },
      { name: "named by this run", before: "$env:STILLFAIL_TASK = 'still.fail station'", after: kept, task: "still.fail station", left: false },
      { name: "another station's", before: "$tasks['still.fail station'].Arguments = 'run --data elsewhere'", after: kept, task: "still.fail station", left: false },
      { name: "the name taken", before: "Put 'monoid station' 'theirs' ''", after: { ...kept, "monoid station": xml("monoid station") }, task: "still.fail station", left: false },
      { name: "refused", before: "$refuse = 'register:monoid station'", after: kept, task: "still.fail station", left: false },
      // (made as administrator, by an update without those rights: not two of each)
      { name: "the old an administrator's", before: "$refuse = 'register:still.fail station'", after: kept, task: "still.fail station", left: false },
      { name: "rescue's old an administrator's", before: "$refuse = 'register:still.fail station rescue'", after: kept, task: "still.fail station", left: false },
      { name: "rescue's refused", before: "$refuse = 'register:monoid station rescue'", after: kept, task: "still.fail station", left: false },
      { name: "directories written another way", before: "$tasks['still.fail station'].Arguments = 'run --app a/b --data \"C:\\d\\\\\"'; $arguments = 'run --app a\\b --data \"C:/d\"'; $tasks['still.fail station rescue'].Arguments = 'run --data \"' + $data.Replace('/', '\\') + '\\\"'", after: both, task: "monoid station", left: false, json: "monoid station" },
      { name: "another station's directory, a longer one", before: "$tasks['still.fail station'].Arguments = 'run --app a --data d-b'", after: kept, task: "still.fail station", left: false },
      { name: "elevation under way", before: `Put 'still.fail station elevation' 'x' ''`, after: { ...kept, "still.fail station elevation": xml("still.fail station elevation") }, task: "still.fail station", left: true },
      { name: "elevation asked", before: `Set-Content (Join-Path $run 'elevation.json') '{"step":"asking"}'`, after: kept, task: "still.fail station", left: true },
      { name: "elevation done", before: `Set-Content (Join-Path $run 'elevation.json') '{"step":""}'`, after: both, task: "monoid station", left: false, json: "monoid station" },
      { name: "the old not let go", before: "$refuse = 'unregister:still.fail station'", after: { ...both, "still.fail station": kept["still.fail station"] }, task: "monoid station", left: true, json: "monoid station" },
      // (cut off after windows.json said the name: the next update lets go of what is left, and of nothing else)
      { name: "gone on with", before: "$task = 'monoid station'; Put 'monoid station' $launch $arguments", after: { ...both, "monoid station": xml("monoid station") }, task: "monoid station", left: false },
      // (cut off before it said it)
      { name: "gone on with, not said", before: "Put 'monoid station' $launch $arguments", after: { ...both, "monoid station": xml("monoid station") }, task: "monoid station", left: false, json: "monoid station" },
    ];
    const file = join(dir, "rename.ps1");
    writeFileSync(
      file,
      "\ufeff" +
        [
          "$ErrorActionPreference = 'Stop'",
          "function Put([string]$name, [string]$execute, [string]$with, [string]$more = '') { $tasks[$name] = @{ Execute = $execute; Arguments = $with; Xml = '<Task><RegistrationInfo><URI>\\' + $name + '</URI></RegistrationInfo><RunLevel>HighestAvailable</RunLevel>' + $more + '</Task>' } }",
          "function Get-ScheduledTask { param($TaskName, $ErrorAction) if ($tasks.ContainsKey($TaskName)) { return [pscustomobject]@{ TaskName = $TaskName; Actions = @([pscustomobject]$tasks[$TaskName]) } }; if ($ErrorAction -eq 'Stop') { throw 'no such task' } }",
          "function Export-ScheduledTask { param($TaskName, $ErrorAction) return $tasks[$TaskName].Xml }",
          // (what it runs is the XML's, which here says none: that of the task it was exported from)
          "function Register-ScheduledTask { param($TaskName, $Xml, [switch]$Force, $ErrorAction) if ($refuse -eq ('register:' + $TaskName)) { throw 'Access is denied.' }; $from = $TaskName.Replace('monoid', 'still.fail'); $tasks[$TaskName] = @{ Execute = $tasks[$from].Execute; Arguments = $tasks[$from].Arguments; Xml = $Xml }; [void]$log.Add('+' + $TaskName); return 'registered' }",
          "function Unregister-ScheduledTask { param($TaskName, [switch]$Confirm, $ErrorAction) if ($refuse -eq ('unregister:' + $TaskName)) { return }; $tasks.Remove($TaskName); [void]$log.Add('-' + $TaskName) }",
          fn("KeepApart"), fn("TaskRuns"), fn("TasksToRename"), fn("RenameTasks"), fn("WriteServiceTemplateRev"),
          ...cases.flatMap(({ before }, i) => [
            "& {",
            `$data = '${q(join(dir, String(i)))}'; $run = Join-Path $data 'run'; New-Item -ItemType Directory -Force $run | Out-Null`,
            "$product = 'stillfail'; $productName = 'still.fail'; $cloudName = 'monoid'; $task = 'still.fail station'; $env:STILLFAIL_TASK = $null; $binApart = 'C:\\its bin'; $adminRun = $true; $refuse = ''",
            "$launch = 'station-w.exe'; $arguments = 'run --app a --data d'; $rescueBin = 'rescue.exe'; $rename = @{ left = $false; refused = $false }; $watch = @{ failed = $false; again = $false }; $tasks = @{}; $log = New-Object Collections.ArrayList",
            "Put 'still.fail station' $launch $arguments '<Enabled>false</Enabled>'; Put 'still.fail station rescue' $rescueBin ('run --data \"' + $data + '\"')",
            before ?? "",
            "$task = RenameTasks",
            "WriteServiceTemplateRev",
            "$after = @{}; foreach ($n in $tasks.Keys) { $after[$n] = $tasks[$n].Xml }",
            "@{ task = $task; left = $rename.left; after = $after; log = @($log) } | ConvertTo-Json -Compress -Depth 4",
            "}",
          ]),
        ].join("\n"),
    );
    const ran = await runSharedPs(powershell!, { file });
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
    const said = ran.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line) as { task: string; left: boolean; after: Record<string, string>; log: string[] });
    assert.equal(said.length, cases.length);
    for (const [i, { name, before, after, task, left, json }] of cases.entries()) {
      assert.deepEqual(said[i]!.after, after, name);
      assert.equal(said[i]!.task, task, name);
      assert.equal(said[i]!.left, left, name);
      const windows = join(dir, String(i), "windows.json");
      assert.deepEqual(existsSync(windows) ? JSON.parse(readFileSync(windows, "utf8")) : null, json ? { task: json, bin: "C:\\its bin", admin: true } : null, name);
      // What is left to do, or was refused, is what makes a station's own update run this script again.
      const more = left || !!before?.includes("'register:");
      assert.equal(readFileSync(join(dir, String(i), "run", "service-template-rev"), "utf8").trim(), more ? "4 again" : "4", name);
    }
    assert.deepEqual(said[0]!.log, ["+still.fail station", "+monoid station", "+still.fail station rescue", "+monoid station rescue", "-still.fail station", "-still.fail station rescue"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("what an update keeps in windows.json is ASCII with no byte order mark: the station reads nothing past one, Windows PowerShell no other letters without one", { skip: powershell ? false : "no PowerShell here" }, async () => {
  const keep = windowsInstallScript("https://app.monoid.build").match(/^function KeepApart.*?^\}$/ms)![0];
  // (Windows PowerShell's Set-Content and Out-File write a mark with -Encoding UTF8, the PowerShell of other systems none)
  assert.doesNotMatch(keep, /Set-Content|Out-File/);
  const dir = mkdtempSync(join(tmpdir(), "install-ps-keep-"));
  try {
    const file = join(dir, "keep.ps1");
    writeFileSync(file, "\ufeff" + ["$ErrorActionPreference = 'Stop'", keep, `$data = '${q(dir)}'; $productName = 'still.fail'; $binApart = 'D:\\数据 é\\😀'; $adminRun = $true`, "KeepApart 'monoid station'"].join("\n"));
    const ran = await runSharedPs(powershell!, { file });
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
    const kept = readFileSync(join(dir, "windows.json"));
    assert.ok(kept.every((byte) => byte < 0x80), kept.toString());
    assert.deepEqual(JSON.parse(kept.toString()), { task: "monoid station", bin: "D:\\数据 é\\😀", admin: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Whether the script has administrator rights: `$admin` in a test, as Windows alone can say. */
const isAdmin = "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)";

test("an update that has to restart a station it lacks the rights for stops nothing, puts the release back and says so", { skip: powershell ? false : "no PowerShell here" }, async () => {
  const script = windowsInstallScript("https://app.monoid.build", "stable", "en");
  const fn = (name: string) => script.match(new RegExp(`^function ${name}(?:\\(.*?)? \\{.*?^\\}$`, "ms"))![0].replace(isAdmin, "$admin");
  const block = script.match(/^if \(-not \$handed\) \{\n.*?^ {4}exit 77\n {2}\}$/ms)?.[0];
  assert.ok(block);
  // Nothing of the station is touched before it is known.
  assert.doesNotMatch(block, /Stop-|Unregister-|drain/);
  const dir = mkdtempSync(join(tmpdir(), "install-ps-lacks-"));
  // `app`: the release in place afterwards; the station's own update put the new one there already, but for `fresh`.
  // `rev`: what an update before asked of this one, and what this one asks of the next.
  const cases: { name: string; before?: string; fresh?: true; code: number; app: string; rev?: [string, string] }[] = [
    // (it changed nothing, so it is asked again, of the one the station runs with the rights; not at every update after)
    { name: "without them, asked to run once more", code: 77, app: "old", rev: ["4 again", "4 again kept"] },
    { name: "and without them again", code: 77, app: "old", rev: ["4 again kept", "4"] },
    { name: "without them, nothing asked", code: 77, app: "old", rev: ["4", "4"] },
    { name: "without them, from a release before", code: 77, app: "old", rev: ["2", "2"] },
    { name: "an administrator, asked by one without them", before: "$admin = $true", code: 0, app: "new", rev: ["4 again kept", "4"] },
    { name: "an administrator, asked to run once more", before: "$admin = $true", code: 0, app: "new", rev: ["4 again", "4"] },
    { name: "without them", code: 77, app: "old" },
    { name: "without them, nothing in place yet", fresh: true, code: 77, app: "old" },
    { name: "without them, the new release what runs", before: "$ran = '0.1.2'", code: 77, app: "new" },
    { name: "an administrator", before: "$admin = $true", code: 0, app: "new" },
    { name: "a task without them", before: "$level = 'Limited'", code: 0, app: "new" },
    { name: "Windows lets this user", before: "$refuse = $false", code: 0, app: "new" },
    { name: "no task", before: "$haveTask = $false", code: 0, app: "new" },
  ];
  try {
    await Promise.all(
      cases.map(async ({ name, before, fresh, code, app, rev }, i) => {
        const data = join(dir, String(i));
        const release = (at: string, version: string, build: string) => {
          mkdirSync(join(data, at), { recursive: true });
          writeFileSync(join(data, at, "VERSION"), version + "\n");
          writeFileSync(join(data, at, "BUILD"), build + "\n");
        };
        release("given", "new", "2");
        if (fresh) release("app", "old", "1");
        else {
          release("app", "new", "2");
          release("app.old-1700000000", "old", "1");
        }
        const word = join(data, "run", "service-template-rev");
        if (rev) {
          mkdirSync(join(data, "run"));
          writeFileSync(word, rev[0] + "\n");
        }
        const file = join(data, "lacks.ps1");
        writeFileSync(
          file,
          "\ufeff" +
            [
              "$ErrorActionPreference = 'Stop'",
              loadCmdlets,
              `$data = '${q(data)}'; $app = Join-Path $data 'app'; $new = Join-Path $data 'given'; $version = Join-Path $app 'VERSION'; $task = 'monoid station'`,
              "$handed = $false; $forceRestart = $true; $haveTask = $true; $prevTaskXml = '<Task/>'; $adminRun = $false; $swap = @{ done = $false; aside = $null }",
              "$admin = $false; $level = 'Highest'; $refuse = $true; $ran = '0.1.1'",
              before ?? "",
              "function Get-ScheduledTask { param($TaskName, $ErrorAction) [pscustomobject]@{ Principal = [pscustomobject]@{ RunLevel = $level } } }",
              "function Register-ScheduledTask { param($TaskName, $Xml, [switch]$Force, $ErrorAction) if ($refuse) { throw 'Access is denied.' } }",
              "function Said { [pscustomobject]@{ version = $ran } }",
              "function Fail([string]$text) { throw $text }",
              "function KeepApart([string]$named) { [Console]::Out.Write(\"kept $named $adminRun \") }",
              "$run = Join-Path $data 'run'; $rename = @{ left = $false; refused = $false }", script.match(/^\$watch = .*$/m)![0],
              script.match(/^function ServiceTemplateRev .*$/m)![0], fn("WriteServiceTemplateRev"), takenBack(script),
              fn("PutBack"), fn("LacksRights"), fn("AskRights"), block, "}",
              "[Console]::Out.Write('went on'); if (Test-Path $run) { WriteServiceTemplateRev }",
            ].join("\n"),
        );
        const ran = await runPs(powershell!, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file]);
        assert.deepEqual([ran.status, ran.stdout], code ? [code, "kept monoid station True "] : [0, "went on"], `${name}: ${ran.stderr}`);
        if (code) assert.match(ran.stderr, /administrator/, name);
        assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8").trim(), app, name);
        assert.equal(existsSync(join(data, "app.failed")), false, name);
        assert.equal(existsSync(word) ? readFileSync(word, "utf8").trim() : undefined, rev?.[1], name);
      }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an update that may not rename the tasks hands nothing over, once, for the one that has the rights", { skip: powershell ? false : "no PowerShell here" }, async () => {
  const script = windowsInstallScript("https://app.monoid.build", "stable", "en");
  const fn = (name: string) => script.match(new RegExp(`^function ${name}(?:\\(.*?)? \\{.*?^\\}$`, "ms"))![0].replace(isAdmin, "$admin");
  const block = script.match(/^if \(\$runId -and -not \$Token .*?^\}$/ms)?.[0];
  assert.ok(block);
  // Before the new release is put in place, or the station asked to go.
  assert.ok(script.indexOf(block) < script.indexOf("\nif (-not $anew -and -not $forceRestart -and $station -and $sameTask"));
  const dir = mkdtempSync(join(tmpdir(), "install-ps-asked-"));
  // `rev`: the word it finds, the one there should it end early, and the one it leaves once it is through.
  const cases: { name: string; before?: string; code: number; rev: [string, string, string?] }[] = [
    { name: "without them", code: 77, rev: ["4 again", "4 again kept"] },
    { name: "and without them again", code: 0, rev: ["4 again kept", "4", "4 again"] },
    { name: "with them then", before: "$admin = $true", code: 0, rev: ["4 again kept", "4", "4"] },
    // (what the task is called, not what an update before said of it: that word was taken back too soon)
    { name: "said to be done", code: 77, rev: ["4", "4 again kept"] },
    { name: "from the revision before", code: 77, rev: ["3", "4 again kept"] },
    { name: "from the revision before, asked", code: 77, rev: ["3 again", "4 again kept"] },
    { name: "done", before: "$tasks = @{ 'monoid station' = $tasks['still.fail station'] }; $task = 'monoid station'", code: 0, rev: ["4", "4", "4"] },
    { name: "an administrator", before: "$admin = $true", code: 0, rev: ["4 again", "4 again kept", "4"] },
    { name: "a task without them", before: "$level = 'Limited'", code: 0, rev: ["4 again", "4 again kept", "4 again"] },
    { name: "one a person runs", before: "$runId = ''", code: 0, rev: ["4 again", "4 again kept", "4 again"] },
    { name: "one that joins", before: "$Token = 'a-token'", code: 0, rev: ["4 again", "4 again kept", "4 again"] },
  ];
  try {
    await Promise.all(
      cases.map(async ({ name, before, code, rev }, i) => {
        const data = join(dir, String(i));
        const word = join(data, "run", "service-template-rev");
        mkdirSync(join(data, "run"), { recursive: true });
        writeFileSync(word, rev[0] + "\n");
        const file = join(data, "asked.ps1");
        writeFileSync(
          file,
          "\ufeff" +
            [
              "$ErrorActionPreference = 'Stop'",
              loadCmdlets,
              `$data = '${q(data)}'; $run = Join-Path $data 'run'; $task = 'still.fail station'; $runId = '1'; $Token = ''; $forceRestart = $false; $haveTask = $true; $prevTaskXml = '<Task/>'; $adminRun = $false`,
              "$product = 'stillfail'; $productName = 'still.fail'; $cloudName = 'monoid'; $env:STILLFAIL_TASK = $null; $launch = 'station-w.exe'; $arguments = 'run'; $rescueBin = 'rescue.exe'",
              "$admin = $false; $level = 'Highest'; $rename = @{ left = $false; refused = $false }; $tasks = @{ 'still.fail station' = @{ Execute = $launch; Arguments = $arguments } }",
              before ?? "",
              "function Get-ScheduledTask { param($TaskName, $ErrorAction) if ($tasks.ContainsKey($TaskName)) { return [pscustomobject]@{ Principal = [pscustomobject]@{ RunLevel = $level }; Actions = @([pscustomobject]$tasks[$TaskName]) } }; if ($ErrorAction -eq 'Stop') { throw 'no such task' } }",
              "function Export-ScheduledTask { param($TaskName, $ErrorAction) '<Task/>' }",
              "function Register-ScheduledTask { param($TaskName, $Xml, [switch]$Force, $ErrorAction) if (-not $admin) { throw 'Access is denied.' }; $tasks[$TaskName] = @{ Execute = $launch; Arguments = $arguments } }",
              "function Unregister-ScheduledTask { param($TaskName, [switch]$Confirm, $ErrorAction) $tasks.Remove($TaskName) }",
              "function KeepApart([string]$named) { [Console]::Out.Write(\"kept $named $adminRun \") }",
              script.match(/^\$watch = .*$/m)![0],
              script.match(/^function ServiceTemplateRev .*$/m)![0], fn("TaskRuns"), fn("TasksToRename"), fn("RenameTasks"), fn("WriteServiceTemplateRev"), takenBack(script),
              fn("LacksRights"), fn("AskRights"), block,
              "function KeepApart([string]$named) {}",
              "[Console]::Out.Write('went on ' + (ServiceTemplateRev))",
              "$task = RenameTasks; WriteServiceTemplateRev",
            ].join("\n"),
        );
        const ran = await runPs(powershell!, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file]);
        assert.deepEqual([ran.status, ran.stdout], code ? [code, "kept still.fail station True "] : [0, "went on " + rev[1]], `${name}: ${ran.stderr}`);
        assert.equal(readFileSync(word, "utf8").trim(), code ? rev[1] : rev[2], name);
      }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** What bin/stillfail.ps1's `uninstall` does first, up to its tasks gone. `$admin`: who runs it, which Windows alone can say. */
function tasksTaken() {
  const own = readFileSync(new URL("../../bin/stillfail.ps1", import.meta.url), "utf8").match(/^ {2}\$product = 'stillfail'.*?^ {2}foreach \(\$t in \$tasks\) .*?^ {2}\}/ms)?.[0].replace(isAdmin, "$admin");
  assert.ok(own?.includes("$admin"));
  return own;
}

test("uninstall without the administrator rights that the station has changes nothing, and says what to do", { skip: powershell ? false : "no PowerShell here" }, async () => {
  const home = mkdtempSync(join(tmpdir(), "install-ps-rights-"));
  try {
    mkdirSync(join(home, ".stillfail"));
    // (run as administrator, the station's task has the rights, Windows lets it be registered again)
    const cases = [[false, true, false], [false, false, false], [false, true, true], [false, false, true], [true, true, false]];
    for (const [admin, high, allowed] of cases) {
      const file = join(home, "rights.ps1");
      writeFileSync(
        file,
        "\ufeff" +
          [
            "$ErrorActionPreference = 'Stop'",
            loadCmdlets,
            `function Get-ScheduledTask { param($TaskName, $ErrorAction) if ($TaskName -eq 'still.fail station') { [pscustomobject]@{ TaskName = $TaskName; Principal = [pscustomobject]@{ RunLevel = '${high ? "Highest" : "Limited"}' }; Actions = @() } } }`,
            "function Export-ScheduledTask { param($TaskName, $ErrorAction) '<Task/>' }",
            `function Register-ScheduledTask { param($TaskName, $Xml, [switch]$Force, $ErrorAction) ${allowed ? "" : "throw 'Access is denied.'"} }`,
            "function Stop-ScheduledTask { param($TaskName, $ErrorAction) [Console]::Out.Write(\"ended $TaskName, \") }",
            "function Unregister-ScheduledTask { param($TaskName, [switch]$Confirm, $ErrorAction) [Console]::Out.Write(\"taken $TaskName\") }",
            `$env:USERPROFILE = '${q(home)}'; $full = Join-Path $env:USERPROFILE '.stillfail'; $admin = $${admin}`,
            tasksTaken(),
            "[Console]::Out.Write(', went on'); exit 0",
          ].join("\n"),
      );
      const ran = await runPs(powershell!, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file]);
      assert.deepEqual([ran.status, ran.stdout], admin || allowed ? [0, "ended still.fail station, taken still.fail station, went on"] : [5, ""], ran.stderr);
      if (!admin && !allowed) assert.match(ran.stderr, /nothing was changed\. This station was installed as administrator: open PowerShell as administrator, then run stillfail uninstall/);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("uninstall takes away the tasks a rename cut off left by the old name, none of another station", { skip: powershell ? false : "no PowerShell here" }, async () => {
  const own = tasksTaken();
  const home = mkdtempSync(join(tmpdir(), "install-ps-olds-"));
  try {
    const all = ["still.fail station", "still.fail station rescue", "monoid station", "monoid station rescue", "monoid station update", "monoid station 2"];
    // (what is left, by: the home, the task windows.json names, whose the still.fail ones are)
    const cases: [string, string | null, string, string[]][] = [
      [".stillfail", "monoid station", ".stillfail", ["monoid station 2"]],
      [".stillfail", "monoid station", ".elsewhere", ["monoid station 2", "still.fail station", "still.fail station rescue"]],
      [".stillfail", null, ".stillfail", ["monoid station", "monoid station 2", "monoid station rescue", "monoid station update"]],
    ];
    const file = join(home, "olds.ps1");
    writeFileSync(
      file,
      "\ufeff" +
        [
          "$ErrorActionPreference = 'Stop'",
          "function Get-ScheduledTask { param($TaskName, $ErrorAction) if ($there.ContainsKey($TaskName)) { [pscustomobject]@{ TaskName = $TaskName; Actions = @([pscustomobject]@{ Execute = 'w.exe'; Arguments = 'run --data \"' + $there[$TaskName] + '\"' }) } } }",
          "function Stop-ScheduledTask { param($TaskName, $ErrorAction) }",
          "function Unregister-ScheduledTask { param($TaskName, [switch]$Confirm, $ErrorAction) $there.Remove($TaskName) }",
          ...cases.flatMap(([leaf, task, whose], i) => {
            mkdirSync(join(home, String(i), leaf), { recursive: true });
            if (task) writeFileSync(join(home, String(i), leaf, "windows.json"), JSON.stringify({ task }));
            return [
              "& {",
              `$admin = $true; $env:USERPROFILE = '${q(join(home, String(i)))}'; $full = Join-Path $env:USERPROFILE '${leaf}'; $there = @{}`,
              ...all.map((name) => `$there['${name}'] = ${name.startsWith("still") ? `Join-Path $env:USERPROFILE '${whose}'` : name.endsWith("2") ? "'elsewhere'" : "$full"}`),
              own,
              "ConvertTo-Json -Compress @($there.Keys | Sort-Object)",
              "}",
            ];
          }),
        ].join("\n"),
    );
    const ran = await runSharedPs(powershell!, { file });
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
    assert.deepEqual(ran.stdout.trim().split(/\r?\n/).map((line) => (JSON.parse(line) as string[]).sort()), cases.map(([, , , left]) => left));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a station of ~/.monoid does not take the task the one of ~/.stillfail took its product's name for", { skip: powershell ? false : "no PowerShell here" }, async () => {
  const fn = windowsInstallScript("https://app.monoid.build").match(/^function DefaultTask \{.*?^\}$/ms)![0];
  const home = mkdtempSync(join(tmpdir(), "install-ps-default-"));
  try {
    mkdirSync(join(home, ".stillfail"));
    const file = join(home, "default.ps1");
    const ask = (product: string, name: string) => `$product = '${product}'; $productName = '${name}'; DefaultTask`;
    const json = q(join(home, ".stillfail", "windows.json"));
    writeFileSync(file, "\ufeff" + [`$env:USERPROFILE = '${q(home)}'`, fn, ask("monoid", "monoid"), `Set-Content '${json}' '{"task":"mine"}'`, ask("monoid", "monoid"), `Set-Content '${json}' '{"task":"monoid station"}'`, ask("monoid", "monoid"), ask("stillfail", "still.fail")].join("\n"));
    const ran = await runSharedPs(powershell!, { file });
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
    assert.deepEqual(ran.stdout.trim().split(/\r?\n/), ["monoid station", "monoid station", "monoid station 2", "still.fail station"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the stillfail command the installer writes runs the release under a home with other than ASCII in its path", { skip: (!hasWinPowershell || !hasCmd) && "no PowerShell and cmd" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "install-cmd-"));
  try {
    const home = join(dir, "张三");
    const release = join(home, ".stillfail", "app", "bin");
    mkdirSync(release, { recursive: true });
    writeFileSync(join(release, "stillfail.cmd"), "@echo the release's stillfail %*\r\n");
    // The installer's own functions, as it has them, with its Fail.
    const script = windowsInstallScript("https://ember.test");
    const fn = (name: string) => script.match(new RegExp(`^function ${name}\\(.*?^}$`, "ms"))![0];
    const file = join(dir, "write.ps1");
    writeFileSync(file, "﻿" + [loadCmdlets, "function Fail([string]$t) { throw $t }", "$product = 'stillfail'", fn("CmdPath"), fn("WriteCmd"),
      `WriteCmd (Join-Path $env:TEST_DIR 'stillfail.cmd') (Join-Path $env:USERPROFILE '.stillfail\\app\\bin\\stillfail.cmd')`].join("\n"));
    const env = { ...process.env, USERPROFILE: home, TEST_DIR: dir };
    const wrote = await runPs("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file], { env });
    assert.equal(wrote.status, 0, wrote.stdout + wrote.stderr);
    assert.equal(readFileSync(join(dir, "stillfail.cmd"), "utf8").trim(), '@"%USERPROFILE%\\.stillfail\\app\\bin\\stillfail.cmd" %*');
    const ran = await runPs("cmd", ["/d", "/c", join(dir, "stillfail.cmd"), "status"], { env });
    assert.equal(ran.stdout.trim(), "the release's stillfail status", ran.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("another product's command sets its own data directory only where none is set, named as its release is", () => {
  const fn = windowsInstallScript("https://app.monoid.build").match(/^function WriteCmd\(.*?^}$/ms)![0];
  // As bin/stillfail's ${STILLFAIL_DATA:-...}: one the caller set is kept.
  assert.match(fn, /'@if not defined STILLFAIL_DATA set "STILLFAIL_DATA=' \+ \$dir \+ '"'/);
  assert.doesNotMatch(fn, /'@set "STILLFAIL_DATA=/);
  // The data directory through the variable it is under too, so a home with other than ASCII in its path does not
  // send another product's command to the code page still.fail's never needs.
  assert.match(fn, /\$namedData = if \(\$product -ne 'stillfail'\) \{ CmdPath \$data \}/);
  assert.match(fn, /if \(\$named -and \$null -ne \$namedData\) \{ Set-Content -Path \$file -Encoding ASCII /);
});

test("another product's command the installer writes runs its release on its own data under a home no code page can say", { skip: !powershell && "no PowerShell" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "install-cmd-"));
  try {
    // (an emoji: in no OEM code page, so the file is ASCII or refused whatever the system's)
    const home = join(dir, "张😀");
    const release = join(home, ".monoid", "app", "bin");
    mkdirSync(release, { recursive: true });
    writeFileSync(join(release, "stillfail.cmd"), '@if "%STILLFAIL_DATA%"=="%USERPROFILE%\\.monoid" (echo own data %*) else (echo data %STILLFAIL_DATA% %*)\r\n');
    const script = windowsInstallScript("https://app.monoid.build");
    const fn = (name: string) => script.match(new RegExp(`^function ${name}\\(.*?^}$`, "ms"))![0];
    const file = join(dir, "write.ps1");
    // (the paths as Windows has them, joined by hand so that PowerShell elsewhere joins them the same)
    writeFileSync(file, "﻿" + ["function Fail([string]$t) { throw $t }", "$product = 'monoid'", "$data = $env:USERPROFILE + '\\.monoid'", fn("CmdPath"), fn("WriteCmd"),
      `WriteCmd (Join-Path $env:TEST_DIR 'monoid.cmd') ($env:USERPROFILE + '\\.monoid\\app\\bin\\stillfail.cmd')`].join("\n"));
    const env: NodeJS.ProcessEnv = { ...process.env, USERPROFILE: home, TEST_DIR: dir };
    delete env.STILLFAIL_DATA;
    const wrote = await runPs(powershell!, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file], { env });
    assert.equal(wrote.status, 0, wrote.stdout + wrote.stderr);
    const written = readFileSync(join(dir, "monoid.cmd"));
    assert.ok(written.every((b) => b < 0x80), "ASCII");
    assert.deepEqual(written.toString("ascii").trim().split(/\r?\n/), ["@setlocal", '@if not defined STILLFAIL_DATA set "STILLFAIL_DATA=%USERPROFILE%\\.monoid"', '@"%USERPROFILE%\\.monoid\\app\\bin\\stillfail.cmd" %*']);
    // What uninstalling takes for its command (bin/stillfail.ps1).
    assert.ok(written.toString("ascii").includes("%USERPROFILE%\\.monoid\\app"));
    if (!hasCmd) return; // (run only where there is cmd)
    const ran = await runPs("cmd", ["/d", "/c", join(dir, "monoid.cmd"), "status"], { env });
    assert.equal(ran.stdout.trim(), "own data status", ran.stderr);
    const told = await runPs("cmd", ["/d", "/c", join(dir, "monoid.cmd"), "status"], { env: { ...env, STILLFAIL_DATA: "C:\\elsewhere" } });
    assert.equal(told.stdout.trim(), "data C:\\elsewhere status", told.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("InstallCli installs native <product>.exe, replaces in place, manages custom -Data sidecar, and removes legacy .cmd", { skip: !hasWinPowershell && "no PowerShell" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "install-cli-"));
  try {
    const home = join(dir, "张😀");
    const bin = join(dir, "bin");
    const defaultData = join(home, ".stillfail");
    const defaultApp = join(defaultData, "app");
    const customData = join(dir, "custom-data");
    const customApp = join(customData, "app");
    mkdirSync(bin, { recursive: true });
    mkdirSync(defaultApp, { recursive: true });
    mkdirSync(customApp, { recursive: true });
    const src1 = join(dir, "src1.exe");
    const src2 = join(dir, "src2.exe");
    writeFileSync(src1, "cli-v1");
    writeFileSync(src2, "cli-v2");
    writeFileSync(join(bin, "stillfail.cmd"), "@legacy\r\n");
    writeFileSync(join(bin, "stillfail.app"), "D:\\stale\\app");
    const script = windowsInstallScript("https://ember.test");
    const fn = script.match(/^function InstallCli\(.*?^}$/ms)![0];
    assert.doesNotMatch(fn, /\bFail\b/, "InstallCli must throw rather than calling Fail so RollbackRestart catches errors");
    const psFile = join(dir, "run.ps1");
    writeFileSync(
      psFile,
      "\uFEFF" + [
        "$ErrorActionPreference = 'Stop'",
        "$product = 'stillfail'",
        "$data = $env:TEST_DATA",
        "$app = $env:TEST_APP",
        fn,
        "InstallCli (Join-Path $env:TEST_BIN 'stillfail.exe') $env:TEST_SRC",
      ].join("\n"),
    );
    // 1. Default home install: copies binary, removes stale sidecar and legacy .cmd.
    let res = await runPs("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", psFile], {
      env: { ...process.env, USERPROFILE: home, TEST_BIN: bin, TEST_DATA: defaultData, TEST_APP: defaultApp, TEST_SRC: src1 },
    });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(readFileSync(join(bin, "stillfail.exe"), "utf8"), "cli-v1");
    assert.equal(existsSync(join(bin, "stillfail.cmd")), false, "legacy .cmd removed");
    assert.equal(existsSync(join(bin, "stillfail.app")), false, "stale sidecar removed for default home");
    // 2. Custom -Data upgrade: replaces binary in place and writes UTF-8 sidecar without BOM.
    res = await runPs("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", psFile], {
      env: { ...process.env, USERPROFILE: home, TEST_BIN: bin, TEST_DATA: customData, TEST_APP: customApp, TEST_SRC: src2 },
    });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(readFileSync(join(bin, "stillfail.exe"), "utf8"), "cli-v2");
    const sidecarBytes = readFileSync(join(bin, "stillfail.app"));
    assert.notEqual(sidecarBytes[0], 0xef, "sidecar written without UTF-8 BOM");
    assert.equal(sidecarBytes.toString("utf8"), customApp);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Windows installer is one PowerShell parses", { skip: !hasWinPowershell && "no PowerShell" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "install-ps1-"));
  try {
    const entries = (["zh", "en"] as const).map((lang) => {
      const file = join(dir, `install-${lang}.ps1`);
      // With a BOM, as PowerShell 5.1 reads a file of non-ASCII words.
      writeFileSync(file, "﻿" + windowsInstallScript("https://it's.ember.test", "stable", lang));
      return `@('${lang}','${q(file)}')`;
    });
    // Parse both in one PowerShell without Join-Path (avoids loading Microsoft.PowerShell.Management, ~22 s on ARM64).
    const parsed = await runSharedPs("powershell", {
      command: `@(${entries.join(",")}) | ForEach-Object { $e = $null; $l = $_[0]; [void][System.Management.Automation.Language.Parser]::ParseFile($_[1], [ref]$null, [ref]$e); $e | ForEach-Object { ('{0}:{1}: {2}' -f $l, $_.Extent.StartLineNumber, $_.Message) } }`,
    });
    assert.equal(parsed.status, 0, parsed.stderr);
    assert.equal(parsed.stdout.trim(), "", parsed.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Windows installer reports the new process's handover reason, falling back to the launcher", { skip: !powershell && "no PowerShell" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-why-"));
  try {
    const script = windowsInstallScript("https://ember.test", "stable", "en");
    const fn = script.match(/^function HandoffWhy \{.*?^\}/ms)?.[0];
    assert.ok(fn);
    const failedDir = join(dir, "failed");
    const bothDir = join(dir, "both");
    mkdirSync(failedDir, { recursive: true });
    mkdirSync(bothDir, { recursive: true });
    writeFileSync(join(failedDir, "handoff-failed"), "the new station exited with 1\n");
    writeFileSync(join(bothDir, "handoff-failed"), "the new station exited with 1\n");
    writeFileSync(join(bothDir, "handoff-error"), "Cannot read config: encrypted or damaged\n");
    const file = join(dir, "why.ps1");
    writeFileSync(
      file,
      "\ufeff" +
        [
          fn,
          `$run = '${q(failedDir)}'; HandoffWhy`,
          `$run = '${q(bothDir)}'; HandoffWhy`,
        ].join("\n") +
        "\n",
    );
    const result = await runSharedPs(powershell!, { file });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
      "the new station exited with 1",
      "Cannot read config: encrypted or damaged",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("uninstall finds this station's runners by the directory they were given, however it is written, and an agent its runner left by who started it and when", { skip: !powershell && "no PowerShell" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "runners-gone-"));
  try {
    const own = readFileSync(new URL("../../bin/stillfail.ps1", import.meta.url), "utf8").match(/^ {2}\$runDir = .*?^ {2}\$runners = .*?^ {2}\}/ms)?.[0];
    assert.ok(own);
    const full = join(dir, ".monoid");
    mkdirSync(join(full, "run", "runners"), { recursive: true });
    const at = Date.UTC(2026, 0, 1);
    for (const [id, runner, pid] of [["left", 90, 40], ["other-parent", 91, 41], ["later", 92, 42], ["pid-taken", 93, 43], ["runner-pid-taken", 94, 44], ["undated", 95, 45], ["runner-pid-undated", 96, 46]] as const)
      writeFileSync(join(full, "run", "runners", `${id}.json`), JSON.stringify({ id, runner, pid, pgid: pid, startedAt: at }));
    writeFileSync(join(full, "run", "runners", "cut-short.json"), '{"id":"x","runner":9');
    const file = join(dir, "gone.ps1");
    writeFileSync(file, `\ufeff
$ErrorActionPreference = 'Stop'
$full = '${full}'; $app = Join-Path $full 'app'
function P($id, $parent, $after, $name, $exe, $line) { [pscustomobject]@{ ProcessId = $id; ParentProcessId = $parent; CreationDate = $(if ($null -ne $after) { [DateTimeOffset]::FromUnixTimeMilliseconds(${at} + 1000 * $after).LocalDateTime }); Name = $name; ExecutablePath = $exe; CommandLine = $line } }
function Runner($id, $dir) { P $id 1 0 'stillfail-runner-1a.exe' "$full-copies/r.exe" "r.exe --dir $dir --id x -- claude --dir $full/run/runners" }
function Agent($id, $parent, $after) { P $id $parent $after 'claude.exe' 'claude.exe' 'claude' }
function Get-CimInstance {
  (Runner 1 ('"' + $full + '/run/runners"')), (Runner 2 "$full//run/x/../terminals/"), (Runner 3 "$full/run/jobs"), (Runner 4 "$full-b/run/runners"), (Runner 5 "$full/run-old/runners"),
  (P 6 1 0 'stillfail-runner-1a.exe' (Join-Path "$app.old-1" 'r.exe') 'r.exe'), (P 7 1 0 'stillfail-runner-1a.exe' (Join-Path "$full-b" 'r.exe') 'r.exe'),
  (P 8 1 0 'stillfail-runner-1a.exe' "$full-copies/r.exe" ('"C:/a -- b/r.exe" --id x -- claude --dir ' + $full + '/run/runners')),
  (P 9 1 0 'stillfail-runner-1a.exe' "$full-copies/r.exe" ('"C:/a -- b/r.exe" --id x --dir "' + $full + '/run/a -- b" -- claude --dir C:/other')),
  (P 45 95 $null 'claude.exe' 'claude.exe' 'claude'), (P 46 96 1 'claude.exe' 'claude.exe' 'claude'), (P 96 1 $null 'svchost.exe' $null $null),
  (Agent 40 90 1), (Agent 41 5 1), (Agent 42 92 3600), (Agent 43 93 -3600), (Agent 44 94 5), (P 94 1 2 'svchost.exe' $null $null)
}
${own}
(& $runners | ForEach-Object { $_.ProcessId }) -join ' '
`);
    const ran = await runSharedPs(powershell!, { file });
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stdout.trim(), "1 2 3 6 9 40");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an update waits for turns only on runners that end with their station, ten minutes at most, and says agents went on only when they did", { skip: !powershell && "no PowerShell" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "runners-kept-"));
  try {
    const script = windowsInstallScript("https://ember.test", "stable", "en");
    const fn = script.match(/^function OneWay\(.*?^function AgentRunners \{.*?^\}/ms)?.[0];
    const held = script.match(/^function TurnsHeld \{.*$/m)?.[0];
    const wait = script.match(/^if \(\$station -and -not \$anew[^\n]*\(TurnsHeld\)\) \{.*?^\}\n.*?^\$runnersBefore = [^\n]*\n[^\n]*/ms)?.[0];
    const said = script.match(/^\$runnersNow = .*?^if \(\$handed -eq 'yes'\)[^\n]*/ms)?.[0];
    assert.ok(fn && held && wait && said);
    const file = join(dir, "kept.ps1");
    writeFileSync(file, `\ufeff
$cloudName = 'monoid'; $run = '/home/lin/.monoid/run'; $station = [pscustomobject]@{ ProcessId = 7 }; $anew = $false
function P($id, $parent, $at, $name, $line) { [pscustomobject]@{ ProcessId = $id; ParentProcessId = $parent; CreationDate = [datetime]"2026-01-01" + [timespan]::FromSeconds($at); Name = $name; CommandLine = $line } }
function Runner($id, $parent, $at, $dir = "$run/runners") { P $id $parent $at 'stillfail-runner-1a.exe' "runner.exe --dir $($dir.Replace('/home', '\\home')) --id claude-$id -- claude --dir $run/runners" }
function Agent($id, $parent, $at) { P $id $parent $at 'claude.exe' 'claude' }
$script:all = @()
function Get-CimInstance { $script:all }
function Get-Process { 1 }
function Say($s) { "say $s" }
function Step($s) { "step $s" }
function StandDown { if ($script:now -ge $script:newer) { throw 'stood down' } }
# (the clock goes on by each sleep alone)
$script:now = [datetime]"2026-01-01"; $script:newer = [datetime]::MaxValue
function Get-Date { $script:now }
function Start-Sleep($s) { $script:now = $script:now.AddSeconds($s); if ($script:then) { $script:all = $script:then } }
# (each answer its own; the last one again. A bare -1 is words to Windows PowerShell)
function TurnsRun { $n = $script:turns[0]; if ($script:turns.Count -gt 1) { $script:turns = @($script:turns[1..($script:turns.Count - 1)]) }; $n }
${fn}
${held}
function Update($turns, $before, $after = $before, $handed = 'yes', $then = $null) {
  $script:turns = @($turns); $script:all = $before; $script:then = $then; $from = $script:now
  ${wait}
  "waited $((($script:now) - $from).TotalSeconds)"
  $script:all = $after
  ${said}
}
$pion = P 20 7 5 'stillfail-station-pion.exe' 'station'
$old = @($pion, (Runner 30 20 9), (Agent 40 30 9))
$new = @($pion, (Runner 30 99 9), (Agent 40 30 9), (P 41 30 9 'conhost.exe' 'conhost'))
'- old, busy'; Update 1, 2, 1, 0 $old
'- old, never idle'; Update 1 $old @($pion)
'- old, cannot be told'; Update (-1) $old @($pion)
'- old, idle'; Update 0 $old
'- old, its runner over as it waits'; Update 1 $old @($pion) 'yes' @($pion)
'- old, a model server s'; Update 1, 0 @($pion, (Runner 30 20 9 "$run/x/../model-runners/"))
'- another station s'; Update 1 @($pion, (Runner 30 20 9 '/other/run/runners'), (Runner 31 20 9 "$run/runners-extra"), (Runner 32 20 9 "$run-b/runners"))
'- new, a turn runs'; Update 1 $new
'- new, idle'; Update 0 $new
'- new, cannot be told'; Update (-1) $new
'- new, nothing on its runner'; Update 1 @($pion, (Runner 30 99 9), (P 41 30 9 'conhost.exe' 'conhost'))
'- new, started again'; Update 1 $new $new 'no'
'- its parent gone, its pid taken since'; Update 1 @($pion, (Runner 31 20 2), (Agent 41 31 2))
'- one lost'; Update 1 @($new + (Runner 31 99 9) + (Agent 42 31 9)) $new
'- its agent lost'; Update 1 $new @($pion, (Runner 30 99 9))
'- its agent another'; Update 1 $new @($pion, (Runner 30 99 9), (Agent 40 30 12))
'- its pid another s'; Update 1 $new @($pion, (Runner 30 99 12), (Agent 40 30 12))
'- old, a newer update comes'; $script:newer = $script:now.AddSeconds(6)
try { Update 1 $old } catch { "$_" }
`);
    const ran = await runSharedPs(powershell!, { file });
    assert.equal(ran.status, 0, ran.stderr);
    const kept = "say monoid station updated; running agents weren't interrupted";
    const only = "say monoid station updated";
    const busy = "say Agents are working; updating once they finish (10 min at most)…";
    const drain = (n: number): string[] => [busy, ...Array<string>(n).fill("step drain")];
    assert.deepEqual(ran.stdout.trim().split(/\r?\n/), [
      "- old, busy", ...drain(3), "waited 9", only,
      "- old, never idle", ...drain(200), "waited 600", only,
      "- old, cannot be told", ...drain(200), "waited 600", only,
      "- old, idle", "waited 0", only,
      "- old, its runner over as it waits", ...drain(1), "waited 3", only,
      "- old, a model server s", ...drain(1), "waited 3", only,
      "- another station s", "waited 0", only,
      "- new, a turn runs", "waited 0", kept,
      "- new, idle", "waited 0", only,
      "- new, cannot be told", "waited 0", only,
      "- new, nothing on its runner", "waited 0", only,
      "- new, started again", "waited 0", "say monoid station is installed and running in the background; it'll appear in the workspace in a few seconds",
      "- its parent gone, its pid taken since", "waited 0", kept,
      "- one lost", "waited 0", only,
      "- its agent lost", "waited 0", only,
      "- its agent another", "waited 0", only,
      "- its pid another s", "waited 0", only,
      "- old, a newer update comes", busy, "step drain", "step drain", "stood down",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("how many turns run is read of the station's store: none archived, and one that cannot be read is told so", { skip: !powershell && "no PowerShell" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "turns-run-"));
  try {
    const fn = windowsInstallScript("https://ember.test", "stable", "en").match(/^function TurnsRun \{.*?^\}/ms)?.[0];
    assert.ok(fn);
    // (this test's own Node, by the name a release has it)
    mkdirSync(join(dir, "app", "node"), { recursive: true });
    if (process.platform === "win32") cpSync(process.execPath, join(dir, "app", "node", "node.exe"));
    else symlinkSync(process.execPath, join(dir, "app", "node", "node.exe"));
    const store = (name: string, rows: [running: number, archived: number | null][]): void => {
      mkdirSync(join(dir, name));
      const db = new DatabaseSync(join(dir, name, "stillfail.db"));
      db.exec("CREATE TABLE sessions (running INTEGER, archived_at INTEGER)");
      for (const r of rows) db.prepare("INSERT INTO sessions VALUES (?, ?)").run(...r);
      db.close();
    };
    store("busy", [[1, null], [1, null], [0, null], [1, 5]]);
    store("archived", [[1, 5], [0, null]]);
    mkdirSync(join(dir, "broken"));
    writeFileSync(join(dir, "broken", "stillfail.db"), "no store".repeat(1000));
    const file = join(dir, "turns.ps1");
    writeFileSync(file, `\ufeff$ErrorActionPreference = 'Stop'
$new = '${join(dir, "none")}'; $app = '${join(dir, "app")}'
${fn}
foreach ($name in 'busy', 'archived', 'broken', 'none') { $data = Join-Path '${dir}' $name; TurnsRun }
$app = $new; $data = Join-Path '${dir}' 'busy'; TurnsRun
`);
    const ran = await runSharedPs(powershell!, { file });
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(ran.stdout.trim().split(/\r?\n/), ["2", "0", "-1", "0", "-1"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a Windows station updating itself installs only the release its signed words name, by that release's own installer", { skip: !powershell && "no PowerShell" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "install-signed-"));
  const { createHash } = await import("node:crypto");
  const { execFile, execFileSync } = await import("node:child_process");
  const { createServer } = await import("node:http");
  const server = createServer((req, res) => {
    if (req.url === "/releases/stillfail-station-win32-x64.zip") return void res.end(readFileSync(join(dir, "release.zip")));
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    // The release, carrying its installer: here one that says it ran, handed the download.
    const release = join(dir, "release", "stillfail", "bin");
    mkdirSync(release, { recursive: true });
    writeFileSync(join(release, "install.en.ps1"), "Set-Content -Path (Join-Path $env:STILLFAIL_DATA 'handed') -Value ('handed ' + $env:STILLFAIL_INSTALLER_HANDED + ' ' + (Test-Path -LiteralPath $env:STILLFAIL_ARCHIVE))\nexit 0\n");
    execFileSync("zip", ["-qr", join(dir, "release.zip"), "stillfail"], { cwd: join(dir, "release") });
    const sha = createHash("sha256").update(readFileSync(join(dir, "release.zip"))).digest("hex");
    const data = join(dir, "data");
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), "{}");
    const script = join(dir, "install.ps1");
    writeFileSync(script, bundledWindowsInstallScript("en"));
    const run = (sha256: string) =>
      new Promise<{ code: number; out: string }>((resolve) =>
        execFile(powershell!, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], {
          env: { ...process.env, STILLFAIL_ORIGIN: `http://127.0.0.1:${(server.address() as { port: number }).port}`, STILLFAIL_DATA: data, STILLFAIL_RELEASE_SHA256: sha256, STILLFAIL_INSTALL_LANG: "en", PROCESSOR_ARCHITECTURE: "AMD64", USERPROFILE: dir },
          timeout: 120_000,
        }, (e, out, err) => resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out: out + err })),
      );
    const bad = await run("0".repeat(64));
    assert.equal(bad.code, 1, bad.out);
    assert.match(bad.out, /doesn't match its signature/);
    assert.ok(!existsSync(join(data, "handed")) && !existsSync(join(data, "app")));
    const good = await run(sha);
    assert.equal(good.code, 0, good.out);
    assert.equal(readFileSync(join(data, "handed"), "utf8").trim(), "handed 1 True");
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Windows station updating itself asks first for its build's own archive, the channel's name only where none is kept", () => {
  for (const script of [windowsInstallScript("https://ember.test"), bundledWindowsInstallScript("en"), bundledWindowsInstallScript("zh")]) {
    // Only a build that is a number and a hash that is one name the archive, its hash in lower case as kept.
    // (anchored by \A and \z: .NET's $ also matches before a final newline, which would end up in the path)
    assert.ok(script.includes("$env:STILLFAIL_RELEASE_BUILD -match '\\A[0-9]+\\z' -and $env:STILLFAIL_RELEASE_SHA256 -match '\\A[0-9a-fA-F]{64}\\z'"));
    assert.doesNotMatch(script, /STILLFAIL_RELEASE_(BUILD|SHA256) -match '[^']*\$'/, "never $, which matches before a final newline too");
    assert.ok(script.includes('$own = "station/archive/$channel/$($env:STILLFAIL_RELEASE_BUILD)-$($env:STILLFAIL_RELEASE_SHA256.ToLowerInvariant())-$platform.zip"'));
    const own = script.indexOf('Download "$origin/releases/$own" $zip');
    const named = script.indexOf('Download "$origin/releases/$release" $zip');
    assert.ok(own > 0 && own < named && named < script.indexOf('Extract-ZipMember $zip "stillfail/bin/install.$lang.ps1"') && named < script.indexOf("Expand-ZipFast $zip $tmp"), "its own archive first, before anything is opened");
    // Its own archive not kept (404) falls back to the channel's name; anything else fails.
    assert.ok(/Download "\$origin\/releases\/\$own" \$zip\n\s*\} catch \{\n\s*\$status = \$null\n\s*try \{ \$status = \[int\]\$_\.Exception\.Response\.StatusCode \} catch \{\}\n\s*if \(\$status -ne 404\) \{ throw \}\n\s*Download "\$origin\/releases\/\$release" \$zip/.test(script), "404 alone falls back");
  }
});

test("a Windows station updating itself downloads its build's own archive, never what the channel's name holds by then", { skip: !powershell && "no PowerShell" }, async () => {
  const { createHash } = await import("node:crypto");
  const { execFile, execFileSync } = await import("node:child_process");
  const { createServer } = await import("node:http");
  for (const [name, own, ok, asked] of [
    ["the channel's name already holds a newer release", 200, true, ["own"]],
    ["its own archive not kept", 404, true, ["own", "named"]],
    ["the cloud failing its own archive", 500, false, ["own"]],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), "install-own-"));
    const said: string[] = [];
    let ownPath = "";
    const server = createServer((req, res) => {
      said.push(req.url ?? "");
      if (req.url === ownPath) return void (own === 200 ? res.end(readFileSync(join(dir, "release.zip"))) : res.writeHead(own).end());
      if (req.url === "/releases/beta/stillfail-station-win32-x64.zip") return void res.end(readFileSync(join(dir, own === 200 ? "newer.zip" : "release.zip")));
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const release = join(dir, "release", "stillfail", "bin");
      mkdirSync(release, { recursive: true });
      writeFileSync(join(release, "install.en.ps1"), "Set-Content -Path (Join-Path $env:STILLFAIL_DATA 'handed') -Value 'handed'\nexit 0\n");
      execFileSync("zip", ["-qr", join(dir, "release.zip"), "stillfail"], { cwd: join(dir, "release") });
      writeFileSync(join(release, "VERSION"), "newer\n");
      execFileSync("zip", ["-qr", join(dir, "newer.zip"), "stillfail"], { cwd: join(dir, "release") });
      const sha = createHash("sha256").update(readFileSync(join(dir, "release.zip"))).digest("hex");
      ownPath = `/releases/station/archive/beta/8164-${sha}-win32-x64.zip`;
      const data = join(dir, "data");
      mkdirSync(join(data, "mesh"), { recursive: true });
      writeFileSync(join(data, "mesh", "cloud.json"), "{}");
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const script = join(dir, "install.ps1");
      writeFileSync(script, bundledWindowsInstallScript("en"));
      const done = await new Promise<{ code: number; out: string }>((resolve) =>
        execFile(powershell!, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], {
          env: { ...process.env, STILLFAIL_ORIGIN: origin, STILLFAIL_DATA: data, STILLFAIL_CHANNEL: "beta", STILLFAIL_RELEASE_SHA256: sha.toUpperCase(), STILLFAIL_RELEASE_BUILD: "8164", STILLFAIL_INSTALL_LANG: "en", PROCESSOR_ARCHITECTURE: "AMD64", USERPROFILE: dir },
          timeout: 120_000,
        }, (e, out, err) => resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out: out + err })),
      );
      assert.equal(done.code === 0, ok, `${name}: ${done.out}`);
      assert.doesNotMatch(done.out, /doesn't match its signature/, name);
      assert.deepEqual([...new Set(said)], asked.map((a) => (a === "own" ? ownPath : "/releases/beta/stillfail-station-win32-x64.zip")), name);
      assert.equal(existsSync(join(data, "handed")), ok, name);
      // (refused or cut off: from where it was asked and what to do, said last)
      const told = `Couldn't download the still.fail station from ${origin}. Check the network, then run the install command again`;
      assert.equal(done.out.trimEnd().endsWith(told), !ok, `${name}: ${done.out}`);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("the Windows installer downloads only through Download, which tries again on the way and not on a refusal", () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  const fn = script.match(/^function Download\(.*?^}$/ms)?.[0];
  assert.ok(fn);
  // Every download is its: none left to Invoke-WebRequest once.
  assert.equal(script.replace(fn, "").match(/Invoke-WebRequest/g), null);
  assert.match(fn, /\$status -notin 502, 503, 504/);
  assert.match(fn, /@\(1, 2, 4, 4, 8, 8, 10, 10\)/);
  assert.match(fn, /If-Range/);
  assert.match(fn, /RunspaceFactory/);
});

test("a Windows download broken on the way or by a gateway is tried again; a refusal, or one broken every time, fails", { skip: !powershell && "no PowerShell" }, async (t) => {
  const { createServer } = await import("node:http");
  /// The server answering, in turn: a status, or "broken" (the connection closed with no answer); 200 once they run out,
  /// or with `broken` every time. (.NET may itself ask again once on a connection closed so: only how many times
  /// Download asked is counted where the connection breaks.)
  let said: (number | "broken")[] = [];
  let broken = false;
  const asked: string[] = [];
  const server = createServer((req, res) => {
    asked.push(req.url ?? "");
    const now = broken ? "broken" : (said.shift() ?? 200);
    if (now === "broken") return void req.socket.destroy();
    res.writeHead(now, { "content-type": "text/plain" }).end(now === 200 ? "the file" : "no");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const dir = mkdtempSync(join(tmpdir(), "download-again-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  const fn = script.match(/^function Download\(.*?^}$/ms)![0];
  const file = join(dir, "download.ps1");
  writeFileSync(file, "\ufeff" + `$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n${fn}\nDownload $env:TEST_URL (Join-Path $env:TEST_DIR 'got')\n(Download "$env:TEST_URL.sha256").Content\n`);
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/releases/x.zip`;
  const run = async (answers: (number | "broken")[], always = false) => {
    said = answers;
    broken = always;
    asked.length = 0;
    rmSync(join(dir, "got"), { force: true });
    const { execFile } = await import("node:child_process");
    const startedAt = performance.now();
    const done = await new Promise<{
      code: number | string | null;
      signal: NodeJS.Signals | null;
      killed: boolean;
      errMessage: string | null;
      out: string;
      durationMs: number;
    }>((resolve) =>
      execFile(powershell!, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], {
        env: { ...process.env, TEST_URL: url, TEST_DIR: dir, STILLFAIL_DOWNLOAD_PAUSES: "0 0 0" }, timeout: 60_000,
      }, (e, out, err) => resolve({
        code: e ? (e.code ?? null) : 0,
        signal: e ? (e.signal ?? null) : null,
        killed: Boolean(e?.killed),
        errMessage: e ? (e.message.split(/\r?\n/, 1)[0] ?? e.message) : null,
        out: out + err,
        durationMs: Math.round(performance.now() - startedAt),
      })),
    );
    return { ...done, asked: [...asked], again: done.out.match(/trying again in 0s/g)?.length ?? 0 };
  };
  const oneLine = (text: string, limit: number) => {
    const flat = text.replace(/\s+/g, " ").trim();
    return flat ? (flat.length > limit ? `${flat.slice(0, limit)}...` : flat) : "<empty>";
  };
  const diag = (label: string, res: Awaited<ReturnType<typeof run>>) => {
    const seen = res.asked.length > 12 ? [...res.asked.slice(0, 12), `...+${res.asked.length - 12}`] : res.asked;
    return `${label}: code=${String(res.code)} signal=${String(res.signal)} killed=${res.killed} ms=${res.durationMs} again=${res.again} asked=[${seen.join(",")}] err=${oneLine(res.errMessage ?? "none", 180)} out=${oneLine(res.out, 600)}`;
  };
  const gateways = await run([503, 502]);
  assert.equal(gateways.code, 0, diag("gateways", gateways));
  assert.deepEqual(asked, ["/releases/x.zip", "/releases/x.zip", "/releases/x.zip", "/releases/x.zip.sha256"], diag("gateways", gateways));
  assert.equal(readFileSync(join(dir, "got"), "utf8"), "the file", diag("gateways", gateways));
  assert.equal(gateways.again, 2, diag("gateways", gateways));
  assert.match(gateways.out, /the file/, `an answer returned when there is no file (${diag("gateways", gateways)})`);
  const once = await run(["broken"]);
  assert.equal(once.code, 0, diag("once", once));
  assert.equal(readFileSync(join(dir, "got"), "utf8"), "the file", diag("once", once));
  const refused = await run([404]);
  assert.notEqual(refused.code, 0, diag("refused", refused));
  assert.equal(asked.length, 1, diag("refused", refused));
  assert.equal(refused.again, 0, diag("refused", refused));
  const gone = await run([502, 503, 504, 502]);
  assert.notEqual(gone.code, 0, diag("gone", gone));
  assert.equal(asked.length, 4, diag("gone", gone));
  assert.equal(gone.again, 3, diag("gone", gone));
  assert.ok(!existsSync(join(dir, "got")), `nothing left of it (${diag("gone", gone)})`);
  const cut = await run([], true);
  assert.notEqual(cut.code, 0, diag("cut", cut));
  assert.equal(cut.again, 3, diag("cut", cut));
  assert.ok(asked.length >= 4, diag("cut", cut));
  assert.ok(!existsSync(join(dir, "got")), `nothing left of it (${diag("cut", cut)})`);
});

test("Windows Download resumes mid-body 200/206 disconnects in parallel and single-stream modes and never splices without ETag", { skip: !powershell && "no PowerShell" }, async (t) => {
  const { createServer } = await import("node:http");
  const { createHash } = await import("node:crypto");
  const { execFile } = await import("node:child_process");
  const payloadV1 = Buffer.alloc(64 * 1024, 0x41);
  for (let i = 0; i < payloadV1.length; i++) payloadV1[i] = (i * 13 + (i >> 7)) & 255;
  const payloadV2 = Buffer.alloc(64 * 1024, 0x42);
  let active = payloadV1;
  let etag: string | null = '"win-v1"';
  let dropAt = new Set<number>();
  let ignoreRange = false;
  let alwaysDrop200 = false;
  let flipAt = 0;
  let reqs = 0;
  const seenRanges: string[] = [];
  const server = createServer((req, res) => {
    reqs++;
    if (flipAt > 0 && reqs === flipAt) {
      active = payloadV2;
      etag = etag ? '"win-v2"' : null;
    }
    const range = req.headers.range;
    const ifRange = req.headers["if-range"];
    if (range) seenRanges.push(`${range}|${ifRange ?? ""}`);
    const base: Record<string, string> = { "content-type": "application/octet-stream", "accept-ranges": "bytes" };
    if (etag) base.etag = etag;
    if (!ignoreRange && range && (!ifRange || (etag !== null && ifRange === etag))) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (m) {
        const s = Number(m[1]);
        const e = m[2] ? Math.min(Number(m[2]), active.length - 1) : active.length - 1;
        const slice = active.subarray(s, e + 1);
        res.writeHead(206, { ...base, "content-range": `bytes ${s}-${e}/${active.length}`, "content-length": String(slice.length) });
        if (dropAt.has(s) && slice.length > 4096) {
          dropAt.delete(s);
          res.write(slice.subarray(0, 4096), () => res.socket?.destroy());
          return;
        }
        res.end(slice);
        return;
      }
    }
    res.writeHead(200, { ...base, "content-length": String(active.length) });
    if (alwaysDrop200 || dropAt.has(-1)) {
      dropAt.delete(-1);
      res.write(active.subarray(0, 8192), () => res.socket?.destroy());
      return;
    }
    res.end(active);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const dir = mkdtempSync(join(tmpdir(), "win-dl-range-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  const fn = script.match(/^function Download\(.*?^}$/ms)![0];
  const psFile = join(dir, "run.ps1");
  writeFileSync(psFile, "\ufeff" + `$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n${fn}\nDownload $env:TEST_URL $env:TEST_OUT\n`);
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/releases/x.zip`;
  const runPs = (out: string, env: Record<string, string>) =>
    new Promise<{ code: number; out: string }>((resolve) =>
      execFile(powershell!, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psFile], {
        env: { ...process.env, TEST_URL: url, TEST_OUT: out, STILLFAIL_DOWNLOAD_PAUSES: "0 0 0", ...env }, timeout: 60_000,
      }, (e, stdout, stderr) => resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out: stdout + stderr })),
    );
  const sha = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

  // 1. Parallel 4-chunk with mid-body 206 disconnects at chunk 1 (16384) and chunk 2 (32768).
  active = payloadV1; etag = '"win-v1"'; dropAt = new Set([16384, 32768]); flipAt = 0; reqs = 0; seenRanges.length = 0;
  const out1 = join(dir, "out1.bin");
  const r1 = await runPs(out1, { STILLFAIL_DOWNLOAD_JOBS: "4", STILLFAIL_DOWNLOAD_MIN_PARALLEL: "16384" });
  assert.equal(r1.code, 0, r1.out);
  assert.equal(sha(readFileSync(out1)), sha(payloadV1));
  assert.ok(seenRanges.some((x) => x.startsWith('bytes=20480-32767|"win-v1"')), seenRanges.join(", "));

  // 2. Single-stream mid-body 200 disconnect (JOBS=1) resumes from byte 8192 with If-Range.
  active = payloadV1; etag = '"win-v1"'; dropAt = new Set([-1]); flipAt = 0; reqs = 0; seenRanges.length = 0;
  const out2 = join(dir, "out2.bin");
  const r2 = await runPs(out2, { STILLFAIL_DOWNLOAD_JOBS: "1" });
  assert.equal(r2.code, 0, r2.out);
  assert.equal(sha(readFileSync(out2)), sha(payloadV1));
  assert.ok(seenRanges.some((x) => x.startsWith('bytes=8192-|"win-v1"')), `expected JOBS=1 resume at 8192: ${seenRanges.join(", ")}`);

  // 3. No ETag never splices byte 0 of v1 with bytes 1..N of v2.
  active = payloadV1; etag = null; dropAt = new Set(); flipAt = 2; reqs = 0; seenRanges.length = 0;
  const out3 = join(dir, "out3.bin");
  const r3 = await runPs(out3, { STILLFAIL_DOWNLOAD_JOBS: "4", STILLFAIL_DOWNLOAD_MIN_PARALLEL: "16384" });
  assert.equal(r3.code, 0, r3.out);
  assert.equal(sha(readFileSync(out3)), sha(payloadV2));

  // 4. Version switch from short v1 (8192) to longer v2 (65536) with disconnect at 8192 resumes v2 instead of returning truncated file.
  active = Buffer.alloc(8192, 0x41); etag = '"win-short"'; dropAt = new Set([-1]); ignoreRange = false; alwaysDrop200 = false; flipAt = 2; reqs = 0; seenRanges.length = 0;
  const out4 = join(dir, "out4.bin");
  const r4 = await runPs(out4, { STILLFAIL_DOWNLOAD_JOBS: "4", STILLFAIL_DOWNLOAD_MIN_PARALLEL: "999999" });
  assert.equal(r4.code, 0, r4.out);
  assert.equal(sha(readFileSync(out4)), sha(payloadV2));
  assert.ok(seenRanges.some((x) => x.startsWith('bytes=8192-|"win-v2"')), `expected v2 resume at 8192: ${seenRanges.join(", ")}`);

  // 5. Server ignoring Range and repeating the same 8192-byte 200 prefix exhausts retry budget instead of looping forever.
  active = payloadV1; etag = '"win-v1"'; dropAt = new Set(); ignoreRange = true; alwaysDrop200 = true; flipAt = 0; reqs = 0; seenRanges.length = 0;
  const out5 = join(dir, "out5.bin");
  const r5 = await runPs(out5, { STILLFAIL_DOWNLOAD_JOBS: "1", STILLFAIL_DOWNLOAD_PAUSES: "0 0" });
  assert.notEqual(r5.code, 0, "repeating same prefix must stop");
  assert.ok(reqs <= 6, `expected bounded attempts, got ${reqs}`);
});

test("the Windows installer renames what it just filled again when a program there is still open", { skip: !powershell && "no PowerShell" }, async () => {
  for (const script of [windowsInstallScript("https://ember.test", "stable", "en"), bundledWindowsInstallScript("en")]) {
    const fn = /^function MoveNew[\s\S]*?^\}$/m.exec(script)![0];
    const result = await runSharedPs(powershell!, { command: `
$ErrorActionPreference = 'Stop'
${fn}
$script:now = [DateTime]'2026-01-01'; $script:tries = 0; $script:open = 3; $script:there = @('a.part')
function Get-Date { $script:now }
function Start-Sleep { param([int]$Milliseconds) $script:now = $script:now.AddMilliseconds($Milliseconds) }
function Test-Path { param($LiteralPath) $LiteralPath -in $script:there }
function Move-Item { [CmdletBinding()] param($LiteralPath, $Destination) $script:tries++; if ($script:tries -le $script:open) { throw (New-Object IO.IOException 'in use') } }
MoveNew 'a.part' 'a'
"moved at $($script:tries)"
$script:tries = 0; $script:open = 1000000
try { MoveNew 'a.part' 'a'; 'moved' } catch { "refused: $($_.Exception.Message), $($script:tries -gt 10), $(($script:now - [DateTime]'2026-01-01').TotalSeconds -lt 20)" }
foreach ($there in @(), @('a.part', 'a')) { $script:tries = 0; $script:there = $there; try { MoveNew 'a.part' 'a'; 'moved' } catch { "left at $($script:tries)" } }
` });
    assert.deepEqual(result.stdout.trim().split(/\r?\n/), ["moved at 4", "refused: in use, True, True", "left at 1", "left at 1"], result.stderr);
  }
});

test("a Windows release with no NODE_VERSION (the MoonBit station) gets no Node: no download, no node.exe, the old ones' cache taken away", () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  const from = script.indexOf("$nodeDir = $null\nif (Test-Path -LiteralPath (Join-Path $new 'NODE_VERSION')) {\n");
  assert.ok(from > 0);
  const to = script.indexOf("\n}\n", from);
  const block = script.slice(from, to + 3);
  // Every Node the installer asks for, and every node.exe it puts in the release, only inside that block; kept beside the
  // data only where it is one of those.
  const keeps = script.slice(script.indexOf("if ($nodeDir -and -not (& $nodeKept)) {\n"), script.indexOf("MoveNew $part $nodeDir\n}\n"));
  assert.ok(keeps.includes("node\\node.exe"));
  assert.ok(!block.includes("MoveNew"), "nothing kept before the lock is held");
  const outside = script.replace(block, "").replace(keeps, "");
  for (const what of ["releases/node/", "Join-Path $new 'node'", "FindProgram node.exe"]) {
    assert.ok(block.includes(what), what);
    assert.ok(!outside.includes(what), `${what} outside the block for a release that names its Node`);
  }
  assert.ok(!outside.includes("node\\node.exe"));
  // Its cache beside the data: only legacy v[0-9]* runtime dirs are pruned (preserving station-owned node-v* and global).
  assert.match(script, /\$keepNode = if \(\$nodeDir\) \{ Split-Path -Leaf \$nodeDir \} else \{ \$null \}\n  Get-ChildItem -LiteralPath \(Join-Path \$data 'node'\) -Directory -ErrorAction SilentlyContinue \| Where-Object \{ \$_\.Name -cmatch '\^v\[0-9\]' -and \(-not \$keepNode -or \$_\.Name -ne \$keepNode\) \} \| Remove-Item -Recurse -Force -ErrorAction SilentlyContinue/);
  // What runs of a release is ended by its programs' names, the MoonBit station's among them.
  assert.match(script, /\$_\.Name -in 'node\.exe', 'stillfail-station\.exe', 'stillfail-station-w\.exe', 'stillfail-reader\.exe'/);
});

test("the Windows installer's Node step, run on a release with no NODE_VERSION, downloads nothing and puts no Node in it", { skip: !powershell && "no PowerShell" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "install-no-node-"));
  try {
    const script = windowsInstallScript("https://ember.test", "stable", "en");
    const from = script.indexOf("$nodeDir = $null\n");
    const block = script.slice(from, script.indexOf("\n}\n", from) + 3);
    const file = join(dir, "node-step.ps1");
    const asked = join(dir, "asked");
    writeFileSync(file, "﻿" + [
      "$ErrorActionPreference = 'Stop'",
      "function Fail([string]$t) { throw $t }",
      "function Say([string]$t) { }",
      "function Download { Add-Content -LiteralPath $env:TEST_ASKED -Value ($args -join ' ') }",
      "$new = Join-Path $env:TEST_DIR 'new'; $data = Join-Path $env:TEST_DIR 'data'; $tmp = Join-Path $env:TEST_DIR 'tmp'; $origin = 'https://ember.test'",
      "New-Item -ItemType Directory -Force $new, $data, $tmp | Out-Null",
      block,
      "if ($nodeDir) { 'node ' + $nodeDir } else { 'no node' }",
    ].join("\n"));
    const ran = await runPs(powershell!, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], {
      env: { ...process.env, TEST_DIR: dir, TEST_ASKED: asked },
    });
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
    assert.equal(ran.stdout.trim(), "no node");
    assert.ok(!existsSync(asked), "nothing downloaded");
    assert.ok(!existsSync(join(dir, "new", "node")), "no node.exe in the release");
    assert.ok(!existsSync(join(dir, "data", "node")), "no Node kept for it");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an installed console-subsystem stillfail-rescue (a window at every logon) is replaced once by the release's GUI one", () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  assert.match(script, /if \(\$rSrc -and \(RescueTakesOver \$rescueBin \$rSrc \(Join-Path \$rescueDir 'VERSION'\) \$releaseBuild\)\)/);
  assert.match(script, /if \(\(PeSubsystem \$installed\) -eq 3 -and \(PeSubsystem \$src\) -eq 2\) \{ return \$true \}/);
  // Only the processes running that exact file stop, never every stillfail-rescue by its name.
  assert.match(script, /Where-Object \{ \$_\.ExecutablePath -and \[IO\.Path\]::GetFullPath\(\$_\.ExecutablePath\) -eq \[IO\.Path\]::GetFullPath\(\$rescueBin\) \}/);
});

test("PeSubsystem reads a PE file's subsystem, and 0 from what is not one", { skip: !powershell && "no PowerShell" }, async () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  const fn = /^function PeSubsystem[\s\S]*?^\}$/m.exec(script)?.[0];
  assert.ok(fn);
  const dir = mkdtempSync(join(tmpdir(), "pe-"));
  try {
    const pe = (subsystem: number) => {
      const b = Buffer.alloc(0x200);
      b.writeInt32LE(0x80, 0x3c);
      b.write("PE\0\0", 0x80, "latin1");
      b.writeUInt16LE(subsystem, 0x80 + 92);
      return b;
    };
    writeFileSync(join(dir, "gui.exe"), pe(2));
    writeFileSync(join(dir, "cui.exe"), pe(3));
    writeFileSync(join(dir, "short.exe"), Buffer.from("MZ"));
    const notPe = pe(2);
    notPe.write("XX", 0x80, "latin1");
    writeFileSync(join(dir, "notpe.exe"), notPe);
    const run = await runSharedPs(powershell!, {
      command: `${fn}\n'gui','cui','short','notpe','missing' | ForEach-Object { PeSubsystem (Join-Path '${q(dir)}' "$_.exe") }`,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.stdout.trim().split(/\r?\n/), ["2", "3", "0", "0", "0"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Windows installer takes the machine's own architecture, x64's or ARM64's release and Node, and an update keeps the one installed", () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  // The registry's, which x64 emulation on ARM64 does not hide as it does PROCESSOR_ARCHITECTURE
  assert.match(script, /Get-ItemProperty -LiteralPath 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment' -Name PROCESSOR_ARCHITECTURE/);
  assert.match(script, /\$platform = if \(\$arch -eq 'ARM64'\) \{ 'win32-arm64' \} else \{ 'win32-x64' \}/);
  assert.match(script, /\$release = "stillfail-station-\$platform\.zip"/);
  assert.match(script, /\$nodeFile = "node-v\$nodeVersion-win-\$nodeArch\.zip"/);
  assert.match(script, /"node\\node-v\$nodeVersion-win-\$nodeArch\\node\.exe"/);
  assert.doesNotMatch(script, /win-x64/);
  // The architecture is known before anything uses it
  assert.ok(script.indexOf("$platform = if") < script.indexOf("$release = "));
});

test("the Windows installer's architecture: the machine's, STILLFAIL_ARCH's, or on an update the installed launcher's", { skip: !powershell && "no PowerShell" }, async () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  const from = script.indexOf("$app = Join-Path $data 'app'");
  const to = script.indexOf("\n", script.indexOf("$wantMachine = "));
  assert.ok(from > 0 && to > from);
  const block = script.slice(from, to);
  const dir = mkdtempSync(join(tmpdir(), "arch-"));
  try {
    const launcher = (machine: number) => {
      const b = Buffer.alloc(0x200);
      b.write("MZ", 0, "latin1");
      b.writeInt32LE(0x80, 0x3c);
      b.write("PE\0\0", 0x80, "latin1");
      b.writeUInt16LE(machine, 0x84);
      return b;
    };
    const station = (name: string, machine: number | null) => {
      const data = join(dir, name);
      mkdirSync(join(data, "app", "mesh", "target", "release"), { recursive: true });
      if (machine !== null) writeFileSync(join(data, "app", "mesh", "target", "release", "stillfail-station.exe"), launcher(machine));
      return data;
    };
    // Every case in one PowerShell, each in a script block of its own (a PowerShell's start is seconds on some machines)
    type Case = [data: string, env: Record<string, string>, want: string | RegExp];
    const cases: Case[] = [];
    const fresh = station("fresh", null);
    cases.push([fresh, { STILLFAIL_ARCH: "ARM64" }, "win32-arm64 arm64 AA64"]);
    cases.push([fresh, { STILLFAIL_ARCH: "AMD64" }, "win32-x64 x64 8664"]);
    cases.push([fresh, { STILLFAIL_ARCH: "x86" }, /^fail /]);
    // A station's own update keeps what it runs: an x64 one on ARM64 stays x64; ARM64's stays ARM64
    cases.push([station("x64", 0x8664), { STILLFAIL_ARCH: "ARM64", STILLFAIL_RELEASE_SHA256: "0".repeat(64) }, "win32-x64 x64 8664"]);
    cases.push([station("arm64", 0xaa64), { STILLFAIL_ARCH: "AMD64", STILLFAIL_RELEASE_SHA256: "0".repeat(64) }, "win32-arm64 arm64 AA64"]);
    // Run by hand (no signed hash), the machine's own, whatever is installed
    cases.push([station("byhand", 0x8664), { STILLFAIL_ARCH: "ARM64" }, "win32-arm64 arm64 AA64"]);
    const each = cases.map(([data, env]) => {
      const set = ["STILLFAIL_ARCH", "STILLFAIL_RELEASE_SHA256"].map((k) => `$env:${k} = '${env[k] ?? ""}'`).join("\n");
      return `& {\n${set}\n$data = '${q(data)}'\ntry {\n${block}\nWrite-Output "$platform $nodeArch $('{0:X}' -f $wantMachine)"\n} catch { Write-Output "fail $($_.Exception.Message)" }\n}`;
    });
    const done = await runSharedPs(powershell!, {
      command: `function Fail([string]$m) { throw $m }\n${each.join("\n")}`,
    });
    assert.equal(done.status, 0, done.stderr);
    const lines = done.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, cases.length, done.stdout);
    cases.forEach(([, env, want], i) => {
      if (typeof want === "string") assert.equal(lines[i], want, JSON.stringify(env));
      else assert.match(lines[i]!, want, JSON.stringify(env));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Windows installer keeps no program of the other machine: Node, the up-to-date check and rescue go by PeMachine", () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  assert.match(script, /\$wantMachine = if \(\$arch -eq 'ARM64'\) \{ 0xAA64 \} else \{ 0x8664 \}/);
  // A kept node.exe of the other machine (an x64 station's on ARM64, same version) is fetched again, not copied beside ARM64's mesh.node
  assert.match(script, /\$nodeKept = \{ \(Test-Path \(Join-Path \$nodeDir 'node\.exe'\)\) -and \(PeMachine \(Join-Path \$nodeDir 'node\.exe'\)\) -eq \$wantMachine \}/);
  assert.match(script, /if \(& \$nodeKept\) \{ try \{ Copy-Item /);
  assert.match(script, /if \(\$nodeDir -and -not \(& \$nodeKept\)\) \{\n[^}]*\} \}\n[^}]*\n  MoveNew \$part \$nodeDir\n\}/);
  // The machine's own node.exe on PATH only when it is this machine's build
  assert.match(script, /process\.arch === '\$nodeArch'/);
  assert.match(script, /if \(\$ownExe -and \(Test-Path -LiteralPath \$ownExe\) -and \(PeMachine \$ownExe\) -eq \$wantMachine -and/);
  assert.match(script, /if \(\(PeMachine \(Join-Path \$part 'node\.exe'\)\) -ne \$wantMachine -or/);
  // "Up to date" only when the installed launcher is this machine's too
  assert.match(script, /-eq \(Get-Content \(Join-Path \$new 'VERSION'\) -Raw\)\.Trim\(\)\) -and \(PeMachine \(Join-Path \$app 'mesh\\target\\release\\stillfail-station\.exe'\)\) -eq \$wantMachine\)\) \{/);
  // PeMachine is defined before its first use
  assert.ok(script.indexOf("function PeMachine") < script.indexOf("PeMachine (Join-Path"));
});

test("PeMachine reads a PE file's machine, and 0 from what is not one", { skip: !powershell && "no PowerShell" }, async () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  const fn = /^function PeMachine[\s\S]*?^\}$/m.exec(script)?.[0];
  assert.ok(fn);
  const dir = mkdtempSync(join(tmpdir(), "pe-machine-"));
  try {
    const pe = (machine: number) => {
      const b = Buffer.alloc(0x200);
      b.write("MZ", 0, "latin1");
      b.writeInt32LE(0x80, 0x3c);
      b.write("PE\0\0", 0x80, "latin1");
      b.writeUInt16LE(machine, 0x84);
      return b;
    };
    writeFileSync(join(dir, "arm64.exe"), pe(0xaa64));
    writeFileSync(join(dir, "x64.exe"), pe(0x8664));
    writeFileSync(join(dir, "short.exe"), Buffer.from("MZ"));
    const run = await runSharedPs(powershell!, {
      command: `${fn}\n'arm64','x64','short','missing' | ForEach-Object { PeMachine (Join-Path '${q(dir)}' "$_.exe") }`,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.stdout.trim().split(/\r?\n/), [String(0xaa64), String(0x8664), "0", "0"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows on ARM64 installs x64's release where its own is not out on the channel yet, never for a station updating itself", { skip: !powershell && "no PowerShell" }, async () => {
  const { createServer } = await import("node:http");
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  const download = /^function Download\(.*?^}$/ms.exec(script)?.[0];
  const from = script.indexOf("$zip = Join-Path $tmp 'stillfail.zip'");
  const to = script.indexOf("# A station updating itself says what the release must hash to");
  assert.ok(download && from > 0 && to > from);
  const block = script.slice(from, to);
  // stable has x64's alone; beta has both
  const served: Record<string, string> = {
    "/releases/stillfail-station-win32-x64.zip": "x64 stable",
    "/releases/beta/stillfail-station-win32-x64.zip": "x64 beta",
    "/releases/beta/stillfail-station-win32-arm64.zip": "arm64 beta",
  };
  const server = createServer((req, res) => {
    const body = served[req.url ?? ""];
    if (body === undefined) return void res.writeHead(404).end();
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "arm64-fallback-"));
  try {
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const cases: [channel: string, sha: string, want: string, label: string][] = [
      ["stable", "", "win32-x64 x64 8664 x64 stable", "stable has no ARM64 release yet: x64's"],
      ["beta", "", "win32-arm64 arm64 AA64 arm64 beta", "beta has it: ARM64's"],
      ["stable", "0".repeat(64), "refused win32-arm64", "a station updating itself never takes another build"],
    ];
    // Every case in one PowerShell, each in its own script block and temp directory (a PowerShell start is ~22 s on ARM64).
    const each = cases.map(([channel, sha], i) => {
      const caseDir = join(dir, String(i));
      mkdirSync(caseDir, { recursive: true });
      const release = `${channel === "beta" ? "beta/" : ""}stillfail-station-win32-arm64.zip`;
      return [
        "& {",
        `$env:STILLFAIL_RELEASE_SHA256 = '${sha}'`,
        `$tmp = '${q(caseDir)}'; $platform = 'win32-arm64'; $arch = 'ARM64'; $nodeArch = 'arm64'; $wantMachine = 0xAA64`,
        `$release = '${release}'`,
        "try {",
        block,
        "Write-Output \"$platform $nodeArch $('{0:X}' -f $wantMachine) $((Get-Content -Raw $zip).Trim())\"",
        "} catch { Write-Output \"refused $platform\" }",
        "}",
      ].join("\n");
    });
    const psFile = join(dir, "fallback.ps1");
    writeFileSync(
      psFile,
      "\ufeff" +
        [
          "$ErrorActionPreference = 'Stop'",
          "function Say([string]$m) {}",
          "function Fail([string]$m) { throw $m }",
          download,
          `$origin = '${origin}'`,
          ...each,
        ].join("\n") +
        "\n",
    );
    const ran = await runSharedPs(powershell!, { file: psFile }, {
      envOverrides: { STILLFAIL_DOWNLOAD_PAUSES: undefined, STILLFAIL_RELEASE_SHA256: undefined, STILLFAIL_ARCHIVE: undefined },
      timeout: 120_000,
    });
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
    const lines = ran.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, cases.length, ran.stdout);
    cases.forEach(([, , want, label], i) => {
      assert.equal(lines[i], want, label);
    });
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RescueTakesOver: a console rescue or one of the other machine is replaced, but never by an older build", { skip: !powershell && "no PowerShell" }, async () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  const fns = ["PeMachine", "PeSubsystem", "RescueTakesOver"].map((n) => new RegExp(`^function ${n}[\\s\\S]*?^\\}$`, "m").exec(script)?.[0]);
  assert.ok(fns.every(Boolean));
  const dir = mkdtempSync(join(tmpdir(), "rescue-takes-"));
  try {
    const pe = (machine: number, subsystem: number) => {
      const b = Buffer.alloc(0x200);
      b.write("MZ", 0, "latin1");
      b.writeInt32LE(0x80, 0x3c);
      b.write("PE\0\0", 0x80, "latin1");
      b.writeUInt16LE(machine, 0x84);
      b.writeUInt16LE(subsystem, 0x80 + 92);
      return b;
    };
    writeFileSync(join(dir, "x64-gui.exe"), pe(0x8664, 2));
    writeFileSync(join(dir, "x64-cui.exe"), pe(0x8664, 3));
    writeFileSync(join(dir, "arm64-gui.exe"), pe(0xaa64, 2));
    writeFileSync(join(dir, "build"), "12750\n");
    writeFileSync(join(dir, "newer"), "0.1.99999\n");
    writeFileSync(join(dir, "older"), "0.1.12000\n");
    writeFileSync(join(dir, "same"), "0.1.12750\n");
    const f = (n: string) => join(dir, n);
    const cases: [installed: string, src: string, version: string, want: boolean][] = [
      [f("x64-cui.exe"), f("x64-gui.exe"), f("newer"), true], // a console one goes, whatever its version
      [f("x64-gui.exe"), f("x64-gui.exe"), f("older"), false], // the same machine's: the slow channel's own
      [f("x64-gui.exe"), f("arm64-gui.exe"), f("older"), true], // the other machine's, older: ARM64's takes over
      [f("x64-gui.exe"), f("arm64-gui.exe"), f("same"), true], // as new
      [f("x64-gui.exe"), f("arm64-gui.exe"), f("newer"), false], // newer, from the slow channel: kept
      [f("x64-gui.exe"), f("arm64-gui.exe"), f("missing"), true], // no version known: replaced
    ];
    const lines = cases.map(([i, s2, v]) => `RescueTakesOver '${q(i)}' '${q(s2)}' '${q(v)}' '${q(f("build"))}'`).join("\n");
    const run = await runSharedPs(powershell!, { command: `${fns.join("\n")}\n${lines}` });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.stdout.trim().split(/\r?\n/), cases.map(([, , , w]) => (w ? "True" : "False")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Windows non-handoff restart holds install.lock\\pid, backs up the Scheduled Task before Swap, requires fresh startedAt, and defines RollbackRestart", () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  assert.match(script, /\$lockDir = Join-Path \$run 'install\.lock'/);
  assert.match(script, /\[IO\.File\]::Open\(\$lockPidPath, \[IO\.FileMode\]::OpenOrCreate, \[IO\.FileAccess\]::ReadWrite, \[IO\.FileShare\]::Read\)/);
  assert.match(script, /Remove-Item -LiteralPath \$lockDir -Recurse -Force/);
  assert.match(script, /Export-ScheduledTask -TaskName \$task -ErrorAction Stop/);
  assert.match(script, /^function RollbackRestart\(\[string\]\$why\)/m);
  assert.match(script, /Register-ScheduledTask -TaskName \$task -Xml \$prevTaskXml -Force/);
  assert.match(script, /Unregister-ScheduledTask -TaskName \$task -Confirm:\$false/);
  assert.match(script, /rolled back to the previous version/);
  assert.match(script, /\$null = \$startedProc\.Handle/);
  assert.match(script, /if \(-not \$healthy\) \{\s*RollbackRestart 'station failed to become ready after restart'/);
  // Lock acquisition must happen BEFORE reading station.json / ScheduledTask snapshot!
  const lockIdx = script.indexOf("$lockDir = Join-Path $run 'install.lock'");
  const saidReadIdx = script.indexOf("$said = Get-Content (Join-Path $run 'station.json')");
  assert.ok(lockIdx > 0 && saidReadIdx > lockIdx, "install.lock must be acquired before reading station/task snapshot");
  // Export-ScheduledTask backup must run BEFORE the first Swap (including handoff).
  const exportIdx = script.indexOf("Export-ScheduledTask -TaskName $task");
  const handoffSwapIdx = script.indexOf("Step 'handoff'");
  assert.ok(exportIdx > 0 && handoffSwapIdx > exportIdx, "Scheduled Task XML must be backed up before first Swap");
  // WriteCmd must throw (not call Fail/exit 1) so the enclosing try/catch triggers RollbackRestart on post-swap failure.
  const writeCmdFn = /^function WriteCmd\([\s\S]*?^\}$/m.exec(script)?.[0] ?? "";
  assert.match(writeCmdFn, /throw\s*\(/, "WriteCmd throws on unencodable OEM path so RollbackRestart catches it");
  assert.doesNotMatch(writeCmdFn, /\bFail\b/, "WriteCmd must not bypass catch via Fail/exit 1");
  // Swap failure after stopping the previous station must enter RollbackRestart instead of leaving the station stopped.
  assert.match(script, /try \{ Swap \} catch \{[\s\S]*?RollbackRestart/, "Swap failure after stopping station triggers RollbackRestart");
  // CleanupOld must be called ONLY after the non-handoff start block (never right after Swap!).
  const startIdx = script.indexOf("Register-ScheduledTask -TaskName $task -Action $action");
  const cleanupCallIdx = script.indexOf("\nCleanupOld\n");
  assert.ok(startIdx > 0 && cleanupCallIdx > startIdx, "CleanupOld must run after station startup succeeds");
});

test("Windows RollbackRestart, handoff, and upToDate gates reject self-heal startedAt=0", async (t) => {
  const scripts = [windowsInstallScript("https://ember.test", "stable", "en"), bundledWindowsInstallScript("en")];
  const handoff = "(StartedReady $now) -and $now.startedAt -ne $started -and $now.pid -and (Get-Process -Id $now.pid -ErrorAction SilentlyContinue)";
  for (const script of scripts) {
    assert.ok(script.includes("function StartedReady($s) { [bool]($s -and ($s.startedAt -as [int64]) -gt 0) }"));
    assert.ok(script.includes("if (-not $anew -and -not $forceRestart -and $station -and (StartedReady $said) -and $haveTask"));
    assert.ok(script.includes("$handoffWaitSec = if ($env:STILLFAIL_HANDOFF_WAIT_SEC) { [int]$env:STILLFAIL_HANDOFF_WAIT_SEC } else { 180 }"));
    assert.ok(script.includes("$deadline = (Get-Date).AddSeconds($handoffWaitSec)"));
    assert.ok(script.includes(`if (${handoff})`));
    assert.ok(script.includes("if ((StartedReady $now) -and ($now.startedAt -ne $prevStarted) -and $now.pid -and (Get-Process -Id $now.pid -ErrorAction SilentlyContinue))"));
  }
  await t.test("RollbackRestart checks launcher receipts in PowerShell", { skip: !powershell && "no PowerShell" }, async () => {
    const fn = /^function StartedReady.*$/m.exec(scripts[0]!)![0];
    const result = await runSharedPs(powershell!, { command: `
$ErrorActionPreference = 'Stop'
${fn}
foreach ($json in @('{"startedAt":0}', '{"startedAt":"0"}', '{}', '{"startedAt":null}', '{"startedAt":-1}')) {
  if (StartedReady ($json | ConvertFrom-Json)) { throw $json }
}
if (StartedReady $null) { throw 'null receipt' }
if (-not (StartedReady ('{"startedAt":1700000000000}' | ConvertFrom-Json))) { throw 'ready' }
$started = 1700000000000
$now = '{"startedAt":0}' | ConvertFrom-Json
$now | Add-Member -NotePropertyName pid -NotePropertyValue $PID
if (${handoff}) { throw 'idle launcher accepted' }
$started = 0
$now.startedAt = 1700000099999
if (-not (${handoff})) { throw 'recovery rejected' }
` });
    assert.equal(result.status, 0, result.stderr);
  });
});

test("the Windows installer hands over only to a launcher that becomes the release's own; one from before is restarted", { skip: !powershell && "no PowerShell" }, async () => {
  for (const script of [windowsInstallScript("https://ember.test", "stable", "en"), bundledWindowsInstallScript("en")]) {
    const gate = /^if \((-not \$anew [^\n]*\$said\.handoff[^\n]*)\) \{$/m.exec(script)?.[1];
    assert.ok(gate);
    const result = await runSharedPs(powershell!, { command: `
$ErrorActionPreference = 'Stop'
$anew = $false
$station = 1
$sameTask = $true
$said = '{"startedAt":1700000000000,"handoff":1,"drain":1,"channel":1}' | ConvertFrom-Json
if (${gate}) { throw 'handed over to a launcher that stays as it is' }
$said = '{"startedAt":1700000000000,"handoff":1,"drain":1,"channel":1,"renew":1}' | ConvertFrom-Json
if (-not (${gate})) { throw 'a launcher that renews itself was not handed over to' }
$sameTask = $false
if (${gate}) { throw 'another task' }
$said = $null
$sameTask = $true
if (${gate}) { throw 'no launcher' }
` });
    assert.equal(result.status, 0, result.stderr);
  }
});

test("Windows RollbackRestart restores the previous app directory, Scheduled Task XML, and falls back or unregisters newly created tasks", { skip: !powershell && "no PowerShell" }, async () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  const fn = /^function PutBack\(\[string\]\$why\)[\s\S]*?^\}$[\s\S]*?^function RollbackRestart\(\[string\]\$why\)[\s\S]*?^\}$/m.exec(script)?.[0];
  assert.ok(fn);
  const root = mkdtempSync(join(tmpdir(), "win-rollback-"));
  try {
    const modes = ["restore-task", "unregister-new-task-and-fallback", "swap-failed-after-stop"] as const;
    const prepared = modes.map((mode) => {
      const dir = join(root, mode);
      const appDir = join(dir, "app");
      const oldDir = join(dir, "app.old-1");
      mkdirSync(join(appDir, "mesh", "target", "release"), { recursive: true });
      mkdirSync(join(oldDir, "mesh", "target", "release"), { recursive: true });
      writeFileSync(join(appDir, "VERSION"), mode === "swap-failed-after-stop" ? "good-old\n" : "broken-new\n");
      writeFileSync(join(oldDir, "VERSION"), "good-old\n");
      writeFileSync(join(oldDir, "mesh", "target", "release", "stillfail-station-w.exe"), "stub-exe");
      const logFile = join(dir, "ops.log");
      const errFile = join(dir, "err.log");
      const file = join(dir, "rb.ps1");
      writeFileSync(
        file,
        "\ufeff" +
          [
            "$ErrorActionPreference = 'Stop'",
            `$app = '${q(appDir)}'`,
            mode === "swap-failed-after-stop" ? "$swap = @{ aside = $null; done = $false }" : `$swap = @{ aside = '${q(oldDir)}'; done = $true }`,
            "$stoppedPrev = $true",
            mode === "unregister-new-task-and-fallback" ? "$haveTask = $false" : "$haveTask = $true",
            mode === "unregister-new-task-and-fallback" ? "$hadPrevTask = $false" : "$hadPrevTask = $true",
            mode === "swap-failed-after-stop" ? "$registeredNewTask = $false" : "$registeredNewTask = $true",
            "$task = 'still.fail station'",
            mode === "unregister-new-task-and-fallback" ? "$prevTaskXml = $null" : "$prevTaskXml = '<Task>previous-xml</Task>'",
            "$arguments = 'run'",
            "$ours = { @() }",
            `function Stop-ScheduledTask { param($TaskName, $ErrorAction) Add-Content -LiteralPath '${q(logFile)}' -Value ('stop:{0}' -f $TaskName) }`,
            `function Unregister-ScheduledTask { param($TaskName, [switch]$Confirm, $ErrorAction) Add-Content -LiteralPath '${q(logFile)}' -Value ('unregister:{0}' -f $TaskName) }`,
            `function Register-ScheduledTask { param($TaskName, $Xml, [switch]$Force) Add-Content -LiteralPath '${q(logFile)}' -Value ('register:{0}:{1}' -f $TaskName, $Xml) }`,
            `function Start-ScheduledTask { param($TaskName) Add-Content -LiteralPath '${q(logFile)}' -Value ('start:{0}' -f $TaskName) }`,
            `function Start-Process { param($FilePath, $ArgumentList, $WindowStyle, [switch]$PassThru) Add-Content -LiteralPath '${q(logFile)}' -Value ('spawn:{0}' -f $FilePath) }`,
            `function Fail([string]$t) { Set-Content -LiteralPath '${q(errFile)}' -Value $t -Encoding UTF8; throw '__ROLLBACK_FAIL__' }`,
            fn,
            "$__failed = $false",
            "try { RollbackRestart 'task start failed' } catch { if ($_.Exception.Message -eq '__ROLLBACK_FAIL__') { $__failed = $true } else { throw } }",
            `if (-not $__failed) { throw '${mode}: RollbackRestart returned without calling Fail' }`,
          ].join("\n") +
          "\n",
      );
      return { mode, appDir, oldDir, logFile, errFile, file };
    });
    // Run every mode in one PowerShell, each in its own script scope via `& file` (a PowerShell start is ~22 s on ARM64).
    const runner = join(root, "run.ps1");
    writeFileSync(
      runner,
      "\ufeff" + ["$ErrorActionPreference = 'Stop'", ...prepared.map(({ file }) => `& '${q(file)}'`)].join("\n") + "\n",
    );
    const ran = await runSharedPs(powershell!, { file: runner });
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
    for (const { mode, appDir, oldDir, logFile, errFile } of prepared) {
      assert.equal(existsSync(errFile), true, `${mode}: Fail was called`);
      assert.match(readFileSync(errFile, "utf8"), /rolled back to the previous version/, mode);
      assert.equal(readFileSync(join(appDir, "VERSION"), "utf8"), "good-old\n", `${mode}: previous app directory restored`);
      if (mode !== "swap-failed-after-stop") {
        assert.equal(existsSync(oldDir), false, `${mode}: old backup moved back into place`);
      }
      const ops = readFileSync(logFile, "utf8");
      assert.match(ops, /stop:still\.fail station/, mode);
      if (mode === "restore-task" || mode === "swap-failed-after-stop") {
        assert.match(ops, /register:still\.fail station:<Task>previous-xml<\/Task>/);
        assert.match(ops, /start:still\.fail station/);
        assert.doesNotMatch(ops, /unregister:/);
      } else {
        assert.match(ops, /unregister:still\.fail station/);
        assert.match(ops, /spawn:.*stillfail-station-w\.exe/);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Windows CleanupOld only prunes legacy v[0-9]* runtime dirs and preserves node-v*, global, and <data>\\node", async (t) => {
  for (const script of [windowsInstallScript("https://ember.test", "stable", "en"), bundledWindowsInstallScript("en")]) {
    const fn = /^function CleanupOld \{[\s\S]*?^\}$/m.exec(script)?.[0];
    assert.ok(fn, "CleanupOld function found");
    assert.match(fn, /\$_\.Name -cmatch '\^v\[0-9\]'/, "only legacy v[0-9]* runtime directories are targeted");
    assert.match(fn, /\$keepNode = if \(\$nodeDir\) \{ Split-Path -Leaf \$nodeDir \} else \{ \$null \}/, "handles both set and empty $nodeDir");
    assert.doesNotMatch(fn, /Remove-Item\b[^\n]*Join-Path \$data 'node'/, "never removes <data>\\node itself");
  }
  await t.test("CleanupOld executes cleanly in PowerShell for set and null $nodeDir", { skip: !powershell && "no PowerShell" }, async () => {
    const script = windowsInstallScript("https://ember.test", "stable", "en");
    const fn = /^function CleanupOld \{[\s\S]*?^\}$/m.exec(script)?.[0];
    assert.ok(fn);
    const root = mkdtempSync(join(tmpdir(), "win-cleanup-old-"));
    const decoy = join(root, "decoy-station");
    mkdirSync(join(decoy, "node", "v20.0.0"), { recursive: true });
    writeFileSync(join(decoy, "node", "v20.0.0", "keep"), "untouched");
    try {
      const modes = ["with-node-dir", "null-node-dir"] as const;
      const each = modes.map((mode) => {
        const data = join(root, mode);
        const nodeRoot = join(data, "node");
        mkdirSync(join(nodeRoot, "v22.19.0"), { recursive: true });
        mkdirSync(join(nodeRoot, "v24.21.0"), { recursive: true });
        mkdirSync(join(nodeRoot, "node-v24.22.1-win-x64"), { recursive: true });
        mkdirSync(join(nodeRoot, "global"), { recursive: true });
        writeFileSync(join(nodeRoot, "node-v24.22.1-win-x64", "npm.cmd"), "own-npm");
        writeFileSync(join(nodeRoot, "global", "codex.cmd"), "global-codex");
        const nodeDirExpr = mode === "with-node-dir" ? `'${q(join(nodeRoot, "v24.21.0"))}'` : "$null";
        return `& {\n$data = '${q(data)}'\n$nodeDir = ${nodeDirExpr}\n$old = {}\n${fn}\nCleanupOld\n}`;
      });
      const psFile = join(root, "cleanup.ps1");
      writeFileSync(psFile, "\ufeff$ErrorActionPreference = 'Stop'\n" + loadCmdlets + "\n" + each.join("\n") + "\n");
      const env: Record<string, string> = { STILLFAIL_DATA: decoy };
      for (const k of ["PATH", "Path", "SYSTEMROOT", "SystemRoot", "WINDIR", "COMSPEC", "TEMP", "TMP", "HOME", "USERPROFILE", "DOTNET_SYSTEM_GLOBALIZATION_INVARIANT"]) {
        if (process.env[k]) env[k] = process.env[k]!;
      }
      const ran = await runPs(
        powershell!,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psFile],
        { env: env as unknown as NodeJS.ProcessEnv, timeout: 60_000 },
      );
      assert.equal(ran.status, 0, ran.stdout + ran.stderr);
      for (const mode of modes) {
        const nodeRoot = join(root, mode, "node");
        assert.equal(existsSync(nodeRoot), true, `${mode}: <data>\\node preserved`);
        assert.equal(existsSync(join(nodeRoot, "v22.19.0")), false, `${mode}: old legacy v22 pruned`);
        assert.equal(existsSync(join(nodeRoot, "v24.21.0")), mode === "with-node-dir", `${mode}: current v24 kept iff $nodeDir set`);
        assert.equal(readFileSync(join(nodeRoot, "node-v24.22.1-win-x64", "npm.cmd"), "utf8"), "own-npm", `${mode}: station own-Node preserved`);
        assert.equal(readFileSync(join(nodeRoot, "global", "codex.cmd"), "utf8"), "global-codex", `${mode}: global npm packages preserved`);
      }
      assert.equal(readFileSync(join(decoy, "node", "v20.0.0", "keep"), "utf8"), "untouched", "decoy STILLFAIL_DATA untouched");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("Windows Extract-ZipMember and Expand-ZipFast handle single-member handoff and reject ZipSlip entries", { skip: !powershell && "no PowerShell here" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "win-zip-fast-"));
  try {
    const script = windowsInstallScript("https://ember.test", "stable", "en");
    const extractFn = /^function Extract-ZipMember\(.*?^\}$/ms.exec(script)?.[0];
    const expandFn = /^function Expand-ZipFast\(.*?^\}$/ms.exec(script)?.[0];
    assert.ok(extractFn && expandFn);

    const writeZip = (name: string, entries: { name: string; data: Buffer | string }[]) => {
      const p = join(dir, name);
      writeFileSync(p, makeStoredZip(entries));
      return p;
    };
    const goodZip = writeZip("good.zip", [
      { name: "stillfail/bin/install.en.ps1", data: "Write-Output ok\n" },
      { name: "stillfail/station/sentinel.bin", data: "payload" },
      { name: "stillfail/empty/", data: "" },
    ]);
    const winsepZip = writeZip("winsep.zip", [{ name: "stillfail\\bin\\install.EN.ps1", data: "winsep-ok" }]);
    const badEntries = [
      "../escape.txt",
      "stillfail/../../escape.txt",
      "stillfail\\..\\..\\escape.txt",
      "/abs-evil.txt",
      "C:/drive-evil.txt",
      "C:drive-rel.txt",
      "stillfail/file.txt:ads",
      "stillfail/null\0byte.txt",
    ];
    const badZips = badEntries.map((entry, idx) => ({ entry, path: writeZip(`bad-${idx}.zip`, [{ name: entry, data: "evil" }]) }));
    const corruptCdBuf = makeStoredZip([{ name: "stillfail/ok.txt", data: "ok" }]);
    const cdOffset = corruptCdBuf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    assert.ok(cdOffset > 0, "central directory signature present");
    corruptCdBuf.fill(0x58, cdOffset, cdOffset + 4);
    const corruptCdZip = join(dir, "corrupt-cd.zip");
    writeFileSync(corruptCdZip, corruptCdBuf);
    const dest = join(dir, "dest");
    const single = join(dir, "single.ps1");
    const single2 = join(dir, "single2.ps1");
    const psFile = join(dir, "run.ps1");
    writeFileSync(
      psFile,
      "\ufeff" +
        [
          "$ErrorActionPreference = 'Stop'",
          loadCmdlets,
          extractFn,
          expandFn,
          `if (-not (Extract-ZipMember '${q(goodZip)}' 'stillfail/bin/install.en.ps1' '${q(single)}')) { throw 'missing member' }`,
          `if (Extract-ZipMember '${q(goodZip)}' 'stillfail/bin/missing.ps1' '${q(join(dir, "nope.ps1"))}') { throw 'unexpected hit' }`,
          `if (-not (Extract-ZipMember '${q(winsepZip)}' 'stillfail/bin/install.en.ps1' '${q(single2)}')) { throw 'winsep miss' }`,
          `Expand-ZipFast '${q(goodZip)}' '${q(dest)}'`,
          ...badZips.map(
            ({ entry, path }, idx) =>
              `$bad${idx} = $false; try { Expand-ZipFast '${q(path)}' '${q(join(dir, "bad-dest"))}' } catch { $bad${idx} = $true }; if (-not $bad${idx}) { throw 'accepted ZipSlip: ${q(entry.replaceAll("\0", "\\0"))}' }`,
          ),
          `$corruptCd = $false; try { Expand-ZipFast '${q(corruptCdZip)}' '${q(join(dir, "corrupt-dest"))}' } catch { $corruptCd = $true }; if (-not $corruptCd) { throw 'accepted corrupt central directory' }`,
          `$corruptCdMember = $false; try { [void](Extract-ZipMember '${q(corruptCdZip)}' 'stillfail/ok.txt' '${q(join(dir, "corrupt-single.txt"))}') } catch { $corruptCdMember = $true }; if (-not $corruptCdMember) { throw 'Extract-ZipMember accepted corrupt central directory' }`,
          "Write-Output 'ZIP_OK'",
        ].join("\n") +
        "\n",
    );
    const env: Record<string, string> = {};
    for (const k of ["PATH", "Path", "SYSTEMROOT", "SystemRoot", "WINDIR", "COMSPEC", "TEMP", "TMP", "HOME", "USERPROFILE", "DOTNET_SYSTEM_GLOBALIZATION_INVARIANT"]) {
      if (process.env[k]) env[k] = process.env[k]!;
    }
    const res = await runPs(
      powershell!,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psFile],
      { env: env as unknown as NodeJS.ProcessEnv, timeout: 60_000 },
    );
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /ZIP_OK/);
    assert.equal(readFileSync(single, "utf8"), "Write-Output ok\n");
    assert.equal(readFileSync(single2, "utf8"), "winsep-ok");
    assert.equal(readFileSync(join(dest, "stillfail", "station", "sentinel.bin"), "utf8"), "payload");
    assert.equal(existsSync(join(dest, "stillfail", "empty")), true);
    assert.equal(existsSync(join(dir, "escape.txt")), false);
    assert.equal(existsSync(join(dir, "bad-dest")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
});
