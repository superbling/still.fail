#!/usr/bin/env python3
"""Unit tests for `pion/app/scripts/ci_mq_artifact.py`."""
from __future__ import annotations

import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
import urllib.request
import zipfile

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent.parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import ci_mq_artifact  # noqa: E402

TREE_A = "a" * 40
TREE_B = "b" * 40
TREE_C = "c" * 40
COMMIT_0 = "0" * 40
COMMIT_1 = "1" * 40
COMMIT_2 = "2" * 40
MG_SHA = "9" * 40
PION_SHA = "d" * 40
OTHER_PION_SHA = "e" * 40
REPO = "AFK-surf/monoid"
WORKFLOW_FILE = REPO_ROOT / ".github/workflows/pion-ui.yml"


def _populate_win_src(src: Path, arch: str = "x64") -> None:
    (src / "compat").mkdir(parents=True, exist_ok=True)
    (src / "objects" / "00").mkdir(parents=True, exist_ok=True)
    (src / "search_paths" / "00").mkdir(parents=True, exist_ok=True)
    (src / f"libstillfail_win_{arch}.a").write_bytes(b"staticlib-" + arch.encode())
    (src / "pion_rt.obj").write_bytes(b"pion-rt-obj-" + arch.encode())
    (src / "compat" / "moonbit.h").write_text("/* moonbit.h */\n", encoding="utf-8")
    (src / "objects" / "00" / "WebView2LoaderStatic.lib").write_bytes(b"wv2-lib")
    (src / "search_paths" / "00" / "extra.lib").write_bytes(b"extra-lib")
    (src / "sys-args.txt").write_text(
        "-L@PREBUILT_DIR@/search_paths/00\n-L@PREBUILT_DIR@/objects/00\n@PREBUILT_DIR@/objects/00/WebView2LoaderStatic.lib\n-ld3d11\n-luser32\n",
        encoding="utf-8",
    )


def _populate_linux_src(src: Path) -> None:
    (src / "compat").mkdir(parents=True, exist_ok=True)
    (src / "libstillfail_linux.a").write_bytes(b"staticlib-linux-x64")
    (src / "pion_rt.o").write_bytes(b"pion-rt-obj-linux-x64")
    (src / "compat" / "moonbit.h").write_text("/* moonbit.h */\n", encoding="utf-8")
    (src / "sys-args.txt").write_text("-lpthread\n-ldl\n-lm\n-lgtk-4\n", encoding="utf-8")


def _populate_web_src(src: Path) -> None:
    src.mkdir(parents=True, exist_ok=True)
    (src / "stillfail_web.wasm").write_bytes(b"\x00asm-ui")
    (src / "core.wasm").write_bytes(b"\x00asm-core")
    (src / "ghostty-vt.wasm").write_bytes(b"\x00asm-vt")
    (src / "pion_wasm_rt.mjs").write_text("export const rt = 1;\n", encoding="utf-8")
    (src / "host.js").write_text("export const host = 1;\n", encoding="utf-8")
    (src / "host_webgpu.js").write_text("export const hostWebgpu = 1;\n", encoding="utf-8")
    (src / "app.js").write_text("console.log('app');\n", encoding="utf-8")
    for lang in ("zh", "zh-TW", "en", "ja", "ko"):
        (src / f"words-{lang}.txt").write_text(f"{lang}\n", encoding="utf-8")


def _zip_dir(src_dir: Path, zip_path: Path) -> None:
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for p in sorted(src_dir.rglob("*")):
            if p.is_file():
                zf.write(p, p.relative_to(src_dir).as_posix())


def _make_run(
    run_id: int = 1001,
    run_number: int = 50,
    event: str = "merge_group",
    status: str = "completed",
    conclusion: str = "success",
    head_sha: str = MG_SHA,
    repo: str = REPO,
    path: str = ".github/workflows/pion-ui.yml",
) -> dict:
    return {
        "id": run_id,
        "run_number": run_number,
        "event": event,
        "status": status,
        "conclusion": conclusion,
        "head_sha": head_sha,
        "path": path,
        "head_repository": {"full_name": repo},
    }


class TestPackAndVerify(unittest.TestCase):
    def test_pack_and_verify_win_and_web(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            for kind, arch in (("win-x64", "x64"), ("win-arm64", "arm64")):
                src = root / f"src-{kind}"
                out = root / f"out-{kind}"
                _populate_win_src(src, arch)
                manifest = ci_mq_artifact.pack_artifact(kind, TREE_A, PION_SHA, src, out)
                self.assertEqual(manifest["kind"], kind)
                self.assertEqual(manifest["arch"], arch)
                self.assertEqual(manifest["tree_id"], TREE_A)
                self.assertEqual(manifest["pion_sha"], PION_SHA)
                self.assertIn(f"libstillfail_win_{arch}.a", manifest["files"])
                self.assertIn("objects/00/WebView2LoaderStatic.lib", manifest["files"])
                self.assertIn("search_paths/00/extra.lib", manifest["files"])
                self.assertEqual(manifest["schema_version"], 3)
                verified = ci_mq_artifact.verify_extracted_dir(out, kind, TREE_A, PION_SHA)
                self.assertEqual(verified, manifest)

            linux_src = root / "src-linux-x64"
            linux_out = root / "out-linux-x64"
            _populate_linux_src(linux_src)
            manifest = ci_mq_artifact.pack_artifact("linux-x64", TREE_A, PION_SHA, linux_src, linux_out)
            self.assertEqual(manifest["kind"], "linux-x64")
            self.assertEqual(manifest["arch"], "x64")
            self.assertIn("libstillfail_linux.a", manifest["files"])
            self.assertIn("pion_rt.o", manifest["files"])
            self.assertEqual(
                ci_mq_artifact.verify_extracted_dir(linux_out, "linux-x64", TREE_A, PION_SHA),
                manifest,
            )

            web_src = root / "src-web"
            web_out = root / "out-web"
            _populate_web_src(web_src)
            manifest = ci_mq_artifact.pack_artifact("web", TREE_A, PION_SHA, web_src, web_out)
            self.assertEqual(manifest["arch"], "wasm32")
            ci_mq_artifact.verify_extracted_dir(web_out, "web", TREE_A, PION_SHA)

    def test_verify_rejects_tampering_and_mismatches(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            src = root / "src"
            out = root / "out"
            _populate_win_src(src, "x64")
            ci_mq_artifact.pack_artifact("win-x64", TREE_A, PION_SHA, src, out)

            with self.assertRaisesRegex(ValueError, "tree_id mismatch"):
                ci_mq_artifact.verify_extracted_dir(out, "win-x64", TREE_B, PION_SHA)
            with self.assertRaisesRegex(ValueError, "pion_sha mismatch"):
                ci_mq_artifact.verify_extracted_dir(out, "win-x64", TREE_A, OTHER_PION_SHA)
            with self.assertRaisesRegex(ValueError, "kind mismatch"):
                ci_mq_artifact.verify_extracted_dir(out, "win-arm64", TREE_A, PION_SHA)

            # Extra unmanifested file rejected.
            extra = out / "evil.dll"
            extra.write_bytes(b"evil")
            with self.assertRaisesRegex(ValueError, "unmanifested"):
                ci_mq_artifact.verify_extracted_dir(out, "win-x64", TREE_A, PION_SHA)
            extra.unlink()

            # Tampered content rejected.
            (out / "pion_rt.obj").write_bytes(b"tampered")
            with self.assertRaisesRegex(ValueError, "sha256 mismatch"):
                ci_mq_artifact.verify_extracted_dir(out, "win-x64", TREE_A, PION_SHA)

    def test_pack_and_verify_reject_unrewritten_search_path_and_old_schema(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            src = root / "src"
            _populate_win_src(src, "x64")
            (src / "sys-args.txt").write_text(
                "-LC:/Users/runner/.cache/pion/git/checkouts/abc/webview2\n-lWebView2LoaderStatic\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "unrewritten search path"):
                ci_mq_artifact.pack_artifact("win-x64", TREE_A, PION_SHA, src, root / "out")

            # v2 schema_version rejected so pre-hotfix Windows artifacts fail-open.
            src2 = root / "src2"
            out2 = root / "out2"
            _populate_win_src(src2, "x64")
            ci_mq_artifact.pack_artifact("win-x64", TREE_A, PION_SHA, src2, out2)
            mf_path = out2 / "manifest.json"
            mf = json.loads(mf_path.read_text(encoding="utf-8"))
            mf["schema_version"] = 2
            mf_path.write_text(json.dumps(mf), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "schema_version mismatch"):
                ci_mq_artifact.verify_extracted_dir(out2, "win-x64", TREE_A, PION_SHA)

    def test_safe_extract_rejects_traversal_and_symlinks(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            bad_zip = root / "bad.zip"
            with zipfile.ZipFile(bad_zip, "w") as zf:
                zf.writestr("../escape.txt", "boom")
            with self.assertRaisesRegex(ValueError, "unsafe relative path"):
                ci_mq_artifact.safe_extract_zip(bad_zip, root / "dst")

            sym_zip = root / "sym.zip"
            with zipfile.ZipFile(sym_zip, "w") as zf:
                zi = zipfile.ZipInfo("link.txt")
                zi.external_attr = (0o120777 << 16)
                zf.writestr(zi, "/etc/passwd")
            with self.assertRaisesRegex(ValueError, "symlink"):
                ci_mq_artifact.safe_extract_zip(sym_zip, root / "dst2")

    def test_pack_rejects_missing_required_files(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            src = root / "src"
            src.mkdir()
            (src / "only_one.txt").write_text("x", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "missing required files"):
                ci_mq_artifact.pack_artifact("win-x64", TREE_A, PION_SHA, src, root / "out")


class TestFetchArtifact(unittest.TestCase):
    def _build_packed_zip(self, root: Path, kind: str, tree_id: str, pion_sha: str = PION_SHA) -> Path:
        src = root / f"src-{kind}-{tree_id[:6]}"
        packed = root / f"packed-{kind}-{tree_id[:6]}"
        if kind == "win-x64":
            _populate_win_src(src, "x64")
        elif kind == "win-arm64":
            _populate_win_src(src, "arm64")
        elif kind == "linux-x64":
            _populate_linux_src(src)
        else:
            _populate_web_src(src)
        ci_mq_artifact.pack_artifact(kind, tree_id, pion_sha, src, packed)
        zpath = root / f"{kind}-{tree_id[:6]}.zip"
        _zip_dir(packed, zpath)
        return zpath

    def test_fetch_exact_head_hit(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            tc = root / "TOOLCHAIN"
            tc.write_text(PION_SHA + "\n", encoding="utf-8")
            zpath = self._build_packed_zip(root, "win-x64", TREE_A)
            art_name = ci_mq_artifact.artifact_name_for("win-x64", TREE_A)
            dest = root / "dest"

            def fake_gh_json(api, path, token, deadline):
                if f"/actions/artifacts?name={art_name}&per_page=10" in path:
                    return {
                        "artifacts": [
                            {"id": 10, "name": art_name, "expired": False, "archive_download_url": "https://example.invalid/pr.zip", "workflow_run": {"id": 100}},
                            {"id": 11, "name": art_name, "expired": False, "archive_download_url": "https://example.invalid/fail.zip", "workflow_run": {"id": 101}},
                            {"id": 12, "name": art_name, "expired": False, "archive_download_url": "https://example.invalid/evil.zip", "workflow_run": {"id": 102}},
                            {"id": 13, "name": art_name, "expired": False, "archive_download_url": "https://example.invalid/otherwf.zip", "workflow_run": {"id": 104}},
                            {"id": 9, "name": art_name, "expired": False, "archive_download_url": "https://example.invalid/art.zip", "workflow_run": {"id": 103}},
                        ]
                    }
                if path.endswith("/actions/runs/100"):
                    return _make_run(run_id=100, event="pull_request")
                if path.endswith("/actions/runs/101"):
                    return _make_run(run_id=101, conclusion="failure")
                if path.endswith("/actions/runs/102"):
                    return _make_run(run_id=102, repo="evil/monoid")
                if path.endswith("/actions/runs/104"):
                    return _make_run(run_id=104, path=".github/workflows/other.yml")
                if path.endswith("/actions/runs/103"):
                    return _make_run(run_id=103, run_number=60, head_sha=MG_SHA)
                if f"/git/commits/{MG_SHA}" in path:
                    return {"tree": {"sha": TREE_A}}
                raise AssertionError(f"unexpected path: {path}")

            def fake_download(url, token, out_path, deadline):
                out_path.write_bytes(zpath.read_bytes())

            logs: list[str] = []
            res = ci_mq_artifact.fetch_artifact(
                kind="win-x64",
                dest=dest,
                repo=REPO,
                token="tok",
                workflow_path=WORKFLOW_FILE,
                toolchain_path=tc,
                log=logs.append,
                gh_json_fn=fake_gh_json,
                gh_download_fn=fake_download,
                commits_fn=lambda n: [(COMMIT_0, TREE_A)],
                local_tree_fn=lambda sha: None,
            )
            self.assertEqual(res["hit"], "true")
            self.assertEqual(res["run_id"], "103")
            self.assertEqual(res["tree_id"], TREE_A)
            self.assertTrue((dest / "libstillfail_win_x64.a").is_file())
            self.assertTrue((dest / "objects" / "00" / "WebView2LoaderStatic.lib").is_file())
            self.assertTrue((dest / "search_paths" / "00" / "extra.lib").is_file())
            self.assertTrue((dest / "manifest.json").is_file())

    def test_fetch_ancestor_hit_when_unrelated_changed(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            tc = root / "TOOLCHAIN"
            tc.write_text(PION_SHA + "\n", encoding="utf-8")
            zpath = self._build_packed_zip(root, "win-arm64", TREE_B)
            art_name = ci_mq_artifact.artifact_name_for("win-arm64", TREE_B)
            dest = root / "dest"

            def fake_gh_json(api, path, token, deadline):
                if "/actions/artifacts?name=" in path:
                    if f"name={art_name}&" in path:
                        return {
                            "artifacts": [
                                {"id": 20, "name": art_name, "expired": False, "archive_download_url": "https://example.invalid/arm64.zip", "workflow_run": {"id": 205}}
                            ]
                        }
                    return {"artifacts": []}
                if path.endswith("/actions/runs/205"):
                    return _make_run(run_id=205, head_sha=MG_SHA)
                if f"/git/commits/{MG_SHA}" in path:
                    return {"tree": {"sha": TREE_B}}
                raise AssertionError(f"unexpected path: {path}")

            def fake_download(url, token, out_path, deadline):
                out_path.write_bytes(zpath.read_bytes())

            res = ci_mq_artifact.fetch_artifact(
                kind="win-arm64",
                dest=dest,
                repo=REPO,
                token="tok",
                workflow_path=WORKFLOW_FILE,
                toolchain_path=tc,
                log=lambda _: None,
                gh_json_fn=fake_gh_json,
                gh_download_fn=fake_download,
                commits_fn=lambda n: [(COMMIT_0, TREE_A), (COMMIT_1, TREE_B)],
                diff_fn=lambda base, head: ["README.md", "pion/app/android/Foo.java"],
                local_tree_fn=lambda sha: None,
            )
            self.assertEqual(res["hit"], "true")
            self.assertEqual(res["tree_id"], TREE_B)
            self.assertTrue((dest / "libstillfail_win_arm64.a").is_file())

    def test_fetch_linux_x64_exact_and_ancestor_hit(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            tc = root / "TOOLCHAIN"
            tc.write_text(PION_SHA + "\n", encoding="utf-8")
            zpath = self._build_packed_zip(root, "linux-x64", TREE_B)
            art_name = ci_mq_artifact.artifact_name_for("linux-x64", TREE_B)
            dest = root / "dest-linux"

            def fake_gh_json(api, path, token, deadline):
                if "/actions/artifacts?name=" in path:
                    if f"name={art_name}&" in path:
                        return {
                            "artifacts": [
                                {"id": 41, "name": art_name, "expired": False, "archive_download_url": "https://example.invalid/linux.zip", "workflow_run": {"id": 410}}
                            ]
                        }
                    return {"artifacts": []}
                if path.endswith("/actions/runs/410"):
                    return _make_run(run_id=410, head_sha=MG_SHA)
                if f"/git/commits/{MG_SHA}" in path:
                    return {"tree": {"sha": TREE_B}}
                raise AssertionError(f"unexpected path: {path}")

            def fake_download(url, token, out_path, deadline):
                out_path.write_bytes(zpath.read_bytes())

            res = ci_mq_artifact.fetch_artifact(
                kind="linux-x64",
                dest=dest,
                repo=REPO,
                token="tok",
                workflow_path=WORKFLOW_FILE,
                toolchain_path=tc,
                log=lambda _: None,
                gh_json_fn=fake_gh_json,
                gh_download_fn=fake_download,
                commits_fn=lambda n: [(COMMIT_0, TREE_A), (COMMIT_1, TREE_B)],
                diff_fn=lambda base, head: ["README.md", "cloud/src/auth.ts"],
                local_tree_fn=lambda sha: None,
            )
            self.assertEqual(res["hit"], "true")
            self.assertEqual(res["run_id"], "410")
            self.assertEqual(res["tree_id"], TREE_B)
            self.assertTrue((dest / "libstillfail_linux.a").is_file())
            self.assertTrue((dest / "pion_rt.o").is_file())
            self.assertTrue((dest / "compat" / "moonbit.h").is_file())
            self.assertTrue((dest / "sys-args.txt").is_file())

    def test_ancestor_scan_stops_on_target_group_change_or_unmapped(self) -> None:
        logs: list[str] = []
        # Changing a Windows host input must stop ancestor scan for win-x64.
        cands = ci_mq_artifact.eligible_ancestors(
            kind="win-x64",
            max_depth=4,
            workflow_path=WORKFLOW_FILE,
            log=logs.append,
            commits_fn=lambda n: [(COMMIT_0, TREE_A), (COMMIT_1, TREE_B), (COMMIT_2, TREE_C)],
            diff_fn=lambda base, head: ["pion/app/scripts/win.sh"],
        )
        self.assertEqual(cands, [(COMMIT_0, TREE_A)])

        # Changing a Linux host input must stop ancestor scan for linux-x64.
        cands_linux = ci_mq_artifact.eligible_ancestors(
            kind="linux-x64",
            max_depth=4,
            workflow_path=WORKFLOW_FILE,
            log=logs.append,
            commits_fn=lambda n: [(COMMIT_0, TREE_A), (COMMIT_1, TREE_B), (COMMIT_2, TREE_C)],
            diff_fn=lambda base, head: ["pion/app/scripts/linux.sh"],
        )
        self.assertEqual(cands_linux, [(COMMIT_0, TREE_A)])

        # Changing a web_build input must stop ancestor scan for web.
        cands_web = ci_mq_artifact.eligible_ancestors(
            kind="web",
            max_depth=4,
            workflow_path=WORKFLOW_FILE,
            log=logs.append,
            commits_fn=lambda n: [(COMMIT_0, TREE_A), (COMMIT_1, TREE_B)],
            diff_fn=lambda base, head: ["pion/app/packages/stillfail_web/src/main.pion"],
        )
        self.assertEqual(cands_web, [(COMMIT_0, TREE_A)])

        # Changing core.wasm inputs (pion/client-core) must stop ancestor scan for web.
        cands_web_core = ci_mq_artifact.eligible_ancestors(
            kind="web",
            max_depth=4,
            workflow_path=WORKFLOW_FILE,
            log=logs.append,
            commits_fn=lambda n: [(COMMIT_0, TREE_A), (COMMIT_1, TREE_B)],
            diff_fn=lambda base, head: ["pion/client-core/packages/core_runtime/src/foo.pion"],
        )
        self.assertEqual(cands_web_core, [(COMMIT_0, TREE_A)])

        # The web bundle reuses past what its build never reads (tests, the contract's and the UI suites' own inputs)
        # and stops at what it does (the core's production sources, the web host, the UI, the bundle's scripts).
        self.assertEqual(ci_mq_artifact.KIND_SPEC["web"]["groups"], ("web_build",))
        three = [(COMMIT_0, TREE_A), (COMMIT_1, TREE_B), (COMMIT_2, TREE_C)]
        for p in (
            "pion/client-core/packages/sync/src/foo_test.pion",
            "pion/client-core/test/sfreplay-audit.test.mjs",
            "cloud/src/x.ts",
            "station/assets/agents/x.mjs",
            "pion/app/packages/sfapp_pages_test/src/a.pion",
            "pion/app/packages/sfreplay_flows/src/flow.pion",
            "pion/app/packages/sfrealsize/src/a.pion",
            "pion/app/packages/sfapp_realsize/src/a.pion",
            "pion/app/scripts/ui-motion-weights.json",
            "pion/station/packages/sqlite_ffi/native/station_sqlite.c",
            "pion/client-core/packages/sqlite_shell/src/x.pion",
        ):
            got = ci_mq_artifact.eligible_ancestors(
                kind="web", max_depth=4, workflow_path=WORKFLOW_FILE, log=logs.append,
                commits_fn=lambda n: three, diff_fn=lambda base, head, p=p: [p],
            )
            self.assertEqual(got, three, p)
        for p in (
            "pion/client-core/packages/sync/src/foo.pion",
            "pion/ui/packages/sf/src/button.pion",
            "pion/app/web/app.js",
            "pion/app/scripts/test-stillfail-web.mjs",
            "scripts/native.ts",
            ".node-version",
            "pion/client-core/pion.lock",
        ):
            got = ci_mq_artifact.eligible_ancestors(
                kind="web", max_depth=4, workflow_path=WORKFLOW_FILE, log=logs.append,
                commits_fn=lambda n: three, diff_fn=lambda base, head, p=p: [p],
            )
            self.assertEqual(got, [(COMMIT_0, TREE_A)], p)

        # A commit changing both a linked source of the core and one the web never links stops the scan, in either order.
        for paths in (
            ["pion/client-core/packages/core_runtime/src/lib.pion", "pion/client-core/packages/sql_native/src/lib.pion"],
            ["pion/client-core/packages/sync/src/foo.pion", "pion/client-core/packages/core_runtime_direct/src/lib.pion"],
            ["pion/app/web/app.js", "pion/client-core/packages/sql_native/src/lib.pion"],
        ):
            for ordered in (paths, paths[::-1]):
                got = ci_mq_artifact.eligible_ancestors(
                    kind="web", max_depth=4, workflow_path=WORKFLOW_FILE, log=logs.append,
                    commits_fn=lambda n: three, diff_fn=lambda base, head, o=ordered: list(o),
                )
                self.assertEqual(got, [(COMMIT_0, TREE_A)], ordered)

        # Unmapped path inside pion-ui.yml's sparse checkout must stop ancestor scan immediately.
        cands_unmapped = ci_mq_artifact.eligible_ancestors(
            kind="win-x64",
            max_depth=4,
            workflow_path=WORKFLOW_FILE,
            log=logs.append,
            commits_fn=lambda n: [(COMMIT_0, TREE_A), (COMMIT_1, TREE_B)],
            diff_fn=lambda base, head: ["pion/app/scripts/brand_new_unmapped_file.py"],
        )
        self.assertEqual(cands_unmapped, [(COMMIT_0, TREE_A)])

        # Unrelated path outside pion-ui.yml's sparse checkout must NEVER block ancestor scan.
        for kind in ("win-x64", "win-arm64", "linux-x64", "web"):
            cands_outside = ci_mq_artifact.eligible_ancestors(
                kind=kind,
                max_depth=4,
                workflow_path=WORKFLOW_FILE,
                log=logs.append,
                commits_fn=lambda n: [(COMMIT_0, TREE_A), (COMMIT_1, TREE_B)],
                diff_fn=lambda base, head: ["pion/station-main/packages/station_drivers/src/mar.pion"],
            )
            self.assertEqual(cands_outside, [(COMMIT_0, TREE_A), (COMMIT_1, TREE_B)], kind)

    def test_fail_open_on_disable_flag_expired_or_error(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            tc = root / "TOOLCHAIN"
            tc.write_text(PION_SHA + "\n", encoding="utf-8")
            dest = root / "dest"

            old = os.environ.get("STILLFAIL_NO_MQ_REUSE")
            try:
                os.environ["STILLFAIL_NO_MQ_REUSE"] = "1"
                res = ci_mq_artifact.fetch_artifact(
                    kind="web",
                    dest=dest,
                    repo=REPO,
                    token="tok",
                    workflow_path=WORKFLOW_FILE,
                    toolchain_path=tc,
                    log=lambda _: None,
                )
                self.assertEqual(res, {"hit": "false"})
            finally:
                if old is None:
                    os.environ.pop("STILLFAIL_NO_MQ_REUSE", None)
                else:
                    os.environ["STILLFAIL_NO_MQ_REUSE"] = old

            # Expired artifact -> miss, exit 0.
            art_name = ci_mq_artifact.artifact_name_for("web", TREE_A)
            res_exp = ci_mq_artifact.fetch_artifact(
                kind="web",
                dest=dest,
                repo=REPO,
                token="tok",
                workflow_path=WORKFLOW_FILE,
                toolchain_path=tc,
                log=lambda _: None,
                gh_json_fn=lambda api, path, tok, dl: (
                    {"artifacts": [{"id": 30, "name": art_name, "expired": True, "archive_download_url": "https://x", "workflow_run": {"id": 300}}]}
                    if "/actions/artifacts?name=" in path
                    else _make_run(run_id=300, head_sha=MG_SHA)
                ),
                commits_fn=lambda n: [(COMMIT_0, TREE_A)],
                local_tree_fn=lambda sha: None,
            )
            self.assertEqual(res_exp, {"hit": "false"})
            self.assertFalse(dest.exists())

            # API timeout -> fail-open.
            res_to = ci_mq_artifact.fetch_artifact(
                kind="web",
                dest=dest,
                repo=REPO,
                token="tok",
                workflow_path=WORKFLOW_FILE,
                toolchain_path=tc,
                log=lambda _: None,
                gh_json_fn=lambda *a, **kw: (_ for _ in ()).throw(TimeoutError("boom")),
                commits_fn=lambda n: [(COMMIT_0, TREE_A)],
            )
            self.assertEqual(res_to, {"hit": "false"})

    def test_redirect_handler_strips_auth_cross_host(self) -> None:
        handler = ci_mq_artifact._CrossHostStripAuthRedirect()
        req = urllib.request.Request(
            "https://api.github.com/repos/AFK-surf/monoid/actions/artifacts/1/zip",
            headers={"Authorization": "Bearer secret"},
        )
        cross = handler.redirect_request(req, None, 302, "Found", {}, "https://pipelines.actions.githubusercontent.com/blob")
        self.assertIsNotNone(cross)
        self.assertIsNone(cross.get_header("Authorization"))

        same = handler.redirect_request(req, None, 302, "Found", {}, "https://api.github.com/other")
        self.assertIsNotNone(same)
        self.assertEqual(same.get_header("Authorization"), "Bearer secret")

    def test_cli_pack_and_fetch_fail_open_writes_github_output(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            src = root / "web-src"
            out = root / "web-out"
            gh_out = root / "github_output.txt"
            _populate_web_src(src)
            rc = ci_mq_artifact.main([
                "pack",
                "--kind", "web",
                "--tree-id", TREE_A,
                "--pion-sha", PION_SHA,
                "--src-dir", str(src),
                "--out-dir", str(out),
                "--github-output", str(gh_out),
            ])
            self.assertEqual(rc, 0)
            text = gh_out.read_text(encoding="utf-8")
            self.assertIn(f"artifact_name=mq-stillfail-web-{TREE_A}", text)
            self.assertTrue((out / "manifest.json").is_file())

            # CLI fetch without token must fail-open with exit 0 and hit=false.
            gh_out2 = root / "github_output_fetch.txt"
            old_tok = os.environ.pop("GITHUB_TOKEN", None)
            old_gh = os.environ.pop("GH_TOKEN", None)
            try:
                rc2 = ci_mq_artifact.main([
                    "fetch",
                    "--kind", "web",
                    "--dest", str(root / "dest"),
                    "--github-output", str(gh_out2),
                ])
                self.assertEqual(rc2, 0)
                self.assertIn("hit=false", gh_out2.read_text(encoding="utf-8"))
            finally:
                if old_tok is not None:
                    os.environ["GITHUB_TOKEN"] = old_tok
                if old_gh is not None:
                    os.environ["GH_TOKEN"] = old_gh


if __name__ == "__main__":
    unittest.main()
