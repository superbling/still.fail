"""Adversarial tests of the hosted Mac build handoff."""
import io
from itertools import takewhile
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import ci_mac_reuse as mac

SHA = "a" * 40
REPO = "AFK-surf/monoid"
RUN = dict(repository=dict(full_name=REPO), head_repository=dict(full_name=REPO),
           path=mac.WORKFLOW, event="schedule", head_branch="main", status="completed",
           conclusion="success", head_sha=SHA, id=12)
ART = dict(name="mac-unsigned-" + SHA, expired=False, size_in_bytes=1000, id=14)


def link(name):
    info = zipfile.ZipInfo(name)
    info.external_attr = (stat.S_IFLNK | 0o777) << 16
    return info


def archive(entries):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w") as z:
        for name, data in entries:
            z.writestr(name, data)
    return stream.getvalue()


class MacCheckout(unittest.TestCase):
    def test_sparse_checkout(self):
        root = Path(mac.__file__).resolve().parents[3]
        job = (root / mac.WORKFLOW).read_text().split("\n  desktop-build:\n")[1].split("\n  desktop:\n")[0]

        def block(marker, indent, source=job):
            lines = source.split(marker + " |\n")[1].splitlines()
            return "\n".join(line[indent:] for line in takewhile(lambda s: s.startswith(" " * indent), lines))

        reuse = block("&pipeline-desktop-build-reuse-paths", 12)
        build = block("&pipeline-desktop-build-paths", 12)
        expand = block("        run:", 10, job.split("name: Expand sparse checkout for Mac build")[1])
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        seed = Path(tmp.name) / "seed"

        def git(cwd, *args, data=None):
            return subprocess.check_output(["git", *args], cwd=cwd, input=data, text=True).strip()

        # A partial clone may lack blobs that upload-pack needs even for a shared clone.
        # Read paths from the index and copy only the files this test runs or parses.
        seed.mkdir()
        git(seed, "init", "-q")
        inputs = {mac.WORKFLOW, "pion/app/scripts/ci_mac_reuse.py", "pion/app/scripts/ci_mq_artifact.py",
                  "scripts/git-sparse-expand.sh", "scripts/with-timeout.sh"}
        empty = git(seed, "hash-object", "-w", "--stdin", data="")
        target = git(seed, "hash-object", "-w", "--stdin", data="target")
        entries = []
        for row in git(root, "ls-files", "-sz").split("\0"):
            if not row:
                continue
            meta, path = row.split("\t", 1)
            mode = meta.split(" ", 1)[0]
            if mode == "160000":
                continue
            oid = target if mode == "120000" else empty
            if path in inputs:
                oid = git(seed, "hash-object", "-w", str(root / path))
            entries.append(f"{mode} {oid}\t{path}\0")
        git(seed, "update-index", "-z", "--index-info", data="".join(entries))
        commit = git(seed, "-c", "user.name=Test", "-c", "user.email=test@example.com",
                     "commit-tree", git(seed, "write-tree"), "-m", "checkout inputs")
        git(seed, "update-ref", "HEAD", commit)

        def checkout(name, rules):
            dest = seed.parent / name
            git(seed, "clone", "-q", "--shared", "--no-checkout", ".", str(dest))
            patterns = [line for line in rules.splitlines() if line and not line.startswith("#")]
            git(dest, "sparse-checkout", "set", "--no-cone", *patterns)
            git(dest, "checkout", "-q", "--detach", commit)
            return dest

        def files(tree):
            return {p.relative_to(tree).as_posix() for p in tree.rglob("*")
                    if ".git" not in p.relative_to(tree).parts and (p.is_symlink() or p.is_file())}

        tree = checkout("reuse", reuse)
        first = files(tree)
        self.assertLess(len(first), 120)
        for path in ["TOOLCHAIN", "variants.json", "macos/shipit.c", "scripts/mac-app.sh", "scripts/env.sh",
                     "scripts/mac-icon.swift", "scripts/mac-info-plist.py", "scripts/check-zero-hermes.sh"]:
            self.assertIn("pion/app/" + path, first)
        for path in ["pion/station/scripts/ensure-pionc.sh", "pion/updater/scripts/build.sh",
                     "scripts/with-timeout.sh", "scripts/git-sparse-expand.sh"]:
            self.assertIn(path, first)
        for step in job.split("\n      - "):
            if "steps.mac-reuse.outputs.hit != 'true'" in step:
                continue
            for args in re.findall(r"hashFiles\(([^)]*)\)", step):
                for pattern in re.findall(r"'([^']+)'", args):
                    matches = git(root, "ls-files", "--", ":(glob)" + pattern).splitlines()
                    self.assertTrue(matches, pattern)
                    self.assertFalse(set(matches) - first, pattern)
        subprocess.check_call([sys.executable, "-B", "-c",
                               "import sys; sys.path.insert(0, 'pion/app/scripts'); import ci_mac_reuse as m; "
                               "assert m.compatible(['README.md']) and not m.compatible(['client/shell/src/lib.rs'])"],
                              cwd=tree, env=dict(os.environ, SHELL_KEY="shell", GHOSTTY_VT_KEY="vt"))
        subprocess.check_call(["bash", "-eo", "pipefail", "-c", expand], cwd=tree,
                              env=dict(os.environ, SPARSE_PATHS=build))
        full = files(tree)
        self.assertTrue(first < full)
        self.assertGreater(len(full), 3000)
        self.assertIn("pion/app/packages/core/src/no_engine_native_test.pion", full)
        self.assertNotIn("pion/app/scripts/test_ci_mac_reuse.py", full)
        # Evaluate the same build patterns with git's sparse-checkout matcher instead of cloning
        # and materializing 3,800+ files a second time.
        rules_file = seed.parent / "build-rules"
        rules_file.write_text("\n".join(l for l in build.splitlines() if l and not l.startswith("#")) + "\n")
        all_paths = [row.split("\t", 1)[1] for row in git(seed, "ls-files", "-sz").split("\0") if row]
        matched = subprocess.check_output(
            ["git", "sparse-checkout", "check-rules", "--no-cone", "--rules-file", str(rules_file), "-z"],
            cwd=seed, input="\0".join(all_paths) + "\0", text=True,
        )
        self.assertEqual(full, {p for p in matched.split("\0") if p})
        print(f"Mac checkout: {len(first)} reuse, {len(full)} build, {1 - len(first)/len(full):.2%} fewer files")


class MacReuse(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        workflow = Path(mac.__file__).resolve().parents[3] / mac.WORKFLOW
        os.chdir(tmp.name)
        subprocess.check_call(["git", "init", "-q"])
        Path(mac.WORKFLOW).parent.mkdir(parents=True)
        Path(mac.WORKFLOW).write_bytes(workflow.read_bytes())
        env = patch.dict(os.environ, RUNNER_TEMP=tmp.name, GITHUB_OUTPUT="output", GH_TOKEN="test",
                         GITHUB_API_URL="https://api.github.com", GITHUB_REPOSITORY=REPO,
                         SHELL_KEY="shell", GHOSTTY_VT_KEY="vt", STILLFAIL_NO_MAC_REUSE="")
        env.start()
        self.addCleanup(env.stop)
        app = Path("pion/app")
        exe = app / "out/mac" / mac.BINARY
        exe.parent.mkdir(parents=True)
        exe.write_bytes(b"mac")
        (app / "TOOLCHAIN").write_text("b" * 40)
        Path("mac-unsigned").mkdir()
        self.paths = ["README.md"]
        self.run_info = RUN.copy()
        self.artifact = ART.copy()
        self.mock("git", side_effect=self.git)
        mac.write_manifest()
        self.manifest = json.loads((Path("mac-unsigned") / mac.MANIFEST).read_text())
        self.inner = [(mac.BINARY, b"mac")]
        self.outer = []
        self.mock("mq._gh_json", side_effect=self.api)
        self.opener = self.mock("mq._make_opener").return_value
        self.opener.open.side_effect = self.download

    def mock(self, name, **kwargs):
        p = patch("ci_mac_reuse." + name, **kwargs)
        self.addCleanup(p.stop)
        return p.start()

    def git(self, *args):
        if args[0] == "rev-parse":
            return SHA if args[1] == "HEAD" else "c" * 40
        if args[0] == "rev-list":
            self.assertEqual(args[1:], ("--first-parent", "--max-count=64", "HEAD"))
            return "d" * 40 + "\n" + SHA
        self.assertEqual(args, ("diff", "--no-renames", "--name-only", "-z", SHA + "..HEAD"))
        return "\0".join(self.paths) + "\0"

    def api(self, api, path, token, deadline):
        if "/workflows/" in path:
            self.assertTrue(path.endswith("&status=success&per_page=100"), path)
            # (a later half hour of the same commit, which built nothing, is listed before it)
            return {"workflow_runs": [dict(self.run_info, id=13), self.run_info]}
        self.assertIn("/runs/12/artifacts?", path)
        return {"artifacts": [self.artifact]}

    def download(self, req, timeout):
        self.assertTrue(req.full_url.endswith("/actions/artifacts/14/zip"))
        return io.BytesIO(archive([(mac.MANIFEST, json.dumps(self.manifest)),
                                   ("bundle.zip", archive(self.inner))] + self.outer))

    def test_round_trip(self):
        self.inner.append((link("youdid.wtf.app/Contents/Frameworks/Squirrel.framework/Versions/Current"), "A"))

        run = subprocess.run

        def worker(command, timeout, **kwargs):
            if command[0] == "git":
                return run(command, timeout=timeout, **kwargs)
            self.assertLessEqual(timeout, 20)
            return subprocess.CompletedProcess(command, 0 if mac.lookup(Path(command[-1])) else 1)

        self.mock("subprocess.run", side_effect=worker)
        mac.fetch()
        self.assertEqual(Path("output").read_text(), "hit=true\n")
        self.assertEqual(mac.DEST.read_bytes(), b"mac")
        self.assertEqual(stat.S_IMODE(mac.DEST.stat().st_mode), 0o755)

    def test_paths(self):
        self.assertTrue(mac.compatible([]))
        self.assertTrue(mac.compatible(["README.md", "station/assets/example.mjs", "web/src/page.ts"]))
        self.assertTrue(mac.compatible(["pion/ui/packages/widgets/src/foo_test.pion"]))
        self.assertTrue(mac.compatible(["unknown-build-file", "server/a", "pion/station-main/a",
                                        "pion/launcher/a", "test/a", "scripts/plan.sh",
                                        "pion/app/scripts/test_a.py", "pion/app/scripts/mac-dmg.sh"]))
        for path in ["pion/client-core/src/main.pion", "pion/app/packages/core/src/no_engine_native_test.pion",
                     "pion/updater/packages/a/b_test.pion", "pion/app/packages/stillfail_host/src/a.pion",
                     "web/public/avatars/a.png", "client/shell/src/lib.rs", "pion/app/native/tool.m",
                     "scripts/native.ts", "pion/ui/pion.lock", mac.WORKFLOW, ".github/actions/natives/action.yml"]:
            with self.subTest(path=path):
                self.paths = ["README.md", path]
                self.assertFalse(mac.lookup(Path("out")))
        self.opener.open.assert_not_called()

    def test_rules(self):
        workflow = Path(mac.WORKFLOW)
        workflow.unlink()
        self.assertFalse(mac.compatible([]))
        anchor = "          SPARSE_PATHS: &pipeline-desktop-build-paths |\n"
        for value in ["other: true", anchor, anchor + "            # empty\n"]:
            workflow.write_text(value)
            self.assertFalse(mac.compatible(["server/a"]))
        workflow.write_text(anchor + "".join("            " + rule + "\n" for rule in
                            ["/app/", "!*.py", "/app/src/**/keep?.py"]))
        self.assertTrue(mac.compatible(["other/app/a", "app/drop.py"]))
        self.assertFalse(mac.compatible(["app/src/sub/keep1.py"]))
        self.assertFalse(mac.compatible(["app/a\nb"]))
        workflow.write_text(workflow.read_text() * 2)
        self.assertFalse(mac.compatible(["other/app/a"]))

    def test_missing_keys(self):
        for key in ("SHELL_KEY", "GHOSTTY_VT_KEY"):
            with patch.dict(os.environ, {key: ""}):
                self.assertFalse(mac.lookup(Path("out")))
        self.opener.open.assert_not_called()

    def test_run(self):
        for key, value in [("head_sha", "e" * 40), ("event", "merge_group"), ("event", "pull_request"),
                           ("head_branch", "topic"), ("conclusion", "failure"), ("status", "in_progress"),
                           ("path", "other.yml"), ("repository", dict(full_name="elsewhere")),
                           ("head_repository", dict(full_name="elsewhere"))]:
            with self.subTest(key=key, value=value):
                self.run_info = dict(RUN, **{key: value})
                self.assertFalse(mac.lookup(Path("out")))
        self.opener.open.assert_not_called()

    def test_artifact(self):
        for change in (dict(expired=True), dict(name="wrong"), dict(size_in_bytes=mac.LIMIT + 1)):
            self.artifact = dict(ART, **change)
            self.assertFalse(mac.lookup(Path("out")))
        self.opener.open.assert_not_called()

    def test_manifest(self):
        for key in self.manifest:
            with self.subTest(key=key), patch.dict(self.manifest, {key: True if key == "schema_version" else "wrong"}):
                with self.assertRaises(ValueError):
                    mac.lookup(Path("out"))
        self.inner = [(mac.BINARY, b"tampered")]
        with self.assertRaises(ValueError):
            mac.lookup(Path("out"))

    def test_stream_limit(self):
        with patch.object(mac, "LIMIT", 256 * 1024):
            dst = io.BytesIO()
            with self.assertRaises(ValueError):
                mac.copy_bounded(io.BytesIO(b"x" * (mac.LIMIT + 1)), dst)
            self.assertEqual(dst.tell(), mac.LIMIT)

    def test_zip(self):
        for bad in ["../extra", "unexpected", link("link")]:
            self.outer = [(bad, "x")]
            with self.assertRaises(ValueError):
                mac.lookup(Path("out"))
        self.outer = []
        for bad in ["../other", "/abs", link("youdid.wtf.app/Contents"), link("youdid.wtf.app/Contents/MacOS/")]:
            self.inner = [(mac.BINARY, b"mac"), (bad, "x")]
            with self.assertRaises(ValueError):
                mac.lookup(Path("out"))
        self.inner = [(link(mac.BINARY), b"mac")]
        with self.assertRaises(ValueError):
            mac.lookup(Path("out"))
        self.assertFalse(Path("out").exists())

    def test_disabled_timeout_and_worker_failure(self):
        worker = self.mock("subprocess.run")
        with patch.dict(os.environ, STILLFAIL_NO_MAC_REUSE="1"):
            mac.fetch()
        worker.assert_not_called()
        worker.side_effect = [subprocess.TimeoutExpired("lookup", 19), OSError(), subprocess.CompletedProcess([], 1)]
        for _ in range(3):
            mac.fetch()
        self.assertEqual(Path("output").read_text(), "hit=false\n" * 4)
        self.assertFalse(mac.DEST.exists())


if __name__ == "__main__":
    unittest.main()
