#!/usr/bin/env python3
"""Tests of pion_git_checkouts.sh over git repositories made here, and of how pion-ui.yml's Windows jobs use it.

  python3 pion/app/scripts/test_pion_git_checkouts.py
"""

from __future__ import annotations

from contextlib import redirect_stdout
import io
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import win_git_cache as cache

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
# (a git hook runs this with the repository's own GIT_DIR and GIT_INDEX_FILE set: every inherited GIT_* goes, or the
# repositories made here would commit into the caller's)
GIT_ENV = {
    **{k: v for k, v in os.environ.items() if not k.startswith("GIT_")},
    "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com",
    "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com",
    "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1",
}


def git(*args: str, cwd: Path | None = None) -> str:
    return subprocess.run(["git", *args], cwd=cwd, env=GIT_ENV, check=True, capture_output=True, text=True).stdout


def make_repo(root: Path, name: str, commits: list[dict[str, str]]) -> tuple[str, list[str]]:
    """A bare repository `<name>.git` with one commit a files map; its URL and the commits' revs."""
    work = root / f"{name}-work"
    work.mkdir()
    git("init", "-q", "-b", "main", cwd=work)
    revs = []
    for files in commits:
        for rel, text in files.items():
            p = work / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(text, encoding="utf-8")
        git("add", "-A", cwd=work)
        git("commit", "-q", "-m", "c", cwd=work)
        revs.append(git("rev-parse", "HEAD", cwd=work).strip())
    bare = root / f"{name}.git"
    git("clone", "-q", "--bare", str(work), str(bare))
    return str(bare), revs


def lock(path: Path, entries: list[tuple[str, str, str]]) -> Path:
    body = "# pion.lock\nversion = 1\n"
    for url, rev, subdir in entries:
        body += f'\n[[package]]\nname = "x"\ngit = "{url}"\nref = "rev:{rev}"\nrev = "{rev}"\nsubdir = "{subdir}"\n'
    path.write_text(body, encoding="utf-8")
    return path


def files(d: Path) -> set[str]:
    return {p.relative_to(d).as_posix() for p in d.rglob("*") if p.is_file()}


class CheckoutsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        repos = tempfile.TemporaryDirectory()
        cls.addClassCleanup(repos.cleanup)
        root = Path(repos.name)
        # invar-like: two revs, the second with a WebView2 fetcher that leaves a mark beside it.
        cls.invar_repo, cls.irevs = make_repo(root, "invar", [
            {"packages/ui/pion.toml": "[package]\n", "packages/host/native/h.c": "", "web/app.js": ""},
            {"packages/host/tools/fetch-webview2.sh": 'touch "$(dirname "$0")/fetched"\n'},
        ])
        cls.pp_repo, cls.prevs = make_repo(root, "pion-packages", [{"packages/a/pion.toml": "[package]\n"}])

    def setUp(self) -> None:
        self.td = tempfile.TemporaryDirectory()
        self.root = Path(self.td.name)
        # Each test can remove or change its repositories without affecting the next.
        self.invar = shutil.copytree(self.invar_repo, str(self.root / "invar.git"))
        self.pp = shutil.copytree(self.pp_repo, str(self.root / "pion-packages.git"))
        self.app = lock(self.root / "app.lock", [(self.invar, self.irevs[1], "packages/host"),
                                                 (self.pp, self.prevs[0], "packages/a")])
        self.ui = lock(self.root / "ui.lock", [(self.invar, self.irevs[0], "packages/ui")])
        self.git_root = self.root / "cache" / "git"

    def tearDown(self) -> None:
        self.td.cleanup()

    def run_script(self, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(["bash", str(HERE / "pion_git_checkouts.sh"), *args], env=GIT_ENV, capture_output=True,
                              text=True)

    def test_named_repos_whole_and_nothing_else(self) -> None:
        r = self.run_script("--repo", self.invar, "--webview2", str(self.app), str(self.git_root),
                            str(self.root / "mirrors"), str(self.app), str(self.ui))
        self.assertEqual(r.returncode, 0, r.stderr)
        co = self.git_root / "checkouts"
        self.assertEqual(sorted(p.name for p in co.iterdir()), sorted(self.irevs))
        self.assertEqual(files(co / self.irevs[0]), {"packages/ui/pion.toml", "packages/host/native/h.c", "web/app.js"})
        self.assertEqual(files(co / self.irevs[1]), {"packages/ui/pion.toml", "packages/host/native/h.c", "web/app.js",
                                                     "packages/host/tools/fetch-webview2.sh",
                                                     "packages/host/tools/fetched"})
        self.assertFalse((co / self.irevs[0] / ".git").exists())
        self.assertFalse((self.git_root / "sparse").exists())

    def test_webview2_only_for_its_lock(self) -> None:
        r = self.run_script("--repo", self.invar, "--webview2", str(self.ui), str(self.git_root),
                            str(self.root / "mirrors"), str(self.app), str(self.ui))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse((self.git_root / "checkouts" / self.irevs[1] / "packages/host/tools/fetched").exists())

    def test_existing_checkout_skipped_without_nesting_and_webview2_runs(self) -> None:
        # First run populates both revs.
        r1 = self.run_script("--repo", self.invar, str(self.git_root),
                             str(self.root / "mirrors1"), str(self.app), str(self.ui))
        self.assertEqual(r1.returncode, 0, r1.stderr)
        co = self.git_root / "checkouts"
        # Remove one rev to simulate a restore-keys fallback that has only the older rev cached.
        subprocess.run(["rm", "-rf", str(co / self.irevs[1])], check=True)
        (co / self.irevs[0] / "sentinel").write_text("keep", encoding="utf-8")
        r2 = self.run_script("--repo", self.invar, "--webview2", str(self.app), str(self.git_root),
                             str(self.root / "mirrors2"), str(self.app), str(self.ui))
        self.assertEqual(r2.returncode, 0, r2.stderr)
        # Existing rev was skipped (sentinel preserved, no nested .tmp directory); missing rev checked out + webview2 run.
        self.assertTrue((co / self.irevs[0] / "sentinel").is_file())
        self.assertFalse((co / self.irevs[0] / f"{self.irevs[0]}.tmp").exists())
        self.assertTrue((co / self.irevs[1] / "packages/host/tools/fetched").is_file())
        # When all revs already exist, git clone is skipped entirely (works even if bare repo is gone) and webview2 still runs.
        (co / self.irevs[1] / "packages/host/tools/fetched").unlink()
        subprocess.run(["rm", "-rf", self.invar], check=True)
        r3 = self.run_script("--repo", self.invar, "--webview2", str(self.app), str(self.git_root),
                             str(self.root / "mirrors3"), str(self.app), str(self.ui))
        self.assertEqual(r3.returncode, 0, r3.stderr)
        self.assertTrue((co / self.irevs[1] / "packages/host/tools/fetched").is_file())

    def test_failures_fail_it(self) -> None:
        bad = lock(self.root / "bad.lock", [(self.invar, "f" * 40, "packages/ui")])
        r = self.run_script("--repo", self.invar, str(self.git_root), str(self.root / "m1"), str(bad))
        self.assertNotEqual(r.returncode, 0)
        r = self.run_script("--repo", str(self.root / "gone.git"), str(self.git_root), str(self.root / "m2"),
                            str(self.app))
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("locked at no rev", r.stderr)
        r = self.run_script(str(self.git_root), str(self.root / "m3"), str(self.app))
        self.assertEqual(r.returncode, 64)

    def test_shallow_fetch_and_rejected_sha_fallback(self) -> None:
        wrapper = self.root / "git"
        wrapper.write_text("""#!/bin/sh
echo "$*" >> "$TRACE"
case " $* " in
  *" --depth 1 "*) if [ "$REJECT" = 1 ]; then exit 128; fi ;;
esac
exec "$REAL_GIT" "$@"
""")
        wrapper.chmod(0o755)
        for reject in ("0", "1"):
            trace = self.root / ("trace" + reject)
            stage = self.root / ("stage with spaces " + reject)
            env = dict(GIT_ENV, REAL_GIT=shutil.which("git"), TRACE=str(trace), REJECT=reject,
                       PATH=str(self.root) + os.pathsep + GIT_ENV["PATH"])
            with patch.dict(GIT_ENV, env):
                result = self.run_script("--repo", self.invar, str(stage), str(self.root / "mirrors"),
                                         str(self.app), str(self.ui))
            self.assertEqual(result.returncode, 0, result.stderr)
            commands = trace.read_text().splitlines()
            self.assertEqual(sum("clone -q --bare" in cmd for cmd in commands), 2 * int(reject))
            for rev in self.irevs:
                self.assertTrue(any("--depth 1" in cmd and cmd.endswith(rev) for cmd in commands))
                self.assertTrue((stage / "checkouts" / rev / "web/app.js").is_file())
                self.assertFalse((stage / "checkouts" / rev / ".git").exists())

    def test_failed_sdk_and_invalid_rev(self) -> None:
        repo, (rev,) = make_repo(self.root, "bad-sdk", [{"packages/host/tools/fetch-webview2.sh": "exit 9"}])
        for pin in (rev, rev[:10], "../outside"):
            bad = lock(self.root / "bad.lock", [(repo, pin, "packages/host")])
            result = self.run_script("--repo", repo, "--webview2", str(bad), str(self.git_root),
                                     str(self.root / "mirrors"), str(bad))
            self.assertNotEqual(result.returncode, 0)

    def test_worker_converts_drive_letter_before_setting_path(self) -> None:
        with patch.object(cache.subprocess, "Popen") as spawn, patch.object(cache, "created", return_value=5):
            spawn.return_value.pid = 47
            spawn.return_value._handle = 9
            cache.start(self.root, "bash")
            command = spawn.call_args.args[0]
        (self.root / ".github").mkdir()
        shutil.copy(ROOT / ".github/ensure-win-unzip.sh", self.root / ".github")
        scripts = self.root / "pion/app/scripts"
        scripts.mkdir(parents=True)
        (scripts / "pion_git_checkouts.sh").write_text(
            'test "$(command -v unzip)" = "$POSIX_TEMP/invar-shim/unzip"\n')
        posix = self.root / "temp with spaces"
        posix.mkdir()
        win = r"D:\a\_temp"
        (self.root / win).mkdir()
        cygpath = self.root / "cygpath"
        cygpath.write_text('#!/bin/sh\n[ "$1" = -u ] && [ "$2" = "$RUNNER_TEMP" ] && echo "$POSIX_TEMP"\n')
        cygpath.chmod(0o755)
        env = dict(GIT_ENV, RUNNER_TEMP=win, POSIX_TEMP=str(posix), ENSURE_WIN_UNZIP_FORCE="1",
                   PATH=str(self.root) + os.pathsep + GIT_ENV["PATH"])
        result = subprocess.run(command, cwd=self.root, env=env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.root / win / "invar.ok").is_file())

    def test_join_requires_success_even_after_process_exit(self) -> None:
        api = Mock()
        with patch.object(cache, "created", return_value=5):
            cache.note_pid(self.root, "invar", Mock(pid=47, _handle=9))
        (self.root / "invar.log").write_text("worker log")
        flushed = ""

        class Out(io.StringIO):
            def flush(self) -> None:
                nonlocal flushed
                flushed = self.getvalue()

        waited_with = []
        api.WaitForSingleObject.side_effect = lambda *_: waited_with.append(flushed)
        with patch.dict(sys.modules, {"_winapi": api}), patch.object(cache, "created", return_value=5) as created, \
                redirect_stdout(Out()) as out:
            with self.assertRaises(SystemExit):
                cache.join(self.root)
            # A job cut in the wait has said what it waits for.
            self.assertEqual(waited_with, ["Waiting for Invar checkout or SDK preparation: process 47, "
                                           "success marker not there yet\n"])
            self.assertNotIn("another one now", out.getvalue())
            api.WaitForSingleObject.assert_called_once_with(api.OpenProcess.return_value, api.INFINITE)
            api.CloseHandle.assert_called_once_with(api.OpenProcess.return_value)

            def exited(told: int) -> None:
                out.seek(0)
                out.truncate()
                (self.root / "invar.ok").unlink(missing_ok=True)
                with self.assertRaises(SystemExit):
                    cache.join(self.root)
                (self.root / "invar.ok").touch()
                cache.join(self.root)
                api.WaitForSingleObject.assert_called_once()
                self.assertEqual(out.getvalue().count("has exited, and process 47 is another one now\n"), told)
                self.assertEqual(out.getvalue().count("success marker there\n"), 1)

            # The worker exited, and its ID is another process's now: that one is not waited for.
            created.return_value = 6
            exited(2)
            self.assertEqual(api.CloseHandle.call_count, 3)
            created.return_value = 5
            for code, told in ((87, 0), (5, 2)):
                api.OpenProcess.side_effect = OSError()
                api.OpenProcess.side_effect.winerror = code
                exited(told)
            api.OpenProcess.side_effect.winerror = 6
            with self.assertRaises(OSError):
                cache.join(self.root)

    def test_keys_and_publication(self) -> None:
        with patch.object(cache, "INVAR", self.invar):
            locks = (self.app, self.ui)

            def keys():
                buf = io.StringIO()
                with redirect_stdout(buf):
                    cache.keys(locks)
                return dict(line.split("=") for line in buf.getvalue().splitlines())

            original = keys()
            lock(self.ui, [(self.invar, self.irevs[1], "packages/ui")])
            self.assertNotEqual(keys()["invar"], original["invar"])
            self.assertEqual(keys()["deps"], original["deps"])
            lock(self.ui, [(self.invar, self.irevs[0], "packages/ui"), (self.pp, self.prevs[0], "packages/b")])
            self.assertEqual(keys()["invar"], original["invar"])
            self.assertNotEqual(keys()["deps"], original["deps"])

            root = self.git_root.parent
            stage = root / "win-invar"
            result = self.run_script("--repo", self.invar, "--webview2", str(self.app), str(stage),
                                     str(self.root / "mirror"), *map(str, locks))
            self.assertEqual(result.returncode, 0, result.stderr)
            live = self.git_root / "checkouts"
            other = self.git_root / "sparse" / self.prevs[0]
            other.mkdir(parents=True)
            co = stage / "checkouts"
            marker = self.irevs[1] + ".ro"
            (co / marker).touch()
            sdk = co / self.irevs[1] / "packages/host/native/webview2/v/build/native"
            for path in ["include/WebView2.h", "x64/WebView2LoaderStatic.lib", "arm64/WebView2LoaderStatic.lib"]:
                with self.assertRaises(ValueError):
                    cache.move(root, False, locks)
                self.assertFalse(any(live.iterdir()))
                (sdk / path).parent.mkdir(parents=True, exist_ok=True)
                (sdk / path).touch()
            conflict = live / self.irevs[0]
            conflict.mkdir()
            with self.assertRaises(FileExistsError):
                cache.move(root, False, locks)
            conflict.rmdir()
            for split in (False, True, False):
                cache.move(root, split, locks)
                src, dst = (live, co) if split else (co, live)
                self.assertFalse(any(src.iterdir()))
                self.assertEqual({p.name for p in dst.iterdir()}, {*self.irevs, marker})
                self.assertTrue(other.is_dir())

    def test_archive_pack_unpack_and_fail_closed(self) -> None:
        with patch.object(cache, "INVAR", self.invar):
            locks = (self.app, self.ui)
            root = self.git_root.parent
            stage = root / "win-invar"
            result = self.run_script("--repo", self.invar, "--webview2", str(self.app), str(stage),
                                     str(self.root / "mirror"), *map(str, locks))
            self.assertEqual(result.returncode, 0, result.stderr)
            co = stage / "checkouts"
            marker = self.irevs[1] + ".ro"
            (co / marker).touch()
            sdk = co / self.irevs[1] / "packages/host/native/webview2/v/build/native"
            for rel in ("include/WebView2.h", "x64/WebView2LoaderStatic.lib", "arm64/WebView2LoaderStatic.lib"):
                (sdk / rel).parent.mkdir(parents=True, exist_ok=True)
                (sdk / rel).touch()
            dep_dir = self.git_root / "sparse" / self.prevs[0]
            dep_dir.mkdir(parents=True)
            (dep_dir / "pion.toml").write_text("[package]\n", encoding="utf-8")

            # deps archive must fail closed if an invar rev or stray cache archive sits inside git/
            leaked = self.git_root / "checkouts" / self.irevs[0]
            leaked.mkdir(parents=True)
            with self.assertRaises(ValueError):
                cache.pack_one(root, "deps", locks)
            shutil.rmtree(leaked)
            stray = self.git_root / "win-deps.tar"
            stray.touch()
            with self.assertRaises(ValueError):
                cache.pack_one(root, "deps", locks)
            stray.unlink()

            # Pack both archives in parallel, wipe extracted dirs, plant read-only files, then unpack in parallel.
            with redirect_stdout(io.StringIO()):
                cache.run_archives(root, "pack", ["invar", "deps"], locks)
            invar_tar = root / "win-invar.tar"
            deps_tar = root / "win-deps.tar"
            self.assertTrue(invar_tar.is_file() and invar_tar.stat().st_size > 0)
            self.assertTrue(deps_tar.is_file() and deps_tar.stat().st_size > 0)
            shutil.rmtree(stage)
            shutil.rmtree(self.git_root)

            # Existing read-only files/dirs must be replaced cleanly without PermissionError.
            ro_dir = self.git_root / "stale"
            ro_dir.mkdir(parents=True)
            ro_file = ro_dir / "locked"
            ro_file.write_text("old", encoding="utf-8")
            ro_file.chmod(0o444)
            ro_dir.chmod(0o555)
            with redirect_stdout(io.StringIO()):
                cache.run_archives(root, "unpack", ["invar", "deps"], locks)
            self.assertFalse(invar_tar.exists())
            self.assertFalse(deps_tar.exists())
            self.assertFalse(ro_dir.exists())
            self.assertTrue((co / marker).is_file())
            self.assertTrue((self.git_root / "sparse" / self.prevs[0] / "pion.toml").is_file())

            # publish moves invar into git/checkouts and cleans any remaining .tar files.
            invar_tar.touch()
            cache.move(root, False, locks)
            self.assertFalse(invar_tar.exists())
            self.assertTrue((self.git_root / "checkouts" / self.irevs[1]).is_dir())

            # Prefix fallback deps archive with an older rev is accepted.
            old_root = self.root / "old-cache"
            old_dep = old_root / "git" / "sparse" / ("0" * 40)
            old_dep.mkdir(parents=True)
            (old_dep / "old.txt").write_text("old", encoding="utf-8")
            with redirect_stdout(io.StringIO()):
                cache.pack_one(old_root, "deps", locks)
            shutil.rmtree(old_root / "git")
            with redirect_stdout(io.StringIO()):
                cache.unpack_one(old_root, "deps", locks)
            self.assertTrue((old_root / "git" / "sparse" / ("0" * 40) / "old.txt").is_file())

            # Missing, empty, and corrupt archives fail closed.
            bad_root = self.root / "bad-cache"
            bad_root.mkdir()
            with self.assertRaises(ValueError):
                cache.unpack_one(bad_root, "invar", locks)
            (bad_root / "win-invar.tar").write_bytes(b"")
            with self.assertRaises(ValueError):
                cache.unpack_one(bad_root, "invar", locks)
            (bad_root / "win-invar.tar").write_bytes(b"not a tar archive")
            with self.assertRaises(ValueError):
                cache.unpack_one(bad_root, "invar", locks)
            # Invar archive missing WebView2 SDK fails closed and does not clobber destination.
            (bad_root / "win-invar" / "checkouts" / self.irevs[0]).mkdir(parents=True)
            (bad_root / "win-invar" / "checkouts" / self.irevs[1]).mkdir(parents=True)
            with self.assertRaises(ValueError):
                cache.pack_one(bad_root, "invar", locks)
            subprocess.run([cache.tar_bin(), "-cf", str(bad_root / "win-invar.tar"),
                            "-C", str(bad_root / "win-invar"), "."], check=True)
            shutil.rmtree(bad_root / "win-invar")
            with self.assertRaises(ValueError):
                cache.unpack_one(bad_root, "invar", locks)
            self.assertFalse((bad_root / "win-invar").exists())

    def test_unpack_start_and_join(self) -> None:
        with patch.object(cache.subprocess, "Popen") as spawn, patch.object(cache, "created", return_value=5):
            spawn.return_value.pid = 73
            spawn.return_value._handle = 9
            cache.unpack_start(self.root, "invar")
            args = spawn.call_args.args[0]
            self.assertEqual(args[-2:], ["unpack-worker", "invar"])
        self.assertEqual((self.root / "invar.unpack.pid").read_text(encoding="ascii"), "73 5")
        api = Mock()
        (self.root / "invar.unpack.log").write_text("unpack log", encoding="utf-8")
        with patch.dict(sys.modules, {"_winapi": api}), patch.object(cache, "created", return_value=5), \
                redirect_stdout(io.StringIO()):
            with self.assertRaises(SystemExit):
                cache.unpack_join(self.root, "invar")
            (self.root / "invar.unpack.ok").touch()
            cache.unpack_join(self.root, "invar")
        with self.assertRaises(ValueError):
            cache.unpack_start(self.root, "other")


class WorkflowTest(unittest.TestCase):
    wf = (ROOT / ".github/workflows/pion-ui.yml").read_text(encoding="utf-8")
    action = (ROOT / ".github/actions/pion-ui/action.yml").read_text(encoding="utf-8")

    def test_two_jobs_one_way(self) -> None:
        for arch in ("", "-arm64"):
            job = self.wf.split(f"  pion-app-host-windows{arch}:\n", 1)[1]
            job = re.split(r"^  [a-z]", job, maxsplit=1, flags=re.M)[0]
            phases = ["id: invar", "win_git_cache.py unpack-start invar", "win_git_cache.py start",
                      "id: git-cache", "win_git_cache.py unpack-start deps",
                      "id: src-hash", "ci_src_hash.py", "id: toolchain-cache",
                      "id: cas-cache", "win_git_cache.py unpack-join invar", "win_git_cache.py unpack-join deps",
                      "win_git_cache.py join",
                      'pion-fetch-retry.sh "$PREFIX/bin/pionc.exe" --locked pion/app',
                      'pion-fetch-retry.sh "$PREFIX/bin/pionc.exe" --locked pion/ui',
                      'left="$(LEFT)"', 'timeout "$left" sh pion/app/scripts/check-native-host.sh windows']
            positions = [job.index(p) for p in phases]
            self.assertEqual(positions, sorted(positions))
            self.assertIn("timeout-minutes: 3", job)
            self.assertIn("DEADLINE=152", job)
            self.assertIn("DEADLINE=170", job)
            self.assertNotIn("pion-ui-git-win-v3-", job)
        for gone in ("need_full", "sparse-checkout init", "sparse-checkout set"):
            self.assertNotIn(gone, self.wf)

    def test_split_keys_and_release_consumer(self) -> None:
        for key, path in (("invar", "win-invar.tar"), ("deps", "win-deps.tar")):
            pair = "path: ~/.cache/pion/" + path + r"\s+key: pion-ui-git-win-" + key + r"-v2-\$\{\{ steps.pin.outputs\." + key + r" \}\}"
            self.assertEqual(len(re.findall(pair, self.wf)), 5)
            self.assertEqual(len(re.findall(pair, self.action)), 1)
            self.assertNotRegex(self.action, pair + r"\s+restore-keys:")
            if key == "invar":
                self.assertNotRegex(self.wf, pair + r"\s+restore-keys:")
        self.assertEqual(self.wf.count("restore-keys: |\n            pion-ui-git-win-deps-v2-"), 4)
        self.assertIn("win_git_cache.py unpack", self.action)
        self.assertIn("win_git_cache.py publish", self.action)
        for step in ("invar", "git-win", "git"):
            self.assertIn(f"steps.{step}.outputs.cache-hit == 'true'", self.action)
        self.assertNotRegex(self.action, r"restore-keys:\s+pion-ui-git-win-v3-")

    def test_saved_once_verified(self) -> None:
        verify = self.wf.index("id: git-verify")
        save = self.wf.index("steps.git-verify.outputs.ok == 'true'")
        build = self.wf.index("Build Windows x64 stillfail_host")
        self.assertLess(verify, save)
        self.assertLess(save, build)
        self.assertLess(self.wf.index("win_git_cache.py split"), save)
        self.assertLess(self.wf.index('win_git_cache.py pack "${pack_targets[@]}"'), save)
        self.assertEqual(self.wf[verify:build].count("steps.git-verify.outputs.ok == 'true'"), 3)
        self.assertLess(self.wf.index("Save Pion git checkouts", save), self.wf.index("win_git_cache.py publish", save))
        step = self.wf[verify:save]
        self.assertLess(step.index("prune_pion_git_cache.py"), step.index("fetch --locked --offline pion/app"))
        self.assertIn("fetch --locked --offline pion/ui", step)


if __name__ == "__main__":
    unittest.main()
