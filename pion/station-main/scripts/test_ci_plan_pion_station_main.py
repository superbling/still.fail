#!/usr/bin/env python3
"""Unit tests for pion/station-main/scripts/ci_plan_pion_station_main.py."""
from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import time
import tempfile
import textwrap
import tomllib
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ci_plan_pion_station_main as planner


REPO_ROOT = pathlib.Path(__file__).resolve().parents[3]
WORKFLOW_PATH = REPO_ROOT / ".github/workflows/pion-station-main.yml"


def parse_push_paths(workflow_path: pathlib.Path) -> list[str]:
    lines = workflow_path.read_text(encoding="utf-8").splitlines()
    out: list[str] = []
    in_on = in_push = in_paths = False
    for line in lines:
        if re.match(r"^on:\s*$", line):
            in_on = True
            continue
        if in_on and re.match(r"^\S", line):
            break
        if not in_on:
            continue
        if re.match(r"^  push:\s*$", line):
            in_push = True
            continue
        if in_push and re.match(r"^  \S", line):
            in_push = False
            in_paths = False
            continue
        if not in_push:
            continue
        if re.match(r"^    paths:\s*$", line):
            in_paths = True
            continue
        if in_paths and re.match(r"^    \S", line):
            in_paths = False
            continue
        if in_paths:
            m = re.match(r'^\s+-\s*["\']?([^"\'\s#]+)["\']?', line)
            if m:
                out.append(m.group(1))
    return out


def run_planner(args: list[str], payload: bytes = b"") -> tuple[int, str]:
    """The planner's command line in this process: its exit code and what it printed (a Python started for each costs
    the plan's job half a second). TestCiPlanPionStationMain's --help starts the real one."""
    stdin, out = io.TextIOWrapper(io.BytesIO(payload), encoding="utf-8"), io.StringIO()
    with mock.patch.object(sys, "stdin", stdin), contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
        try:
            code = planner.main(args)
        except SystemExit as e:  # argparse's refusal
            code = e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
    return code, out.getvalue()


class TestPionCas(unittest.TestCase):
    action_dir = REPO_ROOT / ".github/actions/pion-cas"
    action = (action_dir / "action.yml").read_text(encoding="utf-8")

    def step(self, name: str) -> str:
        return self.action.split(f"    - id: {name}\n", 1)[1].split("\n    - ", 1)[0]

    def test_slot_prefix_before_exact_seed(self) -> None:
        restore = self.step("restore")
        self.assertIn("key: ${{ steps.key.outputs.key }}", restore)
        keys = restore.split("restore-keys: |\n", 1)[1]
        self.assertEqual(textwrap.dedent(keys).splitlines(), [
            "${{ steps.key.outputs.prefix }}",
            "${{ steps.key.outputs.seed_key }}",
            "${{ steps.key.outputs.seed_prefix }}",
        ])

    def test_seed_uses_slot_toolchain_and_sources(self) -> None:
        script = textwrap.dedent(self.step("key").split("      run: |\n", 1)[1])
        # hashFiles hashes the concatenated binary file digests in root order.
        toolchain = hashlib.sha256(b"tc").digest()
        tc = hashlib.sha256(toolchain).hexdigest()
        sources = hashlib.sha256(toolchain + hashlib.sha256(b"src").digest()).hexdigest()
        for seed in ("station-host", ""):
            with self.subTest(seed=seed), tempfile.TemporaryDirectory() as tmp:
                root = pathlib.Path(tmp)
                (root / "pion/station").mkdir(parents=True)
                (root / "pion/station/TOOLCHAIN").write_bytes(b"tc")
                (root / "pion/station-host").mkdir()
                (root / "pion/station-host/main.pion").write_bytes(b"src")
                output = root / "output"
                env = dict(os.environ, SLOT="station-host-upkeep", SEED=seed, SCOPE="host",
                           GITHUB_ACTION_PATH=str(self.action_dir),
                           GITHUB_OUTPUT=str(output), GITHUB_ENV=str(root / "env"))
                subprocess.run(["bash", "-eu", "-c", script], cwd=tmp, env=env, check=True)
                values = dict(line.split("=", 1) for line in output.read_text().splitlines())
                self.assertEqual(values["key"], f"pion-cas-v2-station-host-upkeep-{tc}-{sources}")
                self.assertEqual(values["prefix"], f"pion-cas-v2-station-host-upkeep-{tc}-")
                if seed:
                    self.assertEqual(values["seed_key"], f"pion-cas-v2-station-host-{tc}-{sources}")
                    self.assertEqual(values["seed_prefix"], f"pion-cas-v2-station-host-{tc}-")
                else:
                    self.assertNotIn("seed_key", values)
                    self.assertNotIn("seed_prefix", values)


class TestCiPlanPionStationMain(unittest.TestCase):
    def test_force_all(self) -> None:
        res = planner.plan_paths([], force_all=True)
        self.assertTrue(all(res.values()))
        self.assertEqual(planner.portable_targets_of(res), ["linux-x64", "linux-arm64"])

    def test_main_inputs_and_unmapped_fail_open(self) -> None:
        # MAIN_INPUTS paths map to their required groups on push: main.
        for p, expected_key in (
            ("station/native/mesh/src/lib.rs", "host_unit"),
            ("station/test/archive-rs/src/main.rs", "host_unit"),
            (".node-version", "main_unit"),
            ("station/package.json", "host_e2e"),
            ("pion/rules/pion.lock", "host_unit"),
            ("scripts/with-timeout.sh", "host_upkeep"),
        ):
            changed = planner._input_changes([p])
            self.assertIn(expected_key, changed, (p, changed))

        # pion/app/ real compile/run deps match MAIN_INPUTS before MAIN_IGNORED_PREFIXES.
        for p in ("pion/app/native/station_uninstall_test.c", "pion/app/native/station_uninstall.h"):
            nat = planner._input_changes([p])
            self.assertIn("host_unit", nat, (p, nat))
            self.assertIn("host_token", nat, (p, nat))
        # The static guards' inputs open no group on main, as on a pull request (test_guard_inputs_plan_alike_on_every_event).

        # Root/subdir npm manifests and lockfiles map precisely to the jobs calling actions/setup or pnpm --dir cloud.
        self.assertEqual(
            set(planner._input_changes(["package.json"])),
            {"test_harness", "host_unit", "host_portable_x64", "host_e2e", "host_token", "host_engines", "host_rows_parity"},
        )
        for p in (
            "pnpm-lock.yaml",
            "cloud/package.json",
            "cloud/pnpm-lock.yaml",
            "cloud/patches/miniflare.patch",
        ):
            self.assertEqual(set(planner._input_changes([p])), {"host_portable_x64", "host_token"}, p)
        # Mapped non-PR inputs on push: main map to their exact consumer groups instead of failing open.
        for p in (
            "shared/shapes/connect.ts",
            "shared/delta.ts",
            "pion/rules/js/index.mjs",
            "client/i18n/notice-code.ts",
            "client/i18n/notice-edit-vectors.json",
            "station/test/setup-env.mjs",
            "station/test/fixtures/reader-serve/golden.json",
            "station/test/reference/helper.ts",
        ):
            self.assertEqual(set(planner._input_changes([p])), set(planner.NODE_HOST_KEYS), p)
        self.assertEqual(set(planner._input_changes(["station/test/notice-bodies.json"])), {"main_unit"})
        for p in ("station/test/front-wire-golden.json", "station/test/replica-patch-golden.json"):
            self.assertEqual(set(planner._input_changes([p])), {"host_upkeep"}, p)
        self.assertEqual(
            set(planner._input_changes(["pion/sched/vectors/plugin_conformance.json"])),
            {"host_unit", "host_e2e"},
        )
        self.assertEqual(set(planner._input_changes(["station/test/fixtures/thumbs/photo-small.jpg"])), {"host_e2e"})
        self.assertEqual(
            set(planner._input_changes(["station/assets/screens/scrcpy-server"])),
            {"host_unit", "host_upkeep", "host_e2e", "host_portable_x64"},
        )
        for p in ("bin/stillfail", "bin/stillfail.cmd", "bin/stillfail.ps1"):
            self.assertEqual(set(planner._input_changes([p])), {"host_upkeep", "host_e2e"}, p)
        self.assertEqual(
            set(planner._input_changes(["bin/admin-cli.ts"])),
            {"host_upkeep", "host_unit", "host_portable_x64"},
        )

        # Unmapped non-doc paths (incl. unknown future files and unmapped station/test/ helpers) fail open to ALL_WORK_KEYS on push: main.
        for p in (
            "UNKNOWN_ROOT.txt",
            ".github/unknown-script.sh",
            "cloud/unknown.json",
            "scripts/unknown-helper.mjs",
            "shared/unknown/foo.json",
            "station/test/fake-control-plane.ts",
            "station/test/fixtures/unknown.json",
        ):
            unmapped = planner._input_changes([p])
            self.assertEqual(set(unmapped), set(planner.ALL_WORK_KEYS), (p, unmapped))
        # The 5 station/test/*.test.ts suites actually run in pion-station-main.yml and mb-harness.ts stay mapped.
        self.assertEqual(set(planner._input_changes(["station/test/mb-admin-cli.test.ts"])), {"host_unit", "host_portable_x64"})
        self.assertEqual(set(planner._input_changes(["station/test/mb-station-e2e.test.ts"])), {"host_unit"})
        self.assertEqual(set(planner._input_changes(["station/test/mb-fault-lock-and-mesh.test.ts"])), {"host_e2e", "host_portable_x64"})
        self.assertEqual(set(planner._input_changes(["station/test/mb-fault-net-and-backpressure.test.ts"])), {"host_e2e", "host_portable_x64"})
        self.assertEqual(set(planner._input_changes(["station/test/w10-0-station-pion-guards.test.ts"])), set())
        self.assertEqual(
            set(planner._input_changes(["station/test/mb-harness.ts"])),
            {"host_unit", "host_portable_x64", "host_e2e", "host_token", "host_engines", "host_rows_parity"},
        )
        # The shared test support runs every suite that takes it, and on a pull request the unit tests (its vault the
        # token suite too).
        for module, on_pr in (
            ("mesh/endpoint.ts", {"host_unit"}),
            ("vault/crypto.ts", {"host_unit", "host_token"}),
            ("secret-run/seal.ts", {"host_unit"}),
        ):
            for pr, expected in (
                (False, {"host_unit", "host_portable_x64", "host_e2e", "host_token", "host_engines", "host_rows_parity"}),
                (True, on_pr),
            ):
                plan = planner.plan_paths([f"station/test/support/{module}"], pr=pr)
                self.assertEqual({k for k, v in plan.items() if v}, expected, (module, pr))
        # cloud/src/** is mapped (never ignored) and enables host_portable_x64 + host_token.
        self.assertEqual(set(planner._input_changes(["cloud/src/a.ts"])), {"host_portable_x64", "host_token"})
        # The Pion core the side scripts drive (e2e/pion-core-driver.ts, what it imports and builds) runs the real-binary
        # gate and the token check, never ignored as pion/client-core/scripts/ or e2e/ are.
        for p in ("e2e/pion-core-driver.ts", "client/client-auth.ts", "client/delta-apply.ts",
                  "pion/client-core/scripts/build-e2e-stdio.sh", "pion/app/TOOLCHAIN",
                  "pion/client-core/packages/core_runtime/native/core_runtime_stdio.c",
                  "pion/client-core/packages/core_runtime/native/core_secure_e2e.c"):
            self.assertEqual(set(planner._input_changes([p])), {"host_portable_x64", "host_token"}, p)
            self.assertEqual({k for k, v in planner.plan_paths([p]).items() if v}, {"host_portable_x64", "host_token"}, p)
            # (a PR touching it alone runs both too: the portable job's gate drives this core directly)
            self.assertEqual({k for k, v in planner.plan_paths([p], pr=True).items() if v}, {"host_portable_x64", "host_token"}, p)

        # Pure docs, unrelated scripts (MAIN_IGNORED_EXACT), and non-station subpaths not matched by MAIN_INPUTS remain no-ops on push: main.
        self.assertEqual(
            planner._input_changes([
                "docs/development.md",
                "pion/station-host/AGENTS.md",
                "pion/app/packages/sfapp/src/x.pion",
                "pion/ui/src/y.pion",
                "web/src/z.ts",
                "pion/client-core/test/foo.test.mjs",
                "pion/client-core/scripts/check.mjs",
                "e2e/locks.ts",
                "e2e/fake/claude.mjs",
                "pion/fullstack/packages/sffullstack/src/main.pion",
                "client/i18n/catalog/en/web-main.json",
                "cloud/test/foo.test.ts",
                "pion/plugin_sdk/examples/view_main_page_demo/manifest.json",
                "pion/plugin_sdk/packages/plugin_sdk/src/lib.pion",
                "pion/plugin_registry/scripts/check.sh",
                "scripts/plan.sh",
                "scripts/plan-covers.ts",
                "scripts/tokens.ts",
                "scripts/release.sh",
                "scripts/ci-time.ts",
                "scripts/agents-paths.ts",
                "pion/station/scripts/ci_plan_pion_station.py",
                "pion/station/scripts/test_ci_plan_pion_station.py",
                "test/native-missing-plan.test.ts",
                "station/test/airplay-worker.test.ts",
                "station/test/other-node-only.test.mjs",
                "station/test/legacy-unit.test.js",
                "pion/cli/packages/job_cli/src/job_cli_test.pion",
                "cloud/wrangler.jsonc",
                "shared/ops.ts",
                "shared/fixtures/fresh-cases.json",
                "client/i18n/notice-codes.json",
            ]),
            {},
        )
        # scripts/delta.ts (and release-sign.ts -> release-included.ts -> changelog.ts) are used by
        # blackbox-http-signed.test.ts and stay mapped to host_e2e rather than ignored on push: main.
        for p in (
            "scripts/delta.ts",
            "scripts/delta-fast.c",
            "scripts/release-sign.ts",
            "scripts/release-included.ts",
            "scripts/changelog.ts",
        ):
            self.assertEqual(set(planner._input_changes([p])), {"host_e2e"}, p)
        # Station-host-referenced plugin_sdk example manifests and plugin_proto/plugin_registry stay mapped.
        self.assertEqual(
            set(planner._input_changes(["pion/plugin_sdk/examples/sched_vn_affinity/manifest.json"])),
            {"host_unit", "host_upkeep", "host_e2e"},
        )
        self.assertEqual(
            set(planner._input_changes(["pion/plugin_sdk/examples/tool_linear_demo/manifest.json"])),
            set(planner.HOST_RUNTIME_KEYS),
        )

        # Known zero-job test sources under CORE_E2E_PREFIXES / HOST_ONLY_SHARED_PREFIXES do not fail open.
        self.assertEqual(
            planner._input_changes([
                "pion/client-core/packages/sync/src/chat_find_recent_test.pion",
                "pion/client-core/packages/sync/src/profile_foreground_test.pion",
                "pion/base/packages/wire/src/wire_test.pion",
                "pion/plugin_registry/packages/plugin_registry/src/sync_test.pion",
            ]),
            {},
        )
        # Non-test source in the same directory still maps precisely to host_token.
        self.assertEqual(
            set(planner._input_changes(["pion/client-core/packages/sync/src/row_cache.pion"])),
            {"host_token"},
        )
        # SHARED_STATION_PREFIXES test source still maps to main_unit.
        self.assertEqual(
            set(planner._input_changes(["pion/sched/packages/sched_core/sched_test.pion"])),
            {"main_unit"},
        )

        # Other workflow YAMLs are scanned unconditionally by ci-timeouts.py in pion-main-unit (never waking test_harness or launcher_guards).
        # pion-station-main.yml stays workflow-wide + c_shims; scripts/ci-timeouts.py maps to main_unit (not test_harness or launcher_guards).
        self.assertEqual(
            set(planner._input_changes([".github/workflows/pion-ui.yml"])),
            set(),
        )
        self.assertIsNone(planner.LAUNCHER_INPUT.match(".github/workflows/pion-ui.yml"))
        self.assertIsNone(planner.LAUNCHER_INPUT.match("scripts/ci-timeouts.py"))
        self.assertIsNotNone(planner.LAUNCHER_INPUT.match(".github/workflows/pion-station-main.yml"))
        self.assertEqual(
            set(planner._input_changes(["scripts/ci-timeouts.py"])),
            {"main_unit"},
        )
        self.assertEqual(
            set(planner._input_changes([".github/workflows/notes.txt"])),
            set(planner.ALL_WORK_KEYS),
        )
        self.assertEqual(
            set(planner._input_changes([".github/workflows/pion-station-main.yml"])),
            set(planner.ALL_WORK_KEYS) | {"c_shims"},
        )

        # Positive anti-regression checks for matched files inside ignored prefixes and unknown roots.
        self.assertEqual(
            set(planner._input_changes(["pion/client-core/test/fixtures/hub-open.json"])),
            {"host_e2e"},
        )
        for i18n_path in ("client/i18n/catalog/en/station.json", "client/i18n/brand.ts"):
            self.assertEqual(
                set(planner._input_changes([i18n_path])),
                set(planner.ALL_WORK_KEYS),
                i18n_path,
            )
        for cloud_dep in ("cloud/test/dev.ts", "cloud/test/harness.ts", "cloud/test/bundles.ts"):
            self.assertEqual(
                set(planner._input_changes([cloud_dep])),
                {"host_portable_x64", "host_token"},
                cloud_dep,
            )
        self.assertEqual(
            set(planner._input_changes(["unknown_dir/foo.txt"])),
            set(planner.ALL_WORK_KEYS),
        )

    def test_github_actions_main_ignored_and_fail_open_anti_drift(self) -> None:
        wf_text = WORKFLOW_PATH.read_text(encoding="utf-8")
        used_actions = sorted(set(re.findall(r"uses:\s*\./\.github/actions/([A-Za-z0-9_.-]+)", wf_text)))
        self.assertEqual(used_actions, ["apt", "ensure-sqlite-dev", "linux-linker", "node", "pion-cas", "setup"])
        ignored_prefixes = set(planner.MAIN_IGNORED_PREFIXES)
        for name in used_actions:
            prefix = f".github/actions/{name}/"
            self.assertNotIn(prefix, ignored_prefixes, f"used action {name} must not be ignored")
            self.assertEqual(
                set(planner._input_changes([f"{prefix}action.yml"])),
                set(planner.ALL_WORK_KEYS),
                f"used action {name} must trigger all work keys on main",
            )

        actions_dir = REPO_ROOT / ".github/actions"
        existing_actions = sorted(p.name for p in actions_dir.iterdir() if p.is_dir())
        self.assertGreaterEqual(len(existing_actions), len(used_actions))
        for name in existing_actions:
            prefix = f".github/actions/{name}/"
            action_file = f"{prefix}action.yml"
            changed = planner._input_changes([action_file])
            if name in used_actions:
                self.assertTrue(changed, f"used action {name} must map to >=1 group")
            else:
                self.assertIn(prefix, ignored_prefixes, f"unused action {name} must be listed in MAIN_IGNORED_PREFIXES")
                self.assertEqual(changed, {}, f"unused action {name} must be ignored on main")

        self.assertEqual(planner._input_changes([".github/actions/natives/action.yml"]), {})
        self.assertEqual(
            set(planner._input_changes([".github/actions/unknown-future-action/action.yml"])),
            set(planner.ALL_WORK_KEYS),
        )

    def test_root_scripts_main_ignored_and_fail_open_anti_drift(self) -> None:
        wf_text = WORKFLOW_PATH.read_text(encoding="utf-8")
        wf_scripts = sorted(set(re.findall(r"(?<![A-Za-z0-9_/-])scripts/([A-Za-z0-9._-]+)", wf_text)))
        self.assertTrue(wf_scripts, "workflow should reference at least one root script")
        for name in wf_scripts:
            rel = f"scripts/{name}"
            self.assertNotIn(
                rel,
                planner.MAIN_IGNORED_SCRIPT_FILES,
                f"workflow-referenced {rel} must not be in MAIN_IGNORED_SCRIPT_FILES",
            )
            changed = planner._input_changes([rel])
            if rel in planner.GUARD_ONLY_EXACT:
                # (launcher-guards-and-harness runs it by LAUNCHER_INPUT, a work key on no event)
                self.assertIsNotNone(planner.LAUNCHER_INPUT.match(rel), rel)
                self.assertEqual(changed, {}, rel)
                continue
            self.assertTrue(changed, f"workflow-referenced {rel} must trigger >=1 work key")
            self.assertFalse(
                all("fail-open" in reason for reason in changed.values()),
                f"workflow-referenced {rel} must be explicitly mapped, not fail-open",
            )

        scripts_dir = REPO_ROOT / "scripts"
        existing = sorted(p.name for p in scripts_dir.iterdir() if p.is_file())
        self.assertGreaterEqual(len(existing), len(wf_scripts))
        for name in existing:
            rel = f"scripts/{name}"
            changed = planner._input_changes([rel])
            if rel in planner.MAIN_IGNORED_SCRIPT_FILES or rel in planner.MAIN_IGNORED_EXACT or rel in planner.GUARD_ONLY_EXACT:
                self.assertEqual(changed, {}, f"ignored or guard-only script {rel} must map to no groups")
            else:
                self.assertTrue(changed, f"root script {rel} must be mapped or listed in MAIN_IGNORED_SCRIPT_FILES")
                self.assertFalse(
                    all("fail-open" in reason for reason in changed.values()),
                    f"root script {rel} fell through to fail-open; map it or add to MAIN_IGNORED_SCRIPT_FILES",
                )

        self.assertEqual(planner._input_changes(["scripts/plan.sh"]), {})
        self.assertEqual(planner._input_changes(["scripts/tokens.ts"]), {})
        self.assertEqual(
            set(planner._input_changes(["scripts/unknown-future-script.ts"])),
            set(planner.ALL_WORK_KEYS),
        )

    def test_ignored_shared_client_and_github_files_anti_drift(self) -> None:
        # Ignored client-only shared/*.ts and client/*.ts files must have zero references in station or pion/station-*.
        station_specs = (
            "station/test/support/",
            "pion/station-host/",
            "pion/station-main/",
            "pion/station-test-harness/",
            ":(exclude)pion/station-main/scripts/ci_plan_pion_station_main.py",
            ":(exclude)pion/station-main/scripts/test_ci_plan_pion_station_main.py",
        )
        ignored_ts = sorted(planner.MAIN_IGNORED_SHARED_FILES | planner.MAIN_IGNORED_CLIENT_FILES)
        grep_args = ["git", "grep", "-n", "-F"]
        for p in ignored_ts:
            self.assertEqual(planner._input_changes([p]), {}, f"ignored file {p} must map to zero groups")
            grep_args.extend(["-e", p[:-3] if p.endswith(".ts") else p])
        if os.environ.get("PION_STATION_SPARSE_PLAN") != "1":
            self.assertTrue(
                (REPO_ROOT / "station/test/support").is_dir(),
                "station/test/support must be checked out before running git grep anti-drift check",
            )
            grep_args.extend(["--", *station_specs])
            res = subprocess.run(grep_args, cwd=REPO_ROOT, capture_output=True, text=True)
            self.assertEqual(res.returncode, 1, res.stderr or res.stdout)
            self.assertEqual(
                res.stdout.strip(),
                "",
                f"ignored shared/client file is now referenced by station/pion-station; map it instead of ignoring:\n{res.stdout}",
            )

        # Ignored top-level .github/* files must have zero references in pion-station-main.yml.
        wf_text = WORKFLOW_PATH.read_text(encoding="utf-8")
        for p in sorted(planner.MAIN_IGNORED_GITHUB_FILES):
            self.assertEqual(planner._input_changes([p]), {}, f"ignored github file {p} must map to zero groups")
            self.assertNotIn(p, wf_text, f"ignored {p} is referenced in pion-station-main.yml")

        # Every exact ignored path and representative path under each ignored prefix returns {}.
        for p in sorted(planner.MAIN_IGNORED_EXACT):
            self.assertEqual(planner._input_changes([p]), {}, f"MAIN_IGNORED_EXACT entry {p} must return {{}}")
        for p in (
            ".agents/skills/ste-writing/SKILL.md",
            ".githooks/pre-commit",
            "station/native/helper/main.c",
            "station/native/screen/main.swift",
            "station/native/screen-linux/main.c",
            "station/side/pion-scale-gate.test.ts",
            "station/docker/Dockerfile",
            "station/l4es/setup.sh",
            "station/tools/inspect.ts",
            "station/test/golden-corpus/claude.jsonl",
            "pion/rules/proofs/lock.lean",
            "pion/rules/protocol/lock.spthy",
            "pion/rules/scripts/check.sh",
            "pion/rules/test/smoke.ts",
            "pion/tools/apptools/src/main.pion",
            "pion/sched/packages/sched_cli/src/main.pion",
            "pion/sched/scripts/check.sh",
            "pion/station/docs/notes.md",
            "cloud/l4es/deploy.sh",
            "cloud/selfhost/compose.yml",
            "cloud/dht-node/main.rs",
            "cloud/side/probe.ts",
            "cloud/migrations/001.sql",
            "cloud/status/index.ts",
            "client/iroh-wasm/src/lib.rs",
            "client/math/src/lib.rs",
            "client/fixtures/sample.json",
        ):
            self.assertEqual(planner._input_changes([p]), {}, f"ignored prefix sample {p} must return {{}}")

    def test_host_unit_test_only_skips_heavy_suites(self) -> None:
        res = planner.plan_paths(["pion/station-host/host_vault/src/vault_test.pion"])
        self.assertTrue(res["host_unit"])
        self.assertFalse(res["c_shims"])
        self.assertFalse(res["main_unit"])
        self.assertFalse(res["test_harness"])
        self.assertFalse(res["host_upkeep"])
        self.assertFalse(res["host_portable_x64"])
        self.assertFalse(res["host_portable_arm64"])
        self.assertFalse(res["host_e2e"])
        self.assertFalse(res["host_token"])
        self.assertFalse(res["host_engines"])
        self.assertEqual(planner.portable_targets_of(res), [])

        for path in (
            "pion/station-host/host_mesh/src/peer_test.pion",
            "pion/station-host/host_upkeep/src/resources_shell_share_parity_test.pion",
            "pion/station-host/host_connects/src/slack_test.pion",
        ):
            r_up = planner.plan_paths([path])
            self.assertTrue(r_up["host_upkeep"], path)
            self.assertTrue(r_up["host_unit"], path)
            self.assertFalse(r_up["host_e2e"], path)
            self.assertFalse(r_up["host_portable_x64"], path)

    def test_host_production_source_skips_main_unit_and_harness(self) -> None:
        res = planner.plan_paths(["pion/station-host/host_sessions/src/app.pion"])
        self.assertFalse(res["c_shims"])
        self.assertFalse(res["main_unit"])
        self.assertFalse(res["test_harness"])
        for k in planner.HOST_RUNTIME_KEYS:
            self.assertTrue(res[k], k)
        self.assertEqual(planner.portable_targets_of(res), ["linux-x64", "linux-arm64"])

    def test_plugin_packages_the_host_links_run_the_host_jobs(self) -> None:
        for path in [
            "pion/plugin_registry/packages/plugin_registry/src/sync.pion",
            "pion/plugin_sdk/packages/plugin_proto/src/manifest.pion",
            "pion/sched/packages/sched_plugin/src/runtime.pion",
            "pion/sched/packages/sched_plugin/pion.toml",
        ]:
            res = planner.plan_paths([path])
            self.assertFalse(res["main_unit"], path)
            self.assertFalse(res["test_harness"], path)
            for k in planner.HOST_RUNTIME_KEYS:
                self.assertTrue(res[k], path + " " + k)
        res = planner.plan_paths(["pion/plugin_registry/packages/plugin_registry/src/sync_test.pion"])
        for k in planner.HOST_RUNTIME_KEYS:
            self.assertFalse(res[k], k)

    def test_every_package_and_manifest_the_station_builds_from_runs_the_host_jobs(self) -> None:
        # One path each of what stillfail-station-pion's key took in (test/native-pion-closure.test.ts walks them all).
        for path in [
            "pion/station/pion.toml",
            "pion/base/pion.toml",
            "pion/sched/pion.toml",
            "pion/plugin_registry/pion.toml",
            "pion/base/packages/wire/src/wire.pion",
            "pion/base/packages/wire/pion.toml",
            "pion/sched/packages/sched_plugin/src/runtime.pion",
        ]:
            res = planner.plan_paths([path])
            for k in planner.HOST_RUNTIME_KEYS:
                self.assertTrue(res[k], path + " " + k)
        # wire is the client core's too, and its tests change no binary.
        self.assertTrue(planner.plan_paths(["pion/base/packages/wire/src/wire.pion"])["host_token"])
        res = planner.plan_paths(["pion/base/packages/wire/src/wire_test.pion"])
        for k in planner.HOST_RUNTIME_KEYS:
            self.assertFalse(res[k], k)
        # The manifests of the workspaces the station-main packages resolve through run those too.
        for path in ["pion/station/pion.toml", "pion/base/pion.toml"]:
            res = planner.plan_paths([path])
            self.assertTrue(res["main_unit"], path)
            self.assertTrue(res["test_harness"], path)

    def test_hub_open_contract_runs_the_station_streams(self) -> None:
        res = planner.plan_paths(["pion/client-core/test/fixtures/hub-open.json"])
        self.assertTrue(res["host_e2e"], res)
        self.assertEqual([k for k, v in res.items() if v], ["host_e2e"])
        workflow = (REPO_ROOT / ".github/workflows/pion-station-main.yml").read_text(encoding="utf-8")
        self.assertIn('      - "pion/client-core/test/fixtures/hub-open.json"\n', workflow)

    def test_host_e2e_shard_isolation(self) -> None:
        r_eng = planner.plan_paths(["pion/station-host/tests/e2e/cross-engine-front-stall.test.ts"])
        self.assertTrue(r_eng["host_engines"])
        self.assertFalse(r_eng["host_e2e"])
        self.assertFalse(r_eng["host_token"])
        self.assertFalse(r_eng["host_portable_x64"])

        r_tok = planner.plan_paths(["station/side/claude-token-e2e.ts"])
        self.assertTrue(r_tok["host_token"])
        self.assertFalse(r_tok["host_engines"])
        self.assertFalse(r_tok["host_e2e"])

        # (rows_parity's comparer's own tests run in station-host-token alone)
        r_cmp = planner.plan_paths(["pion/station-host/tests/e2e/rows-parity-compare.test.ts"])
        self.assertEqual([k for k, v in r_cmp.items() if v], ["host_token"])

        for path in (
            "pion/station-host/tests/peers.mjs",
            "pion/station-host/tests/lifecycle.mjs",
            "pion/station-host/tests/log_stall.mjs",
            "pion/station-host/tests/cards.mjs",
            "pion/station-host/tests/events.mjs",
            "pion/station-host/tests/uploads.mjs",
            "pion/station-host/tests/slack_cards.mjs",
            "pion/station-host/tests/plugin_mcp.mjs",
            "pion/station-host/tests/rig_tunnel.mjs",
            "pion/station-host/tests/r2-regressions.test.ts",
            "pion/station-host/tests/e2e/live-accounts-handover.test.ts",
            "pion/station-host/tests/e2e/live-p5-3.test.ts",
        ):
            r_live = planner.plan_paths([path])
            self.assertTrue(r_live["host_unit"], path)
            self.assertFalse(r_live["host_e2e"], path)
            self.assertFalse(r_live["host_token"], path)
            self.assertFalse(r_live["host_engines"], path)
            self.assertIn("host_unit", planner._input_changes([path]), path)
            self.assertFalse(planner._hard_cache_input("host_linux_bin", path), path)
            self.assertFalse(planner._soft_cache_input("host_linux_bin", path), path)

        for pr in (False, True):
            r_cp = planner.plan_paths(["station/test/child-processes.ts"], pr=pr)
            self.assertTrue(r_cp["host_unit"], pr)
            self.assertTrue(r_cp["host_engines"], pr)
        self.assertEqual(set(planner._input_changes(["station/test/child-processes.ts"])), {"host_unit", "host_engines"})

        r_e2e = planner.plan_paths(["station/test/mb-fault-lock-and-mesh.test.ts"])
        self.assertTrue(r_e2e["host_e2e"])
        self.assertFalse(r_e2e["host_token"])
        self.assertFalse(r_e2e["host_engines"])

        # Shared fixture under pion/station-host/tests/ fails open across host suites.
        r_fix = planner.plan_paths(["pion/station-host/tests/claude_fixture.mjs"])
        self.assertTrue(r_fix["host_unit"])
        self.assertTrue(r_fix["host_e2e"])
        self.assertTrue(r_fix["host_token"])
        self.assertTrue(r_fix["host_engines"])
        self.assertFalse(r_fix["host_portable_arm64"])

    def test_ci_node_tmp_runs_host_unit_tests(self) -> None:
        # The tmpfs TMPDIR station-host, station-host-sessions and station-host-upkeep run the host's unit tests in.
        for pr in (False, True):
            res = planner.plan_paths(["pion/client-core/test/ci-node-tmp.sh"], pr=pr)
            self.assertTrue(res["host_unit"], pr)
            self.assertTrue(res["host_upkeep"], pr)
            for k in ("host_e2e", "host_portable_x64", "host_portable_arm64", "host_token", "host_engines",
                      "host_rows_parity", "main_unit", "test_harness", "c_shims"):
                self.assertFalse(res[k], (pr, k))

    def test_host_upkeep_tests(self) -> None:
        r_js = planner.plan_paths(["pion/station-host/host_upkeep/tests/integration.mjs"])
        self.assertTrue(r_js["host_upkeep"])
        self.assertFalse(r_js["host_unit"])
        self.assertFalse(r_js["host_e2e"])

        r_pion = planner.plan_paths(["pion/station-host/host_upkeep/tests/contract/src/connects.pion"])
        self.assertTrue(r_pion["host_upkeep"])
        self.assertTrue(r_pion["host_unit"])
        self.assertFalse(r_pion["host_e2e"])

    def test_host_contract_suites_map_to_host_upkeep(self) -> None:
        for path in (
            "pion/station-host/host_connects/tests/src/main.pion",
            "pion/station-host/host_devices/tests/integration/src/main.pion",
            "pion/station-host/host_mesh/integration/src/main.pion",
            "pion/station-host/host_vault/tests/src/main.pion",
            "pion/station-host/host_plugins/tests/src/main.pion",
            "pion/station-host/tests/runtime/src/main.pion",
            "pion/station-host/tests/streams/src/main.pion",
            "pion/station-host/tests/hub_rig/src/main.pion",
        ):
            res = planner.plan_paths([path])
            self.assertTrue(res["host_upkeep"], path)
            self.assertTrue(res["host_unit"], path)
            self.assertFalse(res["host_e2e"], path)
            self.assertFalse(res["host_token"], path)
            self.assertFalse(res["host_engines"], path)
            self.assertFalse(res["host_portable_x64"], path)

        r_hr_js = planner.plan_paths(["pion/station-host/tests/hub_rig/foo.test.mjs"])
        self.assertTrue(r_hr_js["host_upkeep"])
        self.assertFalse(r_hr_js["host_unit"])
        self.assertFalse(r_hr_js["host_e2e"])

        r_nat = planner.plan_paths(["scripts/acquire-pipeline-natives.sh"])
        self.assertTrue(r_nat["host_upkeep"])
        self.assertTrue(r_nat["host_unit"])

    def test_last_node_release_runs_what_hands_over_from_it(self) -> None:
        for pr in (False, True):
            res = planner.plan_paths(["scripts/last-node-release.sh"], pr=pr)
            self.assertTrue(res["host_engines"], pr)
            self.assertTrue(res["host_rows_parity"], pr)
            self.assertFalse(res["host_e2e"], pr)

    def test_runner_runs_host_runtime(self) -> None:
        res = planner.plan_paths(["pion/runner/packages/stillfail_runner/src/main.pion"])
        for key in planner.HOST_RUNTIME_KEYS:
            self.assertTrue(res[key], key)

    def test_cli_runs_the_host_jobs_given_stillfail_cli(self) -> None:
        res = planner.plan_paths(["pion/cli/packages/job_cli/src/job_cli.pion"])
        self.assertTrue(res["host_unit"])
        self.assertTrue(res["host_upkeep"])
        self.assertFalse(res["host_e2e"])
        only_test = planner.plan_paths(["pion/cli/packages/job_cli/src/job_cli_test.pion"])
        self.assertFalse(only_test["host_unit"])
        self.assertFalse(only_test["host_upkeep"])

    def test_launcher_only_runs_x64_real_e2e_token_engines(self) -> None:
        for pr in (False, True):
            res = planner.plan_paths(["pion/launcher/launcher/src/run.pion"], pr=pr)
            self.assertTrue(res["host_portable_x64"], f"pr={pr}")
            self.assertTrue(res["host_token"], f"pr={pr}")
            self.assertTrue(res["host_engines"], f"pr={pr}")
            self.assertEqual(res["host_rows_parity"], not pr, f"pr={pr}")
            self.assertFalse(res["host_portable_arm64"], f"pr={pr}")
            self.assertFalse(res["host_unit"], f"pr={pr}")
            self.assertFalse(res["main_unit"], f"pr={pr}")
            self.assertFalse(res["test_harness"], f"pr={pr}")
            self.assertEqual(planner.portable_targets_of(res), ["linux-x64"], f"pr={pr}")

        # Standalone blackbox test crates must not trigger heavy host_* jobs,
        # while launcher blackbox still matches LAUNCHER_INPUT for station_flags guards.
        for path in (
            "pion/launcher/tests/blackbox/tests/launcher.rs",
            "pion/runner/tests/blackbox/tests/runner.rs",
        ):
            for pr in (False, True):
                res = planner.plan_paths([path], pr=pr)
                self.assertFalse(any(res.values()), f"{path} pr={pr}: {res}")
        self.assertIsNotNone(planner.LAUNCHER_INPUT.match("pion/launcher/tests/blackbox/tests/launcher.rs"))
        # Mixed with an indirect test support change on a PR, launcher blackbox must not act as a PR-direct trigger.
        mixed = planner.plan_paths(
            ["pion/launcher/tests/blackbox/tests/launcher.rs", "station/test/support/mesh/endpoint.ts"],
            pr=True,
        )
        self.assertFalse(mixed["host_portable_x64"])
        self.assertFalse(mixed["host_token"])
        self.assertFalse(mixed["host_engines"])
        self.assertFalse(mixed["host_rows_parity"])

    def test_real_e2e_gate_suites_enable_x64_portable(self) -> None:
        res = planner.plan_paths(["scripts/pion-station-e2e-gate.mjs"])
        self.assertTrue(res["host_portable_x64"])
        self.assertFalse(res["host_portable_arm64"])
        self.assertFalse(res["host_e2e"])
        self.assertEqual(planner.portable_targets_of(res), ["linux-x64"])

        r_cli = planner.plan_paths(["station/test/mb-admin-cli.test.ts"])
        self.assertTrue(r_cli["host_unit"])
        self.assertTrue(r_cli["host_portable_x64"])
        self.assertFalse(r_cli["host_portable_arm64"])

        for fault_suite in (
            "station/test/mb-fault-lock-and-mesh.test.ts",
            "station/test/mb-fault-net-and-backpressure.test.ts",
        ):
            r_flt = planner.plan_paths([fault_suite])
            self.assertTrue(r_flt["host_e2e"], fault_suite)
            self.assertTrue(r_flt["host_portable_x64"], fault_suite)
            self.assertFalse(r_flt["host_portable_arm64"], fault_suite)

    def test_station_test_harness_only(self) -> None:
        res = planner.plan_paths(["pion/station-test-harness/packages/station_test_harness/src/main.pion"])
        self.assertTrue(res["test_harness"])
        self.assertFalse(res["main_unit"])
        self.assertFalse(res["host_unit"])
        self.assertFalse(res["host_e2e"])

    def test_codecgen_only(self) -> None:
        res = planner.plan_paths(["pion/tools/codecgen/src/main.pion"])
        self.assertTrue(res["main_unit"])
        self.assertTrue(res["host_unit"])
        self.assertFalse(res["test_harness"])
        self.assertFalse(res["host_e2e"])

    def test_codecgen_rt_runs_what_links_it(self) -> None:
        res = planner.plan_paths(["pion/tools/codecgen/packages/codecgen_rt/src/codecgen_rt.pion"])
        self.assertTrue(res["main_unit"])
        for k in planner.HOST_RUNTIME_KEYS:
            self.assertTrue(res[k], k)
        self.assertFalse(res["test_harness"])
        ws = planner.plan_paths(["pion/tools/codecgen/pion.toml"])
        for k in planner.HOST_RUNTIME_KEYS:
            self.assertTrue(ws[k], k)
        gen = planner.plan_paths(["pion/tools/codecgen/packages/codecgen/src/emit.pion"])
        self.assertTrue(gen["main_unit"])
        self.assertTrue(gen["host_unit"])
        self.assertFalse(gen["host_e2e"])
        self.assertFalse(gen["host_upkeep"])

    def test_station_main_test_only(self) -> None:
        res = planner.plan_paths(["pion/station-main/packages/station_ops/src/foo_test.pion"])
        self.assertTrue(res["main_unit"])
        self.assertFalse(res["test_harness"])
        self.assertFalse(res["host_unit"])

    def test_station_main_prod_enables_all_runtime(self) -> None:
        res = planner.plan_paths(["pion/station-main/packages/station_store/src/schema.pion"])
        for k in planner.ALL_WORK_KEYS:
            self.assertTrue(res[k], k)
        self.assertFalse(res["c_shims"])

    def test_sched_core_runs_what_links_it(self) -> None:
        # The station host links pion/sched's sched_core: a change to it runs the host's checks as one to a package
        # of its own does, its tests alone only this workspace's unit job; the CLI beside it is not the station's.
        res = planner.plan_paths(["pion/sched/packages/sched_core/src/decide.pion"])
        for k in planner.ALL_WORK_KEYS:
            self.assertTrue(res[k], k)
        res = planner.plan_paths(["pion/sched/packages/sched_core/sched_test.pion"])
        self.assertTrue(res["main_unit"])
        self.assertFalse(res["host_unit"])
        self.assertFalse(res["host_e2e"])
        res = planner.plan_paths(["pion/sched/packages/sched_cli/src/main.pion"])
        self.assertFalse(any(res.values()))

    def test_guards_only_files_enable_zero_heavy_jobs(self) -> None:
        # Guard files enable zero heavy host/main jobs; ci-timeouts.py runs unconditionally in pion-main-unit.
        for path in ("scripts/check.sh", "scripts/mesh-base.ts", "scripts/ci-timeouts.py", "station/test/w10-0-station-pion-guards.test.ts"):
            res = planner.plan_paths([path])
            self.assertFalse(any(res.values()), f"{path} should not trigger heavy host/main jobs: {res}")
        for path in ("scripts/check.sh", "scripts/mesh-base.ts", "station/test/w10-0-station-pion-guards.test.ts"):
            self.assertIsNotNone(planner.LAUNCHER_INPUT.match(path), path)
        self.assertIsNone(planner.LAUNCHER_INPUT.match("scripts/ci-timeouts.py"))
        # A file of a directory the guards read whole: the pattern ends at the path's end.
        for path in ("station/test/support/mesh/wire.ts", "station/test/support/mesh/endpoint.ts",
                     "pion/station-main/packages/mesh_wire/src/wire.pion", "pion/station-main/packages/mesh_door/pion.toml",
                     "pion/station-main/packages/mesh_accept/src/accept.pion"):
            self.assertIsNotNone(planner.LAUNCHER_INPUT.match(path), path)
        for path in ("station/test/support/meshed.ts", "station/test/support/store/fresh.ts",
                     "pion/station-main/packages/mesh_wired/src/a.pion"):
            self.assertIsNone(planner.LAUNCHER_INPUT.match(path), path)

    def test_guard_inputs_plan_alike_on_every_event(self) -> None:
        # The static guards' inputs run launcher-guards-and-harness alone, on a pull request, in the merge queue and on
        # push: main alike: a group main alone opened for them (station-host once, for a copy of the guards) went red
        # on main after the pull request and the merge queue had passed without it.
        for p in planner.GUARD_ONLY_EXACT:
            self.assertIsNotNone(planner.LAUNCHER_INPUT.match(p), p)
            for kw in ({}, {"pr": True}, {"queue_only": True}):
                res = planner.plan_paths([p], **kw)
                self.assertFalse(any(res.values()), (p, kw, res))
            # (matched, so it does not fail open either)
            self.assertEqual(planner._input_changes([p]), {}, p)

    def test_station_support_alongside_host_test_covers_cross_engine(self) -> None:
        res = planner.plan_paths(["station/test/support/mesh/endpoint.ts", "pion/station-host/host_mesh/src/foo_test.pion"])
        self.assertTrue(res["host_unit"])
        self.assertTrue(res["host_portable_x64"])
        self.assertTrue(res["host_e2e"])
        self.assertTrue(res["host_token"])
        self.assertTrue(res["host_engines"])
        self.assertFalse(res["main_unit"])
        self.assertFalse(res["test_harness"])
        self.assertFalse(res["host_portable_arm64"])

    def test_client_core_runs_the_core_against_the_host_alone(self) -> None:
        # (tests/e2e/core-station.test.ts in station-host-token builds the real client core from these)
        for p in (
            "pion/client-core/packages/sync/src/hub_wire.pion",
            "pion/client-core/packages/core_runtime/native/core_runtime_bridge.c",
            "pion/client-core/pion.lock",
            "pion/base/packages/shell/src/net_ops.pion",
            "pion/base/packages/mesh/src/link.pion",
            "pion/client-core/packages/core_abi/native/core_api.h",
            "pion/station-host/tests/e2e/core-station.test.ts",
            "pion/station-host/tests/e2e/core-station-harness.ts",
            "pion/client-core/test/fb241-core-pion-e2e.test.mjs",
        ):
            res = planner.plan_paths([p])
            self.assertEqual(res, {k: k == "host_token" for k in planner.ALL_BOOL_KEYS}, p)
        # (its tests are pion-ui.yml's, not the host's)
        for p in ("pion/client-core/packages/sync/src/hub_wire_test.pion", "pion/client-core/test/live-contract-hub.mjs"):
            self.assertFalse(any(planner.plan_paths([p]).values()), p)
        # (non-runtime leaf packages under pion/client-core/packages/ do not trigger host_token or fail open on main)
        for prefix in planner.CORE_E2E_NON_RUNTIME_PACKAGES:
            sample = f"{prefix}src/main.pion"
            self.assertFalse(any(planner.plan_paths([sample]).values()), sample)
            self.assertEqual(planner._input_changes([sample]), {}, sample)
        # (unknown future package under pion/client-core/packages/ still fails open to host_token)
        future_pkg = "pion/client-core/packages/future_runtime_dep/src/lib.pion"
        self.assertEqual(
            planner.plan_paths([future_pkg]),
            {k: k == "host_token" for k in planner.ALL_BOOL_KEYS},
        )
        self.assertEqual(set(planner._input_changes([future_pkg])), {"host_token"})
        # (base_codec, which the station links too, keeps running everything it did)
        self.assertTrue(planner.plan_paths(["pion/base/packages/base_codec/src/json.pion"])["main_unit"])

    def test_core_e2e_non_runtime_packages_anti_drift(self) -> None:
        pkgs_dir = (REPO_ROOT / "pion/client-core/packages").resolve()
        dir_by_pkg_name: dict[str, str] = {}
        raw_deps_by_dir: dict[str, tuple[pathlib.Path, dict[str, object]]] = {}
        for pkg_dir in sorted(pkgs_dir.iterdir()):
            manifest = pkg_dir / "pion.toml"
            if not manifest.is_file():
                continue
            data = tomllib.loads(manifest.read_text(encoding="utf-8"))
            pkg_name = data["package"]["name"]
            dir_by_pkg_name[pkg_name] = pkg_dir.name
            raw_deps_by_dir[pkg_dir.name] = (pkg_dir, data.get("dependencies", {}))

        closure: set[str] = {"core_runtime", "core_runtime_direct"}
        stack = list(closure)
        while stack:
            cur = stack.pop()
            pkg_dir, deps = raw_deps_by_dir.get(cur, (pkgs_dir, {}))
            for dep_name, spec in deps.items():
                target_dir: str | None = None
                if isinstance(spec, dict) and isinstance(spec.get("path"), str):
                    resolved = (pkg_dir / spec["path"]).resolve()
                    try:
                        rel = resolved.relative_to(pkgs_dir)
                    except ValueError:
                        rel = None
                    if rel is not None and len(rel.parts) == 1:
                        target_dir = rel.parts[0]
                if target_dir is None:
                    target_dir = dir_by_pkg_name.get(dep_name)
                if target_dir and target_dir not in closure:
                    closure.add(target_dir)
                    stack.append(target_dir)

        for prefix in planner.CORE_E2E_NON_RUNTIME_PACKAGES:
            self.assertTrue(prefix.startswith("pion/client-core/packages/") and prefix.endswith("/"), prefix)
            dir_name = prefix[len("pion/client-core/packages/"):-1]
            self.assertIn(dir_name, raw_deps_by_dir, f"excluded package {dir_name} no longer exists")
            self.assertNotIn(
                dir_name,
                closure,
                f"excluded package {dir_name} is now in core_runtime's transitive dependency closure",
            )

    def test_docs_and_unrelated_paths_are_noops(self) -> None:
        res = planner.plan_paths(["pion/station-host/AGENTS.md", "docs/development.md"])
        self.assertFalse(any(res.values()))

    def test_workflow_file_enables_everything(self) -> None:
        res = planner.plan_paths([".github/workflows/pion-station-main.yml"])
        self.assertTrue(all(res.values()))

    def test_every_workflow_push_path_is_accounted_for(self) -> None:
        # Guard-only paths intentionally run in launcher-guards-and-harness (or unconditionally in pion-main-unit for ci-timeouts.py).
        guard_only = {
            "station/test/w10-0-station-pion-guards.test.ts",
            "scripts/check.sh",
            "scripts/mesh-base.ts",
            "scripts/ci-timeouts.py",
        }
        patterns = parse_push_paths(WORKFLOW_PATH)
        self.assertGreater(len(patterns), 20)
        for pat in patterns:
            if pat in guard_only:
                continue
            sample = pat.replace("**", "pkg/src/file.pion").replace("*", "x")
            res = planner.plan_paths([sample])
            self.assertTrue(
                any(res.values()),
                f"on.push.paths entry {pat!r} (sample {sample!r}) did not enable any job",
            )

    def test_workflow_job_files_and_gate_suites_map_to_expected_jobs(self) -> None:
        wf_text = WORKFLOW_PATH.read_text(encoding="utf-8")
        # Extract each top-level job block in pion-station-main.yml.
        job_blocks: dict[str, str] = {}
        cur_job: str | None = None
        cur_lines: list[str] = []
        in_jobs = False
        for line in wf_text.splitlines():
            if re.match(r"^jobs:\s*$", line):
                in_jobs = True
                continue
            if not in_jobs:
                continue
            m = re.match(r"^  ([a-zA-Z0-9_-]+):\s*$", line)
            if m:
                if cur_job is not None:
                    job_blocks[cur_job] = "\n".join(cur_lines)
                cur_job = m.group(1)
                cur_lines = []
            elif cur_job is not None:
                cur_lines.append(line)
        if cur_job is not None:
            job_blocks[cur_job] = "\n".join(cur_lines)

        job_to_key = {
            "station-host": "host_unit",
            # (host_upkeep's Node suites run in station-host-sessions, under the same key as station-host-upkeep)
            "station-host-sessions": "host_upkeep",
            "station-host-e2e": "host_e2e",
            "station-host-token": "host_token",
            "station-host-engines": "host_engines",
            "station-host-rows-parity": "host_rows_parity",
        }
        path_re = re.compile(
            r"(?:pion/station-host/(?:tests|host_upkeep/tests)/[A-Za-z0-9_./-]+\.(?:test\.ts|mjs)"
            r"|station/(?:test|side)/[A-Za-z0-9_./-]+\.(?:test\.ts|ts))"
        )
        manifest = "pion/station-host/tests/ci-tap-suites"
        for ext in (".json", ".mjs"):
            plan = planner.plan_paths([manifest + ext])
            self.assertEqual(
                {key for key, enabled in plan.items() if enabled},
                {"host_unit", "host_e2e", "host_token", "host_engines", "host_rows_parity"},
                manifest + ext,
            )
        suites = json.loads((REPO_ROOT / (manifest + ".json")).read_text(encoding="utf-8"))
        used = set()
        for job_name, expected_key in job_to_key.items():
            block = job_blocks[job_name]
            # Strip YAML comments before scanning referenced test files.
            code_lines = [ln.split("#", 1)[0] for ln in block.splitlines()]
            code = "\n".join(code_lines)
            found = set(path_re.findall(code))
            # Expand the suite references in this job, including the matrix and the engine loops.
            names = re.findall(r"load_suite ([\w-]+:[\w-]+)", code)
            if job_name == "station-host-e2e":
                self.assertIn('load_suite "e2e:$suite"', code)
                shards = re.findall(r"- shard: (\S+)(?:\n +suites: (.+))?", code)
                self.assertCountEqual(
                    [f"{job_name} ({shard})" for shard, _ in shards],
                    planner.GROUP_RUNS[expected_key],
                )
                for shard, group in shards:
                    if not shard.startswith("blackbox-"):
                        names.extend("e2e:" + name for name in (group or shard).split())
                self.assertCountEqual(names, [name for name in suites if name.startswith("e2e:")])
            if 'node "$helper" list engines: > "$RUNNER_TEMP/engines"' in code:
                names.extend(name for name in suites if name.startswith("engines:"))
            for name in names:
                found.update(suites[name]["files"])
            used.update(names)
            self.assertTrue(found, f"expected referenced test files in {job_name}")
            for ref in sorted(found):
                if ref == "station/test/setup-env.mjs":
                    continue
                res = planner.plan_paths([ref])
                self.assertTrue(
                    res[expected_key],
                    f"{job_name} runs {ref!r}, but planner did not enable {expected_key}: {res}",
                )

        self.assertEqual(used, set(suites))

        # Every file in scripts/pion-station-e2e-gate.mjs SUITES must enable host_portable_x64.
        gate_text = (REPO_ROOT / "scripts/pion-station-e2e-gate.mjs").read_text(encoding="utf-8")
        suites_block = gate_text.split("export const SUITES", 1)[1].split("export const QUARANTINED_SUITES", 1)[0]
        gate_files = re.findall(r'file:\s*"([^"]+)"', suites_block)
        self.assertGreaterEqual(len(gate_files), 4)
        for gf in gate_files:
            res = planner.plan_paths([gf])
            self.assertTrue(
                res["host_portable_x64"],
                f"pion-station-e2e-gate.mjs SUITES runs {gf!r}, but planner did not enable host_portable_x64: {res}",
            )

    def test_group_run_steps_appear_once_in_workflow(self) -> None:
        wf_text = WORKFLOW_PATH.read_text(encoding="utf-8")
        job_blocks: dict[str, str] = {}
        cur_job: str | None = None
        cur_lines: list[str] = []
        in_jobs = False
        for line in wf_text.splitlines():
            if re.match(r"^jobs:\s*$", line):
                in_jobs = True
                continue
            if not in_jobs:
                continue
            m = re.match(r"^  ([a-zA-Z0-9_-]+):\s*$", line)
            if m:
                if cur_job is not None:
                    job_blocks[cur_job] = "\n".join(cur_lines)
                cur_job = m.group(1)
                cur_lines = []
            elif cur_job is not None:
                cur_lines.append(line)
        if cur_job is not None:
            job_blocks[cur_job] = "\n".join(cur_lines)

        def step_names_of(block: str) -> list[str]:
            names: list[str] = []
            for raw in block.splitlines():
                m = re.match(r"^      (?:- name|  name):\s*(.+?)\s*$", raw)
                if not m:
                    continue
                val = m.group(1)
                if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                    val = val[1:-1]
                names.append(val)
            return names

        expected_steps: dict[str, set[str]] = {
            "pion-main-unit": {planner.PLAN_STEP, planner.MAIN_UNIT_STEP, planner.C_SHIMS_LINUX_STEP},
            "launcher-guards-and-harness": {planner.HARNESS_GATE_STEP, planner.HARNESS_RUN_STEP},
        }
        for runs in planner.GROUP_RUNS.values():
            for run_name, gated in runs.items():
                if gated:
                    expected_steps.setdefault(planner.job_of(run_name), set()).update(gated)

        for job_name, names in sorted(expected_steps.items()):
            step_names = step_names_of(job_blocks[job_name])
            for name in sorted(names):
                self.assertEqual(
                    step_names.count(name),
                    1,
                    f"{job_name}: step {name!r} appeared {step_names.count(name)} times (expected 1)",
                )

        # Toolchain cache/restore twins must have distinct names and gate on RUN_HARNESS in launcher-guards-and-harness.
        for job_name in ("pion-main-unit", "launcher-guards-and-harness"):
            step_names = step_names_of(job_blocks[job_name])
            self.assertEqual(step_names.count("Cache pinned Pion toolchain"), 1, job_name)
            self.assertEqual(step_names.count("Restore pinned Pion toolchain"), 1, job_name)
        lgh_steps = re.split(r"^(?=      - )", job_blocks["launcher-guards-and-harness"], flags=re.M)
        for label in ("Cache pinned Pion toolchain", "Restore pinned Pion toolchain"):
            hit = [s for s in lgh_steps if f"name: {label}" in s]
            self.assertEqual(len(hit), 1, label)
            self.assertIn("env.RUN_HARNESS == 'true'", hit[0], label)

        # ci-timeouts.py runs unconditionally in pion-main-unit (with /.github/workflows/*.yml) and not in launcher-guards-and-harness.
        pmu_block = job_blocks["pion-main-unit"]
        self.assertIn("/.github/workflows/*.yml", pmu_block)
        pmu_steps = re.split(r"^(?=      - )", pmu_block, flags=re.M)
        timeout_steps = [s for s in pmu_steps if "python3 scripts/ci-timeouts.py" in s]
        self.assertEqual(len(timeout_steps), 1, timeout_steps)
        self.assertNotRegex(timeout_steps[0], re.compile(r"^\s+(?:-\s+)?if:", re.M), "ci-timeouts.py step must be unconditional")
        self.assertNotIn("ci-timeouts.py", job_blocks["launcher-guards-and-harness"])

    def test_job_problem_rejects_duplicate_step_names(self) -> None:
        dup_mixed = [{
            "name": "launcher-guards-and-harness",
            "status": "completed",
            "conclusion": "success",
            "steps": [
                {"name": "Cache pinned Pion toolchain", "conclusion": "skipped"},
                {"name": "Cache pinned Pion toolchain", "conclusion": "success"},
                {"name": planner.HARNESS_RUN_STEP, "conclusion": "success"},
            ],
        }]
        self.assertEqual(
            planner._job_problem(dup_mixed, "launcher-guards-and-harness", ("Cache pinned Pion toolchain", planner.HARNESS_RUN_STEP)),
            "launcher-guards-and-harness: step 'Cache pinned Pion toolchain' not found once",
        )
        dup_skipped = [{
            "name": "launcher-guards-and-harness",
            "status": "completed",
            "conclusion": "success",
            "steps": [
                {"name": "Cache pinned Pion toolchain", "conclusion": "skipped"},
                {"name": "Cache pinned Pion toolchain", "conclusion": "skipped"},
                {"name": planner.HARNESS_RUN_STEP, "conclusion": "success"},
            ],
        }]
        self.assertEqual(
            planner._job_problem(dup_skipped, "launcher-guards-and-harness", (planner.HARNESS_RUN_STEP,), ("Cache pinned Pion toolchain",)),
            "launcher-guards-and-harness: step 'Cache pinned Pion toolchain' not found once",
        )

    def test_group_evidence_fails_closed_when_delegated_linux_bin_fails(self) -> None:
        host_ok = {
            "name": "station-host",
            "status": "completed",
            "conclusion": "success",
            "steps": [{"name": "Run host unit and smoke tests", "conclusion": "success"}],
        }
        linux_bin_fail = {
            "name": "station-host-linux-bin",
            "status": "completed",
            "conclusion": "failure",
            "steps": [{"name": "Run station-host tail suites (peers, smoke, cards, events, lifecycle)", "conclusion": "failure"}],
        }
        ev_fail = planner.group_evidence([host_ok, linux_bin_fail])
        self.assertIsNotNone(ev_fail["host_unit"])
        self.assertIn("delegated tail suites", ev_fail["host_unit"] or "")

        linux_bin_skip = {
            "name": "station-host-linux-bin",
            "status": "completed",
            "conclusion": "skipped",
            "steps": [],
        }
        ev_skip = planner.group_evidence([host_ok, linux_bin_skip])
        self.assertIsNone(ev_skip["host_unit"])

    def test_host_sessions_unit_test_triggers_host_unit_and_pipeline_gate_shard(self) -> None:
        import os
        import subprocess

        # Editing only a host_sessions unit test must enable host_unit (not host_engines).
        res = planner.plan_paths(["pion/station-host/host_sessions/src/waiting_timers_test.pion"])
        self.assertTrue(res["host_unit"])
        self.assertFalse(res["host_engines"])

        # Every host_unit-triggering path (including i18n, codecgen, and mb-harness) must enable
        # station_host_sessions=true in scripts/plan.sh on merge_group; pull_request keeps direct
        # host_sessions paths enabled and defers indirect paths to merge_group.
        for path, expected_pr in (
            ("pion/station-host/host_sessions/src/waiting_timers_test.pion", "true"),
            ("client/i18n/catalog/zh/station.json", "false"),
            ("pion/tools/codecgen/pion.toml", "false"),
            ("station/test/mb-harness.ts", "false"),
        ):
            self.assertTrue(planner.plan_paths([path])["host_unit"], f"expected host_unit for {path}")
            out_mq = subprocess.check_output(
                ["bash", "scripts/plan.sh"],
                cwd=REPO_ROOT,
                input=f"{path}\n",
                text=True,
                env={**os.environ, "GITHUB_REF": "refs/heads/gh-readonly-queue/main/pr-1", "GITHUB_EVENT_NAME": "merge_group"},
            )
            self.assertIn("station_host_sessions=true", out_mq.splitlines(), f"merge_group plan.sh missed {path}")
            out_pr = subprocess.check_output(
                ["bash", "scripts/plan.sh"],
                cwd=REPO_ROOT,
                input=f"{path}\n",
                text=True,
                env={**os.environ, "GITHUB_REF": "refs/pull/1/merge", "GITHUB_EVENT_NAME": "pull_request"},
            )
            self.assertIn(f"station_host_sessions={expected_pr}", out_pr.splitlines(), f"pull_request plan.sh for {path}")

        # Pipeline only repeats host_sessions tests on main workflow_dispatch, not its half-hourly runs.
        for path in ("station/native/mesh/src/lib.rs", "scripts/check.sh"):
            self.assertTrue(planner.plan_paths([path], force_all=True)["host_unit"], f"expected all host_unit for {path}")
            for event, expected in (("schedule", "false"), ("workflow_dispatch", "true")):
                out = subprocess.check_output(
                    ["bash", "scripts/plan.sh"],
                    cwd=REPO_ROOT,
                    input=f"{path}\n",
                    text=True,
                    env={**os.environ, "GITHUB_REF": "refs/heads/main", "GITHUB_EVENT_NAME": event},
                )
                self.assertIn(f"station_host_sessions={expected}", out.splitlines(), f"main {event}: {path}")

        # pion-station-main.yml's station-host must gate on host_unit (never host_engines) and exclude host_sessions,
        # pion-station-main.yml's station-host-sessions runs hub_rig and station-host-upkeep the host_mesh/host_connects
        # unit tests: Linux host_sessions unit tests are pipeline.yml's gate-blocking station-host-sessions' alone.
        wf_text = WORKFLOW_PATH.read_text(encoding="utf-8")
        m = re.search(r"^  station-host:\n([\s\S]*?)(?=^  [a-zA-Z0-9_-]+:|\Z)", wf_text, re.M)
        self.assertIsNotNone(m, "pion-station-main.yml must define station-host")
        sh_block = m.group(1)
        sh_if_m = re.search(r"^    if: .*$", sh_block, re.M)
        self.assertIsNotNone(sh_if_m, "station-host must declare a job-level if condition")
        sh_if = sh_if_m.group(0)
        self.assertIn("needs.pion-main-unit.outputs.host_unit == 'true'", sh_if)
        self.assertNotIn("needs.pion-main-unit.outputs.host_engines == 'true'", sh_if)
        self.assertIn(
            "pionc test --json --timings --exclude host_sessions --exclude host_mesh --exclude host_upkeep --exclude host_connects pion/station-host",
            sh_block,
        )

        m_upkeep = re.search(r"^  station-host-upkeep:\n([\s\S]*?)(?=^  [a-zA-Z0-9_-]+:|\Z)", wf_text, re.M)
        self.assertIsNotNone(m_upkeep, "pion-station-main.yml must define station-host-upkeep")
        upkeep_block = m_upkeep.group(1)
        self.assertIn("needs.pion-main-unit.outputs.host_upkeep == 'true'", upkeep_block)
        self.assertIn(
            "pionc test --json --timings --package host_upkeep pion/station-host",
            upkeep_block,
        )
        self.assertIn("pionc test --json --timings --package host_connects pion/station-host", upkeep_block)
        self.assertNotIn("--package host_mesh", upkeep_block)

        m_sched = re.search(r"^  station-host-sessions:\n([\s\S]*?)(?=^  [a-zA-Z0-9_-]+:|\Z)", wf_text, re.M)
        self.assertIsNotNone(m_sched, "pion-station-main.yml must define station-host-sessions")
        sched_block = m_sched.group(1)
        self.assertIn("needs.pion-main-unit.outputs.host_upkeep == 'true'", sched_block)
        self.assertIn("pionc test --json --timings --package host_mesh pion/station-host", sched_block)
        self.assertNotIn("--package host_connects", sched_block)
        self.assertIn("pion/station-host/tests/hub_rig", sched_block)
        self.assertNotIn("--package host_sessions", sched_block)
        self.assertNotIn("github.event_name == 'schedule'", sched_block)
        self.assertNotIn("needs.pion-main-unit.outputs.host_unit == 'true'", sched_block)

        pipe_text = (REPO_ROOT / ".github/workflows/pipeline.yml").read_text(encoding="utf-8")
        m_sess = re.search(r"^  station-host-sessions:\n([\s\S]*?)(?=^  [a-zA-Z0-9_-]+:|\Z)", pipe_text, re.M)
        self.assertIsNotNone(m_sess, "pipeline.yml must define gate-blocking station-host-sessions")
        sess_block = m_sess.group(1)
        self.assertIn("needs.plan.outputs.station_host_sessions == 'true'", sess_block)
        self.assertIn("pionc test --json --timings --package host_sessions pion/station-host", sess_block)

        m_gate = re.search(r"^  gate:\n([\s\S]*?)(?=^  [a-zA-Z0-9_-]+:|\Z)", pipe_text, re.M)
        self.assertIsNotNone(m_gate, "pipeline.yml must define gate")
        gate_block = m_gate.group(1)
        self.assertIn("station-host-sessions", gate_block)
        self.assertIn("STATION_HOST_SESSIONS_REQUIRED", gate_block)

    def test_l4es_linux_runner_routing_and_sqlite_guard(self) -> None:
        """All Linux jobs in pion-station-main.yml support optional L4ES runner routing with
        ubuntu-24.04 fallback, every job is explicitly classified, no routed job depends on JDK/Android SDK,
        and all station-host building jobs invoke ./.github/actions/ensure-sqlite-dev."""
        expected_expr = (
            "${{ github.event_name != 'pull_request' "
            "&& github.repository == 'AFK-surf/monoid' "
            "&& (vars.L4ES_PION_STATION_RUNNER || vars.L4ES_LINUX_RUNNER) != '' "
            "&& (vars.L4ES_PION_STATION_RUNNER || vars.L4ES_LINUX_RUNNER) != 'off' "
            "&& (vars.L4ES_PION_STATION_RUNNER || vars.L4ES_LINUX_RUNNER) || 'ubuntu-24.04' }}"
        )
        wf_text = WORKFLOW_PATH.read_text(encoding="utf-8")
        jobs_match = re.search(r"^jobs:\n([\s\S]*)$", wf_text, re.M)
        self.assertIsNotNone(jobs_match, "pion-station-main.yml missing top-level jobs section")
        job_blocks = dict(
            re.findall(r"^  ([a-z0-9_-]+):\n([\s\S]*?)(?=^  [a-z0-9_-]+:|\Z)", jobs_match.group(1), re.M)
        )
        routed_linux = {
            "station-host", "station-host-sessions", "station-host-portable",
            "station-host-linux-bin", "station-host-e2e", "station-host-token", "station-host-upkeep",
            "station-host-engines", "station-host-rows-parity", "pion-main-unit", "wait-shell",
            "launcher-guards-and-harness",
        }
        non_linux = {
            "c-sys-shims-macos": "macos-26",
            "c-sys-shims-windows": "windows-latest",
            "pion-station-main-gate": "ubuntu-24.04",
        }
        self.assertEqual(
            set(job_blocks.keys()),
            routed_linux | set(non_linux.keys()),
            "every job in pion-station-main.yml must be classified as routed_linux or non_linux",
        )
        sqlite_jobs = {
            "station-host", "station-host-sessions", "station-host-linux-bin",
            "station-host-token", "station-host-upkeep",
        }
        forbidden_minimal_image_tokens = ("JAVA_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT", "javac")
        for name, expected_runner in non_linux.items():
            m = re.search(r"^    runs-on:\s*(.+?)\s*$", job_blocks[name], re.M)
            self.assertIsNotNone(m, f"{name} missing runs-on")
            self.assertEqual(m.group(1), expected_runner, f"{name} must stay on {expected_runner}")
        for name in routed_linux:
            body = job_blocks[name]
            m = re.search(r"^    runs-on:\s*(.+?)\s*$", body, re.M)
            self.assertIsNotNone(m, f"{name} missing runs-on")
            self.assertEqual(m.group(1), expected_expr, f"{name} missing L4ES runner routing")
            for tok in forbidden_minimal_image_tokens:
                self.assertNotIn(
                    tok,
                    body,
                    f"routed minimal-image job {name} must not depend on {tok}",
                )
            if name in sqlite_jobs:
                self.assertIn(
                    "uses: ./.github/actions/ensure-sqlite-dev",
                    body,
                    f"{name} missing minimal-runner ensure-sqlite-dev action",
                )
        sqlite_action = (REPO_ROOT / ".github/actions/ensure-sqlite-dev/action.yml").read_text(encoding="utf-8")
        self.assertIn("/usr/include/sqlite3.h", sqlite_action)
        self.assertIn("libsqlite3-dev", sqlite_action)

    def test_launcher_install_guards_e2e_single_path_plans_host_unit(self) -> None:
        plan = planner.plan_paths(
            ["pion/station-host/tests/e2e/launcher-install-guards-parity.test.ts"],
        )
        self.assertTrue(plan["host_unit"], "editing launcher-install-guards-parity.test.ts alone must schedule host_unit")
        self.assertFalse(plan["host_e2e"], "launcher-install-guards-parity.test.ts runs in station-host, not station-host-e2e")

    def test_shared_lock_and_refusal_fixture_single_file_plans(self) -> None:
        lock_plan = planner.plan_paths(["shared/lock.ts"])
        self.assertTrue(lock_plan["main_unit"])
        self.assertFalse(lock_plan["host_e2e"])
        fixture_plan = planner.plan_paths(["station/test/fixtures/refusal-routes.json"])
        self.assertTrue(fixture_plan["host_e2e"])
        self.assertFalse(fixture_plan["main_unit"])

    def test_rows_parity_workflow_trigger_to_job_selection(self) -> None:
        wf = (REPO_ROOT / ".github/workflows/pion-station-main.yml").read_text(encoding="utf-8")
        m = re.search(r"(?ms)^on:\n  push:\n    branches:[^\n]*\n    paths:\n(.*?)\n  pull_request:", wf)
        self.assertIsNotNone(m, "missing on.push.paths block in pion-station-main.yml")
        patterns = [
            line.strip().removeprefix("- ").strip().strip('"').strip("'")
            for line in m.group(1).splitlines()
            if line.strip().startswith("- ")
        ]

        def matches_workflow(path: str) -> bool:
            for pat in patterns:
                if pat.endswith("/**"):
                    if path.startswith(pat[:-3] + "/"):
                        return True
                elif path == pat:
                    return True
            return False

        for p in (
            "pion/station-host/host_sessions/src/pending_turns.pion",
            "pion/station-host/tests/e2e/rows-parity.test.ts",
            "pion/station-host/tests/e2e/rows-parity-handover.test.ts",
            "pion/station-host/tests/e2e/rows-parity-baseline.json",
        ):
            self.assertTrue(matches_workflow(p), f"{p} must match pion-station-main.yml on.push.paths")
            self.assertTrue(planner.plan_paths([p])["host_rows_parity"], f"{p} must schedule host_rows_parity")

    def test_member_routes_run_token_on_pr(self) -> None:
        for path in (
            "pion/station-host/tests/e2e/member-route-matrix-parity.test.ts",
            "pion/station-host/tests/e2e/member-routes-by-node.json",
            "pion/station-host/tests/e2e/member-routes-pion-only.json",
            "pion/station-host/host_sessions/src/member_reads.pion",
            "pion/station-host/host_sessions/src/member_marks.pion",
            "pion/station-host/host_sessions/src/members.pion",
        ):
            plan = planner.plan_paths([path], pr=True)
            self.assertTrue(plan["host_token"], path)
            self.assertFalse(plan["host_rows_parity"], path)
        # What each role is answered is read by that one suite: a change of it alone runs no other.
        for name in ("by-node", "pion-only"):
            plan = planner.plan_paths([f"pion/station-host/tests/e2e/member-routes-{name}.json"], pr=True)
            self.assertFalse(plan["host_unit"], name)
            self.assertFalse(plan["host_e2e"], name)

    def test_pr_tiering_defers_heavy_suites_and_passes_direct_edits(self) -> None:
        # Regular station-host / station-main edits defer upkeep/e2e/portable/token/engines/rows-parity/c-shims on PR,
        # while merge_group (pr=False) runs the full set (excluding host_upkeep for top-level host_main).
        for path in (
            "pion/station-host/host_sessions/src/app.pion",
            "pion/station-host/host_main/src/main.pion",
            "pion/station-main/packages/station_ops/src/config.pion",
            "pion/station/packages/sqlite_ffi/native/station_sqlite.c",
        ):
            full = planner.plan_paths([path], pr=False)
            pr_res = planner.plan_paths([path], pr=True)
            expected_full = (
                planner.HOST_MAIN_RUNTIME_KEYS
                if path.startswith("pion/station-host/host_main/")
                else planner.HOST_RUNTIME_KEYS
            )
            for k in expected_full:
                self.assertTrue(full[k], f"merge_group must enable {k} for {path}")
            if path.startswith("pion/station-host/host_main/"):
                self.assertFalse(full["host_upkeep"], f"merge_group must not enable host_upkeep for {path}")
            self.assertTrue(pr_res["host_unit"], f"PR must keep host_unit for {path}")
            for deferred in (
                "host_upkeep",
                "host_e2e",
                "host_portable_x64",
                "host_portable_arm64",
                "host_token",
                "host_engines",
                "host_rows_parity",
                "c_shims",
            ):
                self.assertFalse(pr_res[deferred], f"PR must defer {deferred} for {path}")
            self.assertEqual(planner.portable_targets_of(pr_res), [])

        # client/shell/ and station/test/support/ also defer host_upkeep on PR while keeping fast feedback.
        shell_pr = planner.plan_paths(["client/shell/src/net.rs"], pr=True)
        self.assertTrue(shell_pr["host_unit"])
        self.assertFalse(shell_pr["host_upkeep"])
        self.assertTrue(planner.plan_paths(["client/shell/src/net.rs"], pr=False)["host_upkeep"])

        support_pr = planner.plan_paths(["station/test/support/mesh/endpoint.ts", "pion/station-host/host_sessions/src/app.pion"], pr=True)
        self.assertTrue(support_pr["host_unit"])
        self.assertFalse(support_pr["host_upkeep"])
        self.assertTrue(planner.plan_paths(["station/test/support/mesh/endpoint.ts", "pion/station-host/host_sessions/src/app.pion"], pr=False)["host_upkeep"])

        # Direct host_upkeep edits stay enabled on PR.
        for path in (
            "pion/station-host/host_upkeep/src/plan.pion",
            "pion/station-host/host_connects/src/slack.pion",
            "pion/station-host/host_mesh/src/peer.pion",
            "pion/station-host/host_devices/src/dev.pion",
            "pion/station-host/host_vault/src/vault.pion",
            "pion/station-host/host_plugins/src/install.pion",
            "pion/station-host/host_runtime/src/run.pion",
            "pion/station-host/tests/hub_rig/foo.test.mjs",
            "pion/station-host/tests/runtime/src/main.pion",
            "pion/station-host/tests/streams/src/main.pion",
            "pion/plugin_registry/packages/plugin_registry/src/sync.pion",
            "pion/plugin_sdk/packages/plugin_proto/src/manifest.pion",
            "pion/sched/packages/sched_core/src/decide.pion",
            "pion/base/packages/wire/src/wire.pion",
            "pion/station-host/pion.toml",
            "pion/station-host/pion.lock",
        ):
            self.assertTrue(planner.plan_paths([path], pr=True)["host_upkeep"], path)

        # Non-direct pion/client-core edits defer host_token on PR, while merge_group runs it.
        core_path = "pion/client-core/packages/sync/src/row_cache.pion"
        self.assertTrue(planner.plan_paths([core_path], pr=False)["host_token"])
        self.assertFalse(planner.plan_paths([core_path], pr=True)["host_token"])

        # Direct host_token edits stay enabled on PR.
        for path in (
            "station/side/claude-token-e2e.ts",
            "pion/station-host/tests/e2e/overview-workspaces.test.ts",
            "pion/station-host/tests/e2e/core-station.test.ts",
            "pion/client-core/test/fb241-core-pion-e2e.test.mjs",
            "station/test/support/vault/store.ts",
            "pion/station-host/host_vault/src/vault_reset.pion",
            "pion/station-main/packages/station_cloud/src/vault_lock.pion",
            "pion/station-main/packages/station_vault/src/store.pion",
            "pion/client-core/packages/sync/src/cc_vault_reset_run.pion",
            "pion/client-core/packages/sync/src/cc_vault_reset.pion",
            "pion/client-core/packages/sync/src/cc_vault_reset_view.pion",
            "pion/client-core/packages/sync/src/cc_vault_recovery.pion",
            "pion/client-core/pion.toml",
            "e2e/pion-core-driver.ts",
            "pion/launcher/launcher/src/run.pion",
        ):
            self.assertTrue(planner.plan_paths([path], pr=True)["host_token"], path)
        for cloud_dep in ("cloud/test/dev.ts", "cloud/test/harness.ts", "cloud/test/bundles.ts"):
            self.assertTrue(planner.plan_paths([cloud_dep, core_path], pr=True)["host_token"], cloud_dep)

        # Direct host_engines edits stay enabled on PR.
        for path in (
            "pion/station-host/tests/e2e/cross-engine-handover.test.ts",
            "pion/station-host/tests/e2e/cross-engine-move.test.ts",
            "pion/launcher/launcher/src/run.pion",
            "pion/station-host/host_sessions/src/move.pion",
            "pion/station-host/host_sessions/src/handover_file.pion",
            "pion/station-host/host_upkeep/src/handover_in.pion",
            "pion/station-host/host_upkeep/src/move_plan.pion",
            "pion/station-main/packages/station_sessions_host/src/handover.pion",
            "pion/station-main/packages/station_store/src/handover.pion",
            "pion/station-main/packages/station_replica/src/move_kept.pion",
        ):
            self.assertTrue(planner.plan_paths([path], pr=True)["host_engines"], path)

        # Direct host_e2e edits stay enabled on PR.
        for path in (
            "station/test/mb-fault-lock-and-mesh.test.ts",
            "pion/client-core/test/fixtures/hub-open.json",
            "station/test/fixtures/refusal-routes.json",
            "pion/station-host/tests/e2e/hub-streams.test.ts",
            "pion/station-host/e2e/custom.test.ts",
            "pion/station-host/tests/ci-tap-suites.json",
        ):
            self.assertTrue(planner.plan_paths([path], pr=True)["host_e2e"], path)
        # Direct token/engines/rows-parity e2e files do not wake host_e2e on PR.
        for path in (
            "pion/station-host/tests/e2e/overview-workspaces.test.ts",
            "pion/station-host/tests/e2e/cross-engine-move.test.ts",
            "pion/station-host/tests/e2e/rows-parity.test.ts",
        ):
            self.assertFalse(planner.plan_paths([path], pr=True)["host_e2e"], path)

        # Direct portable edits stay enabled on PR.
        for path, want_arm64 in (
            ("pion/launcher/launcher/src/run.pion", False),
            ("scripts/acquire-pipeline-natives.sh", False),
            ("scripts/pion-station-e2e-gate.mjs", False),
            ("station/side/login-peer-e2e.ts", False),
            ("client/shell/src/net.rs", True),
            ("libs/mesh-transport/src/lib.rs", True),
            ("pion/station-host/scripts/build.sh", True),
        ):
            pr_res = planner.plan_paths([path], pr=True)
            self.assertTrue(pr_res["host_portable_x64"], path)
            self.assertEqual(pr_res["host_portable_arm64"], want_arm64, path)

        # Direct rows-parity and station_store edits stay enabled on PR.
        for path in (
            "pion/station-host/tests/e2e/rows-parity.test.ts",
            "pion/station-host/tests/e2e/rows-parity-handover.test.ts",
            "pion/station-host/tests/e2e/rows-parity-baseline.json",
            "pion/station-main/packages/station_store/src/schema.pion",
            "pion/station-main/packages/station_drivers/src/migrations.pion",
        ):
            self.assertTrue(planner.plan_paths([path], pr=True)["host_rows_parity"], path)

        # c_shims defers on PR unless workflow-wide; merge_group runs it.
        shim_path = "pion/station-main/packages/station_sys/native/station_sys.c"
        self.assertFalse(planner.plan_paths([shim_path], pr=True)["c_shims"])
        self.assertTrue(planner.plan_paths([shim_path], pr=False)["c_shims"])

        # Workflow-wide edits self-verify everything even under --pr.
        for wf_path in (
            ".github/workflows/pion-station-main.yml",
            "pion/station-main/scripts/ci_plan_pion_station_main.py",
        ):
            pr_res = planner.plan_paths([wf_path], pr=True)
            self.assertTrue(all(pr_res.values()), f"workflow-wide {wf_path} must run all under --pr: {pr_res}")

    def test_pion_station_main_gate_and_triggers(self) -> None:
        wf = WORKFLOW_PATH.read_text(encoding="utf-8")
        self.assertIn("  merge_group:\n    types: [checks_requested]\n", wf)
        self.assertIn("pion-station-main-mg-{0}", wf)
        self.assertIn("github.event_name != 'merge_group'", wf)
        jobs_match = re.search(r"^jobs:\n([\s\S]*)$", wf, re.M)
        self.assertIsNotNone(jobs_match)
        job_blocks = dict(
            re.findall(r"^  ([a-z0-9_-]+):\n([\s\S]*?)(?=^  [a-z0-9_-]+:|\Z)", jobs_match.group(1), re.M)
        )
        gate = job_blocks["pion-station-main-gate"]
        needs_items = set(re.findall(r"^      - ([a-z0-9_-]+)\s*$", gate, re.M))
        expected = set(job_blocks) - {"pion-station-main-gate"}
        self.assertEqual(needs_items, expected)
        for job in sorted(expected):
            self.assertIn(f"needs.{job}.result", gate)
        self.assertIn("if [ \"$RES_PLAN\" != \"success\" ]", gate)
        self.assertNotIn("actions/checkout", gate)

    def test_pr_plan_compat_with_unrebased_pr_head_scripts(self) -> None:
        wf = WORKFLOW_PATH.read_text(encoding="utf-8")
        self.assertIn(
            "host_rows_parity: ${{ steps.plan.outputs.host_rows_parity || steps.plan.outputs.host_unit }}",
            wf,
        )
        m = re.search(
            r'if \[ "\$GITHUB_EVENT_NAME" = pull_request \]; then\n([\s\S]*?)\n\s*fi',
            wf,
        )
        self.assertIsNotNone(m, "missing pull_request plan_args block in pion-station-main.yml")
        pr_block = m.group(1)
        self.assertIn("ci_plan_pion_station_main.py --help", pr_block)
        self.assertIn("*--pr*) plan_args+=(--pr)", pr_block)
        self.assertNotIn("| grep", pr_block)
        help_out = subprocess.check_output(
            [sys.executable, str(REPO_ROOT / "pion/station-main/scripts/ci_plan_pion_station_main.py"), "--help"],
            text=True,
        )
        self.assertIn("--pr", help_out)

    def test_host_main_excludes_host_upkeep_and_closure_anti_drift(self) -> None:
        expected_keys = set(planner.HOST_MAIN_RUNTIME_KEYS)
        self.assertNotIn("host_upkeep", expected_keys)
        self.assertEqual(expected_keys, set(planner.HOST_RUNTIME_KEYS) - {"host_upkeep"})
        for p in (
            "pion/station-host/host_main/src/main.pion",
            "pion/station-host/host_main/native/lifecycle.c",
        ):
            mg = planner.plan_paths([p], pr=False)
            self.assertEqual({k for k, v in mg.items() if v}, expected_keys, p)
            self.assertFalse(mg["host_upkeep"], p)
            main_changed = planner._input_changes([p])
            self.assertEqual(set(main_changed), expected_keys, p)
            self.assertNotIn("host_upkeep", main_changed, p)

        # Anti-drift: parse pion/station-host/**/pion.toml and prove host_main is outside the transitive
        # dependency closure of every root package built/tested by station-host-upkeep and station-host-sessions.
        wf = WORKFLOW_PATH.read_text(encoding="utf-8")
        roots: set[str] = set()
        for job_name in ("station-host-upkeep", "station-host-sessions"):
            m = re.search(rf"^  {job_name}:\n([\s\S]*?)(?=^  [a-zA-Z0-9_-]+:|\Z)", wf, re.M)
            self.assertIsNotNone(m, f"missing job {job_name}")
            code = "\n".join(ln.split("#", 1)[0] for ln in m.group(1).splitlines())
            for rel in re.findall(r"pionc\s+(?:build|run)\s+(pion/station-host/[A-Za-z0-9_./-]+)", code):
                roots.add(rel.rstrip("/"))
            for pkg in re.findall(r"pionc\s+test[^\n]*--package\s+([A-Za-z0-9_-]+)\s+pion/station-host\b", code):
                roots.add(f"pion/station-host/{pkg}")
        self.assertGreaterEqual(len(roots), 10, f"unexpectedly few upkeep/sessions roots: {sorted(roots)}")
        self.assertNotIn("pion/station-host/host_main", roots)

        host_root = REPO_ROOT / "pion/station-host"
        ws_deps: dict[str, str] = {}
        in_ws_deps = False
        for raw_line in (host_root / "pion.toml").read_text(encoding="utf-8").splitlines():
            line = raw_line.split("#", 1)[0].strip()
            if line.startswith("["):
                in_ws_deps = line == "[workspace.dependencies]"
                continue
            if in_ws_deps:
                m_dep = re.match(r'^([A-Za-z0-9_-]+)\s*=\s*\{[^}]*path\s*=\s*"([^"]+)"', line)
                if m_dep:
                    target = (host_root / m_dep.group(2)).resolve()
                    ws_deps[m_dep.group(1)] = str(target.relative_to(REPO_ROOT.resolve()))

        pkg_deps: dict[str, set[str]] = {}
        for manifest in sorted(host_root.rglob("pion.toml")):
            rel_dir = str(manifest.parent.relative_to(REPO_ROOT))
            if rel_dir == "pion/station-host":
                continue
            deps: set[str] = set()
            in_deps = False
            for raw_line in manifest.read_text(encoding="utf-8").splitlines():
                line = raw_line.split("#", 1)[0].strip()
                if line.startswith("["):
                    in_deps = line in ("[dependencies]", "[dev-dependencies]")
                    continue
                if not in_deps:
                    continue
                m_path = re.match(r'^([A-Za-z0-9_-]+)\s*=\s*\{[^}]*path\s*=\s*"([^"]+)"', line)
                if m_path:
                    target = (manifest.parent / m_path.group(2)).resolve()
                    deps.add(str(target.relative_to(REPO_ROOT.resolve())))
                    continue
                m_ws = re.match(r'^([A-Za-z0-9_-]+)\s*=\s*\{[^}]*workspace\s*=\s*true', line)
                if m_ws and m_ws.group(1) in ws_deps:
                    deps.add(ws_deps[m_ws.group(1)])
            pkg_deps[rel_dir] = deps

        closure: set[str] = set()
        stack = list(roots)
        while stack:
            cur = stack.pop()
            if cur in closure:
                continue
            closure.add(cur)
            for dep in pkg_deps.get(cur, ()):
                stack.append(dep)
        self.assertIn("pion/station-host/host_upkeep", closure)
        self.assertIn("pion/station-host/host_connects", closure)
        self.assertIn("pion/station-host/host_mesh", closure)
        self.assertNotIn(
            "pion/station-host/host_main",
            closure,
            "host_main entered upkeep/sessions transitive closure; re-enable host_upkeep for host_main",
        )

    def test_e2e_suite_exact_isolation_and_anti_drift(self) -> None:
        suites = json.loads((REPO_ROOT / "pion/station-host/tests/ci-tap-suites.json").read_text(encoding="utf-8"))
        prefix_to_key = {
            "station-host": "host_unit",
            "e2e": "host_e2e",
            "token": "host_token",
            "engines": "host_engines",
            "rows-parity": "host_rows_parity",
        }
        for name, cfg in suites.items():
            prefix = name.split(":", 1)[0]
            expected = {prefix_to_key[prefix]}
            for f in cfg["files"]:
                want = set(expected)
                if f in planner.REAL_E2E_EXACT:
                    want.add("host_portable_x64")
                got = {k for k, v in planner.plan_paths([f], pr=False).items() if v}
                self.assertEqual(got, want, f"suite {name} file {f} mapped to {got}, expected {want}")
                got_main = set(planner._input_changes([f]))
                self.assertEqual(got_main, want, f"push:main suite {name} file {f} mapped to {got_main}, expected {want}")

        # Blackbox HTTP tests run exclusively in station-host-e2e.
        bb = "pion/station-host/tests/e2e/blackbox-http-core.test.ts"
        self.assertEqual({k for k, v in planner.plan_paths([bb], pr=False).items() if v}, {"host_e2e"})
        self.assertEqual({k for k, v in planner.plan_paths([bb], pr=True).items() if v}, {"host_e2e"})
        self.assertEqual(set(planner._input_changes([bb])), {"host_e2e"})

        # Newly isolated engines tests only wake host_engines (not host_e2e/token/rows_parity).
        for eng in (
            "pion/station-host/tests/e2e/all-runtimes-handover.test.ts",
            "pion/station-host/tests/e2e/inbound-taken-engines.test.ts",
        ):
            self.assertEqual({k for k, v in planner.plan_paths([eng], pr=False).items() if v}, {"host_engines"}, eng)
            self.assertEqual({k for k, v in planner.plan_paths([eng], pr=True).items() if v}, {"host_engines"}, eng)

        # Unknown future e2e *.test.ts still fails open across all 4 e2e/token/engines/rows-parity groups.
        unk = "pion/station-host/tests/e2e/unknown-future-suite.test.ts"
        self.assertEqual(
            {k for k, v in planner.plan_paths([unk], pr=False).items() if v},
            {"host_e2e", "host_token", "host_engines", "host_rows_parity"},
        )


def _station_api_jobs(*skipped: str, linux_bin_ran: bool | None = None) -> list[dict]:
    jobs: list[dict] = []
    # pion-main-unit always runs; main_unit and c_shims gate steps inside it.
    pmu_steps = [
        {"name": planner.PLAN_STEP, "conclusion": "success"},
        {"name": planner.MAIN_UNIT_STEP, "conclusion": "skipped" if "main_unit" in skipped else "success"},
        {"name": planner.C_SHIMS_LINUX_STEP, "conclusion": "skipped" if "c_shims" in skipped else "success"},
    ]
    jobs.append({"name": "pion-main-unit", "status": "completed", "conclusion": "success", "run_attempt": 1, "steps": pmu_steps})
    # launcher-guards-and-harness
    lgh_steps = [
        {"name": planner.HARNESS_GATE_STEP, "conclusion": "skipped" if "test_harness" in skipped else "success"},
        {"name": planner.HARNESS_RUN_STEP, "conclusion": "success"},
    ]
    jobs.append({"name": "launcher-guards-and-harness", "status": "completed", "conclusion": "success", "run_attempt": 1, "steps": lgh_steps})
    # c-sys-shims-{macos,windows}
    for name in ("c-sys-shims-macos", "c-sys-shims-windows"):
        is_skip = "c_shims" in skipped
        jobs.append({
            "name": name, "status": "completed", "conclusion": "skipped" if is_skip else "success",
            "run_attempt": 1, "steps": [] if is_skip else [{"name": "Run", "conclusion": "success"}],
        })
    # station-host-portable (dynamic matrix — real GitHub API skipped placeholder includes expression name)
    x64_skip = "host_portable_x64" in skipped
    arm_skip = "host_portable_arm64" in skipped
    if x64_skip and arm_skip:
        jobs.append({"name": "station-host-portable (${{ matrix.target }})", "status": "completed", "conclusion": "skipped", "run_attempt": 1, "steps": []})
    else:
        if not x64_skip:
            jobs.append({"name": "station-host-portable (linux-x64)", "status": "completed", "conclusion": "success", "run_attempt": 1, "steps": [{"name": "Build", "conclusion": "success"}]})
        if not arm_skip:
            jobs.append({"name": "station-host-portable (linux-arm64)", "status": "completed", "conclusion": "success", "run_attempt": 1, "steps": [{"name": "Build", "conclusion": "success"}]})
    # station-host-e2e (static matrix — real GitHub API skipped placeholder includes expression name)
    if "host_e2e" in skipped:
        jobs.append({"name": "station-host-e2e (${{ matrix.shard }})", "status": "completed", "conclusion": "skipped", "run_attempt": 1, "steps": []})
    else:
        for run_name in planner.GROUP_RUNS["host_e2e"]:
            jobs.append({"name": run_name, "status": "completed", "conclusion": "success", "run_attempt": 1, "steps": [{"name": "Run", "conclusion": "success"}]})
    # Remaining single-job groups
    for g in ("host_unit", "host_upkeep", "host_token", "host_engines", "host_rows_parity"):
        is_skip = g in skipped
        for run_name in planner.GROUP_RUNS[g]:
            jobs.append({
                "name": run_name, "status": "completed", "conclusion": "skipped" if is_skip else "success",
                "run_attempt": 1, "steps": [] if is_skip else [{"name": "Run", "conclusion": "success"}],
            })
    # Shared Linux host_main build job (runs when any consumer or host_linux_bin_cache runs).
    if linux_bin_ran is None:
        linux_bin_skip = "host_linux_bin" in skipped or all(c in skipped for c in planner.HOST_LINUX_BIN_CONSUMERS)
    else:
        linux_bin_skip = not linux_bin_ran
    jobs.append({
        "name": "station-host-linux-bin", "status": "completed",
        "conclusion": "skipped" if linux_bin_skip else "success",
        "run_attempt": 1, "steps": [] if linux_bin_skip else [{"name": "Build", "conclusion": "success"}],
    })
    return jobs


class TestPlanHttp(unittest.TestCase):
    def test_stale_get_reconnects_once_without_sleep(self):
        import http.client
        import urllib.request
        from unittest.mock import patch

        req = urllib.request.Request("https://api.github.com/jobs")
        for error in (http.client.RemoteDisconnected(), BrokenPipeError(), ConnectionResetError()):
            with self.subTest(error=error), patch("urllib.request.getproxies", return_value={}), \
                    patch("http.client.HTTPSConnection") as factory, planner._github_session(), \
                    patch("time.monotonic", side_effect=[1, 2]), patch("time.sleep") as sleep:
                conn = factory.return_value
                response = conn.getresponse.return_value
                response.status = 200
                response.getheader.return_value = None
                response.read.return_value = b'{"jobs": []}'
                if isinstance(error, http.client.RemoteDisconnected):
                    conn.getresponse.side_effect = [error, response]
                else:
                    conn.request.side_effect = [error, None]
                self.assertEqual(planner._read_json(req, 5), {"jobs": []})
                self.assertEqual(conn.request.call_count, 2)
                self.assertEqual(conn.timeout, 4)
                conn.close.assert_called_once()
                sleep.assert_not_called()

    def test_protocol_errors_close_connection_and_reach_caller_retry_policy(self):
        import http.client
        import urllib.error
        import urllib.request
        from unittest.mock import patch

        req = urllib.request.Request("https://api.github.com/jobs")
        for error in (http.client.IncompleteRead(b"{"), http.client.BadStatusLine("bad"), http.client.ResponseNotReady()):
            with self.subTest(error=error), patch("urllib.request.getproxies", return_value={}), \
                    patch("http.client.HTTPSConnection") as factory, planner._github_session():
                conn = factory.return_value
                if isinstance(error, http.client.IncompleteRead):
                    conn.getresponse.return_value.status = 200
                    conn.getresponse.return_value.read.side_effect = error
                else:
                    conn.getresponse.side_effect = error
                with self.assertRaises(urllib.error.URLError) as caught:
                    planner._read_json(req, 5)
                self.assertIs(caught.exception.reason, error)
                conn.request.assert_called_once()
                conn.close.assert_called_once()

    def test_fresh_disconnect_does_not_trigger_another_reconnect(self):
        import http.client
        import urllib.error
        import urllib.request
        from unittest.mock import patch

        for reused in (False, True):
            with self.subTest(reused=reused), patch("urllib.request.getproxies", return_value={}), \
                    patch("http.client.HTTPSConnection") as factory, planner._github_session():
                conn = factory.return_value
                if not reused:
                    conn.sock = None
                conn.getresponse.side_effect = http.client.RemoteDisconnected()
                with self.assertRaises(urllib.error.URLError):
                    planner._read_json(urllib.request.Request("https://api.github.com/jobs"), 5)
                self.assertEqual(conn.request.call_count, 2 if reused else 1)

    def test_expired_plan_runs_all_work_without_contacting_github(self):
        import contextlib
        import io
        from unittest.mock import patch

        env = {"GITHUB_RUN_ATTEMPT": "1", "GITHUB_REPOSITORY": "o/r", "GITHUB_TOKEN": "test",
               "GITHUB_RUN_ID": "100", "GITHUB_RUN_NUMBER": "100", "GITHUB_SHA": "a" * 40}
        out, err = io.StringIO(), io.StringIO()
        with patch.dict(os.environ, env), patch.object(planner, "MAIN_DEADLINE_S", 0), \
                patch.object(planner, "_git", return_value=b"a" * 40), patch.object(planner, "_read_json") as read, \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            self.assertEqual(planner.main(["--main"]), 0)
        read.assert_not_called()
        self.assertIn("planning deadline", err.getvalue())
        result = dict(line.split("=", 1) for line in out.getvalue().splitlines())
        for key in planner.ALL_BOOL_KEYS:
            self.assertEqual(result[key], "true", key)
        self.assertEqual(result["host_linux_bin_cache"], "false")

    def test_reuses_connection_with_remaining_timeout_and_closes_at_end(self):
        import gzip
        import urllib.request
        from unittest.mock import patch

        req = urllib.request.Request("https://api.github.com/repos/o/r")
        with patch("urllib.request.getproxies", return_value={}), patch("http.client.HTTPSConnection") as factory:
            conn = factory.return_value
            response = conn.getresponse.return_value
            response.status = 200
            response.getheader.side_effect = [" GZip ", None]
            response.read.side_effect = [gzip.compress(b'{"id": 1}'), b'{"id": 2}']
            with planner._github_session():
                self.assertEqual(planner._read_json(req, 10), {"id": 1})
                self.assertEqual(planner._read_json(req, 2), {"id": 2})
                conn.sock.settimeout.assert_called_with(2)
                self.assertEqual(conn.timeout, 2)
                self.assertEqual(conn.request.call_count, 2)
                self.assertEqual(conn.request.call_args.kwargs["headers"]["Accept-Encoding"], "gzip")
            factory.assert_called_once_with("api.github.com")
            conn.close.assert_called_once()

    def test_exhausted_budget_and_failed_connection_cannot_supply_evidence(self):
        import time
        import urllib.error
        from unittest.mock import patch

        with patch("urllib.request.getproxies", return_value={}), patch("http.client.HTTPSConnection") as factory, \
                planner._github_session(), patch("time.sleep") as sleep:
            conn = factory.return_value
            with self.assertRaises(TimeoutError):
                planner._gh("https://api.github.com", "/jobs", "test", time.monotonic())
            conn.request.assert_not_called()
            response = conn.getresponse.return_value
            response.status = 503
            with self.assertRaises(urllib.error.HTTPError):
                planner._gh("https://api.github.com", "/jobs", "test", time.monotonic() + 30)
            self.assertEqual(conn.request.call_count, 2)
            self.assertEqual(conn.close.call_count, 2)
            sleep.assert_called_once()
            response.read.assert_not_called()

    def test_invalid_gzip_discards_connection_and_never_returns_jobs(self):
        import urllib.request
        from unittest.mock import patch

        with patch("urllib.request.getproxies", return_value={}), patch("http.client.HTTPSConnection") as factory, \
                planner._github_session():
            conn = factory.return_value
            response = conn.getresponse.return_value
            response.status = 200
            response.getheader.return_value = "gzip"
            response.read.return_value = b'{"jobs": []}'
            with self.assertRaises(OSError):
                planner._read_json(urllib.request.Request("https://api.github.com/jobs"), 2)
            conn.close.assert_called_once()

    def test_custom_endpoint_and_proxy_use_urllib(self):
        import io
        import urllib.request
        from unittest.mock import patch

        for proxy, url in (({}, "https://git.example.com/jobs"), ({"https": "proxy"}, "https://api.github.com/jobs")):
            with patch("urllib.request.getproxies", return_value=proxy), patch("http.client.HTTPSConnection") as factory, \
                    patch("urllib.request.urlopen", return_value=io.BytesIO(b"{}")), planner._github_session():
                self.assertEqual(planner._read_json(urllib.request.Request(url), 3), {})
                factory.return_value.request.assert_not_called()


class TestListedTree(unittest.TestCase):
    def test_only_exclude_unrelated_commits(self):
        from unittest.mock import Mock, patch

        sha, target, other = "a" * 40, "b" * 40, "c" * 40
        for commit in (None, "bad", {"id": sha, "tree_id": 1}, {"id": sha, "tree_id": "bad"},
                       {"id": other, "tree_id": other}, {"id": sha, "tree_id": target},
                       {"id": sha, "tree_id": other}):
            run = {"id": 1, "head_sha": sha, "head_commit": commit}
            jobs = Mock(return_value=[])
            find, _ = planner._make_verified_matcher("", "", "", [run], jobs, float("inf"), self.fail)
            with self.subTest(commit=commit), patch.object(planner, "_commit_tree", return_value=other) as lookup:
                self.assertIsNone(find(target)[0])
                jobs.assert_not_called()
                self.assertEqual(lookup.call_count, 0 if commit == {"id": sha, "tree_id": other} else 1)
                # A miss for HEAD can still match an ancestor.
                if commit != {"id": sha, "tree_id": target}:
                    self.assertEqual(find(other)[0], run)
                    jobs.assert_called_once_with(1)
                self.assertEqual(lookup.call_count, 1)


class TestJobReads(unittest.TestCase):
    def test_probe_and_ordered_failure(self):
        for failure in (OSError, TimeoutError):
            for stop in (1, 3):
                calls = []

                def fetch(rid):
                    calls.append(rid)
                    if rid == stop:
                        raise failure("not available")
                    return [rid]

                with self.subTest(stop=stop, failure=failure), planner.ThreadPoolExecutor(6) as pool:
                    read = planner._JobReads(pool, fetch, float("inf"))
                    read.hints = range(2, 20)
                    with self.assertRaises(failure):
                        for rid in range(1, 20):
                            self.assertEqual(read(rid), [rid])
                            if rid == 1:
                                self.assertEqual(calls, [1])
                self.assertEqual(sorted(calls), [1] if stop == 1 else list(range(1, 8)))

    def test_cache_stops_at_first_writer_or_bad_plan(self):
        from unittest.mock import patch

        for stop in (1, 3):
            for failed in (False, True):
                calls = []

                def fetch(rid):
                    calls.append(rid)
                    if rid == stop:
                        return [] if failed else _station_api_jobs()
                    return _station_api_jobs("main_unit")

                runs = [dict(id=i, run_number=100 - i, event="push", head_branch="main", path=planner.WORKFLOW,
                             status="completed", conclusion="success", run_attempt=1, head_sha="a" * 40,
                             head_repository={"full_name": "o/r"}, updated_at="2027-01-15T07:00:00Z")
                        for i in range(1, 20)]
                with planner.ThreadPoolExecutor(6) as pool, patch.object(planner, "_git", return_value=b""):
                    read = planner._JobReads(pool, fetch, float("inf"))
                    result = planner._fresh_main_cache_groups(
                        runs, "o/r", 100, 100, read, {"main_unit"}, 1800000000, float("inf"), self.fail, {})
                self.assertEqual(result, set() if failed else {"main_unit"})
                self.assertEqual(sorted(calls), [1] if stop == 1 else list(range(1, 8)))

    def test_unused_exception_does_not_poison_next_scan(self):
        calls = []

        def fetch(rid):
            calls.append(rid)
            if rid == 3 and calls.count(3) == 1:
                raise TimeoutError()
            return [rid]

        with planner.ThreadPoolExecutor(6) as pool:
            read = planner._JobReads(pool, fetch, float("inf"))
            read(1)
            read.hints = [3]
            self.assertEqual(read(2), [2])
            self.assertIsInstance(read.pending[3].exception(), TimeoutError)
            read.begin()
            self.assertEqual(read(3), [3])
        self.assertEqual(calls.count(3), 2)

    def test_expired_lookahead_starts_no_extra_reads(self):
        calls = []
        with planner.ThreadPoolExecutor(6) as pool:
            read = planner._JobReads(pool, calls.append, 0)
            read(1)
            read.hints = range(3, 20)
            read(2)
        self.assertEqual(calls, [1, 2])


class TestStationMainPushAndSchedule(unittest.TestCase):
    seed = None

    def test_concurrent_listings_use_separate_connections(self):
        import threading
        from unittest.mock import patch, Mock

        barrier = threading.Barrier(3, timeout=5)
        seen = {}

        def get(api, path, token, deadline):
            seen[threading.get_ident()] = planner._connection.get()
            barrier.wait()
            return {"workflow_runs": []}

        with patch("urllib.request.getproxies", return_value={}), \
                patch("http.client.HTTPSConnection", side_effect=lambda host: Mock()), \
                patch.object(planner, "_gh", side_effect=get), \
                patch.dict(os.environ, GITHUB_RUN_ATTEMPT="1", GITHUB_REPOSITORY="o/r", GITHUB_TOKEN="t",
                           GITHUB_RUN_ID="100", GITHUB_RUN_NUMBER="100", GITHUB_SHA="a" * 40), \
                patch.object(planner, "_git", return_value=b"a" * 40):
            planner.main_push(lambda _: None)
        self.assertEqual(len(set(seen.values())), 3)
        for conn in seen.values():
            conn.close.assert_called_once()

    def setUp(self) -> None:
        self._old_git_env = {k: os.environ.pop(k) for k in list(os.environ) if k.startswith("GIT_")}
        os.environ["GIT_CONFIG_GLOBAL"] = os.devnull
        os.environ["GIT_CONFIG_NOSYSTEM"] = "1"
        self.addCleanup(self._restore_git_env)
        try:
            self.tmp = tempfile.mkdtemp(prefix="pion-station-main-plan-", dir="/dev/shm")
        except OSError:
            self.tmp = tempfile.mkdtemp(prefix="pion-station-main-plan-")
        self.addCleanup(shutil.rmtree, self.tmp)
        if self.seed:
            root, shas = self.seed
            shutil.copytree(root, self.tmp, dirs_exist_ok=True)
            self.shas = list(shas)
            return
        self.git("init", "-q")
        self.git("config", "user.email", "test@example.com")
        self.git("config", "user.name", "Test")
        self.shas = [
            self.commit("docs/a.md"),
            self.commit("pion/station-host/host_vault/src/vault_test.pion"),
            self.commit("pion/station-test-harness/packages/station_test_harness/src/main.pion"),
        ]

    def _restore_git_env(self) -> None:
        for k in list(os.environ):
            if k.startswith("GIT_"):
                del os.environ[k]
        os.environ.update(self._old_git_env)

    def git(self, *args: str) -> str:
        return subprocess.check_output(["git", *args], cwd=self.tmp).decode().strip()

    def commit(self, path: str) -> str:
        full = os.path.join(self.tmp, path)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "a", encoding="utf-8") as fh:
            fh.write(f"# {path}\n")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", path)
        return self.git("rev-parse", "HEAD")

    def base(self, sha: str, **kw) -> dict:
        r = {
            "id": 50, "run_number": 50, "event": "push", "head_branch": "main",
            "status": "completed", "conclusion": "success", "path": planner.WORKFLOW,
            "head_sha": sha, "run_attempt": 1, "head_repository": {"full_name": "o/r"},
            "updated_at": "2027-01-15T07:00:00Z",
        }
        r.update(kw)
        return r

    def run_main(
        self, runs, jobs=None, attempt="1", sha=None, fail=None,
        pr_runs=None, mg_runs=None, pr_trees=None, now_epoch=1800000000.0, include_guards=False,
    ):
        jobs = _station_api_jobs() if jobs is None else jobs
        pr_runs = [] if pr_runs is None else pr_runs
        mg_runs = [] if mg_runs is None else mg_runs
        pr_trees = {} if pr_trees is None else pr_trees

        def gh(api, path, token, deadline):
            if fail:
                raise fail
            if "/git/commits/" in path:
                csha = path.rsplit("/", 1)[-1]
                tsha = pr_trees.get(csha)
                return {"tree": {"sha": tsha}} if tsha else {}
            if "event=merge_group" in path:
                return {"workflow_runs": mg_runs[:50 if "per_page=50" in path else 25]}
            if "event=pull_request" in path:
                return {"workflow_runs": pr_runs}
            if "/jobs?" in path:
                rid = int(path.split("/")[-2])
                rows = jobs[rid] if isinstance(jobs, dict) else jobs
                return {"total_count": len(rows), "jobs": rows}
            return {"workflow_runs": runs[25:50] if "page=2" in path.split("&") else runs[:25]}

        env = {
            "GITHUB_RUN_ATTEMPT": attempt, "GITHUB_REPOSITORY": "o/r", "GITHUB_TOKEN": "t",
            "GITHUB_RUN_ID": "100", "GITHUB_RUN_NUMBER": "100",
            "GITHUB_SHA": sha or self.git("rev-parse", "HEAD"),
        }
        old_env, old_gh, old_cwd = dict(os.environ), planner._gh, os.getcwd()
        logs: list[str] = []
        try:
            os.environ.update(env)
            planner._gh = gh
            os.chdir(self.tmp)
            try:
                res = planner.main_push(logs.append, now_epoch=now_epoch)
            except Exception as e:
                logs.append(repr(e))
                res = {k: True for k in planner.ALL_BOOL_KEYS}
        finally:
            os.chdir(old_cwd)
            planner._gh = old_gh
            os.environ.clear()
            os.environ.update(old_env)
        if not include_guards:
            res.pop("launcher_guards", None)
        return {k for k, v in res.items() if v}, logs

    def test_planned_skip_matches_real_github_matrix_names(self) -> None:
        skipped_jobs = _station_api_jobs("host_portable_x64", "host_portable_arm64", "host_e2e")
        self.assertTrue(planner._planned_skip("host_portable_x64", skipped_jobs))
        self.assertTrue(planner._planned_skip("host_portable_arm64", skipped_jobs))
        self.assertTrue(planner._planned_skip("host_e2e", skipped_jobs))

    def test_main_reuses_same_repo_pr_tree_evidence(self) -> None:
        head_tree = self.git("rev-parse", "HEAD^{tree}")
        pr_sha = "d" * 40
        pr_run = self.base(pr_sha, id=90, run_number=90, event="pull_request", head_branch="feat/x")
        # 1. All green same-repo PR at exact same tree + fresh main CAS (< 4h) skips everything.
        got, logs = self.run_main(
            [self.base(self.shas[1])],
            jobs={50: _station_api_jobs(), 90: _station_api_jobs()},
            pr_runs=[pr_run],
            pr_trees={pr_sha: head_tree},
        )
        self.assertEqual(got, set(), logs)

        # 2. Partial PR (test_harness ran & passed, others skipped with real API matrix names) + green main baseline at shas[1]:
        # shas[1]->shas[2] only changed station-test-harness, which passed in PR 90 -> skips everything!
        pr_partial = _station_api_jobs("c_shims", "main_unit", "host_unit", "host_upkeep", "host_portable_x64",
                                       "host_portable_arm64", "host_e2e", "host_token", "host_engines", "host_rows_parity")
        got, logs = self.run_main(
            [self.base(self.shas[1])],
            jobs={50: _station_api_jobs(), 90: pr_partial},
            pr_runs=[pr_run],
            pr_trees={pr_sha: head_tree},
        )
        self.assertEqual(got, set(), logs)

        # 3. Failed job in PR at same tree forces that group to run.
        pr_fail = _station_api_jobs()
        for j in pr_fail:
            if j["name"] == "station-host-token":
                j["conclusion"] = "failure"
        got, logs = self.run_main(
            [self.base(self.shas[1])],
            jobs={50: _station_api_jobs(), 90: pr_fail},
            pr_runs=[pr_run],
            pr_trees={pr_sha: head_tree},
        )
        self.assertEqual(got, {"host_token"}, logs)

        # 4. Fork PR is ignored and falls back to main baseline diff.
        fork_pr = dict(pr_run, head_repository={"full_name": "fork/r"})
        got, logs = self.run_main(
            [self.base(self.shas[1])],
            jobs={50: _station_api_jobs(), 90: _station_api_jobs()},
            pr_runs=[fork_pr],
            pr_trees={pr_sha: head_tree},
        )
        self.assertEqual(got, {"test_harness"}, logs)

    def test_main_reuses_merge_group_tree_and_enforces_4h_cache_freshness(self) -> None:
        head_tree = self.git("rev-parse", "HEAD^{tree}")
        mg_sha = "c" * 40
        pr_sha = "d" * 40
        mg_run = self.base(mg_sha, id=95, run_number=95, event="merge_group", head_branch="gh-readonly-queue/main/pr-1")
        pr_run = self.base(pr_sha, id=90, run_number=90, event="pull_request", head_branch="feat/x")

        # 1. merge_group at head_tree is preferred over pull_request and skips all when main CAS is fresh (< 4h).
        got, logs = self.run_main(
            [self.base(self.shas[1], updated_at="2027-01-15T07:00:00Z")],
            jobs={50: _station_api_jobs(), 95: _station_api_jobs(), 90: _station_api_jobs("host_e2e")},
            mg_runs=[mg_run],
            pr_runs=[pr_run],
            pr_trees={mg_sha: head_tree, pr_sha: head_tree},
            now_epoch=1800000000.0,  # 2027-01-15T08:00:00Z (1h after base)
        )
        self.assertEqual(got, set(), logs)
        self.assertTrue(any("merge_group tree match: run 95" in line for line in logs), logs)

        # 2. When no push: main passed CAS groups within 4h (stale > 4h), CAS groups refresh while non-CAS stay skipped.
        #    host_e2e and host_engines do not write CAS and stay skipped; host_token already triggers station-host-linux-bin
        #    so host_linux_bin_cache stays false.
        got, logs = self.run_main(
            [self.base(self.shas[1], updated_at="2027-01-15T03:00:00Z")],
            jobs={50: _station_api_jobs(), 95: _station_api_jobs()},
            mg_runs=[mg_run],
            pr_trees={mg_sha: head_tree},
            now_epoch=1800000000.0,  # 5h after base
        )
        self.assertEqual(got, set(planner.MAIN_CACHE_GROUPS) - {"host_linux_bin"}, logs)
        self.assertNotIn("c_shims", got)
        self.assertNotIn("host_rows_parity", got)
        self.assertNotIn("host_e2e", got)
        self.assertNotIn("host_engines", got)
        self.assertNotIn("host_linux_bin_cache", got)

        # 3. When recent push: main (< 4h) skipped host_e2e (while station-host-linux-bin ran), nothing refreshes.
        got, logs = self.run_main(
            [self.base(self.shas[1], updated_at="2027-01-15T07:00:00Z")],
            jobs={50: _station_api_jobs("host_e2e"), 95: _station_api_jobs()},
            mg_runs=[mg_run],
            pr_trees={mg_sha: head_tree},
            now_epoch=1800000000.0,
        )
        self.assertEqual(got, set(), logs)

        # 4. Failed merge_group run (conclusion != success) is ignored.
        failed_mg = dict(mg_run, conclusion="failure")
        got, logs = self.run_main(
            [self.base(self.shas[1])],
            jobs={50: _station_api_jobs(), 95: _station_api_jobs()},
            mg_runs=[failed_mg],
            pr_trees={mg_sha: head_tree},
        )
        self.assertEqual(got, {"test_harness"}, logs)

    def run_cached_main(self, runs, jobs=None):
        mg = self.base("c" * 40, id=95, run_number=95, event="merge_group", head_branch="gh-readonly-queue/main/pr-1")
        return self.run_main(runs, jobs=jobs, mg_runs=[mg], pr_trees={mg["head_sha"]: self.git("rev-parse", "HEAD^{tree}")})

    def test_ui_does_not_select_station_or_bypass_cache_refresh(self) -> None:
        ui = "pion/ui/packages/sf/src/example.pion"
        self.assertEqual(planner._input_changes([ui, "pion/ui/pion.lock"]), {})
        mixed = planner._input_changes([ui, "station/test/front-wire-golden.json"])
        self.assertEqual(set(mixed), {"host_upkeep"})
        unknown = planner._input_changes([ui, "pion/ui-new/src/app.pion"])
        self.assertEqual(set(unknown), set(planner.ALL_WORK_KEYS))

        self.commit(ui)
        for hour, refresh in (("07", False), ("03", True)):
            with self.subTest(hour=hour):
                got, logs = self.run_cached_main([self.base(self.shas[-1], updated_at=f"2027-01-15T{hour}:00:00Z")])
                self.assertEqual("host_upkeep" in got, refresh, logs)

    def test_main_cache_hard_inputs_refresh_only_their_scope(self) -> None:
        station = {"main_unit", "test_harness"}
        groups = set(planner.MAIN_CACHE_GROUPS) - {"host_linux_bin"}
        host_scope = groups - station - {"host_token"} | {"host_linux_bin_cache"}
        for path, expected in (
            ("pion/client-core/pion.lock", {"host_token"}),
            ("pion/client-core/pion.toml", {"host_token"}),
            ("pion/station-host/pion.lock", host_scope),
            ("pion/station-host/host_upkeep/pion.lock", host_scope),
            ("pion/station-host/pion.toml", host_scope),
            ("pion/tools/codecgen/pion.toml", host_scope),
            ("pion/sched/pion.toml", host_scope),
            ("pion/base/pion.toml", groups),
            ("pion/rules/pion.toml", host_scope | station),
            ("pion/station/pion.toml", station),
            ("pion/station/pion.lock", station),
            ("pion/station-test-harness/packages/example/pion.lock", station),
            ("pion/station-main/pion.toml", station),
            ("pion/station-test-harness/pion.lock", station),
            ("pion/station/TOOLCHAIN", groups),
            ("pion/app/TOOLCHAIN", {"host_token"}),
            ("pion/station/scripts/ensure-pionc.sh", groups),
            (".github/actions/pion-cas/action.yml", groups),
            ("client/shell/src/net.rs", {"host_unit", "host_upkeep"}),
            ("libs/mesh-transport/src/lib.rs", {"host_unit", "host_upkeep"}),
            ("vendor/iroh/src/lib.rs", {"host_unit", "host_upkeep"}),
            ("client/Cargo.toml", {"host_unit", "host_upkeep"}),
            ("client/Cargo.lock", {"host_unit", "host_upkeep"}),
        ):
            with self.subTest(path=path):
                base = self.git("rev-parse", "HEAD")
                self.commit(path)
                got, logs = self.run_cached_main([self.base(base, updated_at="2027-01-15T07:55:00Z")])
                self.assertEqual(got, expected, logs)
                self.assertTrue(any(f"hard cache input {path!r}" in line for line in logs), logs)

    def test_main_cache_shared_source_throttle(self) -> None:
        self.commit("pion/station/packages/sql_db/src/meter.pion")
        expected_refresh = (set(planner.MAIN_CACHE_GROUPS) - {"host_linux_bin", "host_token"}) | {"host_linux_bin_cache"}
        for ts, expected in (
            ("07:15:00", expected_refresh),
            ("07:29:59", expected_refresh),
            ("07:30:00", {"host_unit"}),
            ("07:49:59", {"host_unit"}),
            ("07:50:00", set()),
            ("07:55:00", set()),
        ):
            with self.subTest(ts=ts):
                got, logs = self.run_cached_main([self.base(self.shas[-1], updated_at=f"2027-01-15T{ts}Z")])
                self.assertEqual(got, expected, logs)
                if expected == expected_refresh:
                    self.assertTrue(any("refreshing main CAS cache" in line and "meter.pion" in line for line in logs), logs)
                elif expected == {"host_unit"}:
                    self.assertTrue(any("host_unit: refreshing main CAS cache" in line and "> 600s" in line for line in logs), logs)
                    self.assertTrue(any("host_upkeep: throttling main CAS refresh" in line and "<= 1800s" in line for line in logs), logs)
                else:
                    self.assertTrue(any("host_unit: throttling main CAS refresh" in line and "<= 600s" in line for line in logs), logs)
                    self.assertTrue(any("throttling main CAS refresh" in line and "meter.pion" in line for line in logs), logs)

    def test_main_cache_shared_source_scopes_and_exemptions(self) -> None:
        groups = set(planner.MAIN_CACHE_GROUPS) - {"host_linux_bin"}
        shared = groups - {"host_token"} | {"host_linux_bin_cache"}
        hosts = shared - {"main_unit", "test_harness"}
        for path, expected in (
            ("pion/station/packages/sql_db/src/sql_db_test.pion", set()),
            ("pion/station/packages/sql_db/README.md", set()),
            ("client/shell/README.md", set()),
            ("pion/station-host/tests/e2e/foo.test.ts", set()),
            ("pion/station-host/tests/steady/opens.py", set()),
            ("pion/station-host/tests/cards.mjs", set()),
            ("pion/station-host/host_main/src/main.pion", hosts - {"host_upkeep"}),
            ("pion/station-host/scripts/build.sh", hosts),
            ("pion/client-core/packages/sync/src/a.pion", {"host_token"}),
            ("pion/client-core/packages/sync/src/a_test.pion", set()),
            ("pion/client-core/packages/core_gate/src/a.pion", set()),
            *((f"pion/station-host/host_plugins/tests/a.{ext}", set()) for ext in ("ts", "mjs", "json", "py", "sh")),
            ("pion/station-host/tests/hub_rig/foo.test.mjs", set()),
            ("pion/station-host/tests/hub_rig/src/main.pion", {"host_upkeep"}),
            ("pion/station-host/tests/runtime/src/main.pion", {"host_upkeep"}),
            ("pion/station-host/tests/streams/src/main.pion", {"host_upkeep"}),
            ("pion/station-host/tests/streams/sockets.c", {"host_upkeep"}),
            ("pion/station-host/tests/runtime/pion.toml", {"host_upkeep"}),
            ("pion/station-main/scripts/test_ci_plan_pion_station_main.py", set()),
            ("pion/station-test-harness/pion.toml", set()),
            ("pion/station-host/host_runtime/src/x.pion", hosts),
            ("pion/station-host/host_connects/tests/src/main.pion", {"host_upkeep"}),
            ("pion/station-main/packages/station_common/src/x.pion", shared),
            ("pion/base/packages/base_codec/notes.md", set()),
            ("pion/base/packages/base_codec/src/json.pion", groups),
            ("pion/rules/packages/form/src/form.pion", shared),
            ("pion/sched/packages/sched_core/src/core.pion", hosts),
            ("pion/tools/codecgen/packages/codecgen_rt/src/runtime.pion", hosts),
        ):
            with self.subTest(path=path):
                base = self.git("rev-parse", "HEAD")
                self.commit(path)
                got, logs = self.run_cached_main([self.base(base, updated_at="2027-01-15T06:00:00Z")])
                self.assertEqual(got, expected, logs)

    def test_main_cache_missing_jobs_refresh_only_unresolved_groups(self) -> None:
        runs = [self.base(self.shas[-1]), self.base(self.shas[0], id=40, run_number=40)]
        # Omit run 40 so jobs_of raises after the other groups have a verified writer.
        jobs = {50: _station_api_jobs("host_upkeep", "main_unit"), 95: _station_api_jobs()}
        got, logs = self.run_cached_main(runs, jobs)
        self.assertEqual(got, {"host_upkeep", "main_unit"}, logs)
        self.assertTrue(any("run 40 jobs unavailable" in line for line in logs), logs)

    def test_main_cache_unverifiable_writer_never_falls_back(self) -> None:
        from unittest.mock import patch

        head = self.shas[-1]
        other = self.commit("other.txt")
        self.git("checkout", "-q", "--detach", head)
        older = self.base(head, id=40, run_number=40)
        expected_refresh = set(planner.MAIN_CACHE_GROUPS) - {"host_linux_bin"}
        for sha in ("bad", other):
            got, logs = self.run_cached_main([older, self.base(sha)])
            self.assertEqual(got, expected_refresh, logs)
            self.assertTrue(any("cannot verify" in line and "run 50" in line for line in logs), logs)
        with patch.object(planner, "_changes", side_effect=OSError("diff failed")) as diff:
            got, logs = self.run_cached_main([older, self.base(self.shas[0])])
            self.assertEqual(got, expected_refresh, logs)
            self.assertTrue(any("diff failed" in line for line in logs), logs)
            diff.assert_called_once_with(self.shas[0], "HEAD")

    def test_main_cache_uses_last_actual_pass_per_group(self) -> None:
        from unittest.mock import patch

        recent = self.commit("pion/station/packages/sql_db/src/meter.pion")
        self.commit("docs/b.md")
        runs = [
            self.base(self.shas[-1], id=40, run_number=40, updated_at="2027-01-15T07:15:00Z"),
            self.base(recent, updated_at="2027-01-15T07:50:00Z"),
        ]
        jobs = {40: _station_api_jobs(), 50: _station_api_jobs("host_upkeep"), 95: _station_api_jobs()}
        with patch.object(planner, "_changes", wraps=planner._changes) as diff:
            got, logs = self.run_cached_main(runs, jobs)
            self.assertEqual(got, {"host_upkeep"}, logs)
            self.assertTrue(any("main run 40 2700s ago" in line for line in logs), logs)
            self.assertEqual(diff.call_count, 2)

    def test_main_reuses_ancestor_merge_group_tree_evidence(self) -> None:
        # MQ wave: base (shas[1]) -> C1 (shas[2], touches test_harness, MG 91 passed) -> HEAD (unrelated docs, MG 92 skipped test_harness).
        c1_sha = self.shas[2]
        c1_tree = self.git("rev-parse", f"{c1_sha}^{{tree}}")
        head_sha = self.commit("docs/tail-pr.md")
        head_tree = self.git("rev-parse", f"{head_sha}^{{tree}}")
        mg_c1_sha = "1" * 40
        mg_head_sha = "2" * 40
        mg_c1 = self.base(mg_c1_sha, id=91, run_number=91, event="merge_group", head_branch="gh-readonly-queue/main/pr-1")
        mg_head = self.base(mg_head_sha, id=92, run_number=92, event="merge_group", head_branch="gh-readonly-queue/main/pr-2")
        mg_head_skipped = _station_api_jobs(*planner.ALL_BOOL_KEYS)

        # 1. Ancestor C1 passed test_harness and C1..HEAD changed no test_harness input -> skips test_harness!
        got, logs = self.run_main(
            [self.base(self.shas[1], updated_at="2027-01-15T07:00:00Z")],
            jobs={50: _station_api_jobs(), 91: _station_api_jobs(), 92: mg_head_skipped},
            mg_runs=[mg_head, mg_c1],
            pr_trees={mg_c1_sha: c1_tree, mg_head_sha: head_tree},
            now_epoch=1800000000.0,
        )
        self.assertEqual(got, set(), logs)
        self.assertTrue(any(f"at ancestor {c1_sha[:8]}" in line for line in logs), logs)

        # 2. 4h CAS freshness counter-example: ancestor-reused group with stale (> 4h) main CAS still refreshes!
        got, logs = self.run_main(
            [self.base(self.shas[1], updated_at="2027-01-15T03:00:00Z")],
            jobs={50: _station_api_jobs(), 91: _station_api_jobs(), 92: mg_head_skipped},
            mg_runs=[mg_head, mg_c1],
            pr_trees={mg_c1_sha: c1_tree, mg_head_sha: head_tree},
            now_epoch=1800000000.0,
        )
        self.assertEqual(got, {"test_harness"}, logs)
        self.assertTrue(any("refreshing main CAS cache" in line for line in logs), logs)

        # 3. head_disqualified counter-example: HEAD's own MG failed test_harness -> ancestor C1 NEVER overrides!
        mg_head_failed = _station_api_jobs(*planner.ALL_BOOL_KEYS)
        for j in mg_head_failed:
            if j["name"] == "launcher-guards-and-harness":
                j["conclusion"] = "failure"
        got, logs = self.run_main(
            [self.base(self.shas[1], updated_at="2027-01-15T07:00:00Z")],
            jobs={50: _station_api_jobs(), 91: _station_api_jobs(), 92: mg_head_failed},
            mg_runs=[mg_head, mg_c1],
            pr_trees={mg_c1_sha: c1_tree, mg_head_sha: head_tree},
            now_epoch=1800000000.0,
        )
        self.assertEqual(got, {"test_harness"}, logs)

        # 4. Shallow history / git rev-list error: safe fail-open (falls back to running test_harness).
        orig_git = planner._git

        def flaky_git(*args: str) -> bytes:
            if args and args[0] == "rev-list":
                raise subprocess.CalledProcessError(128, ["git", *args])
            return orig_git(*args)

        planner._git = flaky_git
        try:
            got, logs = self.run_main(
                [self.base(self.shas[1], updated_at="2027-01-15T07:00:00Z")],
                jobs={50: _station_api_jobs(), 91: _station_api_jobs(), 92: mg_head_skipped},
                mg_runs=[mg_head, mg_c1],
                pr_trees={mg_c1_sha: c1_tree, mg_head_sha: head_tree},
                now_epoch=1800000000.0,
            )
        finally:
            planner._git = orig_git
        self.assertEqual(got, {"test_harness"}, logs)

        # 5. Correctness counter-example: C2 after C1 modifies test_harness without MG -> NEVER skips test_harness!
        self.commit("pion/station-test-harness/packages/station_test_harness/src/extra.pion")
        head2_sha = self.commit("docs/tail-pr-2.md")
        head2_tree = self.git("rev-parse", f"{head2_sha}^{{tree}}")
        got, logs = self.run_main(
            [self.base(self.shas[1], updated_at="2027-01-15T07:00:00Z")],
            jobs={50: _station_api_jobs(), 91: _station_api_jobs(), 92: mg_head_skipped},
            mg_runs=[mg_head, mg_c1],
            pr_trees={mg_c1_sha: c1_tree, mg_head_sha: head2_tree},
            now_epoch=1800000000.0,
        )
        self.assertEqual(got, {"test_harness"}, logs)

        # 6. Unmapped fail-open counter-example: C1..HEAD includes unmapped path -> NEVER skips work keys!
        self.commit("unknown_dir/foo.txt")
        head3_sha = self.git("rev-parse", "HEAD")
        head3_tree = self.git("rev-parse", f"{head3_sha}^{{tree}}")
        got, logs = self.run_main(
            [self.base(self.shas[1], updated_at="2027-01-15T07:00:00Z")],
            jobs={50: _station_api_jobs(), 91: _station_api_jobs(), 92: mg_head_skipped},
            mg_runs=[mg_head, mg_c1],
            pr_trees={mg_c1_sha: c1_tree, mg_head_sha: head3_tree},
            now_epoch=1800000000.0,
        )
        self.assertEqual(got, set(planner.ALL_WORK_KEYS), logs)

    def test_main_ancestor_merge_group_scans_past_base_sha(self) -> None:
        # Batch merge chain: prev (shas[1], push run 40 all passed) -> C1 (shas[2], touches test_harness,
        # green MG 91, push cancelled/absent) -> B (docs-only, green push run 50 that planned-skipped all
        # groups via C1 MG) -> HEAD (docs-only, MG 92 skipped all).
        c1_sha = self.shas[2]
        c1_tree = self.git("rev-parse", f"{c1_sha}^{{tree}}")
        b_sha = self.commit("docs/mid-batch.md")
        head_sha = self.commit("docs/tail-batch.md")
        head_tree = self.git("rev-parse", f"{head_sha}^{{tree}}")
        mg_c1_sha = "3" * 40
        mg_head_sha = "4" * 40
        mg_c1 = self.base(mg_c1_sha, id=91, run_number=91, event="merge_group", head_branch="gh-readonly-queue/main/pr-1")
        mg_head = self.base(mg_head_sha, id=92, run_number=92, event="merge_group", head_branch="gh-readonly-queue/main/pr-2")
        all_skipped = _station_api_jobs(*planner.ALL_BOOL_KEYS)
        runs = [
            self.base(b_sha, id=50, run_number=50, updated_at="2027-01-15T07:30:00Z"),
            self.base(self.shas[1], id=40, run_number=40, updated_at="2027-01-15T07:00:00Z"),
        ]

        # 1. HEAD walks past B (base_sha) to C1's green MG 91 and skips test_harness.
        got, logs = self.run_main(
            runs,
            jobs={50: all_skipped, 40: _station_api_jobs(), 91: _station_api_jobs(), 92: all_skipped},
            mg_runs=[mg_head, mg_c1],
            pr_trees={mg_c1_sha: c1_tree, mg_head_sha: head_tree},
            now_epoch=1800000000.0,
        )
        self.assertEqual(got, set(), logs)
        self.assertTrue(any(f"at ancestor {c1_sha[:8]}" in line for line in logs), logs)

        # 2. Counter-example: HEAD's own MG failed test_harness -> ancestor C1 never overrides head_disqualified.
        mg_head_failed = _station_api_jobs(*planner.ALL_BOOL_KEYS)
        for j in mg_head_failed:
            if j["name"] == "launcher-guards-and-harness":
                j["conclusion"] = "failure"
        got, logs = self.run_main(
            runs,
            jobs={50: all_skipped, 40: _station_api_jobs(), 91: _station_api_jobs(), 92: mg_head_failed},
            mg_runs=[mg_head, mg_c1],
            pr_trees={mg_c1_sha: c1_tree, mg_head_sha: head_tree},
            now_epoch=1800000000.0,
        )
        self.assertEqual(got, {"test_harness"}, logs)

        # 3. Counter-example: B..HEAD modifies test_harness input -> never skips test_harness.
        head2_sha = self.commit("pion/station-test-harness/packages/station_test_harness/src/after_b.pion")
        head2_tree = self.git("rev-parse", f"{head2_sha}^{{tree}}")
        got, logs = self.run_main(
            runs,
            jobs={50: all_skipped, 40: _station_api_jobs(), 91: _station_api_jobs(), 92: all_skipped},
            mg_runs=[mg_head, mg_c1],
            pr_trees={mg_c1_sha: c1_tree, mg_head_sha: head2_tree},
            now_epoch=1800000000.0,
        )
        self.assertEqual(got, {"test_harness"}, logs)

    def test_main_baseline_diff_and_fail_open(self) -> None:
        # shas[1] -> shas[2] touched only station-test-harness: only test_harness runs.
        got, logs = self.run_main([self.base(self.shas[1])])
        self.assertEqual(got, {"test_harness"}, logs)

        # Fail-open on API error, repeat attempt, non-ancestor, or missing baseline.
        all_keys = set(planner.ALL_BOOL_KEYS)
        for label, kw in (
            ("api fail", dict(runs=[self.base(self.shas[1])], fail=TimeoutError("timeout"))),
            ("attempt 2", dict(runs=[self.base(self.shas[1])], attempt="2")),
            ("baseline attempt 2", dict(runs=[self.base(self.shas[1], run_attempt=2)])),
            ("no baseline", dict(runs=[])),
            ("non-ancestor", dict(runs=[self.base("f" * 40)])),
            ("sha mismatch", dict(runs=[self.base(self.shas[1])], sha="e" * 40)),
        ):
            got, logs = self.run_main(**kw)
            self.assertEqual(got, all_keys, f"{label}: {logs}")

    def test_schedule_lazy_skip_and_warm(self) -> None:
        head = self.git("rev-parse", "HEAD")
        now_epoch = 1800000000.0
        fresh_ts = "2027-01-14T00:00:00Z"
        stale_ts = "2027-01-01T00:00:00Z"

        def run_sched(runs, jobs_by_id=None, sha=None, fail=None):
            jobs_by_id = {} if jobs_by_id is None else jobs_by_id

            def gh(api, path, token, deadline):
                if fail:
                    raise fail
                if "/jobs?" in path:
                    rid = int(path.split("/")[-2])
                    rows = jobs_by_id[rid]
                    return {"total_count": len(rows), "jobs": rows}
                return {"workflow_runs": runs}

            env = {"GITHUB_REPOSITORY": "o/r", "GITHUB_TOKEN": "t", "GITHUB_RUN_ID": "200", "GITHUB_SHA": sha or head}
            old_env, old_gh, old_cwd = dict(os.environ), planner._gh, os.getcwd()
            logs: list[str] = []
            try:
                os.environ.update(env)
                planner._gh = gh
                os.chdir(self.tmp)
                try:
                    res = planner.schedule_plan(logs.append, now_epoch=now_epoch)
                except Exception as e:
                    logs.append(repr(e))
                    res = {k: True for k in planner.ALL_BOOL_KEYS}
            finally:
                os.chdir(old_cwd)
                planner._gh = old_gh
                os.environ.clear()
                os.environ.update(old_env)
            return {k for k, v in res.items() if v}, logs

        # Fresh full-pass push or schedule at HEAD -> skip all.
        self.assertEqual(
            run_sched([self.base(head, id=150, run_number=150, updated_at=fresh_ts)], {150: _station_api_jobs()})[0],
            set(),
        )
        self.assertEqual(
            run_sched([self.base(head, id=151, run_number=151, event="schedule", updated_at=fresh_ts)], {151: _station_api_jobs()})[0],
            set(),
        )
        # Push at HEAD that skipped work groups does NOT count as full-pass -> runs all!
        self.assertEqual(
            run_sched([self.base(head, id=150, run_number=150, updated_at=fresh_ts)], {150: _station_api_jobs("host_e2e")})[0],
            set(planner.ALL_BOOL_KEYS),
        )
        # Stale (> 5 days) or older SHA or failed or API error -> runs all!
        self.assertEqual(
            run_sched([self.base(head, id=150, run_number=150, updated_at=stale_ts)], {150: _station_api_jobs()})[0],
            set(planner.ALL_BOOL_KEYS),
        )
        self.assertEqual(
            run_sched([self.base(self.shas[0], id=150, run_number=150, updated_at=fresh_ts)], {150: _station_api_jobs()})[0],
            set(planner.ALL_BOOL_KEYS),
        )
        self.assertEqual(
            run_sched([self.base(head, id=150, run_number=150, conclusion="failure", updated_at=fresh_ts)], {150: _station_api_jobs()})[0],
            set(planner.ALL_BOOL_KEYS),
        )
        self.assertEqual(run_sched([], fail=TimeoutError("api down"))[0], set(planner.ALL_BOOL_KEYS))

    def test_gh_transient_retry(self) -> None:
        import io
        import time
        import urllib.error
        from unittest.mock import patch

        class FakeResp:
            def __init__(self, body: bytes) -> None:
                self._buf = io.BytesIO(body)

            def __enter__(self):
                return self._buf

            def __exit__(self, *args):
                return False

        # 1. Transient TimeoutError retries once and caps single-request timeout at 10s.
        calls: list[float] = []

        def urlopen_timeout_once(req, timeout):
            calls.append(timeout)
            if len(calls) == 1:
                raise TimeoutError("transient timeout")
            return FakeResp(b'{"ok": true}')

        with patch("urllib.request.urlopen", side_effect=urlopen_timeout_once), patch("time.sleep") as mock_sleep:
            res = planner._gh("https://api.github.com", "/repos/o/r", "tok", time.monotonic() + 30.0)
        self.assertEqual(res, {"ok": True})
        self.assertEqual(len(calls), 2)
        self.assertTrue(all(t <= 10.0 for t in calls), calls)
        self.assertEqual(mock_sleep.call_count, 1)

        # 2. HTTP 502 retries once and succeeds.
        calls.clear()

        def urlopen_502_once(req, timeout):
            calls.append(timeout)
            if len(calls) == 1:
                raise urllib.error.HTTPError(req.full_url, 502, "Bad Gateway", {}, None)
            return FakeResp(b'{"retried": 502}')

        with patch("urllib.request.urlopen", side_effect=urlopen_502_once), patch("time.sleep") as mock_sleep:
            res = planner._gh("https://api.github.com", "/repos/o/r", "tok", time.monotonic() + 30.0)
        self.assertEqual(res, {"retried": 502})
        self.assertEqual(len(calls), 2)
        self.assertEqual(mock_sleep.call_count, 1)

        # 3. HTTP 404 does NOT retry.
        calls.clear()

        def urlopen_404(req, timeout):
            calls.append(timeout)
            raise urllib.error.HTTPError(req.full_url, 404, "Not Found", {}, None)

        with patch("urllib.request.urlopen", side_effect=urlopen_404), patch("time.sleep") as mock_sleep:
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                planner._gh("https://api.github.com", "/repos/o/r", "tok", time.monotonic() + 30.0)
        self.assertEqual(ctx.exception.code, 404)
        self.assertEqual(len(calls), 1)
        self.assertEqual(mock_sleep.call_count, 0)

        # 4. Remaining budget < 2.5s does NOT retry.
        calls.clear()
        with patch("urllib.request.urlopen", side_effect=urlopen_timeout_once), patch("time.sleep") as mock_sleep:
            with self.assertRaises(TimeoutError):
                planner._gh("https://api.github.com", "/repos/o/r", "tok", time.monotonic() + 2.0)
        self.assertEqual(len(calls), 1)
        self.assertEqual(mock_sleep.call_count, 0)

    def test_main_full_verified_preserves_non_cache_skips_when_push_listing_fails(self) -> None:
        head_tree = self.git("rev-parse", "HEAD^{tree}")
        mg_sha = "c" * 40
        mg_run = self.base(mg_sha, id=95, run_number=95, event="merge_group", head_branch="gh-readonly-queue/main/pr-1")
        jobs = {95: _station_api_jobs()}

        def gh_flaky_push_listing(api, path, token, deadline):
            if "/git/commits/" in path:
                return {"tree": {"sha": head_tree}}
            if "event=merge_group" in path:
                return {"workflow_runs": [mg_run]}
            if "event=pull_request" in path:
                return {"workflow_runs": []}
            if "/jobs?" in path:
                rid = int(path.split("/")[-2])
                rows = jobs[rid]
                return {"total_count": len(rows), "jobs": rows}
            if "event=push" in path:
                raise TimeoutError("push listing timed out")
            raise AssertionError(f"unexpected path: {path}")

        env = {
            "GITHUB_RUN_ATTEMPT": "1", "GITHUB_REPOSITORY": "o/r", "GITHUB_TOKEN": "t",
            "GITHUB_RUN_ID": "100", "GITHUB_RUN_NUMBER": "100",
            "GITHUB_SHA": self.git("rev-parse", "HEAD"),
        }
        old_env, old_gh, old_cwd = dict(os.environ), planner._gh, os.getcwd()
        logs: list[str] = []
        try:
            os.environ.update(env)
            planner._gh = gh_flaky_push_listing
            os.chdir(self.tmp)
            res = planner.main_push(logs.append, now_epoch=1800000000.0)
        finally:
            os.chdir(old_cwd)
            planner._gh = old_gh
            os.environ.clear()
            os.environ.update(old_env)
        self.assertTrue(res.pop("launcher_guards"))
        got = {k for k, v in res.items() if v}
        self.assertEqual(got, set(planner.MAIN_CACHE_GROUPS) - {"host_linux_bin"}, logs)
        self.assertFalse(res["c_shims"], logs)
        self.assertFalse(res["host_rows_parity"], logs)
        self.assertFalse(res["host_e2e"], logs)
        self.assertFalse(res["host_engines"], logs)
        self.assertFalse(res["host_linux_bin_cache"], logs)
        self.assertTrue(any("refreshing main CAS cache groups only" in line for line in logs), logs)

    def test_host_linux_bin_cache_refresh_and_suppression(self) -> None:
        # 1. host_e2e / host_engines reused from merge_group while station-host-linux-bin CAS is stale (> 4h)
        #    and no consumer (host_token, host_e2e, host_engines, host_rows_parity) is running:
        #    ONLY host_linux_bin_cache=True; host_e2e and host_engines remain False.
        prior_sha = self.git("rev-parse", "HEAD")
        base_sha = self.commit("docs/before-e2e.md")
        self.commit("pion/station-host/tests/e2e/vault-plain.test.ts")
        head_tree = self.git("rev-parse", "HEAD^{tree}")
        mg_sha = "e" * 40
        mg_run = self.base(mg_sha, id=95, run_number=95, event="merge_group", head_branch="gh-readonly-queue/main/pr-e2e")
        mg_jobs = _station_api_jobs(
            "c_shims", "main_unit", "test_harness", "host_unit", "host_upkeep",
            "host_portable_x64", "host_portable_arm64", "host_token", "host_engines", "host_rows_parity",
        )
        got, logs = self.run_main(
            [self.base(base_sha, id=50, run_number=50, updated_at="2027-01-15T03:00:00Z")],
            jobs={50: _station_api_jobs(), 95: mg_jobs},
            mg_runs=[mg_run],
            pr_trees={mg_sha: head_tree},
            now_epoch=1800000000.0,  # 5h after base
        )
        self.assertEqual(got, {"host_linux_bin_cache"}, logs)
        self.assertTrue(any("host_linux_bin_cache: run" in line for line in logs), logs)

        # 2. Within 4h, a push: main run passed station-host-linux-bin (even via host_linux_bin_cache alone,
        #    with all 4 consumers skipped) and no hard or >30m soft input changed -> host_linux_bin_cache=False.
        got, logs = self.run_main(
            [
                self.base(base_sha, id=51, run_number=51, updated_at="2027-01-15T07:30:00Z"),
                self.base(prior_sha, id=50, run_number=50, updated_at="2027-01-15T03:00:00Z"),
            ],
            jobs={
                51: _station_api_jobs(*planner.ALL_BOOL_KEYS, linux_bin_ran=True),
                50: _station_api_jobs(),
                95: mg_jobs,
            },
            mg_runs=[mg_run],
            pr_trees={mg_sha: head_tree},
            now_epoch=1800000000.0,
        )
        self.assertEqual(got, set(), logs)

        # 3. When host_e2e=True is already running (no merge_group pass), host_linux_bin_cache stays False.
        got, logs = self.run_main(
            [self.base(base_sha, id=50, run_number=50, updated_at="2027-01-15T03:00:00Z")],
            jobs={50: _station_api_jobs()},
            now_epoch=1800000000.0,
        )
        self.assertEqual(got, {"host_e2e"}, logs)
        self.assertNotIn("host_linux_bin_cache", got)

        # 4. When host_token=True is already running (e.g. baseline diff for host_token), host_linux_bin_cache stays False
        #    even when host_e2e was reused from merge_group and CAS is stale.
        self.commit("pion/station-host/tests/e2e/passwords.test.ts")
        head_tree_2 = self.git("rev-parse", "HEAD^{tree}")
        mg_sha_2 = "f" * 40
        mg_run_2 = self.base(mg_sha_2, id=96, run_number=96, event="merge_group", head_branch="gh-readonly-queue/main/pr-e2e2")
        got, logs = self.run_main(
            [self.base(base_sha, id=50, run_number=50, updated_at="2027-01-15T03:00:00Z")],
            jobs={50: _station_api_jobs(), 96: mg_jobs},
            mg_runs=[mg_run_2],
            pr_trees={mg_sha_2: head_tree_2},
            now_epoch=1800000000.0,
        )
        self.assertEqual(got, {"host_token"}, logs)
        self.assertNotIn("host_linux_bin_cache", got)

    def test_workflow_static_cas_seed_and_host_linux_bin_cache_wiring(self) -> None:
        wf = (REPO_ROOT / ".github/workflows/pion-station-main.yml").read_text(encoding="utf-8")
        self.assertNotIn("seed: station-host-engines", wf)
        self.assertIn("host_linux_bin_cache: ${{ steps.plan.outputs.host_linux_bin_cache }}", wf)
        self.assertIn("needs.pion-main-unit.outputs.host_linux_bin_cache == 'true'", wf)
        # Verify station-host-linux-bin gates its artifact upload on consumer outputs (not host_linux_bin_cache).
        linux_bin_block = wf.split("  station-host-linux-bin:\n", 1)[1].split("\n  station-host-e2e:\n", 1)[0]
        self.assertIn("needs.pion-main-unit.outputs.host_linux_bin_cache == 'true'", linux_bin_block)
        self.assertIn("seed: station-host", linux_bin_block)
        upload_step = linux_bin_block.split("- name: Upload shared Linux station-host binary\n", 1)[1].split("uses: actions/upload-artifact", 1)[0]
        self.assertIn("needs.pion-main-unit.outputs.host_e2e == 'true'", upload_step)
        self.assertNotIn("host_linux_bin_cache", upload_step)
        # Verify tail suites run unconditionally in station-host-linux-bin (including host_linux_bin_cache)
        # after build-linux-bin and before artifact upload, with zero setup/pnpm dependency and exact delegation parity.
        self.assertNotIn("./.github/actions/setup", linux_bin_block)
        tail_idx = linux_bin_block.index("- name: Run station-host tail suites")
        build_idx = linux_bin_block.index("id: build-linux-bin")
        upload_idx = linux_bin_block.index("- name: Upload shared Linux station-host binary")
        self.assertLess(build_idx, tail_idx)
        self.assertLess(tail_idx, upload_idx)
        tail_step = linux_bin_block[tail_idx:upload_idx]
        for suite in ("peers.mjs", "uploads", "slack_cards", "plugin_mcp", "cards.mjs", "events.mjs", "lifecycle.mjs"):
            self.assertIn(suite, tail_step)
        host_block = wf.split("  station-host:\n", 1)[1].split("\n  station-host-sessions:\n", 1)[0]
        m_lb = re.search(
            r"needs\.pion-main-unit\.result == 'success' && \(needs\.pion-main-unit\.outputs\.host_e2e == 'true'[^)]+\)",
            linux_bin_block,
        )
        self.assertIsNotNone(m_lb)
        assert m_lb is not None
        self.assertIn(f"HAS_LINUX_BIN: ${{{{ {m_lb.group(0)} }}}}", host_block)
        # CLI emits host_linux_bin_cache=false in --all / --pr / --queue-only / default modes.
        for cli_args in (["--all"], ["--pr"], ["--queue-only"], []):
            code, out = run_planner(cli_args, b"" if cli_args == ["--all"] else b"pion/station-host/tests/e2e/vault-plain.test.ts\n")
            self.assertEqual(code, 0, cli_args)
            self.assertIn("host_linux_bin_cache=false\n", out, cli_args)

    def test_queue_only_mode_and_workflow_dispatch_wiring(self) -> None:
        def run_cli(args: list[str], paths: list[str], nul: bool = True) -> dict[str, str]:
            payload = ("\0".join(paths) + ("\0" if paths else "")).encode("utf-8") if nul else ("\n".join(paths) + "\n").encode("utf-8")
            code, out = run_planner(args, payload)
            self.assertEqual(code, 0, args)
            return dict(line.split("=", 1) for line in out.splitlines() if line.strip())

        # 1. Mathematical partition invariant: pr ∪ queue_only == merge_group and pr ∩ queue_only == ∅.
        partition_cases = (
            ["pion/station-host/host_sessions/src/app.pion"],
            ["pion/station-host/host_upkeep/src/upkeep.pion"],
            ["pion/station-host/tests/e2e/vault-plain.test.ts"],
            ["pion/station-main/packages/station_sys/native/station_sys_test.c"],
            ["pion/station-main/packages/station_sys/native/station_sys.c"],
            ["pion/launcher/launcher/src/run.pion"],
            [".github/workflows/pion-station-main.yml"],
            ["docs/development.md", "pion/station-host/AGENTS.md"],
        )
        for paths in partition_cases:
            mg = planner.plan_paths(paths, pr=False)
            pr_res = planner.plan_paths(paths, pr=True)
            qo_res = planner.plan_paths(paths, queue_only=True)
            for k in planner.ALL_BOOL_KEYS:
                self.assertEqual(pr_res[k] or qo_res[k], mg[k], (paths, k, pr_res[k], qo_res[k], mg[k]))
                self.assertFalse(pr_res[k] and qo_res[k], (paths, k, pr_res[k], qo_res[k]))

        # 2. host_sessions change only: --pr defers host_upkeep + heavy suites, so queue-only runs them all (incl. host_upkeep).
        hs = run_cli(["--nul", "--queue-only"], ["pion/station-host/host_sessions/src/app.pion"])
        for k in ("host_upkeep", "host_e2e", "host_engines", "host_token", "host_portable_x64", "host_portable_arm64", "host_rows_parity"):
            self.assertEqual(hs[k], "true", (k, hs))
        for k in ("main_unit", "test_harness", "host_unit", "c_shims", "launcher_guards", "host_linux_bin_cache"):
            self.assertEqual(hs[k], "false", (k, hs))
        self.assertEqual(hs["portable_targets"], '["linux-x64","linux-arm64"]')

        # 3. Direct host_upkeep change: --pr already runs host_upkeep, so queue-only skips host_upkeep.
        hu = run_cli(["--nul", "--queue-only"], ["pion/station-host/host_upkeep/src/upkeep.pion"])
        self.assertEqual(hu["host_upkeep"], "false", hu)
        for k in ("host_e2e", "host_engines", "host_token", "host_portable_x64", "host_portable_arm64", "host_rows_parity"):
            self.assertEqual(hu[k], "true", (k, hu))

        # 4. Direct e2e test change: --pr already runs host_e2e, so queue-only skips host_e2e.
        e2e = run_cli(["--nul", "--queue-only"], ["pion/station-host/tests/e2e/vault-plain.test.ts"])
        for k in (*planner.ALL_BOOL_KEYS, "launcher_guards", "host_linux_bin_cache"):
            self.assertEqual(e2e[k], "false", (k, e2e))

        # 5. C shims change: --pr defers c_shims, so queue-only runs c_shims (plus deferred host suites for prod .c).
        cs_test = run_cli(["--nul", "--queue-only"], ["pion/station-main/packages/station_sys/native/station_sys_test.c"])
        self.assertEqual(cs_test["c_shims"], "true", cs_test)
        for k in ("main_unit", "test_harness", "host_unit", "host_upkeep", "host_e2e", "host_engines", "host_token",
                  "host_portable_x64", "host_portable_arm64", "host_rows_parity", "launcher_guards", "host_linux_bin_cache"):
            self.assertEqual(cs_test[k], "false", (k, cs_test))
        self.assertEqual(cs_test["portable_targets"], "[]")

        cs_src = run_cli(["--nul", "--queue-only"], ["pion/station-main/packages/station_sys/native/station_sys.c"])
        self.assertEqual(cs_src["c_shims"], "true", cs_src)
        for k in ("host_upkeep", "host_e2e", "host_engines", "host_token", "host_portable_x64", "host_portable_arm64", "host_rows_parity"):
            self.assertEqual(cs_src[k], "true", (k, cs_src))
        for k in ("main_unit", "test_harness", "host_unit", "launcher_guards", "host_linux_bin_cache"):
            self.assertEqual(cs_src[k], "false", (k, cs_src))

        # 6. Launcher change: --pr already runs x64 portable/token/engines/launcher_guards; queue-only runs only host_rows_parity.
        lch = run_cli(["--nul", "--queue-only"], ["pion/launcher/launcher/src/run.pion"])
        self.assertEqual(lch["host_rows_parity"], "true", lch)
        for k in ("host_portable_x64", "host_portable_arm64", "host_token", "host_engines", "host_e2e",
                  "main_unit", "test_harness", "host_unit", "host_upkeep", "c_shims", "launcher_guards", "host_linux_bin_cache"):
            self.assertEqual(lch[k], "false", (k, lch))
        self.assertEqual(lch["portable_targets"], "[]")

        # 7. Workflow-wide change (.github/workflows/pion-station-main.yml): --pr runs all, so queue-only is all false.
        wf_chg = run_cli(["--nul", "--queue-only"], [".github/workflows/pion-station-main.yml"])
        for k in (*planner.ALL_BOOL_KEYS, "launcher_guards", "host_linux_bin_cache"):
            self.assertEqual(wf_chg[k], "false", (k, wf_chg))
        self.assertEqual(wf_chg["portable_targets"], "[]")

        # 8. Unrelated docs change: all false.
        doc = run_cli(["--nul", "--queue-only"], ["docs/development.md", "pion/station-host/AGENTS.md"])
        for k in (*planner.ALL_BOOL_KEYS, "launcher_guards", "host_linux_bin_cache"):
            self.assertEqual(doc[k], "false", (k, doc))
        self.assertEqual(doc["portable_targets"], "[]")

        # 9. Mutually exclusive mode flags reject invalid combinations (CLI and Python API).
        for conflict in ("--all", "--pr", "--main", "--schedule"):
            self.assertEqual(run_planner(["--queue-only", conflict])[0], 2, f"--queue-only {conflict} must fail")
        with self.assertRaises(ValueError):
            planner.plan_paths([], force_all=True, queue_only=True)
        with self.assertRaises(ValueError):
            planner.plan_paths([], pr=True, queue_only=True)

        # 10. Workflow static wiring: workflow_dispatch inputs.scope + refs/heads/main guard + strict fail-open on queue-only.
        wf = WORKFLOW_PATH.read_text(encoding="utf-8")
        self.assertIn("  workflow_dispatch:\n    inputs:\n      scope:\n", wf)
        self.assertIn("DISPATCH_SCOPE: ${{ inputs.scope || 'all' }}", wf)
        self.assertIn('if [ "$GITHUB_EVENT_NAME" = workflow_dispatch ] && [ "${DISPATCH_SCOPE:-all}" = queue-only ]; then', wf)
        self.assertIn('if [ "$GITHUB_REF" = refs/heads/main ]; then', wf)
        self.assertIn("::warning::queue-only dispatch on refs/heads/main has no branch diff", wf)
        self.assertIn("ci_plan_pion_station_main.py --nul --queue-only", wf)
        self.assertIn("::warning::queue-only dispatch git-history.sh failed", wf)
        self.assertIn("::warning::queue-only dispatch merge-base unavailable", wf)
        self.assertIn("::warning::queue-only dispatch git diff failed", wf)
        self.assertIn("::warning::queue-only dispatch planner failed", wf)
        self.assertIn("::warning::queue-only dispatch plan validation failed", wf)

    def test_reuse_skips_tolerates_out_of_order_run_numbers_and_rejects_forks(self) -> None:
        # Linear history: older -> base -> out_of_order_newer -> HEAD.
        # GitHub Actions assigned a higher run_number (#51) to base than to newer commit (#50).
        older = self.commit("docs/older.md")
        base_sha = self.commit("docs/base.md")
        newer_sha = self.commit("docs/newer.md")
        head_sha = self.commit("docs/head.md")

        r_older = self.base(older, id=47, run_number=47)
        r_newer_ooo = self.base(newer_sha, id=50, run_number=50)
        r_base = self.base(base_sha, id=51, run_number=51)

        skipped_all = _station_api_jobs(*planner.ALL_BOOL_KEYS)
        jobs = {
            47: _station_api_jobs(),
            50: skipped_all,
            51: skipped_all,
        }
        got, logs = self.run_main(
            [r_base, r_newer_ooo, r_older],
            jobs=jobs,
            sha=head_sha,
        )
        self.assertEqual(got, set(), logs)
        self.assertTrue(any("passed in run 47, skipped as planned in run 51" in line for line in logs), logs)

        # True fork (side commit branched off older) must still fail open rather than skip.
        self.git("checkout", "-q", "--detach", older)
        side_sha = self.commit("docs/side.md")
        self.git("checkout", "-q", head_sha)
        r_side = self.base(side_sha, id=50, run_number=50)
        got_side, logs_side = self.run_main(
            [r_base, r_side, r_older],
            jobs=jobs,
            sha=head_sha,
        )
        self.assertEqual(got_side, set(planner.ALL_BOOL_KEYS), logs_side)

    def test_main_guard_inputs_and_workflow_contract(self):
        wf = (REPO_ROOT / planner.WORKFLOW).read_text()
        self.assertIn('"launcher_guards"', wf.split("validate_plan()")[1].split("emit_plan()")[0])
        self.assertNotIn('echo "launcher_guards=', wf)
        base = self.shas[-1]
        for path, expected in (("docs/ignore.md", False), ("pion/launcher/x.pion", True),
                               ("pion/launcher/launcher/src/x.pion", True), ("pion/station-test-harness/src/x.pion", True)):
            sha = self.commit(path)
            got, logs = self.run_main([self.base(base)], include_guards=True)
            self.assertEqual("launcher_guards" in got, expected, logs)
            base = sha
        self.assertIn("launcher_guards", self.run_main([], include_guards=True)[0])

    def test_rerun_only_warms_cache_and_never_renews_age(self):
        base = self.shas[-1]
        self.commit("pion/client-core/packages/sync/src/a.pion")
        for created, expected in (("07:45:00", set()), ("07:29:59", {"host_token"}),
                                  ("03:59:59", set(planner.MAIN_CACHE_GROUPS) - {"host_linux_bin"})):
            r = self.base(base, run_attempt=2, updated_at="2027-01-15T07:59:00Z",
                          created_at=f"2027-01-15T{created}Z")
            got, logs = self.run_cached_main([r])
            self.assertEqual(got, expected, logs)
            got, logs = self.run_main([r], include_guards=True)
            self.assertEqual(got, set(planner.ALL_BOOL_KEYS) | {"launcher_guards"}, logs)

    def test_failed_writer_blocks_older_cache(self):
        jobs = _station_api_jobs()
        for j in jobs:
            if j["name"] == "station-host-token":
                j["conclusion"] = "failure"
        got, logs = self.run_cached_main(
            [self.base(self.shas[-1], conclusion="failure"), self.base(self.shas[1], id=40, run_number=40)],
            {50: jobs, 40: _station_api_jobs(), 95: _station_api_jobs()})
        self.assertEqual(got, {"host_token"}, logs)

    def test_older_merge_group_needs_clean_tree_and_first_attempt(self):
        base = self.commit("pion/station/packages/host_shim/native/host_shim_test.c")
        self.commit("docs/x.md")
        runs = [self.base(base), self.base(self.shas[-1], id=40, run_number=40)]
        mg = [self.base(f"{i:040x}", id=i, run_number=i, event="merge_group") for i in range(95, 68, -1)]
        jobs = {50: _station_api_jobs("c_shims"), 69: _station_api_jobs()}
        for run in mg[:-1]:
            run["head_commit"] = {"id": run["head_sha"], "tree_id": "d" * 40}
        for sha, attempt, expected in ((base, 1, set()), (base, 2, {"c_shims"}), (self.shas[-1], 1, {"c_shims"})):
            mg[-1]["run_attempt"] = attempt
            mg[-1]["head_commit"] = {"id": mg[-1]["head_sha"], "tree_id": self.git("rev-parse", f"{sha}^{{tree}}")}
            got, logs = self.run_main(runs, jobs=jobs, mg_runs=mg,
                                      pr_trees={mg[-1]["head_sha"]: self.git("rev-parse", f"{sha}^{{tree}}")})
            self.assertEqual(got, expected, logs)

    def test_older_queue_tree_between_pushes_stops_at_input_change(self):
        first = self.shas[-1]
        boundary = self.commit("pion/station/packages/host_shim/native/host_shim_test.c")
        base = self.commit("docs/skip.md")
        self.commit("docs/head.md")
        runs = [self.base(base), self.base(first, id=40, run_number=40)]
        mg = [self.base(f"{i:040x}", id=i, run_number=i, event="merge_group") for i in range(95, 78, -1)]
        jobs = {50: _station_api_jobs("c_shims"), 79: _station_api_jobs()}
        for sha, expected in ((boundary, set()), (first, {"c_shims"})):
            mg[-1]["head_sha"] = sha
            got, logs = self.run_main(runs, jobs=jobs, mg_runs=mg,
                                      pr_trees={sha: self.git("rev-parse", f"{sha}^{{tree}}")})
            self.assertEqual(got, expected, logs)

    def test_verified_head_does_not_extend_skip_search(self):
        from unittest.mock import patch

        base = self.shas[-1]
        self.commit("docs/head.md")
        mg = self.base("a" * 40, id=95, run_number=95, event="merge_group")
        with patch.object(planner, "_list_verified_runs", wraps=planner._list_verified_runs) as listing:
            got, logs = self.run_main(
                [self.base(base), self.base(self.shas[1], id=40, run_number=40)],
                jobs={50: _station_api_jobs("c_shims"), 95: _station_api_jobs("host_e2e")},
                mg_runs=[mg], pr_trees={mg["head_sha"]: self.git("rev-parse", "HEAD^{tree}")})
            self.assertEqual(got, set(), logs)
            self.assertEqual(listing.call_count, 1)

    def test_main_reuses_second_push_page_but_stops_at_failure(self):
        runs = [self.base(self.shas[-1], id=10, run_number=10)]
        jobs = {10: _station_api_jobs()}
        for rid in range(11, 37):
            runs.insert(0, self.base(self.commit(f"docs/{rid}.md"), id=rid, run_number=rid))
            jobs[rid] = _station_api_jobs("c_shims")
        self.commit("docs/head.md")
        got, logs = self.run_main(runs, jobs=jobs)
        self.assertEqual(got, set(), logs)
        runs[24]["conclusion"] = "failure"
        self.assertEqual(self.run_main(runs, jobs=jobs)[0], {"c_shims"})


def _run_case(case, seed):
    import io

    TestStationMainPushAndSchedule.seed = seed
    stream = io.StringIO()
    result = unittest.TextTestRunner(stream=stream).run(case)
    return result.testsRun, "" if result.wasSuccessful() and not result.skipped else stream.getvalue()


def _parallel():
    from concurrent.futures import ProcessPoolExecutor

    started = time.monotonic()
    suite = unittest.defaultTestLoader.loadTestsFromModule(sys.modules[__name__])
    cases = [case for group in suite for case in group]
    if not cases:
        sys.exit("No planner tests discovered")
    # Start the tests that build real Git histories first. Each process takes
    # the next available case and owns its environment and writable checkout.
    cases.sort(key=lambda case: not isinstance(case, TestStationMainPushAndSchedule))
    fixture = TestStationMainPushAndSchedule()
    try:
        from unittest.mock import patch
        with patch.dict(os.environ):
            fixture.setUp()
        seed = (fixture.tmp, tuple(fixture.shas))
        with ProcessPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(_run_case, cases, [seed] * len(cases)))
    finally:
        if not fixture.doCleanups():
            sys.exit("Failed to remove the planner test fixture")
    count = sum(n for n, _ in results)
    errors = [message for _, message in results if message]
    for message in errors:
        print(message, file=sys.stderr)
    if count != suite.countTestCases() or errors:
        sys.exit(f"Failed: ran {count} of {suite.countTestCases()} tests, {len(errors)} unsuccessful")
    print(f"Ran {count} tests in {time.monotonic() - started:.3f}s\n\nOK", file=sys.stderr)


if __name__ == "__main__":
    if len(sys.argv) == 1:
        _parallel()
    else:
        if "--serial" in sys.argv:
            sys.argv.remove("--serial")
        unittest.main()
