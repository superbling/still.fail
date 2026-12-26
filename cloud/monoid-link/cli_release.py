#!/usr/bin/env python3
"""Build, scan, sign and pack the `monoid-link` command line programs for `.github/workflows/release-link-cli.yml`.

The source of `AFK-surf/monoid-link` is private and this repository's Actions logs are public. So:
  - What the compiler, the scanner and git say goes to a report directory on the runner, never to the log. The log
    names the step, the file and whether it passed. To read a compile error, build the same commit elsewhere.
  - Files pass between jobs only encrypted (`pack` / `unpack`), and leave a trial run only encrypted to the one-time
    public key given to it (`seal`).
  - Nothing of the build is cached.

Subcommands, in the order the workflow runs them:
  check-source  the version asked for is the one the source says
  build         the two programs of one platform, their format checked and their text scanned
  run           the program made for this machine is started
  sign          (macOS, under `.github/mac_signing.py run`) checked again, Developer ID signature, Apple's notary service
  finish        all five checked again as they go out, then checksums and the licence notices beside them
  pack, unpack  between jobs, with `MONOID_LINK_BUNDLE_KEY`
  seal          a trial's result, to a public key
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import importlib.util
import json
import os
import platform
import re
import shutil
import stat
import struct
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


bundle_crypto = _load("monoid_link_bundle_crypto_cli", HERE / "bundle_crypto.py")

# File name: (platform it is built on, pionc target, what its header must say).
PROGRAMS = {
    "monoid-link-linux-x64": ("linux", "x86_64-linux-gnu.2.28", ("elf", 62)),
    "monoid-link-linux-arm64": ("linux", "aarch64-linux-gnu.2.28", ("elf", 183)),
    "monoid-link-darwin-x64": ("darwin", "amd64_apple", ("macho", 0x01000007)),
    "monoid-link-darwin-arm64": ("darwin", "arm64_apple", ("macho", 0x0100000C)),
    "monoid-link-windows-x64.exe": ("linux", "x86_64-windows-gnu", ("pe", 0x8664)),
}
NOTICES = "THIRD_PARTY_NOTICES.txt"
PACKABLE = {*PROGRAMS, "SHA256SUMS", NOTICES}
GLIBC_MOST = (2, 28)
MACOS_LEAST = "14.0"
SIGN_IDENTIFIER = "build.monoid.link.cli"
TEAM = "D9AAN3VJK8"
MAX_PROGRAM_BYTES = 25 * 1024 * 1024  # Cloudflare's limit for one static file

# Packages whose licences were read for NOTICES. Another one in pion.lock stops the build until it has been read too.
REVIEWED_PACKAGES = frozenset({
    "argp", "base64", "cbor", "crypto", "hpke", "json", "link_core", "link_transport", "mlkem768", "mlkem_core",
    "noise", "sha3", "time", "url", "uuid", "websocket",
})

# Hosts and web addresses the program may name. `note.gnu.build` is part of an ELF section's name.
HOSTS_ALLOWED = frozenset({"monoid.link", "link.monoid.build", "app.monoid.build", "github.com", "note.gnu.build"})
PUBLIC_REPOS = frozenset({"AFK-surf/pion", "AFK-surf/pion-packages", "AFK-surf/monoid-link-client"})
# An author's name that is also a common word, or the product's own.
NAMES_IGNORED = frozenset({"claude", "codex", "github", "monoid", "monoid-link", "root", "ubuntu"})

HOST = re.compile(
    rb"(?:(?<=//)|(?<![\w.@/-]))(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:ai|app|build|cloud|cn|com|computer|corp|dev|example|fail|garden"
    rb"|home|internal|intranet|io|lan|link|local|net|org|sh|surf|test|tech|xyz)(?![\w-])", re.I)
EMAIL = re.compile(rb"[\w.+-]{1,64}@(?:[a-z0-9-]+\.)+[a-z]{2,24}", re.I)
REPO = re.compile(rb"github\.com[/:]([\w.-]+/[\w.-]+?)(?:\.git)?(?![\w.-])")
LOCAL_PATH = re.compile(rb"(?:/home/|/Users/|/root/|/private/|/tmp/|/var/folders/|/opt/|/runner/|/data/|/mnt/|[A-Z]:\\)[\w.\\/-]+")
# `std/tls/csrc/tls_win.c` carries the bare NUL-terminated parser literal `-----BEGIN CERTIFICATE-----\0`.
KEY = re.compile(
    rb"-----BEGIN (?!CERTIFICATE-----\x00)[A-Z ]+-----|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[0-9A-Za-z]{30,}|\bgithub_pat_\w{30,}|\bsk-[\w-]{20,}"
    rb"|\bsk_(?:live|test)_\w{16,}|\bxox[abprs]-[\w-]{10,}|\beyJ[\w-]{16,}\.eyJ[\w-]{16,}\.|\bmlk1_[\w-]{24,}")
# What pionc names a package's function in a symbol table.
SYMBOL = re.compile(rb"\w*pion_pkg_\w+|\w+_fn_\w+")
SOURCE_FUNCTION = re.compile(r"^\s*(?:pub\s+)?fn\s+([a-z]\w{11,})\s*[(\[]", re.M)


def fail(message: str) -> None:
    print(f"::error::{message}", flush=True)
    raise SystemExit(1)


def say(message: str) -> None:
    print(message, flush=True)


def quiet(args: list[str], report: Path, *, cwd: Path | None = None, env: dict[str, str] | None = None, given: bytes = b"") -> tuple[int, str]:
    """Run `args`, keep all it says in `report`, and return its exit code and output."""
    done = subprocess.run(args, cwd=cwd, env=env, input=given, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    out = done.stdout.decode("utf-8", errors="replace")
    with report.open("a", encoding="utf-8") as f:
        f.write(f"$ {' '.join(args)}\n{out}\n[exit {done.returncode}]\n")
    return done.returncode, out


# --- source

def source_version(source: Path) -> str:
    said = re.search(r'^version = "([^"]+)"', (source / "cli/pion.toml").read_text("utf-8"), re.M)
    if not said:
        fail("the source does not say its version")
    return said[1]


def cmd_check_source(a: argparse.Namespace) -> None:
    if not re.fullmatch(r"\d{1,4}\.\d{1,4}\.\d{1,4}", a.version):
        fail("version must be major.minor.patch")
    if source_version(a.source) != a.version:
        fail("version is not the one the source at this commit says")
    unread = locked_packages(a.source) - REVIEWED_PACKAGES
    if unread:
        fail(f"licences not read yet for {len(unread)} package(s) in cli/pion.lock")
    say("source: version and packages ok")


def locked_packages(source: Path) -> set[str]:
    return set(re.findall(r'^name = "([^"]+)"', (source / "cli/pion.lock").read_text("utf-8"), re.M))


# --- format

def header_of(data: bytes) -> tuple[str, int]:
    if data[:6] == b"\x7fELF\x02\x01":
        return "elf", struct.unpack_from("<H", data, 18)[0]
    if data[:4] == b"\xcf\xfa\xed\xfe":
        return "macho", struct.unpack_from("<I", data, 4)[0]
    if data[:2] == b"MZ" and len(data) >= 0x40:
        pe_off, = struct.unpack_from("<I", data, 0x3C)
        if pe_off + 26 <= len(data) and data[pe_off:pe_off + 4] == b"PE\0\0":
            machine, _, _, _, _, opt_size, _ = struct.unpack_from("<HHIIIHH", data, pe_off + 4)
            if opt_size >= 2 and struct.unpack_from("<H", data, pe_off + 24)[0] == 0x020B:
                return "pe", machine
    return "unknown", 0


def pe_has_symbols_or_debug(data: bytes) -> bool:
    """True if a PE32+ image carries a COFF symbol table, DWARF/symtab sections, or CodeView debug entries."""
    pe_off, = struct.unpack_from("<I", data, 0x3C)
    _, n_sections, _, sym_ptr, sym_cnt, opt_size, _ = struct.unpack_from("<HHIIIHH", data, pe_off + 4)
    if sym_ptr != 0 or sym_cnt != 0:
        return True
    opt_off = pe_off + 24
    sec_off = opt_off + opt_size
    if sec_off + n_sections * 40 > len(data):
        return True
    rva_map: list[tuple[int, int, int]] = []
    for i in range(n_sections):
        raw_name, vsz, vrva, rsz, rptr = struct.unpack_from("<8sIIII", data, sec_off + i * 40)
        name = raw_name.rstrip(b"\0").decode("ascii", "replace")
        if name == ".symtab" or name.startswith(".debug") or (name.startswith("/") and name[1:].isdigit()):
            return True
        rva_map.append((vrva, max(vsz, rsz), rptr))
    if opt_size >= 112 + 7 * 8:
        num_dd, = struct.unpack_from("<I", data, opt_off + 108)
        if num_dd > 6:
            dbg_rva, dbg_sz = struct.unpack_from("<II", data, opt_off + 112 + 6 * 8)
            if dbg_rva and dbg_sz:
                for vrva, span, rptr in rva_map:
                    if vrva <= dbg_rva < vrva + span:
                        file_off = rptr + (dbg_rva - vrva)
                        for pos in range(file_off, min(file_off + dbg_sz, len(data)) - 27, 28):
                            dbg_type, = struct.unpack_from("<I", data, pos + 12)
                            if dbg_type == 2:  # IMAGE_DEBUG_TYPE_CODEVIEW
                                return True
                        break
    return False


def elf_sections(data: bytes) -> dict[str, tuple[int, int]]:
    off, = struct.unpack_from("<Q", data, 40)
    size, count, names = struct.unpack_from("<HHH", data, 58)
    rows = [struct.unpack_from("<IIQQQQ", data, off + i * size) for i in range(count)]
    table = data[rows[names][4]:rows[names][4] + rows[names][5]] if rows else b""
    return {table[r[0]:table.index(b"\0", r[0])].decode("ascii", "replace"): (r[4], r[5]) for r in rows}


def glibc_needed(data: bytes) -> tuple[int, ...]:
    found = [tuple(int(x) for x in v.split(b".")) for v in re.findall(rb"\0GLIBC_(\d+(?:\.\d+)+)(?=\0)", data)]
    return max(found, default=(0,))


def macho_commands(data: bytes, wanted: int) -> list[int]:
    """Where the load commands of this kind begin."""
    count, = struct.unpack_from("<I", data, 16)
    at, found = 32, []
    for _ in range(count):
        cmd, size = struct.unpack_from("<II", data, at)
        if cmd == wanted:
            found.append(at)
        at += size
    return found


def macos_least(data: bytes) -> str:
    """`minos` of LC_BUILD_VERSION."""
    for at in macho_commands(data, 0x32):
        v, = struct.unpack_from("<I", data, at + 12)
        return f"{v >> 16}.{(v >> 8) & 0xff}"
    return ""


def macho_names(data: bytes) -> set[bytes]:
    """The symbols it defines itself (LC_SYMTAB), debug entries too. What it takes from the system is not among them."""
    found = set()
    for at in macho_commands(data, 0x02):
        table, count, names, _ = struct.unpack_from("<IIII", data, at + 8)
        for i in range(count):
            name, kind = struct.unpack_from("<IB", data, table + 16 * i)
            if kind & 0xE0 or kind & 0x0E:
                found.add(data[names + name:data.index(b"\0", names + name)])
    return found


def macho_exports(data: bytes) -> list[tuple[int, int]]:
    """Where the names are that it offers to other images: LC_DYLD_EXPORTS_TRIE, or that part of LC_DYLD_INFO(_ONLY)."""
    places = [at + 8 for at in macho_commands(data, 0x80000033)]
    places += [at + 40 for cmd in (0x22, 0x80000022) for at in macho_commands(data, cmd)]
    return [struct.unpack_from("<II", data, at) for at in places]


def without_exports(data: bytes) -> bytes:
    """A program offers nothing to other images. All zero is an empty trie."""
    out = bytearray(data)
    for at, size in macho_exports(data):
        out[at:at + size] = bytes(size)
    return bytes(out)


def without_signature(data: bytes) -> bytes:
    """A signature names its identifier, the signer and Apple's servers, and nothing of the source."""
    out = bytearray(data)
    for at in macho_commands(data, 0x1D) if header_of(data)[0] == "macho" else []:
        where, size = struct.unpack_from("<II", data, at + 8)
        out[where:where + size] = bytes(size)
    return bytes(out)


def check_format(name: str, data: bytes) -> list[str]:
    """What is wrong with the file, in words fit for the public log."""
    wrong = []
    kind = PROGRAMS[name][2]
    if header_of(data) != kind:
        return ["not the format or processor its name says"]
    if len(data) > MAX_PROGRAM_BYTES:
        wrong.append("larger than 25 MiB")
    if kind[0] == "elf":
        if any(s == ".symtab" or s.startswith(".debug") for s in elf_sections(data)):
            wrong.append("symbols or debug information left in")
        if glibc_needed(data) > GLIBC_MOST:
            wrong.append("needs a glibc newer than 2.28")
    elif kind[0] == "pe":
        if pe_has_symbols_or_debug(data):
            wrong.append("symbols or debug information left in")
    else:
        # (strip marks what it did with the entry radr://5614542)
        if macho_names(data) - {b"__mh_execute_header", b"radr://5614542"} or without_exports(data) != data:
            wrong.append("symbols or debug information left in")
        if macos_least(data) != MACOS_LEAST:
            wrong.append(f"not built for macOS {MACOS_LEAST} on")
    return wrong


# --- text scan

Words = tuple[set[str], set[str], set[str]]
WORDS = "words.json"


def source_words(source: Path, report: Path) -> Words:
    """What must not be found in a program: paths of the source, its functions' names, its authors."""
    code, listed = quiet(["git", "-C", str(source), "ls-files"], report)
    code2, authors = quiet(["git", "-C", str(source), "log", "--format=%an%n%ae%n%cn%n%ce"], report)
    if code or code2 or not listed.strip() or not authors.strip():
        fail("the source's file list or history could not be read")
    files = [f for f in listed.splitlines() if not f.startswith("$")]
    paths = {f for f in files if f.startswith("cli/") and f.endswith(".pion")}
    paths |= {f.removeprefix("cli/") for f in paths}
    functions: set[str] = set()
    for f in paths:
        if f.startswith("cli/"):
            functions |= set(SOURCE_FUNCTION.findall((source / f).read_text("utf-8")))
    people = set()
    for who in authors.splitlines():
        for word in (who, who.split("@")[0].split("+")[-1]):
            if len(word) >= 4 and word.lower() not in NAMES_IGNORED:
                people.add(word)
    return paths, functions, people


def keep_words(words: Words, report: Path) -> None:
    (report / WORDS).write_text(json.dumps([sorted(w) for w in words], ensure_ascii=False), "utf-8")


def kept_words(report: Path) -> Words:
    """Those `build` kept, for the scan of the files as they go out."""
    kept = [json.loads(p.read_text("utf-8")) for p in sorted(report.glob(f"*{WORDS}"))]
    if not kept or any(not functions for _, functions, _ in kept):
        fail("the words to scan for are missing")
    paths, functions, people = (set().union(*(k[i] for k in kept)) for i in range(3))
    return paths, functions, people


def scan(data: bytes, paths: set[str], functions: set[str], people: set[str], places: set[str]) -> dict[str, list[str]]:
    """Every find by category. An empty answer is a pass."""
    def text(found) -> list[str]:
        return sorted({x.decode("utf-8", "replace") for x in found})

    def words(wanted: set[str], before: bytes = rb"(?<![\w])", after: bytes = rb"(?![\w])", flags: int = 0) -> list[str]:
        if not wanted:
            return []
        alt = b"|".join(re.escape(w.encode("utf-8")) for w in sorted(wanted, key=len, reverse=True))
        return text(re.findall(before + rb"(?:" + alt + rb")" + after, data, flags))

    found = {
        "local paths": sorted({*text(LOCAL_PATH.findall(data)), *(p for p in places if p and p.encode("utf-8") in data)}),
        "private repositories": sorted(r for r in text(REPO.findall(data)) if r not in PUBLIC_REPOS),
        "source paths": words(paths, rb"(?<![\w/])"),
        "source function names": words(functions),
        "compiler symbols": text(SYMBOL.findall(data)),
        "hosts": sorted(h for h in text(HOST.findall(data)) if h.lower() not in HOSTS_ALLOWED),
        "email addresses": text(EMAIL.findall(data)),
        "people": words(people, flags=re.I),
        "keys": text(KEY.findall(data)),
    }
    return {k: v for k, v in found.items() if v}


def printable(data: bytes) -> str:
    return "\n".join(x.decode("ascii") for x in re.findall(rb"[\x20-\x7e]{4,}", data)) + "\n"


def check_program(name: str, path: Path, words: Words, places: set[str], report_dir: Path) -> bool:
    data = path.read_bytes()
    wrong = check_format(name, data)
    found = {} if wrong[:1] == ["not the format or processor its name says"] else scan(without_signature(data), *words, places)
    (report_dir / f"{name}.scan.json").write_text(json.dumps({"format": wrong, "found": found}, ensure_ascii=False, indent=1) + "\n", "utf-8")
    (report_dir / f"{name}.strings.txt").write_text(printable(data), "utf-8")
    for w in wrong:
        say(f"{name}: {w}")
    for category, items in found.items():
        say(f"{name}: scan stopped at {category} ({len(items)})")
    if not wrong and not found:
        say(f"{name}: format and text scan ok")
    return not wrong and not found


# --- build

def cmd_build(a: argparse.Namespace) -> None:
    here = {"Linux": "linux", "Darwin": "darwin"}.get(platform.system())
    if a.platform != here:
        fail(f"{a.platform} is not built on this system")
    a.out.mkdir(mode=0o700, parents=True)
    a.report.mkdir(mode=0o700, parents=True, exist_ok=True)
    words = source_words(a.source, a.report / "source.log")
    keep_words(words, a.report)
    places = {str(a.source.resolve()), str(a.out.resolve()), os.environ.get("GITHUB_WORKSPACE", ""), os.environ.get("RUNNER_TEMP", ""), os.environ.get("HOME", ""), platform.node()}
    good = True
    with tempfile.TemporaryDirectory(prefix="monoid-link-cas-") as cas:
        env = {k: v for k, v in os.environ.items() if k not in ("PION_TARGET", "PION_REGISTRY", "MONOID_LINK_BUNDLE_KEY")}
        env |= {"PION_CACHE_DIR": str(Path(cas) / "cas"), "PION_GIT_CACHE_DIR": str(Path(cas) / "git")}
        if a.platform == "darwin":
            env["MACOSX_DEPLOYMENT_TARGET"] = MACOS_LEAST
        for name, (where, target, _) in PROGRAMS.items():
            if where != a.platform:
                continue
            out = a.out / name
            code, _ = quiet([a.pionc, "build", "--release", "--locked", "--strip", "--target", target, "-o", str(out.resolve()), "."],
                            a.report / f"{name}.build.log", cwd=a.source / "cli", env=env)
            if code or not out.is_file():
                fail(f"{name}: compile failed (exit {code}); build this commit elsewhere to read why")
            if a.platform == "darwin":
                strip_macho(name, out, a.report / f"{name}.build.log")
            say(f"{name}: compiled")
            good = check_program(name, out, words, places, a.report) and good
    if not good:
        fail("format or text scan stopped the build")
    run_program(a.out, source_version(a.source), a.report)


def run_program(programs: Path, version: str, report: Path) -> None:
    """Start the one made for this machine: its version, and the answer to an invite that is none (it asks no server)."""
    name = next((n for n in PROGRAMS if (programs / n).exists() and runs_here(n)), None)
    if not name:
        fail("no program for this machine")
    path = str((programs / name).resolve())
    with tempfile.TemporaryDirectory(prefix="monoid-link-run-") as home:
        if platform.system() == "Windows":
            # Leave HOME unset on Windows so this exercises USERPROFILE-based resolution directly.
            env = {
                "USERPROFILE": home,
                "TEMP": home,
                "TMP": home,
                "PATH": os.environ.get("PATH", ""),
                "SystemRoot": os.environ.get("SystemRoot", r"C:\Windows"),
                "PATHEXT": os.environ.get("PATHEXT", ".COM;.EXE;.BAT;.CMD"),
            }
        else:
            env = {"HOME": home, "PATH": os.environ.get("PATH", "")}
        code, said = quiet([path, "--version"], report / f"{name}.run.log", env=env)
        if code or version not in said.split():
            fail(f"{name}: does not run, or says another version")
        code, said = quiet([path, "--server", "https://monoid.link", "room", "join", "--name", "check"], report / f"{name}.run.log",
                           env=env, given=b"mlk1_AAAA\n")
        if code <= 0 or "invalid_token" not in said:
            fail(f"{name}: does not refuse a wrong invite as it should")
    say(f"{name}: runs, says its version, refuses a wrong invite")


def cmd_run(a: argparse.Namespace) -> None:
    a.report.mkdir(mode=0o700, parents=True, exist_ok=True)
    run_program(a.dir, a.version, a.report)


def strip_macho(name: str, path: Path, log: Path) -> None:
    """pionc's --strip leaves the names of the source's functions in a Mach-O file twice: as symbols, and in the list
    of exports, which strip leaves too."""
    if quiet(["strip", str(path)], log)[0]:
        fail(f"{name}: strip failed")
    path.write_bytes(without_exports(path.read_bytes()))
    # An arm64 Mac runs nothing whose signature does not match.
    if quiet(["codesign", "--force", "--sign", "-", str(path)], log)[0]:
        fail(f"{name}: strip failed")


def runs_here(name: str) -> bool:
    machine = {"x86_64": "x64", "amd64": "x64", "arm64": "arm64", "aarch64": "arm64"}.get(platform.machine().lower())
    sys_name = platform.system().lower()
    suffix = ".exe" if sys_name == "windows" else ""
    return name == f"monoid-link-{sys_name}-{machine}{suffix}"


# --- sign

def cmd_sign(a: argparse.Namespace) -> None:
    identity, keychain, profile = (os.environ.get(k, "") for k in ("MAC_SIGN_IDENTITY", "STILLFAIL_SIGNING_KEYCHAIN", "STILLFAIL_NOTARY_PROFILE"))
    if not (identity and keychain and profile):
        fail("sign runs under .github/mac_signing.py run, with the signing keychain")
    a.report.mkdir(mode=0o700, parents=True, exist_ok=True)
    names = [n for n, p in PROGRAMS.items() if p[0] == "darwin"]
    check_all(a.dir, names, a.report, "before-signing")
    log = a.report / "codesign.log"
    for name in names:
        path = a.dir / name
        path.chmod(0o755)
        code, _ = quiet(["codesign", "--force", "--sign", identity, "--keychain", keychain, "--options", "runtime", "--timestamp",
                         "--identifier", SIGN_IDENTIFIER, str(path)], log)
        code2, _ = quiet(["codesign", "--verify", "--strict", "--verbose=2", str(path)], log)
        code3, said = quiet(["codesign", "--display", "--verbose=4", str(path)], log)
        if code or code2 or code3 or not signed_as_ours(said):
            fail(f"{name}: signature refused")
        say(f"{name}: signed")
    with tempfile.TemporaryDirectory(prefix="monoid-link-notary-") as tmp:
        archive = Path(tmp) / "monoid-link-darwin.zip"
        inside = Path(tmp) / "monoid-link-darwin"
        inside.mkdir()
        for name in names:
            shutil.copy2(a.dir / name, inside / name)
        if quiet(["ditto", "-c", "-k", "--keepParent", str(inside), str(archive)], log)[0]:
            fail("packing for Apple's notary failed")
        mac_signing = _load("monoid_mac_signing", ROOT / ".github/mac_signing.py")
        auth = ["--keychain-profile", profile, "--keychain", keychain]
        until = os.environ.get("STILLFAIL_NOTARY_UNTIL")
        verdict = mac_signing.verdict_of(str(archive), auth, int(until) if until else None)
        (a.report / "notary.json").write_text(json.dumps(verdict, indent=1) + "\n", "utf-8")
        quiet(["xcrun", "notarytool", "log", verdict.get("id", ""), *auth], a.report / "notary.log")
        if verdict.get("status") != "Accepted":
            # (it names the two programs and what is wrong with their signature)
            mac_signing.refusal_log(verdict["id"], auth, int(until) if until else None)
            fail("Apple's notary refused the programs")
    say("notary: Accepted")


def signed_as_ours(said: str) -> bool:
    return (f"Identifier={SIGN_IDENTIFIER}\n" in said and f"TeamIdentifier={TEAM}\n" in said
            and re.search(r"^CodeDirectory .*flags=0x\w+\([^)]*\bruntime\b", said, re.M) is not None
            and re.search(r"^Timestamp=", said, re.M) is not None)


# --- finish

def check_all(programs: Path, names: list[str], report: Path, when: str) -> None:
    """The check of `build` once more, on the files as they are now."""
    words = kept_words(report)
    found = report / when
    found.mkdir(mode=0o700)
    good = [check_program(name, programs / name, words, set(), found) for name in names]
    for f in found.iterdir():
        f.rename(report / f"{when}-{f.name}")
    found.rmdir()
    if not all(good):
        fail(f"format or text scan stopped the programs ({when})")


def cmd_finish(a: argparse.Namespace) -> None:
    there = {p.name for p in a.dir.iterdir()}
    if there != set(PROGRAMS):
        fail("finish needs the five programs and nothing else")
    check_all(a.dir, sorted(PROGRAMS), a.report, "final")
    shutil.copyfile(HERE / "cli_notices.txt", a.dir / NOTICES)
    lines = []
    for name in sorted([*PROGRAMS, NOTICES]):
        lines.append(f"{hashlib.sha256((a.dir / name).read_bytes()).hexdigest()}  {name}")
    (a.dir / "SHA256SUMS").write_text("\n".join(lines) + "\n", "utf-8")
    say("\n".join(lines))


# --- between jobs, and out of a trial

def _tar(files: list[tuple[str, Path]], out: Path) -> None:
    with tarfile.open(out, "w", format=tarfile.PAX_FORMAT) as tf:
        for name, path in files:
            st = os.lstat(path)
            if not stat.S_ISREG(st.st_mode):
                fail("only regular files are packed")
            info = tarfile.TarInfo(name)
            info.size, info.mode = st.st_size, 0o755 if name.split("/")[-1] in PROGRAMS else 0o644
            with path.open("rb") as f:
                tf.addfile(info, f)


def cmd_pack(a: argparse.Namespace) -> None:
    files = sorted((p.name, p) for p in a.dir.iterdir())
    if not files or any(name not in PACKABLE for name, _ in files):
        fail("something else than the programs is in the directory to pack")
    # The report rides along for `seal`.
    files += sorted((f"report/{p.name}", p) for p in a.report.iterdir()) if a.report else []
    with tempfile.TemporaryDirectory(prefix="monoid-link-pack-") as tmp:
        _tar(files, Path(tmp) / "x.tar")
        bundle_crypto.encrypt_tar_file(Path(tmp) / "x.tar", a.out, bundle_crypto.read_passphrase(bundle_crypto.DEFAULT_PASSPHRASE_ENV))
    say(f"packed {len(files)} files, encrypted")


def decrypt_on_windows(archive: Path, tar_out: Path, passphrase: bytes) -> None:
    """Windows cannot use `subprocess.Popen(pass_fds=...)`, and Git for Windows' MSYS2 `gpg`
    treats a `C:\\...` `--homedir` as a relative path. Run `gpg` inside the isolated temp
    directory with relative filenames so both MSYS2 and native Windows `gpg` work identically."""
    try:
        st = os.lstat(archive)
    except OSError as err:
        fail(f"encrypted artifact unavailable: {archive} ({err})")
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode) or st.st_size == 0:
        fail(f"encrypted artifact must be a non-empty regular file: {archive}")
    gpg_bin = shutil.which("gpg")
    if not gpg_bin:
        fail("gpg binary not found in PATH")
    with tempfile.TemporaryDirectory(prefix="monoid-link-gnupg-") as gnupg_tmp:
        gnupg_home = Path(gnupg_tmp)
        os.chmod(gnupg_home, 0o700)
        in_file = gnupg_home / "in.gpg"
        out_file = gnupg_home / "out.tar"
        status_file = gnupg_home / "status.txt"
        shutil.copyfile(archive, in_file)
        child_env = {
            k: v for k, v in os.environ.items()
            if k not in (bundle_crypto.DEFAULT_PASSPHRASE_ENV, "GNUPGHOME")
        }
        try:
            proc = subprocess.run(
                [
                    gpg_bin,
                    "--no-options",
                    "--homedir",
                    ".",
                    "--batch",
                    "--yes",
                    "--no-tty",
                    "--pinentry-mode",
                    "loopback",
                    "--passphrase-fd",
                    "0",
                    "--status-file",
                    "status.txt",
                    "--output",
                    "out.tar",
                    "--decrypt",
                    "in.gpg",
                ],
                input=passphrase + b"\n",
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                cwd=str(gnupg_home),
                env=child_env,
            )
            status_raw = status_file.read_text("utf-8", errors="replace") if status_file.is_file() else ""
        finally:
            sibling = Path(gpg_bin).with_name("gpgconf" + Path(gpg_bin).suffix)
            found = str(sibling) if sibling.is_file() else shutil.which("gpgconf")
            if found:
                try:
                    subprocess.run(
                        [found, "--homedir", ".", "--kill", "gpg-agent"],
                        cwd=str(gnupg_home),
                        env=child_env,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        timeout=5,
                    )
                except (OSError, subprocess.SubprocessError):
                    pass
        status_lines: list[tuple[str, list[str]]] = []
        for line in status_raw.splitlines():
            if line.startswith("[GNUPG:] "):
                parts = line[len("[GNUPG:] "):].split()
                if parts:
                    status_lines.append((parts[0], parts[1:]))
        stderr_text = bundle_crypto._scrub_secret(proc.stderr.decode("utf-8", errors="replace"), passphrase)
        bundle_crypto._verify_decrypt_status(proc.returncode, status_lines, stderr_text)
        if not out_file.is_file() or out_file.stat().st_size == 0:
            fail("gpg decryption produced empty tar output")
        shutil.copyfile(out_file, tar_out)


def cmd_unpack(a: argparse.Namespace) -> None:
    for d in (a.dir, a.report):
        d.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="monoid-link-unpack-") as tmp:
        tar_path = Path(tmp) / "x.tar"
        passphrase = bundle_crypto.read_passphrase(bundle_crypto.DEFAULT_PASSPHRASE_ENV)
        if os.name == "nt":
            decrypt_on_windows(a.archive, tar_path, passphrase)
        else:
            bundle_crypto.decrypt_to_tar_file(a.archive, tar_path, passphrase)
        unpack_tar(tar_path, a.dir, a.report)
    say("unpacked")


def unpack_tar(tar: Path, programs: Path, report: Path) -> None:
    with tarfile.open(tar, "r:") as tf:
        members = tf.getmembers()
        targets = []
        for m in members:
            if m.isreg() and m.name in PACKABLE:
                targets.append(programs / m.name)
            elif m.isreg() and re.fullmatch(r"report/[\w][\w.-]*", m.name):
                targets.append(report / m.name.removeprefix("report/"))
            else:
                fail("unexpected entry in the encrypted archive")
        for m, target in zip(members, targets):
            data = tf.extractfile(m).read()  # type: ignore[union-attr]
            fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o700 if m.name in PROGRAMS else 0o600)
            with os.fdopen(fd, "wb") as f:
                f.write(data)


def trial_key(text: str) -> bytes:
    """The one-time public key: base64 of a binary OpenPGP public key. A secret key is refused."""
    try:
        key = base64.b64decode(text, validate=True)
    except ValueError:
        key = b""
    # First packet: tag 6 (public key), in the old or the new format.
    tag = (key[0] & 0x3F) if key and key[0] & 0xC0 == 0xC0 else ((key[0] >> 2) & 0x0F if key and key[0] & 0x80 else 0)
    if tag != 6:
        fail("trial_key must be the base64 of a binary OpenPGP public key")
    return key


def cmd_seal(a: argparse.Namespace) -> None:
    key = trial_key(os.environ.get("TRIAL_KEY", ""))
    files = sorted((p.name, p) for p in a.dir.iterdir()) + sorted((f"report/{p.name}", p) for p in a.report.iterdir())
    with tempfile.TemporaryDirectory(prefix="monoid-link-seal-") as tmp:
        home = Path(tmp) / "home"
        home.mkdir(mode=0o700)
        (Path(tmp) / "key.gpg").write_bytes(key)
        _tar(files, Path(tmp) / "x.tar")
        code, _ = quiet(["gpg", "--no-options", "--homedir", str(home), "--batch", "--no-tty", "--trust-model", "always",
                         "--recipient-file", str(Path(tmp) / "key.gpg"), "--output", str(a.out.resolve()), "--encrypt", str(Path(tmp) / "x.tar")],
                        Path(tmp) / "gpg.log")
        if code or not a.out.is_file() or a.out.stat().st_size == 0:
            fail("encrypting the trial's result failed")
    say(f"sealed {len(files)} files to the trial's key")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="monoid-link command line release")
    sub = parser.add_subparsers(dest="command", required=True)

    def add(name: str, run, *options: tuple[str, dict]) -> None:
        p = sub.add_parser(name)
        p.set_defaults(run=run)
        for flag, how in options:
            p.add_argument(flag, required=how.pop("required", True), **how)

    path = lambda flag, **how: (flag, {"type": Path, **how})  # noqa: E731
    add("check-source", cmd_check_source, path("--source"), ("--version", {}))
    add("build", cmd_build, path("--source"), ("--platform", {"choices": ["linux", "darwin"]}), path("--out"), path("--report"),
        ("--pionc", {"required": False, "default": "pionc"}))
    add("sign", cmd_sign, path("--dir"), path("--report"))
    add("run", cmd_run, path("--dir"), ("--version", {}), path("--report"))
    add("finish", cmd_finish, path("--dir"), path("--report"))
    add("pack", cmd_pack, path("--dir"), path("--report", required=False), path("--out"))
    add("unpack", cmd_unpack, path("--archive"), path("--dir"), path("--report"))
    add("seal", cmd_seal, path("--dir"), path("--report"), path("--out"))
    a = parser.parse_args(argv)
    try:
        a.run(a)
    except (OSError, ValueError, KeyError, struct.error, UnicodeError, tarfile.TarError) as e:
        # Its message may quote a path or a line of the source.
        fail(f"{a.command} stopped: {type(e).__name__}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
