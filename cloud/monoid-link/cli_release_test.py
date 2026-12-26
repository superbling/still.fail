import base64
import contextlib
import hashlib
import http.server
import importlib.util
import io
import os
import platform
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import textwrap
import threading
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
WORKFLOW = HERE.parents[1] / ".github/workflows/release-link-cli.yml"
SPEC = importlib.util.spec_from_file_location("monoid_link_cli_release", HERE / "cli_release.py")
assert SPEC and SPEC.loader
cli = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(cli)

# (a git hook sets these, and the repositories made here would be the caller's)
for name in [n for n in os.environ if n.startswith("GIT_")]:
    del os.environ[name]

KEY = "ephemeral-unit-test-key-not-a-real-secret-5b6a7988"
SECRET = "how_the_private_part_works"


def elf(machine: int = 62, sections: tuple[str, ...] = (".text",), tail: bytes = b"\0GLIBC_2.17\0") -> bytes:
    names = b"\0" + b"".join(s.encode() + b"\0" for s in (*sections, ".shstrtab"))
    at = 64 + len(tail)
    rows = [struct.pack("<IIQQQQIIQQ", names.index(s.encode() + b"\0"), 1, 0, 0, at, len(names), 0, 0, 1, 0) for s in (*sections, ".shstrtab")]
    head = b"\x7fELF\x02\x01\x01" + bytes(9) + struct.pack("<HHIQQQIHHHHHH", 2, machine, 1, 0, 0, at + len(names), 0, 64, 0, 0, 64, len(rows), len(rows) - 1)
    return head + tail + names + b"".join(rows)


def macho(cpu: int = 0x0100000C, minos: int = 14, exports: bytes = bytes(8), signature: bytes = b"",
          symbols: tuple[tuple[bytes, int], ...] = ((b"_abort", 1), (b"__mh_execute_header", 0x0F))) -> bytes:
    names, rows = b"\0", b""
    for name, kind in symbols:
        rows += struct.pack("<IBBHQ", len(names), kind, 0, 0, 0)
        names += name + b"\0"
    at = 32 + 24 + 24 + 16 + 16
    commands = (struct.pack("<IIIIII", 0x32, 24, 1, minos << 16, 0, 0) + struct.pack("<IIIIII", 0x02, 24, at, len(symbols), at + len(rows), len(names))
                + struct.pack("<IIII", 0x80000033, 16, at + len(rows) + len(names), len(exports))
                + struct.pack("<IIII", 0x1D, 16, at + len(rows) + len(names) + len(exports), len(signature)))
    return struct.pack("<IIIIIIII", 0xFEEDFACF, cpu, 0, 2, 4, len(commands), 0, 0) + commands + rows + names + exports + signature


def quietly(run, *args):
    """What `run` printed, and whether it stopped."""
    out = io.StringIO()
    stopped = False
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
        try:
            run(*args)
        except SystemExit as e:
            stopped = e.code != 0
    return out.getvalue(), stopped


class Dir(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="monoid-link-cli-test-")
        self.addCleanup(self._tmp.cleanup)
        self.dir = Path(self._tmp.name)


def pe(machine: int = 0x8664, sym_ptr: int = 0, sym_cnt: int = 0, sections: tuple[str, ...] = (".text",), dbg_type: int | None = None) -> bytes:
    pe_off = 0x40
    opt_sz = 240
    sec_off = pe_off + 24 + opt_sz
    body_off = max(0x200, sec_off + len(sections) * 40)
    dos = bytearray(pe_off)
    dos[:2] = b"MZ"
    struct.pack_into("<I", dos, 0x3C, pe_off)
    coff = b"PE\0\0" + struct.pack("<HHIIIHH", machine, len(sections), 0, sym_ptr, sym_cnt, opt_sz, 0x22)
    opt = bytearray(opt_sz)
    struct.pack_into("<H", opt, 0, 0x020B)
    struct.pack_into("<I", opt, 108, 16)
    extra = bytearray()
    if dbg_type is not None:
        struct.pack_into("<II", opt, 112 + 6 * 8, 0x1000, 28)
        dbg = bytearray(28)
        struct.pack_into("<I", dbg, 12, dbg_type)
        extra.extend(dbg)
    sec_tbl = bytearray()
    for i, name in enumerate(sections):
        rsize = len(extra) if i == 0 and extra else 0
        sec_tbl += struct.pack("<8sIIIIIIHHI", name.encode("ascii")[:8].ljust(8, b"\0"), max(rsize, 1), 0x1000 * (i + 1), rsize, body_off, 0, 0, 0, 0, 0)
    out = bytearray(body_off) + extra
    out[:len(dos)] = dos
    out[pe_off:pe_off + len(coff)] = coff
    out[pe_off + len(coff):pe_off + len(coff) + len(opt)] = opt
    out[sec_off:sec_off + len(sec_tbl)] = sec_tbl
    return bytes(out)


class Format(unittest.TestCase):
    def test_right_ones_pass(self):
        self.assertEqual(cli.check_format("monoid-link-linux-x64", elf()), [])
        self.assertEqual(cli.check_format("monoid-link-linux-arm64", elf(183)), [])
        self.assertEqual(cli.check_format("monoid-link-darwin-arm64", macho()), [])
        self.assertEqual(cli.check_format("monoid-link-darwin-x64", macho(0x01000007)), [])
        self.assertEqual(cli.check_format("monoid-link-windows-x64.exe", pe(dbg_type=16)), [])

    def test_wrong_ones_stop(self):
        for name, data in {
            "monoid-link-linux-arm64": elf(),
            "monoid-link-linux-x64": macho(),
            "monoid-link-darwin-x64": macho(),
            "monoid-link-darwin-arm64": b"#!/bin/sh\n",
            "monoid-link-windows-x64.exe": elf(),
        }.items():
            self.assertEqual(cli.check_format(name, data), ["not the format or processor its name says"], name)
        self.assertEqual(cli.check_format("monoid-link-windows-x64.exe", pe(machine=0xAA64)), ["not the format or processor its name says"])
        self.assertIn("needs a glibc newer than 2.28", cli.check_format("monoid-link-linux-x64", elf(tail=b"\0GLIBC_2.9\0GLIBC_2.34\0")))
        self.assertIn("not built for macOS 14.0 on", cli.check_format("monoid-link-darwin-arm64", macho(minos=15)))
        with mock.patch.object(cli, "MAX_PROGRAM_BYTES", 100):
            self.assertIn("larger than 25 MiB", cli.check_format("monoid-link-linux-x64", elf()))

    def test_symbols_stop(self):
        left = "symbols or debug information left in"
        for section in (".symtab", ".debug_info"):
            self.assertIn(left, cli.check_format("monoid-link-linux-x64", elf(sections=(section,))), section)
        # A local function, and a debug entry.
        for symbol in ((b"_local", 0x0E), (b"main.o", 0x66)):
            self.assertIn(left, cli.check_format("monoid-link-darwin-arm64", macho(symbols=(symbol,))), symbol)
        for bad_pe in (pe(sym_ptr=512, sym_cnt=1), pe(sections=(".text", ".debug_i")), pe(sections=(".text", "/4")), pe(dbg_type=2)):
            self.assertIn(left, cli.check_format("monoid-link-windows-x64.exe", bad_pe))

    def test_exports_stop_and_are_cleared(self):
        # The list of exports keeps the names in pieces, so the text scan does not know them again.
        data = macho(exports=b"\0\1how_the_\0\x0bprivate_part\0")
        self.assertIn("symbols or debug information left in", cli.check_format("monoid-link-darwin-arm64", data))
        cleared = cli.without_exports(data)
        self.assertEqual((len(cleared), cli.check_format("monoid-link-darwin-arm64", cleared)), (len(data), []))
        self.assertNotIn(b"private_part", cleared)


class Scan(unittest.TestCase):
    PATHS = {"cli/src/example.pion", "src/example.pion"}
    PEOPLE = {"Maya Example", "maya"}

    def found(self, text: bytes) -> dict:
        return cli.scan(b"\0\1" + text + b"\0", self.PATHS, {SECRET}, self.PEOPLE, {"/builds/here"})

    def test_each_kind_stops(self):
        for category, text in {
            "local paths": b"/Users/someone/work/x.c",
            "private repositories": b"https://github.com/AFK-surf/monoid-link.git",
            "source paths": b"at src/example.pion:12",
            "source function names": SECRET.encode(),
            "compiler symbols": b"_pion_pkg_0L3_cli_fn_something_else",
            "hosts": b"https://box.corp.internal/x",
            "email addresses": b"lin@example.com",
            "people": b"by MAYA.",
            "keys": b"ghp_" + b"a1" * 18,
        }.items():
            self.assertIn(category, self.found(text), category)
        self.assertIn("keys", self.found(b"-----BEGIN PRIVATE KEY-----"))
        self.assertIn("keys", self.found(b"-----BEGIN CERTIFICATE-----\nMII"))
        self.assertIn("local paths", self.found(b"x/builds/here/y"))

    def test_the_products_own_words_pass(self):
        for text in (b"https://link.monoid.build/api/v1", b"https://github.com/AFK-surf/pion-packages.git", b"mlk1_...", b"usage: monoid-link room join",
                     b"-----", b"mayan", b"text/html", b"-----BEGIN CERTIFICATE-----\x00-----END CERTIFICATE-----"):
            self.assertEqual(self.found(text), {}, text)

    def test_the_log_names_the_kind_and_never_the_find(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "monoid-link-linux-x64"
            path.write_bytes(elf(tail=b"\0" + SECRET.encode() + b"\0lin@example.com\0"))
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                good = cli.check_program(path.name, path, (self.PATHS, {SECRET}, self.PEOPLE), set(), Path(tmp))
            self.assertFalse(good)
            self.assertIn("source function names (1)", out.getvalue())
            self.assertNotIn(SECRET, out.getvalue())
            self.assertNotIn("lin@", out.getvalue())
            self.assertIn(SECRET, (Path(tmp) / f"{path.name}.scan.json").read_text("utf-8"))


class Source(Dir):
    def source(self, version: str = "1.2.3", packages: tuple[str, ...] = ("cbor",)) -> Path:
        (self.dir / "cli/src").mkdir(parents=True)
        (self.dir / "cli/src/example.pion").write_text(f'pub fn {SECRET}() -> Unit {{ () }}\n', "utf-8")
        (self.dir / "cli/pion.toml").write_text('name = "cli"\nversion = "%s"\n' % version, "utf-8")
        (self.dir / "cli/pion.lock").write_text("".join(f'name = "{p}"\n' for p in packages), "utf-8")
        return self.dir

    def check(self, version: str) -> tuple[str, bool]:
        return quietly(cli.main, ["check-source", "--source", str(self.dir), "--version", version])

    def test_version(self):
        self.source()
        self.assertFalse(self.check("1.2.3")[1])
        self.assertTrue(self.check("1.2.4")[1])
        self.assertTrue(self.check("1.2.3; id")[1])

    def test_a_package_whose_licence_was_not_read(self):
        self.source(packages=("cbor", "brand_new"))
        said, stopped = self.check("1.2.3")
        self.assertTrue(stopped)
        self.assertNotIn("brand_new", said)

    def test_a_missing_file_is_not_named(self):
        said, stopped = self.check("1.2.3")
        self.assertTrue(stopped)
        self.assertNotIn(str(self.dir), said)

    def test_a_commit_hook_s_repository_is_left_alone(self):
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        caller, tree = self.dir / "caller", self.dir / "tree"
        run = lambda *a: subprocess.run(["git", *a], check=True, env=env, capture_output=True)  # noqa: E731
        run("init", "-q", str(caller))
        run("-C", str(caller), "-c", "user.name=Lin", "-c", "user.email=lin@example.com", "commit", "-q", "--allow-empty", "-m", "x")
        run("-C", str(caller), "worktree", "add", "-q", "--detach", str(tree))
        config = (caller / ".git/config").read_bytes()
        # (what a hook in a worktree is given: `git init` under it makes the whole repository bare)
        hook = {"GIT_DIR": str(caller / ".git/worktrees/tree"), "GIT_INDEX_FILE": str(caller / ".git/worktrees/tree/index")}
        ran = subprocess.run([sys.executable, __file__, "Source.test_a_compile_error_stays_out_of_the_log"],
                             env=env | hook, capture_output=True, text=True)
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assertEqual((caller / ".git/config").read_bytes(), config)

    def test_a_compile_error_stays_out_of_the_log(self):
        source = self.source()
        git = lambda *a: subprocess.run(["git", "-C", str(source), *a], check=True, capture_output=True)  # noqa: E731
        git("init", "-q")
        git("add", ".")
        git("-c", "user.name=Lin", "-c", "user.email=lin@example.com", "commit", "-qm", "x")
        fake = self.dir / "fake-pionc"
        fake.write_text(f"#!/bin/sh\necho 'error in {SECRET}'\nexit 3\n", "utf-8")
        fake.chmod(0o755)
        here = "darwin" if os.uname().sysname == "Darwin" else "linux"
        said, stopped = quietly(cli.main, ["build", "--source", str(source), "--platform", here, "--out", str(self.dir / "out"),
                                           "--report", str(self.dir / "report"), "--pionc", str(fake)])
        self.assertTrue(stopped)
        self.assertIn("compile failed (exit 3)", said)
        self.assertNotIn(SECRET, said)
        self.assertIn(SECRET, "".join(p.read_text("utf-8") for p in (self.dir / "report").glob("*.build.log")))


class Hand(Dir):
    def programs(self, names=tuple(cli.PROGRAMS)) -> tuple[Path, Path]:
        d, report = self.dir / "in", self.dir / "report"
        d.mkdir()
        report.mkdir()
        for name in names:
            where, _, (fmt, machine) = cli.PROGRAMS[name]
            signed = b"\0build.monoid.link.cli\0http://ocsp.apple.com/ocsp\0"
            data = elf(machine) if fmt == "elf" else pe(machine) if fmt == "pe" else macho(machine, signature=signed)
            (d / name).write_bytes(data)
        (report / "x.build.log").write_text(SECRET, "utf-8")
        cli.keep_words((set(), {SECRET}, set()), report)
        return d, report

    def test_pack_and_unpack(self):
        d, report = self.programs()
        with mock.patch.dict(os.environ, {"MONOID_LINK_BUNDLE_KEY": KEY}):
            said, stopped = quietly(cli.main, ["pack", "--dir", str(d), "--report", str(report), "--out", str(self.dir / "x.gpg")])
            self.assertFalse(stopped, said)
            packed = (self.dir / "x.gpg").read_bytes()
            self.assertNotIn(b"monoid-link-linux-x64", packed)
            self.assertNotIn(SECRET.encode(), packed)
            said, stopped = quietly(cli.main, ["unpack", "--archive", str(self.dir / "x.gpg"), "--dir", str(self.dir / "out"), "--report", str(self.dir / "r2")])
            self.assertFalse(stopped, said)
        for name in cli.PROGRAMS:
            self.assertEqual((self.dir / "out" / name).read_bytes(), (d / name).read_bytes())
            self.assertTrue(os.access(self.dir / "out" / name, os.X_OK))
        self.assertEqual((self.dir / "r2/x.build.log").read_text("utf-8"), SECRET)

    def test_nothing_else_is_packed(self):
        d, report = self.programs()
        (d / "main.pion").write_text(SECRET, "utf-8")
        with mock.patch.dict(os.environ, {"MONOID_LINK_BUNDLE_KEY": KEY}):
            self.assertTrue(quietly(cli.main, ["pack", "--dir", str(d), "--report", str(report), "--out", str(self.dir / "x.gpg")])[1])
        self.assertFalse((self.dir / "x.gpg").exists())

    def test_an_entry_out_of_place_is_refused(self):
        for i, name in enumerate(("../monoid-link-linux-x64", "report/../x", "report/.x", "other")):
            d = self.dir / str(i)
            d.mkdir()
            (d / "f").write_text("x", "utf-8")
            cli._tar([(name, d / "f")], d / "x.tar")
            self.assertTrue(quietly(cli.unpack_tar, d / "x.tar", d, d)[1], name)

    def test_checksums(self):
        d, report = self.programs()
        said, stopped = quietly(cli.main, ["finish", "--dir", str(d), "--report", str(report)])
        self.assertFalse(stopped, said)
        for line in (d / "SHA256SUMS").read_text("utf-8").splitlines():
            digest, name = line.split("  ")
            self.assertEqual(digest, hashlib.sha256((d / name).read_bytes()).hexdigest())
            self.assertIn(line, said)
        self.assertEqual({p.name for p in d.iterdir()}, cli.PACKABLE)

    def test_decrypt_on_windows_helper(self):
        d, report = self.programs()
        win_gpg = self.dir / "win.gpg"
        with mock.patch.dict(os.environ, {"MONOID_LINK_BUNDLE_KEY": KEY, "GNUPGHOME": r"C:\bogus\gnupg"}):
            said, stopped = quietly(cli.main, ["pack", "--dir", str(d), "--report", str(report), "--out", str(win_gpg)])
            self.assertFalse(stopped, said)
            tar_out = self.dir / "win.tar"
            (self.dir / "wout").mkdir()
            (self.dir / "wrep").mkdir()
            with mock.patch.object(cli.subprocess, "run", wraps=subprocess.run) as spy:
                cli.decrypt_on_windows(win_gpg, tar_out, KEY.encode("utf-8"))
            cli.unpack_tar(tar_out, self.dir / "wout", self.dir / "wrep")
        self.assertEqual((self.dir / "wout/monoid-link-windows-x64.exe").read_bytes(), (d / "monoid-link-windows-x64.exe").read_bytes())
        gpg_calls = [c for c in spy.call_args_list if "--decrypt" in c.args[0]]
        self.assertEqual(len(gpg_calls), 1)
        argv = gpg_calls[0].args[0]
        kwargs = gpg_calls[0].kwargs
        self.assertEqual(argv[argv.index("--homedir") + 1], ".")
        self.assertEqual(argv[argv.index("--status-file") + 1], "status.txt")
        self.assertEqual(argv[argv.index("--output") + 1], "out.tar")
        self.assertEqual(argv[argv.index("--decrypt") + 1], "in.gpg")
        self.assertTrue(kwargs.get("cwd"))
        self.assertNotIn("GNUPGHOME", kwargs["env"])
        self.assertNotIn("MONOID_LINK_BUNDLE_KEY", kwargs["env"])
        empty = self.dir / "empty.gpg"
        empty.write_bytes(b"")
        self.assertTrue(quietly(cli.decrypt_on_windows, empty, self.dir / "e.tar", KEY.encode("utf-8"))[1])
        link = self.dir / "link.gpg"
        link.symlink_to(win_gpg)
        self.assertTrue(quietly(cli.decrypt_on_windows, link, self.dir / "l.tar", KEY.encode("utf-8"))[1])

    def test_checksums_need_all_five(self):
        d, report = self.programs(tuple(cli.PROGRAMS)[:4])
        self.assertTrue(quietly(cli.main, ["finish", "--dir", str(d), "--report", str(report)])[1])

    def test_the_files_are_checked_again_as_they_go_out(self):
        d, report = self.programs()
        with (d / "monoid-link-darwin-x64").open("ab") as f:
            f.write(b"\0" + SECRET.encode() + b"\0")
        said, stopped = quietly(cli.main, ["finish", "--dir", str(d), "--report", str(report)])
        self.assertTrue(stopped)
        self.assertIn("monoid-link-darwin-x64: scan stopped at source function names (1)", said)
        self.assertNotIn(SECRET, said)
        self.assertFalse((d / "SHA256SUMS").exists())

    def test_no_check_without_the_words(self):
        d, report = self.programs()
        for gone in (lambda: cli.keep_words((set(), set(), set()), report), (report / cli.WORDS).unlink):
            gone()
            self.assertTrue(quietly(cli.main, ["finish", "--dir", str(d), "--report", str(report)])[1])

    def test_the_mac_programs_are_checked_before_signing(self):
        d, report = self.programs(("monoid-link-darwin-x64", "monoid-link-darwin-arm64"))
        (d / "monoid-link-darwin-arm64").write_bytes(macho(exports=b"\0\1abc\0"))
        with mock.patch.dict(os.environ, {"MAC_SIGN_IDENTITY": "x", "STILLFAIL_SIGNING_KEYCHAIN": "x", "STILLFAIL_NOTARY_PROFILE": "x"}):
            said, stopped = quietly(cli.main, ["sign", "--dir", str(d), "--report", str(report)])
        self.assertTrue(stopped)
        self.assertIn("(before-signing)", said)

    def test_the_program_of_this_machine_is_started(self):
        name = next((n for n in cli.PROGRAMS if cli.runs_here(n)), None)
        if not name:
            self.skipTest("no program for this machine")
        d, report = self.programs()
        strict = (
            '[ "$1" = --version ] && echo cli 1.2.3 && exit\n'
            'seen_room=0\n'
            'for arg in "$@"; do\n'
            '  case "$arg" in\n'
            '    room) seen_room=1 ;;\n'
            '    --server|--server=*|--home|--home=*|--profile|--profile=*)\n'
            '      [ "$seen_room" = 1 ] && echo "error: flag after room" && exit 2 ;;\n'
            '  esac\n'
            'done\n'
            '[ "$*" = "--server https://monoid.link room join --name check" ] || { echo "error: unexpected args"; exit 2; }\n'
            'echo "error [invalid_token]"; exit 2'
        )
        for script, good in ((strict, True),
                             ("[ $1 = --version ] && echo cli 1.2.30 && exit; echo 'error [invalid_token]'; exit 2", False),
                             ("[ $1 = --version ] && echo cli 1.2.3 && exit; exit 0", False),
                             ("kill -9 $$", False)):
            (d / name).write_text(f"#!/bin/sh\n{script}\n", "utf-8")
            (d / name).chmod(0o755)
            said, stopped = quietly(cli.main, ["run", "--dir", str(d), "--version", "1.2.3", "--report", str(report)])
            self.assertEqual(stopped, not good, said)
        (d / name).write_text(f"#!/bin/sh\n{strict}\n", "utf-8")
        (d / name).chmod(0o755)
        old = subprocess.run([str(d / name), "room", "join", "--server", "https://monoid.link", "--name", "check"],
                             input=b"mlk1_AAAA\n", capture_output=True)
        self.assertNotEqual(old.returncode, 0)
        self.assertNotIn(b"invalid_token", old.stdout + old.stderr)

    def test_a_trial_opens_only_with_its_own_key(self):
        d, report = self.programs()
        # (short, as gpg-agent's socket is in it)
        home = Path(tempfile.mkdtemp(prefix="mlk", dir="/tmp"))
        self.addCleanup(shutil.rmtree, home, True)
        gpg = ["gpg", "--homedir", str(home), "--batch", "--no-tty"]
        self.addCleanup(subprocess.run, ["gpgconf", "--homedir", str(home), "--kill", "all"], capture_output=True)
        subprocess.run([*gpg, "--passphrase", "", "--quick-gen-key", "trial", "default", "default", "1d"], check=True, capture_output=True)
        public = subprocess.run([*gpg, "--export", "trial"], check=True, capture_output=True).stdout
        secret = subprocess.run([*gpg, "--passphrase", "", "--pinentry-mode", "loopback", "--export-secret-keys", "trial"], check=True, capture_output=True).stdout
        sealed = self.dir / "trial.gpg"
        with mock.patch.dict(os.environ, {"TRIAL_KEY": base64.b64encode(secret).decode()}):
            self.assertTrue(quietly(cli.main, ["seal", "--dir", str(d), "--report", str(report), "--out", str(sealed)])[1])
        with mock.patch.dict(os.environ, {"TRIAL_KEY": base64.b64encode(public).decode()}):
            said, stopped = quietly(cli.main, ["seal", "--dir", str(d), "--report", str(report), "--out", str(sealed)])
        self.assertFalse(stopped, said)
        self.assertNotIn(SECRET.encode(), sealed.read_bytes())
        opened = subprocess.run([*gpg, "--passphrase", "", "--decrypt", str(sealed)], check=True, capture_output=True).stdout
        self.assertIn(SECRET.encode(), opened)

    def test_other_trial_keys(self):
        for text in ("", "not base64!", base64.b64encode(b"-----BEGIN PGP").decode()):
            self.assertTrue(quietly(cli.trial_key, text)[1], text)


class Signature(unittest.TestCase):
    SAID = ("Identifier=build.monoid.link.cli\nCodeDirectory v=20500 size=3350 flags=0x10000(runtime) hashes=99+2 location=embedded\n"
            "Authority=Developer ID Application\nTimestamp=Dec 24, 2026 at 21:00:00\nTeamIdentifier=D9AAN3VJK8\n")

    def test_only_ours(self):
        self.assertTrue(cli.signed_as_ours(self.SAID))
        for old, new in (("D9AAN3VJK8", "not set"), ("(runtime)", "(none)"), ("Timestamp=", "Signed Time="), ("link.cli", "app")):
            self.assertFalse(cli.signed_as_ours(self.SAID.replace(old, new)), new)

    def test_no_signing_outside_the_keychain(self):
        with mock.patch.dict(os.environ, {"MAC_SIGN_IDENTITY": "", "STILLFAIL_SIGNING_KEYCHAIN": "", "STILLFAIL_NOTARY_PROFILE": ""}):
            self.assertTrue(quietly(cli.main, ["sign", "--dir", "x", "--report", "y"])[1])


class Workflow(unittest.TestCase):
    """What the head of release-link-cli.yml promises."""

    def setUp(self):
        text = WORKFLOW.read_text("utf-8")
        self.head, _, jobs = text.partition("\njobs:\n")
        parts = re.split(r"^  ([\w-]+):\n", jobs, flags=re.M)
        self.jobs = dict(zip(parts[1::2], parts[2::2]))

    def test_jobs(self):
        self.assertEqual(set(self.jobs), {"build", "linux-arm64", "windows-x64", "sign", "darwin-x64", "trial", "release"})
        self.assertNotIn("actions/cache", "".join(self.jobs.values()))
        for name, job in self.jobs.items():
            self.assertIn("github.ref == 'refs/heads/main'", job, name)

    def test_who_holds_which_secret(self):
        holds = {name: set(re.findall(r"secrets\.(\w+)", job)) for name, job in self.jobs.items()}
        self.assertEqual(holds, {
            "build": {"MONOID_LINK_DEPLOY_KEY", "MONOID_LINK_BUNDLE_KEY"},
            "linux-arm64": {"MONOID_LINK_BUNDLE_KEY"},
            "windows-x64": {"MONOID_LINK_BUNDLE_KEY"},
            "sign": {"MONOID_LINK_BUNDLE_KEY", "MACOS_DEVELOPER_ID_KEYCHAIN_B64_1", "MACOS_DEVELOPER_ID_KEYCHAIN_B64_2", "KEYCHAIN_PASSWORD_AFK"},
            "darwin-x64": {"MONOID_LINK_BUNDLE_KEY"},
            "trial": {"MONOID_LINK_BUNDLE_KEY"},
            "release": {"MONOID_LINK_BUNDLE_KEY"},
        })
        self.assertEqual([n for n, job in self.jobs.items() if "environment: production" in job], ["sign"])
        self.assertEqual([n for n, job in self.jobs.items() if "repository: AFK-surf/monoid-link" in job], ["build"])

    def test_no_branch_of_the_source_is_named_in_the_log(self):
        # Depth 0 fetches every branch, and git says the name of each. A depth fetches the ref alone: this one, all of it.
        for name in ("deploy-link", "pitr-drill-link", "release-link-cli"):
            text = WORKFLOW.with_name(f"{name}.yml").read_text("utf-8")
            steps = re.findall(r"^ {10}repository: AFK-surf/monoid-link\n(?: {10}.*\n)*", text, re.M)
            self.assertEqual(len(steps), 1, name)
            self.assertIn(" ref: refs/heads/main\n", steps[0], name)
            self.assertIn(" fetch-depth: 2147483647\n", steps[0], name)

    def test_every_program_is_started_before_it_goes_out(self):
        machines = {n: re.search(r"runs-on: (.*)", self.jobs[n])[1] for n in ("linux-arm64", "windows-x64", "darwin-x64")}
        self.assertEqual(machines, {"linux-arm64": "ubuntu-24.04-arm", "windows-x64": "windows-latest", "darwin-x64": "macos-26-intel"})
        for name in machines:
            self.assertIn("cli_release.py run ", self.jobs[name], name)
        for name in ("trial", "release"):
            self.assertIn("needs: [build, linux-arm64, windows-x64, sign, darwin-x64]\n", self.jobs[name], name)

    def test_a_trial_releases_nothing(self):
        self.assertIn("contents: read", self.head)
        self.assertRegex(self.head, r"trial:\n(?: {8}.*\n)*? {8}default: true\n")
        for name, job in self.jobs.items():
            self.assertEqual("contents: write" in job or "gh release" in job, name == "release", name)
        self.assertIn("&& !inputs.trial\n", self.jobs["release"])
        self.assertIn("--prerelease --latest=false", self.jobs["release"])

    def test_only_ciphertext_is_uploaded(self):
        uploads = re.findall(r"upload-artifact@v7\n(?: {8}.*\n)*? {10}path: (.*)\n(?: {10}(.*)\n)", "".join(self.jobs.values()))
        self.assertEqual(len(uploads), 3)
        for path, next_line in uploads:
            self.assertTrue(path.endswith(".tar.gpg"), path)
            self.assertEqual(next_line, "retention-days: 1")

    def test_inputs_reach_shells_only_as_variables(self):
        for name, job in self.jobs.items():
            for script in re.findall(r"^ {8}run: (.*\n(?: {10}.*\n|\n)*)", job, re.M):
                self.assertNotRegex(script, r"\$\{\{ *(?:github|inputs|secrets)", name)

    def test_release_notes_install_script(self):
        text = WORKFLOW.read_text("utf-8")
        self.assertNotIn("not from the GitHub release", text)
        m = re.search(r"cat <<'NOTES_EOF' > \"\$notes\.tmpl\"\n(.*?)\n {10}NOTES_EOF\n", text, re.S)
        self.assertIsNotNone(m, "NOTES_EOF template missing")
        notes = textwrap.dedent(m.group(1)).replace("__VERSION__", "0.1.1").replace("__TAG__", "monoid-link-cli-v0.1.1")
        self.assertIn("monoid-link-windows-x64.exe", notes)
        self.assertIn("not code-signed yet", notes)
        self.assertIn('"$DEST/$OUT"', notes)
        self.assertIn("UTF8Encoding", notes)
        self.assertIn("--server https://link.monoid.build room join", notes)
        self.assertIn("room send <number> -", notes)
        ps_blocks = re.findall(r"```powershell\n(.*?)```", notes, re.S)
        self.assertEqual(len(ps_blocks), 2)
        self.assertNotIn("Get-FileHash", ps_blocks[0])
        self.assertIn("[System.Security.Cryptography.SHA256]::Create()", ps_blocks[0])
        blocks = re.findall(r"```sh\n(.*?)```", notes, re.S)
        self.assertEqual(len(blocks), 1, "install instructions must be a single self-contained sh block")
        script_tmpl = blocks[0]
        os_name = platform.system()
        arch = platform.machine()
        asset = {
            ("Darwin", "arm64"): "monoid-link-darwin-arm64",
            ("Darwin", "x86_64"): "monoid-link-darwin-x64",
            ("Linux", "aarch64"): "monoid-link-linux-arm64",
            ("Linux", "arm64"): "monoid-link-linux-arm64",
            ("Linux", "x86_64"): "monoid-link-linux-x64",
            ("Linux", "amd64"): "monoid-link-linux-x64",
        }[(os_name, arch)]
        payload = b"#!/bin/sh\necho monoid-link 0.1.1\n"
        good_sum = hashlib.sha256(payload).hexdigest()
        bad_sum = "0" * 64

        with tempfile.TemporaryDirectory() as tmp:
            srv_dir = Path(tmp) / "assets"
            srv_dir.mkdir()
            (srv_dir / asset).write_bytes(payload)

            class Handler(http.server.SimpleHTTPRequestHandler):
                def __init__(self, *args, **kwargs):
                    super().__init__(*args, directory=str(srv_dir), **kwargs)

                def log_message(self, format, *args):
                    pass

            httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
            port = httpd.server_address[1]
            t = threading.Thread(target=httpd.serve_forever, daemon=True)
            t.start()
            try:
                base_url = f"http://127.0.0.1:{port}"
                script = script_tmpl.replace(
                    'BASE="https://github.com/AFK-surf/monoid/releases/download/monoid-link-cli-v0.1.1"',
                    f'BASE="{base_url}"',
                )
                self.assertIn(f'BASE="{base_url}"', script)

                # 1. Valid checksum installs and prints version using full path.
                (srv_dir / "SHA256SUMS").write_text(f"{good_sum}  {asset}\n", encoding="utf-8")
                home_ok = Path(tmp) / "home-ok"
                home_ok.mkdir()
                cwd_ok = Path(tmp) / "cwd-ok"
                cwd_ok.mkdir()
                r_ok = subprocess.run(
                    ["sh", "-eu"],
                    input=script,
                    text=True,
                    capture_output=True,
                    cwd=cwd_ok,
                    env={"PATH": os.environ["PATH"], "HOME": str(home_ok)},
                )
                self.assertEqual(r_ok.returncode, 0, r_ok.stdout + r_ok.stderr)
                self.assertIn("monoid-link 0.1.1", r_ok.stdout)
                installed = home_ok / ".local" / "bin" / "monoid-link"
                self.assertTrue(installed.is_file() and os.access(installed, os.X_OK))

                # 1b. Git Bash uname simulation installs monoid-link.exe.
                win_payload = b"#!/bin/sh\necho monoid-link 0.1.1\n"
                win_sum = hashlib.sha256(win_payload).hexdigest()
                (srv_dir / "monoid-link-windows-x64.exe").write_bytes(win_payload)
                (srv_dir / "SHA256SUMS").write_text(f"{win_sum}  monoid-link-windows-x64.exe\n", encoding="utf-8")
                fake_bin = Path(tmp) / "fake-bin"
                fake_bin.mkdir()
                fake_uname = fake_bin / "uname"
                fake_uname.write_text("#!/bin/sh\n[ \"$1\" = -s ] && echo MINGW64_NT-10.0-20348 || echo x86_64\n", encoding="utf-8")
                fake_uname.chmod(0o755)
                home_win = Path(tmp) / "home-win"
                home_win.mkdir()
                r_win = subprocess.run(
                    ["sh", "-eu"],
                    input=script,
                    text=True,
                    capture_output=True,
                    cwd=cwd_ok,
                    env={"PATH": f"{fake_bin}:{os.environ['PATH']}", "HOME": str(home_win)},
                )
                self.assertEqual(r_win.returncode, 0, r_win.stdout + r_win.stderr)
                self.assertIn("monoid-link 0.1.1", r_win.stdout)
                self.assertTrue((home_win / ".local" / "bin" / "monoid-link.exe").is_file())

                # 2. Mismatched checksum exits non-zero and installs nothing.
                (srv_dir / "SHA256SUMS").write_text(f"{bad_sum}  {asset}\n", encoding="utf-8")
                home_bad = Path(tmp) / "home-bad"
                home_bad.mkdir()
                r_bad = subprocess.run(
                    ["sh", "-eu"],
                    input=script,
                    text=True,
                    capture_output=True,
                    cwd=cwd_ok,
                    env={"PATH": os.environ["PATH"], "HOME": str(home_bad)},
                )
                self.assertNotEqual(r_bad.returncode, 0)
                self.assertFalse((home_bad / ".local" / "bin" / "monoid-link").exists())

                # 3. Missing entry in SHA256SUMS exits non-zero and installs nothing.
                (srv_dir / "SHA256SUMS").write_text(f"{good_sum}  monoid-link-other\n", encoding="utf-8")
                home_miss = Path(tmp) / "home-miss"
                home_miss.mkdir()
                r_miss = subprocess.run(
                    ["sh", "-eu"],
                    input=script,
                    text=True,
                    capture_output=True,
                    cwd=cwd_ok,
                    env={"PATH": os.environ["PATH"], "HOME": str(home_miss)},
                )
                self.assertNotEqual(r_miss.returncode, 0)
                self.assertFalse((home_miss / ".local" / "bin" / "monoid-link").exists())
            finally:
                httpd.shutdown()
                httpd.server_close()


if __name__ == "__main__":
    unittest.main()
