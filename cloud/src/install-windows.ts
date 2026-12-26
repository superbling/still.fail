// The still.fail station's installer for Windows, served at /install.ps1 (install.ts is macOS's and Linux's): in
// PowerShell on the machine that is to be a station, `& ([scriptblock]::Create((irm <origin>/install.ps1))) <token> [<lock>] [rig:<person>]`
// (the workspace lock's hash to pin; `rig:<person>`: it joins as a rig, its person's own lock's hash pinned).
// It does what install.sh does, the Windows way ("Windows"):
// - the release (stillfail-station-win32-x64.zip, or -win32-arm64.zip on ARM64) in ~\.stillfail\app; for a release
//   from before that runs on Node (its NODE_VERSION; the MoonBit station's has none and needs none), that Node
//   downloaded once per version into ~\.stillfail\node\v<version> and checked, then copied to <app>\node (no links:
//   they take a privilege on Windows); the machine's own node.exe when it is that very version;
// - `stillfail` (a .cmd) in ~\.local\bin, which is put on the user's PATH when it is not;
// - joins the workspace the token is for (a station already in one stays in it and joins this one beside it, `enroll --stay`),
//   before it takes run\install.lock, as install.sh does;
// - runs the station at sign-in: a scheduled task of the user's (no administrator needed), started now, which runs the
//   launcher with no window (stillfail-station-w.exe) and starts it again should it end;
// - an update (no token, a station already in a workspace) hands the running station over to the new release as
//   install.sh does (the launcher stays, or, where the release's launcher is another, that one takes its place and
//   stillfail-station-w follows it: pion/launcher/launcher/src/renew_win.pion `renew`; it starts the new station beside the old
//   one); the release before is put back
//   when the new one does not take over. Else (a new task, no handover to be had) it is drained, stopped and started
//   again. One already on this release is left as it is.
// The script uses no backtick and no "${" (it is a template here): PowerShell's escapes are not needed in it.

import { type Lang } from "./i18n.ts";
import { installWords } from "./install.ts";
import { PRODUCTS } from "../../client/i18n/brand.ts";

/** A message as a PowerShell expression: its words, its {arguments} the PowerShell variables named in `args`, the
 * product's name and command those of the station it runs for (install.ts `installWords`). */
function say(lang: Lang, key: string, args: Record<string, string> = {}): string {
  const names = Object.keys(args);
  const values = [...names.map((n) => args[n]!), "$cloudName", "$product"];
  const mark = (i: number) => `\u0000${i}\u0000`;
  const used: number[] = [];
  const text = installWords(lang, key, Object.fromEntries(names.map((n, i) => [n, mark(i)])), mark(names.length), mark(names.length + 1))
    .replaceAll("'", "''")
    .replaceAll("{", "{{")
    .replaceAll("}", "}}")
    .replace(/\u0000(\d+)\u0000/g, (_, i) => {
      if (!used.includes(Number(i))) used.push(Number(i));
      return `{${used.indexOf(Number(i))}}`;
    });
  return used.length === 0 ? `'${text.replaceAll("{{", "{").replaceAll("}}", "}")}'` : `('${text}' -f ${used.map((i) => values[i]).join(", ")})`;
}

/** The installer for a still.fail cloud at `origin`, getting `channel`'s release unless STILLFAIL_CHANNEL says. */
export function windowsInstallScript(origin: string, channel: "stable" | "beta" = "stable", lang: Lang = "zh", pairing = false): string {
  const s = (key: string, args?: Record<string, string>) => say(lang, key, args);
  return SCRIPT.replaceAll("__ORIGIN__", origin.replaceAll("'", "''"))
    .replace("__PRODUCTS__", () => productCases())
    .replaceAll("__CHANNEL__", channel)
    .replaceAll("__LANG__", lang)
    .replaceAll("__PAIRING__", pairing ? "yes" : "")
    .replace(/__SAY\(([a-zA-Z.]+)(?:, ([^)]*))?\)/g, (_, key: string, args?: string) =>
      s(key, args ? Object.fromEntries(args.split(";").map((a) => a.split("=").map((x) => x.trim()) as [string, string])) : undefined),
    );
}

/**
 * The installer a Windows release carries (bin/install.<lang>.ps1, scripts/installers.ts), for the station that runs it
 * to update itself (station/src/updates/release.ts): this one, its cloud the one the station names (STILLFAIL_ORIGIN).
 * With a BOM, as PowerShell 5.1 reads a file of non-ASCII words.
 */
export const bundledWindowsInstallScript = (lang: Lang) =>
  String.fromCharCode(0xfeff) +
  windowsInstallScript("__STILLFAIL_ORIGIN__", "stable", lang).replace(
    "$origin = '__STILLFAIL_ORIGIN__'",
    "$origin = $env:STILLFAIL_ORIGIN\nif (-not $origin) { [Console]::Error.WriteLine('STILLFAIL_ORIGIN is not set'); exit 2 }",
  );

/** The installer's choice of product for each other than still.fail (client/i18n/brand.ts): a cloud on its domains or
 * under them. */
function productCases(): string {
  return PRODUCTS.map(({ zones, product }) => {
    const hosts = zones.map((zone) => zone.replaceAll(".", "\\.")).join("|");
    return `if ($origin -match '^https?://([^/]*\\.)?(${hosts})(:[0-9]+)?$') { $product = '${product.id}'; $productName = '${product.name}' }`;
  }).join("\n");
}

// What the script leaves of a station's tasks, counted: a station updates itself without this script (pion/updater's
// station-apply) until this changes. 2: the tasks take the name of the cloud's product (RenameTasks). 3: the
// task's program starts its launcher again (WatchLauncher). 4: the same, for the stations whose tasks 2 and 3 could not
// rename and that were not to be asked again.
export const WINDOWS_SERVICE_TEMPLATE_REV = "4";

// __SAY(key, name=$variable; …) is a message (say above).
const SCRIPT = `# The station's installer for Windows (cloud/src/install-windows.ts).
# STILLFAIL_SERVICE_TEMPLATE_REV=${WINDOWS_SERVICE_TEMPLATE_REV}
param([string]$Token = '', [string]$Lock = '', [string]$Rig = '', [switch]$Admin)
if ($Lock -like 'rig:*') { $Rig = $Lock; $Lock = '' }
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$forceRestart = [bool]($env:STILLFAIL_FORCE_RESTART -and $env:STILLFAIL_FORCE_RESTART -ne '0')
# The modules of the cmdlets below, by name and before the first of them: a cmdlet of a module not loaded yet is looked
# for by Windows PowerShell through every module of the machine, 10 s to 40 s where it keeps no list of them. One that
# is not here or does not load is left to that.
'Microsoft.PowerShell.Management', 'Microsoft.PowerShell.Utility', 'CimCmdlets', 'ScheduledTasks' | ForEach-Object { try { Import-Module $_ -ErrorAction SilentlyContinue } catch {} }
# The first Get-Command finds by that name, nothing for none: a name it does not find, Get-Command looks for in every module.
function FindProgram([string]$name) { foreach ($found in $ExecutionContext.InvokeCommand.GetCommands($name, 'Alias, Function, Application, ExternalScript', $false)) { return $found } }
Remove-Item -LiteralPath 'Env:STILLFAIL_FORCE_RESTART' -ErrorAction SilentlyContinue
$origin = '__ORIGIN__'
# The product its cloud is (client/i18n/brand.ts): another product's station has a data directory, a command and a task
# of its own beside still.fail's on the same machine (monoid's: ~\\.monoid, monoid.cmd, 「monoid station」).
$product = 'stillfail'; $productName = 'still.fail'
__PRODUCTS__
# (its cloud's name, as it is said: $productName becomes that of the product whose station this is, below)
$cloudName = $productName
if (-not $Token -and $env:STILLFAIL_TOKEN) { $Token = $env:STILLFAIL_TOKEN }
function Say([string]$text) { Write-Host $text }
function Fail([string]$text) { [Console]::Error.WriteLine($text); EndApp; exit 1 }
# How this install gets on, for the app that shows the code, as install.sh's tell_app says it: by the key the cloud gave
# (Arrive, below), in the background. Its last word alone is waited for, 3 s at most: ended, this process sends nothing.
$tells = @{ key = ''; slot = ''; said = 0; why = 'other'; end = 'failed'; http = $null }
function TellApp([string]$step, [string]$reason) {
  if (-not $tells.key) { return }
  try {
    if (-not $tells.http) {
      Add-Type -AssemblyName System.Net.Http
      $tells.http = New-Object System.Net.Http.HttpClient
      $tells.http.Timeout = [TimeSpan]::FromSeconds(5)
    }
    $tells.said++
    $what = @{ slot = $tells.slot; install = $tells.key; k = $tells.said; step = $step }
    if ($reason) { $what.reason = $reason }
    $body = New-Object System.Net.Http.StringContent(($what | ConvertTo-Json -Compress), [Text.Encoding]::UTF8, 'application/json')
    $tells.last = $tells.http.PostAsync("$origin/v1/pair/install", $body)
  } catch {}
}
function EndApp {
  if (-not $tells.key) { return }
  if ($tells.end -eq 'done') { TellApp 'done' } else { TellApp 'failed' $tells.why }
  $tells.key = ''
  try { $null = $tells.last.Wait(3000) } catch {}
}
function Test-GitBash {
  if ($env:CLAUDE_CODE_GIT_BASH_PATH -and (Test-Path -LiteralPath $env:CLAUDE_CODE_GIT_BASH_PATH -PathType Leaf)) { return $true }
  $gitCmd = FindProgram git.exe
  if ($gitCmd) {
    $gitSh = Join-Path (Split-Path (Split-Path $gitCmd.Source -Parent) -Parent) 'bin\\sh.exe'
    if (Test-Path -LiteralPath $gitSh -PathType Leaf) { return $true }
  }
  foreach ($root in @($env:ProgramFiles, [Environment]::GetEnvironmentVariable('ProgramFiles(x86)'), $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Programs' }))) {
    if ($root -and (Test-Path -LiteralPath (Join-Path $root 'Git\\bin\\sh.exe') -PathType Leaf)) { return $true }
  }
  return $false
}
# Fast .NET ZipFile helpers compatible with PowerShell 5.1 (.NET Framework 4.x) and PowerShell 7+.
# Avoids Expand-Archive's slow cmdlet loop and avoids .NET Core-only overloads (3-arg ExtractToDirectory, char EndsWith/Join).
function Extract-ZipMember([string]$ZipPath, [string]$EntryPath, [string]$DestFile) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $want = $EntryPath.Replace('\\', '/').TrimStart('/')
  $arc = [IO.Compression.ZipFile]::OpenRead($ZipPath)
  try {
    # Use explicit CLR getters so PowerShell 5.1 does not swallow getter exceptions into $null.
    $entries = $arc.get_Entries()
    if ($null -eq $entries) { throw 'failed to read zip entries' }
    foreach ($entry in $entries) {
      $rawName = $entry.get_FullName()
      if ($null -eq $rawName) { throw 'failed to read zip entry name' }
      $name = $rawName.Replace('\\', '/')
      if (-not $name -or $name.EndsWith('/')) { continue }
      if ([string]::Equals($name, $want, [StringComparison]::OrdinalIgnoreCase)) {
        $parent = Split-Path -Parent $DestFile
        if ($parent -and -not (Test-Path -LiteralPath $parent)) { [IO.Directory]::CreateDirectory($parent) | Out-Null }
        $inStream = $entry.Open()
        try {
          $outStream = [IO.File]::Create($DestFile)
          try {
            $buf = New-Object byte[] 131072
            while (($n = $inStream.Read($buf, 0, $buf.Length)) -gt 0) {
              $outStream.Write($buf, 0, $n)
            }
          } finally { $outStream.Dispose() }
        } finally { $inStream.Dispose() }
        return $true
      }
    }
    return $false
  } finally { $arc.Dispose() }
}
function Expand-ZipFast([string]$ZipPath, [string]$DestDir) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $sep = [string][IO.Path]::DirectorySeparatorChar
  $altSep = [string][IO.Path]::AltDirectorySeparatorChar
  $destFull = [IO.Path]::GetFullPath($DestDir)
  $destRoot = $destFull.TrimEnd([char[]]@([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar))
  if (-not $destRoot) { $destRoot = $destFull }
  $destRootWithSep = if ($destRoot.EndsWith($sep) -or $destRoot.EndsWith($altSep)) { $destRoot } else { $destRoot + $sep }
  [IO.Directory]::CreateDirectory($destRoot) | Out-Null
  $buf = New-Object byte[] 131072
  $arc = [IO.Compression.ZipFile]::OpenRead($ZipPath)
  try {
    # Use explicit CLR getters so PowerShell 5.1 does not swallow getter exceptions into $null.
    $entries = $arc.get_Entries()
    if ($null -eq $entries) { throw 'failed to read zip entries' }
    foreach ($entry in $entries) {
      $raw = $entry.get_FullName()
      if ($null -eq $raw) { throw 'failed to read zip entry name' }
      if ($raw.IndexOf([char]0) -ge 0) { throw ('refusing zip entry with NUL byte: ' + $raw) }
      $norm = $raw.Replace('\\', '/')
      if ($norm.StartsWith('/')) { throw ('refusing absolute zip entry: ' + $raw) }
      if ($norm.Contains(':')) { throw ('refusing zip entry with drive or stream separator: ' + $raw) }
      $isDir = (-not $norm) -or $norm.EndsWith('/')
      $cleanParts = New-Object 'System.Collections.Generic.List[string]'
      foreach ($part in $norm.Split('/')) {
        if ($part -eq '..') { throw ('refusing zip entry with parent traversal: ' + $raw) }
        if ($part -and $part -ne '.') { $cleanParts.Add($part) }
      }
      $rel = $cleanParts -join $sep
      if (-not $rel) {
        if ($isDir) { continue }
        throw ('refusing zip entry outside destination: ' + $raw)
      }
      $target = [IO.Path]::GetFullPath([IO.Path]::Combine($destRootWithSep, $rel))
      if ($isDir) {
        if (-not $target.Equals($destRoot, [StringComparison]::OrdinalIgnoreCase) -and -not $target.StartsWith($destRootWithSep, [StringComparison]::OrdinalIgnoreCase)) {
          throw ('refusing zip directory outside destination: ' + $raw)
        }
        [IO.Directory]::CreateDirectory($target) | Out-Null
        continue
      }
      if (-not $target.StartsWith($destRootWithSep, [StringComparison]::OrdinalIgnoreCase)) {
        throw ('refusing zip entry outside destination: ' + $raw)
      }
      $parent = [IO.Path]::GetDirectoryName($target)
      if ($parent) { [IO.Directory]::CreateDirectory($parent) | Out-Null }
      $inStream = $entry.Open()
      try {
        $outStream = [IO.File]::Create($target)
        try {
          while (($n = $inStream.Read($buf, 0, $buf.Length)) -gt 0) {
            $outStream.Write($buf, 0, $n)
          }
        } finally { $outStream.Dispose() }
      } finally { $inStream.Dispose() }
    }
  } finally { $arc.Dispose() }
}
# Downloads $url to $file (none: its answer returned). For files on servers supporting HTTP byte ranges with a strong
# ETag (app.still.fail's /releases/), files >= STILLFAIL_DOWNLOAD_MIN_PARALLEL (default 4 MiB) are fetched across
# STILLFAIL_DOWNLOAD_JOBS (default 4) parallel range streams, each resuming with If-Range on disconnect without
# discarding downloaded bytes, and restarting cleanly if the ETag changes mid-transfer. Smaller files and non-Range
# servers use a single resumable stream. Transient network errors and 502/503/504 are retried after each of
# STILLFAIL_DOWNLOAD_PAUSES (seconds; default 1 2 4 4 8 8 10 10; a test's 0 0 0); 4xx/500 refusals fail immediately.
function Download([string]$url, [string]$file) {
  $pauses = if ($null -ne $env:STILLFAIL_DOWNLOAD_PAUSES) { @(-split $env:STILLFAIL_DOWNLOAD_PAUSES) } else { @(1, 2, 4, 4, 8, 8, 10, 10) }
  if (-not $file) {
    for ($i = 0; ; $i++) {
      try {
        return Invoke-WebRequest -UseBasicParsing $url
      } catch {
        $status = $null
        try { $status = [int]$_.Exception.Response.StatusCode } catch {}
        if ($i -ge $pauses.Count -or ($status -and $status -notin 502, 503, 504)) { throw }
        $seconds = $pauses[$i]
        [Console]::Error.WriteLine(__SAY(cloud.install.downloadAgain, seconds=$seconds))
        Start-Sleep -Seconds ([int]$seconds)
      }
    }
  }
  $jobs = 4
  if ($env:STILLFAIL_DOWNLOAD_JOBS -and ($env:STILLFAIL_DOWNLOAD_JOBS -as [int]) -ge 1) { $jobs = [int]$env:STILLFAIL_DOWNLOAD_JOBS }
  $minPar = 4194304
  if ($env:STILLFAIL_DOWNLOAD_MIN_PARALLEL -and ($env:STILLFAIL_DOWNLOAD_MIN_PARALLEL -as [long]) -ge 0) { $minPar = [long]$env:STILLFAIL_DOWNLOAD_MIN_PARALLEL }
  Add-Type -AssemblyName System.Net.Http
  $handler = New-Object System.Net.Http.HttpClientHandler
  $handler.AllowAutoRedirect = $true
  $client = New-Object System.Net.Http.HttpClient($handler)
  $client.Timeout = [TimeSpan]::FromSeconds(120)
  try {
    for ($round = 0; $round -lt 3; $round++) {
      $total = $null
      $etag = $null
      $probed = $false
      $doneWhole = $false
      if ($jobs -gt 1) {
        for ($i = 0; ; $i++) {
          $req = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Get, $url)
          $req.Headers.Range = New-Object System.Net.Http.Headers.RangeHeaderValue(0, 0)
          $resp = $null
          $status = $null
          try {
            $resp = $client.SendAsync($req, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
            $status = [int]$resp.StatusCode
            if ($status -eq 200) {
              $fs = [IO.File]::Create($file)
              try {
                $s = $resp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
                $buf = New-Object byte[] 65536
                while ($true) {
                  $rt = $s.ReadAsync($buf, 0, $buf.Length)
                  if (-not $rt.Wait(30000)) { try { $resp.Dispose() } catch {}; throw (New-Object System.IO.IOException('download stalled')) }
                  $n = $rt.GetAwaiter().GetResult()
                  if ($n -le 0) { break }
                  $fs.Write($buf, 0, $n)
                  if ($beat) { & $beat }
                }
              } finally { $fs.Dispose() }
              $doneWhole = $true
              break
            }
            if ($status -eq 206) {
              $cr = $resp.Content.Headers.ContentRange
              if ($cr -and $cr.Length) { $total = [long]$cr.Length }
              if ($resp.Headers.ETag -and -not $resp.Headers.ETag.IsWeak) { $etag = $resp.Headers.ETag.Tag }
              $fs = [IO.File]::Create($file)
              try {
                $s = $resp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
                $buf = New-Object byte[] 4096
                while ($true) {
                  $rt = $s.ReadAsync($buf, 0, $buf.Length)
                  if (-not $rt.Wait(30000)) { try { $resp.Dispose() } catch {}; throw (New-Object System.IO.IOException('download stalled')) }
                  $n = $rt.GetAwaiter().GetResult()
                  if ($n -le 0) { break }
                  $fs.Write($buf, 0, $n)
                }
              } finally { $fs.Dispose() }
              $probed = $true
              break
            }
            $ex = New-Object System.Exception("HTTP $status")
            $ex | Add-Member -NotePropertyName Response -NotePropertyValue ([pscustomobject]@{ StatusCode = $status }) -Force
            throw $ex
          } catch {
            Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
            if ($i -ge $pauses.Count -or ($status -and $status -notin 200, 206, 502, 503, 504)) { throw }
            $seconds = $pauses[$i]
            [Console]::Error.WriteLine(__SAY(cloud.install.downloadAgain, seconds=$seconds))
            Start-Sleep -Seconds ([int]$seconds)
          } finally {
            if ($resp) { $resp.Dispose() }
            $req.Dispose()
          }
        }
        if ($doneWhole) { return }
        if (-not $probed) { throw (New-Object System.Exception('download probe failed')) }
        if ($total -and $total -eq 1) { return }
      }
      if ($total -and $total -ge $minPar -and $jobs -gt 1 -and $etag) {
        $pdir = Join-Path ([IO.Path]::GetTempPath()) ('stillfail-dl-' + [guid]::NewGuid().ToString('N'))
        New-Object IO.DirectoryInfo($pdir) | Out-Null
        [IO.Directory]::CreateDirectory($pdir) | Out-Null
        try {
          Move-Item -LiteralPath $file (Join-Path $pdir 'part.0') -Force
          $chunkSz = [long][Math]::Ceiling($total / [double]$jobs)
          $workerScript = {
            param($wUrl, $wEtag, $wStart, $wEnd, $wPart, $wPauses)
            Add-Type -AssemblyName System.Net.Http
            $wh = New-Object System.Net.Http.HttpClientHandler
            $wh.AllowAutoRedirect = $true
            $wc = New-Object System.Net.Http.HttpClient($wh)
            $wc.Timeout = [TimeSpan]::FromSeconds(120)
            $want = $wEnd - $wStart + 1
            $stalls = 0
            try {
              while ($true) {
                $have = if (Test-Path -LiteralPath $wPart) { (Get-Item -LiteralPath $wPart).Length } else { 0L }
                if ($have -eq $want) { return 'OK' }
                if ($have -gt $want) { return 'ERR:overflow' }
                $from = $wStart + $have
                $wreq = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Get, $wUrl)
                $wreq.Headers.Range = New-Object System.Net.Http.Headers.RangeHeaderValue($from, $wEnd)
                $wreq.Headers.TryAddWithoutValidation('If-Range', $wEtag) | Out-Null
                $wresp = $null
                $wstatus = $null
                $gained = 0L
                try {
                  $wresp = $wc.SendAsync($wreq, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
                  $wstatus = [int]$wresp.StatusCode
                  if ($wstatus -eq 200) { return 'ETAG_CHANGED' }
                  if ($wstatus -ne 206) {
                    if ($wstatus -notin 502, 503, 504) { return "ERR:HTTP $wstatus" }
                    throw (New-Object System.Exception("HTTP $wstatus"))
                  }
                  $ws = $wresp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
                  $wfs = [IO.File]::Open($wPart, [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::Read)
                  try {
                    $wbuf = New-Object byte[] 65536
                    while ($true) {
                      $wrt = $ws.ReadAsync($wbuf, 0, $wbuf.Length)
                      if (-not $wrt.Wait(30000)) { try { $wresp.Dispose() } catch {}; throw (New-Object System.IO.IOException('download stalled')) }
                      $wn = $wrt.GetAwaiter().GetResult()
                      if ($wn -le 0) { break }
                      $wfs.Write($wbuf, 0, $wn)
                      $gained += $wn
                    }
                  } finally { $wfs.Dispose() }
                } catch {
                  if ($wstatus -and $wstatus -notin 200, 206, 502, 503, 504) { return "ERR:HTTP $wstatus" }
                  if ($gained -gt 0) {
                    $stalls = 0
                    Start-Sleep -Seconds 1
                    continue
                  }
                  if ($stalls -ge $wPauses.Count) { return ('ERR:' + $_.Exception.Message) }
                  $wsec = [int]$wPauses[$stalls]
                  $stalls++
                  if ($wsec -gt 0) { Start-Sleep -Seconds $wsec }
                } finally {
                  if ($wresp) { $wresp.Dispose() }
                  $wreq.Dispose()
                }
              }
            } finally {
              $wc.Dispose()
              $wh.Dispose()
            }
          }
          $pool = [RunspaceFactory]::CreateRunspacePool(1, $jobs)
          $pool.Open()
          $tasks = @()
          try {
            for ($c = 0; $c -lt $jobs; $c++) {
              $cs = $c * $chunkSz
              if ($cs -ge $total) { break }
              $ce = [Math]::Min($total - 1, $cs + $chunkSz - 1)
              $ps = [PowerShell]::Create()
              $ps.RunspacePool = $pool
              $null = $ps.AddScript($workerScript).AddArgument($url).AddArgument($etag).AddArgument($cs).AddArgument($ce).AddArgument((Join-Path $pdir ("part." + $c))).AddArgument($pauses)
              $tasks += @{ Ps = $ps; Handle = $ps.BeginInvoke(); Part = (Join-Path $pdir ("part." + $c)) }
            }
            $etagChanged = $false
            $firstErr = $null
            $most = 0L
            foreach ($t in $tasks) {
              while ($beat -and -not $t.Handle.AsyncWaitHandle.WaitOne($beatMs)) {
                # (by handle: a directory says an open file's length late)
                $got = 0L
                foreach ($o in $tasks) { try { $ofs = [IO.File]::Open($o.Part, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite); try { $got += $ofs.Length } finally { $ofs.Dispose() } } catch {} }
                if ($got -gt $most) { $most = $got; & $beat }
              }
              $res = $t.Ps.EndInvoke($t.Handle)
              $t.Ps.Dispose()
              $val = if ($res -and $res.Count -gt 0) { [string]$res[$res.Count - 1] } else { 'ERR:empty' }
              if ($val -eq 'ETAG_CHANGED') { $etagChanged = $true }
              elseif ($val -ne 'OK' -and -not $firstErr) { $firstErr = $val }
            }
          } finally {
            $pool.Close()
            $pool.Dispose()
          }
          if ($etagChanged) { continue }
          if ($firstErr) { throw (New-Object System.Exception("parallel download failed: $firstErr")) }
          $outFs = [IO.File]::Create($file)
          try {
            $mbuf = New-Object byte[] 131072
            foreach ($t in $tasks) {
              $inFs = [IO.File]::OpenRead($t.Part)
              try {
                while (($mn = $inFs.Read($mbuf, 0, $mbuf.Length)) -gt 0) { $outFs.Write($mbuf, 0, $mn) }
              } finally { $inFs.Dispose() }
            }
          } finally { $outFs.Dispose() }
          if ((Get-Item -LiteralPath $file).Length -ne $total) {
            Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
            throw (New-Object System.Exception('downloaded size mismatch'))
          }
          return
        } finally {
          Remove-Item -LiteralPath $pdir -Recurse -Force -ErrorAction SilentlyContinue
        }
      }
      # Single-stream download: resume with Range+If-Range only when a strong ETag guarantees the same representation;
      # without a strong ETag, discard the 1-byte probe and fetch a complete 200 response to avoid cross-version splicing.
      if (-not $etag) { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue; $total = $null }
      $stalls = 0
      $bestOffset = if ($etag -and (Test-Path -LiteralPath $file)) { (Get-Item -LiteralPath $file).Length } else { 0L }
      $restartRound = $false
      while ($true) {
        $have = if ($etag -and (Test-Path -LiteralPath $file)) { (Get-Item -LiteralPath $file).Length } else { 0L }
        if ($total -and $etag -and $have -eq $total) { return }
        $sreq = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Get, $url)
        if ($have -gt 0 -and $etag) {
          $sreq.Headers.Range = New-Object System.Net.Http.Headers.RangeHeaderValue($have, $null)
          $sreq.Headers.TryAddWithoutValidation('If-Range', $etag) | Out-Null
        }
        $sresp = $null
        $status = $null
        try {
          $sresp = $client.SendAsync($sreq, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
          $status = [int]$sresp.StatusCode
          if ($status -eq 200) {
            # Switch ETag and expected total BEFORE overwriting $file so a mid-body disconnect never compares
            # new bytes against a stale representation's length. Reset high-water mark only on a genuinely new ETag.
            $prevEtag = $etag
            $etag = if ($sresp.Headers.ETag -and -not $sresp.Headers.ETag.IsWeak) { $sresp.Headers.ETag.Tag } else { $null }
            if ($etag -ne $prevEtag) { $bestOffset = 0L }
            $total = if ($null -ne $sresp.Content.Headers.ContentLength) { [long]$sresp.Content.Headers.ContentLength } else { $null }
            $sfs = [IO.File]::Create($file)
            try {
              $ss = $sresp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
              $sbuf = New-Object byte[] 65536
              while ($true) {
                $srt = $ss.ReadAsync($sbuf, 0, $sbuf.Length)
                if (-not $srt.Wait(30000)) { try { $sresp.Dispose() } catch {}; throw (New-Object System.IO.IOException('download stalled')) }
                $sn = $srt.GetAwaiter().GetResult()
                if ($sn -le 0) { break }
                $sfs.Write($sbuf, 0, $sn)
                if ($beat) { & $beat }
              }
            } finally { $sfs.Dispose() }
            if ($null -ne $total -and (Get-Item -LiteralPath $file).Length -ne $total) {
              throw (New-Object System.Exception('response ended early'))
            }
            return
          }
          if ($status -eq 206 -and $etag) {
            $sfs = [IO.File]::Open($file, [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::Read)
            try {
              $ss = $sresp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
              $sbuf = New-Object byte[] 65536
              while ($true) {
                $srt = $ss.ReadAsync($sbuf, 0, $sbuf.Length)
                if (-not $srt.Wait(30000)) { try { $sresp.Dispose() } catch {}; throw (New-Object System.IO.IOException('download stalled')) }
                $sn = $srt.GetAwaiter().GetResult()
                if ($sn -le 0) { break }
                $sfs.Write($sbuf, 0, $sn)
                if ($beat) { & $beat }
              }
            } finally { $sfs.Dispose() }
            $haveNow = (Get-Item -LiteralPath $file).Length
            if (-not $total -or $haveNow -eq $total) { return }
            throw (New-Object System.Exception('partial stream ended early'))
          }
          if ($status -eq 416) {
            Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
            $restartRound = $true
            break
          }
          $ex = New-Object System.Exception("HTTP $status")
          $ex | Add-Member -NotePropertyName Response -NotePropertyValue ([pscustomobject]@{ StatusCode = $status }) -Force
          throw $ex
        } catch {
          if ($status -and $status -notin 200, 206, 502, 503, 504) { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue; throw }
          if (-not $etag) { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue }
          $haveAfter = if ($etag -and (Test-Path -LiteralPath $file)) { (Get-Item -LiteralPath $file).Length } else { 0L }
          if ($etag -and $haveAfter -gt $bestOffset) {
            $bestOffset = $haveAfter
            $stalls = 0
            [Console]::Error.WriteLine(__SAY(cloud.install.downloadAgain, seconds=1))
            Start-Sleep -Seconds 1
            continue
          }
          if ($stalls -ge $pauses.Count) { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue; throw }
          $seconds = $pauses[$stalls]
          $stalls++
          [Console]::Error.WriteLine(__SAY(cloud.install.downloadAgain, seconds=$seconds))
          Start-Sleep -Seconds ([int]$seconds)
        } finally {
          if ($sresp) { $sresp.Dispose() }
          $sreq.Dispose()
        }
      }
      if ($restartRound) { continue }
    }
    throw (New-Object System.Exception('download failed after ETag restarts'))
  } finally {
    $client.Dispose()
    $handler.Dispose()
  }
}

# Whether a product's own home is, or was, a station's: what the desktop app looks for (local_dir_has_station).
function HasStation([string]$dir, [string]$name) {
  $there = Get-Item -LiteralPath $dir -Force -ErrorAction SilentlyContinue
  if ($there -and ($there.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $true }
  foreach ($at in 'mesh\\cloud.json', 'app', 'uninstalled', 'bundled') { if (Test-Path -LiteralPath (Join-Path $dir $at)) { return $true } }
  # (its logon task, by the name windows.json keeps, where it runs from this directory)
  $its = "$name station"
  try { $kept = (Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $dir 'windows.json') -ErrorAction Stop | ConvertFrom-Json).task; if ($kept) { $its = [string]$kept } } catch {}
  $runs = @()
  try { $runs = @((Get-ScheduledTask -TaskPath '\\' -TaskName $its -ErrorAction Stop).Actions) } catch {}
  # (either slash is the other: a path may be written with both)
  $from = '(^|["\\s=])' + [regex]::Escape($dir.Replace('/', '\\').TrimEnd('\\')) + '($|["\\s\\\\])'
  foreach ($run in $runs) { foreach ($said in $run.WorkingDirectory, $run.Execute, $run.Arguments) { if (([string]$said).Replace('/', '\\') -match $from) { return $true } } }
  return $false
}
# Whether the station in a directory only runs tasks (its cloud.json's own \`rig\`).
function OnlyTasks([string]$dir) {
  try { return [bool](Get-Content -Raw -LiteralPath (Join-Path $dir 'mesh\\cloud.json') -ErrorAction Stop | ConvertFrom-Json).rig } catch { return $false }
}
# The data: $env:STILLFAIL_DATA, else the product's own home, or the still.fail station already here where the product
# has none yet (install.sh's rule: someone come from still.fail keeps their station). A machine that only runs tasks is
# one apart.
function StationHome([string]$userHome) {
  $own = Join-Path $userHome ('.' + $product)
  $before = Join-Path $userHome '.stillfail'
  if ($product -ne 'stillfail' -and -not $Rig -and -not (HasStation $own $productName) -and (HasStation $before 'still.fail') -and -not (OnlyTasks $before)) {
    Say (__SAY(cloud.install.goesOn, dir=$before; own=$own))
    return $before
  }
  return $own
}
$data = if ($env:STILLFAIL_DATA) { $env:STILLFAIL_DATA } else { StationHome $env:USERPROFILE }
# Each product's own home (~\\.stillfail, ~\\.monoid) keeps its own CLI command even when updated from another product's
# cloud (matching cloud/src/install.ts's svc_owner rule). Its tasks take that product's name (RenameTasks).
$fullData = try { [IO.Path]::GetFullPath($data).TrimEnd('\\', '/') } catch { '' }
$fullHome = try { [IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\\', '/') } catch { '' }
if ($fullData -and $fullHome -and (Split-Path -Parent $fullData) -eq $fullHome) {
  $leafData = Split-Path -Leaf $fullData
  if ($leafData -eq '.stillfail') { $product = 'stillfail'; $productName = 'still.fail' }
  elseif ($leafData -eq '.monoid') { $product = 'monoid'; $productName = 'monoid' }
}
$run = Join-Path $data 'run'
# Where the update is, for the station to show on its pages: download, restart.
function Step([string]$what) { if (-not (AnotherUpdate) -and (Test-Path $run)) { Set-Content -Path (Join-Path $run 'update.step') -Value $what -ErrorAction SilentlyContinue } }
# Which of the station's own updates this is, and whether another took its place: install.sh's rule.
$runId = [string]$env:STILLFAIL_UPDATE_RUN
$runBase = [string]$env:STILLFAIL_UPDATE_BASE
foreach ($name in 'STILLFAIL_UPDATE_RUN', 'STILLFAIL_UPDATE_BASE') { Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue }
if ($runId -notmatch '\\A[0-9]+\\z') { $runId = '' }
function AppNow {
  $at = [string](Get-Item -LiteralPath $app -Force -ErrorAction SilentlyContinue).CreationTimeUtc.Ticks
  $words = foreach ($name in 'VERSION', 'BUILD', 'OVERRIDE') { try { [IO.File]::ReadAllText((Join-Path $app $name)).Trim() } catch { '' } }
  return (($at + '|' + ($words -join '|')) -replace '\\s+', ' ')
}
function AnotherUpdate {
  if (-not $runId) { return $false }
  try { $began = [IO.File]::ReadAllText((Join-Path $run 'update.started')) } catch { return $false }
  return ([bool]$began -and -not $began.Contains('"run":"' + $runId + '"'))
}
function StandDown {
  if (-not $runId -or (-not (AnotherUpdate) -and (AppNow) -eq $runBase)) { return }
  Say 'Another update took the place of this one while it was downloading: nothing changed.'
  Step 'superseded'
  exit 0
}
# A download that goes on says so to the station that follows it: its step written again, now and then (curl's bar in
# update.log is install.sh's way).
$beatMs = 15000
$beatAt = @{ At = [DateTime]::UtcNow }
$beat = { if ($runId -and ([DateTime]::UtcNow - $beatAt.At).TotalMilliseconds -ge $beatMs) { $beatAt.At = [DateTime]::UtcNow; Step "download" } }
# A pairing code (the six characters 「添加 station」 shows) asked of the person at this console: '' where nobody is.
function AskCode {
  while ($true) {
    try { $typed = ([string](Read-Host (__SAY(cloud.install.code.ask)))).Trim() } catch { return '' }
    # (one mistyped is asked again here; a token pasted is taken)
    if (-not $typed -or (IsCode $typed) -or $typed.Length -ge 40) { return $typed }
    [Console]::Error.WriteLine(__SAY(cloud.install.code.wrong))
  }
}
# Whether it is a code (six characters, with or without a dash), not a token (43 and more).
function IsCode([string]$text) { return (($text -replace '[ -]', '').Length -eq 6) }
# (/ps, index.ts, is this script run by irm … | iex, which takes no arguments, its code in $c; none given, asked for
# on a machine whose station is in another workspace too)
if (-not $Token -and '__PAIRING__') {
  $told = [string](Get-Variable -Name c -ValueOnly -ErrorAction SilentlyContinue)
  if (IsCode $told) { $Token = $told }
}
$asks = '__PAIRING__' -or -not (Test-Path (Join-Path $data 'mesh\\cloud.json'))
if (-not $Token -and $asks) { $Token = AskCode }
if (-not $Token -and $asks) {
  [Console]::Error.WriteLine(__SAY(cloud.install.win.usage, origin=$origin))
  [Console]::Error.WriteLine(__SAY(cloud.install.updateNoToken))
  exit 2
}
# The app that shows the code is told the machine is here, as install.sh's arrive does: whether the code is one it knows.
function Arrive([string]$code) {
  $tells.key = ''
  if (-not (IsCode $code)) { return $true }
  $heard = 0
  try {
    $tells.slot = ($code -replace '[ -]', '').Substring(0, 2).ToUpperInvariant()
    $here = @{ slot = $tells.slot; host = [string]$env:COMPUTERNAME; os = 'Windows'; says = $true } | ConvertTo-Json -Compress
    $answer = Invoke-RestMethod -UseBasicParsing -TimeoutSec 10 -Method Post -ContentType 'application/json' -Body $here "$origin/v1/pair/arrived"
    $tells.said = 0
    $tells.key = [string]$answer.install
  } catch {
    try { $heard = [int]$_.Exception.Response.StatusCode } catch {}
  }
  return ($heard -ne 400 -and $heard -ne 404)
}
while (-not (Arrive $Token)) {
  [Console]::Error.WriteLine(__SAY(cloud.install.code.wrong))
  $Token = AskCode
  if (-not $Token) { exit 3 }
}
$app = Join-Path $data 'app'
if ($runId -and -not $runBase) { $runBase = AppNow }
# The machine's own architecture, as the system keeps it: PowerShell run as x64 on ARM64 (its emulation) says AMD64 in
# PROCESSOR_ARCHITECTURE and sets no PROCESSOR_ARCHITEW6432 (that is x86's on 64-bit Windows), the registry ARM64.
# STILLFAIL_ARCH says it instead (a test's).
$arch = $null
try { $arch = (Get-ItemProperty -LiteralPath 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment' -Name PROCESSOR_ARCHITECTURE -ErrorAction Stop).PROCESSOR_ARCHITECTURE } catch {}
if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE; if ($env:PROCESSOR_ARCHITEW6432) { $arch = $env:PROCESSOR_ARCHITEW6432 } }
if ($env:STILLFAIL_ARCH) { $arch = $env:STILLFAIL_ARCH }
# A directory just filled, renamed. Windows refuses while a program in it is open, as one just run or being scanned for
# viruses is for a moment: tried again for 15 s. Never onto what is there (a copy to another drive cut off half way): it
# would be put inside.
function MoveNew([string]$from, [string]$to) {
  $deadline = (Get-Date).AddSeconds(15)
  while ($true) {
    try { Move-Item -LiteralPath $from -Destination $to -ErrorAction Stop; return }
    catch { if ((Get-Date) -ge $deadline -or -not (Test-Path -LiteralPath $from) -or (Test-Path -LiteralPath $to)) { throw }; Start-Sleep -Milliseconds 250 }
  }
}
# A station updating itself (STILLFAIL_RELEASE_SHA256: the build it chose, by the architecture it runs as) keeps the
# release it has: its launcher's machine (PE's IMAGE_FILE_MACHINE). An x64 station on ARM64 from before stays x64 until
# installed again; a new install or one run by hand takes the machine's own.
function PeMachine([string]$path) {
  try {
    $fs = [IO.File]::OpenRead($path)
    try {
      $br = New-Object IO.BinaryReader($fs)
      $fs.Seek(0x3C, 'Begin') | Out-Null
      $pe = $br.ReadInt32()
      $fs.Seek($pe, 'Begin') | Out-Null
      if ($br.ReadUInt32() -ne 0x00004550) { return 0 }
      return [int]$br.ReadUInt16()
    } finally { $fs.Dispose() }
  } catch { return 0 }
}
if ($env:STILLFAIL_RELEASE_SHA256) {
  $kind = PeMachine (Join-Path $app 'mesh\\target\\release\\stillfail-station.exe')
  if ($kind -eq 0xAA64) { $arch = 'ARM64' } elseif ($kind -eq 0x8664) { $arch = 'AMD64' }
}
if ($arch -notin 'AMD64', 'ARM64') { $machine = "Windows $arch"; Fail (__SAY(cloud.install.unsupported, machine=$machine)) }
$platform = if ($arch -eq 'ARM64') { 'win32-arm64' } else { 'win32-x64' }
$nodeArch = if ($arch -eq 'ARM64') { 'arm64' } else { 'x64' }
# The machine every program of the release is for (PeMachine's): a node.exe, launcher or rescue of the other one is
# not this release's, though Windows on ARM64 runs x64's (an x64 node.exe cannot load ARM64's mesh.node).
$wantMachine = if ($arch -eq 'ARM64') { 0xAA64 } else { 0x8664 }
# The station's task where nothing names one: its product's. Not that name where the station of ~\\.stillfail here
# took it (RenameTasks): two stations of one name would take each other's task.
function DefaultTask {
  $name = "$productName station"
  if ($product -ne 'stillfail') {
    $its = $null
    try { $its = (Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $env:USERPROFILE '.stillfail\\windows.json') -ErrorAction Stop | ConvertFrom-Json).task } catch {}
    if ($its -eq $name) { return "$name 2" }
  }
  return $name
}
# STILLFAIL_TASK and STILLFAIL_BIN, as STILLFAIL_DATA, put a station apart (a test's): its task, where its command goes.
# Kept in windows.json for its updates (the station's own update is not told them).
$apart = $null
try { $apart = Get-Content -Raw -Encoding UTF8 (Join-Path $data 'windows.json') | ConvertFrom-Json } catch {}
if ($env:STILLFAIL_TASK) { $task = $env:STILLFAIL_TASK } elseif ($apart.task) { $task = $apart.task } else { $task = DefaultTask }
if ($env:STILLFAIL_BIN) { $binApart = $env:STILLFAIL_BIN } elseif ($apart.bin) { $binApart = $apart.bin } else { $binApart = $null }
# The station's logon task runs elevated (RunLevel Highest) when asked for with -Admin, kept in windows.json so its own
# updates stay so (station/src/platform/windows.ts reads it for the update task too). Then agents it starts inherit
# administrator, and most UAC prompts no longer come up. -Admin needs this installer run elevated (one UAC), as
# registering a Highest task does; on a machine whose user is not an administrator it is left Limited.
$adminRun = $Admin -or ($apart.admin -eq $true) -or ($env:STILLFAIL_ADMIN -eq '1')
$runLevel = if ($adminRun) { 'Highest' } else { 'Limited' }
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('stillfail-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $tmp | Out-Null
try {
$channel = if ($env:STILLFAIL_CHANNEL) { $env:STILLFAIL_CHANNEL } else { '__CHANNEL__' }
# Remind before downloading when run by a person (not a silent self-update or handoff) so they can install Git in parallel.
if (-not $env:STILLFAIL_INSTALLER_HANDED -and -not $env:STILLFAIL_RELEASE_SHA256 -and -not (Test-GitBash)) {
  Say (__SAY(cloud.install.win.noGit))
  if (FindProgram winget) { Say ('  ' + __SAY(cloud.install.win.noGitWinget)) }
  Say ''
}
# (Said once: not again by the release's own installer, handed the download below.)
if ($channel -eq 'beta') { $release = "beta/stillfail-station-$platform.zip"; if (-not $env:STILLFAIL_INSTALLER_HANDED) { Say (__SAY(cloud.install.downloadBeta)) } }
else { $channel = 'stable'; $release = "stillfail-station-$platform.zip"; if (-not $env:STILLFAIL_INSTALLER_HANDED) { Say (__SAY(cloud.install.download)) } }
Step 'download'
$tells.why = 'network'
$zip = Join-Path $tmp 'stillfail.zip'
# Handed a release already downloaded (by the installer of the release before, below, or by the station, which made it
# from a delta: station/src/updates/release.ts): taken, its directory removed. What a station made is the zip with every
# entry stored, which Expand-ZipFast reads as it reads the deflated one, and STILLFAIL_RELEASE_SHA256 then its hash.
if ($env:STILLFAIL_ARCHIVE -and $env:STILLFAIL_ARCHIVE -match '[\\\\/]stillfail-handed-[0-9a-f]+[\\\\/]stillfail\\.zip$') {
  Move-Item -LiteralPath $env:STILLFAIL_ARCHIVE $zip
  Remove-Item -Recurse -Force (Split-Path -Parent $env:STILLFAIL_ARCHIVE) -ErrorAction SilentlyContinue
} else {
  try {
    if ($env:STILLFAIL_RELEASE_BUILD -match '\\A[0-9]+\\z' -and $env:STILLFAIL_RELEASE_SHA256 -match '\\A[0-9a-fA-F]{64}\\z') {
      # A station updating itself names its build too: that build's own archive, kept under a name no later release takes
      # (station/archive/…, scripts/release-deltas.ts), not the channel's name, which a release put out meanwhile holds by
      # then. Not kept (404: pruned, a cloud from before): the channel's name, as before. (\\z, not $: $ also matches
      # before a final newline, which would end up in the path.)
      $own = "station/archive/$channel/$($env:STILLFAIL_RELEASE_BUILD)-$($env:STILLFAIL_RELEASE_SHA256.ToLowerInvariant())-$platform.zip"
      try {
        Download "$origin/releases/$own" $zip
      } catch {
        $status = $null
        try { $status = [int]$_.Exception.Response.StatusCode } catch {}
        if ($status -ne 404) { throw }
        Download "$origin/releases/$release" $zip
      }
    } else {
      try {
        Download "$origin/releases/$release" $zip
      } catch {
        $status = $null
        try { $status = [int]$_.Exception.Response.StatusCode } catch {}
        # (Windows on ARM64's release not yet on this channel, as until its first stable: x64's, which that machine runs,
        # in its place. Never for a station updating itself: it names the build it installs.)
        if ($status -ne 404 -or $platform -ne 'win32-arm64' -or $env:STILLFAIL_RELEASE_SHA256) { throw }
        $arch = 'AMD64'; $platform = 'win32-x64'; $nodeArch = 'x64'; $wantMachine = 0x8664
        $release = $release -replace 'win32-arm64', 'win32-x64'
        Download "$origin/releases/$release" $zip
      }
    }
  } catch {
    # (the error's own words first, then what to do)
    [Console]::Error.WriteLine($_.Exception.Message)
    Fail (__SAY(cloud.install.downloadFailed, origin=$origin))
  }
}
# A station updating itself says what the release must hash to, as its signed words say (station/src/updates/signed.ts):
# anything else is not installed.
$tells.why = 'other'
if ($env:STILLFAIL_RELEASE_SHA256 -and (Get-FileHash -Algorithm SHA256 $zip).Hash -ne $env:STILLFAIL_RELEASE_SHA256) { Fail (__SAY(cloud.install.release.mismatch)) }
$new = Join-Path $tmp 'stillfail'
# The release checked so is installed by its own installer (bin\\install.<lang>.ps1 in it, scripts/installers.ts): what
# it does from here (its task, its handover) is the new release's, as the cloud's newest installer did it before.
# Extract only that installer file before handing off so pass 1 never unpacks the full archive twice.
$lang = if ($env:STILLFAIL_INSTALL_LANG) { $env:STILLFAIL_INSTALL_LANG } else { '__LANG__' }
if ($env:STILLFAIL_RELEASE_SHA256 -and -not $env:STILLFAIL_INSTALLER_HANDED -and $lang -match '\\A[A-Za-z0-9_-]+\\z') {
  $itsOwn = Join-Path $tmp 'install-handed.ps1'
  if (Extract-ZipMember $zip "stillfail/bin/install.$lang.ps1" $itsOwn) {
    # (here too: the installer handed on to may be one from before it looked)
    StandDown
    $keep = Join-Path ([IO.Path]::GetTempPath()) ('stillfail-handed-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force $keep | Out-Null
    Move-Item -LiteralPath $zip (Join-Path $keep 'stillfail.zip')
    Move-Item -LiteralPath $itsOwn (Join-Path $keep 'install.ps1')
    $env:STILLFAIL_ARCHIVE = Join-Path $keep 'stillfail.zip'
    $env:STILLFAIL_INSTALLER_HANDED = '1'
    if ($runId -and (Select-String -LiteralPath (Join-Path $keep 'install.ps1') -Pattern 'STILLFAIL_UPDATE_RUN' -SimpleMatch -Quiet)) { $env:STILLFAIL_UPDATE_RUN = $runId; $env:STILLFAIL_UPDATE_BASE = $runBase }
    if ($forceRestart -and (Select-String -LiteralPath (Join-Path $keep 'install.ps1') -Pattern 'STILLFAIL_FORCE_RESTART' -SimpleMatch -Quiet)) { $env:STILLFAIL_FORCE_RESTART = '1' }
    if ($adminRun) { $env:STILLFAIL_ADMIN = '1' }
    & (Get-Process -Id $PID).Path -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $keep 'install.ps1') @(if ($Token) { $Token })
    $code = $LASTEXITCODE
    Remove-Item -Recurse -Force $keep -ErrorAction SilentlyContinue
    exit $code
  }
}
Expand-ZipFast $zip $tmp
Set-Content -Path (Join-Path $new 'CHANNEL') -Value $channel

$tells.why = 'unwritable'
New-Item -ItemType Directory -Force $data | Out-Null
New-Item -ItemType Directory -Force $run | Out-Null
# (tried now: the lock is made there once the code is used up)
if ($Token) {
  $probe = Join-Path $run "write-$PID"
  try { [IO.File]::WriteAllText($probe, ''); Remove-Item -LiteralPath $probe -Force } catch { Fail (__SAY(cloud.install.lockFailed, product=$product; dir=$run; why=$_.Exception.GetBaseException().Message)) }
}
$tells.why = 'other'

# The Node a release from before runs on (its NODE_VERSION): kept in node\\v<version> beside the data, once per version,
# and copied to <app>\\node. A release with none (the MoonBit station: scripts/station-bundle.sh) needs no Node, as
# install.sh does.
$nodeDir = $null
if (Test-Path -LiteralPath (Join-Path $new 'NODE_VERSION')) {
  $nodeVersion = (Get-Content (Join-Path $new 'NODE_VERSION') -Raw).Trim()
  $nodeDir = Join-Path $data "node\\v$nodeVersion"
  # Into this install's own release here: no lock is held yet, and another may be at the same (kept under it, below).
  $part = Join-Path $new 'node'
  New-Item -ItemType Directory -Force $part | Out-Null
  # (kept only when it is this machine's: an x64 station's Node of the same version, from before, is not)
  $nodeKept = { (Test-Path (Join-Path $nodeDir 'node.exe')) -and (PeMachine (Join-Path $nodeDir 'node.exe')) -eq $wantMachine }
  $took = $false
  if (& $nodeKept) { try { Copy-Item (Join-Path $nodeDir 'node.exe') (Join-Path $part 'node.exe'); $took = $true } catch {} }
  if (-not $took) {
    # The node.exe that node on PATH runs, when it is this version: what is on PATH can be a version manager's shim.
    $own = FindProgram node.exe
    $ownExe = if ($own) { try { & $own.Source -e "if (process.version === 'v$nodeVersion' && process.arch === '$nodeArch') console.log(process.execPath)" 2>$null } catch { $null } }
    # With the signed hash of node.exe (STILLFAIL_NODE_SHA256), the machine's own only when it is that very one.
    $signedNode = $env:STILLFAIL_NODE_SHA256
    if ($ownExe -and (Test-Path -LiteralPath $ownExe) -and (PeMachine $ownExe) -eq $wantMachine -and (-not $signedNode -or (Get-FileHash -Algorithm SHA256 -LiteralPath $ownExe).Hash -eq $signedNode)) {
      Copy-Item -LiteralPath $ownExe (Join-Path $part 'node.exe')
    } else {
      $nodeFile = "node-v$nodeVersion-win-$nodeArch.zip"
      Say (__SAY(cloud.install.node.download, version=$nodeVersion))
      try {
        Download "$origin/releases/node/$nodeFile" (Join-Path $tmp $nodeFile)
        if (-not $signedNode) { $want = ((Download "$origin/releases/node/$nodeFile.sha256").Content -split '\\s+')[0] }
      } catch { $tells.why = 'network'; Fail (__SAY(cloud.install.node.failed, version=$nodeVersion; origin=$origin)) }
      if (-not $signedNode) {
        $got = (Get-FileHash -Algorithm SHA256 (Join-Path $tmp $nodeFile)).Hash
        if (-not $want -or $want -ne $got) { Fail (__SAY(cloud.install.node.mismatch, version=$nodeVersion)) }
      }
      Expand-ZipFast (Join-Path $tmp $nodeFile) (Join-Path $tmp 'node')
      Copy-Item (Join-Path $tmp "node\\node-v$nodeVersion-win-$nodeArch\\node.exe") (Join-Path $part 'node.exe')
      # Signed: node.exe itself (nodejs.org's zip, as the release was signed with it).
      if ($signedNode -and (Get-FileHash -Algorithm SHA256 (Join-Path $part 'node.exe')).Hash -ne $signedNode) { Fail (__SAY(cloud.install.node.mismatch, version=$nodeVersion)) }
    }
    if ((PeMachine (Join-Path $part 'node.exe')) -ne $wantMachine -or (& (Join-Path $part 'node.exe') -v) -ne "v$nodeVersion") { Fail (__SAY(cloud.install.node.broken, version=$nodeVersion)) }
  }
}

# Joins the workspace the token or the code is for, by the station's own command in the release at $release; its exit code.
function JoinStation([string]$release) {
  Say (__SAY(cloud.install.join))
  $pin = if ($Lock) { @('--lock', $Lock) } else { @() }
  if ($Rig) { $pin += @('--rig', $Rig.Substring(4)) }
  if (-not $env:STILLFAIL_LANG) { $env:STILLFAIL_LANG = '__LANG__' }
  $asked = $Token
  while ($true) {
    # What the app shows of this machine as it asks to be let in, said by the station under the code's proof.
    if (IsCode $asked) {
      try {
        $hereSystem = Get-CimInstance Win32_ComputerSystem
        $env:STILLFAIL_HERE_OS = ((Get-CimInstance Win32_OperatingSystem).Caption -replace '^Microsoft ', '').Trim()
        $env:STILLFAIL_HERE_ABOUT = '{0}, {1} GB' -f ([string](Get-CimInstance Win32_Processor | Select-Object -First 1).Name).Trim(), [Math]::Ceiling($hereSystem.TotalPhysicalMemory / 1GB)
      } catch {}
      $env:STILLFAIL_HERE_USER = $env:USERNAME
    }
    & (Join-Path $release 'mesh\\target\\release\\stillfail-station.exe') enroll $origin $asked --stay --data $data @pin | Out-Host
    $code = $LASTEXITCODE
    # (a code the app did not know, 3: it said so; another one may be given)
    if ($code -ne 3 -or -not (IsCode $asked)) { return $code }
    $again = AskCode
    if (-not $again) { return $code }
    $asked = $again
    $null = Arrive $asked
  }
}
# Joined before the lock below is asked for, by the new release's command, as install.sh does: a person may take their
# time (another code to type, a yes in the app), and an install that waits for one holds up no other, nor the station
# here, which runs on. Refused or given up, nothing here was touched; joined, the rest is an update as any other, and
# reads what is here anew once it has the lock.
$joinedOver = ''
$joinedAt = ''
if ($Token) {
  $joinedAt = AppNow
  # Taken out of its workspace (or in none), it enrolls anew: the station that ran before that is started again for it.
  $kept = $null
  try { $kept = Get-Content (Join-Path $data 'mesh\\cloud.json') -Raw | ConvertFrom-Json } catch {}
  if (-not $kept -or $null -ne $kept.removed_at) {
    try { $was = Get-Content (Join-Path $run 'station.json') -Raw | ConvertFrom-Json; $joinedOver = [string]$was.pid + ':' + [string]$was.startedAt } catch {}
  }
  $enrollCode = JoinStation $new
  if ($enrollCode -ne 0) { exit $enrollCode }
}

# Cross-installer mutual exclusion on this data directory: acquired BEFORE reading station/task snapshots so queued
# installers never act on stale state, using \`run\\install.lock\\pid\`
# (a directory matching Unix and \`stillfail-rescue\`, with an exclusive write handle on \`pid\` sharing read access).
# Whoever holds it is at work, never waiting for a person (joined above). A wait is said at once; what is no holder's
# handle (a full disk, no rights to the directory) is an error, not a wait: nobody would ever let go of it.
$installLock = $null
$lockDir = Join-Path $run 'install.lock'
$lockPidPath = Join-Path $lockDir 'pid'
$lockDeadline = (Get-Date).AddSeconds(900)
$lockTold = $false
$lockFailures = 0
while (-not $installLock) {
  try {
    if (Test-Path -LiteralPath $lockDir -PathType Leaf) { Remove-Item -LiteralPath $lockDir -Force -ErrorAction SilentlyContinue }
    New-Item -ItemType Directory -Force $lockDir | Out-Null
    $installLock = [IO.File]::Open($lockPidPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::Read)
    $pidBytes = [Text.Encoding]::ASCII.GetBytes($PID.ToString() + [char]10)
    $installLock.SetLength(0)
    $installLock.Write($pidBytes, 0, $pidBytes.Length)
    $installLock.Flush()
  } catch {
    if ($installLock) { try { $installLock.Dispose() } catch {}; $installLock = $null }
    $lockWhy = $_.Exception.GetBaseException()
    if (($lockWhy.HResult -band 0xFFFF) -eq 32) {
      # ERROR_SHARING_VIOLATION: held.
      $lockFailures = 0
      $holder = $null
      try { $holder = [int](Get-Content -LiteralPath $lockPidPath -Raw -ErrorAction Stop).Trim() } catch {}
      if (-not $lockTold -and $holder -and (Get-Process -Id $holder -ErrorAction SilentlyContinue)) {
        $lockTold = $true
        TellApp 'waiting'
        Say (__SAY(cloud.install.waiting, pid=$holder))
      }
      if ((Get-Date) -ge $lockDeadline) { $tells.why = 'busy'; Fail (__SAY(cloud.install.busyHere, product=$product)) }
    } else {
      # (one being let go of answers so for a moment too, its directory on its way out: three looks in a row are no such thing)
      $lockFailures++
      if ($lockFailures -ge 3) { $tells.why = 'unwritable'; Fail (__SAY(cloud.install.lockFailed, product=$product; dir=$run; why=$lockWhy.Message)) }
    }
    Start-Sleep 1
  }
}
if ($lockTold) { TellApp 'installing' }
StandDown

# This release's Node, for the next one that runs on it: put there under the lock alone, so none takes away what another
# just put there (one that went first may have put the same one there, or taken away what its release does not run on).
if ($nodeDir -and -not (& $nodeKept)) {
  $part = "$nodeDir.part"
  foreach ($left in $part, $nodeDir) { if (Test-Path $left) { Remove-Item -Recurse -Force $left } }
  New-Item -ItemType Directory -Force $part | Out-Null
  Copy-Item (Join-Path $new 'node\\node.exe') (Join-Path $part 'node.exe')
  MoveNew $part $nodeDir
}

# Refresh persisted task/bin/admin settings under the lock so a queued installer never overwrites a preceding
# update's windows.json settings with a stale pre-lock snapshot.
$apart = @{}
try { $apart = Get-Content (Join-Path $data 'windows.json') -Raw -Encoding UTF8 | ConvertFrom-Json } catch {}
$task = if ($env:STILLFAIL_TASK) { $env:STILLFAIL_TASK } elseif ($apart.task) { $apart.task } else { DefaultTask }
$binApart = if ($env:STILLFAIL_BIN) { $env:STILLFAIL_BIN } elseif ($apart.bin) { $apart.bin } else { '' }
$adminRun = $Admin -or ($apart.admin -eq $true) -or ($env:STILLFAIL_ADMIN -eq '1')
$runLevel = if ($adminRun) { 'Highest' } else { 'Limited' }

# What runs now, by run\\station.json: still that launcher (a pid is reused once its process is gone).
$station = $null
$said = $null
try { $said = Get-Content (Join-Path $run 'station.json') -Raw | ConvertFrom-Json } catch {}
# Positive startedAt means a child station is serving (0 is the launcher's idle self-heal receipt).
function StartedReady($s) { [bool]($s -and ($s.startedAt -as [int64]) -gt 0) }
if ($said -and $said.pid) {
  $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$said.pid) -ErrorAction SilentlyContinue
  if ($p -and $p.Name -like 'stillfail-station*') { $station = $p }
}
# The one that ran before this machine enrolled anew: stopped and started, never handed over nor left as it is. (Another
# one meanwhile, an install that went first: it started with the workspace.)
$anew = [bool]($station -and $joinedOver -and $joinedOver -eq ([string]$said.pid + ':' + [string]$said.startedAt))
# Another installer put its release in while this one's person was asked: that one stays where it runs, joined by this one
# too. By what happened, never by which is the newer (as StandDown): what this one downloaded may be hours old.
$otherIn = [bool]($joinedAt -and (AppNow) -ne $joinedAt)
$rescueDir = Join-Path $data 'rescue'
$rescueBin = Join-Path $rescueDir 'bin\\current\\stillfail-rescue.exe'
$rescueTask = "$task rescue"
# Independent out-of-band rescue daemon (station/native/rescue): installed outside $app under $data\\rescue\\bin\\current\\.
# Seeds the initial binary ONLY when missing (passing --self-check) and idempotently registers its separate scheduled task.
# Routine daily station updates NEVER overwrite an existing $rescueBin or restart an already-running rescue task.
# The subsystem of a PE file (2 GUI, 3 console), or 0 when it cannot be read.
function PeSubsystem([string]$path) {
  try {
    $fs = [IO.File]::OpenRead($path)
    try {
      $br = New-Object IO.BinaryReader($fs)
      $fs.Seek(0x3C, 'Begin') | Out-Null
      $pe = $br.ReadInt32()
      $fs.Seek($pe, 'Begin') | Out-Null
      if ($br.ReadUInt32() -ne 0x00004550) { return 0 }
      # PE signature (4) + COFF header (20), then Subsystem at offset 68 of the optional header (PE32 and PE32+).
      $fs.Seek($pe + 92, 'Begin') | Out-Null
      return [int]$br.ReadUInt16()
    } finally { $fs.Dispose() }
  } catch { return 0 }
}
# Whether this release's rescue ($src) takes the installed one's place ($installed): a console-subsystem binary (PE
# subsystem 3, before rescue was a GUI program) opens a console window on the desktop at every logon, and one for the
# other machine (an x64 station's on ARM64, installed again as ARM64's) asks for that machine's upgrades. One of the
# other machine newer than this release (its slow channel's: <versionFile> 0.1.<build>, against <buildFile>'s build)
# stays until a rescue of this machine as new comes.
function RescueTakesOver([string]$installed, [string]$src, [string]$versionFile, [string]$buildFile) {
  if ((PeSubsystem $installed) -eq 3 -and (PeSubsystem $src) -eq 2) { return $true }
  $machine = PeMachine $src
  if ($machine -eq 0 -or (PeMachine $installed) -eq $machine) { return $false }
  $have = $null; $comes = $null
  try { $have = [int64](((Get-Content -Raw -LiteralPath $versionFile).Trim()) -replace '^0\\.1\\.', '') } catch {}
  try { $comes = [int64]((Get-Content -Raw -LiteralPath $buildFile).Trim()) } catch {}
  return -not ($null -ne $have -and $null -ne $comes -and $comes -lt $have)
}

function EnsureRescue {
  if ($env:STILLFAIL_NO_RESCUE) { return }
  $rSrc = $null
  if (Test-Path -LiteralPath (Join-Path $new 'rescue\\stillfail-rescue.exe')) { $rSrc = Join-Path $new 'rescue\\stillfail-rescue.exe' }
  elseif (Test-Path -LiteralPath (Join-Path $app 'rescue\\stillfail-rescue.exe')) { $rSrc = Join-Path $app 'rescue\\stillfail-rescue.exe' }
  if (-not (Test-Path -LiteralPath $rescueBin) -and $rSrc) {
    try {
      & $rSrc --self-check | Out-Null
      if ($LASTEXITCODE -eq 0) {
        New-Item -ItemType Directory -Force (Join-Path $rescueDir 'bin\\current') | Out-Null
        $part = $rescueBin + '.part'
        Copy-Item -LiteralPath $rSrc $part -Force
        Move-Item -LiteralPath $part $rescueBin -Force
        $buildFile = if (Test-Path -LiteralPath (Join-Path $new 'BUILD')) { Join-Path $new 'BUILD' } elseif (Test-Path -LiteralPath (Join-Path $app 'BUILD')) { Join-Path $app 'BUILD' } else { $null }
        if ($buildFile) { Set-Content -Path (Join-Path $rescueDir 'VERSION') -Value ('0.1.' + (Get-Content -Raw $buildFile).Trim()) -Encoding ASCII }
      }
    } catch {}
  }
  if (-not (Test-Path -LiteralPath $rescueBin)) { return }
  # When this release's takes the installed one's place (RescueTakesOver), its task and the processes running that
  # exact file stop, the file is replaced, and the task below starts it again.
  $releaseBuild = if (Test-Path -LiteralPath (Join-Path $new 'BUILD')) { Join-Path $new 'BUILD' } else { Join-Path $app 'BUILD' }
  if ($rSrc -and (RescueTakesOver $rescueBin $rSrc (Join-Path $rescueDir 'VERSION') $releaseBuild)) {
    try {
      & $rSrc --self-check | Out-Null
      if ($LASTEXITCODE -eq 0) {
        Stop-ScheduledTask -TaskName $rescueTask -ErrorAction SilentlyContinue
        Get-CimInstance Win32_Process -Filter "Name='stillfail-rescue.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.ExecutablePath -and [IO.Path]::GetFullPath($_.ExecutablePath) -eq [IO.Path]::GetFullPath($rescueBin) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; Wait-Process -Id $_.ProcessId -Timeout 10 -ErrorAction SilentlyContinue }
        $part = $rescueBin + '.part'
        Copy-Item -LiteralPath $rSrc $part -Force
        Move-Item -LiteralPath $part $rescueBin -Force
        $buildFile = if (Test-Path -LiteralPath (Join-Path $new 'BUILD')) { Join-Path $new 'BUILD' } elseif (Test-Path -LiteralPath (Join-Path $app 'BUILD')) { Join-Path $app 'BUILD' } else { $null }
        if ($buildFile) { Set-Content -Path (Join-Path $rescueDir 'VERSION') -Value ('0.1.' + (Get-Content -Raw $buildFile).Trim()) -Encoding ASCII }
      }
    } catch {}
  }
  try {
    $haveRescue = Get-ScheduledTask -TaskName $rescueTask -ErrorAction SilentlyContinue
    if (-not $haveRescue) {
      $rAct = New-ScheduledTaskAction -Execute $rescueBin -Argument ('run --data "' + $data + '"') -WorkingDirectory $rescueDir
      $rTrig = New-ScheduledTaskTrigger -AtLogOn -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name)
      $rSet = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -StartWhenAvailable
      $rPrin = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel $runLevel
      Register-ScheduledTask -TaskName $rescueTask -Action $rAct -Trigger $rTrig -Settings $rSet -Principal $rPrin -Force | Out-Null
    }
    $rInfo = Get-ScheduledTask -TaskName $rescueTask -ErrorAction SilentlyContinue
    if ($rInfo -and $rInfo.State -ne 'Running') { Start-ScheduledTask -TaskName $rescueTask -ErrorAction SilentlyContinue }
  } catch {
    Start-Process -FilePath $rescueBin -ArgumentList ('run --data "' + $data + '"') -WindowStyle Hidden -ErrorAction SilentlyContinue
  }
}

# windows.json: what this station has of its own, for its updates and whoever stops or starts it. Its whole or none.
function KeepApart([string]$named) {
  $file = Join-Path $data 'windows.json'
  $kept = @{}
  if ($named -ne "$productName station") { $kept.task = $named }
  if ($binApart) { $kept.bin = $binApart }
  if ($adminRun) { $kept.admin = $true }
  if ($kept.Count -gt 0) {
    # (no byte order mark, which Windows PowerShell's cmdlets write: stations from before read nothing past one; and only
    # ASCII, as those cmdlets read a file with no mark in the machine's code page)
    $json = [regex]::Replace(($kept | ConvertTo-Json), '[^\\x00-\\x7f]', { param($c) '\\u{0:x4}' -f [int][char]$c.Value })
    [IO.File]::WriteAllText("$file.new", $json + "\`n", (New-Object Text.UTF8Encoding($false)))
    Move-Item -LiteralPath "$file.new" -Destination $file -Force -ErrorAction Stop
  } else { Remove-Item -LiteralPath $file -ErrorAction SilentlyContinue }
}
# Whether the task $name is there and runs that very program so, however its directories are written (C:/d, C:\\d\\).
function TaskRuns([string]$name, [string]$execute, [string]$arguments) {
  $its = $null
  try { $its = @((Get-ScheduledTask -TaskName $name -ErrorAction Stop).Actions)[0] } catch {}
  $plain = { param($said) ([string]$said).Replace('/', '\\') -replace '\\\\+(?=\\\\|"|$)', '' }
  return [bool]($its -and (& $plain $its.Execute) -eq (& $plain $execute) -and (& $plain $its.Arguments) -eq (& $plain $arguments))
}
# A station of ~\\.stillfail on another product's cloud has its tasks (its own and rescue's) by that product's name, as
# its owner reads them in Task Scheduler. Nothing is stopped for it: a task let go of leaves what it started running,
# and the one by the new name starts it from the next sign-in on. Each is registered as it was (whose it is, its level,
# its triggers, turned off or not) but for its name, then windows.json says the name, then the old ones go: cut off
# between, both are there, one finds the station's lock held, and the next update goes on from there. Not where a
# person named the task, nor where the name is another station's. Returns the task's name; $rename.left: some of it is
# still to do, or $rename.refused: Windows did not let it. Either way the next update runs this script again
# (WriteServiceTemplateRev), until the name is theirs.
$rename = @{ left = $false; refused = $false }
# The old names there still are of those it would rename, by what Windows has and no word of an update before.
function TasksToRename {
  $before = "$productName station"
  $wanted = "$cloudName station"
  if ($product -ne 'stillfail' -or $wanted -eq $before -or $env:STILLFAIL_TASK -or $task -notin $before, $wanted) { return }
  $all = @(@{ suffix = ''; runs = $launch; with = $arguments }, @{ suffix = ' rescue'; runs = $rescueBin; with = 'run --data "' + $data + '"' })
  $olds = @($all | Where-Object { TaskRuns ($before + $_.suffix) $_.runs $_.with })
  if ($olds.Count -eq 0 -or ($task -eq $before -and $olds[0].suffix)) { return }
  foreach ($one in $olds) {
    $to = $wanted + $one.suffix
    if ((Get-ScheduledTask -TaskName $to -ErrorAction SilentlyContinue) -and -not (TaskRuns $to $one.runs $one.with)) { return }
  }
  return $olds
}
function RenameTasks {
  $olds = @(TasksToRename)
  if ($olds.Count -eq 0) { return $task }
  $before = "$productName station"
  $wanted = "$cloudName station"
  $rename.left = $true
  # (administrator rights being turned on or off: that goes by the old name until it is done, station-host's elevation.pion)
  $step = ''
  try { $step = [string](Get-Content -Raw -LiteralPath (Join-Path $run 'elevation.json') -ErrorAction Stop | ConvertFrom-Json).step } catch {}
  if ($step -or (Get-ScheduledTask -TaskName "$before elevation" -ErrorAction SilentlyContinue)) { return $task }
  $made = @()
  try {
    foreach ($one in $olds) {
      $to = $wanted + $one.suffix
      $xml = Export-ScheduledTask -TaskName ($before + $one.suffix) -ErrorAction Stop
      # (one made as administrator is not this script's to let go of without those rights: refused here, before there are two)
      Register-ScheduledTask -TaskName ($before + $one.suffix) -Xml $xml -Force -ErrorAction Stop | Out-Null
      if (Get-ScheduledTask -TaskName $to -ErrorAction SilentlyContinue) { continue }
      Register-ScheduledTask -TaskName $to -Xml ([regex]::Replace($xml, '<URI>[^<]*</URI>', '<URI>\\' + $to + '</URI>')) -ErrorAction Stop | Out-Null
      $made += $to
    }
    if ($task -ne $wanted) { KeepApart $wanted }
  } catch {
    foreach ($to in $made) { Unregister-ScheduledTask -TaskName $to -Confirm:$false -ErrorAction SilentlyContinue }
    $rename.left = $false
    $rename.refused = $true
    return $task
  }
  foreach ($one in $olds) { Unregister-ScheduledTask -TaskName ($before + $one.suffix) -Confirm:$false -ErrorAction SilentlyContinue }
  $rename.left = @($olds | Where-Object { Get-ScheduledTask -TaskName ($before + $_.suffix) -ErrorAction SilentlyContinue }).Count -gt 0
  return $wanted
}

# By <app> in their command lines: the release's, and one moved aside (app.old-…) on a handover or rollback.
$ours = { Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($app) -and $_.Name -in 'node.exe', 'stillfail-station.exe', 'stillfail-station-w.exe', 'stillfail-reader.exe', 'stillfail-pion.exe', 'stillfail-station-pion.exe', 'stillfail-cli.exe' } }

# The task's program starts a launcher that failed again (win_hidden.c). One handed over runs on under the program it was
# started by: a release's from before, which does not, or that of a task since renamed. The task run again gives it one of
# this release's, which goes on with the launcher that runs. Nothing else stops for it: ending the program leaves the
# launcher running. Not for a task turned off, which runs at no one's asking but the person's.
# A task still under way starts nothing and says nothing of it, so it is waited for, and the new program looked for (by
# its name: without administrator rights this script may end and run a task that has them, but not read a process of it).
# One that cannot be ended stays, as does the launcher whatever comes of this.
$watch = @{ failed = $false; again = $false }
$shells = { @(Get-Process -Name 'stillfail-station-w' -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }) }
function ServiceTemplateRev { try { (Get-Content -Raw -LiteralPath (Join-Path $run 'service-template-rev') -ErrorAction Stop).Trim() } catch { '' } }
function WatchLauncher {
  if ($rename.left -and -not $watch.again) { return }
  $rev = ServiceTemplateRev
  $why = ''
  foreach ($try in 1..3) {
    $its = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
    if (-not $its -or -not $its.Settings.Enabled) { return }
    if ($try -eq 1 -and -not $watch.again -and [string]$its.State -eq 'Running' -and $rev -in '3', '${WINDOWS_SERVICE_TEMPLATE_REV}') { return }
    Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
    & $ours | Where-Object { $_.Name -eq 'stillfail-station-w.exe' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    $stays = $true
    foreach ($i in 1..20) {
      $stays = [string](Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue).State -eq 'Running' -or @(& $ours | Where-Object { $_.Name -eq 'stillfail-station-w.exe' }).Count -gt 0
      if (-not $stays) { break }
      Start-Sleep -Milliseconds 250
    }
    if ($stays) { $why = 'the one before could not be ended'; break }
    # (once the one before is gone: Windows may give the new one its number)
    $before = & $shells
    try { Start-ScheduledTask -TaskName $task -ErrorAction Stop } catch { $why = 'the task could not be run'; Start-Sleep -Milliseconds 500; continue }
    # (there for 2 s: one that may not have the launcher that runs ends at once)
    $why = 'it did not stay'
    $seen = 0
    foreach ($i in 1..40) {
      $up = [string](Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue).State -eq 'Running' -and @(& $shells | Where-Object { $before -notcontains $_ }).Count -gt 0
      $seen = if ($up) { $seen + 1 } else { 0 }
      if ($seen -gt 8) { return }
      Start-Sleep -Milliseconds 250
    }
  }
  $watch.failed = $true
  try {
    $log = [IO.File]::Open((Join-Path $data 'stillfail.log'), 'Append', 'Write', 'ReadWrite, Delete')
    try {
      $line = [Text.Encoding]::ASCII.GetBytes('install: the station runs on, but nothing starts its launcher again until the next sign-in: ' + $why + [char]10)
      $log.Write($line, 0, $line.Length)
    } finally { $log.Dispose() }
  } catch {}
}

# The template this release's service has, for the station to compare with its own. Where some of the rename is still to
# do, or Windows refused the task its new name or this release's program, it says another revision ($asks): the next
# update then runs this script again, started by a station of this release, with administrator rights where its task has
# them. For the rename that goes on until it is done, for the program once: the next sign-in runs the new one in any
# case. As it begins, a run that finds ' again' writes ' again kept', and one that finds that writes the revision alone:
# after two that ended early the updates go the station's own way, or a script that fails there would hold up every one.
function WriteServiceTemplateRev([string]$asks = $(if ($rename.left -or $rename.refused -or ($watch.failed -and -not $watch.again)) { ' again' })) {
  try {
    if (-not (Test-Path -LiteralPath $run)) { New-Item -ItemType Directory -Force $run | Out-Null }
    $revTmp = Join-Path $run 'service-template-rev.tmp'
    $revDst = Join-Path $run 'service-template-rev'
    $rev = '${WINDOWS_SERVICE_TEMPLATE_REV}'
    $rev += $asks
    [IO.File]::WriteAllText($revTmp, $rev + "\`n", (New-Object Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $revTmp -Destination $revDst -Force
  } catch {}
}
$revAsked = ServiceTemplateRev
$watch.again = $revAsked -match '^[3${WINDOWS_SERVICE_TEMPLATE_REV}] again'
if ($revAsked -eq '${WINDOWS_SERVICE_TEMPLATE_REV} again') { WriteServiceTemplateRev ' again kept' } elseif ($revAsked -eq '${WINDOWS_SERVICE_TEMPLATE_REV} again kept') { WriteServiceTemplateRev '' }

$haveTask = [bool](Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue)
# What the scheduled task runs (registered below): a task running it already is handed over to, not registered anew.
$launch = Join-Path $app 'mesh\\target\\release\\stillfail-station-w.exe'
$arguments = 'run --app "' + $app + '" --data "' + $data + '"'
$sameTask = TaskRuns $task $launch $arguments
# Already on this release, and running as its task runs it: nothing to do (unless locally replaced).
$version = Join-Path $app 'VERSION'
# (and for this machine: an x64 station on ARM64 of the same release, installed again, becomes ARM64's)
if (-not $anew -and -not $forceRestart -and $station -and (StartedReady $said) -and $haveTask -and -not (Test-Path (Join-Path $app 'OVERRIDE')) -and (Test-Path $version) -and ($otherIn -or ((Get-Content $version -Raw).Trim() -eq (Get-Content (Join-Path $new 'VERSION') -Raw).Trim()) -and (PeMachine (Join-Path $app 'mesh\\target\\release\\stillfail-station.exe')) -eq $wantMachine)) {
  $task = RenameTasks
  $rescueTask = "$task rescue"
  EnsureRescue
  WatchLauncher
  WriteServiceTemplateRev
  if (-not $otherIn) { Copy-Item (Join-Path $new 'CHANNEL') (Join-Path $app 'CHANNEL') -ErrorAction SilentlyContinue }
  $short = (Get-Content $version -Raw).Trim().Substring(0, 7)
  Say (__SAY(cloud.install.upToDate, version=$short))
  $tells.end = 'done'
  exit 0
}

# The release before goes aside: its runners (agents', jobs') and the launcher go on running from there, which Windows
# lets a directory be moved but not removed for; what nothing holds any more is removed, now or at a next update.
$old = { Get-ChildItem $data -Directory -Filter 'app.old*' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue }
# What Swap did, kept in a table it changes (this runs as a script block, where $script: is its caller's scope).
$swap = @{ done = $false; aside = $null }
function Swap {
  & $old
  if (Test-Path $app) { $swap.aside = $app + '.old-' + (Get-Date -Format 'yyyyMMddHHmmss'); Move-Item $app $swap.aside }
  try {
    MoveNew $new $app
  } catch {
    if ($swap.aside -and -not (Test-Path -LiteralPath $app) -and (Test-Path -LiteralPath $swap.aside)) {
      Move-Item $swap.aside $app
      $swap.aside = $null
    }
    throw
  }
  $swap.done = $true
}
# A line on the running launcher's own pipe (launcher/src/run_windows.rs control_pipe): handover, drain.
function Ask([string]$op) {
  try {
    $pipe = New-Object System.IO.Pipes.NamedPipeClientStream('.', ('stillfail-launcher-' + $station.ProcessId), [System.IO.Pipes.PipeDirection]::Out)
    $pipe.Connect(5000)
    $line = [Text.Encoding]::UTF8.GetBytes('{"op":"' + $op + '"}' + [char]10)
    $pipe.Write($line, 0, $line.Length)
    $pipe.Flush()
    $pipe.Dispose()
    return $true
  } catch {
    return $false
  }
}
function Said { try { Get-Content (Join-Path $run 'station.json') -Raw | ConvertFrom-Json } catch { $null } }
function HandoffWhy {
  # A new station may know why it could not start; an older launcher only records its exit code.
  $detail = Get-Content (Join-Path $run 'handoff-error') -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
  if ($detail) { return $detail.Trim() }
  $why = Get-Content (Join-Path $run 'handoff-failed') -Raw -ErrorAction SilentlyContinue
  if ($why) { return $why.Trim() }
  return ''
}

# Back up the existing Scheduled Task XML BEFORE the first Swap (including a handoff attempt that may later fall
# through to non-handoff restart) so export failure aborts cleanly while the previous station is untouched.
$prevTaskXml = $null
if ($haveTask) {
  try {
    $prevTaskXml = Export-ScheduledTask -TaskName $task -ErrorAction Stop
  } catch {
    Fail ('failed to export existing scheduled task before update: ' + $_.Exception.Message)
  }
}

# Whether this script may not end the station nor register its task again: the station runs with administrator rights
# (its task's level) and this script without. Asked of Windows by registering the task as it is: a person who is no
# administrator may do that for a task of their own, whose level then gives it nothing.
function LacksRights {
  if (-not $haveTask -or ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { return $false }
  if ([string](Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue).Principal.RunLevel -ne 'Highest') { return $false }
  try { Register-ScheduledTask -TaskName $task -Xml $prevTaskXml -Force -ErrorAction Stop | Out-Null; return $false } catch { return $true }
}

# What a run that lacks them leaves for the one that has them, before it ends with 77.
function AskRights {
  $adminRun = $true
  KeepApart $task
  [Console]::Error.WriteLine(__SAY(cloud.install.win.needsAdmin))
}

# A handover needs no such rights, but the rename does, and is refused without them. Nothing is handed over yet, and the
# station runs this again at once, with them: no person is asked, and no turn waits for it. Once an update alone: the run
# that finds ' again kept' goes on, whatever its rights. Not one a person runs, which has nobody to run it again.
if ($runId -and -not $Token -and -not $forceRestart -and $revAsked -ne '${WINDOWS_SERVICE_TEMPLATE_REV} again kept' -and @(TasksToRename).Count -gt 0 -and (LacksRights)) {
  WriteServiceTemplateRev ' again kept'
  AskRights
  exit 77
}

# The runners of this station's agents: each one's process, what it runs, and whether it is held by the station that
# started it. A release from before kept its runners as its own children, so they ended with it, however it was updated,
# and the turns on them were cut off; since then each leaves the process that started it, which ends at once, and goes on
# (where Windows lets it: elsewhere that process stays, and it is held as before).
function OneWay([string]$path) { try { return [IO.Path]::GetFullPath($path.Replace('\\', '/')).TrimEnd('\\', '/') } catch { return '' } }
function AgentRunners {
  $dirs = @('runners', 'model-runners' | ForEach-Object { OneWay (Join-Path $run $_) })
  $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
  $by = @{}
  foreach ($p in $all) { $by[[string]$p.ProcessId] = $p }
  foreach ($p in $all) {
    if ($p.Name -notlike 'stillfail-runner*.exe') { continue }
    # (its own --dir is the first: what it runs comes after)
    $m = [regex]::Match([string]$p.CommandLine, '\\s--dir(?:\\s+|=)(?:"([^"]+)"|(\\S+))')
    if (-not $m.Success -or $dirs -notcontains (OneWay ($m.Groups[1].Value + $m.Groups[2].Value))) { continue }
    $parent = $by[[string]$p.ParentProcessId]
    $agent = @($all | Where-Object { $_.ParentProcessId -eq $p.ProcessId -and $_.CreationDate -ge $p.CreationDate -and $_.Name -ne 'conhost.exe' })
    [pscustomobject]@{
      held = [bool]($parent -and $parent.CreationDate -le $p.CreationDate)
      runs = if ($agent.Count) { (@($p) + $agent | ForEach-Object { "$($_.ProcessId) $($_.CreationDate.Ticks)" }) -join ' ' } else { '' }
    }
  }
}
# How many turns run on the station now, its store read by the release's own Node. -1: that cannot be told.
function TurnsRun {
  $ErrorActionPreference = 'Continue'
  $db = Join-Path $data 'stillfail.db'
  if (-not (Test-Path -LiteralPath $db)) { return 0 }
  $count = "const { DatabaseSync } = require('node:sqlite'); console.log(new DatabaseSync(process.argv[1], { readOnly: true, timeout: 5000 }).prepare('SELECT COUNT(*) AS n FROM sessions WHERE running = 1 AND archived_at IS NULL').get().n)"
  foreach ($dir in $new, $app) {
    $node = Join-Path (Join-Path $dir 'node') 'node.exe'
    if (-not (Test-Path -LiteralPath $node)) { continue }
    try { $n = (@(& $node --no-warnings -e $count $db 2>$null) -join '').Trim() } catch { $n = '' }
    if ($LASTEXITCODE -eq 0 -and $n -match '^\\d+$') { return [int]$n }
  }
  return -1
}
# Whether a turn would be cut off by the station's end (one that cannot be told may be).
function TurnsHeld { return (@(AgentRunners | Where-Object { $_.held }).Count -gt 0 -and (TurnsRun) -ne 0) }
# Where turns run on runners that end with their station, the update waits for them, ten minutes at most: a station that
# always works is updated too, its turns cut off this one time and gone on with by the new release, which first ends the
# agents they were on. A newer update that comes meanwhile takes this one's place at once.
if ($station -and -not $anew -and -not $env:STILLFAIL_NO_DRAIN -and (TurnsHeld)) {
  Say (__SAY(cloud.install.win.busy))
  $idleWaitSec = if ($env:STILLFAIL_IDLE_WAIT_SEC) { [int]$env:STILLFAIL_IDLE_WAIT_SEC } else { 600 }
  $deadline = (Get-Date).AddSeconds($idleWaitSec)
  do { Step 'drain'; Start-Sleep 3; StandDown } while ((Get-Date) -lt $deadline -and (Get-Process -Id $station.ProcessId -ErrorAction SilentlyContinue) -and (TurnsHeld))
}
# (the runners with an agent each, where a turn is known to run on one of them)
$runnersBefore = @(AgentRunners | Where-Object { $_.runs } | ForEach-Object { $_.runs })
if ($runnersBefore.Count -gt 0 -and (TurnsRun) -le 0) { $runnersBefore = @() }

# Handed over without stopping (as install.sh does): the new release goes where the old one was, and the launcher,
# which stays, starts it beside the one serving; that one hands its sessions over once the new one is up, and the
# station's ports stay the launcher's throughout. Said done when station.json says a new start of the same launcher.
# As in install.sh, only a launcher that becomes the release's own as it hands over (\`renew\`) is handed over to: one
# from before that goes on under the new release, starting what it knows, a release's main.js, which a release without
# Node does not have. That one is stopped and started once, by the restart below, which goes back if it fails.
$handed = ''
if (-not $anew -and -not $forceRestart -and $station -and $sameTask -and $said.handoff -eq 1 -and $said.renew -eq 1) {
  $started = $said.startedAt
  Remove-Item (Join-Path $run 'handoff-failed') -ErrorAction SilentlyContinue
  Remove-Item (Join-Path $run 'handoff-error') -ErrorAction SilentlyContinue
  Step 'handoff'
  Say (__SAY(cloud.install.win.handoff))
  Swap
  if (Ask 'handover') {
    # The new one's 60 s to be ready and 90 s to take over (launcher/src/lifecycle.rs Times), and some.
    $handoffWaitSec = if ($env:STILLFAIL_HANDOFF_WAIT_SEC) { [int]$env:STILLFAIL_HANDOFF_WAIT_SEC } else { 180 }
    $deadline = (Get-Date).AddSeconds($handoffWaitSec)
    while ((Get-Date) -lt $deadline) {
      Start-Sleep -Milliseconds 200
      $now = Said
      if ((StartedReady $now) -and $now.startedAt -ne $started -and $now.pid -and (Get-Process -Id $now.pid -ErrorAction SilentlyContinue)) {
        # The same launcher, or the release's that took its place (renewedFrom: pion/launcher/launcher/src/renew_win.pion):
        # handed over. Another: it went down mid-way and its task started the new release.
        $handed = if ($now.pid -eq $said.pid -or $now.renewedFrom -eq $said.pid) { 'yes' } else { 'restarted' }
        break
      }
      if (Test-Path (Join-Path $run 'handoff-failed')) { break }
    }
  }
  if (-not $handed) {
    $why = HandoffWhy
    $now = Said
    if ($why -and $swap.aside -and (Get-Process -Id $station.ProcessId -ErrorAction SilentlyContinue) -and $now -and $now.startedAt -eq $started) {
      # The new release did not come up or take over, and the station is the launcher it was: the release before goes
      # back, for the Node serving on it (one that did not get ready) or the one the launcher starts after a while (one
      # that did not take over, its old one gone; Times::rollback). A move that fails leaves a release in place.
      $why = $why.Trim()
      $failed = $app + '.failed'
      Remove-Item $failed -Recurse -Force -ErrorAction SilentlyContinue
      try {
        Move-Item $app $failed
        Move-Item $swap.aside $app
      } catch {
        if (-not (Test-Path $app) -and (Test-Path $failed)) { Move-Item $failed $app }
        throw
      }
      Remove-Item $failed -Recurse -Force -ErrorAction SilentlyContinue
      Fail (__SAY(cloud.install.handoff.keptOld, why=$why))
    }
    if ($why) { $why = $why.Trim(); [Console]::Error.WriteLine(__SAY(cloud.install.handoff.failed, why=$why)) }
    else { [Console]::Error.WriteLine(__SAY(cloud.install.handoff.noAnswer)) }
  }
}

$prevStarted = if ($said) { $said.startedAt } else { $null }
$hadPrevTask = $haveTask
$registeredNewTask = $false
$stoppedPrev = $false

function CleanupOld {
  & $old
  Remove-Item -LiteralPath (Join-Path $data 'app.before-replace') -Recurse -Force -ErrorAction SilentlyContinue
  # Legacy station runtime Nodes (v<ver>) no release runs on any more; preserve station-owned node-v* and global.
  $keepNode = if ($nodeDir) { Split-Path -Leaf $nodeDir } else { $null }
  Get-ChildItem -LiteralPath (Join-Path $data 'node') -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -cmatch '^v[0-9]' -and (-not $keepNode -or $_.Name -ne $keepNode) } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
}

# The release before back in its place, the new one gone.
function PutBack([string]$why) {
  if (-not $swap.aside -or -not (Test-Path -LiteralPath $swap.aside)) { return }
  $failed = $app + '.failed'
  Remove-Item -LiteralPath $failed -Recurse -Force -ErrorAction SilentlyContinue
  try {
    Move-Item -LiteralPath $app -Destination $failed
    Move-Item -LiteralPath $swap.aside -Destination $app
    Remove-Item -LiteralPath $failed -Recurse -Force -ErrorAction SilentlyContinue
  } catch {
    if (-not (Test-Path -LiteralPath $app) -and (Test-Path -LiteralPath $failed)) { Move-Item -LiteralPath $failed -Destination $app -ErrorAction SilentlyContinue }
    Fail ($why + '; rollback could not restore previous release at ' + $swap.aside + ': ' + $_.Exception.Message)
  }
}

function RollbackRestart([string]$why) {
  if (($swap.aside -and (Test-Path -LiteralPath $swap.aside)) -or $stoppedPrev) {
    if ($haveTask -or $registeredNewTask) { Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue }
    & $ours | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    if (-not $hadPrevTask -and $registeredNewTask) {
      Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
    }
    PutBack $why
    $restartErr = $null
    $restarted = $false
    if ($prevTaskXml) {
      try {
        Register-ScheduledTask -TaskName $task -Xml $prevTaskXml -Force | Out-Null
        Start-ScheduledTask -TaskName $task
        $restarted = $true
      } catch {
        $restartErr = $_.Exception.Message
      }
    }
    if (-not $restarted) {
      $prevLaunch = Join-Path $app 'mesh\\target\\release\\stillfail-station-w.exe'
      if (-not (Test-Path -LiteralPath $prevLaunch)) { $prevLaunch = Join-Path $app 'mesh\\target\\release\\stillfail-station.exe' }
      if (Test-Path -LiteralPath $prevLaunch) {
        try {
          $rbProc = Start-Process -FilePath $prevLaunch -ArgumentList $arguments -WindowStyle Hidden -PassThru
          Start-Sleep -Milliseconds 300
          if ($rbProc -and $rbProc.HasExited) {
            $restartErr = 'restored launcher exited (' + $rbProc.ExitCode + ')'
          } else {
            $restarted = $true
          }
        } catch {
          $restartErr = $_.Exception.Message
        }
      } elseif (-not $restartErr) {
        $restartErr = 'previous launcher binary not found'
      }
    }
    if ($restarted) {
      Fail (__SAY(cloud.install.restart.rolledBack, why=$why))
    }
    Fail ($why + '; restored previous release at ' + $app + ' but restarting it failed: ' + $restartErr)
  }
  Fail $why
}

if (-not $handed) {
  if (-not $swap.done -and $forceRestart -and (Test-Path -LiteralPath $version)) {
    $newVer = (Get-Content (Join-Path $new 'VERSION') -Raw).Trim()
    if ((Get-Content $version -Raw).Trim() -eq $newVer) {
      # Native station-apply already swapped the new release into $app and left the previous release in
      # app.old-<unix>[-<hex>] before exiting 76; match that pattern and exclude $newVer so yyyyMMddHHmmss
      # backups from install.ps1 never outrank 10-digit Unix timestamps lexicographically.
      $existingOld = Get-ChildItem -LiteralPath $data -Directory -Filter 'app.old-*' -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^app\\.old-\\d{10}(-[0-9a-f]+)?$' -and (Test-Path -LiteralPath (Join-Path $_.FullName 'VERSION')) -and ((Get-Content (Join-Path $_.FullName 'VERSION') -Raw).Trim() -ne $newVer) } | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
      if ($existingOld) {
        $swap.aside = $existingOld.FullName
        $swap.done = $true
      }
    }
  }
  # Seen before anything is stopped: half of it done leaves the station with no task watching it. 77 says to the station
  # that nothing changed and that windows.json now has it run its updates with those rights, as this one was not run
  # (a windows.json written with a byte order mark reads as none there), so it runs this one again at once
  # (updates_station.pion); a station from before does so at its next try. A new release already in place goes back, or
  # the station would take itself for it; not where that one is what runs.
  if (LacksRights) {
    $runs = [string](Said).version
    $build = try { [IO.File]::ReadAllText((Join-Path $app 'BUILD')).Trim() } catch { '' }
    if (-not $build -or $runs -ne "0.1.$build") { PutBack (__SAY(cloud.install.win.needsAdmin)) }
    AskRights
    exit 77
  }
  # Restarted once no turn runs (at most 10 minutes; it takes no new ones meanwhile), where the launcher drains.
  if ($station -and $said.drain -eq 1 -and -not $env:STILLFAIL_NO_DRAIN) {
    Remove-Item (Join-Path $run 'drained') -ErrorAction SilentlyContinue
    if (Ask 'drain') {
      Step 'drain'
      Say (__SAY(cloud.install.drain))
      $deadline = (Get-Date).AddSeconds(630)
      while ((Get-Date) -lt $deadline -and -not (Test-Path (Join-Path $run 'drained')) -and (Get-Process -Id $station.ProcessId -ErrorAction SilentlyContinue)) { Start-Sleep 1 }
    }
  }
  # Stopped before its files are replaced: the launcher ended (its task too), and the station, its control pipe closed,
  # stops by itself; whatever of it is left after 30 s is ended.
  Step 'restart'
  if ($station -or $haveTask) {
    $stoppedPrev = $true
    Say (__SAY(cloud.install.win.stopping))
    if ($haveTask) { Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue }
    # (the task's program first, wherever it is still: it starts a launcher that ends again)
    & $ours | Where-Object { $_.Name -eq 'stillfail-station-w.exe' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    if ($station) { Stop-Process -Id $station.ProcessId -Force -ErrorAction SilentlyContinue }
    $deadline = (Get-Date).AddSeconds(30)
    while ((& $ours) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
    & $ours | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    $verifyDeadline = (Get-Date).AddSeconds(5)
    while ((& $ours) -and (Get-Date) -lt $verifyDeadline) { Start-Sleep -Milliseconds 250 }
    $left = @(& $ours)
    if ($left.Count -gt 0) {
      $pids = ($left | ForEach-Object { "$($_.Name)($($_.ProcessId))" }) -join ', '
      [Console]::Error.WriteLine(__SAY(cloud.install.win.stillRunning, product=$product; pids=$pids))
    }
  }
  if (-not $swap.done) {
    try { Swap } catch {
      if ($stoppedPrev -or ($swap.aside -and (Test-Path -LiteralPath $swap.aside))) {
        RollbackRestart ('failed to stage new release: ' + $_.Exception.Message)
      }
      throw
    }
  }
}

# Where a .cmd names a path (station/src/platform/windows.ts cmdPath, the same rule): cmd reads the file in the
# console's code page, not as UTF-8, so a path with other than ASCII in it (C:\\Users\\张三\\…) is named through the
# variable it is under (%USERPROFILE%\\…), which cmd expands as it runs; $null when under none.
function CmdPath([string]$path) {
  if ($path -cnotmatch '[^ -~]') { return $path }
  $best = $null
  foreach ($name in 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'PUBLIC') {
    $dir = [Environment]::GetEnvironmentVariable($name)
    if (-not $dir) { continue }
    $dir = $dir.TrimEnd('\\', '/')
    if ($path.Length -lt $dir.Length -or -not $path.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase)) { continue }
    $rest = $path.Substring($dir.Length)
    if ($rest -ne '' -and $rest[0] -ne '\\' -and $rest[0] -ne '/') { continue }
    if ($rest -cmatch '[^ -~]') { continue }
    if (-not $best -or $dir.Length -gt $best.length) { $best = @{ name = $name; rest = $rest; length = $dir.Length } }
  }
  if ($best) { return '%' + $best.name + '%' + $best.rest }
  return $null
}
# A .cmd that runs $target with its arguments: the path as CmdPath names it; under no such variable, written in the
# system's OEM code page (cmd's) when that can say it; else refused, rather than a command that runs nothing. Another
# product's command first sets its own data directory, which the release's command does not default to, unless the
# caller set one (as bin/stillfail keeps one it is given); named as CmdPath names it too, so a home with other than
# ASCII in its path gets the same ASCII file as still.fail's.
function WriteCmd([string]$file, [string]$target) {
  $own = { param([string]$dir) if ($product -ne 'stillfail') { '@setlocal' + [char]13 + [char]10 + '@if not defined STILLFAIL_DATA set "STILLFAIL_DATA=' + $dir + '"' + [char]13 + [char]10 } else { '' } }
  $named = CmdPath $target
  $namedData = if ($product -ne 'stillfail') { CmdPath $data } else { '' }
  if ($named -and $null -ne $namedData) { Set-Content -Path $file -Encoding ASCII -Value ((& $own $namedData) + '@"' + $named + '" %*'); return }
  $said = (& $own $data) + '@"' + $target + '" %*'
  $oem = [Text.Encoding]::GetEncoding([Globalization.CultureInfo]::CurrentCulture.TextInfo.OEMCodePage)
  if ($oem.GetString($oem.GetBytes($said)) -cne $said) { throw (__SAY(cloud.install.win.cmdPath, path=$target)) }
  [IO.File]::WriteAllText($file, $said + [char]13 + [char]10, $oem)
}
# Native CLI binary (~\\.local\\bin\\stillfail.exe, or monoid.exe): copied from <app>\\station\\stillfail-cli.exe so
# running the command never goes through cmd.exe (avoiding enterprise Windows Defender ASR rule C1DB55AB blocks on
# cmd.exe launching unsigned binaries, and never holding a handle inside <app>). Replaced by rename-aside so an active
# stillfail update can replace its own binary. A UTF-8 sidecar <product>.app is written only for custom -Data paths.
function InstallCli([string]$dest, [string]$src) {
  $dir = Split-Path -Parent $dest
  $base = Split-Path -Leaf $dest
  $stem = [IO.Path]::GetFileNameWithoutExtension($base)
  Get-ChildItem -LiteralPath $dir -Filter ($base + '.old*') -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
  $tmpExe = $dest + '.tmp-' + $PID
  $aside = $dest + '.old-' + $PID
  Copy-Item -LiteralPath $src -Destination $tmpExe -Force
  $moved = $false
  try {
    if (Test-Path -LiteralPath $dest) {
      Move-Item -LiteralPath $dest -Destination $aside -Force
      $moved = $true
    }
    Move-Item -LiteralPath $tmpExe -Destination $dest -Force
  } catch {
    Remove-Item -LiteralPath $tmpExe -Force -ErrorAction SilentlyContinue
    if ($moved -and -not (Test-Path -LiteralPath $dest) -and (Test-Path -LiteralPath $aside)) {
      Move-Item -LiteralPath $aside -Destination $dest -Force -ErrorAction SilentlyContinue
    }
    throw
  }
  if ($moved) { Remove-Item -LiteralPath $aside -Force -ErrorAction SilentlyContinue }
  $sidecar = Join-Path $dir ($stem + '.app')
  $defaultData = try { [IO.Path]::GetFullPath((Join-Path $env:USERPROFILE ('.' + $product))).TrimEnd('\\', '/') } catch { '' }
  $curData = try { [IO.Path]::GetFullPath($data).TrimEnd('\\', '/') } catch { '' }
  if ($defaultData -and $curData -and $curData.Equals($defaultData, [StringComparison]::OrdinalIgnoreCase)) {
    Remove-Item -LiteralPath $sidecar -Force -ErrorAction SilentlyContinue
  } else {
    [IO.File]::WriteAllText($sidecar, $app, (New-Object Text.UTF8Encoding($false)))
  }
  Remove-Item -LiteralPath (Join-Path $dir ($stem + '.cmd')) -Force -ErrorAction SilentlyContinue
}

# The command: ~\\.local\\bin\\stillfail.exe (or legacy .cmd if a release has no stillfail-cli.exe), on the user's PATH.
$bin = if ($binApart) { $binApart } else { Join-Path $env:USERPROFILE '.local\\bin' }
try {
  New-Item -ItemType Directory -Force $bin | Out-Null
  $cliSrc = Join-Path $app 'station\\stillfail-cli.exe'
  if (Test-Path -LiteralPath $cliSrc -PathType Leaf) {
    InstallCli (Join-Path $bin "$product.exe") $cliSrc
  } else {
    WriteCmd (Join-Path $bin "$product.cmd") (Join-Path $app 'bin\\stillfail.cmd')
  }
  KeepApart $task
  # Installed again after stillfail uninstall (or the app's 卸载本机 Station): no longer said so.
  Remove-Item (Join-Path $data 'uninstalled') -ErrorAction SilentlyContinue
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not $binApart -and -not (($userPath -split ';') -contains $bin)) {
    [Environment]::SetEnvironmentVariable('Path', ((@($bin) + @($userPath -split ';' | Where-Object { $_ })) -join ';'), 'User')
    Say (__SAY(cloud.install.win.pathAdded, dir=$bin))
  }
} catch {
  if (-not $handed -and $swap.aside -and (Test-Path -LiteralPath $swap.aside)) { RollbackRestart ('post-swap setup failed: ' + $_.Exception.Message) }
  Fail $_.Exception.Message
}

# At sign-in, with no window. Task Scheduler does not start it again as it ends (its restarts are for a program it could
# not start): the launcher starts its station again, and the task's program its launcher (win_hidden.c). A station handed
# over runs on as its task started it.
$byTask = $true
if (-not $handed) {
  $startedProc = $null
  $usedTask = $false
  try {
    $action = New-ScheduledTaskAction -Execute $launch -Argument $arguments -WorkingDirectory $data
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name)
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -StartWhenAvailable
    $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel $runLevel
    Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
    $registeredNewTask = $true
    Start-ScheduledTask -TaskName $task
    $usedTask = $true
  } catch {
    $why = $_.Exception.Message
    [Console]::Error.WriteLine(__SAY(cloud.install.win.taskFailed, why=$why))
    try {
      $startedProc = Start-Process -FilePath $launch -ArgumentList $arguments -WindowStyle Hidden -PassThru
      $null = $startedProc.Handle
    } catch {
      RollbackRestart $_.Exception.Message
    }
    $byTask = $false
  }
  if ($swap.aside -and (Test-Path -LiteralPath $swap.aside)) {
    $waitSec = if ($env:STILLFAIL_START_WAIT_SEC) { [int]$env:STILLFAIL_START_WAIT_SEC } else { 150 }
    $deadline = (Get-Date).AddSeconds($waitSec)
    $healthy = $false
    while ((Get-Date) -lt $deadline) {
      $now = Said
      if ((StartedReady $now) -and ($now.startedAt -ne $prevStarted) -and $now.pid -and (Get-Process -Id $now.pid -ErrorAction SilentlyContinue)) {
        $healthy = $true
        break
      }
      if ($startedProc -and $startedProc.HasExited) {
        RollbackRestart ('station exited prematurely with code ' + $startedProc.ExitCode)
      }
      Start-Sleep -Milliseconds 500
    }
    if (-not $healthy) {
      RollbackRestart 'station failed to become ready after restart'
    }
  }
}
CleanupOld
$startedAs = $task
$task = RenameTasks
$rescueTask = "$task rescue"
EnsureRescue
# (one started above by the name its task had is under no task by now. One Windows would not start as a task, started by
# itself, stays: asked again it would only be ended for the same answer, and it runs the task itself if its launcher fails)
if ($handed -or ($byTask -and $task -ne $startedAs)) { WatchLauncher }
WriteServiceTemplateRev

Say ''
# (said only where a turn ran before, and every runner and agent there was is there still)
$runnersNow = if ($handed -eq 'yes') { @(AgentRunners | ForEach-Object { $_.runs }) } else { @() }
$runnersKept = $runnersBefore.Count -gt 0 -and @($runnersBefore | Where-Object { $runnersNow -notcontains $_ }).Count -eq 0
if ($handed -eq 'yes') { if ($runnersKept) { Say (__SAY(cloud.install.updated)) } else { Say (__SAY(cloud.install.win.updated)) } } else { Say (__SAY(cloud.install.installed)) }
Say ('  ' + __SAY(cloud.install.win.where.app, app=$app))
Say ('  ' + __SAY(cloud.install.where.data, data=$data))
Say ('  ' + __SAY(cloud.install.where.status))
if ($byTask) { Say ('  ' + (__SAY(cloud.install.win.task, task=$task))) }
if (-not (Test-GitBash)) {
  Say ''
  Say (__SAY(cloud.install.win.noGit))
  # (winget there: the one line that installs it, said, never run unasked)
  if (FindProgram winget) { Say ('  ' + __SAY(cloud.install.win.noGitWinget)) }
}
$missing = @()
if (-not (FindProgram claude)) { $missing += 'Claude Code' }
if (-not (FindProgram codex)) { $missing += 'Codex' }
if ($missing.Count -gt 0) {
  $list = ' ' + ($missing -join ', ')
  Say ''
  Say (__SAY(cloud.install.agents.missing, missing=$list))
  Say ('  ' + __SAY(cloud.install.win.agents.claude))
  Say ('  ' + __SAY(cloud.install.win.agents.codex))
  Say (__SAY(cloud.install.agents.signIn))
}
$tells.end = 'done'
} finally {
  if ($installLock) {
    try { $installLock.Dispose() } catch {}
    Remove-Item -LiteralPath $lockDir -Recurse -Force -ErrorAction SilentlyContinue
  }
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  EndApp
}
`;
