#!/usr/bin/env python3
"""Unit tests for `pion/app/scripts/ci_plan_pion_ui.py`."""
from __future__ import annotations

import contextlib
from datetime import datetime, timezone
import functools
import io
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import tomllib
import unittest
import unittest.mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ci_core_reach  # noqa: E402
from ci_plan_pion_ui import (
    ALL_KEYS,
    ALL_TRIGGER_EXACT,
    BUILD_ONLY_GROUPS,
    GROUP_RUNS,
    MAIN_INPUTS,
    PLAN_STEP,
    checkouts,
    choose_baseline,
    group_evidence,
    has_warm_win_cas_entry,
    job_of,
    plan_main,
    plan_paths,
    probe_win_cold_cas,
    visible,
    win_cas_key_base,
)

# A git hook runs this with its repository's GIT_DIR, GIT_INDEX_FILE and the like set: every git these tests run (and
# the planner they run) would then read and write that repository. Each is run in a repository of its own, with none
# of them and no global or system config (a signing hook, an alias), put back as the tests end (scripts/undone_test.sh
# does the same).
_GIT_ENV: dict[str, str] = {}


def setUpModule() -> None:
    for k in [k for k in os.environ if k.startswith("GIT_")]:
        _GIT_ENV[k] = os.environ.pop(k)
    os.environ["GIT_CONFIG_GLOBAL"] = os.devnull
    os.environ["GIT_CONFIG_NOSYSTEM"] = "1"


def tearDownModule() -> None:
    for k in [k for k in os.environ if k.startswith("GIT_")]:
        del os.environ[k]
    os.environ.update(_GIT_ENV)
    _GIT_ENV.clear()


PLANNER_SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ci_plan_pion_ui.py")
REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
WORKFLOW_PATH = os.path.join(REPO_ROOT, ".github", "workflows", "pion-ui.yml")


def load_workflow_paths(event: str = "push") -> list[str]:
    workflow_paths: list[str] = []
    in_paths = False
    with open(WORKFLOW_PATH, encoding="utf-8") as fh:
        for line in fh:
            if line.rstrip() == f"  {event}:":
                break
        else:
            raise AssertionError(f"missing {event} trigger")
        for line in fh:
            if line.startswith("  ") and not line.startswith("    ") and line.strip() and not line.strip().startswith("#"):
                break
            if line.strip() == "paths:":
                in_paths = True
                continue
            if in_paths:
                stripped = line.strip()
                if not stripped or stripped.startswith("#"):
                    continue
                if stripped.startswith("- "):
                    workflow_paths.append(stripped[2:].strip().strip('"').strip("'"))
                else:
                    break
    return workflow_paths


def path_matches_glob(path: str, pattern: str) -> bool:
    if pattern.endswith("/**"):
        prefix = pattern[:-3]
        return path.startswith(prefix + "/")
    regex = "^" + re.escape(pattern).replace(r"\*\*", ".*").replace(r"\*", "[^/]*") + "$"
    return re.match(regex, path) is not None


def workflow_triggers_for(path: str, patterns: list[str]) -> bool:
    return any(path_matches_glob(path, pat) for pat in patterns)


class PlanPionUiTest(unittest.TestCase):
    def test_force_all(self) -> None:
        self.assertEqual(plan_paths([], force_all=True), {k: True for k in ALL_KEYS})

    def test_unrelated_station_branch_skips_everything(self) -> None:
        res = plan_paths([
            "pion/station-host/host_mesh/src/peer_rpc.pion",
            "station/src/hub.ts",
            "station/src/api/oldest.ts",
            ".github/workflows/pion-station-main.yml",
        ])
        self.assertEqual(res, {k: False for k in ALL_KEYS})

    def test_wasm_vm_outside_its_package_runs_nothing_here(self) -> None:
        # (its spec runner, benches and fixtures are pion-wasm-vm.yml's; the app links pion-packages' wasm_vm)
        res = plan_paths([
            "pion/wasm_vm/packages/wasm_spec/src/spec.pion",
            "pion/wasm_vm/bench/runner/src/main.pion",
            "pion/wasm_vm/tests/spec/SOURCES.md",
            "pion/wasm_vm/pion.toml",
            "pion/wasm_vm/AGENTS.md",
        ])
        self.assertEqual(res, {k: False for k in ALL_KEYS})

    def test_sched_runs_rules_sched_alone(self) -> None:
        # (pion-rules-sched tests pion/rules and pion/sched under its own rules_sched group)
        for p in (
            "pion/sched/packages/sched_core/src/decide.pion",
            "pion/sched/vectors/conformance.json",
            "pion/sched/packages/sched_plugin/src/runtime.pion",
            "pion/plugin_sdk/examples/sched_vn_affinity/manifest.json",
            "pion/plugin_sdk/examples/sched_model_router/manifest.json",
            "pion/plugin_sdk/examples/sched_vn_affinity/src/lib.pion",
            "pion/plugin_sdk/examples/sched_model_router/src/lib.pion",
            "pion/plugin_sdk/pion.toml",
            "pion/plugin_sdk/pion.lock",
        ):
            res = plan_paths([p])
            # (the plugin_sdk workspace's manifests are plugin_proto's too, which the web bundle links)
            web = p.endswith(("/pion.toml", "/pion.lock"))
            self.assertEqual(res, {k: k == "rules_sched" or (web and k == "web_build") for k in ALL_KEYS}, msg=p)

    def test_client_core_skips_ui_suites(self) -> None:
        for p, want_rules_sched in (
            ("pion/client-core/packages/sync/src/client.pion", False),
            ("pion/base/packages/wire/src/lib.pion", True),
            ("pion/rules/packages/lock/src/lib.pion", True),
        ):
            res = plan_paths([p])
            self.assertEqual(
                res,
                {
                    "ui_check": True,
                    "ui_smoke": False,
                    "ui_suites": False,
                    "host": True,
                    "host_win": True,
                    "client_core_test": True,
                    "rules_sched": want_rules_sched,
                    "client_core_contract": True,
                    "fullstack": True,
                    "web_build": True,
                },
                msg=p,
            )

    def test_rules_sched_not_triggered_by_unrelated_core_inputs(self) -> None:
        for p in (
            "pion/client-core/packages/sync/src/client.pion",
            "pion/client-core/packages/store/src/md_store.pion",
            "client/i18n/brand.ts",
            "shared/ops.ts",
            "pion/station/packages/sqlite_ffi/native/station_sqlite.c",
            "pion/plugin_registry/packages/plugin_registry/src/registry.pion",
        ):
            self.assertFalse(plan_paths([p])["rules_sched"], msg=p)
            self.assertFalse(plan_paths([p], main=True)["rules_sched"], msg=f"main {p}")

    def test_client_core_test_only_skips_host_fullstack_and_ui_check(self) -> None:
        res = plan_paths(["pion/client-core/test/fixtures/pc-scale.json.gz"])
        self.assertEqual(
            res,
            {k: k in ("client_core_test", "client_core_contract") for k in ALL_KEYS},
        )
        for name in ("shell-contract-parity.test.mjs", "live-contract-cloud-station.test.mjs"):
            self.assertEqual(
                plan_paths([f"pion/client-core/test/{name}"]),
                {k: k in ("client_core_test", "client_core_contract", "ui_check") for k in ALL_KEYS},
                name,
            )

    def test_core_gate_runs_the_client_core_jobs_alone(self) -> None:
        # (the gates' driver: no app, host or UI suite links it, and its `sfreplay-rpc` is the contract job's, on a PR too)
        for event in ("pull_request", "merge_group", None):
            for source in ("core_gate/src/perf_gate.pion", "gate_session/src/frame_told.pion", "pc_alloc_gate/src/main.pion", "core_gate/src/scale_rpc.pion"):
                res = plan_paths(["pion/client-core/packages/" + source], event=event)
                self.assertEqual(res, {k: k in ("client_core_test", "client_core_contract") for k in ALL_KEYS}, msg=event)

    def test_sqlite_ffi_runs_the_hosts_client_core_and_fullstack(self) -> None:
        # (every app host links it through `sql_native`)
        res = plan_paths(["pion/station/packages/sqlite_ffi/native/station_sqlite.c"])
        self.assertEqual(
            res,
            {k: k in ("ui_check", "host", "host_win", "client_core_test", "client_core_contract", "fullstack") for k in ALL_KEYS},
        )

    def test_plugin_protocol_and_registry_run_the_app_suites_too(self) -> None:
        # (settings links them for a plugin ask's card, whatever the core; only plugin_proto is in pion-rules-sched)
        self.assertEqual(
            plan_paths(["pion/plugin_sdk/packages/plugin_proto/src/hooks.pion"]),
            {k: True for k in ALL_KEYS},
        )
        self.assertEqual(
            plan_paths(["pion/plugin_registry/packages/plugin_registry/src/registry.pion"]),
            {k: k != "rules_sched" for k in ALL_KEYS},
        )

    def test_pure_ui_app_skips_client_core_jobs(self) -> None:
        # (an app source runs the contract too: `sfreplay-audit` counts the topics the app's sources subscribe to)
        for p, contract in (
            ("pion/ui/packages/sf/src/button.pion", False),
            ("pion/app/packages/sfapp/src/home.pion", True),
        ):
            res = plan_paths([p])
            self.assertEqual(
                res,
                {
                    "ui_check": True,
                    "ui_smoke": True,
                    "ui_suites": True,
                    "host": True,
                    "host_win": True,
                    "client_core_test": False,
                    "rules_sched": False,
                    "client_core_contract": False,
                    "fullstack": True,
                    "web_build": True,
                },
                msg=p,
            )

    def test_app_recordings_run_the_contract_too(self) -> None:
        for p in ("pion/app/e2e/traces/open-chat.trace", "pion/app/e2e/tapes/scroll.trace"):
            res = plan_paths([p])
            self.assertTrue(res["client_core_contract"], msg=p)
            self.assertTrue(res["ui_check"], msg=p)
            self.assertFalse(res["client_core_test"], msg=p)
        self.assertFalse(plan_paths(["pion/app/e2e/flows/x.txt"])["client_core_contract"])

    def test_station_reads_run_the_fullstack_step_alone(self) -> None:
        # (the station's store and reads the app's full-stack test runs over: that step, nothing of the app's else)
        for p in (
            "pion/station/packages/readops_views/src/entries.pion",
            "pion/station-main/packages/station_store/src/store.pion",
            "pion/fullstack/packages/sffullstack/src/journeys_test.pion",
        ):
            self.assertEqual(plan_paths([p]), {k: (k == "fullstack") for k in ALL_KEYS}, msg=p)

    def test_math_drawing_font_runs_the_core_test_and_is_checked_out(self) -> None:
        font = "client/math/font.json"
        self.assertIn(font, load_workflow_paths())
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            cos = checkouts(fh.read())
        # (gen-math-font.mjs --check in the test job, math-drawing.test.mjs in the contract job)
        for job in ("pion-client-core-test", "pion-client-core-contract"):
            self.assertIn("/client/math" if job == "pion-client-core-contract" else "/client/math/**", cos[job], job)
        for event in ("pull_request", "merge_group"):
            self.assertEqual(
                plan_paths([font], event=event),
                {k: k in ("client_core_test", "client_core_contract") for k in ALL_KEYS},
                event,
            )

    def test_sf_assets_data_also_runs_client_core_test(self) -> None:
        glyphs = "pion/ui/packages/sf_assets_data/src/math_glyphs.gz"
        res = plan_paths([glyphs])
        self.assertTrue(res["ui_suites"])
        self.assertTrue(res["client_core_test"])
        # (math-drawing.test.mjs reads the table in the contract job)
        self.assertTrue(res["client_core_contract"])
        for event in ("pull_request", "merge_group"):
            self.assertTrue(plan_paths([glyphs], event=event)["client_core_contract"], event)
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            self.assertIn("/pion/ui/packages/sf_assets_data", checkouts(fh.read())["pion-client-core-contract"])
        for other in (
            "pion/ui/packages/sf_assets_data/pion.toml",
            "pion/ui/packages/sf_assets_data/src/icon_data.pion",
            "pion/ui/packages/sf_assets_data/src/font_assets.pion",
            "pion/ui/packages/sf_assets_data/src/jetbrains_mono.ttf",
            "pion/ui/packages/sf_assets_data/src/math_glyphs.pion",
        ):
            r = plan_paths([other])
            self.assertFalse(r["client_core_test"], other)
            self.assertFalse(r["client_core_contract"], other)
            for k in ("ui_check", "ui_smoke", "ui_suites", "host", "host_win", "web_build", "fullstack"):
                self.assertTrue(r[k], (other, k))

    def test_contract_only_paths(self) -> None:
        patterns = load_workflow_paths()
        for p in (
            "cloud/src/auth.ts",
            "cloud/src/login.ts",
            "cloud/src/index.ts",
            "cloud/src/api.ts",
            "cloud/src/account.ts",
            "cloud/src/password.ts",
            "cloud/src/push.ts",
            "cloud/src/directory/types.ts",
            "pion/station-host/host_sessions/src/runtime_compat.pion",
            "pion/station-host/host_sessions/src/plugins_door.pion",
            "pion/station-host/host_sessions/src/plugin_chats.pion",
            "pion/station-host/host_sessions/src/move_member.pion",
            "pion/station-host/host_sessions/src/member_reads.pion",
            "pion/station-host/host_sessions/src/git_identities.pion",
            "pion/station-host/host_sessions/src/switch_station.pion",
            "pion/station-host/host_plugins/src/install.pion",
            "pion/station-host/host_plugins/src/asks.pion",
            "pion/station-host/host_sessions/src/scheduling_door.pion",
            "pion/station-host/host_mesh/src/hub_marks.pion",
            "pion/station-host/host_mesh/src/member.pion",
            "pion/station-host/host_mesh/src/member_builds.pion",
            "pion/station-host/host_sessions/src/member_events.pion",
            "pion/station-host/host_sessions/src/member_move.pion",
            "pion/station-host/host_sessions/src/member_session_preview.pion",
            "pion/station-host/host_sessions/src/members.pion",
            "pion/station-host/host_sessions/src/move_tool_plan.pion",
            "pion/station-host/host_sessions/src/presets_routes.pion",
            "pion/station-host/host_sessions/src/profiles_pace_job.pion",
            "pion/station-host/host_sessions/src/projects_batch.pion",
            "pion/station-host/host_sessions/src/projects_organize.pion",
            "pion/station-host/host_mesh/src/ws_records_plane.pion",
            "pion/station-host/host_vault/src/member_routes.pion",
            "pion/station-main/packages/station_vault/src/routes.pion",
        ):
            self.assertTrue(workflow_triggers_for(p, patterns), msg=f"outer push.paths missed {p}")
            res = plan_paths([p])
            expected = {k: (k == "client_core_contract") for k in ALL_KEYS}
            self.assertEqual(res, expected, msg=p)

    def test_i18n_and_shared_inputs_run_client_core_test_and_contract(self) -> None:
        patterns = load_workflow_paths()
        for p in ("client/i18n/brand.ts", "client/i18n/catalog/zh/station.json"):
            self.assertTrue(workflow_triggers_for(p, patterns), msg=f"outer push.paths missed {p}")
            res = plan_paths([p])
            expected = {k: (k in ("client_core_test", "client_core_contract")) for k in ALL_KEYS}
            self.assertEqual(res, expected, msg=p)
        for p in ("station/test/fixtures/vault-vectors.json", "shared/moved-from.ts"):
            self.assertTrue(workflow_triggers_for(p, patterns), msg=f"outer push.paths missed {p}")
            self.assertTrue(plan_paths([p])["client_core_contract"], msg=p)
        # (the client's shared modules the core's tests read: client_core_test alone)
        for p in ("client/delta-apply.ts", "client/base64.ts"):
            self.assertTrue(workflow_triggers_for(p, patterns), msg=f"outer push.paths missed {p}")
            self.assertTrue(plan_paths([p])["client_core_test"], msg=p)

        # Mixed UI + core inputs must run both ui_suites and client_core_test.
        for p in ("client/i18n/brand.ts", "client/delta-apply.ts"):
            mixed = plan_paths(["pion/app/web/app.js", p])
            self.assertTrue(mixed["ui_suites"], msg=p)
            self.assertTrue(mixed["client_core_test"], msg=p)

    def test_shell_contract_inputs_run_ui_check(self) -> None:
        """net_ops.pion and the Rust shell's sources run pion-ui-check's shell-contract-parity gate."""
        patterns = load_workflow_paths()
        for p in ("client/shell/src/net.rs", "client/shell/src/iroh_ops.rs", "pion/base/packages/shell/src/net_ops.pion"):
            self.assertTrue(workflow_triggers_for(p, patterns), msg=f"outer push.paths missed {p}")
            self.assertTrue(plan_paths([p])["ui_check"], msg=p)
        self.assertEqual(plan_paths(["client/shell/src/net.rs"]), {k: (k == "ui_check") for k in ALL_KEYS})

    def test_bundled_sqlite_version_runs_ui_check(self) -> None:
        """pion-ui-check's check-structure.mjs reads the bundled SQLite's version in client/Cargo.lock (rule 25)."""
        p = "client/Cargo.lock"
        self.assertTrue(workflow_triggers_for(p, load_workflow_paths()))
        self.assertEqual(plan_paths([p]), {k: (k == "ui_check") for k in ALL_KEYS})

    def test_operations_and_shapes_run_ui_check(self) -> None:
        """pion-ui-check's check-structure.mjs reads shared/ops.ts (rule 7) and shared/shapes (rule 8)."""
        for p in ("shared/ops.ts", "shared/shapes/schema.ts", "shared/shapes/common.ts"):
            for main in (False, True):
                res = plan_paths([p], main=main)
                self.assertTrue(res["ui_check"], msg=(p, main))
                self.assertTrue(res["client_core_test"], msg=(p, main))
        self.assertFalse(plan_paths(["shared/lock.ts"])["ui_check"])

    def test_core_api_header_runs_hosts_and_core_not_ui_suites(self) -> None:
        res = plan_paths(["pion/client-core/packages/core_abi/native/core_api.h"])
        self.assertEqual(
            res,
            {
                "ui_check": True,
                "ui_smoke": False,
                "ui_suites": False,
                "host": True,
                "host_win": True,
                "client_core_test": True,
                "rules_sched": False,
                "client_core_contract": True,
                "fullstack": True,
                "web_build": True,
            },
        )

    def test_android_only_paths_run_host_gate_without_ui_or_windows(self) -> None:
        for p in (
            "pion/app/android/apk.lock",
            "pion/app/android/apk.json",
            "pion/app/android/app/src/main/java/dev/mbui/CoreHost.java",
            "pion/app/android/app/src/main/AndroidManifest.xml",
        ):
            res = plan_paths([p])
            self.assertEqual(res, {k: (k == "host") for k in ALL_KEYS}, msg=p)

        res_script = plan_paths(["pion/app/scripts/check-android-java.py"])
        self.assertEqual(res_script, {k: (k in ("ui_check", "host")) for k in ALL_KEYS})

        res_test = plan_paths(["pion/app/scripts/test_check_android_java.py"])
        self.assertEqual(res_test, {k: (k == "ui_check") for k in ALL_KEYS})

    def test_git_pruner_and_motion_weights_scoping(self) -> None:
        self.assertEqual(
            plan_paths(["pion/app/scripts/prune_pion_git_cache.py"]),
            {k: (k in ("ui_check", "host_win", "client_core_test", "fullstack")) for k in ALL_KEYS},
        )
        for p in (
            "pion/app/scripts/test_prune_pion_git_cache.py",
            "pion/app/scripts/check-shell-syntax.py",
            "pion/app/scripts/test_check_shell_syntax.py",
            "pion/app/scripts/ci-upgrade-preflight.sh",
        ):
            self.assertEqual(plan_paths([p]), {k: (k == "ui_check") for k in ALL_KEYS}, msg=p)

        for p in (
            "pion/app/scripts/ci_run_replay_motion.sh",
            "pion/app/scripts/ui-motion-weights.json",
            "pion/app/scripts/pages-motion-weights.json",
            "pion/app/scripts/replay-motion-weights.json",
        ):
            self.assertEqual(plan_paths([p]), {k: (k in ("ui_check", "ui_suites")) for k in ALL_KEYS}, msg=p)

    def test_win_warm_and_ps1(self) -> None:
        res_ps1 = plan_paths(["bin/stillfail.ps1"])
        self.assertEqual(res_ps1, {k: (k == "ui_check") for k in ALL_KEYS})

        res_test = plan_paths([".github/test_win_warm.py"])
        self.assertEqual(res_test, {k: (k == "ui_check") for k in ALL_KEYS})

        res_warm = plan_paths([".github/win-warm.py"])
        self.assertEqual(
            res_warm,
            {
                "ui_check": True,
                "ui_smoke": False,
                "ui_suites": False,
                "host": False,
                "host_win": True,
                "client_core_test": False,
                "rules_sched": False,
                "client_core_contract": False,
                "fullstack": False,
                "web_build": False,
            },
        )

    def test_a_pull_request_runs_realsize_as_the_queue_will(self) -> None:
        import ci_plan_pion_ui as m

        def said(path: str, *args: str, cli: bool = False) -> list[str]:
            if cli:
                out = subprocess.run([sys.executable, PLANNER_SCRIPT, "--nul", *args], input=path.encode() + b"\0",
                                     capture_output=True, check=True).stdout.decode()
            else:
                buf = io.StringIO()
                old_stdin = sys.stdin
                try:
                    sys.stdin = io.TextIOWrapper(io.BytesIO(path.encode("utf-8") + b"\0"), encoding="utf-8")
                    with contextlib.redirect_stdout(buf):
                        rc = m.main(["--nul", *args])
                finally:
                    sys.stdin = old_stdin
                self.assertEqual(rc, 0)
                out = buf.getvalue()
            return [x for x in out.split() if x.startswith(("ui_realsize=", "ui_suites="))]

        cases = (
            ("pion/app/packages/sfpages/src/chat_body_node.pion", True),
            ("pion/ui/packages/sf/src/button.pion", True),
            ("pion/app/packages/sffixture/src/fixture.pion", True),
            ("pion/app/packages/sfapp_realsize/src/00_init_order_test.pion", True),
            ("pion/client-core/packages/store/src/a.pion", False),
            ("cloud/src/account.ts", False),
        )
        for idx, (path, due) in enumerate(cases):
            queue = said(path, "--event", "merge_group")
            self.assertEqual(queue, [f"ui_suites={'true' if due else 'false'}"], path)
            self.assertEqual(said(path, "--event", "pull_request", cli=(idx == 0)),
                             ["ui_suites=false", f"ui_realsize={'true' if due else 'false'}"], path)
            self.assertEqual([x for x in said(path) if x.startswith("ui_realsize=")], [], path)
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            text = fh.read()
        self.assertIn("\n      ui_realsize: ${{ steps.plan.outputs.ui_realsize }}\n", text)
        reads = [name for name, block in _job_blocks(text).items() if "needs.plan.outputs.ui_realsize == 'true'" in block]
        self.assertEqual(reads, ["pion-app-realsize"])

    def test_pull_request_vs_merge_group_tiering(self) -> None:
        # Ordinary UI change on pull_request keeps fast feedback (ui_check, ui_smoke)
        # while deferring heavy host, ui_suites (8 runs), host_win (2 Windows VMs), and fullstack to merge_group.
        pr = plan_paths(["pion/ui/packages/sf/src/button.pion"], event="pull_request")
        self.assertTrue(pr["ui_check"])
        self.assertTrue(pr["ui_smoke"])
        self.assertFalse(pr["host"])
        self.assertFalse(pr["fullstack"])
        self.assertFalse(pr["ui_suites"])
        self.assertFalse(pr["host_win"])

        mg = plan_paths(["pion/ui/packages/sf/src/button.pion"], event="merge_group")
        self.assertTrue(mg["host"])
        self.assertTrue(mg["ui_suites"])
        self.assertTrue(mg["host_win"])
        self.assertTrue(mg["ui_smoke"])
        self.assertTrue(mg["fullstack"])

        # sfpages/ changes keep fast feedback on pull_request and defer host/ui_suites/host_win/fullstack to merge_group.
        sfpages_pr = plan_paths(["pion/app/packages/sfpages/src/chat_body_node.pion"], event="pull_request")
        self.assertTrue(sfpages_pr["ui_check"])
        self.assertTrue(sfpages_pr["ui_smoke"])
        self.assertFalse(sfpages_pr["host"])
        self.assertFalse(sfpages_pr["ui_suites"])
        self.assertFalse(sfpages_pr["host_win"])
        self.assertFalse(sfpages_pr["fullstack"])

        sfpages_mg = plan_paths(["pion/app/packages/sfpages/src/chat_body_node.pion"], event="merge_group")
        self.assertTrue(sfpages_mg["host"])
        self.assertTrue(sfpages_mg["ui_suites"])
        self.assertTrue(sfpages_mg["host_win"])
        self.assertTrue(sfpages_mg["fullstack"])

        # Direct host inputs stay enabled on pull_request.
        for p in (
            "pion/app/android/apk.lock",
            "pion/app/native/linux_host.c",
            "pion/app/packages/stillfail_host/src/main.pion",
            "pion/app/packages/sffilm/src/main.pion",
            "pion/ui/packages/sf/native/bridge.c",
            "pion/app/packages/sfapp/native/tray.c",
            "pion/ui/packages/sf_assets_data/src/math_glyphs.pion",
            "pion/app/scripts/check-android-java.py",
            "pion/app/scripts/check-native-host.sh",
            "pion/app/scripts/check-terminal.sh",
            "pion/app/scripts/check-zero-hermes.sh",
            "pion/app/scripts/linux.sh",
            "pion/app/scripts/env.sh",
            "pion/app/scripts/link-stillfail.sh",
            "pion/app/scripts/build-stillfail.sh",
            "pion/app/scripts/core-init-sym.sh",
            "pion/app/scripts/android-pion.sh",
            "pion/client-core/packages/core_abi/native/core_api.h",
            "pion/client-core/packages/sql_native/src/db.pion",
            "pion/station/packages/sqlite_ffi/native/station_sqlite.c",
            ".github/actions/apt/action.yml",
            "pion/app/pion.toml",
            "pion/app/pion.lock",
            "pion/ui/pion.toml",
            "pion/client-core/pion.lock",
        ):
            r = plan_paths([p], event="pull_request")
            self.assertTrue(r["host"], msg=f"direct host input must run host on pull_request: {p}")

        # Pure internal client-core packages keep client_core_test + ui_check on PR and defer client_core_contract to merge_group.
        for p in (
            "pion/client-core/packages/store/src/md_store.pion",
            "pion/client-core/packages/views/src/chat_list.pion",
            "pion/client-core/packages/present/src/format.pion",
            "pion/client-core/packages/words/src/words.pion",
            "pion/client-core/packages/i18n/src/catalog.pion",
            "pion/client-core/packages/passwords/src/store.pion",
        ):
            r_pr = plan_paths([p], event="pull_request")
            self.assertTrue(r_pr["client_core_test"], msg=p)
            self.assertTrue(r_pr["ui_check"], msg=p)
            self.assertFalse(r_pr["client_core_contract"], msg=f"internal core pkg should defer contract on PR: {p}")
            self.assertFalse(r_pr["rules_sched"], msg=p)
            r_mg = plan_paths([p], event="merge_group")
            self.assertTrue(r_mg["client_core_contract"], msg=f"merge_group must run contract: {p}")

        # Direct contract inputs keep client_core_contract enabled on pull_request.
        for p in (
            "cloud/src/auth.ts",
            "client/format.ts",
            "pion/client-core/test/sfreplay-audit.test.mjs",
            "pion/app/e2e/traces/open-chat.trace",
            "pion/client-core/packages/sync/src/client.pion",
            "pion/client-core/packages/protocol/src/frame.pion",
            "pion/client-core/packages/core_runtime/src/run.pion",
            "pion/client-core/packages/core_runtime_direct/src/lib.pion",
            "pion/client-core/packages/sql_native/src/sql_native.pion",
            "pion/client-core/packages/core_bus/src/bus.pion",
            "pion/client-core/packages/vault/src/vault.pion",
            "pion/base/packages/wire/src/lib.pion",
            "pion/base/packages/base_codec/src/json.pion",
            "pion/rules/packages/lock/src/lib.pion",
            "pion/plugin_registry/packages/plugin_registry/src/registry.pion",
            "pion/plugin_sdk/packages/plugin_proto/src/hooks.pion",
            "scripts/native.ts",
            "pion/client-core/pion.toml",
            "pion/client-core/pion.lock",
            ".github/actions/node/action.yml",
        ):
            r_pr = plan_paths([p], event="pull_request")
            self.assertTrue(r_pr["client_core_contract"], msg=f"direct contract input must run contract on PR: {p}")

        # Direct ui_suites inputs run ui_suites on pull_request too.
        for p in (
            "pion/app/scripts/ui-motion-weights.json",
            "pion/app/e2e/flows/chat.txt",
            "pion/app/e2e/foo.pion",
        ):
            r = plan_paths([p], event="pull_request")
            self.assertTrue(r["ui_suites"], msg=p)
            self.assertFalse(r["host_win"], msg=p)

        # Direct pion/fullstack/ edits run fullstack on pull_request too; station packages defer to merge_group.
        r_fs_pr = plan_paths(["pion/fullstack/packages/sffullstack/src/main.pion"], event="pull_request")
        self.assertTrue(r_fs_pr["fullstack"])
        r_fs_mg = plan_paths(["pion/fullstack/packages/sffullstack/src/main.pion"], event="merge_group")
        self.assertTrue(r_fs_mg["fullstack"])
        for p in (
            "pion/station/packages/readops_views/src/entries.pion",
            "pion/station-main/packages/station_store/src/store.pion",
        ):
            r_pr = plan_paths([p], event="pull_request")
            self.assertFalse(r_pr["fullstack"], msg=f"station PR should defer fullstack: {p}")
            r_mg = plan_paths([p], event="merge_group")
            self.assertTrue(r_mg["fullstack"], msg=f"merge_group must run fullstack: {p}")

        # Cross-platform window* / win_text_polish* production paths must never trigger host_win on pull_request,
        # while still triggering host_win on merge_group; test-only and ui_check-only files skip host_win on both.
        for p in (
            "pion/app/packages/sfapp/src/window_chat.pion",
            "pion/app/packages/sfdesk/src/window_center.pion",
            "pion/ui/packages/sf/src/presented_windows.pion",
            "pion/app/packages/sfapp/src/win_text_polish.pion",
        ):
            r_pr = plan_paths([p], event="pull_request")
            self.assertFalse(r_pr["host_win"], msg=f"pull_request false positive host_win for {p}")
            r_mg = plan_paths([p], event="merge_group")
            self.assertTrue(r_mg["host_win"], msg=f"merge_group missing host_win for {p}")
        for p in (
            "pion/app/packages/sfapp/src/window_chat_wbtest_test.pion",
            "pion/app/packages/sfapp/src/win_text_polish_wbtest_test.pion",
            "pion/app/scripts/check-window-globals.py",
        ):
            for ev in ("pull_request", "merge_group"):
                self.assertFalse(plan_paths([p], event=ev)["host_win"], msg=f"{ev} false positive host_win for {p}")

        # Direct Windows paths run host_win on pull_request too.
        for p in (
            ".github/win-warm.py",
            "pion/app/windows/setup.c",
            "pion/app/e2e/win/setup.sh",
            "pion/app/native/win_hello.h",
            "pion/app/native/win_hello_test.c",
            "pion/app/native/station_uninstall_win.ps1",
            "pion/app/packages/stillfail_host/native/stillfail_station_win.c",
            "pion/app/packages/stillfail_host/native/stillfail_host_win_dir_test.c",
            "pion/app/packages/stillfail_host/native/stillfail_station_win_test.c",
            "pion/app/scripts/win.sh",
        ):
            r = plan_paths([p], event="pull_request")
            self.assertTrue(r["host_win"], msg=p)

        # Workflow/toolchain changes fail open to all on pull_request.
        for p in (".github/workflows/pion-ui.yml", "pion/app/TOOLCHAIN"):
            self.assertEqual(plan_paths([p], event="pull_request"), {k: True for k in ALL_KEYS}, msg=p)

    def test_toolchain_and_workflow_trigger_all(self) -> None:
        for p in (
            ".github/workflows/pion-ui.yml",
            "pion/app/TOOLCHAIN",
            "pion/app/TOOLCHAIN_SEED",
            "pion/app/scripts/check-toolchain.sh",
            "pion/app/scripts/ci_build_pion_toolchain.sh",
            "pion/app/scripts/ci_plan_pion_ui.py",
        ):
            self.assertEqual(plan_paths([p]), {k: True for k in ALL_KEYS}, msg=p)

    def test_leaf_packages_unit_tests_and_app_scripts_precision(self) -> None:
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            sparse = checkouts(fh.read())
        ok = {k: None for k in ALL_KEYS}

        # 1. pion/client-core and pion/base *_test.pion stay scoped to client_core_test (+ rules_sched for base).
        for p, expected in (
            ("pion/client-core/packages/sync/src/client_test.pion", {"client_core_test"}),
            ("pion/client-core/packages/i18n/src/catalog_wbtest_test.pion", {"client_core_test"}),
            ("pion/base/packages/wire/src/wire_test.pion", {"client_core_test", "rules_sched"}),
            ("pion/base/packages/base_codec/src/json_wbtest_test.pion", {"client_core_test", "rules_sched"}),
        ):
            for ev in ("pull_request", "merge_group"):
                got = {k for k, v in plan_paths([p], event=ev).items() if v}
                self.assertEqual(got, expected, msg=(p, ev))
            got_main = {k for k, v in plan_main([p], sparse, ok)[0].items() if v}
            self.assertEqual(got_main, expected, msg=(p, "main"))

        # 2. Leaf/specialized pion/app/packages/* exact groups on merge_group, main, and pull_request.
        leaf_cases = (
            ("pion/app/packages/sfapp_realsize/src/a.pion", {"ui_suites"}, set()),
            ("pion/app/packages/sfrealsize/src/a.pion", {"ui_suites"}, set()),
            ("pion/app/packages/sfapp_pages_test/src/a.pion", {"ui_suites"}, set()),
            ("pion/app/packages/sfapptest/src/a.pion", {"ui_check", "ui_suites"}, {"ui_check"}),
            ("pion/app/packages/sfreplay_flows/src/flow.pion", {"ui_suites", "client_core_contract"}, set()),
            ("pion/app/packages/sfreplay_flows/pion.toml", {"ui_suites"}, set()),
            ("pion/app/packages/sfstorybook/src/a.pion", {"ui_smoke"}, {"ui_smoke"}),
            ("pion/app/packages/stillfail_web/src/main.pion", {"web_build", "fullstack"}, {"web_build"}),
            ("pion/app/packages/sffilm/src/main.pion", {"host"}, {"host"}),
            ("pion/app/packages/stillfail_host/src/main.pion", {"ui_check", "host", "host_win"}, {"ui_check", "host"}),
            ("pion/app/packages/stillfail_host/native/stillfail_station_win.c", {"ui_check", "host", "host_win"}, {"ui_check", "host", "host_win"}),
            ("pion/app/packages/stillfail_host/src/foo_test.pion", {"host"}, {"host"}),
        )
        import ci_plan_pion_ui as m
        for p, mg_expected, pr_expected in leaf_cases:
            main_expected = mg_expected | ({"client_core_contract"} if m._is_coverage_ledger_app_input(p) else set())
            self.assertEqual({k for k, v in plan_paths([p], event="merge_group").items() if v}, mg_expected, msg=(p, "mg"))
            self.assertEqual({k for k, v in plan_paths([p], event="pull_request").items() if v}, pr_expected, msg=(p, "pr"))
            self.assertEqual({k for k, v in plan_main([p], sparse, ok)[0].items() if v}, main_expected, msg=(p, "main"))

        # 3. *_test.pion under pion/ui/packages and non-leaf pion/app/packages.
        test_cases = (
            ("pion/ui/packages/sf/src/button_wbtest_test.pion", {"ui_check"}, {"ui_check"}),
            ("pion/app/packages/core/src/core_test.pion", {"ui_check"}, {"ui_check"}),
            ("pion/app/packages/sfbase/src/foo_wbtest_test.pion", {"ui_check"}, {"ui_check"}),
            ("pion/app/packages/sfdesk/src/inbox_test.pion", {"ui_check"}, {"ui_check"}),
            ("pion/app/packages/sfapp/src/home_test.pion", {"ui_smoke", "ui_suites"}, {"ui_smoke"}),
            ("pion/app/packages/sfapp/src/kept_styles_wbtest_test.pion", {"ui_check", "ui_smoke", "ui_suites"}, {"ui_check", "ui_smoke"}),
            ("pion/app/packages/stillfail/src/boot_test.pion", {"ui_smoke"}, {"ui_smoke"}),
            ("pion/app/packages/sfpages/src/chat_test.pion", {"ui_suites"}, set()),
            ("pion/app/packages/sfpages/src/kept_styles_wbtest_test.pion", {"ui_check", "ui_suites"}, {"ui_check"}),
        )
        for p, mg_expected, pr_expected in test_cases:
            self.assertEqual({k for k, v in plan_paths([p], event="merge_group").items() if v}, mg_expected, msg=(p, "mg"))
            self.assertEqual({k for k, v in plan_paths([p], event="pull_request").items() if v}, pr_expected, msg=(p, "pr"))
            self.assertEqual({k for k, v in plan_main([p], sparse, ok)[0].items() if v}, mg_expected, msg=(p, "main"))

        # 4. pion/app/scripts/* exact consumer mapping and ignored non-shell scripts.
        script_cases = (
            ("pion/app/scripts/test-stillfail-web.mjs", {"web_build"}, {"web_build"}),
            ("pion/app/scripts/cold-start-web.mjs", {"web_build"}, {"web_build"}),
            ("pion/app/scripts/memory-idb.mjs", {"web_build"}, {"web_build"}),
            ("pion/app/scripts/rerecord.sh", {"ui_check", "ui_suites"}, {"ui_check"}),
            ("pion/app/scripts/sfstorybook_known_upstream_red.json", {"ui_smoke"}, {"ui_smoke"}),
            ("pion/app/scripts/linux.sh", {"ui_check", "host"}, {"ui_check", "host"}),
            ("pion/app/scripts/win.sh", {"ui_check", "host_win"}, {"ui_check", "host_win"}),
            ("pion/app/scripts/win-compiler.sh", {"ui_check", "host_win"}, {"ui_check", "host_win"}),
            ("pion/app/scripts/pion_git_checkouts.sh", {"ui_check", "host_win"}, {"ui_check"}),
            ("pion/app/scripts/env.sh", {"ui_check", "web_build", "host", "host_win"}, {"ui_check", "host"}),
            ("pion/app/scripts/link-stillfail.sh", {"ui_check", "web_build", "host", "host_win"}, {"ui_check", "host"}),
            ("pion/app/scripts/build-stillfail.sh", {"ui_check", "web_build", "host", "host_win"}, {"ui_check", "host", "web_build"}),
            ("pion/app/scripts/core-init-sym.sh", {"ui_check", "web_build", "host", "host_win"}, {"ui_check", "host"}),
            ("pion/app/scripts/prune_pion_git_cache.py", {"ui_check", "host_win", "client_core_test", "fullstack"}, {"ui_check", "client_core_test"}),
            ("pion/app/scripts/ios.sh", {"ui_check"}, {"ui_check"}),
            ("pion/app/scripts/helper-signature.sh", {"ui_check"}, {"ui_check"}),
            ("pion/app/scripts/mac-app.sh", {"ui_check"}, {"ui_check"}),
            ("pion/app/scripts/mac-sign-station-tar.sh", {"ui_check"}, {"ui_check"}),
            ("pion/app/scripts/web-app.sh", {"ui_check"}, {"ui_check"}),
            ("pion/app/scripts/beta.sh", {"ui_check"}, {"ui_check"}),
            ("pion/app/scripts/window-globals-baseline.json", {"ui_check"}, {"ui_check"}),
            ("pion/app/scripts/gen-carried.mjs", set(), set()),
            ("pion/app/scripts/mac-dmg-layout.py", set(), set()),
            ("pion/app/scripts/trace.mjs", set(), set()),
            ("pion/app/scripts/waitfor.mjs", set(), set()),
        )
        for p, mg_expected, pr_expected in script_cases:
            self.assertEqual({k for k, v in plan_paths([p], event="merge_group").items() if v}, mg_expected, msg=(p, "mg"))
            self.assertEqual({k for k, v in plan_paths([p], event="pull_request").items() if v}, pr_expected, msg=(p, "pr"))
            self.assertEqual({k for k, v in plan_main([p], sparse, ok)[0].items() if v}, mg_expected, msg=(p, "main"))

        # 5. Unknown new packages and scripts continue to fail open.
        unknown_pkg = plan_paths(["pion/app/packages/brand_new_pkg/src/a.pion"], event="merge_group")
        for k in ("ui_check", "ui_smoke", "ui_suites", "host", "host_win", "fullstack"):
            self.assertTrue(unknown_pkg[k], msg=f"unknown app pkg must fail open for {k}")
        unknown_pkg_test = plan_paths(["pion/app/packages/brand_new_pkg/src/a_test.pion"], event="merge_group")
        for k in ("ui_check", "ui_smoke", "ui_suites", "host", "host_win", "fullstack"):
            self.assertTrue(unknown_pkg_test[k], msg=f"unknown app pkg test must fail open for {k}")
        unknown_script = plan_paths(["pion/app/scripts/brand_new_helper.py"], event="merge_group")
        for k in ("ui_check", "ui_smoke", "ui_suites", "host", "host_win"):
            self.assertTrue(unknown_script[k], msg=f"unknown app script must fail open for {k}")

    def test_desktop_icons_run_hygiene(self) -> None:
        for main in (False, True):
            plan = plan_paths(["pion/app/scripts/mac-icon.swift"], main=main)
            self.assertEqual({k for k, v in plan.items() if v}, {"ui_check"}, main)
            for icon in ("pion/app/linux/AppIcon-0123456789ab.png", "pion/app/windows/AppIcon-0123456789ab.ico"):
                self.assertTrue(plan_paths([icon], main=main)["ui_check"], (icon, main))

    def test_leaf_package_and_app_script_anti_drift_guards(self) -> None:
        import ci_plan_pion_ui as m

        # 1. Verify every leaf package excluded from host/host_win/fullstack is absent from their pion.toml closures.
        host_closure = _package_closure("pion/app/packages/stillfail_host") | _package_closure("pion/app/packages/sffilm")
        host_win_closure = _package_closure("pion/app/packages/stillfail_host")
        fullstack_closure = _package_closure("pion/fullstack/packages/sffullstack")

        for pkg, groups in m._APP_LEAF_PACKAGE_GROUPS.items():
            sample = f"pion/app/packages/{pkg}/src/x.pion"
            if "host" not in groups:
                self.assertNotIn(sample, host_closure, f"leaf pkg {pkg} entered host closure")
            if "host_win" not in groups:
                self.assertNotIn(sample, host_win_closure, f"leaf pkg {pkg} entered host_win closure")
            if "fullstack" not in groups:
                self.assertNotIn(sample, fullstack_closure, f"leaf pkg {pkg} entered fullstack closure")

        # 2. Verify no mapped or ignored pion/app/scripts/* file is referenced by an undeclared job in pion-ui.yml.
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            wf_text = fh.read()
        blocks = _job_blocks(wf_text)
        job_groups = {
            name: _plan_gates(re.search(r"^    if: (.+)$", block, re.M).group(1))
            for name, block in blocks.items()
            if name not in ("plan", "pion-ui-gate")
        }
        job_codes = {name: _code_of(block) for name, block in blocks.items() if name in job_groups}

        all_classified = {**m._APP_SCRIPT_GROUPS, **{p: () for p in m._APP_SCRIPT_IGNORED}}
        self.assertEqual(set(m._APP_SCRIPT_GROUPS) & m._APP_SCRIPT_IGNORED, set())
        self.assertEqual(set(all_classified) & m.ALL_TRIGGER_EXACT, set())

        for script_path, declared_groups in sorted(all_classified.items()):
            declared = set(declared_groups)
            for job_name, code in job_codes.items():
                if script_path in code:
                    # For multi-group jobs (pion-app-realsize), at least one of its groups must be declared;
                    # for single-group jobs, that exact group must be declared.
                    self.assertTrue(
                        bool(job_groups[job_name] & declared),
                        f"{script_path} referenced by {job_name} ({job_groups[job_name]}), but mapped to {declared}",
                    )

    def test_mixed_app_and_core_input(self) -> None:
        res = plan_paths(["pion/app/packages/sfapp/src/home.pion", "client/i18n/brand.ts"])
        self.assertTrue(res["ui_suites"])
        self.assertTrue(res["client_core_test"])
        self.assertTrue(res["client_core_contract"])

    def test_shared_client_helpers(self) -> None:
        # on.pull_request intentionally omits `paths:` so Ruleset `pion-ui-gate` never deadlocks non-UI PRs.
        self.assertEqual(load_workflow_paths("pull_request"), [])
        push_paths = load_workflow_paths("push")
        for name in ("base64", "calendar", "format", "json", "whitespace"):
            path = f"client/{name}.ts"
            with self.subTest(path=path):
                self.assertIn(path, push_paths)
                self.assertTrue(workflow_triggers_for(path, push_paths))
            for is_main in (False, True):
                with self.subTest(main=is_main, path=path):
                    self.assertEqual(plan_paths([path], main=is_main), {
                        k: k in ("client_core_test", "client_core_contract") for k in ALL_KEYS
                    })
        for path in ("client/format.tsx", "client/x/json.ts", "client/other.ts"):
            self.assertFalse(workflow_triggers_for(path, push_paths), path)
            for is_main in (False, True):
                self.assertEqual(plan_paths([path], main=is_main), {k: False for k in ALL_KEYS}, path)

    def test_every_workflow_push_path_is_covered(self) -> None:
        """Every path in `.github/workflows/pion-ui.yml` `on.push.paths` must enable at least one job."""
        self.assertTrue(os.path.isfile(WORKFLOW_PATH), f"missing {WORKFLOW_PATH}")
        workflow_paths = load_workflow_paths()
        self.assertGreaterEqual(len(workflow_paths), 18, f"parsed too few paths: {workflow_paths}")
        for pat in workflow_paths:
            sample = pat.replace("/**", "/sample.pion")
            res = plan_paths([sample])
            self.assertTrue(any(res.values()), msg=f"uncovered workflow trigger path: {pat} (sample={sample})")
        for required in (
            "cloud/src/account.ts",
            "cloud/src/password.ts",
            "cloud/src/push.ts",
            "client/i18n/**",
        ):
            self.assertIn(required, workflow_paths, msg=f"missing trigger path in pion-ui.yml: {required}")

    def test_real_git_diff_rename_and_non_ascii_with_nul(self) -> None:
        """`git diff --no-renames --name-only -z` + `--nul` must catch renamed contract files and non-ASCII paths."""
        with tempfile.TemporaryDirectory(prefix="pion-ui-plan-git-") as tmp:
            def git(*args: str) -> bytes:
                return subprocess.check_output(["git", *args], cwd=tmp)

            git("init", "-q")
            git("config", "user.email", "test@example.com")
            git("config", "user.name", "Test")
            os.makedirs(os.path.join(tmp, "cloud", "src"), exist_ok=True)
            with open(os.path.join(tmp, "cloud", "src", "auth.ts"), "w", encoding="utf-8") as f:
                f.write("export const validSecret = /^[a-z]+$/;\n")
            git("add", ".")
            git("commit", "-q", "-m", "base")
            base_sha = git("rev-parse", "HEAD").decode().strip()

            # Rename cloud/src/auth.ts -> docs/moved.ts AND add non-ASCII pion/app/界面.pion
            os.makedirs(os.path.join(tmp, "docs"), exist_ok=True)
            git("mv", "cloud/src/auth.ts", "docs/moved.ts")
            os.makedirs(os.path.join(tmp, "pion", "app"), exist_ok=True)
            with open(os.path.join(tmp, "pion", "app", "界面.pion"), "w", encoding="utf-8") as f:
                f.write("fn main() {}\n")
            git("add", ".")
            git("commit", "-q", "-m", "rename and non-ascii")

            raw_diff = git("diff", "--no-renames", "--name-only", "-z", base_sha, "HEAD")
            proc = subprocess.run(
                [sys.executable, PLANNER_SCRIPT, "--nul"],
                input=raw_diff,
                capture_output=True,
                check=True,
            )
            parsed = dict(line.split("=", 1) for line in proc.stdout.decode("utf-8").splitlines() if "=" in line)
            self.assertEqual(parsed["client_core_contract"], "true", f"rename missed contract: {parsed}")
            self.assertEqual(parsed["ui_check"], "true", f"non-ASCII path missed ui_check: {parsed}")
            self.assertEqual(parsed["ui_suites"], "true", f"non-ASCII path missed ui_suites: {parsed}")
            self.assertEqual(parsed["client_core_test"], "false", f"unexpected client_core_test: {parsed}")

    def test_l4es_linux_runner_routing_guards(self) -> None:
        """Pure-Pion Linux jobs support optional L4ES runner routing with ubuntu-24.04 fallback;
        JDK/Android-SDK jobs stay pinned to ubuntu-24.04; every workflow job is explicitly classified."""
        expected_expr = (
            "${{ github.event_name != 'pull_request' "
            "&& github.repository == 'AFK-surf/monoid' "
            "&& (vars.L4ES_PION_UI_RUNNER || vars.L4ES_LINUX_RUNNER) != '' "
            "&& (vars.L4ES_PION_UI_RUNNER || vars.L4ES_LINUX_RUNNER) != 'off' "
            "&& (vars.L4ES_PION_UI_RUNNER || vars.L4ES_LINUX_RUNNER) || 'ubuntu-24.04' }}"
        )
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            wf_text = fh.read()
        jobs_match = re.search(r"^jobs:\n([\s\S]*)$", wf_text, re.M)
        self.assertIsNotNone(jobs_match, "pion-ui.yml missing top-level jobs section")
        job_blocks = dict(
            re.findall(r"^  ([a-z0-9_-]+):\n([\s\S]*?)(?=^  [a-z0-9_-]+:|\Z)", jobs_match.group(1), re.M)
        )
        routed = {
            "plan", "pion-ui-cold-cas", "pion-app-sfpages", "pion-app-web-build", "pion-app-pages-test",
            "pion-app-sfapp-smoke", "pion-rules-sched", "pion-app-ui-motion", "pion-app-pages-motion",
            "pion-app-realsize", "pion-app-fullstack", "pion-app-replay-flows",
            "pion-client-core-cold-cas", "pion-client-core-contract",
        }
        hosted_linux = {
            "pion-ui-check", "pion-app-host-build", "pion-client-core-test", "pion-ui-gate",
        }
        non_linux = {
            "pion-app-host-windows", "pion-app-host-windows-cold-cas",
            "pion-app-host-windows-arm64", "pion-app-host-windows-arm64-cold-cas",
        }
        self.assertEqual(
            set(job_blocks.keys()),
            routed | hosted_linux | non_linux,
            "every job in pion-ui.yml must be classified as routed, hosted_linux, or non_linux",
        )
        forbidden_minimal_image_tokens = ("JAVA_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT", "javac")
        for name in hosted_linux:
            m = re.search(r"^    runs-on:\s*(.+?)\s*$", job_blocks[name], re.M)
            self.assertIsNotNone(m, f"{name} missing runs-on")
            self.assertEqual(m.group(1), "ubuntu-24.04", f"{name} must stay on ubuntu-24.04")
        for name in non_linux:
            m = re.search(r"^    runs-on:\s*(.+?)\s*$", job_blocks[name], re.M)
            self.assertIsNotNone(m, f"{name} missing runs-on")
            self.assertEqual(m.group(1), "windows-latest", f"{name} must stay on windows-latest")
        for name in routed:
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




# --- What each job reads selects it ------------------------------------------------------------------------------------

# (what a job's text names that it does not read for what it checks: keys of caches, a directory named only to point a
# tool at its files, each of which is planned on its own)
NOT_INPUTS = {
    "client/Cargo.lock": "actions/setup's cache key",
    "cloud/pnpm-lock.yaml": "actions/setup's cache key",
    "station/pnpm-lock.yaml": "actions/setup's cache key",
}


@functools.lru_cache(maxsize=8)
def _job_blocks_cached(text: str) -> tuple[tuple[str, str], ...]:
    jobs_match = re.search(r"^jobs:\n([\s\S]*)$", text, re.M)
    return tuple(re.findall(r"^  ([a-z0-9_-]+):\n([\s\S]*?)(?=^  [a-z0-9_-]+:|\Z)", jobs_match.group(1), re.M))


def _job_blocks(text: str) -> dict[str, str]:
    return dict(_job_blocks_cached(text))


def _code_of(block: str) -> str:
    """A job's or an action's text without its comments, sparse-checkout lists or cache keys."""
    out = []
    in_sparse = False
    for line in block.split("\n"):
        if re.match(r"^\s*(?:INPUT_SPARSE_CHECKOUT|sparse-checkout):\s*(?:&[A-Za-z0-9_-]+\s+)?\|", line):
            in_sparse, indent = True, len(line) - len(line.lstrip())
            continue
        if in_sparse:
            if not line.strip() or len(line) - len(line.lstrip()) > indent:
                continue
            in_sparse = False
        if line.strip().startswith("#"):
            continue
        out.append(re.sub(r"hashFiles\([^)]*\)", "", line))
    return "\n".join(out)


PATH_TOKEN = re.compile(r"(?<![\w./-])((?:\.github|scripts|pion|client|cloud|station|bin|shared|web)/[\w./@-]*[\w@-]|\.node-version)")


@functools.lru_cache(maxsize=None)
def _toml(d: str):
    # (cached: the manifests are the checkout's, read the same thousands of times across the job-input tests; its
    # readers only read what it returns)
    import tomllib
    try:
        with open(os.path.join(REPO_ROOT, d, "pion.toml"), "rb") as f:
            return tomllib.load(f)
    except (OSError, ValueError):
        return None


def _workspace_of(d: str):
    while d not in ("", "."):
        t = _toml(d)
        if t and "workspace" in t:
            return d, t
        d = os.path.dirname(d)
    return None, None


def _package_closure(start: str, dev: bool = True) -> set[str]:
    """The packages a build or test of `start` compiles (its dev-dependencies too, unless `dev` is False: a build
    alone), with the workspaces' manifests."""
    seen: set[str] = set()
    todo = [(start, dev)]
    while todo:
        p, dev = todo.pop()
        if p in seen:
            continue
        seen.add(p)
        t = _toml(p) or {}
        root, rt = _workspace_of(os.path.dirname(p))
        wsd = (rt or {}).get("workspace", {}).get("dependencies", {})
        for sec in ("dependencies", "dev-dependencies") if dev else ("dependencies",):
            for k, v in t.get(sec, {}).items():
                if isinstance(v, dict) and "path" in v:
                    todo.append((os.path.normpath(os.path.join(p, v["path"])), False))
                elif isinstance(v, dict) and v.get("workspace") and isinstance(wsd.get(k), dict) and "path" in wsd[k]:
                    todo.append((os.path.normpath(os.path.join(root, wsd[k]["path"])), False))
    out = set()
    for p in seen:
        out.add(p + "/src/x.pion")
        out.add(p + "/pion.toml")
        root, _ = _workspace_of(os.path.dirname(p))
        if root:
            out.add(root + "/pion.toml")
            if os.path.exists(os.path.join(REPO_ROOT, root, "pion.lock")):
                out.add(root + "/pion.lock")
    return out


def _inputs_of(code: str) -> set[str]:
    """The inputs a piece of a job names: files, the actions it uses (and what they name), and the packages (with their
    workspaces' manifests) of each Pion package it builds or tests."""
    code = _code_of(code)
    for a in re.findall(r"uses:\s*\./(\.github/actions/[\w-]+)", code):
        f = os.path.join(REPO_ROOT, a, "action.yml")
        if os.path.isfile(f):
            with open(f, encoding="utf-8") as fh:
                code += "\n" + a + "/action.yml\n" + _code_of(fh.read())
    got: set[str] = set()
    for tok in set(PATH_TOKEN.findall(code)):
        tok = tok.rstrip("./")
        if tok in NOT_INPUTS or "$" in tok or "*" in tok:
            continue
        full = os.path.join(REPO_ROOT, tok)
        if os.path.isfile(full):
            got.add(tok)
        elif os.path.isfile(os.path.join(full, "pion.toml")) and "workspace" not in (_toml(tok) or {}):
            got |= _package_closure(tok)
    return got


def _plan_gates(expr: str) -> set[str]:
    # Strip backwards-compat fallbacks of the form `(needs.plan.outputs.X == '' && needs.plan.outputs.Y == 'true')`
    # used only for unrebased PRs running an older planner that omits output X.
    stripped = re.sub(
        r"\(needs\.plan\.outputs\.\w+\s*==\s*''\s*&&\s*needs\.plan\.outputs\.\w+\s*==\s*'true'\)",
        "",
        expr,
    )
    return set(re.findall(r"needs\.plan\.outputs\.(\w+)", stripped)) & set(ALL_KEYS)


def job_inputs(text: str) -> dict[str, list[tuple[set[str], set[str]]]]:
    """Each job's inputs, by the groups that run them: a step a plan output gates runs for that group alone, the rest
    of the job (its other steps, what comes before them) for every group the job runs for."""
    out: dict[str, list[tuple[set[str], set[str]]]] = {}
    for name, block in _job_blocks(text).items():
        if name in ("plan", "pion-ui-gate"):
            continue
        gates = _plan_gates(re.search(r"^    if: (.+)$", block, re.M).group(1))
        head, *steps = re.split(r"^      - ", block, flags=re.M)
        parts = [(set(gates), _inputs_of(head))]
        for st in steps:
            cond = re.search(r"^        if:\s*(.+)$", "        " + st, re.M)
            own = _plan_gates(cond.group(1)) if cond else set()
            parts.append((own or set(gates), _inputs_of("      - " + st)))
        out[name] = parts
    return out


class JobInputsTest(unittest.TestCase):
    def test_the_contracts_shell_is_planned_on_main_as_native_ts_makes_it(self) -> None:
        # (the live contract links `scripts/native.ts`'s `shell`, its inputs as native.ts says them; read here, no Node)
        with open(os.path.join(REPO_ROOT, "scripts/native.ts"), encoding="utf-8") as fh:
            text = fh.read()
        def const(name: str) -> list[str]:
            # Expand the array spreads before parsing strings. Git exclusions contain commas.
            match = re.search(rf"^const {name} = \[([^\]]*)\];$", text, re.M)
            self.assertIsNotNone(match, name)
            body = re.sub(r"\.\.\.(\w+)", lambda m: json.dumps(const(m.group(1)))[1:-1], match.group(1))
            return json.loads("[" + body.rstrip().removesuffix(",") + "]")

        block = re.search(r"^  shell: \{\n([\s\S]*?)^  \},?$", text, re.M).group(1)
        listed = re.search(r"^    inputs: (\w+),$", block, re.M).group(1)
        inputs = [p for p in const(listed) if not p.startswith(":(exclude,")]
        self.assertIn("client/shell", inputs)
        for p in inputs:
            # (a file, or a file under a directory)
            sample = p if "." in os.path.basename(p) else p + "/src/x.rs"
            self.assertTrue(plan_paths([sample], main=True)["client_core_contract"], sample)
        self.assertTrue(plan_paths(["client/shell/src/net.rs"], main=True)["client_core_contract"])
        self.assertFalse(plan_paths(["client/shell/src/net.rs"])["client_core_contract"])


    def test_each_checkout_holds_the_inputs_of_its_steps_and_local_packages(self) -> None:
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            text = fh.read()
        entries = checkouts(text)
        for job, parts in job_inputs(text).items():
            paths = sorted(set().union(*(files for _, files in parts)))
            with tempfile.TemporaryDirectory() as tmp:
                rules = os.path.join(tmp, "rules")
                with open(rules, "w", encoding="utf-8") as f:
                    f.write("\n".join(entries[job]) + "\n")
                selected = subprocess.check_output(
                    ["git", "sparse-checkout", "check-rules", "--no-cone", "--rules-file", rules, "-z"],
                    input="\0".join(paths) + "\0", text=True, cwd=REPO_ROOT,
                )
            held = set(selected.split("\0"))
            for path in paths:
                self.assertIn(path, held, f"{job} needs {path}")
                self.assertTrue(visible(path, entries[job]), f"{job} must plan changes to {path}")

    def test_every_input_a_job_reads_plans_it_on_main(self) -> None:
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            text = fh.read()
        checked = 0
        bad = set()
        for name, parts in sorted(job_inputs(text).items()):
            for groups, files in parts:
                for p in sorted(files):
                    checked += 1
                    if p in ALL_TRIGGER_EXACT:
                        continue
                    planned = plan_paths([p], main=True)
                    # (every group that runs what reads it: a step of the smoke one group gates, that group; the
                    # smoke's other steps both)
                    for g in sorted(groups):
                        if not planned[g]:
                            bad.add(f"{name} reads {p} for {g}, which main does not plan")
        self.assertEqual(sorted(bad), [])
        self.assertGreater(checked, 0)

    def test_the_native_scale_gates_plan_the_contract_on_every_input(self) -> None:
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            text = fh.read()
        blocks = _job_blocks(text)
        contract = _code_of(blocks["pion-client-core-contract"])
        self.assertEqual(contract.count('build --release -o "$RUNNER_TEMP/core_gate"'), 1)
        self.assertEqual(contract.count('build --release --profile=alloc -o "$RUNNER_TEMP/pc_alloc_gate" pion/client-core/packages/pc_alloc_gate'), 1)
        core_test = _code_of(blocks["pion-client-core-test"])
        # (core_gate is built once, in the contract job: the test job builds and runs none of its gates)
        self.assertNotIn("packages/core_gate", core_test)
        self.assertNotIn('"$RUNNER_TEMP/core_gate"', core_test)
        for cmd in ("view-work", "pc-scale", "perf", "budgets"):
            invocation = f'"$RUNNER_TEMP/core_gate" {cmd} "$PWD"'
            self.assertEqual(contract.count(invocation), 1, cmd)
            self.assertNotIn(invocation, core_test, cmd)
        for suite in ("pion/client-core/test/core-alloc-gate.test.mjs", "pion/client-core/test/math-drawing.test.mjs"):
            self.assertEqual(contract.count(suite), 1, suite)
            self.assertNotIn(suite, core_test, suite)
        # Some workspace manifests only trigger on main. A PR must keep every input the old job covered.
        for p in sorted(_package_closure("pion/client-core/packages/core_gate") | _package_closure("pion/client-core/packages/pc_alloc_gate")):
            self.assertTrue(plan_paths([p], main=True)["client_core_contract"], p)
            pr = plan_paths([p])
            self.assertTrue(pr["client_core_contract"] or not pr["client_core_test"], p)
        for p in [
            "pion/client-core/test/real-size/corpus.json.br",
            "pion/client-core/test/fixtures/view-work/corpus.json.gz",
            "pion/client-core/test/fixtures/view-work/held1.sqlite.gz",
            "pion/client-core/test/fixtures/view-work/held3.sqlite.gz",
            "pion/client-core/test/fixtures/pc-scale.json.gz",
            "pion/client-core/test/fixtures/ts-core-made.json",
            "pion/client-core/test/ci-node-tmp.sh",
            ".node-version",
            ".github/actions/node/action.yml",
        ]:
            for main in (False, True):
                self.assertTrue(plan_paths([p], main=main)["client_core_contract"], (p, main))
        # (what the gates moved here read: a PR, a merge group and main plan the contract for each)
        for p in [
            "pion/client-core/packages/alloc_gate/src/main.pion",
            "pion/client-core/packages/alloc_gate/pion.toml",
            "pion/client-core/test/core-alloc-budget.txt",
            "client/math/font.json",
            "pion/ui/packages/sf_assets_data/src/math_glyphs.gz",
        ]:
            for event in ("pull_request", "merge_group"):
                self.assertTrue(plan_paths([p], event=event)["client_core_contract"], (p, event))
            self.assertTrue(plan_paths([p], main=True)["client_core_contract"], (p, "main"))
        for main in (False, True):
            self.assertFalse(plan_paths(["pion/sched/packages/sched_core/src/x.pion"], main=main)["client_core_contract"])

    def test_main_holds_the_app_ui_to_its_words_and_their_json_a_branch_does_not(self) -> None:
        for p in (
            "pion/client-core/packages/i18n/src/catalog_gen_3.pion",
            "pion/client-core/packages/i18n/src/catalog_gen_4.pion",
            "pion/client-core/packages/words/src/words.pion",
            "pion/base/packages/base_codec/src/json.pion",
            "pion/client-core/pion.toml",
            "pion/base/pion.lock",
        ):
            self.assertTrue(plan_paths([p], main=True)["ui_suites"], msg=p)
            self.assertFalse(plan_paths([p])["ui_suites"], msg=p)
        # (a branch's plan of the catalog as it was: the core's jobs and the hosts')
        self.assertEqual(
            {k for k, v in plan_paths(["pion/client-core/packages/i18n/src/catalog_gen_3.pion"]).items() if v},
            {"ui_check", "host", "host_win", "client_core_test", "client_core_contract", "fullstack", "web_build"},
        )
        res = plan_paths(["pion/client-core/packages/sync/src/cc_calls.pion"], main=True)
        self.assertFalse(res["ui_suites"])
        # (an app source runs the contract on main: sfreplay-audit counts the topics it subscribes to; tests, skipped packages, and other files do not)
        self.assertTrue(plan_paths(["pion/app/packages/sfapp/src/home.pion"], main=True)["client_core_contract"])
        self.assertTrue(plan_paths(["pion/app/packages/sfdesk/src/attention.pion"], main=True)["client_core_contract"])
        self.assertTrue(plan_paths(["pion/app/packages/sfreplay_flows/src/flow.pion"], main=True)["client_core_contract"])
        self.assertTrue(plan_paths(["pion/app/packages/sfkept/src/kept.json"], main=True)["client_core_contract"])
        self.assertTrue(plan_paths(["pion/app/packages/sfkept/src/kept_test.pion"])["ui_check"])
        self.assertFalse(plan_paths(["pion/app/packages/sfapp/assets/icon.png"], main=True)["client_core_contract"])
        self.assertFalse(plan_paths(["pion/app/packages/sfapp/src/comma_controls_wbtest_test.pion"], main=True)["client_core_contract"])
        self.assertFalse(plan_paths(["pion/app/packages/core/src/pion_client_core_e2e_test.pion"], main=True)["client_core_contract"])
        self.assertFalse(plan_paths(["pion/app/packages/sfrealsize/src/foo.pion"], main=True)["client_core_contract"])

    def test_main_inputs_of_node_and_windows(self) -> None:
        for p in (".node-version", ".github/actions/node/action.yml", "scripts/native.ts"):
            res = plan_paths([p], main=True)
            for k in ("web_build", "host", "host_win", "client_core_test", "client_core_contract"):
                self.assertTrue(res[k], msg=f"{p} {k}")
        res = plan_paths([".github/ensure-win-unzip.sh"], main=True)
        self.assertTrue(res["host_win"])
        self.assertFalse(res["ui_suites"])
        self.assertEqual({k for k, v in plan_paths(["pion/sched/packages/x/src/a.pion"], main=True).items() if v}, {"rules_sched"})

    def test_a_branch_plans_as_before_main_only_adds(self) -> None:
        for p in [x for inputs, _ in MAIN_INPUTS for x in inputs] + ["pion/app/packages/sfapp/src/home.pion"]:
            sample = p + "x.pion" if p.endswith("/") else p
            pr, main = plan_paths([sample]), plan_paths([sample], main=True)
            self.assertTrue(all(main[k] for k in ALL_KEYS if pr[k]), sample)
            self.assertNotEqual(pr, main, sample)


class WebBuildGroupTest(unittest.TestCase):
    """`web_build` (pion-app-web-build) is its own group: every input of what `build-stillfail.sh web` builds plans it,
    and nothing that only tests or serves elsewhere does, so `ci_mq_artifact.py`'s `web` reuse is not missed for it."""

    def setUp(self) -> None:
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            self.text = fh.read()
        self.sparse = checkouts(self.text)

    def test_every_input_of_the_web_bundle_plans_web_build(self) -> None:
        # (build-stillfail.sh web: stillfail_web.wasm, core.wasm over core_runtime, and pion/app/web's JS and page)
        with open(os.path.join(REPO_ROOT, "pion/app/scripts/build-stillfail.sh"), encoding="utf-8") as fh:
            script = fh.read()
        for pkg in ('"$APP_DIR/packages/stillfail_web"', '"$REPO_ROOT/pion/client-core/packages/core_runtime"'):
            self.assertIn(pkg, script)
        # (what each wasm32 build links: its [dependencies], never the [dev-dependencies] only its tests compile)
        inputs = (_package_closure("pion/app/packages/stillfail_web", dev=False)
                  | _package_closure("pion/client-core/packages/core_runtime", dev=False))
        # (core_runtime's tests run the core on sqlite_shell over sqlite_ffi; the page's core.wasm reads the page's SQLite)
        self.assertIn("pion/client-core/packages/sqlite_shell/src/x.pion",
                      _package_closure("pion/client-core/packages/core_runtime"))
        for p in ("pion/client-core/packages/sqlite_shell/src/x.pion", "pion/station/packages/sqlite_ffi/src/x.pion"):
            self.assertNotIn(p, inputs)
        inputs |= {"pion/app/web/" + f for f in os.listdir(os.path.join(REPO_ROOT, "pion/app/web"))}
        inputs |= {"pion/app/scripts/build-stillfail.sh", "pion/app/scripts/test-stillfail-web.mjs",
                   "pion/app/scripts/cold-start-web.mjs", "pion/app/scripts/memory-idb.mjs",
                   "pion/app/scripts/fetch-web-worker-deps.mjs", "pion/app/scripts/ci_core_wasm_hash.py",
                   "pion/app/scripts/ci_mq_artifact.py", "scripts/native.ts", ".node-version",
                   ".github/actions/node/action.yml",
                   "web/src/core/pion-worker.ts", "web/src/app/boot-fetch.ts",
                   "client/collate.ts", "client/host-sql.ts",
                   "client/i18n/catalog/zh/android-misc.json", "client/i18n/catalog/en/android-misc.json",
                   "package.json", "pnpm-lock.yaml", "pion/app/pion.lock"}
        self.assertIn("pion/client-core/packages/sync/src/x.pion", inputs)
        import ci_plan_pion_ui as m
        for ex in m.WEB_BUILD_CORE_EXCLUDED:
            self.assertTrue(os.path.isdir(os.path.join(REPO_ROOT, ex)), ex)
            self.assertFalse(any(p.startswith(ex) for p in inputs), ex)
            self.assertFalse(plan_paths([ex + "src/x.pion"], event="merge_group")["web_build"], ex)
            self.assertTrue(plan_paths([ex + "src/x.pion"], event="merge_group")["host"], ex)
        bad = []
        for p in sorted(inputs):
            if p in ALL_TRIGGER_EXACT:
                continue
            if not plan_paths([p], main=True)["web_build"]:
                bad.append((p, "main"))
            if not plan_paths([p], event="merge_group")["web_build"]:
                bad.append((p, "merge_group"))
        self.assertEqual(bad, [])

    def test_the_vendored_wasm_delta_decoder_plans_web_build_alone(self) -> None:
        # (build-stillfail.sh web refuses web/vendor/invar-wasm-delta.mjs unlike the pinned invar's web/wasm-delta.mjs)
        p = "web/vendor/invar-wasm-delta.mjs"
        with open(os.path.join(REPO_ROOT, "pion/app/scripts/build-stillfail.sh"), encoding="utf-8") as fh:
            self.assertIn('"$REPO_ROOT/' + p + '"', fh.read())
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            wf_text = fh.read()
        self.assertIn(f'      - "{p}"\n', wf_text.split("\n  pull_request:")[0], "push.paths must take it")
        self.assertTrue(visible(p, self.sparse["pion-app-web-build"]), "pion-app-web-build's checkout must hold it")
        for mode, planned in (
            ("pull_request", plan_paths([p], event="pull_request")),
            ("merge_group", plan_paths([p], event="merge_group")),
            ("main", plan_paths([p], main=True)),
            ("main checkout", plan_main([p], self.sparse, {k: None for k in ALL_KEYS})[0]),
        ):
            self.assertEqual({k for k, v in planned.items() if v}, {"web_build"}, mode)
        # (the rest of web/ is the web's own, which no pion-ui.yml job builds)
        self.assertFalse(any(plan_paths(["web/vendor/invar-wasm-delta.d.mts"], main=True).values()))

    def test_production_client_core_runs_web_build_in_the_queue_not_on_a_pr(self) -> None:
        for p in (
            "pion/client-core/packages/sync/src/foo.pion",
            "pion/client-core/packages/views/src/chat_view.pion",
            "pion/base/packages/wire/src/lib.pion",
            "pion/rules/packages/lock/src/lib.pion",
            "scripts/native.ts",
            ".node-version",
            ".github/actions/node/action.yml",
        ):
            mg = plan_paths([p], event="merge_group")
            self.assertTrue(mg["web_build"], p)
            self.assertFalse(mg["ui_suites"], p)
            self.assertTrue(plan_paths([p], main=True)["web_build"], p)
            self.assertFalse(plan_paths([p], event="pull_request")["web_build"], p)

    def test_a_path_the_web_never_links_never_clears_one_it_does(self) -> None:
        # (a group only ever turns on inside the loop, whatever order git lists the paths in: an excluded package of the
        # core after one the bundle links must leave web_build on)
        import ci_plan_pion_ui as m
        for ex in m.WEB_BUILD_CORE_EXCLUDED:
            for linked in ("pion/client-core/packages/core_runtime/src/lib.pion", "pion/app/web/app.js",
                           "pion/client-core/packages/sync/src/foo.pion"):
                for paths in ([linked, ex + "src/lib.pion"], [ex + "src/lib.pion", linked]):
                    self.assertTrue(plan_paths(paths, event="merge_group")["web_build"], paths)
                    self.assertTrue(plan_paths(paths, main=True)["web_build"], paths)
                    self.assertTrue(plan_main(paths, self.sparse, {k: None for k in ALL_KEYS})[0]["web_build"], paths)
                    if linked.startswith("pion/app/web/"):
                        self.assertTrue(plan_paths(paths, event="pull_request")["web_build"], paths)
        # (and every group stays on once on: each path after one that sets it sets nothing off)
        for first in ("pion/client-core/packages/core_runtime/src/lib.pion", "pion/app/web/app.js",
                      "pion/ui/packages/sf/src/button.pion", "pion/station/packages/sqlite_ffi/native/station_sqlite.c"):
            want = plan_paths([first], event="merge_group")
            for second in [ex + "src/lib.pion" for ex in m.WEB_BUILD_CORE_EXCLUDED] + [
                "pion/client-core/packages/sync/src/foo_test.pion", "cloud/src/x.ts", "pion/app/scripts/gen-carried.mjs",
            ]:
                got = plan_paths([first, second], event="merge_group")
                self.assertTrue(all(got[k] for k in ALL_KEYS if want[k]), (first, second))

    def test_the_plan_step_refuses_a_repeated_or_extra_line(self) -> None:
        # (validate_plan as the plan step runs it, under bash: what it refuses runs every job)
        plan = _job_blocks(self.text)["plan"]
        body = re.search(r"^          (validate_plan\(\) \{\n[\s\S]*?^          \})$", plan, re.M).group(1)
        fn = "\n".join(line[10:] if line.startswith("          ") else line for line in body.split("\n"))
        keys = list(ALL_KEYS)
        whole = [f"{k}=false" for k in keys]
        cases = [
            (whole, True),
            ([f"{k}=true" for k in keys], True),
            ([x for x in whole if not x.startswith("web_build=")], True),
            ([x for x in whole if not x.startswith(("web_build=", "rules_sched="))], True),
            (whole + ["web_build=garbage"], False),
            (whole + ["web_build=true"], False),
            (whole + ["junk"], False),
            (whole + [""] + ["web_build=true"], False),
            (whole[:-1] + ["fullstack=true"], False),
            (whole[:-1] + ["web_build=maybe"], False),
            ([x for x in whole if not x.startswith("web_build=")] + ["fullstack=false"], False),
            ([], False),
            (whole + ["ui_smoke_build_only=true", "ui_suites_build_only=false"], True),
            (["ui_suites_build_only=true"] + whole[:-1], True),
            (whole + ["ui_suites_build_only=true"] * 2, False),
            (whole + ["ui_suites_build_only=true", "ui_suites_build_only=false"], False),
            (whole + ["ui_suites_build_only=1"], False),
            (whole + ["fullstack_build_only=true"], False),
            (whole + ["ui_realsize=true"], True),
            (whole + ["ui_realsize=true", "ui_realsize=false"], False),
            (whole + ["ui_realsize=1"], False),
            ([x for x in whole if not x.startswith(("web_build=", "rules_sched="))] + ["ui_smoke_build_only=true", "ui_suites_build_only=true"], True),
            (whole[:-3] + ["ui_smoke_build_only=true", "ui_suites_build_only=true"], False),
            (whole + ["ui_smoke_build_only=true", f"client_core_test_queue_sha={'a1' * 20}"], True),
            (whole + [f"client_core_test_queue_sha={'a1' * 20}"] * 2, False),
            *((whole + [f"client_core_test_queue_sha={x}"], False) for x in ("", "true", "a1" * 19, "a1" * 21, "g1" * 20)),
        ]
        script = fn + '\nfor arg in "$@"; do\n  if validate_plan "$arg"; then echo 1; else echo 0; fi\ndone\n'
        proc = subprocess.run(
            ["bash", "-c", script, "x", *("\n".join(lines) for lines, _ in cases)],
            capture_output=True, text=True, check=True,
        )
        got = [line == "1" for line in proc.stdout.strip().split("\n")]
        self.assertEqual(len(got), len(cases), proc.stdout)
        for (lines, want), ok in zip(cases, got):
            self.assertEqual(ok, want, lines)

    def test_main_says_it_is_planned_only_of_a_plan_it_goes_by(self) -> None:
        # (the plan step's own script on a main push: a plan that failed, or is only logged, leaves every test to run)
        plan = _job_blocks(self.text)["plan"]
        script = re.search(r"^        run: \|\n((?:          .*\n|\n)+)", plan.split(f"name: {PLAN_STEP}", 1)[1], re.M).group(1)
        script = "\n".join(line[10:] for line in script.split("\n"))
        whole = [f"{k}=true" for k in ALL_KEYS]
        cases = (
            (whole, 0, 0, "", True),
            (whole + [f"client_core_test_queue_sha={'a1' * 20}"], 0, 0, "", True),
            (whole, 0, 0, "shadow", False),
            (whole, 3, 0, "", False),
            (whole + ["junk"], 0, 0, "", False),
            (whole, 0, 1, "", False),
        )
        with tempfile.TemporaryDirectory() as tmp:
            driver: list[str] = []
            outs: list[str] = []
            base_path = os.environ.get("PATH", "/usr/bin:/bin")
            for i, (said, rc, history, mode, _want) in enumerate(cases):
                case_dir = os.path.join(tmp, f"c{i}")
                os.makedirs(os.path.join(case_dir, "pion/app/scripts"))
                os.makedirs(os.path.join(case_dir, "scripts"))
                for name, text in (
                    ("step.sh", script),
                    ("scripts/git-history.sh", f"exit {history}\n"),
                    ("pion/app/scripts/ci_plan_pion_ui.py", f"import sys\nprint({chr(10).join(said)!r})\nsys.exit({rc})\n"),
                ):
                    with open(os.path.join(case_dir, name), "w", encoding="utf-8") as f:
                        f.write(text)
                out = os.path.join(case_dir, "out.txt")
                outs.append(out)
                driver.append(
                    f"( cd {shlex.quote(case_dir)}"
                    f" && env -i PATH={shlex.quote(base_path)} GITHUB_OUTPUT={shlex.quote(out)}"
                    f" GITHUB_EVENT_NAME=push GITHUB_REF=refs/heads/main"
                    f" PION_UI_MAIN_PLAN={shlex.quote(mode)} RUNNER_TEMP={shlex.quote(case_dir)}"
                    f" bash -e step.sh ) >/dev/null 2>&1"
                )
            subprocess.run(["bash", "-euo", "pipefail", "-c", "\n".join(driver)], check=True)
            for (said, rc, history, mode, want), out in zip(cases, outs):
                with self.subTest(said=len(said), rc=rc, history=history, mode=mode):
                    with open(out, encoding="utf-8") as f:
                        lines = f.read().split()
                    self.assertEqual(lines.count("main_planned=true"), int(want), lines)
                    self.assertTrue(set(whole) <= set(lines), lines)

    def test_the_queues_plan_fails_open_on_a_repeated_or_extra_line(self) -> None:
        # (the plan step's own script, run as a merge_group's under bash over a planner that says too much or fails:
        # every job runs; one that says its outputs once each is written as it said them)
        plan = _job_blocks(self.text)["plan"]
        script = re.search(r"^        run: \|\n((?:          .*\n|\n)+)", plan.split(f"name: {PLAN_STEP}", 1)[1], re.M).group(1)
        script = "\n".join(line[10:] for line in script.split("\n"))
        whole = [f"{k}={'true' if k == 'ui_check' else 'false'}" for k in ALL_KEYS]
        cases = (
            ("\n".join(whole), 0, whole),
            ("\n".join(whole + ["web_build=garbage"]), 0, None),
            ("\n".join(whole + ["web_build=true"]), 0, None),
            ("\n".join(whole[:-1] + ["fullstack=true"]), 0, None),
            ("\n".join(whole), 3, None),
        )
        with tempfile.TemporaryDirectory(prefix="pion-ui-plan-step-") as tmp:
            def git(*a: str) -> str:
                return subprocess.check_output(["git", *a], cwd=tmp).decode().strip()
            git("init", "-q")
            git("config", "user.email", "test@example.com")
            git("config", "user.name", "Test")
            os.makedirs(os.path.join(tmp, "pion/app/scripts"))
            with open(os.path.join(tmp, "a.txt"), "w") as f:
                f.write("a\n")
            git("add", "-A")
            git("commit", "-q", "-m", "base")
            base = git("rev-parse", "HEAD")
            git("remote", "add", "origin", "file://" + tmp)
            step_path = os.path.join(tmp, "step.sh")
            with open(step_path, "w", encoding="utf-8") as f:
                f.write(script)
            for i, (said, rc, _want) in enumerate(cases):
                with open(os.path.join(tmp, f"stub_{i}.py"), "w", encoding="utf-8") as f:
                    f.write(f"import sys\nsys.stdin.buffer.read()\nprint({said!r})\nsys.exit({rc})\n")
            harness = (
                'set -u\n'
                'for i in "$@"; do\n'
                '  cp "stub_${i}.py" "pion/app/scripts/ci_plan_pion_ui.py"\n'
                '  : > "out_${i}.txt"\n'
                '  (\n'
                '    GITHUB_EVENT_NAME=merge_group\n'
                '    MERGE_GROUP_BASE_SHA="$BASE_SHA"\n'
                '    GITHUB_OUTPUT="$PWD/out_${i}.txt"\n'
                '    RUNNER_TEMP="$PWD"\n'
                '    export GITHUB_EVENT_NAME MERGE_GROUP_BASE_SHA GITHUB_OUTPUT RUNNER_TEMP\n'
                '    source "$PWD/step.sh"\n'
                '  ) >"stdout_${i}.txt" 2>"stderr_${i}.txt"\n'
                '  printf "%s\\n" "$?"\n'
                'done\n'
            )
            env = dict(os.environ, BASE_SHA=base)
            proc = subprocess.run(
                ["bash", "-c", harness, "x", *(str(i) for i in range(len(cases)))],
                cwd=tmp, env=env, capture_output=True, text=True, check=True,
            )
            rcs = [int(x) for x in proc.stdout.strip().split("\n")]
            for i, (said, rc, want) in enumerate(cases):
                with open(os.path.join(tmp, f"stderr_{i}.txt"), encoding="utf-8") as f:
                    err = f.read()
                with open(os.path.join(tmp, f"stdout_{i}.txt"), encoding="utf-8") as f:
                    so = f.read()
                self.assertEqual(rcs[i], 0, (said, err))
                with open(os.path.join(tmp, f"out_{i}.txt"), encoding="utf-8") as f:
                    lines = [x for x in f.read().split("\n") if x]
                self.assertEqual(lines, want or [f"{k}=true" for k in ALL_KEYS], (said, rc, so))

    def test_a_plan_that_failed_open_never_says_java_was_left_out(self) -> None:
        # (the plan step, then the py-java step, their own scripts under bash. The diff here holds no Java input: where
        # the plan stands py_java is false, and where every job runs for want of a plan it is true)
        plan = _job_blocks(self.text)["plan"]

        def script(head: str) -> str:
            body = re.search(r"^        run: \|\n((?:          .*\n|\n)+)", plan.split(head, 1)[1], re.M).group(1)
            return "\n".join(line[10:] for line in body.split("\n"))

        whole = "\n".join(f"{k}=false" for k in ALL_KEYS)
        cases = [  # (event, what the planner prints, its exit code, git-history.sh's, base known, py_java)
            (ev, *c) for ev in ("merge_group", "pull_request")
            for c in ((whole, 0, 0, True, "false"), (whole, 3, 0, True, "true"), ("", 0, 0, True, "true"),
                      (whole + "\nweb_build=true", 0, 0, True, "true"))
        ] + [("merge_group", whole, 0, 0, False, "true"), ("pull_request", whole, 0, 1, True, "true"),
             ("push", whole, 0, 0, True, "true")]
        with tempfile.TemporaryDirectory(prefix="pion-ui-plan-java-") as tmp:
            def write(path: str, text: str) -> None:
                os.makedirs(os.path.dirname(os.path.join(tmp, path)), exist_ok=True)
                with open(os.path.join(tmp, path), "w", encoding="utf-8") as f:
                    f.write(text)

            def git(*a: str) -> str:
                return subprocess.check_output(
                    ["git", "-c", "user.email=test@example.com", "-c", "user.name=Test", *a], cwd=tmp).decode().strip()
            git("init", "-q")
            write("a.txt", "a\n")
            git("add", "a.txt")
            git("commit", "-q", "-m", "base")
            base = git("rev-parse", "HEAD")
            git("remote", "add", "origin", "file://" + tmp)
            git("update-ref", "refs/remotes/origin/main", base)
            write("README.md", "b\n")
            git("add", "README.md")
            git("commit", "-q", "-m", "head")
            os.makedirs(os.path.join(tmp, "pion/app/scripts"), exist_ok=True)
            os.makedirs(os.path.join(tmp, "scripts"), exist_ok=True)
            driver = [
                f"__run_plan() {{\n{script(f'name: {PLAN_STEP}')}\n}}",
                f"__run_java() {{\n{script('id: py-java')}\n}}",
            ]
            for i, (ev, said, rc, history, known, _want) in enumerate(cases):
                write(f"stub_{i}.py", f"import sys\nsys.stdin.buffer.read()\nprint({said!r})\nsys.exit({rc})\n")
                write(f"hist_{i}.sh", f"exit {history}\n")
                temp = os.path.join(tmp, f"t{i}")
                os.mkdir(temp)
                driver.append(
                    f"cp {shlex.quote(os.path.join(tmp, f'stub_{i}.py'))} pion/app/scripts/ci_plan_pion_ui.py\n"
                    f"cp {shlex.quote(os.path.join(tmp, f'hist_{i}.sh'))} scripts/git-history.sh\n"
                    f"( export GITHUB_EVENT_NAME={shlex.quote(ev)} GITHUB_REF=refs/heads/x"
                    f" RUNNER_TEMP={shlex.quote(temp)} MERGE_GROUP_BASE_SHA={shlex.quote(base if known else '')}\n"
                    f"  ( export GITHUB_OUTPUT={shlex.quote(os.path.join(temp, 'plan'))}; set -e; __run_plan ) >/dev/null 2>&1\n"
                    f"  ( export GITHUB_OUTPUT={shlex.quote(os.path.join(temp, 'java'))}; set -e; __run_java ) >/dev/null 2>&1\n"
                    f")"
                )
            subprocess.run(["bash", "-euo", "pipefail", "-c", "\n".join(driver)], cwd=tmp, env=os.environ, check=True)
            for i, (ev, said, rc, history, known, want) in enumerate(cases):
                temp = os.path.join(tmp, f"t{i}")
                out = {}
                for step in ("plan", "java"):
                    with open(os.path.join(temp, step), encoding="utf-8") as f:
                        out[step] = f.read().split()
                with self.subTest(event=ev, said=said, rc=rc, history=history, known=known):
                    self.assertEqual(out["java"], [f"py_java={want}"])
                    if want == "true" and ev != "push":
                        self.assertEqual(out["plan"], [f"{k}=true" for k in ALL_KEYS])

    def test_what_the_bundle_never_reads_never_runs_web_build(self) -> None:
        for p in (
            "pion/client-core/packages/sync/src/foo_test.pion",
            "pion/client-core/packages/store/src/x_wbtest_test.pion",
            "pion/base/packages/wire/src/wire_test.pion",
            "pion/client-core/test/sfreplay-audit.test.mjs",
            "pion/client-core/packages/core_gate/src/main.pion",
            "cloud/src/x.ts",
            "station/src/api/x.ts",
            "client/i18n/present.ts",
            "pion/app/packages/sfapp_pages_test/src/a.pion",
            "pion/app/packages/sfreplay_flows/src/flow.pion",
            "pion/app/packages/sfrealsize/src/a.pion",
            "pion/app/packages/sfapp_realsize/src/a.pion",
            "pion/app/packages/sfapptest/src/a.pion",
            "pion/app/packages/sfstorybook/src/a.pion",
            "pion/app/packages/sffilm/src/main.pion",
            "pion/app/packages/stillfail_host/src/main.pion",
            "pion/app/packages/sfpages/src/chat_test.pion",
            "pion/ui/packages/sf/src/button_wbtest_test.pion",
            "pion/app/android/app/src/Main.java",
            "pion/app/scripts/rerecord.sh",
            "pion/app/scripts/ci_run_sharded_tests.py",
            "pion/app/scripts/ui-motion-weights.json",
            "pion/sched/packages/sched_core/src/x.pion",
            "pion/fullstack/packages/sffullstack/src/x.pion",
            "pion/station/packages/sqlite_ffi/native/station_sqlite.c",
            "pion/station/packages/sqlite_ffi/src/x.pion",
            "pion/station/pion.lock",
            "pion/client-core/packages/sqlite_shell/src/x.pion",
        ):
            for kw in ({"event": "merge_group"}, {"event": "pull_request"}, {"main": True}):
                self.assertFalse(plan_paths([p], **kw)["web_build"], (p, kw))
            # (nor as a file no rule maps that the web build's checkout holds)
            self.assertFalse(plan_main([p], self.sparse, {k: None for k in ALL_KEYS})[0]["web_build"], p)

    def test_the_web_hosts_own_inputs_run_web_build_alone_of_the_ui_suites_even_on_a_pr(self) -> None:
        for p in (
            "pion/app/packages/stillfail_web/src/main.pion",
            "pion/app/web/app.js",
            "pion/app/scripts/test-stillfail-web.mjs",
            "pion/app/scripts/cold-start-web.mjs",
            "pion/app/scripts/fetch-web-worker-deps.mjs",
            "pion/app/scripts/ci_core_wasm_hash.py",
            "pion/app/scripts/memory-idb.mjs",
            "pion/app/scripts/build-stillfail.sh",
            "pion/app/scripts/ci_mq_artifact.py",
            "web/src/core/pion-worker.ts",
            "web/src/app/boot-fetch.ts",
            "package.json",
            "pnpm-lock.yaml",
        ):
            for ev in ("merge_group", "pull_request"):
                res = plan_paths([p], event=ev)
                self.assertTrue(res["web_build"], (p, ev))
            if not p.startswith("pion/app/web/"):
                self.assertFalse(plan_paths([p], event="merge_group")["ui_suites"], p)
        # (cold-start-web.mjs also reads these shared client files; deferred to merge_group on PRs)
        for p in (
            "client/collate.ts",
            "client/host-sql.ts",
            "client/i18n/catalog/zh/android-misc.json",
            "client/i18n/catalog/en/android-misc.json",
        ):
            self.assertTrue(plan_paths([p], event="merge_group")["web_build"], p)
            self.assertTrue(plan_paths([p], main=True)["web_build"], p)
            self.assertFalse(plan_paths([p], event="pull_request")["web_build"], p)
        # (and the ui_suites' own inputs leave the web build to the queue)
        self.assertFalse(plan_paths(["pion/app/e2e/flows/x.txt"], event="pull_request")["web_build"])
        self.assertTrue(plan_paths(["pion/app/e2e/flows/x.txt"], event="pull_request")["ui_suites"])

    def test_the_workflow_gates_the_web_build_on_its_own_output(self) -> None:
        blocks = _job_blocks(self.text)
        plan = blocks["plan"]
        self.assertIn("web_build: ${{ steps.plan.outputs.web_build }}", plan)
        self.assertIn("web_build", plan.split("emit_all()", 1)[1].split("validate_plan()", 1)[0])
        self.assertIn('[ "$n10" = 10 ] && [ "$uniq" = 10 ]', plan)
        cond = re.search(r"^    if: (.+)$", blocks["pion-app-web-build"], re.M).group(1)
        self.assertIn(
            "(needs.plan.result == 'success' && (needs.plan.outputs.web_build == 'true' "
            "|| (needs.plan.outputs.web_build == '' && needs.plan.outputs.ui_suites == 'true')))",
            cond,
        )
        self.assertEqual(_plan_gates(cond), {"web_build"})
        for name, block in blocks.items():
            if name not in ("plan", "pion-ui-gate", "pion-app-web-build"):
                self.assertNotIn("outputs.web_build", block, name)
        # (the CLI emits every group, web_build too, so a plan of ten lines passes the workflow's check)
        out = subprocess.run([sys.executable, PLANNER_SCRIPT, "--all"], capture_output=True, text=True, check=True).stdout
        self.assertIn("web_build=true", out.split())
        self.assertEqual(len(out.split()), 10)


# --- A push to main --------------------------------------------------------------------------------------------------

def _steps(block: str) -> list[dict]:
    """A job block's steps as the workflow writes them: each one's name (or the action it uses) and its `if:`."""
    out = []
    for part in re.split(r"^      - ", block, flags=re.M)[1:]:
        part = "        " + part
        name = re.search(r"^        name:\s*(.+?)\s*$", part, re.M)
        uses = re.search(r"^        uses:\s*(.+?)\s*$", part, re.M)
        cond = re.search(r"^        if:\s*(.+?)\s*$", part, re.M)
        out.append({
            "name": name.group(1).strip("\"'") if name else (f"Run {uses.group(1)}" if uses else None),
            "if": cond.group(1) if cond else "",
        })
    return out


def _gates() -> dict[str, set[str]]:
    with open(WORKFLOW_PATH, encoding="utf-8") as fh:
        blocks = _job_blocks(fh.read())
    return {n: _plan_gates(re.search(r"^    if: (.+)$", b, re.M).group(1))
            for n, b in blocks.items() if n not in ("plan", "pion-ui-gate")}


def _api_jobs(conclusion=lambda name: "success") -> list[dict]:
    """A run's jobs as the API lists them, each with the steps GROUP_RUNS names."""
    runs: dict[str, set[str]] = {}
    for g, rs in GROUP_RUNS.items():
        for r, steps in rs.items():
            runs.setdefault(r, set()).update(steps)
    out = []
    for name, steps in sorted(runs.items()):
        c = conclusion(name)
        st = [{"name": "Set up job", "conclusion": "success"}] + [{"name": x, "conclusion": "success"} for x in sorted(steps)]
        out.append({"name": name, "status": "completed", "conclusion": c, "steps": [] if c == "skipped" else st})
    return out


CORE_CAS_GROUPS = {"client_core_test", "client_core_contract"}
LINUX_CAS_GROUPS = {"ui_check", "ui_smoke", "ui_suites", "host", "web_build", "fullstack"}


class WorkflowTableTest(unittest.TestCase):
    """GROUP_RUNS and `checkouts` are what pion-ui.yml says (PyYAML's reading was held to them once, off CI: no
    runner here is given it)."""

    def setUp(self) -> None:
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            self.text = fh.read()
        self.blocks = _job_blocks(self.text)

    def test_contract_cas_writes_only_on_main_and_falls_back_to_the_test_slot(self) -> None:
        block = self.blocks["pion-client-core-contract"]
        saves = [step for step in block.split("\n      - ") if "uses: actions/cache/save@" in step]
        self.assertEqual(len(saves), 1)
        self.assertIn("if: github.ref == 'refs/heads/main' && steps.pack.outputs.ok == 'true'", saves[0])
        self.assertIn("key: ${{ steps.cas-key.outputs.key }}", saves[0])
        slot = "pion-ui-cas-client-core-contract-linux-x64-v2-${{ steps.pin.outputs.pion_sha }}-"
        self.assertIn('echo "key=' + slot, block)
        self.assertIn(slot + "\n            " + slot.replace("-contract", ""), block)

    def test_linux_cas_writers_match_main_seeds(self) -> None:
        import ci_plan_pion_ui as m

        self.assertEqual(set(m.MAIN_SOFT_CACHE_SEED_INPUTS), LINUX_CAS_GROUPS | CORE_CAS_GROUPS)
        writers = {job: group for group in LINUX_CAS_GROUPS for job in m.SCHEDULE_CACHE_RUNS[group]}
        # (the motion jobs save on main's pushes alone: no warm run runs them, so they are not SCHEDULE_CACHE_RUNS')
        push_writers = {"pion-app-ui-motion": "ui_suites", "pion-app-pages-motion": "ui_suites"}
        self.assertFalse(set(push_writers) & set(writers))
        writers.update(push_writers)
        found = set()
        for job, block in self.blocks.items():
            for step in block.split("\n      - ")[1:]:
                if "uses: actions/cache/save@" not in step:
                    continue
                key = re.search(r"key: pion-ui-cas-.*linux-x64-.*hashFiles\(([^)]+)\).*steps.pin.outputs.src_hash", step)
                if not key:
                    continue
                found.add(job)
                group = writers[job]
                locks = set(re.findall(r"'([^']+)'", key[1]))
                self.assertEqual(m.MAIN_CACHE_SEED_INPUTS[group],
                                 locks | {"pion/app/TOOLCHAIN", "pion/app/TOOLCHAIN_SEED"}, job)
                trees = {path + "/" for path in re.findall(r"HEAD:(pion/[\w/-]+)", block)}
                self.assertEqual(m.MAIN_SOFT_CACHE_SEED_INPUTS[group], trees, job)
        self.assertEqual(found, set(writers))
        self.assertEqual(len(found), 11)
        # (ui-motion's shards link the same testbins: either shard with budget left writes the one exact key)
        steps = self.blocks["pion-app-ui-motion"].split("\n      - ")
        ui_motion = [s for s in steps if "uses: actions/cache/save@" in s]
        self.assertEqual(len(ui_motion), 1)
        self.assertIn("if: github.ref == 'refs/heads/main'", ui_motion[0])
        budget = [s for s in steps if s.startswith("name: Check ui-motion cache save budget")]
        self.assertEqual(len(budget), 1)
        for step in (budget[0], ui_motion[0]):
            self.assertNotIn("matrix.shard == '2/2'", step)

    def test_ci_src_hash_app_target_tests_match_pion_toml(self) -> None:
        from pathlib import Path
        import ci_src_hash as sh

        root = Path(REPO_ROOT)
        found: set[str] = set()
        for toml_path in sorted((root / "pion/app/packages").glob("*/pion.toml")):
            text = toml_path.read_text(encoding="utf-8")
            pkg_rel = toml_path.parent.relative_to(root).as_posix()
            for match in re.finditer(r'^\s*"([^"]*_test\.pion)"\s*=', text, re.MULTILINE):
                found.add(f"{pkg_rel}/{match.group(1)}")
        self.assertEqual(sh.APP_TARGET_TESTS, found)

    def test_ci_src_hash_matches_sparse_checkouts_and_cold_cas(self) -> None:
        import shlex
        import ci_src_hash as sh

        expected_jobs = {
            "pion-ui-check": (
                "python3",
                ["--keep-tests", "pion/ui/", "--keep-tests", "pion/app/",
                 "--exclude-dir", "pion/app/web/", "--exclude-dir", "pion/app/windows/"],
            ),
            "pion-ui-cold-cas": (
                "python3",
                ["--keep-app-target-tests", "--keep-tests", "pion/app/packages/sfapp/",
                 "--exclude-dir", "pion/app/web/", "--exclude-dir", "pion/app/windows/"],
            ),
            "pion-app-ui-motion": (
                "python3",
                ["--keep-app-target-tests", "--keep-tests", "pion/app/packages/sfapp/",
                 "--exclude-dir", "pion/app/web/", "--exclude-dir", "pion/app/windows/"],
            ),
            "pion-app-sfpages": (
                "python3",
                ["--keep-app-target-tests", "--keep-tests", "pion/app/packages/sfpages/",
                 "--exclude-dir", "pion/app/web/", "--exclude-dir", "pion/app/windows/"],
            ),
            "pion-app-web-build": (
                "python3",
                ["--keep-app-target-tests", "--exclude-dir", "pion/app/windows/"],
            ),
            "pion-app-pages-test": (
                "python3",
                ["--keep-app-target-tests", "--keep-tests", "pion/app/packages/sfapp_pages_test/",
                 "--exclude-dir", "pion/app/web/", "--exclude-dir", "pion/app/windows/"],
            ),
            "pion-app-pages-motion": (
                "python3",
                ["--keep-app-target-tests", "--keep-tests", "pion/app/packages/sfapp_pages_test/",
                 "--exclude-dir", "pion/app/web/", "--exclude-dir", "pion/app/windows/"],
            ),
            "pion-app-sfapp-smoke": (
                "python3",
                ["--keep-app-target-tests",
                 "--keep-tests", "pion/app/packages/stillfail/",
                 "--keep-tests", "pion/app/packages/sfstorybook/",
                 "--keep-tests", "pion/app/packages/sfapp/",
                 "--exclude-dir", "pion/app/web/", "--exclude-dir", "pion/app/windows/"],
            ),
            "pion-app-realsize": (
                "python3",
                ["--keep-app-target-tests",
                 "--keep-tests", "pion/app/packages/sfapp_realsize/",
                 "--keep-tests", "pion/app/packages/sfreplay_flows/",
                 "--exclude-dir", "pion/app/web/", "--exclude-dir", "pion/app/windows/"],
            ),
            "pion-app-fullstack": (
                "python3",
                ["--keep-app-target-tests",
                 "--keep-tests", "pion/fullstack/packages/sffullstack/",
                 "--exclude-dir", "pion/app/web/", "--exclude-dir", "pion/app/windows/"],
            ),
            "pion-app-replay-flows": (
                "python3",
                ["--keep-app-target-tests",
                 "--keep-tests", "pion/app/packages/sfreplay_flows/",
                 "--exclude-dir", "pion/app/web/", "--exclude-dir", "pion/app/windows/"],
            ),
            "pion-app-host-build": (
                "python3",
                ["--keep-app-target-tests",
                 "--keep-tests", "pion/app/packages/stillfail_host/",
                 "--exclude-dir", "pion/app/web/", "--exclude-dir", "pion/app/windows/"],
            ),
            "pion-app-host-windows": (
                "python",
                ["--keep-app-target-tests", "--exclude-dir", "pion/app/web/"],
            ),
            "pion-app-host-windows-arm64": (
                "python",
                ["--keep-app-target-tests", "--exclude-dir", "pion/app/web/"],
            ),
            "pion-client-core-test": (
                "python3",
                ["--keep-tests", "pion/client-core/"],
            ),
            "pion-client-core-contract": (
                "python3",
                ["--exclude-wbtests"],
            ),
        }

        def extract_cmd(job: str) -> tuple[str, list[str], list[str]]:
            block = self.blocks[job]
            m = re.search(
                r'src_hash="\$\((python3?) pion/app/scripts/ci_src_hash\.py\s+(.*?)\)"',
                block,
                re.DOTALL,
            )
            self.assertIsNotNone(m, f"{job}: missing ci_src_hash.py invocation")
            raw = re.sub(r"\\\s*\n", " ", m.group(2))
            tokens = shlex.split(raw)
            flags = [t for t in tokens if not t.startswith("HEAD:")]
            specs = [t for t in tokens if t.startswith("HEAD:")]
            return m.group(1), flags, specs

        seen_invocations: dict[str, tuple[list[str], list[str]]] = {}
        for job, (py_bin, exp_flags) in expected_jobs.items():
            got_py, got_flags, got_specs = extract_cmd(job)
            self.assertEqual(got_py, py_bin, job)
            self.assertEqual(got_flags, exp_flags, job)
            self.assertTrue(got_specs, job)
            seen_invocations[job] = (got_flags, got_specs)

            # Verify every job's sparse-checkout test-package re-inclusions match its ci_src_hash flags.
            block = self.blocks[job]
            sparse_m = re.search(r"(?:INPUT_SPARSE_CHECKOUT|sparse-checkout):(?: &[\w-]+)? \|\n((?:            [^\n]*\n)+)", block)
            self.assertIsNotNone(sparse_m, f"{job}: missing sparse-checkout block")
            sparse_lines = [line.strip() for line in sparse_m.group(1).splitlines() if line.strip() and not line.strip().startswith("#")]
            excludes_tests = "!/pion/**/*_test.pion" in sparse_lines or "!*_test.pion" in sparse_lines
            if job == "pion-client-core-contract":
                self.assertIn("!/pion/**/*_wbtest*.pion", sparse_lines, job)
            elif job not in ("pion-ui-check", "pion-client-core-test"):
                self.assertIn("--keep-app-target-tests", got_flags, job)
                if excludes_tests:
                    for target in sh.APP_TARGET_TESTS:
                        covered_by_dir = any(
                            line.endswith("/**/*_test.pion") and target.startswith(line[1:-len("**/*_test.pion")])
                            for line in sparse_lines
                            if line.startswith("/")
                        )
                        self.assertTrue(f"/{target}" in sparse_lines or covered_by_dir, f"{job}: sparse missing {target}")
            if excludes_tests:
                sparse_test_dirs = {
                    line[1:-len("**/*_test.pion")]
                    for line in sparse_lines
                    if line.startswith("/") and line.endswith("/**/*_test.pion")
                }
                flag_test_dirs = {
                    got_flags[i + 1]
                    for i, tok in enumerate(got_flags)
                    if tok == "--keep-tests"
                }
                self.assertEqual(flag_test_dirs, sparse_test_dirs, job)

        # Ensure cold-cas writes the exact same src_hash key as ui-motion, and both Windows jobs agree.
        self.assertEqual(seen_invocations["pion-ui-cold-cas"], seen_invocations["pion-app-ui-motion"])
        self.assertEqual(seen_invocations["pion-app-host-windows"], seen_invocations["pion-app-host-windows-arm64"])
        self.assertEqual(seen_invocations["pion-client-core-contract"][1], seen_invocations["pion-client-core-test"][1])
        # No stale direct `git rev-parse HEAD:pion/...` src_hash blocks remain.
        for job, block in self.blocks.items():
            if "steps.pin.outputs.src_hash" in block:
                self.assertIn(job, expected_jobs, f"unexpected src_hash consumer job {job}")
                self.assertIn("ci_src_hash.py", block, job)

    def test_ci_src_hash_filtering_behavior(self) -> None:
        import ci_src_hash as sh

        base_files = [
            ("100644", "a" * 40, "pion/app/packages/core/src/main.pion"),
            ("100644", "b" * 40, "pion/app/packages/core/src/no_engine_native_test.pion"),
            ("100644", "c" * 40, "pion/app/packages/sfpages/src/page_test.pion"),
            ("100644", "d" * 40, "pion/app/packages/sfapp/src/app_test.pion"),
            ("100644", "e" * 40, "pion/app/e2e/traces/agent-reply.trace"),
            ("100644", "f" * 40, "pion/app/screens/text-mac.textrec"),
            ("100644", "1" * 40, "pion/app/android/Main.java"),
            ("100644", "2" * 40, "pion/app/ios/App.swift"),
            ("100644", "3" * 40, "pion/app/scripts/helper.sh"),
            ("100644", "4" * 40, "pion/app/web/app.js"),
            ("100644", "5" * 40, "pion/app/windows/launcher_stub.c"),
            ("100644", "6" * 40, "pion/client-core/test/parity.test.mjs"),
            ("100644", "7" * 40, "pion/app/AGENTS.md"),
            ("100644", "8" * 40, "pion/rules/proofs/Eval.lean"),
            ("100644", "9" * 40, "pion/rules/js/rules.wasm"),
        ]

        def render(entries: list[tuple[str, str, str]]) -> bytes:
            return b"".join(f"{mode} blob {sha}\t{path}\0".encode("utf-8") for mode, sha, path in entries)

        def digest(entries: list[tuple[str, str, str]], **kw: object) -> str:
            return sh.hash_ls_tree_entries(
                render(entries),
                roots=("pion/app", "pion/client-core", "pion/rules"),
                keep_app_target_tests=True,
                keep_tests=("pion/app/packages/sfpages/",),
                exclude_dirs=("pion/app/web/", "pion/app/windows/"),
                **kw,
            )

        def digest_with_excludes(entries: list[tuple[str, str, str]], excludes: tuple[str, ...]) -> str:
            return sh.hash_ls_tree_entries(
                render(entries),
                roots=("pion/app", "pion/client-core", "pion/rules"),
                keep_app_target_tests=True,
                keep_tests=("pion/app/packages/sfpages/",),
                exclude_dirs=excludes,
            )

        h0 = digest(base_files)
        self.assertEqual(len(h0), 16)
        # Mutating excluded files leaves src_hash identical.
        ignored_paths = {
            "pion/app/packages/sfapp/src/app_test.pion",
            "pion/app/e2e/traces/agent-reply.trace",
            "pion/app/screens/text-mac.textrec",
            "pion/app/android/Main.java",
            "pion/app/ios/App.swift",
            "pion/app/scripts/helper.sh",
            "pion/app/web/app.js",
            "pion/app/windows/launcher_stub.c",
            "pion/client-core/test/parity.test.mjs",
            "pion/app/AGENTS.md",
            "pion/rules/proofs/Eval.lean",
            "pion/rules/js/rules.wasm",
        }
        mutated_ignored = [(m, ("0" * 40 if p in ignored_paths else s), p) for m, s, p in base_files]
        self.assertEqual(digest(mutated_ignored), h0)

        # Mutating included files, target tests, mode, or path changes src_hash.
        for path in (
            "pion/app/packages/core/src/main.pion",
            "pion/app/packages/core/src/no_engine_native_test.pion",
            "pion/app/packages/sfpages/src/page_test.pion",
        ):
            changed = [(m, ("0" * 40 if p == path else s), p) for m, s, p in base_files]
            self.assertNotEqual(digest(changed), h0, path)

        chmod_changed = [("100755" if p == "pion/app/packages/core/src/main.pion" else m, s, p) for m, s, p in base_files]
        self.assertNotEqual(digest(chmod_changed), h0)
        renamed = [(m, s, "pion/app/packages/core/src/main2.pion" if p == "pion/app/packages/core/src/main.pion" else p) for m, s, p in base_files]
        self.assertNotEqual(digest(renamed), h0)

        # Web and Windows builds still hash their respective platform dirs.
        web_h0 = digest_with_excludes(base_files, ("pion/app/windows/",))
        web_h1 = digest_with_excludes([(m, ("0" * 40 if p == "pion/app/web/app.js" else s), p) for m, s, p in base_files], ("pion/app/windows/",))
        self.assertNotEqual(web_h0, web_h1)
        win_h0 = digest_with_excludes(base_files, ("pion/app/web/",))
        win_h1 = digest_with_excludes([(m, ("0" * 40 if p == "pion/app/windows/launcher_stub.c" else s), p) for m, s, p in base_files], ("pion/app/web/",))
        self.assertNotEqual(win_h0, win_h1)

        # Fail closed when a root is missing.
        with self.assertRaises(ValueError):
            sh.hash_ls_tree_entries(render(base_files), roots=("pion/app", "pion/does-not-exist"))

        # --exclude-wbtests matches basename glob *_wbtest*.pion (including *_wbtest_test.pion), not directory names.
        wb_files = [
            ("100644", "a" * 40, "pion/client-core/packages/sync/src/live.pion"),
            ("100644", "b" * 40, "pion/client-core/packages/sync/src/foo_wbtest.pion"),
            ("100644", "c" * 40, "pion/client-core/packages/sync/src/bar_wbtest_extra.pion"),
            ("100644", "d" * 40, "pion/client-core/packages/sync/src/baz_wbtest_test.pion"),
            ("100644", "e" * 40, "pion/client-core/packages/sync/src/dir_wbtest/keep.pion"),
        ]
        wb_h0 = sh.hash_ls_tree_entries(render(wb_files), roots=("pion/client-core",), exclude_wbtests=True)
        wb_mut = [
            (m, ("0" * 40 if p.endswith(("_wbtest.pion", "_wbtest_extra.pion", "_wbtest_test.pion")) else s), p)
            for m, s, p in wb_files
        ]
        self.assertEqual(
            sh.hash_ls_tree_entries(render(wb_mut), roots=("pion/client-core",), exclude_wbtests=True),
            wb_h0,
        )
        wb_dir_mut = [(m, ("0" * 40 if p.endswith("dir_wbtest/keep.pion") else s), p) for m, s, p in wb_files]
        self.assertNotEqual(
            sh.hash_ls_tree_entries(render(wb_dir_mut), roots=("pion/client-core",), exclude_wbtests=True),
            wb_h0,
        )
        wb_incl_h0 = sh.hash_ls_tree_entries(render(wb_files), roots=("pion/client-core",), exclude_wbtests=False)
        wb_incl_mut = [(m, ("0" * 40 if p.endswith("foo_wbtest.pion") else s), p) for m, s, p in wb_files]
        self.assertNotEqual(
            sh.hash_ls_tree_entries(render(wb_incl_mut), roots=("pion/client-core",), exclude_wbtests=False),
            wb_incl_h0,
        )

    def test_pion_ui_check_lpt_nice_10_scheduling(self) -> None:
        block = self.blocks["pion-ui-check"]
        self.assertNotIn("PY_PLAN_DONE", block)
        self.assertNotIn("nice -n 3 python3", block)
        queue = re.search(r"for name in (py_java [a-z_ ]+); do", block)
        self.assertIsNotNone(queue)
        self.assertEqual(queue[1].split(), [
            "py_java", "py_plan", "py_git_mq_core", "py_git_mq_mac", "py_git_co",
            "py_git_mq_reach", "py_git_sh", "py_git_mq_artifact",
        ])
        self.assertIn("${#running[@]} < 2", block)
        self.assertIn('name="${queue[next++]}"', block)
        self.assertLess(block.index("id: start-early"), block.index("id: pin"))
        self.assertIn("PID_PY_SHARDED=$!", block.split("id: git-prune", 1)[1])
        self.assertLess(block.index("PIONC_READY=1"), block.index("PID_PY_SHARDED=$!"))
        for script in (
            "test_check_android_java.py",
            "test_ci_mq_artifact.py",
            "test_prune_pion_git_cache.py",
            "test_check_shell_syntax.py",
            "test_ci_run_sharded_tests.py",
            "test_ci_plan_pion_ui.py",
        ):
            self.assertRegex(block, rf"nice -n 10 (?:sh -ec ')?python3[^\n]*{re.escape(script)}")
        # PR 7 summary and PR 8 host-build ghostty-vt overlap stay intact.
        self.assertIn("grep -E '^\\[(test|cas)\\] (pkg=|load=|run=|bins |testres=)'", block)
        self.assertIn('PID_GVT=$!', self.blocks["pion-app-host-build"])

    def test_only_scheduled_motion_cache_warmers_get_five_minutes(self) -> None:
        for job in ("pion-app-sfpages", "pion-ui-check", "pion-app-replay-flows"):
            block = self.blocks[job]
            budget = block.split("id: save-budget", 1)[1].split("      - name: ", 1)[0]
            self.assertIn('echo "skipped_budget=true" >> "$GITHUB_OUTPUT"', budget.rsplit("\n          else\n", 1)[1])
            self.assertIn("      - name: CAS save skipped (budget)\n"
                          "        if: steps.save-budget.outputs.skipped_budget == 'true'\n", block, job)
            self.assertIn("    timeout-minutes: ${{ github.event_name != 'schedule' && 3 || 5 }}\n", block, job)
            self.assertIn(
                'if [ "$GITHUB_EVENT_NAME" = "schedule" ]; then\n'
                '            echo "JOB_END=$((now + 295))" >> "$GITHUB_ENV"\n'
                '          else\n'
                '            echo "JOB_END=$((now + 175))" >> "$GITHUB_ENV"\n'
                '          fi', block, job)
        for job in ("pion-app-sfpages", "pion-ui-check"):
            self.assertIn("--motion-fps 60,120", self.blocks[job], job)

    def test_build_only_reaches_every_test_run_of_its_groups_and_no_other(self) -> None:
        for name, block in self.blocks.items():
            groups = {g for g in BUILD_ONLY_GROUPS if any(job_of(r) == name for r in GROUP_RUNS[g])}
            if name == "plan":
                continue
            said = set(re.findall(r"needs\.plan\.outputs\.(\w+)_build_only", block))
            self.assertEqual(said, groups, name)
            if not groups:
                continue
            code = _code_of(block)
            runs = [x for x in code.splitlines()
                    if re.search(r"ci_run_sharded_tests\.py pion/|ci_run_replay_motion\.sh |\"\$PIONC\" test ", x)]
            self.assertTrue(runs, name)
            for x in runs:
                # (`pionc test --no-run` leaves its C objects out of the CAS main saves: stillfail always runs)
                if x.rstrip().endswith('"$PIONC" test --release --json pion/app/packages/stillfail'):
                    continue
                self.assertRegex(x, r"\$BUILD_ONLY|\"\$BUILD_ONLY\"", name)
            # (`true` alone means it: a plan that failed, was skipped or is older says nothing, and the tests run)
            g = groups.pop()
            self.assertEqual(code.count("BUILD_ONLY: "), code.count(
                f"BUILD_ONLY: ${{{{ needs.plan.outputs.{g}_build_only == 'true' && '--build-only' || '' }}}}"), name)

    def test_replay_motion_shards_and_cache_order(self) -> None:
        pages = self.blocks["pion-app-pages-motion"]
        self.assertNotIn("ci_run_replay_motion.sh", pages)
        self.assertNotIn("sfreplay_flows", pages)
        self.assertIn("min_left=15", pages)
        replay = self.blocks["pion-app-replay-flows"]
        self.assertIn('if [ "$rem" -ge 10 ]; then', replay)
        fused = "ci_run_replay_motion.sh --fused 1,2,3,4/4 1/2"
        self.assertEqual(self.text.count(fused), 1)
        self.assertLess(replay.index(fused), replay.index("id: save-budget"))
        pages_test = self.blocks["pion-app-pages-test"]
        self.assertNotIn("sfreplay_flows", pages_test)
        self.assertNotIn('--shard "4/4"', self.text)
        self.assertNotIn('--shard "3,4/4"', self.text)
        self.assertIn("min_left=15", pages_test)
        self.assertNotIn("min_left=45", pages_test)
        self.assertNotIn("min_left=25", pages_test)
        realsize = self.blocks["pion-app-realsize"]
        second = "ci_run_replay_motion.sh 2/2"
        self.assertEqual(self.text.count(second), 1)
        self.assertLess(realsize.index("uses: actions/cache/save@"), realsize.index(second))
        motion = self.blocks["pion-app-ui-motion"]
        self.assertNotIn("sfreplay_flows", motion)
        self.assertIn('if [ "$left" -ge 10 ]; then', motion)
        sfpages = self.blocks["pion-app-sfpages"].split("id: save-budget", 1)[1].split("      - name: ", 1)[0]
        self.assertIn('if [ "$left" -ge 10 ]; then', sfpages)
        self.assertIn('echo "skipped_budget=true" >> "$GITHUB_OUTPUT"', sfpages)
        for job in ("pion-app-pages-motion", "pion-app-ui-motion", "pion-app-replay-flows"):
            self.assertIn("            pion-ui-cas-realsize-linux-x64-v2-${{ steps.pin.outputs.pion_sha }}-\n", self.blocks[job], job)

    def test_cas_restore_takes_the_same_lockfiles_first(self) -> None:
        # (after a lockfile moves, a slot of the old lockfiles listed first is taken over a sibling already saved for
        # the new ones, and the job builds cold past its limit; actions/cache takes 10 keys, the key itself one)
        lock = "${{ hashFiles('pion/ui/pion.lock', 'pion/app/pion.lock') }}-"
        seen = 0
        for name, block in self.blocks.items():
            for step in block.split("\n      - ")[1:]:
                if not step.startswith("name: Restore Pion CAS\n") or lock not in step:
                    continue
                keys = re.search(r"restore-keys: \|\n((?:            \S.*\n)+)", step + "\n").group(1).strip().split("\n")
                self.assertLessEqual(1 + len(keys), 10, name)
                keys = [k.strip() for k in keys]
                same = [lock in k for k in keys]
                self.assertEqual(same, sorted(same, reverse=True), f"{name}: {keys}")
                seen += 1
        self.assertGreaterEqual(seen, 4)

    def test_group_runs_are_the_workflows_jobs_matrices_and_gated_steps(self) -> None:
        want: dict[str, dict[str, tuple[str, ...]]] = {k: {} for k in ALL_KEYS}
        for name, block in self.blocks.items():
            if name in (
                "pion-ui-gate",
                "pion-ui-cold-cas",
                "pion-client-core-cold-cas",
                "pion-app-host-windows-cold-cas",
                "pion-app-host-windows-arm64-cold-cas",
            ):
                continue
            gates = _plan_gates(re.search(r"^    if: (.+)$", block, re.M).group(1))
            if name == "plan":
                self.assertEqual(gates, set())
                self.assertEqual([s["name"] for s in _steps(block)].count(PLAN_STEP), 1)
                continue
            self.assertTrue(gates, name)
            self.assertIsNone(re.search(r"^    name:", block, re.M), f"{name}: a job's own name would change its runs' names")
            matrix = re.search(r"^      matrix:\n((?:        .*\n)+)", block, re.M)
            if matrix:
                keys = re.findall(r"^        ([A-Za-z0-9_-]+):", matrix.group(1), re.M)
                self.assertEqual(keys, ["shard"], name)
                values = json.loads(re.search(r"^        shard:\s*(\[.*\])\s*$", matrix.group(1), re.M).group(1))
                runs = [f"{name} ({v})" for v in values]
            else:
                self.assertNotIn("matrix", block, name)
                runs = [name]
            steps = _steps(block)
            for g in gates:
                gated = tuple(st["name"] for st in steps if re.search(rf"needs\.plan\.outputs\.{g}\b", st["if"]))
                self.assertTrue(all(gated), f"{name}: a step {g} gates has no name GitHub's runs can be told by")
                for r in runs:
                    want[g][r] = gated
        self.assertEqual(GROUP_RUNS, want)

    def test_what_the_live_contract_reads_triggers_and_is_checked_out(self) -> None:
        entries = checkouts(self.text)["pion-client-core-contract"]
        patterns = load_workflow_paths()
        read: set[str] = set()
        # (this test's own checkout must hold what it scans)
        self.assertTrue(visible("pion/client-core/test/live-contract-cloud-station.test.mjs", checkouts(self.text)["pion-ui-check"]))
        tests = os.path.join(REPO_ROOT, "pion/client-core/test")
        for name in sorted(os.listdir(tests)):
            if name.startswith("live-contract-") and name.endswith(".mjs"):
                with open(os.path.join(tests, name), encoding="utf-8") as fh:
                    text = fh.read()
                self.assertNotIn("station/src/", text, name)
                read.update(re.findall(r'\bread\("(pion/station[^"]+)"\)', text))
        self.assertGreater(len(read), 20)
        for p in sorted(read):
            self.assertTrue(visible(p, entries), f"the contract's checkout leaves out {p}")
            self.assertTrue(workflow_triggers_for(p, patterns), f"push.paths missed {p}")
            for event in ("pull_request", "merge_group"):
                self.assertTrue(plan_paths([p], event=event)["client_core_contract"], (p, event))
            self.assertTrue(plan_paths([p], main=True)["client_core_contract"], (p, "main"))

    def test_contract_checkout_keeps_inputs_without_station_siblings(self) -> None:
        name = "pion-client-core-contract"
        entries = checkouts(self.text)[name]
        self.assertEqual(self.blocks[name].count("sparse-checkout-cone-mode: false"), 1)
        for path in (
            "pion/app/TOOLCHAIN", "pion/app/TOOLCHAIN_SEED", "client/delta-apply.ts",
            "station/test/fixtures/vault-vectors.json", "pion/station-host/host_sessions/src/runtime_compat.pion",
            "pion/station-host/host_mesh/src/ws_records_plane.pion",
            "pion/station-host/host_vault/src/member_routes.pion",
            "pion/station-main/packages/station_vault/src/routes.pion",
        ):
            self.assertTrue(visible(path, entries), path)
        for workspace in ("plugin_registry", "plugin_sdk", "station", "ui"):
            for filename in ("pion.toml", "pion.lock"):
                path = f"pion/{workspace}/{filename}"
                self.assertTrue(visible(path, entries), path)
        for path in ("station/test/accept.test.ts", "pion/station-host/host_sessions/src/unrelated.pion"):
            self.assertFalse(visible(path, entries), path)
        for path in (
            "pion/app/packages/sfapp/src/home_wbtest_test.pion",
            "pion/client-core/packages/sync/src/chat_test.pion",
            "pion/ui/packages/sf/src/button_wbtest_test.pion",
        ):
            self.assertFalse(visible(path, entries), path)
        for path in (
            "pion/client-core/packages/vault/src/tofu_test.pion",
            "pion/client-core/packages/sync/src/vault_tofu_test.pion",
        ):
            self.assertTrue(visible(path, entries), path)
        import glob
        import tomllib
        manifest_tests: list[str] = []
        for root in ("pion/client-core", "pion/app", "pion/ui"):
            for manifest in sorted(glob.glob(os.path.join(REPO_ROOT, root, "**", "pion.toml"), recursive=True)):
                with open(manifest, "rb") as fh:
                    data = tomllib.load(fh)
                pkg_dir = os.path.relpath(os.path.dirname(manifest), REPO_ROOT).replace(os.sep, "/")
                for rel_file in data.get("targets", {}):
                    if rel_file.endswith("_test.pion") or "_wbtest" in rel_file:
                        manifest_tests.append(f"{pkg_dir}/{rel_file}")
        self.assertTrue(manifest_tests)
        for path in manifest_tests:
            self.assertTrue(visible(path, entries), f"manifest [targets] file missing from contract checkout: {path}")

    def test_web_build_checkout_excludes_tests_except_manifest_targets(self) -> None:
        name = "pion-app-web-build"
        entries = checkouts(self.text)[name]
        excluded = [
            "pion/app/packages/sfapp/src/home_wbtest_test.pion",
            "pion/client-core/packages/sync/src/chat_test.pion",
            "pion/ui/packages/sf/src/button_wbtest_test.pion",
        ]
        kept = [
            "pion/app/packages/core/src/no_engine_native_test.pion",
            "pion/app/packages/core/src/pion_client_core_e2e_test.pion",
            "pion/app/packages/stillfail/src/crash_pending_test.pion",
            "pion/app/packages/sflink_native/src/station_ask_test.pion",
            "pion/app/packages/sfscreens/src/platform_native_test.pion",
            "pion/app/packages/sfreplay/src/platform_native_test.pion",
            "pion/app/packages/sf_smoke/src/core_bridge_test.pion",
            "pion/app/packages/sfapp/src/home.pion",
            "pion/app/packages/stillfail_web/src/main.pion",
            "pion/client-core/packages/core_runtime/src/lib.pion",
        ]
        with tempfile.TemporaryDirectory() as tmp:
            rules = os.path.join(tmp, "rules")
            with open(rules, "w", encoding="utf-8") as f:
                f.write("\n".join(entries) + "\n")
            selected = subprocess.check_output(
                ["git", "sparse-checkout", "check-rules", "--no-cone", "--rules-file", rules, "-z"],
                input="\0".join(excluded + kept) + "\0", text=True, cwd=REPO_ROOT,
            )
        held = set(selected.split("\0"))
        for path in excluded:
            self.assertNotIn(path, held, path)
            self.assertFalse(visible(path, entries), path)
        for path in kept:
            self.assertIn(path, held, path)
            self.assertTrue(visible(path, entries), path)
        import glob
        import tomllib
        manifest_tests: list[str] = []
        for pattern in (
            "pion/app/packages/*/pion.toml",
            "pion/client-core/packages/*/pion.toml",
            "pion/ui/packages/*/pion.toml",
            "pion/base/packages/*/pion.toml",
            "pion/rules/packages/*/pion.toml",
        ):
            for manifest in sorted(glob.glob(os.path.join(REPO_ROOT, pattern))):
                with open(manifest, "rb") as fh:
                    data = tomllib.load(fh)
                pkg_dir = os.path.relpath(os.path.dirname(manifest), REPO_ROOT).replace(os.sep, "/")
                for rel_file in data.get("targets", {}):
                    if rel_file.endswith("_test.pion"):
                        manifest_tests.append(f"{pkg_dir}/{rel_file}")
        self.assertTrue(manifest_tests)
        for path in manifest_tests:
            self.assertTrue(visible(path, entries), f"manifest [targets] file missing from web_build checkout: {path}")

    def test_linux_jobs_checkout_excludes_unused_tests_and_e2e(self) -> None:
        import glob
        import tomllib

        specs = {
            "pion-app-sfpages": (True, ["pion/app/packages/sfpages/src/chat_row_node_wbtest_test.pion"], ["pion/app/packages/sfapp/src/home_wbtest_test.pion"]),
            "pion-app-pages-test": (True, ["pion/app/packages/sfapp_pages_test/src/about_test.pion"], ["pion/app/packages/sfpages/src/chat_row_node_wbtest_test.pion"]),
            "pion-app-sfapp-smoke": (True, [
                "pion/app/packages/stillfail/src/boot_test.pion",
                "pion/app/packages/sfstorybook/src/story_test.pion",
                "pion/app/packages/sfapp/src/home_wbtest_test.pion",
            ], ["pion/app/packages/sfpages/src/chat_row_node_wbtest_test.pion"]),
            "pion-app-ui-motion": (True, ["pion/app/packages/sfapp/src/home_wbtest_test.pion"], ["pion/app/packages/sfpages/src/chat_row_node_wbtest_test.pion"]),
            "pion-app-pages-motion": (True, ["pion/app/packages/sfapp_pages_test/src/about_test.pion"], ["pion/app/packages/sfapp/src/home_wbtest_test.pion"]),
            "pion-app-realsize": (False, [
                "pion/app/packages/sfapp_realsize/src/realsize_test.pion",
                "pion/app/packages/sfreplay_flows/src/tapes_test.pion",
            ], ["pion/app/packages/sfapp/src/home_wbtest_test.pion"]),
            "pion-app-replay-flows": (False, ["pion/app/packages/sfreplay_flows/src/tapes_test.pion"], ["pion/app/packages/sfapp/src/home_wbtest_test.pion"]),
            "pion-app-host-build": (True, [
                "pion/app/packages/stillfail_host/src/host_parity_test.pion",
                "pion/app/packages/stillfail_host/src/person_browser_test.pion",
                "pion/app/packages/stillfail_host/src/readonly_test.pion",
            ], ["pion/app/packages/sfapp/src/home_wbtest_test.pion"]),
            "pion-app-fullstack": (True, ["pion/fullstack/packages/sffullstack/src/stack_test.pion"], [
                "pion/app/packages/sfapp/src/home_wbtest_test.pion",
                "pion/station/packages/sessions_actors/src/actors_test.pion",
                "pion/station-main/packages/station_ops/src/ops_test.pion",
            ]),
        }
        all_checkouts = checkouts(self.text)
        common_excl = [
            "pion/client-core/packages/sync/src/chat_test.pion",
            "pion/base/packages/mesh/src/dial_test.pion",
            "pion/rules/packages/rules_core/src/rules_test.pion",
            "pion/ui/packages/sf/src/button_wbtest_test.pion",
        ]
        manifest_tests: list[str] = []
        for pattern in (
            "pion/app/packages/*/pion.toml",
            "pion/client-core/packages/*/pion.toml",
            "pion/ui/packages/*/pion.toml",
            "pion/base/packages/*/pion.toml",
            "pion/rules/packages/*/pion.toml",
        ):
            for manifest in sorted(glob.glob(os.path.join(REPO_ROOT, pattern))):
                with open(manifest, "rb") as fh:
                    data = tomllib.load(fh)
                pkg_dir = os.path.relpath(os.path.dirname(manifest), REPO_ROOT).replace(os.sep, "/")
                for rel_file in data.get("targets", {}):
                    if rel_file.endswith("_test.pion"):
                        manifest_tests.append(f"{pkg_dir}/{rel_file}")
        self.assertTrue(manifest_tests)
        fullstack_dir = os.path.join(REPO_ROOT, "pion/fullstack")
        fullstack_manifest_tests: list[str] = []
        if os.path.isdir(fullstack_dir):
            for manifest in sorted(glob.glob(os.path.join(fullstack_dir, "packages/*/pion.toml"))):
                with open(manifest, "rb") as fh:
                    data = tomllib.load(fh)
                pkg_dir = os.path.relpath(os.path.dirname(manifest), REPO_ROOT).replace(os.sep, "/")
                for rel_file in data.get("targets", {}):
                    if rel_file.endswith("_test.pion"):
                        fullstack_manifest_tests.append(f"{pkg_dir}/{rel_file}")
            self.assertTrue(fullstack_manifest_tests)
        else:
            # pion-ui-check's sparse checkout omits pion/fullstack/**.
            fullstack_manifest_tests = [
                f"pion/fullstack/packages/sffullstack/src/{name}_test.pion"
                for name in ("mention_send", "station_sim", "stack", "journeys", "hub_sim", "contract")
            ]
        trace = "pion/app/e2e/traces/agent-reply.trace"
        for name, (drop_e2e, kept_extra, excl_extra) in specs.items():
            entries = all_checkouts[name]
            kept = list(manifest_tests) + kept_extra + (fullstack_manifest_tests if name == "pion-app-fullstack" else [])
            excl = list(common_excl) + excl_extra
            if drop_e2e:
                excl.append(trace)
            else:
                kept.append(trace)
            with tempfile.TemporaryDirectory() as tmp:
                subprocess.run(["git", "init", "-q"], cwd=tmp, check=True)
                rules = os.path.join(tmp, "rules")
                with open(rules, "w", encoding="utf-8") as f:
                    f.write("\n".join(entries) + "\n")
                selected = subprocess.check_output(
                    ["git", "sparse-checkout", "check-rules", "--no-cone", "--rules-file", rules, "-z"],
                    input="\0".join(excl + kept) + "\0", text=True, cwd=tmp,
                )
            held = set(selected.split("\0"))
            for path in excl:
                self.assertNotIn(path, held, (name, path))
                self.assertFalse(visible(path, entries), (name, path))
            for path in kept:
                self.assertIn(path, held, (name, path))
                self.assertTrue(visible(path, entries), (name, path))
        # pion-ui-check runs check-hygiene.sh across all *.pion under pion/, so it must keep tests.
        ui_check_entries = all_checkouts["pion-ui-check"]
        for path in ("pion/client-core/packages/sync/src/chat_test.pion", "pion/app/packages/sfapp/src/home_wbtest_test.pion", trace):
            self.assertTrue(visible(path, ui_check_entries), ("pion-ui-check", path))

    def test_ci_run_sharded_tests_plans_only_sharded_groups(self) -> None:
        full = {k: k in ("ui_check", "ui_smoke", "ui_suites", "fullstack") for k in ALL_KEYS}
        pr = {k: k in ("ui_check", "ui_smoke") for k in ALL_KEYS}
        self.assertEqual(plan_paths(["pion/app/scripts/ci_run_sharded_tests.py"], event="pull_request"), pr)
        for kw in ({"event": "merge_group"}, {"main": True}):
            self.assertEqual(plan_paths(["pion/app/scripts/ci_run_sharded_tests.py"], **kw), full, kw)

    def test_checkouts_are_each_jobs_sparse_entries(self) -> None:
        got = checkouts(self.text)
        self.assertEqual(set(got), set(self.blocks) - {"pion-ui-gate"})
        sparse_pat = r"(?:INPUT_SPARSE_CHECKOUT|sparse-checkout):\s*(?:&([A-Za-z0-9_-]+)\s+)?\|"
        alias_pat = r"(?:INPUT_SPARSE_CHECKOUT|sparse-checkout):\s*\*([A-Za-z0-9_-]+)\s*$"
        anchors: dict[str, list[str]] = {}
        for name, block in self.blocks.items():
            if name == "pion-ui-gate":
                continue
            matches = list(re.finditer(sparse_pat, block))
            if matches:
                self.assertEqual(len(matches), 1, name)
                listed = block[matches[0].end():].split("\n")
                body = []
                for line in listed[1:]:
                    if line.strip() and not line.startswith("            "):
                        break
                    if line.strip() and not line.strip().startswith("#"):
                        body.append(line.strip().rstrip("/"))
                if matches[0].group(1):
                    anchors[matches[0].group(1)] = body
                self.assertEqual(got[name], body, name)
                self.assertTrue(got[name], name)
            else:
                am = re.search(alias_pat, block, re.M)
                self.assertIsNotNone(am, name)
                self.assertIn(am.group(1), anchors, name)
                self.assertEqual(got[name], anchors[am.group(1)], name)
                self.assertTrue(got[name], name)


class MainPlanTest(unittest.TestCase):
    def test_plan_can_start_with_only_the_listed_sparse_files(self):
        with open(WORKFLOW_PATH, encoding="utf-8") as f:
            workflow = f.read()
        entries = checkouts(workflow)["plan"]
        self.assertTrue(entries)
        with tempfile.TemporaryDirectory() as tmp:
            for entry in entries:
                self.assertTrue(entry.startswith("/"), entry)
                rel = entry.removeprefix("/")
                dest = os.path.join(tmp, rel)
                os.makedirs(os.path.dirname(dest), exist_ok=True)
                shutil.copyfile(os.path.join(REPO_ROOT, rel), dest)
            result = subprocess.run(
                [sys.executable, "-I", "-B", "pion/app/scripts/ci_plan_pion_ui.py", "--help"],
                cwd=tmp, capture_output=True, text=True, check=True,
            )
            self.assertIn("--main", result.stdout)

    def setUp(self) -> None:
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            self.sparse = checkouts(fh.read())

    def test_merge_group_listing_only_filters_and_keeps_ancestor_candidates(self) -> None:
        import ci_plan_pion_ui as m
        from unittest.mock import Mock, patch

        sha, tree = "1" * 40, "2" * 40
        run = {"head_sha": sha, "head_commit": {"id": sha, "tree_id": tree}, "id": 7}
        jobs = Mock(return_value=_api_jobs())
        find, _ = m._make_mg_matcher("", "o/r", "", [run], jobs, float("inf"), self.fail)
        with patch.object(m, "_commit_tree", return_value=tree) as lookup:
            self.assertIsNone(find("3" * 40)[0])
            lookup.assert_not_called()
            self.assertEqual(find(tree)[0], run)
            self.assertEqual(find(tree)[0], run)
            lookup.assert_called_once()
            jobs.assert_called_once_with(7)

    def test_merge_group_listing_never_proves_a_match(self) -> None:
        import ci_plan_pion_ui as m
        from unittest.mock import Mock, patch

        sha, tree = "1" * 40, "2" * 40
        run = {"head_sha": sha, "head_commit": {"id": sha, "tree_id": tree}, "id": 7}
        jobs = Mock(return_value=_api_jobs())
        logs = []
        with patch.object(m, "_git", side_effect=OSError), patch.object(m, "_gh", side_effect=TimeoutError) as gh:
            find, _ = m._make_mg_matcher("", "o/r", "", [run], jobs, float("inf"), logs.append)
            self.assertIsNone(find(tree)[0])
            self.assertIsNone(find(tree)[0])
            gh.assert_called_once()
            jobs.assert_not_called()
            self.assertIn("TimeoutError", logs[0])

    def test_merge_group_ignores_unbound_or_malformed_listing(self) -> None:
        import ci_plan_pion_ui as m
        from unittest.mock import patch

        sha, tree = "1" * 40, "2" * 40
        for commit in (None, {"id": sha, "tree_id": "bad"}, {"id": "3" * 40, "tree_id": "4" * 40}):
            run = {"head_sha": sha, "head_commit": commit, "id": 7}
            with patch.object(m, "_git", return_value=tree.encode()) as git, patch.object(m, "_gh") as gh:
                find, _ = m._make_mg_matcher("", "o/r", "", [run], lambda _: _api_jobs(), float("inf"), self.fail)
                self.assertEqual(find(tree)[0], run)
                git.assert_called_once_with("--no-lazy-fetch", "--no-replace-objects", "rev-parse", "--verify", f"{sha}^{{tree}}")
                gh.assert_not_called()

    def test_a_whole_green_run_is_evidence_for_every_group(self) -> None:
        self.assertEqual(group_evidence(_api_jobs()), {k: None for k in ALL_KEYS})

    def test_evidence_needs_every_job_matrix_entry_and_gated_step(self) -> None:
        ev = group_evidence(_api_jobs(lambda n: "failure" if n == "pion-app-ui-motion (2/2)" else "success"))
        self.assertIsNotNone(ev["ui_suites"])
        self.assertIsNone(ev["host"])
        for c in ("cancelled", "skipped", "timed_out", None):
            ev = group_evidence(_api_jobs(lambda n: c if n == "pion-app-host-windows-arm64" else "success"))
            self.assertIsNotNone(ev["host_win"], c)
        # (a matrix entry missing, two jobs of one name, a job of no steps or no status)
        self.assertIsNotNone(group_evidence([a for a in _api_jobs() if a["name"] != "pion-app-ui-motion (2/2)"])["ui_suites"])
        api = _api_jobs()
        api.append(dict(next(a for a in api if a["name"] == "pion-client-core-test")))
        self.assertIsNotNone(group_evidence(api)["client_core_test"])
        for drop in ("steps", "status", "conclusion"):
            api = _api_jobs()
            del next(a for a in api if a["name"] == "pion-ui-check")[drop]
            self.assertIsNotNone(group_evidence(api)["ui_check"], drop)
        # (a step that failed under continue-on-error leaves its job green; one of no conclusion is no pass)
        for c in ("failure", None, "cancelled"):
            api = _api_jobs()
            next(a for a in api if a["name"] == "pion-ui-check")["steps"].append({"name": "Upload", "conclusion": c})
            self.assertIsNotNone(group_evidence(api)["ui_check"], c)

    def test_realsize_and_fullstack_are_each_their_own_groups_evidence(self) -> None:
        # (pion-app-realsize runs for ui_suites alone, pion-app-fullstack for fullstack alone: no job two groups share)
        for name, bad, good in (("pion-app-realsize", "ui_suites", "fullstack"),
                                ("pion-app-fullstack", "fullstack", "ui_suites")):
            for c in ("failure", "skipped", "cancelled"):
                ev = group_evidence(_api_jobs(lambda n: c if n == name else "success"))
                self.assertIsNotNone(ev[bad], (name, c))
                self.assertIsNone(ev[good], (name, c))
        self.assertEqual(GROUP_RUNS["fullstack"], {"pion-app-fullstack": ()})
        self.assertEqual(GROUP_RUNS["ui_suites"]["pion-app-realsize"], ())
        self.assertNotIn("pion-app-replay-motion", GROUP_RUNS["ui_suites"])
        self.assertEqual(
            [job_of(r) for g, runs in GROUP_RUNS.items() for r, steps in runs.items() if steps], [],
            "no group gates steps of a job another group runs",
        )

    def test_sfapp_smoke_and_rules_sched_are_each_their_own_groups_evidence(self) -> None:
        # (pion-app-sfapp-smoke runs for ui_smoke alone, pion-rules-sched for rules_sched alone,
        # pion-client-core-test for client_core_test alone)
        for name, bad, good in (("pion-app-sfapp-smoke", "ui_smoke", "client_core_test"),
                                ("pion-rules-sched", "rules_sched", "client_core_test"),
                                ("pion-client-core-test", "client_core_test", "rules_sched")):
            for c in ("failure", "skipped", "cancelled"):
                ev = group_evidence(_api_jobs(lambda n: c if n == name else "success"))
                self.assertIsNotNone(ev[bad], (name, c))
                self.assertIsNone(ev[good], (name, c))
        self.assertEqual(GROUP_RUNS["ui_smoke"], {"pion-app-sfapp-smoke": ()})
        self.assertEqual(GROUP_RUNS["client_core_test"], {"pion-client-core-test": ()})
        self.assertEqual(GROUP_RUNS["rules_sched"], {"pion-rules-sched": ()})

    def test_plan_main(self) -> None:
        ok = {k: None for k in ALL_KEYS}
        out, _ = plan_main([], self.sparse, ok)
        self.assertEqual(out, {k: False for k in ALL_KEYS})
        out, _ = plan_main(["client/i18n/present.ts"], self.sparse, ok)
        self.assertEqual({k for k, v in out.items() if v}, {"client_core_test", "client_core_contract"})
        # (a group the baseline did not show passing runs, whatever changed; one it says nothing of too)
        out, why = plan_main(["client/i18n/present.ts"], self.sparse, dict(ok, host_win="pion-app-host-windows: failure"))
        self.assertTrue(out["host_win"])
        self.assertIn("not shown passing", why["host_win"])
        out, _ = plan_main([], self.sparse, {k: None for k in ALL_KEYS if k != "fullstack"})
        self.assertEqual({k for k, v in out.items() if v}, {"fullstack"})
        for p in (".github/workflows/pion-ui.yml", "pion/app/TOOLCHAIN"):
            self.assertEqual(plan_main([p], self.sparse, ok)[0], {k: True for k in ALL_KEYS}, p)
        # (root package.json and pnpm-lock.yaml feed client_core_contract on main and web_build's cold-start-web.mjs)
        for p in ("package.json", "pnpm-lock.yaml"):
            out, _ = plan_main([p], self.sparse, ok)
            self.assertEqual({k for k, v in out.items() if v}, {"client_core_contract", "web_build"}, p)
        # (what no rule maps runs the jobs whose checkout holds it: cone-mode jobs hold root files, while non-cone
        # host_win omits arbitrary root files)
        out, why = plan_main(["unmapped-root-sentinel.txt"], self.sparse, ok)
        self.assertEqual({k for k, v in out.items() if v}, set(ALL_KEYS) - {"host_win"})
        # (every pion-ui.yml job includes scripts/ directly or through cone mode, so an unmapped scripts/* file fails open to all groups)
        out, _ = plan_main(["scripts/unmapped-sentinel.sh"], self.sparse, ok)
        self.assertEqual({k for k, v in out.items() if v}, set(ALL_KEYS))
        out, _ = plan_main(["docs/development.md", "station/src/sessions/hub.ts", "station/src/main.ts"], self.sparse, ok)
        self.assertEqual(out, {k: False for k in ALL_KEYS})
        # (a file beside a directory a sparse checkout names on the way down is in it: e.g. client/*)
        out, _ = plan_main(["client/unmapped-sentinel.ts"], self.sparse, ok)
        self.assertEqual({k for k, v in out.items() if v}, {"ui_check", "client_core_test", "client_core_contract"})
        # (a job no sparse checkout is read for holds every file)
        out, _ = plan_main(["docs/development.md"], {k: v for k, v in self.sparse.items() if k != "pion-app-host-build"}, ok)
        self.assertEqual({k for k, v in out.items() if v}, {"host"})
        # (a name is never stripped: one ending in a space is another file, here unmapped at the root)
        out, why = plan_main(["pion/app/TOOLCHAIN ", " x"], self.sparse, ok)
        self.assertEqual(out, {k: True for k in ALL_KEYS})
        self.assertIn("pion/app/TOOLCHAIN ", why["ui_check"])
        self.assertIn("' x'", why["client_core_test"])
        # (non-cone exclusions on host_win hide *_test.pion, e2e/, screens/, android/, ios/, client-core/test/)
        self.assertFalse(visible("pion/app/packages/sfapp/src/foo_test.pion", self.sparse["pion-app-host-windows"]))
        self.assertTrue(visible("pion/app/packages/sfapp/src/foo.pion", self.sparse["pion-app-host-windows"]))
        self.assertTrue(visible("pion/app/packages/stillfail_host/native/stillfail_reports_win_test.c", self.sparse["pion-app-host-windows-arm64"]))
        self.assertFalse(visible("pion/app/e2e/traces/foo.trace", self.sparse["pion-app-host-windows"]))
        # (visible() edge cases: trailing slash, anchored globs, and last-match-wins re-inclusion)
        self.assertTrue(visible("pion/app/foo.pion", ["/pion/app/"]))
        self.assertFalse(visible("pion/app_extra/foo.pion", ["/pion/app/"]))
        self.assertTrue(visible("foo.txt", ["/*.txt"]))
        self.assertFalse(visible("dir/foo.txt", ["/*.txt"]))
        self.assertTrue(visible("dir/foo.txt", ["/**/*.txt"]))
        self.assertTrue(visible("pion/app/src/a.pion", ["/pion/*/src/*.pion"]))
        self.assertFalse(visible("pion/a/b/src/a.pion", ["/pion/*/src/*.pion"]))
        self.assertTrue(
            visible(
                "pion/updater/packages/up/src/foo_test.pion",
                ["/pion/updater/", "!*_test.pion", "/pion/updater/packages/**"],
            )
        )
        self.assertFalse(
            visible(
                "pion/updater/other/foo_test.pion",
                ["/pion/updater/", "!*_test.pion", "/pion/updater/packages/**"],
            )
        )

    def test_plan_main_ignores_unreferenced_docs_workflows_and_github_scripts(self) -> None:
        ok = {k: None for k in ALL_KEYS}
        for p in (
            ".github/AGENTS.md",
            ".github/CLAUDE.md",
            "AGENTS.md",
            "CLAUDE.md",
            "README.md",
            ".github/workflows/pion-station-main.yml",
            ".github/workflows/pipeline.yml",
            ".github/deploy.sh",
            ".github/dependabot.yml",
            ".github/mac_signing.py",
        ):
            out, _ = plan_main([p], self.sparse, ok)
            self.assertEqual(out, {k: False for k in ALL_KEYS}, msg=p)

        self.assertEqual(plan_main([".github/workflows/pion-ui.yml"], self.sparse, ok)[0], {k: True for k in ALL_KEYS})
        self.assertEqual(
            {k for k, v in plan_main([".github/ensure-win-unzip.sh"], self.sparse, ok)[0].items() if v},
            {"host_win"},
        )
        self.assertEqual(
            {k for k, v in plan_main([".github/win-warm.py"], self.sparse, ok)[0].items() if v},
            {"ui_check", "host_win"},
        )
        self.assertEqual(
            {k for k, v in plan_main([".github/test_win_warm.py"], self.sparse, ok)[0].items() if v},
            {"ui_check"},
        )
        # Unknown new .github/* files must continue to fail open.
        self.assertEqual(plan_main([".github/foo.sh"], self.sparse, ok)[0], {k: True for k in ALL_KEYS})

    def test_plan_main_ignores_unreferenced_root_scripts_and_maps_delta(self) -> None:
        import ci_plan_pion_ui as m
        ok = {k: None for k in ALL_KEYS}
        for p in (
            "scripts/front-generation.json",
            "scripts/plan.sh",
            "scripts/release.sh",
            "scripts/check.sh",
            "scripts/mq-cancel-stale.py",
            "scripts/git-history.sh",
            "scripts/build-ui-pack-seed.sh",
            # (makes web/public/sw.js, which no pion-ui.yml job reads)
            "scripts/build-sw.mjs",
        ):
            self.assertIn(p, m._MAIN_IGNORED_SCRIPT_FILES)
            out, _ = plan_main([p], self.sparse, ok)
            self.assertEqual(out, {k: False for k in ALL_KEYS}, msg=p)

        # scripts/delta.ts is invoked dynamically by station/src/updates/release.ts.
        self.assertEqual(
            {k for k, v in plan_main(["scripts/delta.ts"], self.sparse, ok)[0].items() if v},
            {"client_core_contract"},
        )
        # Active scripts and ALL_TRIGGER_EXACT must never overlap with _MAIN_IGNORED_SCRIPT_FILES.
        main_input_exact = {x for inputs, _ in MAIN_INPUTS for x in inputs if not x.endswith("/")}
        self.assertEqual(m._MAIN_IGNORED_SCRIPT_FILES & main_input_exact, set())
        self.assertEqual(m._MAIN_IGNORED_SCRIPT_FILES & m.ALL_TRIGGER_EXACT, set())
        # Unknown new scripts/* files must continue to fail open on jobs that check out scripts/.
        out, _ = plan_main(["scripts/brand-new-helper.sh"], self.sparse, ok)
        self.assertEqual(
            {k for k, v in out.items() if v},
            set(ALL_KEYS),
        )

    def test_main_root_checks_only_skip_with_evidence(self) -> None:
        ok = {k: None for k in ALL_KEYS}
        for path in (
            "scripts/check-listeners.ts",
            "scripts/lex.ts",
            "scripts/reader-skips.ts",
            "scripts/test-sleeps.allow.json",
            "scripts/test-sleeps.ts",
            "scripts/timers.ts",
            "scripts/windows-checks.ts",
        ):
            self.assertEqual(plan_main([path], self.sparse, ok)[0], {k: False for k in ALL_KEYS}, path)
            self.assertEqual(plan_main([path], self.sparse, {})[0], {k: True for k in ALL_KEYS}, path)
            out, _ = plan_main([path, "pion/sched/packages/x/src/a.pion"], self.sparse, ok)
            self.assertEqual({k for k, v in out.items() if v}, {"rules_sched"}, path)

        paths = ["scripts/windows-checks.ts", "scripts/native.ts"]
        out, _ = plan_main(paths, self.sparse, ok)
        self.assertEqual({k for k, v in out.items() if v},
                         {"ui_check", "host", "host_win", "client_core_test", "client_core_contract", "web_build"})
        for event, expected in (("pull_request", {"client_core_contract"}),
                                ("merge_group", {"client_core_contract", "web_build"})):
            out = plan_paths(paths, event=event)
            self.assertEqual({k for k, v in out.items() if v}, expected, event)

        for path in ("scripts/unknown-helper.ts", "scripts/git-sparse-expand.sh"):
            self.assertEqual(plan_main([path], self.sparse, ok)[0], {k: True for k in ALL_KEYS}, path)

    def test_plan_main_github_actions_ignored_and_fail_open_anti_drift(self) -> None:
        import ci_plan_pion_ui as m
        ok = {k: None for k in ALL_KEYS}
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            wf_text = fh.read()
        used_actions = sorted(set(re.findall(r"uses:\s*\./\.github/actions/([A-Za-z0-9_.-]+)", wf_text)))
        self.assertEqual(used_actions, ["apt", "ensure-sqlite-dev", "linux-linker", "node"])
        ignored_prefixes = set(m._MAIN_IGNORED_ACTION_PREFIXES)
        for name in used_actions:
            prefix = f".github/actions/{name}/"
            self.assertNotIn(prefix, ignored_prefixes, f"used action {name} must not be ignored")
            out, _ = plan_main([f"{prefix}action.yml"], self.sparse, ok)
            self.assertTrue(any(out.values()), f"used action {name} must trigger >=1 group on main")

        actions_dir = os.path.join(REPO_ROOT, ".github", "actions")
        existing_actions = sorted(
            name for name in os.listdir(actions_dir) if os.path.isdir(os.path.join(actions_dir, name))
        )
        self.assertGreaterEqual(len(existing_actions), len(used_actions))
        for name in existing_actions:
            prefix = f".github/actions/{name}/"
            action_file = f"{prefix}action.yml"
            out, _ = plan_main([action_file], self.sparse, ok)
            if name in used_actions:
                self.assertTrue(any(out.values()), f"used action {name} must map to >=1 group")
            else:
                self.assertIn(prefix, ignored_prefixes, f"unused action {name} must be listed in _MAIN_IGNORED_ACTION_PREFIXES")
                self.assertEqual(out, {k: False for k in ALL_KEYS}, f"unused action {name} must be ignored on main")

        self.assertEqual(
            plan_main([".github/actions/natives/action.yml"], self.sparse, ok)[0],
            {k: False for k in ALL_KEYS},
        )
        unknown_out, _ = plan_main([".github/actions/unknown-future-action/action.yml"], self.sparse, ok)
        self.assertTrue(any(unknown_out.values()), f"unknown future action must still fail open: {unknown_out}")

    def test_plan_main_contract_consumers_ignored_paths_and_unknown_failopen(self) -> None:
        import ci_plan_pion_ui as m

        # Every real pion-client-core-contract consumer maps to client_core_contract on main.
        for p in (
            "station/test/fixtures/vault-vectors.json",
            "pion/station-host/host_sessions/src/runtime_compat.pion",
            "pion/station-host/host_sessions/src/plugins_door.pion",
            "pion/station-host/host_sessions/src/plugin_chats.pion",
            "pion/station-host/host_sessions/src/move_member.pion",
            "pion/station-host/host_sessions/src/member_reads.pion",
            "pion/station-host/host_sessions/src/git_identities.pion",
            "pion/station-host/host_sessions/src/switch_station.pion",
            "pion/station-host/host_sessions/src/scheduling_door.pion",
            "pion/station-host/host_plugins/src/install.pion",
            "pion/station-host/host_plugins/src/asks.pion",
            "cloud/src/x.ts",
            "web/public/avatars/x.png",
        ):
            self.assertTrue(plan_paths([p], main=True)["client_core_contract"], msg=p)
        self.assertTrue(plan_paths(["bin/stillfail.ps1"], main=True)["ui_check"])
        for p in ("web/public/avatars/x.png",):
            self.assertEqual(plan_paths([p]), {k: (k == "client_core_contract") for k in ALL_KEYS}, msg=p)

        # Every exact ignored path, representative ignored prefix path, and scripts/pion-base-words.json maps to {}.
        prefix_samples = {
            "station/test/": "station/test/accept.test.ts",
            "pion/station-host/": "pion/station-host/host_plugins/src/api_gate.pion",
            "station/src/": "station/src/agents/acp.ts",
            "web/": "web/public/_headers",
            "cloud/": "cloud/Dockerfile",
        }
        self.assertEqual(set(prefix_samples), set(m._MAIN_IGNORED_PREFIXES))
        for p in sorted(m._MAIN_IGNORED_EXACT) + list(prefix_samples.values()) + ["scripts/pion-base-words.json"]:
            self.assertEqual(m._input_changes([p], self.sparse), {}, msg=p)

        # Unknown future files must continue to fail open.
        for p in (
            "UNKNOWN_ROOT.txt",
            ".github/UNKNOWN.sh",
            "scripts/unknown-helper.mjs",
            ".github/actions/unknown-action/action.yml",
        ):
            why = m._input_changes([p], self.sparse)
            self.assertTrue(why, f"unknown path {p} must fail open")
            self.assertTrue(
                all("which no rule maps" in reason for reason in why.values()),
                f"unknown path {p} should report fail-open reason: {why}",
            )

    def test_choose_baseline_passes_over_only_runs_cancelled_before_any_job_began(self) -> None:
        def run(i, n, **kw):
            r = {"id": i, "run_number": n, "event": "push", "head_branch": "main", "status": "completed",
                 "conclusion": "success", "path": ".github/workflows/pion-ui.yml", "head_sha": "a" * 40,
                 "run_attempt": 1, "head_repository": {"full_name": "o/r"}}
            r.update(kw)
            return r
        runs = [
            run(9, 9),  # (this run)
            run(10, 10),  # (a newer one)
            run(8, 8, conclusion="cancelled"),  # (cancelled while it waited)
            run(7, 7, head_repository={"full_name": "fork/r"}),
            run(6, 6, head_branch="feat"),
            run(5, 5, path=".github/workflows/other.yml"),
            run(3, 3, conclusion="failure"),  # (failed as it began: no job has steps, yet it is the baseline)
        ]
        asked = []

        def jobs_of(i):
            asked.append(i)
            return [{"name": "x", "steps": []}]
        base, _, passed, prior = choose_baseline(runs, jobs_of, "o/r", 9, 9)
        self.assertEqual(base["id"], 3)
        self.assertIsNone(prior)
        self.assertEqual(asked, [8, 3])
        self.assertEqual(len(passed), 1)
        self.assertIsNotNone(group_evidence([])["ui_check"])
        # (a cancelled run whose jobs began is the baseline)
        base, _, _, _ = choose_baseline([run(8, 8, conclusion="cancelled")], lambda i: [{"name": "x", "started_at": "t", "steps": [{}]}], "o/r", 9, 9)
        self.assertEqual(base["id"], 8)
        base, _, _, _ = choose_baseline([run(8, 8, conclusion="cancelled")], lambda i: [], "o/r", 9, 9)
        self.assertIsNone(base)
        # (a newer run the listing says too little of never lets an older green one stand: it raises, and all run)
        for field in ("head_repository", "event", "head_branch", "path", "status", "conclusion", "head_sha", "run_number"):
            with self.assertRaises(ValueError, msg=field):
                choose_baseline([run(8, 8, **{field: None}), run(4, 4)], lambda i: [{"name": "x", "steps": [{}]}], "o/r", 9, 9)
        with self.assertRaises(ValueError):
            choose_baseline([run(8, 8, status="in_progress"), run(4, 4)], lambda i: [], "o/r", 9, 9)

    def test_a_group_skipped_last_run_is_run_this_one(self) -> None:
        # Without evidence from the preceding push, a skip alone proves nothing.
        ok = {k: None for k in ALL_KEYS}
        out1, _ = plan_main(["client/i18n/present.ts"], self.sparse, ok)
        # (the groups not planned skipped whole)
        api = _history_jobs(*[g for g in ALL_KEYS if not out1[g]])
        out2, _ = plan_main([], self.sparse, group_evidence(api))
        self.assertEqual({k for k, v in out2.items() if v}, {k for k, v in out1.items() if not v})


class ClientCoreCasSeedTest(unittest.TestCase):
    def test_every_directory_the_client_core_cas_is_keyed_by_seeds_main(self) -> None:
        # (a directory added to the CAS key and not here would leave main's CAS cold behind every merged PR again)
        import ci_plan_pion_ui as m
        with open(WORKFLOW_PATH, encoding="utf-8") as f:
            text = f.read()
        blocks = _job_blocks(text)
        core_test_block = blocks["pion-client-core-test"]
        core_test_m = re.search(
            r'src_hash="\$\(python3 pion/app/scripts/ci_src_hash\.py\s+(.*?)\)"',
            core_test_block,
            re.DOTALL,
        )
        self.assertIsNotNone(core_test_m, "pion-client-core-test must compute src_hash via ci_src_hash.py")
        test_specs = re.findall(r"HEAD:(pion/[\w/-]+)", re.sub(r"\\\s*\n", " ", core_test_m.group(1)))
        self.assertTrue(test_specs, core_test_m.group(1))
        test_pos = [f"{p}/**" for p in test_specs]
        contract_block = blocks["pion-client-core-contract"]
        contract_m = re.search(
            r'src_hash="\$\(python3 pion/app/scripts/ci_src_hash\.py\s+(.*?)\)"',
            contract_block,
            re.DOTALL,
        )
        self.assertIsNotNone(contract_m, "pion-client-core-contract must compute src_hash via ci_src_hash.py")
        contract_raw = re.sub(r"\\\s*\n", " ", contract_m.group(1))
        self.assertIn("--exclude-wbtests", contract_raw.split())
        contract_specs = re.findall(r"HEAD:(pion/[\w/-]+)", contract_raw)
        contract_pos = [f"{p}/**" for p in contract_specs]
        self.assertNotIn("client_core_contract", m.SCHEDULE_CACHE_RUNS)
        self.assertEqual(m.MAIN_CACHE_SEED_INPUTS["client_core_contract"], m.MAIN_CACHE_SEED_INPUTS["client_core_test"])
        self.assertEqual(m.MAIN_SOFT_CACHE_SEED_INPUTS["client_core_contract"], m.MAIN_SOFT_CACHE_SEED_INPUTS["client_core_test"])
        hard_seeds = m.MAIN_CACHE_SEED_INPUTS["client_core_test"]
        foundational_seeds = m.MAIN_FOUNDATIONAL_CACHE_SEED_INPUTS["client_core_test"]
        soft_seeds = m.MAIN_SOFT_CACHE_SEED_INPUTS["client_core_test"]
        for g in test_pos:
            self.assertIn(g[:-2], soft_seeds, f"{g} keys the client-core CAS but does not soft-seed main's")
        for g in contract_pos:
            self.assertTrue(g.endswith("/**"), g)
            self.assertIn(g[:-2], soft_seeds, f"{g} keys the client-core CAS but does not soft-seed main's")
        self.assertEqual(set(test_pos), set(contract_pos))
        cas_key_step = re.search(
            r"- name: Key the client-core CAS by its sources and pionc\n(?:.*\n){0,8}?.*inputs=\"\$\{\{ steps\.pin\.outputs\.src_hash \}\}\"",
            contract_block,
        )
        self.assertIsNotNone(cas_key_step, "pion-client-core-contract cas-key must consume steps.pin.outputs.src_hash")
        self.assertNotIn("hashFiles(", re.search(r"- name: Key the client-core CAS by its sources and pionc\n[\s\S]*?(?=\n      - name: )", contract_block).group(0))
        expected_hard = frozenset({
            "pion/app/TOOLCHAIN",
            "pion/app/TOOLCHAIN_SEED",
            "pion/client-core/pion.lock",
            "pion/base/pion.lock",
            "pion/rules/pion.lock",
            "pion/plugin_sdk/pion.lock",
            "pion/plugin_registry/pion.lock",
            "pion/station/pion.lock",
        })
        self.assertEqual(hard_seeds, expected_hard)
        self.assertNotIn("pion/client-core/packages/views/", hard_seeds)
        self.assertNotIn("pion/client-core/packages/views/", foundational_seeds)
        self.assertIn("pion/client-core", m._ALL_CACHE_SEED_PATHS)
        self.assertIn("pion/base/packages/mesh", m._ALL_CACHE_SEED_PATHS)
        self.assertIn("pion/client-core/packages/store", m._ALL_CACHE_SEED_PATHS)
        self.assertTrue(m._cache_seed_matches("pion/base/packages/sql/src/a.pion", "pion/base/"))
        self.assertTrue(m._cache_seed_matches("pion/client-core/packages/store/src/chat_find.pion", "pion/client-core/"))
        self.assertFalse(m._cache_seed_matches("pion/client-core/packages/store/AGENTS.md", "pion/client-core/"))
        self.assertFalse(m._cache_seed_matches("pion/baseline/a.pion", "pion/base/"))
        self.assertFalse(m._cache_seed_matches("pion/app/TOOLCHAIN_SEED", "pion/app/TOOLCHAIN"))

    def test_client_core_pion_base_dependencies_covered_by_foundational_seeds(self) -> None:
        # Structural closure guard: every `pion/base/packages/<pkg>` transitively referenced by
        # `pion/client-core/**/pion.toml` must be covered by MAIN_FOUNDATIONAL_CACHE_SEED_INPUTS.
        import ci_plan_pion_ui as m

        def path_deps(toml_path: str) -> list[str]:
            out: list[str] = []
            with open(toml_path, encoding="utf-8") as fh:
                for line in fh:
                    match = re.search(r'path\s*=\s*"([^"]+)"', line)
                    if match:
                        target = os.path.normpath(os.path.join(os.path.dirname(toml_path), match.group(1)))
                        out.append(os.path.relpath(target, REPO_ROOT).replace(os.sep, "/"))
            return out

        queue: list[str] = []
        seen_tomls: set[str] = set()
        cc_root = os.path.join(REPO_ROOT, "pion", "client-core")
        for dirpath, _dirnames, filenames in os.walk(cc_root):
            if "pion.toml" in filenames:
                t = os.path.join(dirpath, "pion.toml")
                seen_tomls.add(t)
                queue.extend(path_deps(t))

        base_pkgs: set[str] = set()
        visited_dirs: set[str] = set()
        while queue:
            rel = queue.pop(0)
            if rel in visited_dirs:
                continue
            visited_dirs.add(rel)
            if rel.startswith("pion/base/packages/"):
                pkg = rel.split("/", 4)[3]
                base_pkgs.add(f"pion/base/packages/{pkg}/")
            toml = os.path.join(REPO_ROOT, rel, "pion.toml")
            if os.path.isfile(toml) and toml not in seen_tomls:
                seen_tomls.add(toml)
                queue.extend(path_deps(toml))

        self.assertTrue(base_pkgs, "expected pion/client-core to depend on pion/base packages")
        foundational = m.MAIN_FOUNDATIONAL_CACHE_SEED_INPUTS["client_core_test"]
        missing = sorted(p for p in base_pkgs if p not in foundational)
        self.assertEqual(missing, [], f"pion/base deps missing from MAIN_FOUNDATIONAL_CACHE_SEED_INPUTS: {missing}")


class WorkflowConditionsTest(unittest.TestCase):
    """Who plans what: a branch and a PR as before, a push to main against its last run, a dispatch or a call all."""

    def setUp(self) -> None:
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            self.blocks = _job_blocks(fh.read())

    def test_plan_runs_for_branches_prs_and_main_pushes_alone(self) -> None:
        cond = re.search(r"^    if: (.+)$", self.blocks["plan"], re.M).group(1)
        self.assertEqual(cond, (
            "(github.event_name == 'push' && github.ref != 'refs/heads/main') || (github.event_name == 'pull_request' "
            "&& github.event.pull_request.head.repo.full_name == github.repository && !github.event.pull_request.draft) "
            "|| (github.workflow == 'pion-ui' && (github.event_name == 'merge_group' || github.event_name == 'schedule' "
            "|| (github.event_name == 'push' && github.ref == 'refs/heads/main' && vars.PION_UI_MAIN_PLAN != 'off')))"
        ))
        self.assertRegex(self.blocks["plan"], r"permissions:\n      actions: read\n      contents: read\n")

    def test_pion_ui_gate_covers_all_jobs_and_skips_workflow_call(self) -> None:
        gate = self.blocks["pion-ui-gate"]
        cond = re.search(r"^    if: (.+)$", gate, re.M).group(1)
        self.assertIn("github.workflow == 'pion-ui'", cond)
        self.assertIn("github.event_name == 'merge_group'", cond)
        self.assertNotIn("github.event_name == 'push'", cond)
        self.assertNotIn("refs/heads/main", cond)
        needs_items = set(re.findall(r"^      - ([a-z0-9_-]+)\s*$", gate, re.M))
        expected = set(self.blocks) - {"pion-ui-gate"}
        self.assertEqual(needs_items, expected)
        for job in sorted(expected):
            self.assertIn(f"needs.{job}.result", gate)

    def test_every_gated_job_runs_whole_where_main_could_not_plan(self) -> None:
        guard = ("(github.event_name != 'pull_request' || (github.event.pull_request.head.repo.full_name == "
                 "github.repository && !github.event.pull_request.draft))")
        fallback = ("(needs.plan.result == 'skipped' || (needs.plan.result != 'success' && github.workflow == 'pion-ui' "
                    "&& github.event_name == 'push' && github.ref == 'refs/heads/main') || (needs.plan.result == 'success' && ")
        for name, block in self.blocks.items():
            if name in ("plan", "pion-ui-gate"):
                continue
            cond = re.search(r"^    if: (.+)$", block, re.M).group(1)
            self.assertTrue(cond.startswith("${{ !cancelled() && "), name)
            if name == "pion-client-core-cold-cas":
                # (conditional merge_group cold-pin prewarm skips on warm pins and non-merge_group events)
                self.assertIn("github.event_name == 'merge_group' && needs.plan.result == 'success' && needs.plan.outputs.client_core_test == 'true' && needs.plan.outputs.cold_client_core_pin == 'true'", cond)
                continue
            if name == "pion-app-host-windows-cold-cas":
                self.assertIn("github.event_name == 'merge_group' && needs.plan.result == 'success' && needs.plan.outputs.host_win == 'true' && needs.plan.outputs.cold_win_x64_pin == 'true'", cond)
                continue
            if name == "pion-app-host-windows-arm64-cold-cas":
                self.assertIn("github.event_name == 'merge_group' && needs.plan.result == 'success' && needs.plan.outputs.host_win == 'true' && needs.plan.outputs.cold_win_arm64_pin == 'true'", cond)
                continue
            self.assertIn(guard, cond, name)
            if name == "pion-ui-cold-cas":
                # (conditional cold-pin prewarm skips on warm runs, schedule, or plan failure/skip so ui_suites fall back directly)
                self.assertIn("needs.plan.result == 'success' && needs.plan.outputs.ui_suites == 'true' && needs.plan.outputs.cold_ui_pin == 'true' && github.event_name != 'schedule'", cond)
                continue
            self.assertIn(fallback, cond, name)
            if name == "pion-ui-check":
                self.assertIn("needs: [plan, pion-ui-cold-cas]", block)
                self.assertIn("&& (needs.pion-ui-cold-cas.result == 'success' || needs.pion-ui-cold-cas.result == 'skipped')", cond)
            for line in re.findall(r"^        if: (.*needs\.plan\.outputs.*)$", block, re.M):
                self.assertTrue(line.startswith("needs.plan.result != 'success' || "), f"{name}: {line}")

    def test_pion_ui_check_reuses_cold_cas_and_keeps_save_budget_reachable(self) -> None:
        block = self.blocks["pion-ui-check"]
        self.assertIn("needs: [plan, pion-ui-cold-cas]", block)
        self.assertIn("&& (needs.pion-ui-cold-cas.result == 'success' || needs.pion-ui-cold-cas.result == 'skipped')", block)
        self.assertIn("id: cas-cache\n        if: needs.pion-ui-cold-cas.result != 'success'", block)
        unpack = block.index('tar --zstd -xf "$RUNNER_TEMP/cold-cas/pion-ui-cold-cas.tar.zst" -C "$HOME/.cache/pion"')
        marker = block.index(': > "$RUNNER_TEMP/pion-ui-cas-start"')
        self.assertLess(unpack, marker)
        budget = block.split("id: save-budget", 1)[1].split("      - name: ", 1)[0]
        self.assertIn("(steps.cas-cache.outcome == 'success' || needs.pion-ui-cold-cas.result == 'success')", budget)
        self.assertIn("COLD_CAS_PREWARMED: ${{ needs.pion-ui-cold-cas.result == 'success' }}", budget)
        self.assertIn('if [ "${COLD_CAS_PREWARMED:-}" != "true" ] && [ -z "$(find', budget)
        # When ui_check is enabled without ui_suites, pion-ui-cold-cas skips and pion-ui-check still runs.
        plan_res = plan_paths(["shared/ops.ts"], event="pull_request")
        self.assertTrue(plan_res["ui_check"])
        self.assertFalse(plan_res["ui_suites"])
        # Bumping pion/app/TOOLCHAIN enables ui_suites so pion-ui-cold-cas runs for pion-ui-check.
        tc_res = plan_paths(["pion/app/TOOLCHAIN"], event="merge_group")
        self.assertTrue(tc_res["ui_check"])
        self.assertTrue(tc_res["ui_suites"])

    def test_rules_sched_legacy_compat_in_workflow(self) -> None:
        plan_block = self.blocks["plan"]
        self.assertIn("rules_sched: ${{ steps.plan.outputs.rules_sched }}", plan_block)
        self.assertIn("rules_sched", plan_block.split("emit_all()", 1)[1].split("validate_plan()", 1)[0])
        rules_cond = re.search(r"^    if: (.+)$", self.blocks["pion-rules-sched"], re.M).group(1)
        self.assertIn(
            "(needs.plan.result == 'success' && (needs.plan.outputs.rules_sched == 'true' "
            "|| (needs.plan.outputs.rules_sched == '' && needs.plan.outputs.client_core_test == 'true')))",
            rules_cond,
        )

    def test_the_called_workflows_caller_gives_the_plan_its_permissions(self) -> None:
        with open(os.path.join(REPO_ROOT, ".github/workflows/testflight.yml"), encoding="utf-8") as fh:
            text = fh.read()
        m = re.search(r"permissions: \{([^}]*)\}\n    uses: \./\.github/workflows/pion-ui\.yml", text)
        self.assertIsNotNone(m)
        self.assertIn("actions: read", m.group(1))


def _history_jobs(*skipped: str) -> list[dict]:
    """GitHub reports one placeholder for a skipped matrix and separate steps for a shared job."""
    jobs = [{"name": "plan", "status": "completed", "conclusion": "success",
             "steps": [{"name": PLAN_STEP, "conclusion": "success"}]}]
    for j in _api_jobs():
        name = j["name"]
        owners = {g for g in ALL_KEYS if name in GROUP_RUNS[g]}
        if owners.issubset(skipped):
            if not any(a["name"] == job_of(name) for a in jobs):
                jobs.append(dict(j, name=job_of(name), steps=[], conclusion="skipped"))
        else:
            for g in owners.intersection(skipped):
                for step in j["steps"]:
                    if step["name"] in GROUP_RUNS[g][name]:
                        step["conclusion"] = "skipped"
            jobs.append(j)
    for j in jobs:
        j["run_attempt"] = 1
    return jobs


class MainPushTest(unittest.TestCase):
    """`--main` over a real git history and a made-up API."""

    _git = ("git", "-c", "gc.auto=0", "-c", "maintenance.auto=false")
    _base_tmp: str = ""
    _base_shas: list[str] = []

    @classmethod
    def setUpClass(cls) -> None:
        cls._base_tmp = tempfile.mkdtemp(prefix="pion-ui-main-base-")
        try:
            subprocess.check_output([*cls._git, "init", "-q"], cwd=cls._base_tmp)
            subprocess.check_output([*cls._git, "config", "user.email", "test@example.com"], cwd=cls._base_tmp)
            subprocess.check_output([*cls._git, "config", "user.name", "Test"], cwd=cls._base_tmp)
            os.makedirs(os.path.join(cls._base_tmp, ".github", "workflows"))
            shutil.copyfile(WORKFLOW_PATH, os.path.join(cls._base_tmp, ".github/workflows/pion-ui.yml"))
            subprocess.check_output([*cls._git, "add", "--", ".github/workflows/pion-ui.yml"], cwd=cls._base_tmp)
            cls._base_shas = [
                cls._commit_in(cls._base_tmp, p)
                for p in ("a.txt", "client/i18n/present.ts", "pion/ui/packages/sf/src/b.pion")
            ]
        except Exception:
            shutil.rmtree(cls._base_tmp, ignore_errors=True)
            cls._base_tmp = ""
            raise

    @classmethod
    def tearDownClass(cls) -> None:
        if cls._base_tmp:
            shutil.rmtree(cls._base_tmp, ignore_errors=True)
            cls._base_tmp = ""

    @classmethod
    def _head_sha(cls, repo: str) -> str:
        with open(os.path.join(repo, ".git", "HEAD"), encoding="utf-8") as fh:
            head = fh.read().strip()
        if head.startswith("ref: "):
            ref_path = os.path.join(repo, ".git", head[5:])
            if os.path.isfile(ref_path):
                with open(ref_path, encoding="utf-8") as rfh:
                    return rfh.read().strip()
        elif len(head) == 40:
            return head
        return subprocess.check_output([*cls._git, "rev-parse", "HEAD"], cwd=repo).decode().strip()

    @classmethod
    def _read_loose_obj(cls, repo: str, sha: str) -> tuple[str, bytes] | None:
        if not re.fullmatch(r"[0-9a-f]{40}", sha):
            return None
        path = os.path.join(repo, ".git", "objects", sha[:2], sha[2:])
        if not os.path.isfile(path):
            return None
        import zlib
        with open(path, "rb") as fh:
            raw = zlib.decompress(fh.read())
        head, body = raw.split(b"\0", 1)
        kind, _size = head.decode("ascii").split(" ", 1)
        return kind, body

    @classmethod
    def _write_loose_obj(cls, repo: str, kind: str, payload: bytes) -> str:
        import hashlib, zlib
        raw = f"{kind} {len(payload)}\0".encode("ascii") + payload
        sha = hashlib.sha1(raw).hexdigest()
        obj_dir = os.path.join(repo, ".git", "objects", sha[:2])
        path = os.path.join(obj_dir, sha[2:])
        if not os.path.exists(path):
            os.makedirs(obj_dir, exist_ok=True)
            with open(path, "wb") as fh:
                fh.write(zlib.compress(raw, 0))
        return sha

    @classmethod
    def _tree_of_commit(cls, repo: str, sha: str) -> str | None:
        obj = cls._read_loose_obj(repo, sha)
        if not obj or obj[0] != "commit":
            return None
        first = obj[1].split(b"\n", 1)[0]
        if not first.startswith(b"tree "):
            return None
        tree_sha = first[5:].decode("ascii")
        return tree_sha if re.fullmatch(r"[0-9a-f]{40}", tree_sha) else None

    @classmethod
    def _parse_tree_obj(cls, body: bytes) -> dict[bytes, tuple[bytes, bytes]]:
        entries: dict[bytes, tuple[bytes, bytes]] = {}
        i = 0
        n = len(body)
        while i < n:
            sp = body.index(b" ", i)
            nul = body.index(b"\0", sp + 1)
            mode = body[i:sp]
            name = body[sp + 1:nul]
            raw20 = body[nul + 1:nul + 21]
            entries[name] = (mode, raw20)
            i = nul + 21
        return entries

    @classmethod
    def _put_tree_path(cls, repo: str, tree_sha: str | None, parts: list[bytes], blob_raw20: bytes) -> str:
        entries: dict[bytes, tuple[bytes, bytes]] = {}
        if tree_sha is not None:
            obj = cls._read_loose_obj(repo, tree_sha)
            if not obj or obj[0] != "tree":
                raise RuntimeError(f"missing loose tree {tree_sha}")
            entries = cls._parse_tree_obj(obj[1])
        name = parts[0]
        existing = entries.get(name)
        if len(parts) == 1:
            mode = existing[0] if existing and existing[0] != b"40000" else b"100644"
            entries[name] = (mode, blob_raw20)
        else:
            child_sha = existing[1].hex() if existing and existing[0] == b"40000" else None
            new_child = cls._put_tree_path(repo, child_sha, parts[1:], blob_raw20)
            entries[name] = (b"40000", bytes.fromhex(new_child))
        ordered = sorted(entries.items(), key=lambda kv: kv[0] + (b"/" if kv[1][0] == b"40000" else b""))
        body = b"".join(mode + b" " + key + b"\0" + raw20 for key, (mode, raw20) in ordered)
        return cls._write_loose_obj(repo, "tree", body)

    @classmethod
    def _parents_of_commit(cls, repo: str, sha: str) -> tuple[str, ...] | None:
        obj = cls._read_loose_obj(repo, sha)
        if not obj or obj[0] != "commit":
            return None
        header = obj[1].split(b"\n\n", 1)[0]
        parents: list[str] = []
        for line in header.split(b"\n"):
            if line.startswith(b"parent "):
                p = line[7:].decode("ascii")
                if not re.fullmatch(r"[0-9a-f]{40}", p):
                    return None
                parents.append(p)
            elif parents:
                break
        return tuple(parents)

    @classmethod
    def _is_ancestor_loose(cls, repo: str, anc: str, desc: str, parents_cache: dict[str, tuple[str, ...]]) -> bool | None:
        if not (re.fullmatch(r"[0-9a-f]{40}", anc) and re.fullmatch(r"[0-9a-f]{40}", desc)):
            return None
        if anc not in parents_cache:
            ap = cls._parents_of_commit(repo, anc)
            if ap is None:
                return None
            parents_cache[anc] = ap
        if anc == desc:
            return True
        seen = {desc}
        stack = [desc]
        while stack:
            cur = stack.pop()
            parents = parents_cache.get(cur)
            if parents is None:
                parents = cls._parents_of_commit(repo, cur)
                if parents is None:
                    return None
                parents_cache[cur] = parents
            for p in parents:
                if p == anc:
                    return True
                if p not in seen:
                    seen.add(p)
                    stack.append(p)
        return False

    @classmethod
    def _collect_tree_paths(
        cls,
        repo: str,
        tree_sha: str,
        prefix: bytes,
        out: list[bytes],
        tree_cache: dict[str, dict[bytes, tuple[bytes, bytes]]],
    ) -> bool:
        entries = tree_cache.get(tree_sha)
        if entries is None:
            obj = cls._read_loose_obj(repo, tree_sha)
            if not obj or obj[0] != "tree":
                return False
            entries = cls._parse_tree_obj(obj[1])
            tree_cache[tree_sha] = entries
        for name, (mode, raw20) in entries.items():
            full = prefix + name
            if mode == b"40000":
                if not cls._collect_tree_paths(repo, raw20.hex(), full + b"/", out, tree_cache):
                    return False
            else:
                out.append(full)
        return True

    @classmethod
    def _diff_trees_loose(
        cls,
        repo: str,
        tree_a: str,
        tree_b: str,
        prefix: bytes,
        out: list[bytes],
        tree_cache: dict[str, dict[bytes, tuple[bytes, bytes]]],
    ) -> bool:
        if tree_a == tree_b:
            return True
        ea = tree_cache.get(tree_a)
        if ea is None:
            oa = cls._read_loose_obj(repo, tree_a)
            if not oa or oa[0] != "tree":
                return False
            ea = cls._parse_tree_obj(oa[1])
            tree_cache[tree_a] = ea
        eb = tree_cache.get(tree_b)
        if eb is None:
            ob = cls._read_loose_obj(repo, tree_b)
            if not ob or ob[0] != "tree":
                return False
            eb = cls._parse_tree_obj(ob[1])
            tree_cache[tree_b] = eb
        for name in ea.keys() | eb.keys():
            va = ea.get(name)
            vb = eb.get(name)
            if va == vb:
                continue
            full = prefix + name
            if va is None:
                if vb[0] == b"40000":
                    if not cls._collect_tree_paths(repo, vb[1].hex(), full + b"/", out, tree_cache):
                        return False
                else:
                    out.append(full)
            elif vb is None:
                if va[0] == b"40000":
                    if not cls._collect_tree_paths(repo, va[1].hex(), full + b"/", out, tree_cache):
                        return False
                else:
                    out.append(full)
            elif va[0] == b"40000" and vb[0] == b"40000":
                if not cls._diff_trees_loose(repo, va[1].hex(), vb[1].hex(), full + b"/", out, tree_cache):
                    return False
            elif va[0] == b"40000" or vb[0] == b"40000":
                return False
            else:
                out.append(full)
        return True

    @classmethod
    def _write_head_sha(cls, repo: str, sha: str) -> None:
        head_path = os.path.join(repo, ".git", "HEAD")
        with open(head_path, encoding="utf-8") as fh:
            head = fh.read().strip()
        if head.startswith("ref: "):
            ref_path = os.path.join(repo, ".git", head[5:])
            os.makedirs(os.path.dirname(ref_path), exist_ok=True)
            with open(ref_path, "w", encoding="utf-8") as rfh:
                rfh.write(sha + "\n")
        else:
            with open(head_path, "w", encoding="utf-8") as fh:
                fh.write(sha + "\n")

    @classmethod
    def _commit_in(cls, repo: str, p: str) -> str:
        os.makedirs(os.path.join(repo, os.path.dirname(p) or "."), exist_ok=True)
        with open(os.path.join(repo, p), "a", encoding="utf-8") as f:
            f.write(f"# {p}\n")
        subprocess.check_output([*cls._git, "add", "--", p], cwd=repo)
        subprocess.check_output([*cls._git, "commit", "-q", "-m", p], cwd=repo)
        return cls._head_sha(repo)

    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="pion-ui-main-")
        os.rmdir(self.tmp)
        shutil.copytree(self._base_tmp, self.tmp, ignore=shutil.ignore_patterns("*.lock"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.shas = list(self._base_shas)
        self._index_dirty = False
        self._commit_ts = 1700000000
        self._tree_cache: dict[str, str] = {}
        self._parents_cache: dict[str, tuple[str, ...]] = {}
        self._tree_entries_cache: dict[str, dict[bytes, tuple[bytes, bytes]]] = {}

        import ci_plan_pion_ui as m
        from unittest.mock import patch

        # The API is a fixture. Do not load the system CA store on each fake request.
        # Cache the read-only checkout table by workflow contents for this test.
        for replacement in (
            patch.object(m.http.client, "HTTPSConnection"),
            patch.object(m, "checkouts", functools.cache(m.checkouts)),
        ):
            replacement.start()
            self.addCleanup(replacement.stop)

        # Many scenarios vary only API responses over the same history. Reuse successful
        # git reads within one test. Only queries on fixed commits survive a new commit.
        fixed = functools.cache(m._git)
        self.read_git = functools.cache(m._git)

        def cached_tree(sha: str) -> str | None:
            t = self._tree_cache.get(sha)
            if t is None:
                t = self._tree_of_commit(self.tmp, sha)
                if t is not None:
                    self._tree_cache[sha] = t
            return t

        def no_packs_or_alt() -> bool:
            pack_dir = os.path.join(self.tmp, ".git", "objects", "pack")
            alt = os.path.join(self.tmp, ".git", "objects", "info", "alternates")
            if os.path.exists(alt):
                return False
            return not (os.path.isdir(pack_dir) and any(n.endswith(".pack") for n in os.listdir(pack_dir)))

        def resolve_ref(ref: str) -> str:
            return self._head_sha(self.tmp) if ref == "HEAD" else ref

        def read(*args):
            if args == ("rev-parse", "HEAD"):
                return (self._head_sha(self.tmp) + "\n").encode("utf-8")
            if args == ("rev-parse", "HEAD", "HEAD^{tree}"):
                h = self._head_sha(self.tmp)
                t = cached_tree(h)
                if t is not None:
                    return f"{h}\n{t}\n".encode("utf-8")
            if (
                len(args) == 2
                and args[0] == "rev-parse"
                and args[1].endswith("^{tree}")
                and re.fullmatch(r"[0-9a-f]{40}", args[1][:-7])
            ):
                t = cached_tree(args[1][:-7])
                if t is not None:
                    return (t + "\n").encode("utf-8")
            if (
                len(args) == 5
                and args[:4] == ("--no-lazy-fetch", "--no-replace-objects", "rev-parse", "--verify")
                and args[4].endswith("^{tree}")
                and re.fullmatch(r"[0-9a-f]{40}", args[4][:-7])
            ):
                t = cached_tree(args[4][:-7])
                if t is not None:
                    return (t + "\n").encode("utf-8")
                if no_packs_or_alt():
                    raise subprocess.CalledProcessError(128, ["git", *args], b"", b"Needed a single revision\n")
            if len(args) == 4 and args[:2] == ("merge-base", "--is-ancestor"):
                anc = resolve_ref(args[2])
                desc = resolve_ref(args[3])
                hit = self._is_ancestor_loose(self.tmp, anc, desc, self._parents_cache)
                if hit is True:
                    return b""
                if hit is False:
                    raise subprocess.CalledProcessError(1, ["git", *args], b"", b"")
            if len(args) == 6 and args[:4] == ("diff", "--no-renames", "--name-only", "-z"):
                ta = cached_tree(resolve_ref(args[4]))
                tb = cached_tree(resolve_ref(args[5]))
                if ta is not None and tb is not None:
                    changed: list[bytes] = []
                    if self._diff_trees_loose(self.tmp, ta, tb, b"", changed, self._tree_entries_cache):
                        if not changed:
                            return b""
                        changed.sort()
                        return b"\0".join(changed) + b"\0"
            if args[0] in ("merge-base", "diff") and all(re.fullmatch("[0-9a-f]{40}", a) for a in args[-2:]):
                return fixed(*args)
            return self.read_git(*args)

        self.addCleanup(setattr, m, "_git", m._git)
        m._git = read

    def _sync_index(self) -> None:
        if self._index_dirty:
            subprocess.check_output([*self._git, "read-tree", "HEAD"], cwd=self.tmp)
            self._index_dirty = False

    def git(self, *a) -> str:
        if a == ("rev-parse", "HEAD"):
            return self._head_sha(self.tmp)
        if a == ("rev-parse", "HEAD^{tree}"):
            t = self._tree_of_commit(self.tmp, self._head_sha(self.tmp))
            if t is not None:
                return t
        if (
            len(a) == 2
            and a[0] == "rev-parse"
            and a[1].endswith("^{tree}")
            and re.fullmatch(r"[0-9a-f]{40}", a[1][:-7])
        ):
            t = self._tree_of_commit(self.tmp, a[1][:-7])
            if t is not None:
                return t
        if a[0] in ("mv", "rm", "commit", "checkout", "reset", "revert", "status", "diff"):
            self._sync_index()
        if a[0] != "rev-parse":
            self.read_git.cache_clear()
        return subprocess.check_output([*self._git, *a], cwd=self.tmp).decode().strip()

    def commit(self, p: str) -> str:
        self.read_git.cache_clear()
        norm = p.replace("\\", "/")
        if norm.startswith("/") or ".." in norm.split("/") or "" in norm.split("/"):
            self._sync_index()
            return self._commit_in(self.tmp, p)
        parent = self._head_sha(self.tmp)
        parent_tree = self._tree_cache.get(parent) or self._tree_of_commit(self.tmp, parent)
        if parent_tree is None:
            self._sync_index()
            return self._commit_in(self.tmp, p)
        full = os.path.join(self.tmp, norm)
        os.makedirs(os.path.dirname(full) or self.tmp, exist_ok=True)
        with open(full, "a", encoding="utf-8") as f:
            f.write(f"# {p}\n")
        with open(full, "rb") as f:
            data = f.read()
        blob_sha = self._write_loose_obj(self.tmp, "blob", data)
        new_tree = self._put_tree_path(self.tmp, parent_tree, norm.encode("utf-8").split(b"/"), bytes.fromhex(blob_sha))
        ts = self._commit_ts
        self._commit_ts += 1
        commit_body = (
            f"tree {new_tree}\n"
            f"parent {parent}\n"
            f"author Test <test@example.com> {ts} +0000\n"
            f"committer Test <test@example.com> {ts} +0000\n"
            f"\n"
            f"{p}\n"
        ).encode("utf-8")
        sha = self._write_loose_obj(self.tmp, "commit", commit_body)
        self._write_head_sha(self.tmp, sha)
        self._tree_cache[sha] = new_tree
        self._index_dirty = True
        return sha

    def run_main(self, runs, jobs=None, attempt="1", sha=None, fail=None, mg_runs=None, mg_trees=None, now_epoch=None):
        import ci_plan_pion_ui as m
        jobs = _api_jobs() if jobs is None else jobs
        mg_runs = [] if mg_runs is None else mg_runs
        mg_trees = {} if mg_trees is None else mg_trees

        self.gets = []
        deadlines = set()

        def gh(api, path, token, deadline):
            deadlines.add(deadline)
            if fail:
                raise fail
            if "/git/commits/" in path:
                csha = path.rsplit("/", 1)[-1]
                self.gets.append(("commit", csha))
                tsha = mg_trees.get(csha)
                if isinstance(tsha, Exception):
                    raise tsha
                return {"tree": {"sha": tsha}} if tsha else {}
            if "event=merge_group" in path:
                if mg_runs:
                    self.gets.append("mg_listing")
                return {"workflow_runs": mg_runs}
            if "/jobs?" in path:
                rid = int(path.split("/")[-2])
                self.gets.append(rid)
                rows = jobs[rid] if isinstance(jobs, dict) else jobs
                if isinstance(rows, Exception):
                    raise rows
                if isinstance(rows, dict):
                    return rows
                return {"total_count": len(rows), "jobs": rows}
            self.gets.append("listing")
            return {"workflow_runs": runs}
        env = {"GITHUB_RUN_ATTEMPT": attempt, "GITHUB_REPOSITORY": "o/r", "GITHUB_TOKEN": "t", "GITHUB_RUN_ID": "100",
               "GITHUB_RUN_NUMBER": "100", "GITHUB_SHA": sha or self.git("rev-parse", "HEAD")}
        old_env, old_gh, old_cwd = dict(os.environ), m._gh, os.getcwd()
        logs: list[str] = []
        try:
            os.environ.update(env)
            m._gh = gh
            os.chdir(self.tmp)
            try:
                res = m.main_push(".github/workflows/pion-ui.yml", logs.append, now_epoch=now_epoch)
            except Exception as e:  # (as main() answers it)
                logs.append(repr(e))
                res = {k: True for k in ALL_KEYS}
        finally:
            os.chdir(old_cwd)
            m._gh = old_gh
            os.environ.clear()
            os.environ.update(old_env)
        self.assertLessEqual(len(deadlines), 1)
        self.build_only = {k for k in BUILD_ONLY_GROUPS if res.pop(f"{k}_build_only", False)}
        self.queue_sha = res.pop("client_core_test_queue_sha", None)
        self.assertEqual(set(res), set(ALL_KEYS))
        self.assertEqual({x.split(":")[0] for x in logs if ": build only, " in x}, self.build_only)
        return {k for k, v in res.items() if v}, logs

    def base(self, sha, **kw):
        r = {"id": 50, "run_number": 50, "event": "push", "head_branch": "main", "status": "completed",
             "conclusion": "success", "path": ".github/workflows/pion-ui.yml", "head_sha": sha, "run_attempt": 1,
             "head_repository": {"full_name": "o/r"}}
        r.update(kw)
        return r

    def planned(self, *paths):
        return {k for k, v in plan_paths(list(paths)).items() if v}

    def test_cumulative_diff_against_the_baseline(self) -> None:
        got, logs = self.run_main([self.base(self.shas[0])])
        self.assertEqual(got, self.planned("client/i18n/present.ts", "pion/ui/packages/sf/src/b.pion"), logs)
        got, logs = self.run_main([self.base(self.shas[1])])
        self.assertEqual(got, self.planned("pion/ui/packages/sf/src/b.pion"), logs)
        self.assertNotIn("client_core_test", got, logs)

    def test_rename_and_delete_are_changes_of_both_names(self) -> None:
        self.commit("cloud/src/auth.ts")
        before = self.git("rev-parse", "HEAD")
        os.makedirs(os.path.join(self.tmp, "docs"))
        self.git("mv", "cloud/src/auth.ts", "docs/auth.ts")
        self.git("commit", "-q", "-m", "rename")
        got, logs = self.run_main([self.base(before)])
        self.assertEqual(got, {"client_core_contract"}, logs)
        before = self.git("rev-parse", "HEAD")
        self.git("rm", "-q", "pion/ui/packages/sf/src/b.pion")
        self.git("commit", "-q", "-m", "delete")
        got, logs = self.run_main([self.base(before)])
        self.assertEqual(got, self.planned("pion/ui/packages/sf/src/b.pion"), logs)

    def test_whatever_it_cannot_trust_runs_all(self) -> None:
        everything = set(ALL_KEYS)
        cases = {
            "another history": dict(runs=[self.base("b" * 40)]),
            "this very commit": dict(runs=[self.base(self.shas[2])]),
            "a repeated attempt": dict(runs=[self.base(self.shas[1])], attempt="2"),
            "no attempt said": dict(runs=[self.base(self.shas[1])], attempt=""),
            "HEAD not GITHUB_SHA": dict(runs=[self.base(self.shas[1])], sha="c" * 40),
            "a baseline of two attempts": dict(runs=[self.base(self.shas[1], run_attempt=2)]),
            "a baseline of no attempt said": dict(runs=[self.base(self.shas[1], run_attempt=None)]),
            "a baseline of no repository said": dict(runs=[self.base(self.shas[1], head_repository=None)]),
            "a newer run of no repository said, an older green one": dict(runs=[
                self.base(self.shas[1], id=51, run_number=51, head_repository=None), self.base(self.shas[0])]),
            "no baseline": dict(runs=[]),
            "the API failing": dict(runs=[self.base(self.shas[1])], fail=TimeoutError("slow")),
            "a baseline whose jobs never began": dict(runs=[self.base(self.shas[1], conclusion="failure")], jobs=[]),
            "a baseline whose jobs list no steps": dict(runs=[self.base(self.shas[1])], jobs=[dict(a, steps=[]) for a in _api_jobs()]),
        }
        for name, kw in cases.items():
            got, logs = self.run_main(**kw)
            self.assertEqual(got, everything, f"{name}: {logs}")

    def pair(self, path="docs/b"):
        a = self.base(self.shas[-1], id=40, run_number=40)
        b = self.base(self.commit(path))
        self.commit("docs/c")
        return a, b

    def test_main_can_reuse_a_pass_across_up_to_sixteen_planned_skips(self) -> None:
        a, b = self.pair("pion/client-core/packages/sync/src/a.pion")
        self.commit("pion/station/packages/sessions_actors/src/actor.pion")
        skipped = _history_jobs("ui_suites")
        jobs = {40: _history_jobs(), 50: skipped}
        # PRs share the run numbers. No extra listing or jobs request per group.
        other = self.base(a["head_sha"], id=45, run_number=45)
        # (within the soft window of run 40's save, so no skip owes main's caches a refresh)
        for r in (a, b):
            r["updated_at"] = "2027-01-15T07:55:00Z"
        runs = [a, dict(other, event="pull_request"), b]
        got, logs = self.run_main(runs, jobs, now_epoch=1800000000.0)
        self.assertEqual(got, {"fullstack"}, logs)
        self.assertEqual(self.gets, ["listing", 50, 40])
        for group in ("ui_suites",):
            self.assertIn(f"{group}: skip (passed in run 40, skipped as planned in run 50", "\n".join(logs))
        # Up to 16 consecutive clean planned skips still reuse run 40's pass; a 17th skip stops at depth 16 and runs.
        chain_runs = [b, a]
        chain_jobs = dict(jobs)
        for step_idx in range(1, 17):
            rid = 50 + step_idx
            r = self.base(self.git("rev-parse", "HEAD"), id=rid, run_number=rid, updated_at="2027-01-15T07:55:00Z")
            chain_runs.insert(0, r)
            chain_jobs[rid] = skipped
            self.commit(f"docs/d{step_idx}")
            got, logs = self.run_main(chain_runs, chain_jobs, now_epoch=1800000000.0)
            if step_idx <= 15:
                # Total skipped runs in front of run 40: 1 (run 50) + step_idx <= 16 -> reused!
                self.assertEqual(got, set(), (step_idx, logs))
            else:
                # 17 skipped runs in front of run 40 -> exceeds 16-hop limit, must run ui_suites.
                self.assertEqual(got, {"ui_suites"}, (step_idx, logs))

    def test_main_reuses_merge_group_tree_evidence(self) -> None:
        head_tree = self.git("rev-parse", "HEAD^{tree}")
        mg_sha = "d" * 40
        mg_run = self.base(mg_sha, id=90, run_number=90, event="merge_group", head_branch="gh-readonly-queue/main/pr-1")
        # 1. Without a baseline, refresh the slots affected by the recent UI edit.
        got, logs = self.run_main([], jobs={90: _history_jobs()}, mg_runs=[mg_run], mg_trees={mg_sha: head_tree})
        self.assertEqual(got, LINUX_CAS_GROUPS, logs)
        self.assertIn("merge_group tree match: run 90", "\n".join(logs))
        self.assertIn("listing", self.gets)

        # 2. Partial merge_group (some groups passed, others planned-skipped) combines with main baseline.
        mg_partial = _history_jobs("ui_suites", "host_win")
        got, logs = self.run_main(
            [self.base(self.shas[1], updated_at="2027-01-15T07:55:00Z")],
            now_epoch=1800000000.0,
            jobs={50: _history_jobs(), 90: mg_partial},
            mg_runs=[mg_run],
            mg_trees={mg_sha: head_tree},
        )
        # shas[1]->shas[2] touched pion/ui/packages/sf/src/b.pion, so ui_suites and host_win were changed since
        # main baseline 50 and skipped in merge_group 90 -> they must run, while ui_check/ui_smoke/host/fullstack passed in mg 90!
        self.assertEqual(got, {"ui_suites", "host_win"}, logs)

        # 3. Same tree where a group FAILED in merge_group forces that group to run even if main baseline passed.
        mg_failed = _history_jobs()
        for j in mg_failed:
            if j["name"] == "pion-app-host-build":
                j["conclusion"] = "failure"
        got, logs = self.run_main(
            [self.base(self.shas[1], updated_at="2027-01-15T07:55:00Z")],
            now_epoch=1800000000.0,
            jobs={50: _history_jobs(), 90: mg_failed},
            mg_runs=[mg_run],
            mg_trees={mg_sha: head_tree},
        )
        self.assertEqual(got, {"host"}, logs)

        # 4. Different tree_sha or run_attempt != 1 falls back cleanly to main baseline.
        got, logs = self.run_main(
            [self.base(self.shas[1], updated_at="2027-01-15T07:55:00Z")],
            now_epoch=1800000000.0,
            jobs={50: _history_jobs(), 90: _history_jobs()},
            mg_runs=[mg_run],
            mg_trees={mg_sha: "e" * 40},
        )
        self.assertEqual(got, self.planned("pion/ui/packages/sf/src/b.pion"), logs)

        mg_retry = dict(mg_run, run_attempt=2)
        got, logs = self.run_main(
            [self.base(self.shas[1], updated_at="2027-01-15T07:55:00Z")],
            now_epoch=1800000000.0,
            jobs={50: _history_jobs(), 90: _history_jobs()},
            mg_runs=[mg_retry],
            mg_trees={mg_sha: head_tree},
        )
        self.assertEqual(got, self.planned("pion/ui/packages/sf/src/b.pion"), logs)

    def test_main_chained_merge_group_evidence_relay(self) -> None:
        # Commit 1 (base_sha) touched UI, its merge_group run 80 passed all groups, so its push: main run 50
        # skipped all groups as planned. Commit 2 (HEAD) touches only docs/ -> push: main reuses run 80's
        # merge_group evidence for base's tree and skips everything without rerunning UI!
        base_sha = self.commit("pion/ui/packages/sf/src/c.pion")
        base_tree = self.git("rev-parse", f"{base_sha}^{{tree}}")
        self.commit("docs/only.md")
        mg_sha = "c" * 40
        mg_run = self.base(mg_sha, id=80, run_number=80, event="merge_group", head_branch="gh-readonly-queue/main/pr-2")
        base_run = self.base(base_sha, id=50, run_number=50)
        got, logs = self.run_main(
            [base_run],
            jobs={50: _history_jobs(*ALL_KEYS), 80: _history_jobs()},
            mg_runs=[mg_run],
            mg_trees={mg_sha: base_tree},
        )
        self.assertEqual(got, set(), logs)
        self.assertIn("passed in run 80, skipped as planned in run 50", "\n".join(logs))

    def test_main_builds_without_running_only_what_the_queue_passed_at_this_tree(self) -> None:
        # HEAD (shas[2]) changed a UI source since main's baseline (shas[1]), whose caches are past the throttle.
        head_tree = self.git("rev-parse", "HEAD^{tree}")
        mg_sha = "d" * 40
        mg = self.base(mg_sha, id=90, run_number=90, event="merge_group", head_branch="gh-readonly-queue/main/pr-1")
        stale = [self.base(self.shas[1], updated_at="2027-01-14T08:00:00Z")]

        def plan(mg_jobs, runs=stale, tree=head_tree, mg_run=mg, base_jobs=None, **kw):
            got, logs = self.run_main(
                runs, now_epoch=1800000000.0, jobs={50: base_jobs or _history_jobs(), 90: mg_jobs},
                mg_runs=[mg_run], mg_trees={mg_sha: tree}, **kw,
            )
            self.assertLessEqual(self.build_only, got, logs)
            return got, logs

        got, logs = plan(_history_jobs())
        self.assertLessEqual({"ui_smoke", "ui_suites", "fullstack"}, got, logs)
        self.assertEqual(self.build_only, {"ui_smoke", "ui_suites"}, logs)
        self.assertIn(f"ui_suites: build only, its tests passed in merge_group run 90 at same tree {head_tree[:12]}", logs)
        # A main run that only built is a pass of the same tree: what comes next reads it as any other.
        plan(_history_jobs(), runs=[])
        self.assertEqual(self.build_only, {"ui_smoke", "ui_suites"})

        # A group the queue skipped, failed or ran in part runs its tests; the other keeps its own answer.
        for name, change in (
            ("skipped", None),
            ("failed", lambda jobs: [j.update(conclusion="failure") for j in jobs if j["name"] == "pion-app-realsize"]),
            ("a shard missing", lambda jobs: jobs.remove(next(j for j in jobs if j["name"] == "pion-app-ui-motion (1/2)"))),
        ):
            with self.subTest(name):
                mg_jobs = _history_jobs(*(["ui_suites"] if change is None else []))
                if change is not None:
                    change(mg_jobs)
                got, logs = plan(mg_jobs)
                self.assertIn("ui_suites", got, logs)
                self.assertEqual(self.build_only, {"ui_smoke"}, logs)

        # No proof at this very tree, or none of this plan: every test runs.
        for name, kw in (
            ("another tree", {"tree": "e" * 40}),
            ("a repeated queue run", {"mg_run": dict(mg, run_attempt=2)}),
            ("a failed queue run", {"mg_run": dict(mg, conclusion="failure")}),
            ("this run attempted again", {"attempt": "2"}),
            ("not GITHUB_SHA", {"sha": "f" * 40}),
            ("the API fails", {"fail": OSError("down")}),
        ):
            with self.subTest(name):
                got, logs = plan(_history_jobs(), **kw)
                self.assertLessEqual({"ui_smoke", "ui_suites"}, got, logs)
                self.assertEqual(self.build_only, set(), logs)

        # Caches still fresh: the group is skipped, so there is nothing to build.
        got, logs = plan(_history_jobs(), runs=[self.base(self.shas[1], updated_at="2027-01-15T07:55:00Z")])
        self.assertFalse({"ui_smoke", "ui_suites"} & got, logs)
        self.assertEqual(self.build_only, set(), logs)

        # The queue passed an ancestor's tree and skipped the groups at HEAD's: main refreshes the caches with the tests.
        anc_tree, anc_sha = head_tree, "1" * 40
        self.commit("docs/tail-pr.md")
        got, logs = self.run_main(
            stale, now_epoch=1800000000.0,
            jobs={50: _history_jobs(), 81: _history_jobs(), 90: _history_jobs(*ALL_KEYS)},
            mg_runs=[mg, dict(mg, id=81, run_number=81, head_sha=anc_sha)],
            mg_trees={anc_sha: anc_tree, mg_sha: self.git("rev-parse", "HEAD^{tree}")},
        )
        self.assertLessEqual({"ui_smoke", "ui_suites"}, got, logs)
        self.assertIn("refresh main cache", "\n".join(x for x in logs if x.startswith("ui_suites: run")))
        self.assertEqual(self.build_only, set(), logs)

    def test_a_late_client_core_refresh_names_the_last_commit_the_queue_tested(self) -> None:
        # The refresh of a commit that changed the client core was replaced by the next push's, which changes no input
        # and has no snapshot of its own: main takes the earlier commit's instead of running every test.
        base_sha = self.git("rev-parse", "HEAD")
        core_sha = self.commit("pion/client-core/packages/store/src/a.pion")
        core_tree = self.git("rev-parse", "HEAD^{tree}")
        self.commit("docs/after.md")
        mg_core, mg_docs = "1a" * 20, "2b" * 20

        def plan(core_jobs):
            return self.run_main(
                [self.base(base_sha, updated_at="2027-01-15T07:59:00Z")], now_epoch=1800000000.0,
                jobs={50: _history_jobs(), 81: core_jobs, 90: _history_jobs(*ALL_KEYS)},
                mg_runs=[self.base(mg_docs, id=90, run_number=90, event="merge_group"),
                         self.base(mg_core, id=81, run_number=81, event="merge_group")],
                mg_trees={mg_core: core_tree, mg_docs: self.git("rev-parse", "HEAD^{tree}")},
            )

        got, logs = plan(_history_jobs())
        self.assertIn("client_core_test", got, logs)
        self.assertEqual(self.queue_sha, core_sha, logs)

        # The queue never passed it there, or an input changed since: no commit is named and the tests run.
        got, logs = plan(_history_jobs("client_core_test"))
        self.assertIn("client_core_test", got, logs)
        self.assertIsNone(self.queue_sha, logs)
        self.commit("pion/client-core/packages/sync/src/b_test.pion")
        got, logs = plan(_history_jobs())
        self.assertIn("client_core_test", got, logs)
        self.assertIsNone(self.queue_sha, logs)

    def test_main_reuses_ancestor_merge_group_tree_evidence(self) -> None:
        import ci_plan_pion_ui as m

        # 1. MQ multi-PR wave: base (shas[1]) -> C1 (shas[2], UI change, MG 81 green) -> HEAD (docs-only, MG 82 skipped UI).
        c1_sha = self.shas[2]
        c1_tree = self.git("rev-parse", f"{c1_sha}^{{tree}}")
        head_sha = self.commit("docs/tail-pr.md")
        head_tree = self.git("rev-parse", f"{head_sha}^{{tree}}")
        mg_c1_sha = "1" * 40
        mg_head_sha = "2" * 40
        mg_c1 = self.base(mg_c1_sha, id=81, run_number=81, event="merge_group", head_branch="gh-readonly-queue/main/pr-1")
        mg_head = self.base(mg_head_sha, id=82, run_number=82, event="merge_group", head_branch="gh-readonly-queue/main/pr-2")
        mg_head_skipped = _history_jobs(*ALL_KEYS)

        got, logs = self.run_main(
            [self.base(self.shas[1], updated_at="2027-01-15T07:55:00Z")],
            now_epoch=1800000000.0,
            jobs={50: _history_jobs(), 81: _history_jobs(), 82: mg_head_skipped},
            mg_runs=[mg_head, mg_c1],
            mg_trees={mg_c1_sha: c1_tree, mg_head_sha: head_tree},
        )
        self.assertEqual(got, set(), logs)
        self.assertIn(f"passed in merge_group run 81 at ancestor {c1_sha[:8]}", "\n".join(logs))

        # 2. Failed/cancelled merge_group runs are filtered out and do not match or crowd the window.
        failed_mg = dict(mg_c1, conclusion="failure")
        cancelled_mg = dict(mg_c1, id=83, run_number=83, conclusion="cancelled")
        got, logs = self.run_main(
            [self.base(self.shas[1], updated_at="2027-01-15T07:55:00Z")],
            now_epoch=1800000000.0,
            jobs={50: _history_jobs(), 81: _history_jobs(), 82: mg_head_skipped, 83: _history_jobs()},
            mg_runs=[mg_head, cancelled_mg, failed_mg],
            mg_trees={mg_c1_sha: c1_tree, mg_head_sha: head_tree},
        )
        self.assertEqual(got, self.planned("pion/ui/packages/sf/src/b.pion"), logs)

        # 3. head_disqualified counter-example: HEAD's own MG failed `host` -> ancestor C1 NEVER overrides `host`!
        mg_head_failed = _history_jobs(*ALL_KEYS)
        for j in mg_head_failed:
            if j["name"] == "pion-app-host-build":
                j["conclusion"] = "failure"
        got, logs = self.run_main(
            [self.base(self.shas[1], updated_at="2027-01-15T07:55:00Z")],
            now_epoch=1800000000.0,
            jobs={50: _history_jobs(), 81: _history_jobs(), 82: mg_head_failed},
            mg_runs=[mg_head, mg_c1],
            mg_trees={mg_c1_sha: c1_tree, mg_head_sha: head_tree},
        )
        self.assertEqual(got, {"host"}, logs)

        # 4. Flake chain-breaking: base failed (`conclusion="failure"`), but C1 (at base) had a green MG and
        # C1..HEAD changed no UI input -> only the failed cache writer must run again.
        failed_base = self.base(c1_sha, id=50, run_number=50, conclusion="failure")
        failed_base_jobs = _history_jobs()
        for j in failed_base_jobs:
            if j["name"] == "pion-app-host-build":
                j["conclusion"] = "failure"
        got, logs = self.run_main(
            [failed_base],
            jobs={50: failed_base_jobs, 81: _history_jobs(), 82: mg_head_skipped},
            mg_runs=[mg_head, mg_c1],
            mg_trees={mg_c1_sha: c1_tree, mg_head_sha: head_tree},
        )
        self.assertEqual(got, {"host"}, logs)
        self.assertIn("baseline run 50 did not finish host", "\n".join(logs))

        # 5. Shallow history / git rev-list error: safe fail-open!
        orig_git = m._git

        def flaky_git(*args: str) -> bytes:
            if args and args[0] == "rev-list":
                raise subprocess.CalledProcessError(128, ["git", *args])
            return orig_git(*args)

        m._git = flaky_git
        try:
            got, logs = self.run_main(
                [self.base(self.shas[1])],
                jobs={50: _history_jobs(), 81: _history_jobs(), 82: mg_head_skipped},
                mg_runs=[mg_head, mg_c1],
                mg_trees={mg_c1_sha: c1_tree, mg_head_sha: head_tree},
            )
        finally:
            m._git = orig_git
        self.assertEqual(got, self.planned("pion/ui/packages/sf/src/b.pion"), logs)

        # 6. Correctness counter-example: C2 after C1 modifies UI without MG -> NEVER skips UI groups!
        self.commit("pion/ui/packages/sf/src/c2.pion")
        head2_sha = self.commit("docs/tail-pr-2.md")
        head2_tree = self.git("rev-parse", f"{head2_sha}^{{tree}}")
        got, logs = self.run_main(
            [self.base(self.shas[1])],
            jobs={50: _history_jobs(), 81: _history_jobs(), 82: mg_head_skipped},
            mg_runs=[mg_head, mg_c1],
            mg_trees={mg_c1_sha: c1_tree, mg_head_sha: head2_tree},
        )
        self.assertEqual(got, self.planned("pion/ui/packages/sf/src/c2.pion"), logs)

        # 7. Unmapped fail-open counter-example: C1..HEAD contains unmapped path in checkout -> NEVER skips!
        self.commit(".github/unmapped_helper.sh")
        head3_sha = self.git("rev-parse", "HEAD")
        head3_tree = self.git("rev-parse", f"{head3_sha}^{{tree}}")
        got, logs = self.run_main(
            [self.base(self.shas[1])],
            jobs={50: _history_jobs(), 81: _history_jobs(), 82: mg_head_skipped},
            mg_runs=[mg_head, mg_c1],
            mg_trees={mg_c1_sha: c1_tree, mg_head_sha: head3_tree},
        )
        self.assertEqual(got, set(ALL_KEYS), logs)

    def test_main_ancestor_merge_group_scans_past_base_sha(self) -> None:
        # Batch merge chain: prev (shas[1], push run 40 all passed) -> C1 (shas[2], touches UI,
        # green MG 81, push cancelled/absent) -> B (docs-only, green push run 50 that planned-skipped all
        # groups via C1 MG) -> HEAD (docs-only, MG 82 skipped all).
        c1_sha = self.shas[2]
        c1_tree = self.git("rev-parse", f"{c1_sha}^{{tree}}")
        b_sha = self.commit("docs/mid-batch.md")
        head_sha = self.commit("docs/tail-batch.md")
        head_tree = self.git("rev-parse", f"{head_sha}^{{tree}}")
        mg_c1_sha = "3" * 40
        mg_head_sha = "4" * 40
        mg_c1 = self.base(mg_c1_sha, id=81, run_number=81, event="merge_group", head_branch="gh-readonly-queue/main/pr-1")
        mg_head = self.base(mg_head_sha, id=82, run_number=82, event="merge_group", head_branch="gh-readonly-queue/main/pr-2")
        all_skipped = _history_jobs(*ALL_KEYS)
        runs = [
            self.base(b_sha, id=50, run_number=50, updated_at="2027-01-15T07:55:00Z"),
            self.base(self.shas[1], id=40, run_number=40, updated_at="2027-01-15T07:50:00Z"),
        ]

        # 1. HEAD walks past B (base_sha) to C1's green MG 81 and skips all groups.
        got, logs = self.run_main(
            runs,
            now_epoch=1800000000.0,
            jobs={50: all_skipped, 40: _history_jobs(), 81: _history_jobs(), 82: all_skipped},
            mg_runs=[mg_head, mg_c1],
            mg_trees={mg_c1_sha: c1_tree, mg_head_sha: head_tree},
        )
        self.assertEqual(got, set(), logs)
        self.assertIn(f"passed in merge_group run 81 at ancestor {c1_sha[:8]}", "\n".join(logs))

        # 2. Counter-example: HEAD's own MG failed `host` -> ancestor C1 never overrides head_disqualified.
        mg_head_failed = _history_jobs(*ALL_KEYS)
        for j in mg_head_failed:
            if j["name"] == "pion-app-host-build":
                j["conclusion"] = "failure"
        got, logs = self.run_main(
            runs,
            now_epoch=1800000000.0,
            jobs={50: all_skipped, 40: _history_jobs(), 81: _history_jobs(), 82: mg_head_failed},
            mg_runs=[mg_head, mg_c1],
            mg_trees={mg_c1_sha: c1_tree, mg_head_sha: head_tree},
        )
        self.assertEqual(got, {"host"}, logs)

        # 3. Counter-example: B..HEAD modifies UI input -> never skips UI groups.
        head2_sha = self.commit("pion/ui/packages/sf/src/after_b.pion")
        head2_tree = self.git("rev-parse", f"{head2_sha}^{{tree}}")
        got, logs = self.run_main(
            runs,
            now_epoch=1800000000.0,
            jobs={50: all_skipped, 40: _history_jobs(), 81: _history_jobs(), 82: all_skipped},
            mg_runs=[mg_head, mg_c1],
            mg_trees={mg_c1_sha: c1_tree, mg_head_sha: head2_tree},
        )
        self.assertEqual(got, self.planned("pion/ui/packages/sf/src/after_b.pion"), logs)

    def test_main_cache_seed_inputs_bypass_merge_group_skip(self) -> None:
        # 1. pion/app/pion.lock changed since baseline + full-green same-tree merge_group:
        #    all app lock consumers must run to refresh main-scoped caches; the other groups still skip.
        base_sha = self.git("rev-parse", "HEAD")
        lock_sha = self.commit("pion/app/pion.lock")
        lock_tree = self.git("rev-parse", "HEAD^{tree}")
        mg_sha = "a" * 40
        mg_run = self.base(mg_sha, id=91, run_number=91, event="merge_group", head_branch="gh-readonly-queue/main/pr-lock")
        got, logs = self.run_main(
            [self.base(base_sha, id=50, run_number=50)],
            jobs={50: _history_jobs(), 91: _history_jobs()},
            mg_runs=[mg_run],
            mg_trees={mg_sha: lock_tree},
        )
        self.assertEqual(got, LINUX_CAS_GROUPS | {"host_win"}, logs)
        joined = "\n".join(logs)
        self.assertIn(
            "ui_check: run (refresh main cache after 'pion/app/pion.lock' changed; merge_group does not save main caches)",
            joined,
        )
        self.assertIn(
            "host_win: run (refresh main cache after 'pion/app/pion.lock' changed; merge_group does not save main caches)",
            joined,
        )

        # 2. Partial merge_group (ui_suites skipped, other groups passed) with TOOLCHAIN change:
        #    The toolchain consumers still run to refresh main-scoped caches; other passing groups still skip.
        base2_sha = lock_sha
        self.commit("pion/app/TOOLCHAIN")
        tc_tree = self.git("rev-parse", "HEAD^{tree}")
        mg_tc_sha = "b" * 40
        mg_tc = self.base(mg_tc_sha, id=92, run_number=92, event="merge_group", head_branch="gh-readonly-queue/main/pr-tc")
        got, logs = self.run_main(
            [self.base(base2_sha, id=51, run_number=51)],
            jobs={51: _history_jobs(), 92: _history_jobs("ui_suites")},
            mg_runs=[mg_tc],
            mg_trees={mg_tc_sha: tc_tree},
        )
        self.assertEqual(got, LINUX_CAS_GROUPS | {"host_win"} | CORE_CAS_GROUPS, logs)
        self.assertIn(
            "host_win: run (refresh main cache after 'pion/app/TOOLCHAIN' changed; merge_group does not save main caches)",
            "\n".join(logs),
        )
        self.assertIn(
            "client_core_test: run (refresh main cache after 'pion/app/TOOLCHAIN' changed; merge_group does not save main caches)",
            "\n".join(logs),
        )

        # 3. Multi-commit wave: commit A changes pion/app/pion.lock (its push: main cancelled before any job began),
        #    commit B touches docs/only.md (ancestor MG at commit A passed all groups, MG at B skipped all):
        #    baseline..HEAD includes commit A's lockfile change, so all app lock consumers still run while others skip!
        base3_sha = self.git("rev-parse", "HEAD")
        commit_a = self.commit("pion/app/pion.lock")
        tree_a = self.git("rev-parse", f"{commit_a}^{{tree}}")
        commit_b = self.commit("docs/only.md")
        tree_b = self.git("rev-parse", f"{commit_b}^{{tree}}")
        mg_a_sha, mg_b_sha = "1" * 40, "2" * 40
        mg_a = self.base(mg_a_sha, id=93, run_number=93, event="merge_group", head_branch="gh-readonly-queue/main/pr-a")
        mg_b = self.base(mg_b_sha, id=94, run_number=94, event="merge_group", head_branch="gh-readonly-queue/main/pr-b")
        cancelled_a = self.base(commit_a, id=53, run_number=53, conclusion="cancelled")
        got, logs = self.run_main(
            [cancelled_a, self.base(base3_sha, id=52, run_number=52)],
            jobs={52: _history_jobs(), 53: [], 93: _history_jobs(), 94: _history_jobs(*ALL_KEYS)},
            mg_runs=[mg_b, mg_a],
            mg_trees={mg_a_sha: tree_a, mg_b_sha: tree_b},
        )
        self.assertEqual(got, LINUX_CAS_GROUPS | {"host_win"}, logs)
        self.assertIn("refresh main cache after 'pion/app/pion.lock' changed", "\n".join(logs))

        # 4. Next push after commit B ran the app cache writers on main: baseline..HEAD has no seed input change ->
        #    normal merge_group skip resumes for every group!
        self.commit("docs/after-seed.md")
        tree_c = self.git("rev-parse", "HEAD^{tree}")
        mg_c_sha = "3" * 40
        mg_c = self.base(mg_c_sha, id=95, run_number=95, event="merge_group", head_branch="gh-readonly-queue/main/pr-c")
        got, logs = self.run_main(
            [self.base(commit_b, id=54, run_number=54)],
            jobs={54: _history_jobs(), 95: _history_jobs()},
            mg_runs=[mg_c],
            mg_trees={mg_c_sha: tree_c},
        )
        self.assertEqual(got, set(), logs)

    def test_soft_cache_inputs_follow_test_commands(self) -> None:
        import ci_plan_pion_ui as m

        def soft(*paths):
            return set(m._cache_seed_dirty(list(paths), m.MAIN_SOFT_CACHE_SEED_INPUTS))

        for path in ("pion/app/scripts/ci_plan_pion_ui.py", "pion/app/scripts/ci_run_replay_motion.sh",
                     "pion/app/scripts/weights.json", "pion/client-core/test/fixtures/view.json",
                     "pion/client-core/scripts/gen.mjs", "pion/rules/scripts/check.py"):
            self.assertEqual(soft(path), set(), path)
            self.assertEqual(m._cache_seed_dirty([path], m.MAIN_FOUNDATIONAL_CACHE_SEED_INPUTS), {})
        for name in ("pion.toml", "src/a.pion", "native/a.h", "native/a.c", "assets/data.new", "scripts/file.sh"):
            self.assertEqual(soft("pion/app/packages/new/" + name), LINUX_CAS_GROUPS, name)
        for pkg, expected in (
            ("app/packages/sfapp", {"ui_smoke", "ui_suites"}),
            ("app/packages/sfpages", {"ui_suites"}),
            ("app/packages/sfstorybook", {"ui_smoke"}),
            ("app/packages/sfbase", {"ui_check"}),
            ("app/packages/stillfail_host", {"host"}),
            ("ui/packages/sf", {"ui_check"}),
            ("fullstack/packages/sffullstack", {"fullstack"}),
            ("client-core/packages/store", {"client_core_test"}),
            ("base/packages/mesh", set()),
            ("rules/packages/vault", set()),
        ):
            self.assertEqual(soft(f"pion/{pkg}/src/a_test.pion"), expected, pkg)
        self.assertEqual(soft("pion/client-core/packages/store/src/a_test.pion",
                              "pion/client-core/packages/store/src/b.pion"), LINUX_CAS_GROUPS | CORE_CAS_GROUPS)

    def test_clean_skip_proves_continuity_but_never_resets_age(self) -> None:
        import ci_plan_pion_ui as m

        now = 1800000000.0
        prior = self.base("a" * 40, created_at="2027-01-15T07:59:00Z")
        writer = self.base("b" * 40, id=40, created_at="2027-01-15T07:30:00Z")
        skipped = _history_jobs(*ALL_KEYS)

        def state(group, paths, runs, jobs=skipped):
            return m._prior_main_cache_state(
                group, runs, lambda rid: _history_jobs() if rid == 40 else jobs,
                {r["head_sha"]: paths for r in runs}, now, float("inf"),
            )

        bad = dict(prior, conclusion="cancelled")
        for group in ("host_win", "rules_sched"):
            self.assertEqual(state(group, [], [bad] * (m.CACHE_WARM_RUNS_LOOKED_AT - 1) + [prior]),
                             ("clean", 50, 60, None))
            self.assertIsNone(state(group, [], [bad] * m.CACHE_WARM_RUNS_LOOKED_AT + [prior]))
            self.assertIsNone(state(group, [], [dict(prior, run_attempt=2)]))
            self.assertIsNone(state(group, [], [prior], skipped[1:]))
            self.assertIsNone(state(group, None, [prior]))
        pin = "pion/app/pion.lock"
        self.assertEqual(state("host_win", [pin], [prior]), ("dirty", 50, 60, pin))
        path = "pion/client-core/packages/sync/src/a.pion"
        self.assertIsNone(state("client_core_test", [path], [prior]))
        self.assertEqual(state("client_core_test", [path], [prior, writer]), ("dirty", 40, 1800, path))
        # (a foundational input has no freshness window: dirty at once, whoever warmed last)
        path = "pion/client-core/packages/store/src/a.pion"
        self.assertEqual(state("client_core_test", [path], [prior, writer]), ("dirty", 50, 60, path))

    def test_same_tree_passes_avoid_only_redundant_history(self) -> None:
        prior = self.base(self.shas[-1], id=40, run_number=40)
        base = self.base(self.commit("docs/base.md"))
        self.commit("docs/head.md")
        mg = self.base("a" * 40, id=90, event="merge_group")
        for skipped in ((), ("host_win",)):
            got, logs = self.run_main(
                [base, prior], jobs={50: _history_jobs(*ALL_KEYS), 40: _history_jobs(), 90: _history_jobs(*skipped)},
                mg_runs=[mg], mg_trees={mg["head_sha"]: self.git("rev-parse", "HEAD^{tree}")},
            )
            self.assertEqual(got, set(), logs)
            self.assertEqual(self.gets.count(40), int(bool(skipped)), logs)

    def test_linux_cas_refresh_uses_only_writers(self) -> None:
        import ci_plan_pion_ui as m

        self.assertEqual(m.SOFT_CACHE_SEED_MAX_AGE_S, 1800)
        for path, expected in (
            ("pion/fullstack/pion.lock", {"fullstack"}),
            ("pion/sched/pion.lock", {"rules_sched"}),
            ("pion/rules/pion.lock", {"rules_sched"} | CORE_CAS_GROUPS),
            ("pion/app/TOOLCHAIN_SEED", LINUX_CAS_GROUPS | {"host_win"} | CORE_CAS_GROUPS),
        ):
            self.assertEqual(set(m._cache_seed_dirty([path])), expected, path)
        for path, expected in (
            ("pion/station-main/packages/station_sys/src/a.pion", {"fullstack"}),
            ("pion/sched/src/a.pion", set()),
            ("pion/app/README.md", set()),
            ("pion/application/src/a.pion", set()),
        ):
            self.assertEqual(set(m._cache_seed_dirty([path], m.MAIN_SOFT_CACHE_SEED_INPUTS)), expected, path)

        prior = self.shas[-1]
        base = self.commit("docs/base.md")
        self.commit("pion/app/packages/sfapp/src/a_test.pion")
        tree = self.git("rev-parse", "HEAD^{tree}")
        mg = self.base("a" * 40, id=91, run_number=91, event="merge_group", head_branch="gh-readonly-queue/main/pr-ui")
        writers = [j for j in _history_jobs() if "motion" not in j["name"]]
        no_replay = [j for j in _history_jobs() if j["name"] != "pion-app-replay-flows"]
        for ts, jobs, expected in (
            ("07:30:01", writers, set()),
            ("07:30:01", no_replay, {"ui_suites"}),
            ("07:30:00", writers, {"ui_smoke", "ui_suites"}),
        ):
            got, logs = self.run_main(
                [self.base(base, updated_at="2027-01-15T07:55:00Z"),
                 self.base(prior, id=40, run_number=40, updated_at=f"2027-01-15T{ts}Z")],
                jobs={50: _history_jobs(*LINUX_CAS_GROUPS), 40: jobs, 91: _history_jobs()},
                mg_runs=[mg], mg_trees={mg["head_sha"]: tree}, now_epoch=1800000000.0,
            )
            self.assertEqual(got, expected, logs)
            self.assertEqual(self.gets.count(40), 0 if ts == "07:30:00" else 1)

    def test_client_core_cas_inputs_refresh_main_cache(self) -> None:
        # A change under any directory the client-core CAS is keyed by, with a same-tree merge_group green for every
        # group: push: main refreshes both client-core slots (merge_group saves none).
        base = self.git("rev-parse", "HEAD")
        for n, path in enumerate((
            "pion/client-core/packages/sync/src/foo.pion",
            "pion/base/packages/sql/src/foo.pion",
            "pion/station/packages/sqlite_ffi/src/foo.pion",
        )):
            self.commit(path)
            tree = self.git("rev-parse", "HEAD^{tree}")
            mg_sha = str(n + 4) * 40
            mg = self.base(mg_sha, id=96 + n, run_number=96 + n, event="merge_group", head_branch=f"gh-readonly-queue/main/pr-cc{n}")
            got, logs = self.run_main(
                [self.base(base, id=60 + n, run_number=60 + n)],
                jobs={60 + n: _history_jobs(), 96 + n: _history_jobs()},
                mg_runs=[mg],
                mg_trees={mg_sha: tree},
            )
            self.assertEqual(got, CORE_CAS_GROUPS | ({"fullstack"} if path.startswith("pion/station/") else LINUX_CAS_GROUPS), logs)
            self.assertIn(
                f"client_core_test: run (refresh main cache after {path!r} changed; merge_group does not save main caches)",
                "\n".join(logs),
            )
            base = self.git("rev-parse", "HEAD")

        # A UI edit affects only the rolling Linux slots.
        self.commit("pion/ui/src/bar.pion")
        tree = self.git("rev-parse", "HEAD^{tree}")
        mg_sha = "7" * 40
        mg = self.base(mg_sha, id=99, run_number=99, event="merge_group", head_branch="gh-readonly-queue/main/pr-ui")
        got, logs = self.run_main(
            [self.base(base, id=63, run_number=63)],
            jobs={63: _history_jobs(), 99: _history_jobs()},
            mg_runs=[mg],
            mg_trees={mg_sha: tree},
        )
        self.assertEqual(got, LINUX_CAS_GROUPS, logs)

    def test_web_build_cas_lockfiles_refresh_main_cache(self) -> None:
        # A lockfile pion-app-web-build's CAS slot is keyed by, with a same-tree merge_group green for every group:
        # push: main runs web_build to save main's slot (merge_group saves none), beside the other groups it seeds.
        import ci_plan_pion_ui as m
        self.assertEqual(m.MAIN_CACHE_SEED_INPUTS["web_build"], frozenset({
            "pion/ui/pion.lock", "pion/app/pion.lock", "pion/client-core/pion.lock",
            "pion/app/TOOLCHAIN", "pion/app/TOOLCHAIN_SEED",
        }))
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            web = _job_blocks(fh.read())["pion-app-web-build"]
        self.assertIn("pion-ui-cas-web-linux-x64-v2-${{ steps.pin.outputs.pion_sha }}-${{ hashFiles('pion/ui/pion.lock', "
                      "'pion/app/pion.lock', 'pion/client-core/pion.lock') }}", web)
        base = self.git("rev-parse", "HEAD")
        for n, (path, also) in enumerate((
            ("pion/client-core/pion.lock", LINUX_CAS_GROUPS | CORE_CAS_GROUPS),
            ("pion/ui/pion.lock", LINUX_CAS_GROUPS | {"host_win"}),
        )):
            self.commit(path)
            tree = self.git("rev-parse", "HEAD^{tree}")
            mg_sha = str(n + 4) * 40
            mg = self.base(mg_sha, id=96 + n, run_number=96 + n, event="merge_group", head_branch=f"gh-readonly-queue/main/pr-w{n}")
            got, logs = self.run_main(
                [self.base(base, id=60 + n, run_number=60 + n)],
                jobs={60 + n: _history_jobs(), 96 + n: _history_jobs()},
                mg_runs=[mg],
                mg_trees={mg_sha: tree},
            )
            self.assertEqual(got, {"web_build"} | also, logs)
            self.assertIn(
                f"web_build: run (refresh main cache after {path!r} changed; merge_group does not save main caches)",
                "\n".join(logs),
            )
            base = self.git("rev-parse", "HEAD")
        # (the next push changes none of them, its baseline having run web_build: every group skips as merge_group passed;
        # one whose baseline's web build was cut may not have saved the slot, and runs it again)
        self.commit("docs/after.md")
        tree = self.git("rev-parse", "HEAD^{tree}")
        mg = self.base("8" * 40, id=98, run_number=98, event="merge_group", head_branch="gh-readonly-queue/main/pr-w2")
        cut = _history_jobs()
        for j in cut:
            if j["name"] == "pion-app-web-build":
                j["conclusion"] = "cancelled"
        for jobs, want in ((_history_jobs(), set()), (cut, {"web_build"})):
            got, logs = self.run_main(
                [self.base(base, id=62, run_number=62, conclusion="success")],
                jobs={62: jobs, 98: _history_jobs()},
                mg_runs=[mg],
                mg_trees={"8" * 40: tree},
            )
            self.assertEqual(got, want, logs)

    def test_client_core_soft_cas_drift_throttle(self) -> None:
        now_epoch = 1800000000.0  # 2027-01-15T08:00:00Z
        ts_5m_ago = "2027-01-15T07:55:00Z"
        ts_10m_ago = "2027-01-15T07:50:00Z"
        ts_1799s_ago = "2027-01-15T07:30:01Z"
        ts_stale = "2027-01-15T07:30:00Z"  # Exactly 1800s ago

        # (a) Hard invalidation (TOOLCHAIN / pion.lock) triggers immediate refresh even if main warmed 5m ago.
        for n, hard_path in enumerate(("pion/app/TOOLCHAIN", "pion/client-core/pion.lock", "pion/station/pion.lock")):
            base_sha = self.git("rev-parse", "HEAD")
            self.commit(hard_path)
            tree = self.git("rev-parse", "HEAD^{tree}")
            mg_sha = f"d{n}" * 20
            mg = self.base(mg_sha, id=110 + n, run_number=110 + n, event="merge_group", head_branch=f"gh-readonly-queue/main/pr-h{n}")
            got, logs = self.run_main(
                [self.base(base_sha, id=70 + n, run_number=70 + n, updated_at=ts_5m_ago)],
                jobs={70 + n: _history_jobs(), 110 + n: _history_jobs()},
                mg_runs=[mg],
                mg_trees={mg_sha: tree},
                now_epoch=now_epoch,
            )
            self.assertIn("client_core_test", got, (hard_path, logs))
            self.assertIn(
                f"client_core_test: run (refresh main cache after {hard_path!r} changed; merge_group does not save main caches)",
                "\n".join(logs),
            )

        # (b) Soft drift with a real passing main run 10m ago: throttled, reuses merge_group evidence.
        base_sha = self.git("rev-parse", "HEAD")
        self.commit("pion/client-core/packages/sync/src/foo.pion")
        tree = self.git("rev-parse", "HEAD^{tree}")
        mg_sha = "e1" * 20
        mg = self.base(mg_sha, id=120, run_number=120, event="merge_group", head_branch="gh-readonly-queue/main/pr-s1")
        got, logs = self.run_main(
            [self.base(base_sha, id=80, run_number=80, updated_at=ts_10m_ago)],
            jobs={80: _history_jobs(), 120: _history_jobs()},
            mg_runs=[mg],
            mg_trees={mg_sha: tree},
            now_epoch=now_epoch,
        )
        self.assertEqual(got, set(), logs)
        self.assertIn("soft main cache drift after 'pion/client-core/packages/sync/src/foo.pion' throttled", "\n".join(logs))

        # (b2) Soft drift where baseline was a planned skip 5m ago, but prior main run 1799s ago actually warmed it: throttled.
        prior_sha = base_sha
        skip_base_sha = self.git("rev-parse", "HEAD")
        self.commit("pion/client-core/packages/sync/src/bar.pion")
        tree2 = self.git("rev-parse", "HEAD^{tree}")
        mg2_sha = "e2" * 20
        mg2 = self.base(mg2_sha, id=121, run_number=121, event="merge_group", head_branch="gh-readonly-queue/main/pr-s2")
        got, logs = self.run_main(
            [
                self.base(skip_base_sha, id=82, run_number=82, updated_at=ts_5m_ago),
                self.base(prior_sha, id=81, run_number=81, updated_at=ts_1799s_ago),
            ],
            jobs={82: _history_jobs("client_core_test"), 81: _history_jobs(), 121: _history_jobs()},
            mg_runs=[mg2],
            mg_trees={mg2_sha: tree2},
            now_epoch=now_epoch,
        )
        self.assertEqual(got, set(), logs)
        self.assertIn("warmed in main run 81", "\n".join(logs))

        # (c) Soft drift fail-open: stale (>= 1800s), only recent planned skips, or missing timestamp all refresh.
        for label, runs_list, jobs_map in (
            ("stale", [self.base(skip_base_sha, id=83, run_number=83, updated_at=ts_stale)], {83: _history_jobs(), 121: _history_jobs()}),
            (
                "planned-skip-only",
                [self.base(skip_base_sha, id=84, run_number=84, updated_at=ts_10m_ago)],
                {84: _history_jobs("client_core_test"), 121: _history_jobs()},
            ),
            ("missing-ts", [self.base(skip_base_sha, id=85, run_number=85)], {85: _history_jobs(), 121: _history_jobs()}),
        ):
            got, logs = self.run_main(
                runs_list,
                jobs=jobs_map,
                mg_runs=[mg2],
                mg_trees={mg2_sha: tree2},
                now_epoch=now_epoch,
            )
            self.assertEqual(got, {"client_core_test"} if label == "planned-skip-only" else LINUX_CAS_GROUPS | CORE_CAS_GROUPS, (label, logs))
            self.assertIn(
                "client_core_test: run (refresh main cache after 'pion/client-core/packages/sync/src/bar.pion' changed; "
                "merge_group does not save main caches)",
                "\n".join(logs),
            )

        # (d) Markdown files under client-core do not trigger soft drift even when main's last warm is stale.
        md_base = self.git("rev-parse", "HEAD")
        self.commit("pion/client-core/packages/sync/README.md")
        md_tree = self.git("rev-parse", "HEAD^{tree}")
        mg_md_sha = "e3" * 20
        mg_md = self.base(mg_md_sha, id=122, run_number=122, event="merge_group", head_branch="gh-readonly-queue/main/pr-md")
        got, logs = self.run_main(
            [self.base(md_base, id=86, run_number=86, updated_at=ts_stale)],
            jobs={86: _history_jobs(), 122: _history_jobs()},
            mg_runs=[mg_md],
            mg_trees={mg_md_sha: md_tree},
            now_epoch=now_epoch,
        )
        self.assertEqual(got, set(), logs)

        # (e) High-fanout foundational source edits (e.g. store, base/packages/mesh) refresh at once, however lately main
        #     warmed: until it does, each queue and PR run compiles and tests them again.
        for n, f_path in enumerate((
            "pion/client-core/packages/store/src/chat_find.pion",
            "pion/base/packages/mesh/src/mesh.pion",
        )):
            f_base = self.git("rev-parse", "HEAD")
            f_head = self.commit(f_path)
            f_tree = self.git("rev-parse", "HEAD^{tree}")
            mg_f_sha = f"f{n}" * 20
            mg_f = self.base(mg_f_sha, id=130 + n, run_number=130 + n, event="merge_group", head_branch=f"gh-readonly-queue/main/pr-f{n}")
            for label, r_id, r_ts, r_jobs in (
                ("just-warmed", 87 + n, "2027-01-15T07:59:59Z", _history_jobs()),
                ("warmed-10m-ago", 90 + n, ts_10m_ago, _history_jobs()),
                ("planned-skip-only", 92 + n, ts_5m_ago, _history_jobs("client_core_test")),
            ):
                got_ref, logs_ref = self.run_main(
                    [self.base(f_base, id=r_id, run_number=r_id, updated_at=r_ts)],
                    jobs={r_id: r_jobs, 130 + n: _history_jobs()},
                    mg_runs=[mg_f],
                    mg_trees={mg_f_sha: f_tree},
                    now_epoch=now_epoch,
                )
                self.assertEqual(got_ref, {"client_core_test"}, (f_path, label, logs_ref))
                self.assertIn(
                    f"client_core_test: run (refresh main cache after {f_path!r} changed; merge_group does not save main caches)",
                    "\n".join(logs_ref),
                )
                # (the queue passed this tree: main builds with its snapshot and runs no test again)
                self.assertEqual(self.queue_sha, f_head, logs_ref)

        # (e2) Near-leaf views package and unreferenced pion/base packages stay in the 30m soft tier (not foundational).
        for n, soft_only_path in enumerate((
            "pion/client-core/packages/views/src/chat_list.pion",
            "pion/base/packages/unreferenced_future/src/x.pion",
        )):
            s_base = self.git("rev-parse", "HEAD")
            self.commit(soft_only_path)
            s_tree = self.git("rev-parse", "HEAD^{tree}")
            mg_s_sha = f"b{n}" * 20
            mg_s = self.base(mg_s_sha, id=150 + n, run_number=150 + n, event="merge_group", head_branch=f"gh-readonly-queue/main/pr-so{n}")
            # At 10m (< 1800s): must NOT trigger foundational refresh; stays soft-throttled.
            got_10m, logs_10m = self.run_main(
                [self.base(s_base, id=94 + n, run_number=94 + n, updated_at=ts_10m_ago)],
                jobs={94 + n: _history_jobs(), 150 + n: _history_jobs()},
                mg_runs=[mg_s],
                mg_trees={mg_s_sha: s_tree},
                now_epoch=now_epoch,
            )
            self.assertEqual(got_10m, set(), (soft_only_path, logs_10m))
            self.assertIn(f"soft main cache drift after {soft_only_path!r} throttled", "\n".join(logs_10m))
            # At 30m (>= 1800s): refreshes via soft tier.
            got_30m, logs_30m = self.run_main(
                [self.base(s_base, id=96 + n, run_number=96 + n, updated_at=ts_stale)],
                jobs={96 + n: _history_jobs(), 150 + n: _history_jobs()},
                mg_runs=[mg_s],
                mg_trees={mg_s_sha: s_tree},
                now_epoch=now_epoch,
            )
            self.assertEqual(got_30m, LINUX_CAS_GROUPS | CORE_CAS_GROUPS, (soft_only_path, logs_30m))

        # (f) Test-only edits (*_test.pion) in foundational packages stay excluded from it (soft-throttled < 30m).
        for n, test_path in enumerate((
            "pion/client-core/packages/store/src/foo_test.pion",
            "pion/base/packages/mesh/src/mesh_test.pion",
        )):
            t_base = self.git("rev-parse", "HEAD")
            self.commit(test_path)
            t_tree = self.git("rev-parse", "HEAD^{tree}")
            mg_t_sha = f"a{n + 5}" * 20
            mg_t = self.base(mg_t_sha, id=160 + n, run_number=160 + n, event="merge_group", head_branch=f"gh-readonly-queue/main/pr-vt{n}")
            got, logs = self.run_main(
                [self.base(t_base, id=88 + n, run_number=88 + n, updated_at=ts_10m_ago)],
                jobs={88 + n: _history_jobs(), 160 + n: _history_jobs()},
                mg_runs=[mg_t],
                mg_trees={mg_t_sha: t_tree},
                now_epoch=now_epoch,
            )
            self.assertEqual(got, set(), (test_path, logs))
            throttled = [line.split(":")[0] for line in logs if f"soft main cache drift after {test_path!r}" in line]
            self.assertEqual(throttled, ["client_core_test"] if n == 0 else [])

        # (g) Non-foundational package edits (e.g. sync) stay soft-throttled (< 30m).
        sync_base = self.git("rev-parse", "HEAD")
        self.commit("pion/client-core/packages/sync/src/baz.pion")
        sync_tree = self.git("rev-parse", "HEAD^{tree}")
        mg_sync_sha = "e6" * 20
        mg_sync = self.base(mg_sync_sha, id=125, run_number=125, event="merge_group", head_branch="gh-readonly-queue/main/pr-sync")
        got, logs = self.run_main(
            [self.base(sync_base, id=89, run_number=89, updated_at=ts_10m_ago)],
            jobs={89: _history_jobs(), 125: _history_jobs()},
            mg_runs=[mg_sync],
            mg_trees={mg_sync_sha: sync_tree},
            now_epoch=now_epoch,
        )
        self.assertEqual(got, set(), logs)
        self.assertIn(
            "soft main cache drift after 'pion/client-core/packages/sync/src/baz.pion' throttled",
            "\n".join(logs),
        )

    def soft_timeline(self, steps, whole_queue=False):
        """Plan each `(minute, path)` push from what the planner itself did for the ones before it: a run passes the
        groups it was planned and skips the rest. Each push has a merge_group run of its tree that passed what the
        path plans, or everything with `whole_queue` (then no history is read for tests, only for caches). Returns per push the groups planned, the logs and the main runs whose jobs were read."""
        runs, jobs, mg_runs, mg_trees, out = [], {}, [], {}, []
        start = 1800000000.0

        def ts(minute):
            return datetime.fromtimestamp(start + minute * 60, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

        for n, step in enumerate(steps):
            minute, path, *opts = step
            sha = self.commit(path)
            rid, mg_id, mg_sha = 10 + n, 200 + n, f"{n + 1:040x}"
            planned = set(ALL_KEYS) if whole_queue else self.planned(path)
            mg = self.base(mg_sha, id=mg_id, run_number=mg_id, event="merge_group",
                           head_branch=f"gh-readonly-queue/main/pr-{n}")
            mg_runs.insert(0, mg)
            mg_trees[mg_sha] = self.git("rev-parse", "HEAD^{tree}")
            jobs[mg_id] = _history_jobs(*(set(ALL_KEYS) - planned))
            if n == 0:
                got, logs = set(ALL_KEYS), []
                self.gets = []
            else:
                got, logs = self.run_main(runs, jobs=jobs, mg_runs=mg_runs, mg_trees=mg_trees,
                                          now_epoch=start + minute * 60)
            out.append((got, "\n".join(logs), [g for g in self.gets if isinstance(g, int) and g < 100]))
            rows = _history_jobs(*(set(ALL_KEYS) - got))
            run = self.base(sha, id=rid, run_number=rid, created_at=ts(minute), updated_at=ts(minute + 1))
            if "unclean" in opts:
                rows.append({"name": "pion-ui-gate", "status": "completed", "conclusion": "failure", "run_attempt": 1})
                run["conclusion"] = "failure"
            runs.insert(0, run)
            jobs[rid] = rows
        return out

    def test_soft_refresh_put_off_is_made_up_by_a_later_unrelated_push(self) -> None:
        core = "pion/client-core/packages/sync/src/owed.pion"
        soft = LINUX_CAS_GROUPS | CORE_CAS_GROUPS
        for name, steps, due in (
            ("one push later", [(0, "docs/a"), (23, core), (35, "docs/b"), (45, "docs/c")], 2),
            ("several pushes later", [(0, "docs/a"), (10, core), (18, "docs/b"), (26, "docs/c"), (40, "docs/d"),
                                      (45, "docs/e")], 4),
            ("behind an unrelated failure", [(0, "docs/a"), (10, core), (18, "docs/b"), (26, "docs/c", "unclean"),
                                             (40, "docs/d"), (45, "docs/e")], 4),
        ):
            for whole in (False, True):
                with self.subTest(name, whole_queue=whole):
                    out = self.soft_timeline(steps, whole)
                    for n, (got, logs, _) in enumerate(out[1:], 1):
                        # (a failed baseline proves no test passed: rules_sched, which no soft input seeds, runs too)
                        self.assertEqual(got & soft, soft if n == due else set(), (n, logs))
                    self.assertIn(f"client_core_test: run (refresh main cache after {core!r} changed", out[due][1])
                    if whole:
                        # From the baseline back to the push that changed it, each once. The writer itself is not asked.
                        self.assertEqual(out[due][2], [10 + n for n in range(due - 1, 0, -1)], out[due][1])

    def test_soft_refresh_owed_builds_only_the_core(self) -> None:
        # (its tests passed in the queue at the push that changed it: main saves the cache, and tests nothing again)
        core = "pion/client-core/packages/sync/src/owed.pion"
        self.soft_timeline([(0, "docs/a"), (23, core), (35, "docs/b")])
        self.assertEqual(self.queue_sha, self.git("rev-parse", "HEAD~1"))

    def test_soft_refresh_owed_by_one_group_leaves_the_others(self) -> None:
        # Only fullstack reads the station's packages. Its owed refresh runs neither the UI nor the core.
        station = "pion/station/packages/sessions_actors/src/owed.pion"
        out = self.soft_timeline([(0, "docs/a"), (23, station), (35, "docs/b"), (40, "docs/c")])
        self.assertEqual([got for got, _, _ in out[1:]], [set(), {"fullstack"}, set()], out)

    def test_clean_skips_read_no_history(self) -> None:
        # However long the chain, a push owing nothing reads its baseline alone: at a quick pace, after a refresh past
        # the lookback, and after days without a push.
        for steps in (
            [(3 * n, f"docs/quick-{n}") for n in range(22)],
            [(0, "docs/a"), (31, "pion/client-core/packages/sync/src/saved.pion"),
             *((62 + 10 * n, f"docs/slow-{n}") for n in range(20))],
            [(0, "docs/a"), (10, "docs/b"), (4000, "docs/c"), (4010, "docs/d")],
        ):
            out = self.soft_timeline(steps, whole_queue=True)
            for n, (got, logs, read) in enumerate(out[2:], 2):
                self.assertEqual(got, set(), (n, logs))
                self.assertEqual(read, [10 + n - 1], (n, logs))

    def test_soft_refresh_made_up_is_not_repeated(self) -> None:
        # While the change is recent, pushes read back to the run that saved it. Once the baseline began a window
        # after the run before the change ended, the baseline alone shows it saved.
        core = "pion/client-core/packages/sync/src/saved.pion"
        out = self.soft_timeline([(0, "docs/a"), (20, "docs/b"), (25, core), (32, "docs/c"), (35, "docs/d"),
                                  (40, "docs/e"), (52, "docs/f"), (60, "docs/g")], whole_queue=True)
        self.assertEqual([n for n, (got, _, _) in enumerate(out) if got], [0, 3], out)
        self.assertEqual([read for _, _, read in out[4:]], [[13], [14, 13], [15, 14, 13], [16]], out)

    def test_soft_refresh_owed_fails_open(self) -> None:
        import ci_plan_pion_ui as m
        core = "pion/client-core/packages/sync/src/owed.pion"
        writer = self.base(self.git("rev-parse", "HEAD"), id=48, run_number=48, updated_at="2027-01-15T07:45:00Z")
        between = self.base(self.commit(core), id=49, run_number=49, updated_at="2027-01-15T07:50:00Z")
        base = self.base(self.commit("docs/base"), created_at="2027-01-15T07:54:00Z", updated_at="2027-01-15T07:55:00Z")
        self.commit("docs/head")
        skip = _history_jobs(*ALL_KEYS)
        soft = LINUX_CAS_GROUPS | CORE_CAS_GROUPS
        ran = _history_jobs()
        mg = self.base("a" * 40, id=90, event="merge_group")
        trees = {mg["head_sha"]: self.git("rev-parse", "HEAD^{tree}")}
        for name, runs, jobs, expected in (
            ("throttled", [base, between, writer], {49: skip, 48: ran}, set()),
            ("the writer's jobs unreadable", [base, between, writer], {49: skip, 48: TimeoutError("slow")}, soft),
            ("no writer listed", [base, between], {49: skip}, set()),
            ("the change's run failed its own jobs", [base, dict(between, conclusion="failure"), writer],
             {49: [dict(j, conclusion="failure") for j in ran], 48: ran}, set()),
            ("no times said", [{k: v for k, v in r.items() if k not in ("created_at", "updated_at")}
                               for r in (base, between, writer)], {49: skip, 48: ran}, soft),
        ):
            got, logs = self.run_main(runs, jobs={50: skip, 90: ran, **jobs}, mg_runs=[mg], mg_trees=trees,
                                      now_epoch=1800000000.0)
            self.assertEqual(got, expected, (name, logs))
        # Exactly the window apart, the baseline's own plan would have refreshed. A second less, it may not have.
        edge = dict(writer, head_sha=writer["head_sha"])
        cache = {edge["head_sha"]: [core]}
        for ended, owed in (("2027-01-15T07:24:00Z", False), ("2027-01-15T07:24:01Z", True)):
            args = ("client_core_test", base, [dict(edge, updated_at=ended)], cache)
            self.assertIs(m._skip_may_owe_soft_refresh(*args, float("inf")), owed)
        self.assertIs(m._skip_may_owe_soft_refresh(*args, float("-inf")), True)
        self.assertIs(m._skip_may_owe_soft_refresh("host_win", *args[1:], float("inf")), False)

    def test_soft_cache_warm_lookback_past_five_skips(self) -> None:
        import ci_plan_pion_ui as m

        now_epoch = 1800000000.0  # 2027-01-15T08:00:00Z
        ts_1552s_ago = "2027-01-15T07:34:08Z"  # 25m 52s ago (< 1800s)
        ts_stale = "2027-01-15T07:30:00Z"  # Exactly 1800s ago
        skipped_groups = LINUX_CAS_GROUPS | CORE_CAS_GROUPS
        skip_jobs = _history_jobs(*skipped_groups)
        skip_timestamps = (
            "2027-01-15T07:38:00Z",
            "2027-01-15T07:42:00Z",
            "2027-01-15T07:46:00Z",
            "2027-01-15T07:50:00Z",
            "2027-01-15T07:54:00Z",
            "2027-01-15T07:58:00Z",
        )

        # Build 1 writer run (id=50) followed by 6 clean-skip push:main runs (id=51..56).
        writer_sha = self.git("rev-parse", "HEAD")
        skip_shas = [self.commit(f"docs/skip-{i}.md") for i in range(6)]
        soft_path = "pion/client-core/packages/sync/src/b3a5_soft.pion"
        self.commit(soft_path)
        tree = self.git("rev-parse", "HEAD^{tree}")
        mg_sha = "f7" * 20
        mg = self.base(mg_sha, id=140, run_number=140, event="merge_group", head_branch="gh-readonly-queue/main/pr-b3a5")

        def build_runs(writer_ts: str) -> tuple[list[dict], dict[int, list[dict]]]:
            runs = [
                self.base(skip_shas[i], id=51 + i, run_number=51 + i, updated_at=skip_timestamps[i])
                for i in range(5, -1, -1)
            ]
            runs.append(self.base(writer_sha, id=50, run_number=50, updated_at=writer_ts))
            jobs = {51 + i: skip_jobs for i in range(6)}
            jobs[50] = _history_jobs()
            jobs[140] = _history_jobs()
            return runs, jobs

        # (a) Clean baseline: writer at index 6 (behind 6 clean skips, 1552s < 1800s ago) stays warm via
        #     _recently_warmed_on_main; jobs_of caches each run_id.
        runs, jobs = build_runs(ts_1552s_ago)
        got, logs = self.run_main(runs, jobs=jobs, mg_runs=[mg], mg_trees={mg_sha: tree}, now_epoch=now_epoch)
        joined = "\n".join(logs)
        self.assertEqual(got, set(), logs)
        self.assertIn(
            f"web_build: soft main cache drift after {soft_path!r} throttled (warmed in main run 50 1552s ago < 1800s)",
            joined,
        )
        run_gets = [g for g in self.gets if isinstance(g, int)]
        self.assertEqual(len(run_gets), len(set(run_gets)), self.gets)

        # (a1) Unclean baseline (unrelated gate failure, writer at prior index 5 behind 5 earlier clean skips):
        #      stays warm via _prior_main_cache_state past the old 5-run window.
        unclean_runs = [dict(runs[0], conclusion="failure"), *runs[1:]]
        unclean_base_jobs = list(skip_jobs) + [
            {"name": "pion-ui-gate", "status": "completed", "conclusion": "failure"},
        ]
        unclean_jobs = dict(jobs)
        unclean_jobs[56] = unclean_base_jobs
        got_u, logs_u = self.run_main(
            unclean_runs, jobs=unclean_jobs, mg_runs=[mg], mg_trees={mg_sha: tree}, now_epoch=now_epoch,
        )
        self.assertEqual(got_u, set(), logs_u)
        self.assertIn(
            f"web_build: soft main cache drift after {soft_path!r} throttled (warmed in prior main run 50 1552s ago < 1800s)",
            "\n".join(logs_u),
        )
        run_gets_u = [g for g in self.gets if isinstance(g, int)]
        self.assertEqual(len(run_gets_u), len(set(run_gets_u)), self.gets)

        # (a2) Also verify _recently_warmed_on_main itself finds writer at index 5 (b3a5) and up to 15 (16th run),
        #      and stops at index 16 (17th run).
        non_warm = [
            self.base(writer_sha, id=70 - i, run_number=70 - i, updated_at="2027-01-15T07:55:00Z")
            for i in range(16)
        ]
        writer_run = self.base(writer_sha, id=50, run_number=50, updated_at=ts_1552s_ago)
        warm_jobs = {r["id"]: skip_jobs for r in non_warm}
        warm_jobs[50] = _history_jobs()
        self.assertEqual(
            m._recently_warmed_on_main(
                "web_build", non_warm[:5] + [writer_run], "o/r", 100, 100,
                warm_jobs.__getitem__, {writer_sha: []}, now_epoch, float("inf"),
            ),
            (50, 1552.0),
        )
        self.assertEqual(
            m._recently_warmed_on_main(
                "web_build", non_warm[:15] + [writer_run], "o/r", 100, 100,
                warm_jobs.__getitem__, {writer_sha: []}, now_epoch, float("inf"),
            ),
            (50, 1552.0),
        )
        self.assertIsNone(
            m._recently_warmed_on_main(
                "web_build", non_warm[:16] + [writer_run], "o/r", 100, 100,
                warm_jobs.__getitem__, {writer_sha: []}, now_epoch, float("inf"),
            )
        )

        # (b) Negative control: age >= 1800s still refreshes all soft-dirty groups even behind 6 clean skips.
        runs_stale, jobs_stale = build_runs(ts_stale)
        got_stale, logs_stale = self.run_main(
            runs_stale, jobs=jobs_stale, mg_runs=[mg], mg_trees={mg_sha: tree}, now_epoch=now_epoch,
        )
        self.assertEqual(got_stale, skipped_groups, logs_stale)

        # (c) Negative control: hard seed change (TOOLCHAIN) still refreshes immediately even with writer 1552s ago.
        self.commit("pion/app/TOOLCHAIN")
        hard_tree = self.git("rev-parse", "HEAD^{tree}")
        mg_hard_sha = "f8" * 20
        mg_hard = self.base(mg_hard_sha, id=141, run_number=141, event="merge_group", head_branch="gh-readonly-queue/main/pr-hard")
        jobs_hard = dict(jobs)
        jobs_hard[141] = _history_jobs()
        got_hard, logs_hard = self.run_main(
            runs, jobs=jobs_hard, mg_runs=[mg_hard], mg_trees={mg_hard_sha: hard_tree}, now_epoch=now_epoch,
        )
        self.assertEqual(got_hard, skipped_groups | {"host_win"}, logs_hard)

        # (d) choose_baseline keeps MAIN_RUNS_LOOKED_AT == 5 (not widened to CACHE_WARM_RUNS_LOOKED_AT == 16).
        self.assertEqual(m.MAIN_RUNS_LOOKED_AT, 5)
        self.assertEqual(m.CACHE_WARM_RUNS_LOOKED_AT, 16)
        cancelled = [
            self.base(writer_sha, id=80 - i, run_number=80 - i, conclusion="cancelled")
            for i in range(5)
        ]
        valid = self.base(writer_sha, id=70, run_number=70)
        base_found, _, passed_over, _ = choose_baseline(
            cancelled + [valid], lambda rid: [{"name": "x", "steps": []}], "o/r", 100, 100,
        )
        self.assertIsNone(base_found)
        self.assertEqual(len(passed_over), 5)

        # (e) main_push fetches push:main listing with per_page=30.
        listing_paths: list[str] = []
        old_env, old_gh, old_cwd = dict(os.environ), m._gh, os.getcwd()
        try:
            os.environ.update({
                "GITHUB_RUN_ATTEMPT": "1",
                "GITHUB_REPOSITORY": "o/r",
                "GITHUB_TOKEN": "t",
                "GITHUB_RUN_ID": "100",
                "GITHUB_RUN_NUMBER": "100",
                "GITHUB_SHA": self.git("rev-parse", "HEAD"),
            })

            def capture_gh(api, path, token, deadline):
                if "event=push" in path:
                    listing_paths.append(path)
                return {"workflow_runs": []}

            m._gh = capture_gh
            os.chdir(self.tmp)
            m.main_push(".github/workflows/pion-ui.yml", lambda _msg: None, now_epoch=now_epoch)
        finally:
            os.chdir(old_cwd)
            m._gh = old_gh
            os.environ.clear()
            os.environ.update(old_env)
        self.assertEqual(len(listing_paths), 1)
        self.assertIn("per_page=30", listing_paths[0])

    def test_main_cache_refresh_reads_the_baseline_past_any_window(self) -> None:
        # A client-core change, then more doc-only commits than the ancestor window (none of them a finished push:
        # main), with a same-tree merge_group green for every group: main's CAS was last saved at the baseline,
        # before the change, so both client-core jobs run.
        import ci_plan_pion_ui as m
        base = self.git("rev-parse", "HEAD")
        self.commit("pion/client-core/packages/sync/src/foo.pion")
        for i in range(m.ANCESTOR_MG_DEPTH):
            self.commit(f"docs/n{i}.md")
        tree = self.git("rev-parse", "HEAD^{tree}")
        mg_sha = "8" * 40
        mg = self.base(mg_sha, id=99, run_number=99, event="merge_group", head_branch="gh-readonly-queue/main/pr-w")
        got, logs = self.run_main(
            [self.base(base, id=60, run_number=60)],
            jobs={60: _history_jobs(), 99: _history_jobs()},
            mg_runs=[mg],
            mg_trees={mg_sha: tree},
        )
        self.assertEqual(got, LINUX_CAS_GROUPS | CORE_CAS_GROUPS, logs)
        self.assertIn(
            "client_core_test: run (refresh main cache after 'pion/client-core/packages/sync/src/foo.pion' changed; "
            "merge_group does not save main caches)",
            "\n".join(logs),
        )

        # Once a push: main after the change has finished client_core_test, docs alone skip every group.
        refreshed = self.git("rev-parse", "HEAD")
        self.commit("docs/after.md")
        tree = self.git("rev-parse", "HEAD^{tree}")
        mg_sha = "9" * 40
        mg = self.base(mg_sha, id=100, run_number=100, event="merge_group", head_branch="gh-readonly-queue/main/pr-x")
        got, logs = self.run_main(
            [self.base(refreshed, id=61, run_number=61)],
            jobs={61: _history_jobs(), 100: _history_jobs()},
            mg_runs=[mg],
            mg_trees={mg_sha: tree},
        )
        self.assertEqual(got, set(), logs)

    def test_main_cache_refresh_fails_open_without_a_verified_baseline(self) -> None:
        import ci_plan_pion_ui as m
        from unittest.mock import patch
        seeds = set(m.MAIN_CACHE_SEED_INPUTS)
        self.commit("docs/a.md")
        tree = self.git("rev-parse", "HEAD^{tree}")
        mg_sha = "e" * 40
        mg = self.base(mg_sha, id=101, run_number=101, event="merge_group", head_branch="gh-readonly-queue/main/pr-y")
        # 1. main has runs, but none is a baseline (all cancelled before any job): every cache-seeding group runs.
        cancelled = self.base(self.shas[2], id=70, run_number=70, conclusion="cancelled")
        got, logs = self.run_main([cancelled], jobs={70: [], 101: _history_jobs()}, mg_runs=[mg], mg_trees={mg_sha: tree})
        self.assertEqual(got, seeds, logs)
        self.assertIn(
            "client_core_test: run (refresh main cache (no verified main baseline); merge_group does not save main caches)",
            "\n".join(logs),
        )
        # 2. A baseline whose commit is not an ancestor of this one: the same.
        stranger = self.base("f" * 40, id=71, run_number=71)
        got, logs = self.run_main([stranger], jobs={71: _history_jobs(), 101: _history_jobs()}, mg_runs=[mg], mg_trees={mg_sha: tree})
        self.assertEqual(got, seeds, logs)
        # 3. No run of main at all and its history cannot be read: the same.
        with patch.object(m, "_recent_cache_seed_paths", return_value=None):
            got, logs = self.run_main([], jobs={101: _history_jobs()}, mg_runs=[mg], mg_trees={mg_sha: tree})
        self.assertEqual(got, seeds, logs)
        self.assertIn(
            "client_core_test: run (refresh main cache (main's history cannot be read); merge_group does not save main caches)",
            "\n".join(logs),
        )

    def test_main_cache_refresh_after_a_baseline_that_did_not_finish_the_group(self) -> None:
        # The baseline's client_core_test was cancelled or failed, so it may have saved no CAS: docs alone and a
        # same-tree merge_group green for every group still run it.
        base = self.git("rev-parse", "HEAD")
        self.commit("docs/b.md")
        tree = self.git("rev-parse", "HEAD^{tree}")
        for n, conclusion in enumerate(("cancelled", "failure")):
            jobs = _history_jobs()
            for j in jobs:
                if j["name"] in GROUP_RUNS["client_core_test"]:
                    j["conclusion"] = conclusion
            mg_sha = str(n + 5) * 40
            mg = self.base(mg_sha, id=102 + n, run_number=102 + n, event="merge_group", head_branch=f"gh-readonly-queue/main/pr-z{n}")
            got, logs = self.run_main(
                [self.base(base, id=72 + n, run_number=72 + n, conclusion="failure")],
                jobs={72 + n: jobs, 102 + n: _history_jobs()},
                mg_runs=[mg],
                mg_trees={mg_sha: tree},
            )
            self.assertEqual(got, {"client_core_test"}, logs)
            self.assertIn(
                f"client_core_test: run (refresh main cache (baseline run {72 + n} did not finish client_core_test); "
                "merge_group does not save main caches)",
                "\n".join(logs),
            )

    def test_main_cache_refresh_after_a_baseline_cancelled_past_its_plan(self) -> None:
        import ci_plan_pion_ui as m
        seeds = set(m.MAIN_CACHE_SEED_INPUTS)
        # 1. The baseline (at a client-core change) was cancelled after its plan began: every job after the plan was
        #    skipped, each as one skipped as planned looks, and saved nothing. Docs alone and a same-tree merge_group
        #    green for every group still run each cache-seeding group.
        base = self.commit("pion/client-core/src/foo.pion")
        self.commit("docs/next.md")
        tree = self.git("rev-parse", "HEAD^{tree}")
        jobs = _history_jobs(*ALL_KEYS)
        for j in jobs:
            if j["name"] == "plan":
                j["conclusion"] = "cancelled"
                j["started_at"] = "2026-12-15T00:00:00Z"
        mg_sha = "a1" * 20
        mg = self.base(mg_sha, id=99, run_number=99, event="merge_group", head_branch="gh-readonly-queue/main/pr-c1")
        got, logs = self.run_main(
            [self.base(base, id=60, run_number=60, conclusion="cancelled")],
            jobs={60: jobs, 99: _history_jobs()},
            mg_runs=[mg],
            mg_trees={mg_sha: tree},
        )
        self.assertEqual(got, seeds, logs)
        self.assertIn(
            "client_core_test: run (refresh main cache (baseline run 60 did not finish client_core_test); "
            "merge_group does not save main caches)",
            "\n".join(logs),
        )

        # 2. A clean baseline that skipped every group as planned (its run and plan succeeded, its first attempt):
        #    its skips are taken as planned, so docs alone skip every group.
        base = self.git("rev-parse", "HEAD")
        self.commit("docs/next2.md")
        tree = self.git("rev-parse", "HEAD^{tree}")
        mg_sha = "b2" * 20
        mg = self.base(mg_sha, id=100, run_number=100, event="merge_group", head_branch="gh-readonly-queue/main/pr-c2")
        got, logs = self.run_main(
            [self.base(base, id=61, run_number=61)],
            jobs={61: _history_jobs(*ALL_KEYS), 100: _history_jobs()},
            mg_runs=[mg],
            mg_trees={mg_sha: tree},
        )
        self.assertEqual(got, set(), logs)

    def test_rerun_warms_caches_but_never_proves_tests_passed(self) -> None:
        prior = self.base(self.shas[-1], id=40, run_number=40, created_at="2027-01-15T07:40:00Z")
        base = self.base(self.commit("docs/base.md"), run_attempt=2, created_at="2027-01-15T07:50:00Z")
        self.commit("docs/head.md")
        mg = self.base("a" * 40, id=90, event="merge_group")
        match = dict(mg_runs=[mg], mg_trees={mg["head_sha"]: self.git("rev-parse", "HEAD^{tree}")},
                     now_epoch=1800000000.0)
        # Only the client-core writer ran. The other groups need an earlier writer.
        skipped = set(ALL_KEYS) - {"client_core_test"}
        jobs = {40: _history_jobs(), 50: [dict(j, run_attempt=2) for j in _history_jobs(*skipped)],
                90: _history_jobs()}
        got, logs = self.run_main([base], jobs=jobs, **match)
        self.assertEqual(got, skipped, logs)
        for attempt in (1, 2):
            got, logs = self.run_main([base, dict(prior, run_attempt=attempt)], jobs=jobs, **match)
            self.assertEqual(got, set(), logs)
            self.assertEqual(self.gets.count(40), 1)
        for conclusion in ("cancelled", "failure"):
            bad_plan = [dict(j, conclusion=conclusion) if j["name"] == "plan" else j for j in jobs[50]]
            got, logs = self.run_main([base, prior], jobs={**jobs, 50: bad_plan}, **match)
            self.assertEqual(got, skipped, logs)
            for attempt in (1, 2):
                failed = [dict(j, run_attempt=attempt) for j in jobs[50]]
                for job in failed:
                    if job["name"] in GROUP_RUNS["client_core_test"]:
                        job["conclusion"] = conclusion
                got, logs = self.run_main([dict(base, run_attempt=attempt, conclusion=conclusion), prior],
                                          jobs={**jobs, 50: failed}, **match)
                self.assertEqual(got, {"client_core_test"}, logs)

        base["head_sha"] = self.commit("pion/app/TOOLCHAIN")
        self.commit("docs/after-pin.md")
        match["mg_trees"][mg["head_sha"]] = self.git("rev-parse", "HEAD^{tree}")
        got, logs = self.run_main([base, prior], jobs=jobs, **match)
        self.assertEqual(got, skipped - {"rules_sched"}, logs)
        jobs[50] = [dict(j, run_attempt=2) for j in _history_jobs("rules_sched")]
        got, logs = self.run_main([base, prior], jobs=jobs, **match)
        self.assertEqual(got, set(), logs)
        got, logs = self.run_main([base, prior], jobs=jobs)
        self.assertEqual(got, set(ALL_KEYS), logs)

    def test_rerun_freshness_requires_creation_time_and_ancestor(self) -> None:
        base = self.base(self.commit("docs/base.md"), updated_at="2027-01-15T07:59:00Z")
        self.commit("pion/app/packages/sfapp/src/a.pion")
        mg = self.base("b" * 40, id=90, event="merge_group")
        jobs = {40: [dict(j, run_attempt=2) for j in _history_jobs()],
                50: _history_jobs(*LINUX_CAS_GROUPS), 90: _history_jobs()}
        for sha, created, expected in (
            (self.shas[-1], "2027-01-15T07:30:01Z", set()),
            (self.shas[-1], "2027-01-15T07:30:00Z", LINUX_CAS_GROUPS),
            (self.shas[-1], None, LINUX_CAS_GROUPS),
            ("f" * 40, "2027-01-15T07:55:00Z", LINUX_CAS_GROUPS),
        ):
            prior = self.base(sha, id=40, run_number=40, run_attempt=2, created_at=created,
                              updated_at="2027-01-15T07:58:00Z")
            got, logs = self.run_main([base, prior], jobs=jobs, mg_runs=[mg],
                                      mg_trees={mg["head_sha"]: self.git("rev-parse", "HEAD^{tree}")},
                                      now_epoch=1800000000.0)
            self.assertEqual(got, expected, logs)

    def test_main_cache_prior_warmed_skips_unrelated_baseline_failure(self) -> None:
        # 1. Baseline failed on an unrelated job and skipped all cache-seeding groups,
        #    while an earlier attempt-1 push:main run within 24h actually warmed them with no hard/soft seed changes.
        #    Same-tree merge_group passed everything -> all cache-seeding groups stay skipped!
        now_epoch = 1800000000.0  # 2027-01-15T08:00:00Z
        prior_sha = self.git("rev-parse", "HEAD")
        base_sha = self.commit("docs/unrelated-base.md")
        self.commit("docs/head-after-flake.md")
        tree = self.git("rev-parse", "HEAD^{tree}")
        base_jobs = _history_jobs(*ALL_KEYS)
        base_jobs.append({"name": "pion-ui-gate", "status": "completed", "conclusion": "failure"})
        mg_sha = "c3" * 20
        mg = self.base(mg_sha, id=110, run_number=110, event="merge_group", head_branch="gh-readonly-queue/main/pr-u1")
        got, logs = self.run_main(
            [
                self.base(base_sha, id=70, run_number=70, conclusion="failure", updated_at="2027-01-15T07:50:00Z"),
                self.base(prior_sha, id=69, run_number=69, conclusion="success", updated_at="2027-01-15T06:00:00Z"),
            ],
            jobs={70: base_jobs, 69: _history_jobs(), 110: _history_jobs()},
            mg_runs=[mg],
            mg_trees={mg_sha: tree},
            now_epoch=now_epoch,
        )
        self.assertEqual(got, set(), logs)
        self.assertIn("host_win: main cache still clean (verified in prior main run 69", "\n".join(logs))

        # 2. The cache-seeding group itself failed in baseline (not skipped) -> still fail-open and refreshes it
        #    even though prior run 69 warmed it.
        base_fail_self = _history_jobs("ui_check", "host_win", "web_build")
        for j in base_fail_self:
            if j["name"] in GROUP_RUNS["client_core_test"]:
                j["conclusion"] = "failure"
        got, logs = self.run_main(
            [
                self.base(base_sha, id=71, run_number=71, conclusion="failure", updated_at="2027-01-15T07:50:00Z"),
                self.base(prior_sha, id=69, run_number=69, conclusion="success", updated_at="2027-01-15T06:00:00Z"),
            ],
            jobs={71: base_fail_self, 69: _history_jobs(), 110: _history_jobs()},
            mg_runs=[mg],
            mg_trees={mg_sha: tree},
            now_epoch=now_epoch,
        )
        self.assertEqual(got, {"client_core_test"}, logs)
        self.assertIn("baseline run 71 did not finish client_core_test", "\n".join(logs))

        # 3. Prior main run warmed groups, baseline failed on an unrelated job and skipped them,
        #    AND a hard cache seed input (pion/ui/pion.lock) changed between prior_sha and HEAD -> refreshes affected groups!
        prior_sha_3 = self.git("rev-parse", "HEAD")
        base_sha_3 = self.commit("pion/ui/pion.lock")
        self.commit("docs/after-lock.md")
        tree_3 = self.git("rev-parse", "HEAD^{tree}")
        mg_sha_3 = "c4" * 20
        mg_3 = self.base(mg_sha_3, id=111, run_number=111, event="merge_group", head_branch="gh-readonly-queue/main/pr-u2")
        got, logs = self.run_main(
            [
                self.base(base_sha_3, id=72, run_number=72, conclusion="failure", updated_at="2027-01-15T07:50:00Z"),
                self.base(prior_sha_3, id=68, run_number=68, conclusion="success", updated_at="2027-01-15T06:00:00Z"),
            ],
            jobs={72: base_jobs, 68: _history_jobs(), 111: _history_jobs()},
            mg_runs=[mg_3],
            mg_trees={mg_sha_3: tree_3},
            now_epoch=now_epoch,
        )
        self.assertEqual(got, LINUX_CAS_GROUPS | {"host_win"}, logs)

        # 4. Prior main run warmed client_core_test > 30m ago (within 24h) and a soft cache seed input changed
        #    between prior_sha and HEAD -> refreshes client_core_test; when warmed < 30m ago -> throttled (skipped).
        prior_sha_4 = self.git("rev-parse", "HEAD")
        base_sha_4 = self.commit("pion/client-core/packages/sync/src/soft_drift.pion")
        self.commit("docs/after-soft.md")
        tree_4 = self.git("rev-parse", "HEAD^{tree}")
        mg_sha_4 = "c5" * 20
        mg_4 = self.base(mg_sha_4, id=112, run_number=112, event="merge_group", head_branch="gh-readonly-queue/main/pr-u3")
        got_stale, logs_stale = self.run_main(
            [
                self.base(base_sha_4, id=73, run_number=73, conclusion="failure", updated_at="2027-01-15T07:55:00Z"),
                self.base(prior_sha_4, id=67, run_number=67, conclusion="success", updated_at="2027-01-15T07:15:00Z"),
            ],
            jobs={73: base_jobs, 67: _history_jobs(), 112: _history_jobs()},
            mg_runs=[mg_4],
            mg_trees={mg_sha_4: tree_4},
            now_epoch=now_epoch,
        )
        self.assertEqual(got_stale, LINUX_CAS_GROUPS | CORE_CAS_GROUPS, logs_stale)

        got_fresh, logs_fresh = self.run_main(
            [
                self.base(base_sha_4, id=74, run_number=74, conclusion="failure", updated_at="2027-01-15T07:55:00Z"),
                self.base(prior_sha_4, id=66, run_number=66, conclusion="success", updated_at="2027-01-15T07:50:00Z"),
            ],
            jobs={74: base_jobs, 66: _history_jobs(), 112: _history_jobs()},
            mg_runs=[mg_4],
            mg_trees={mg_sha_4: tree_4},
            now_epoch=now_epoch,
        )
        self.assertEqual(got_fresh, set(), logs_fresh)
        self.assertIn("soft main cache drift after 'pion/client-core/packages/sync/src/soft_drift.pion' throttled", "\n".join(logs_fresh))

        # 5. Foundational cache seed input with dirty-baseline lookback: refreshes however lately the prior main run warmed.
        prior_sha_5 = self.git("rev-parse", "HEAD")
        base_sha_5 = self.commit("pion/client-core/packages/store/src/foundational_drift.pion")
        self.commit("docs/after-foundational.md")
        tree_5 = self.git("rev-parse", "HEAD^{tree}")
        mg_sha_5 = "c6" * 20
        mg_5 = self.base(mg_sha_5, id=113, run_number=113, event="merge_group", head_branch="gh-readonly-queue/main/pr-u4")
        for prior_ts in ("2027-01-15T07:45:00Z", "2027-01-15T07:55:00Z"):
            got_f, logs_f = self.run_main(
                [
                    self.base(base_sha_5, id=75, run_number=75, conclusion="failure", updated_at="2027-01-15T07:57:00Z"),
                    self.base(prior_sha_5, id=65, run_number=65, conclusion="success", updated_at=prior_ts),
                ],
                jobs={75: base_jobs, 65: _history_jobs(), 113: _history_jobs()},
                mg_runs=[mg_5],
                mg_trees={mg_sha_5: tree_5},
                now_epoch=now_epoch,
            )
            self.assertEqual(got_f, {"client_core_test"}, (prior_ts, logs_f))

    def test_schedule_lazy_skip_and_warm(self) -> None:
        import ci_plan_pion_ui as m
        head = self.git("rev-parse", "HEAD")
        now_epoch = 1800000000.0
        fresh_ts = "2027-01-14T00:00:00Z"  # ~2 days before now_epoch (within 5d)
        stale_ts = "2027-01-01T00:00:00Z"  # > 10 days before now_epoch (> 5d)

        # (a round 23h ago that ran every test and passed)
        whole = self.base(head, id=180, run_number=80, event="schedule", created_at="2027-01-14T09:00:00Z")

        def run_sched(runs, jobs_by_id=None, sha=None, fail=None, full=(whole,)):
            jobs_by_id = {180: _history_jobs(), **(jobs_by_id or {})}

            def gh(api, path, token, deadline):
                if fail:
                    raise fail
                if "/jobs?" in path:
                    rid = int(path.split("/")[-2])
                    rows = jobs_by_id[rid]
                    return {"total_count": len(rows), "jobs": rows}
                event = re.search(r"[?&]event=(\w+)", path)
                if event is None:
                    # (a page lists no run of the day before on main: the full rounds are asked for by event)
                    return {"workflow_runs": [r for r in runs if r["id"] not in (180, 181)]}
                if full is None:
                    raise TimeoutError("api down")
                return {"workflow_runs": [r for r in [*runs, *full] if r["event"] == event[1]]}

            env = {"GITHUB_REPOSITORY": "o/r", "GITHUB_TOKEN": "t", "GITHUB_RUN_ID": "200", "GITHUB_SHA": sha or head}
            old_env, old_gh, old_cwd = dict(os.environ), m._gh, os.getcwd()
            logs: list[str] = []
            try:
                os.environ.update(env)
                m._gh = gh
                os.chdir(self.tmp)
                try:
                    res = m.schedule_plan(".github/workflows/pion-ui.yml", logs.append, now_epoch=now_epoch)
                except Exception as e:
                    logs.append(repr(e))
                    res = {k: (k in m.SCHEDULE_WARM_GROUPS) for k in ALL_KEYS}
            finally:
                os.chdir(old_cwd)
                m._gh = old_gh
                os.environ.clear()
                os.environ.update(old_env)
            return {k for k, v in res.items() if v}, logs

        # 1. Fresh push at HEAD that actually ran all jobs -> skip all (including client_core_contract).
        got, logs = run_sched(
            [self.base(head, id=150, run_number=150, updated_at=fresh_ts)],
            {150: _history_jobs()},
        )
        self.assertEqual(got, set(), logs)

        # A passing push that ran out of save time still counts for reuse. Only its cache group needs a warm run.
        for job, group in (("pion-ui-check", "ui_check"), ("pion-app-sfpages", "ui_suites"),
                           ("pion-app-replay-flows", "ui_suites")):
            for status in ("success", "skipped"):
                jobs = _history_jobs()
                writer = next(j for j in jobs if j["name"] == job)
                writer["steps"].append({"name": "CAS save skipped (budget)", "conclusion": status})
                self.assertTrue(m._cache_group_warmed(group, jobs), job)
                got, logs = run_sched([self.base(head, id=150, run_number=150, updated_at=fresh_ts)], {150: jobs})
                self.assertEqual(got, {group} if status == "success" else set(), (job, logs))

        # 2. Fresh push at HEAD that SKIPPED all groups (e.g., reused merge_group) does NOT count as warmed -> warm all cache-writing groups!
        got, logs = run_sched(
            [self.base(head, id=150, run_number=150, updated_at=fresh_ts)],
            {150: _history_jobs(*ALL_KEYS)},
        )
        self.assertEqual(got, set(m.SCHEDULE_WARM_GROUPS), logs)
        self.assertNotIn("client_core_contract", got)

        # 3. Fresh schedule run at HEAD that warmed only cache-writing ui_suites jobs (motion jobs skipped) counts as warmed!
        sched_jobs = _history_jobs()
        for j in sched_jobs:
            if j["name"].startswith(("pion-app-ui-motion", "pion-app-pages-motion", "pion-client-core-contract")):
                j["conclusion"] = "skipped"
                j["steps"] = []
        got, logs = run_sched(
            [self.base(head, id=151, run_number=151, event="schedule", updated_at=fresh_ts)],
            {151: sched_jobs},
        )
        self.assertEqual(got, set(), logs)

        # 4. Fresh push at shas[1], followed by UI edit at shas[2] (HEAD) -> warms ONLY UI-affected cache-writing groups!
        got, logs = run_sched(
            [self.base(self.shas[1], id=150, run_number=150, updated_at=fresh_ts)],
            {150: _history_jobs()},
        )
        self.assertEqual(got, {"ui_check", "ui_smoke", "ui_suites", "host", "host_win", "fullstack", "web_build"}, logs)

        # 5. Stale run (> 5 days old) -> warm all cache-writing groups.
        got, logs = run_sched(
            [self.base(head, id=150, run_number=150, updated_at=stale_ts)],
            {150: _history_jobs()},
        )
        self.assertEqual(got, set(m.SCHEDULE_WARM_GROUPS), logs)

        # A day without a round that ran every test of the client core and passed -> its tests run, whatever its cache.
        def full(**change):
            return [{**whole, **change}]

        fresh = [self.base(head, id=150, run_number=150, updated_at=fresh_ts)]
        tests = _history_jobs()
        for n, (rounds, jobs, want) in enumerate([
            (full(), tests, False), (full(event="workflow_dispatch"), tests, False),
            (full(created_at="2027-01-14T08:00:00Z"), tests, False), ([], tests, True),
            # (over a day ago, however lately it ended)
            (full(created_at="2027-01-14T07:59:59Z", updated_at="2027-01-15T07:00:00Z"), tests, True),
            # (a push may run no test, and pass)
            (full(event="push"), tests, True), (full(run_attempt=2), tests, True), (full(head_branch="fix/a"), tests, True),
            (full(status="in_progress"), tests, True), (full(created_at=None), tests, True),
            (full(), _history_jobs("client_core_test"), True),
            (full(), [dict(j, conclusion="failure") if j["name"] == "pion-client-core-test" else j for j in tests], True),
            # (another of its jobs failing takes nothing from it)
            (full(conclusion="failure"), [dict(j, conclusion="failure") if j["name"] == "pion-ui-check" else j for j in tests], False),
            # (a failed round hides no earlier one that passed)
            ([{**whole, "id": 181, "run_number": 81}, *full()], tests, False),
            (None, tests, True),
        ]):
            with self.subTest(n):
                bad = [dict(j, conclusion="failure") for j in tests]
                got, logs = run_sched(fresh, {150: _history_jobs(), 180: jobs, 181: bad}, full=rounds)
                self.assertEqual(got, {"client_core_test"} if want else set(), logs)

        # 6. API error or HEAD mismatch -> fail-open warm all cache-writing groups.
        got, logs = run_sched([], fail=TimeoutError("api down"))
        self.assertEqual(got, set(m.SCHEDULE_WARM_GROUPS), logs)
        got, logs = run_sched([self.base(head, id=150, run_number=150, updated_at=fresh_ts)], {150: _history_jobs()}, sha="f" * 40)
        self.assertEqual(got, set(m.SCHEDULE_WARM_GROUPS), logs)

    def test_realsize_and_fullstack_skips(self) -> None:
        a, b = self.pair()
        for groups in [ALL_KEYS, ("ui_suites", "fullstack"), ("fullstack",), ("ui_suites",)]:
            got, logs = self.run_main([b, a], {40: _history_jobs(), 50: _history_jobs(*groups)})
            self.assertEqual(got, set(), logs)
            self.assertEqual(self.gets, ["listing", 50, 40])
        # (a job of one group that did not pass is that group's alone to run again)
        for g, name in [("fullstack", "pion-app-fullstack"), ("ui_suites", "pion-app-realsize")]:
            for c in ("failure", "cancelled"):
                jobs = _history_jobs()
                next(j for j in jobs if j["name"] == name)["conclusion"] = c
                got, logs = self.run_main([b, a], {40: _history_jobs(), 50: jobs})
                self.assertIn(g, got, (name, c, logs))

    def test_both_runs_and_plans_must_succeed_once(self) -> None:
        a, b = self.pair()
        jobs = {40: _history_jobs(), 50: _history_jobs("host")}
        for run in (a, b):
            for bad in (dict(conclusion="failure"), dict(conclusion="cancelled"), dict(run_attempt=2),
                        dict(run_attempt=None), dict(status="in_progress")):
                runs = [dict(r, **bad) if r is run else r for r in (b, a)]
                got, logs = self.run_main(runs, jobs)
                self.assertIn("host", got, (runs, logs))
                self.assertNotIn(40, self.gets)
            rid = run["id"]
            plan, *rest = jobs[rid]
            missing = dict(rest[-1])
            del missing["run_attempt"]
            got, logs = self.run_main([b, a], {**jobs, rid: [plan, *rest[:-1], missing]})
            self.assertEqual(got, {"host"}, logs)
            for bad in ([], [plan, plan], [dict(plan, conclusion="skipped")], [dict(plan, steps=[])],
                        [dict(plan, steps=plan["steps"] * 2)], [dict(plan, run_attempt=2)],
                        [dict(plan, steps=[{"name": PLAN_STEP, "conclusion": "skipped"}])]):
                got, logs = self.run_main([b, a], {**jobs, rid: bad + rest})
                self.assertEqual(got, {"host"}, logs)
        for n in (45, 55):
            cancelled = dict(a, id=n, run_number=n, conclusion="cancelled")
            got, logs = self.run_main([b, cancelled, a], {**jobs, n: []})
            self.assertIn("host", got, logs)
            self.assertNotIn(40, self.gets)

    def test_reuse_needs_strict_ancestry_and_one_complete_listing(self) -> None:
        a, b = self.pair()
        jobs = {40: _history_jobs(), 50: _history_jobs("host")}
        head = self.git("rev-parse", "HEAD")
        self.git("checkout", "-q", "--detach", a["head_sha"])
        side = self.commit("docs/side")
        self.git("checkout", "-q", head)
        for bad in [dict(head_sha=sha) for sha in (head, b["head_sha"], side, "f" * 40, "bad")] + [
            dict(id=50), dict(run_number=50), dict(head_branch="dev"), dict(path="other.yml"),
            dict(event="pull_request"), dict(head_repository={"full_name": "fork/r"}),
        ]:
            got, logs = self.run_main([b, dict(a, **bad)], jobs)
            self.assertEqual(got, {"host"}, (bad, logs))
            self.assertEqual(self.gets, ["listing", 50])
        got, logs = self.run_main([b], jobs)
        self.assertEqual(got, {"host"}, logs)
        self.assertEqual(self.gets, ["listing", 50])
        for failure in (TimeoutError("deadline"), {"total_count": len(jobs[40]) + 1, "jobs": jobs[40]}):
            got, logs = self.run_main([b, a], {**jobs, 40: failure})
            self.assertEqual(got, {"host"}, logs)
            self.assertEqual(self.gets, ["listing", 50, 40])
        from unittest.mock import patch
        with patch("ci_plan_pion_ui.MAIN_DEADLINE_S", 0):
            got, logs = self.run_main([b, a], jobs)
        self.assertEqual(got, {"host"}, logs)
        self.assertEqual(self.gets, ["listing", 50])

    def test_reuse_skips_tolerates_out_of_order_run_numbers_and_rejects_forks(self) -> None:
        # Linear history: older -> base -> out_of_order_newer -> HEAD.
        older = self.commit("docs/older.md")
        base_sha = self.commit("docs/base.md")
        newer_sha = self.commit("docs/newer.md")
        head_sha = self.commit("docs/head.md")

        r_older = self.base(older, id=40, run_number=40)
        r_newer_ooo = self.base(newer_sha, id=49, run_number=49)
        r_base = self.base(base_sha, id=50, run_number=50)

        jobs = {
            40: _history_jobs(),
            49: _history_jobs("host"),
            50: _history_jobs("host"),
        }
        got, logs = self.run_main([r_base, r_newer_ooo, r_older], jobs, sha=head_sha)
        self.assertEqual(got, set(), logs)
        self.assertEqual(self.gets, ["listing", 50, 40])
        self.assertIn("host: skip (passed in run 40, skipped as planned in run 50", "\n".join(logs))

        # True fork (side commit branched off older) must still fail open.
        self.git("checkout", "-q", "--detach", older)
        side_sha = self.commit("docs/side-ooo.md")
        self.git("checkout", "-q", head_sha)
        r_side = self.base(side_sha, id=49, run_number=49)
        got_side, logs_side = self.run_main([r_base, r_side, r_older], jobs, sha=head_sha)
        self.assertEqual(got_side, {"host"}, logs_side)
        self.assertEqual(self.gets, ["listing", 50])

    def test_missing_or_mixed_matrix_evidence_is_local_to_the_group(self) -> None:
        a, b = self.pair()
        jobs = {40: _history_jobs(), 50: _history_jobs("ui_suites", "host")}
        for rid, name in [(40, "pion-app-ui-motion (2/2)"), (50, "pion-app-ui-motion")]:
            row = next(j for j in jobs[rid] if j["name"] == name)
            rest = [j for j in jobs[rid] if j is not row]
            for bad in ([], [row, row], [dict(row, steps=None)], [dict(row, steps=[{}])],
                        [dict(row, steps=[{"conclusion": "failure"}])], [dict(row, conclusion="cancelled")],
                        [dict(row, status="queued")], [dict(row, name="pion-app-ui-motion (3/2)")]):
                got, logs = self.run_main([b, a], {**jobs, rid: rest + bad})
                self.assertIn("ui_suites", got, logs)
                if bad and bad[0].get("status") == "completed" and bad[0]["conclusion"] != "cancelled":
                    self.assertNotIn("host", got, logs)
        for rid, other, name in [(50, 40, "pion-app-ui-motion (1/2)"), (40, 50, "pion-app-ui-motion")]:
            mixed = jobs[rid] + [j for j in jobs[other] if j["name"] == name]
            got, logs = self.run_main([b, a], {**jobs, rid: mixed})
            self.assertEqual(got, {"ui_suites"}, logs)

    def test_both_diffs_count_even_if_head_restores_the_input(self) -> None:
        jobs = {40: _history_jobs(), 50: _history_jobs("host")}
        for path in ("pion/client-core/packages/words/src/w.pion", "pion/app/scripts/ci_plan_pion_ui.py",
                     ".github/workflows/pion-ui.yml", "scripts/unmapped.sh", "pion/app/TOOLCHAIN"):
            self.git("reset", "--hard", self.shas[-1])
            a, b = self.pair(path)
            got, logs = self.run_main([b, a], jobs)
            self.assertEqual(got, {"host"}, (path, logs))
            self.assertEqual(self.gets, ["listing", 50])
            self.git("revert", "--no-edit", b["head_sha"])
            got, logs = self.run_main([b, a], jobs)
            self.assertIn("host", got, (path, logs))
            self.assertEqual(self.gets, ["listing", 50])

    def test_cli_says_build_only_for_a_planned_push_to_main_alone(self) -> None:
        import ci_plan_pion_ui as m
        planned = {k: True for k in ALL_KEYS} | {"ui_smoke_build_only": False, "ui_suites_build_only": True,
                                                  "client_core_test_queue_sha": "a1" * 20}

        def said(*args, stdin=""):
            out = io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()), \
                    unittest.mock.patch.object(m, "main_push", lambda *a: dict(planned)), \
                    unittest.mock.patch.object(sys, "stdin", io.StringIO(stdin)):
                self.assertEqual(m.main(list(args)), 0)
            return [x for x in out.getvalue().split() if "build_only" in x or "queue_sha" in x]

        self.assertEqual(said("--main"), ["ui_smoke_build_only=false", "ui_suites_build_only=true",
                                          f"client_core_test_queue_sha={'a1' * 20}"])
        for args in (["--main", "--shadow"], ["--all"], ["--schedule"], ["--event", "merge_group"],
                     ["--event", "pull_request"], ["--event", "push"]):
            self.assertEqual(said(*args, stdin="pion/ui/packages/sf/src/b.pion\n"), [], args)

    def test_cli_fails_open(self) -> None:
        import ci_plan_pion_ui as m

        env = dict(os.environ, GITHUB_RUN_ATTEMPT="1", GITHUB_SHA=self.git("rev-parse", "HEAD"))
        env.pop("GITHUB_REPOSITORY", None)
        old_cwd = os.getcwd()
        try:
            os.chdir(self.tmp)
            with unittest.mock.patch.dict(os.environ, env, clear=True):
                so, se = io.StringIO(), io.StringIO()
                with contextlib.redirect_stdout(so), contextlib.redirect_stderr(se):
                    rc = m.main(["--main", "--workflow", WORKFLOW_PATH])
                self.assertEqual(rc, 0)
                self.assertEqual(so.getvalue().split(), [f"{k}=true" for k in ALL_KEYS])
                self.assertIn("main plan failed", se.getvalue())

                so, se = io.StringIO(), io.StringIO()
                with contextlib.redirect_stdout(so), contextlib.redirect_stderr(se):
                    rc = m.main(["--main", "--shadow", "--workflow", WORKFLOW_PATH])
                self.assertEqual(rc, 0)
                self.assertEqual(so.getvalue().split(), [f"{k}=true" for k in ALL_KEYS])
        finally:
            os.chdir(old_cwd)

    def test_gh_transient_retry(self) -> None:
        import io
        import time
        import urllib.error
        from unittest.mock import patch
        import ci_plan_pion_ui as m

        class FakeResp:
            def __init__(self, body: bytes) -> None:
                self._buf = io.BytesIO(body)

            def __enter__(self):
                return self._buf

            def __exit__(self, *args):
                return False

        calls: list[float] = []

        def urlopen_timeout_once(req, timeout):
            calls.append(timeout)
            if len(calls) == 1:
                raise TimeoutError("transient timeout")
            return FakeResp(b'{"ok": true}')

        with patch("urllib.request.urlopen", side_effect=urlopen_timeout_once), patch("time.sleep") as mock_sleep:
            res = m._gh("https://api.github.com", "/repos/o/r", "tok", time.monotonic() + 30.0)
        self.assertEqual(res, {"ok": True})
        self.assertEqual(len(calls), 2)
        self.assertTrue(all(t <= 10.0 for t in calls), calls)
        self.assertEqual(mock_sleep.call_count, 1)

        calls.clear()

        def urlopen_502_once(req, timeout):
            calls.append(timeout)
            if len(calls) == 1:
                raise urllib.error.HTTPError(req.full_url, 502, "Bad Gateway", {}, None)
            return FakeResp(b'{"retried": 502}')

        with patch("urllib.request.urlopen", side_effect=urlopen_502_once), patch("time.sleep") as mock_sleep:
            res = m._gh("https://api.github.com", "/repos/o/r", "tok", time.monotonic() + 30.0)
        self.assertEqual(res, {"retried": 502})
        self.assertEqual(len(calls), 2)
        self.assertEqual(mock_sleep.call_count, 1)

        calls.clear()

        def urlopen_404(req, timeout):
            calls.append(timeout)
            raise urllib.error.HTTPError(req.full_url, 404, "Not Found", {}, None)

        with patch("urllib.request.urlopen", side_effect=urlopen_404), patch("time.sleep") as mock_sleep:
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                m._gh("https://api.github.com", "/repos/o/r", "tok", time.monotonic() + 30.0)
        self.assertEqual(ctx.exception.code, 404)
        self.assertEqual(len(calls), 1)
        self.assertEqual(mock_sleep.call_count, 0)

        calls.clear()
        with patch("urllib.request.urlopen", side_effect=urlopen_timeout_once), patch("time.sleep") as mock_sleep:
            with self.assertRaises(TimeoutError):
                m._gh("https://api.github.com", "/repos/o/r", "tok", time.monotonic() + 2.0)
        self.assertEqual(len(calls), 1)
        self.assertEqual(mock_sleep.call_count, 0)

class PlanLaneGatesTest(unittest.TestCase):
    """Execute pion-ui.yml plan lane-gate steps directly so tests cannot drift from the workflow."""

    @classmethod
    def setUpClass(cls) -> None:
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            cls.workflow = fh.read()
        cls.plan_job = cls.workflow.split("  plan:\n", 1)[1].split("\n  pion-ui-check:\n", 1)[0]

    @classmethod
    def _step_script(cls, step_id: str) -> str:
        m = re.search(
            rf"      - name: [^\n]+\n        id: {re.escape(step_id)}\n        run: \|\n((?:          .*\n|\n)+)",
            cls.plan_job,
        )
        if not m:
            raise AssertionError(f"missing plan step id: {step_id}")
        lines = m.group(1).splitlines()
        return "\n".join(line[10:] if line.startswith("          ") else "" for line in lines) + "\n"

    def _run_bash_cases(
        self,
        scripts: dict[str, str],
        cases: list[tuple[str, str, str, list[str] | None, bool, bool, str]],
    ) -> None:
        """Run all shell-level gate checks in one bash process (each case isolated in a subshell)."""
        with tempfile.TemporaryDirectory() as tmp:
            driver_lines: list[str] = []
            for step_id, script in scripts.items():
                fn = f"__gate_{re.sub(r'[^A-Za-z0-9_]', '_', step_id)}"
                driver_lines.append(f"{fn}() {{\n{script}\n}}")
            meta: list[tuple[str, str, str, str, str, str, str, str]] = []
            for idx, (step_id, out_name, event, paths, with_ok, write_changed, expected) in enumerate(cases):
                case_dir = os.path.join(tmp, f"c{idx}")
                os.mkdir(case_dir)
                if write_changed and paths is not None:
                    with open(os.path.join(case_dir, "changed.z"), "wb") as fh:
                        fh.write(b"".join(p.encode("utf-8") + b"\0" for p in paths))
                if with_ok:
                    with open(os.path.join(case_dir, "changed.z.ok"), "wb"):
                        pass
                gh_out = os.path.join(case_dir, "github_output")
                so = os.path.join(case_dir, "stdout")
                se = os.path.join(case_dir, "stderr")
                rcf = os.path.join(case_dir, "rc")
                fn = f"__gate_{re.sub(r'[^A-Za-z0-9_]', '_', step_id)}"
                driver_lines.append(
                    f"set +e\n"
                    f"( set -euo pipefail; export RUNNER_TEMP={shlex.quote(case_dir)}"
                    f" GITHUB_OUTPUT={shlex.quote(gh_out)}"
                    f" GITHUB_EVENT_NAME={shlex.quote(event)};"
                    f" {fn} ) >{shlex.quote(so)} 2>{shlex.quote(se)}\n"
                    f"printf '%s\\n' \"$?\" >{shlex.quote(rcf)}\n"
                    f"set -e"
                )
                meta.append((step_id, out_name, event, expected, gh_out, so, se, rcf))
            env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin")}
            res = subprocess.run(
                ["bash", "-euo", "pipefail", "-c", "\n".join(driver_lines)],
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(res.returncode, 0, f"gate driver failed: {res.stdout}\n{res.stderr}")
            for step_id, out_name, event, expected, gh_out, so, se, rcf in meta:
                with self.subTest(gate=step_id, event=event):
                    with open(rcf, encoding="utf-8") as fh:
                        rc = int(fh.read().strip())
                    with open(so, encoding="utf-8") as fh:
                        out_txt = fh.read()
                    with open(se, encoding="utf-8") as fh:
                        err_txt = fh.read()
                    self.assertEqual(rc, 0, f"{step_id} ({event}) failed: {out_txt}\n{err_txt}")
                    with open(gh_out, encoding="utf-8") as fh:
                        lines = [ln.strip() for ln in fh if ln.strip()]
                    self.assertEqual(len(lines), 1, f"{step_id} ({event}) wrote unexpected outputs: {lines}")
                    prefix = f"{out_name}="
                    self.assertTrue(lines[0].startswith(prefix), lines[0])
                    self.assertEqual(lines[0][len(prefix):], expected, f"{step_id} ({event})")

    def _compile_py_matcher(self, step_id: str, script: str):
        matches = re.findall(
            r'if python3 - "\$RUNNER_TEMP/changed\.z" <<\'PY\'\n(.*?)\nPY\n',
            script,
            flags=re.DOTALL,
        )
        self.assertEqual(len(matches), 1, f"{step_id} must contain exactly one changed.z python3 heredoc")
        return compile(matches[0], f"<plan-gate:{step_id}>", "exec")

    def _run_py_matcher(
        self,
        step_id: str,
        code,
        out_name: str,
        changed_z: str,
        paths: list[str],
        expected: str,
        label: str,
    ) -> None:
        with open(changed_z, "wb") as fh:
            fh.write(b"".join(p.encode("utf-8") + b"\0" for p in paths))
        buf = io.StringIO()
        old_argv = sys.argv
        rc: int | str | None = 0
        try:
            sys.argv = ["<stdin>", changed_z]
            with contextlib.redirect_stdout(buf):
                try:
                    exec(code, {"__name__": "__main__"})
                except SystemExit as exc:
                    rc = exc.code
        finally:
            sys.argv = old_argv
        self.assertIn(rc, (0, 1), f"{step_id} ({label}) unexpected exit: {rc!r} out={buf.getvalue()!r}")
        got = "false" if rc in (None, 0) else "true"
        self.assertTrue(buf.getvalue().startswith(f"{out_name}: {got} ("), f"{step_id} ({label}): {buf.getvalue()!r}")
        self.assertEqual(got, expected, f"{step_id} ({label})")

    def test_all_lane_gates_fail_closed_and_match_exact_closures(self) -> None:
        specs = [
            (
                "py-java",
                "py_java",
                [
                    "pion/app/scripts/check-android-java.py",
                    "pion/app/scripts/test_check_android_java.py",
                    "pion/app/scripts/android-pion.sh",
                    "pion/app/scripts/env.sh",
                    "pion/app/pion.lock",
                    ".github/workflows/pion-ui.yml",
                    "pion/app/android/Main.java",
                ],
                [
                    "README.md",
                    "pion/app/android_notes.txt",
                    "pion/app/scripts/build-stillfail.sh",
                    "pion/ui/pion.lock",
                ],
            ),
            (
                "py-git-co",
                "py_git_co",
                [
                    "pion/app/scripts/test_prune_pion_git_cache.py",
                    "pion/app/scripts/prune_pion_git_cache.py",
                    "pion/app/scripts/test_pion_git_checkouts.py",
                    "pion/app/scripts/pion_git_checkouts.sh",
                    "pion/app/scripts/win_git_cache.py",
                    ".github/ensure-win-unzip.sh",
                    ".github/workflows/pion-ui.yml",
                    ".github/actions/pion-ui/action.yml",
                    "pion/app/pion.lock",
                    "pion/ui/pion.lock",
                ],
                [
                    "README.md",
                    "pion/app/scripts/build-stillfail.sh",
                    "pion/app/scripts/check-shell-syntax.py",
                    ".github/actions/natives/action.yml",
                ],
            ),
            (
                "py-git-sh",
                "py_git_sh",
                [
                    "pion/app/scripts/check-shell-syntax.py",
                    "pion/app/scripts/test_check_shell_syntax.py",
                    ".github/workflows/pion-ui.yml",
                    "pion/app/scripts/build-stillfail.sh",
                    "pion/app/scripts/new-helper.sh",
                ],
                [
                    "README.md",
                    "pion/app/scripts/check-android-java.py",
                    "scripts/with-timeout.sh",
                    "pion/app/scripts/foo.sh.bak",
                ],
            ),
            (
                "core-calls",
                "core_calls",
                [
                    "pion/app/pion.lock",
                    "pion/base/packages/shell/native/win_pthread.h",
                    ".github/workflows/pion-ui.yml",
                    "pion/client-core/packages/core_runtime/native/core_app_calls.h",
                    "pion/client-core/packages/core_abi/native/listen_api.h",
                ],
                [
                    "README.md",
                    "pion/ui/pion.lock",
                    "pion/base/packages/shell/native/shell_pion.c",
                    "pion/app/packages/sfreplay/native/pion_sfreplay_trace.c",
                    "pion/client-core/packages/core_runtime/src/drain.pion",
                ],
            ),
            (
                "static-b",
                "static_b",
                [
                    "pion/client-core/packages/core_runtime/native/core_data_dir.h",
                    ".github/workflows/pion-ui.yml",
                    "pion/client-core/packages/core_abi/native/core_api.h",
                    "pion/app/packages/core/native/pion_core_engine.h",
                    "pion/app/packages/sfreplay/native/pion_sfreplay_trace.c",
                    "pion/app/packages/sfscreens/native/pion_sfscreens_text.c",
                    "pion/app/packages/stillfail/native/pion_stillfail_stub.c",
                    "pion/app/packages/stillfail_host/native/stillfail_host_glue.c",
                    "pion/app/packages/sf_smoke/native/pion_core_bridge_loopback.c",
                    "pion/app/native/station_home.h",
                ],
                [
                    "README.md",
                    "bin/stillfail.ps1",
                    "pion/client-core/packages/core_runtime/native/core_app_calls.h",
                    "pion/app/packages/sfbase/src/a.pion",
                ],
            ),
            (
                "static-c",
                "static_c",
                [
                    "pion/client-core/packages/core_runtime/native/core_data_dir.h",
                    "bin/stillfail.ps1",
                    ".github/workflows/pion-ui.yml",
                    "pion/client-core/packages/core_abi/native/core_api.h",
                    "pion/app/packages/core/native/pion_core_engine.h",
                    "pion/app/packages/stillfail_host/native/speech_pcm_test.c",
                    "pion/app/native/station_uninstall_test.c",
                ],
                [
                    "README.md",
                    "pion/app/packages/sfreplay/native/pion_sfreplay_trace.c",
                    "pion/app/packages/sfscreens/native/pion_sfscreens_text.c",
                    "pion/client-core/packages/core_runtime/native/core_app_calls.h",
                ],
            ),
        ]
        scripts = {step_id: self._step_script(step_id) for step_id, _, _, _ in specs}
        bash_cases: list[tuple[str, str, str, list[str] | None, bool, bool, str]] = []
        for step_id, out_name, positives, negatives in specs:
            # Non-PR/MG events always fail closed (real bash).
            for ev in ("push", "schedule", "workflow_dispatch", ""):
                bash_cases.append((step_id, out_name, ev, ["README.md"], True, True, "true"))
            # Missing marker, missing diff file, and end-to-end python3 polarity on both PR and MG (real bash).
            for ev in ("pull_request", "merge_group"):
                bash_cases.append((step_id, out_name, ev, ["README.md"], False, True, "true"))
                bash_cases.append((step_id, out_name, ev, None, True, False, "true"))
                bash_cases.append((step_id, out_name, ev, [positives[0]], True, True, "true"))
                bash_cases.append((step_id, out_name, ev, negatives, True, True, "false"))
        self._run_bash_cases(scripts, bash_cases)

        # Verify the exact closure for every path using each step's extracted python3 heredoc in-process.
        with tempfile.TemporaryDirectory() as tmp:
            changed_z = os.path.join(tmp, "changed.z")
            for step_id, out_name, positives, negatives in specs:
                with self.subTest(gate=step_id):
                    code = self._compile_py_matcher(step_id, scripts[step_id])
                    for p in positives:
                        self._run_py_matcher(step_id, code, out_name, changed_z, [p], "true", p)
                        self._run_py_matcher(step_id, code, out_name, changed_z, ["README.md", p], "true", f"mix {p}")
                    self._run_py_matcher(step_id, code, out_name, changed_z, negatives, "false", "negatives")

    def test_client_core_cold_pr_cas_save(self) -> None:
        job = _job_blocks(self.workflow)["pion-client-core-test"]
        test = job.split("- name: Check and test pion/client-core", 1)[1].split("      - name:", 1)[0]
        cold = (
            "github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository "
            "&& !startsWith(github.head_ref, 'fork-pr-') && !github.event.pull_request.draft "
            "&& steps.cas-cache.outputs.cache-matched-key == ''"
        )
        main = (
            "github.ref == 'refs/heads/main' && (github.event_name == 'push' || "
            "github.event_name == 'workflow_dispatch' || github.event_name == 'schedule')"
        )
        self.assertIn("          COLD_PIN_SAVE: ${{ (" + cold + ") && 'true' || 'false' }}", test.splitlines())
        conditions = {step["name"]: step["if"] for step in _steps(job)}
        guard = f"always() && !cancelled() && (({main}) || ({cold})) && "
        miss = "steps.cas-cache.outputs.cache-hit != 'true'"
        self.assertEqual(conditions["Check client-core cache save budget (main / workflow_dispatch)"],
                         guard + "(steps.test.outcome == 'success' || steps.test.outcome == 'failure') && " + miss)
        self.assertEqual(conditions["Save client-core CAS (main / workflow_dispatch)"],
                         guard + miss + " && steps.save-budget.outputs.ok == 'true'")

        deadline = re.search(r'^( +if .*; then\n +export CORE_TEST_DEADLINE=.*)$', test, re.M)
        self.assertIsNotNone(deadline)
        script = 'set -euo pipefail\n' + deadline.group(1) + '\nfi\necho "${CORE_TEST_DEADLINE:-}"'
        for event, ref, flag, expected in [
            ("push", "refs/heads/main", "false", "@166"),
            ("workflow_dispatch", "refs/heads/main", "false", "@166"),
            ("schedule", "refs/heads/main", "false", "@166"),
            ("pull_request", "refs/pull/1/merge", "true", "@166"),
            ("pull_request", "refs/pull/1/merge", "false", ""),
            ("merge_group", "refs/heads/main", "false", ""),
            ("push", "refs/heads/other", "false", ""),
        ]:
            with self.subTest(event=event, ref=ref, cold=flag):
                env = dict(GITHUB_EVENT_NAME=event, GITHUB_REF=ref, COLD_PIN_SAVE=flag, JOB_END="180")
                self.assertEqual(subprocess.check_output(["bash", "-c", script], env=env, text=True).strip(), expected)

    def test_windows_host_cold_pr_cas_save(self) -> None:
        jobs = _job_blocks(self.workflow)
        ready_pr = (
            "github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository "
            "&& !startsWith(github.head_ref, 'fork-pr-') && !github.event.pull_request.draft"
        )
        cold_pr = ready_pr + " && steps.build.outputs.cas_warm != 'true'"
        main = (
            "github.ref == 'refs/heads/main' && (github.event_name == 'push' || "
            "github.event_name == 'workflow_dispatch' || github.event_name == 'schedule')"
        )
        guard = f"always() && !cancelled() && (({main}) || ({cold_pr})) && "
        miss = "steps.cas-cache.outputs.cache-hit != 'true'"
        pin_sha = "b50e858500000000000000000000000000000000"
        locks = "1111222233334444"
        for job_name, arch, build_header in [
            (
                "pion-app-host-windows",
                "win-x64",
                "- name: Build Windows x64 stillfail_host (clang, x86_64-pc-windows-msvc), check symbols and link",
            ),
            (
                "pion-app-host-windows-arm64",
                "win-arm64",
                "- name: Build Windows ARM64 stillfail_host (clang, aarch64-pc-windows-msvc), check symbols and link, and run the x64 native C tests",
            ),
        ]:
            with self.subTest(job=job_name):
                job = jobs[job_name]
                build = job.split(build_header, 1)[1].split("      - name:", 1)[0]
                self.assertIn("          COLD_PIN_SAVE: ${{ (" + ready_pr + ") && 'true' || 'false' }}", build.splitlines())
                self.assertIn(': > "$RUNNER_TEMP/cas-build-start"', build)
                conditions = {step["name"]: step["if"] for step in _steps(job) if "if" in step}
                self.assertEqual(
                    conditions["Check time budget and prune CAS before saving"],
                    guard + "(steps.build.outcome == 'success' || steps.build.outcome == 'failure') && " + miss,
                )
                self.assertEqual(
                    conditions["Save host-build CAS (main / workflow_dispatch)"],
                    guard + miss + " && steps.save-budget.outputs.ok == 'true'",
                )
                save_budget = job.split("- name: Check time budget and prune CAS before saving", 1)[1].split(
                    "      - name:", 1
                )[0]
                self.assertIn("uploads on main/workflow_dispatch/schedule or cold same-repo PR", save_budget)
                self.assertNotIn("uploads on main/workflow_dispatch)", save_budget)

                m = re.search(
                    r"(          CAS_MATCHED=.*?\n          fi)\n          echo \"CAS deadline:",
                    build,
                    re.S,
                )
                self.assertIsNotNone(m, f"{job_name}: missing CAS_WARM/DEADLINE block")
                block = m.group(1)
                self.assertIn('echo "cas_warm=$CAS_WARM" >> "$GITHUB_OUTPUT"', block)
                self.assertIn("pion-ui-cas-host-" + arch + "-v2-", block)
                main_expr = "${{ " + main + " }}"
                block = (
                    block.replace("'${{ steps.cas-cache.outputs.cache-matched-key }}'", '"$TEST_CAS_MATCHED"')
                    .replace("${{ steps.pin.outputs.pion_sha }}", pin_sha)
                    .replace("${{ hashFiles('pion/ui/pion.lock', 'pion/app/pion.lock') }}", locks)
                    .replace(main_expr, "$TEST_MAIN")
                )
                cas_base = f"pion-ui-cas-host-{arch}-v2-{pin_sha}-{locks}-"
                cross_pin = f"pion-ui-cas-host-{arch}-v2-7702e90c00000000000000000000000000000000-deadbeef-0123456789abcdef"
                script = (
                    "set -euo pipefail\n"
                    'GITHUB_OUTPUT="$(mktemp)"\n'
                    'trap \'rm -f "$GITHUB_OUTPUT"\' EXIT\n'
                    + block
                    + '\necho "DEADLINE=$DEADLINE"\ncat "$GITHUB_OUTPUT"\n'
                )
                for label, matched, is_main, cold_flag, exp_deadline, exp_warm in [
                    ("pr-cold-cross-pin", cross_pin, "false", "true", "152", "false"),
                    ("pr-cold-empty", "", "false", "true", "152", "false"),
                    ("pr-cold-empty-suffix", cas_base, "false", "true", "152", "false"),
                    ("pr-resume-run-attempt", cas_base + "51934315417-1", "false", "true", "152", "false"),
                    ("pr-warm-hex", cas_base + "0123456789abcdef", "false", "true", "170", "true"),
                    ("pr-fork-or-draft-cross-pin", cross_pin, "false", "false", "170", "false"),
                    ("pr-fork-or-draft-resume", cas_base + "51934315417-1", "false", "false", "170", "false"),
                    ("pr-fork-or-draft-warm", cas_base + "0123456789abcdef", "false", "false", "170", "true"),
                    ("main-cross-pin", cross_pin, "true", "false", "152", "false"),
                    ("main-resume", cas_base + "51934315417-1", "true", "false", "152", "false"),
                    ("main-warm", cas_base + "0123456789abcdef", "true", "false", "170", "true"),
                    ("merge-group-cross-pin", cross_pin, "false", "false", "170", "false"),
                ]:
                    with self.subTest(job=job_name, case=label):
                        env = dict(TEST_CAS_MATCHED=matched, TEST_MAIN=is_main, COLD_PIN_SAVE=cold_flag)
                        out = subprocess.check_output(["bash", "-c", script], env=env, text=True).strip().splitlines()
                        self.assertEqual(out, [f"DEADLINE={exp_deadline}", f"cas_warm={exp_warm}"])

    def test_client_core_main_push_reach_and_pack_ci_contract(self) -> None:
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            text = fh.read()
        blocks = _job_blocks(text)
        job = blocks["pion-client-core-test"]
        # Restore reach snapshot on PR, merge_group, and main push (never dispatch/schedule).
        m_restore = re.search(
            r"^\s*- name: Restore client-core reach snapshot.*\n\s*id: reach-cache\n\s*if: ([^\n]+)$",
            job,
            re.MULTILINE,
        )
        self.assertIsNotNone(m_restore, "missing reach-cache restore step")
        restore_if = m_restore.group(1).strip()
        self.assertIn("github.event_name == 'pull_request'", restore_if)
        self.assertIn("github.event_name == 'merge_group'", restore_if)
        self.assertIn("(github.event_name == 'push' && github.ref == 'refs/heads/main')", restore_if)
        self.assertNotIn("workflow_dispatch", restore_if)
        self.assertNotIn("schedule", restore_if)

        # Clear the marker outside the CORE_TEST_DEADLINE re-entry so inner runs keep what they write.
        self.assertIn(
            '[ -n "${CORE_TEST_DEADLINE:-}" ] || rm -f "$RUNNER_TEMP/cas-affected-used"',
            job,
        )

        # Extract the exact test_args selection block and verify every event combination under bash.
        m_args = re.search(
            r'            (reach_in="\$HOME/\.cache/pion-reach/client-core-linux-x64/reach\.json"\n.*?^            fi)\n            # \(every CPU:',
            job,
            re.DOTALL | re.MULTILINE,
        )
        self.assertIsNotNone(m_args, "missing test_args reach selection block")
        args_block = m_args.group(1)
        harness = (
            "set -euo pipefail\n"
            + 'rm -f "$RUNNER_TEMP/cas-affected-used"\n'
            + args_block
            + '\nprintf "ARGS=%s\\n" "${test_args[*]}"\n'
            + 'if [ -f "$RUNNER_TEMP/cas-affected-used" ]; then echo "MARKER=1"; else echo "MARKER=0"; fi\n'
        )
        with tempfile.TemporaryDirectory() as tmp:
            reach_dir = os.path.join(tmp, "home", ".cache", "pion-reach", "client-core-linux-x64")
            os.makedirs(reach_dir, exist_ok=True)
            reach_file = os.path.join(reach_dir, "reach.json")
            driver_fn = f"__reach_harness() {{\n{harness}\n}}"
            base_path = os.environ.get("PATH", "/usr/bin:/bin")

            def run_reach_batch(items: list[tuple[dict[str, str], str]]) -> list[str]:
                lines = [driver_fn]
                outs: list[str] = []
                for env_i, out_p in items:
                    exports = " ".join(f"{k}={shlex.quote(v)}" for k, v in env_i.items())
                    lines.append(f"( export {exports}; __reach_harness ) >{shlex.quote(out_p)} 2>&1")
                    outs.append(out_p)
                subprocess.run(["bash", "-euo", "pipefail", "-c", "\n".join(lines)],
                               env={"PATH": base_path}, check=True)
                res = []
                for out_p in outs:
                    with open(out_p, encoding="utf-8") as fh:
                        res.append(fh.read())
                return res

            cases = [
                ("pull_request", "refs/pull/1/merge", True, True, True, False),
                ("pull_request", "refs/pull/1/merge", False, False, True, False),
                ("merge_group", "refs/heads/gh-readonly-queue/main/pr-1", True, True, True, False),
                ("merge_group", "refs/heads/gh-readonly-queue/main/pr-1", False, False, True, False),
                ("push", "refs/heads/main", True, True, True, True),
                ("push", "refs/heads/main", False, False, True, False),
                ("workflow_dispatch", "refs/heads/main", True, False, True, False),
                ("schedule", "refs/heads/main", True, False, True, False),
            ]
            batch1_items: list[tuple[dict[str, str], str]] = []
            for idx, (ev, ref, has_reach, _wa, _ww, _wm) in enumerate(cases):
                home_i = os.path.join(tmp, f"home-b1-{idx}")
                rdir_i = os.path.join(home_i, ".cache", "pion-reach", "client-core-linux-x64")
                os.makedirs(rdir_i, exist_ok=True)
                if has_reach:
                    with open(os.path.join(rdir_i, "reach.json"), "w", encoding="utf-8") as rf:
                        rf.write("{}")
                rtmp_i = os.path.join(tmp, f"rtmp-b1-{idx}")
                os.makedirs(rtmp_i, exist_ok=True)
                batch1_items.append(({
                    "PATH": base_path, "HOME": home_i, "RUNNER_TEMP": rtmp_i,
                    "GITHUB_EVENT_NAME": ev, "GITHUB_REF": ref, "MAIN_PLANNED": "true",
                }, os.path.join(tmp, f"out-b1-{idx}")))
            batch1_outs = run_reach_batch(batch1_items)
            for (ev, ref, has_reach, want_aff, want_write, want_marker), stdout in zip(cases, batch1_outs):
                with self.subTest(event=ev, ref=ref, has_reach=has_reach):
                    self.assertEqual("--affected-from" in stdout, want_aff, stdout)
                    self.assertEqual("--write-reach" in stdout, want_write, stdout)
                    self.assertIn(f"MARKER={'1' if want_marker else '0'}", stdout, stdout)
                    self.assertNotIn("--no-run", stdout)

            # The queue's snapshot is the baseline wherever main's own is not of a nearer commit. On a main push, one of
            # the commit the plan names builds every test, runs none, and is saved as main's own.
            head, mid, old = "a" * 40, "b" * 40, "c" * 40
            pr, main = ("pull_request", "refs/pull/1/merge"), ("push", "refs/heads/main")
            mg = ("merge_group", "refs/heads/gh-readonly-queue/main/pr-1")
            planned = re.search(r"^          MAIN_PLANNED: \$\{\{ (.*) \}\}$", job, re.MULTILINE).group(1)
            queue_named = re.search(r"^          QUEUE_SHA: \$\{\{ (.*) \}\}$", job, re.MULTILINE).group(1)
            self.assertEqual(queue_named, "needs.plan.outputs.client_core_test_queue_sha")

            def main_planned(attempt, said):
                was = {"github.run_attempt": attempt, "needs.plan.outputs.main_planned": said}
                expr = re.sub(r"github\.run_attempt|needs\.plan\.outputs\.main_planned", lambda m: repr(was[m[0]]), planned)
                self.assertRegex(expr, r"^\d == 1 && '(true)?'$")
                return str(eval(expr.replace("&&", "and"))).replace("False", "false")

            first, again, unplanned = main_planned(1, "true"), main_planned(2, "true"), main_planned(1, "")
            self.assertEqual((first, again, unplanned), ("true", "false", ""))
            cases = [(*c, first) for c in [
                (pr, [head, mid], None, head, "queue"),
                (mg, [head, mid], old, head, "queue"),
                (mg, [head, mid], mid, head, "queue"),
                (mg, [head, mid, old], mid, head, "main"),
                (mg, [head], head, head, "queue"),
                (main, [head], old, head, "build"),
                (main, [head, mid], old, mid, "build"),
                (main, [head, mid], old, head, "queue"),
                (main, [head, mid, old], mid, head, "main"),
                # (the plan names no commit: the tests run, whatever the snapshot is of and with its commits lost too)
                (main, [head], old, "", "queue"),
                (main, None, old, "", "queue"),
                (main, None, old, head, "queue"),
                (("workflow_dispatch", "refs/heads/main"), [head], old, head, "all"),
                (("schedule", "refs/heads/main"), [head], old, head, "all"),
            ]]
            # Main run again (a rerun of its failed jobs keeps the plan's outputs), and main whose plan was off, skipped,
            # failed or only logged, run every test, whatever snapshot there is.
            cases += [(main, commits, main_at, queue_sha, "all", said) for said in (again, unplanned)
                      for commits, main_at, queue_sha in (([head], old, head), ([head, mid], mid, mid), ([head], old, ""), (None, old, ""))]
            # A pull request and the queue ask nothing of main's plan.
            cases += [(pr, [head], old, "", "queue", unplanned), (mg, [head], old, "", "queue", again)]
            batch2_items: list[tuple[dict[str, str], str]] = []
            batch2_meta: list[tuple[str, str, str]] = []
            for n, ((ev, ref), commits, main_at, queue_sha, want, said) in enumerate(cases):
                rtmp, home = os.path.join(tmp, f"queue-{n}"), os.path.join(tmp, f"home-{n}")
                cached = os.path.join(home, ".cache", "pion-reach", "client-core-linux-x64")
                os.makedirs(rtmp)
                os.makedirs(cached)
                files = {os.path.join(rtmp, "queue-reach.json"): "queue", os.path.join(cached, "reach.json"): "main"}
                if commits:
                    files[os.path.join(rtmp, "queue-reach.commits")] = "".join(f"{c}\n" for c in commits)
                if main_at:
                    files[os.path.join(cached, "commit")] = main_at + "\n"
                for name, text in files.items():
                    with open(name, "w", encoding="utf-8") as rf:
                        rf.write(text)
                batch2_items.append(({
                    "PATH": base_path, "HOME": home, "RUNNER_TEMP": rtmp,
                    "GITHUB_EVENT_NAME": ev, "GITHUB_REF": ref, "QUEUE_SHA": queue_sha, "MAIN_PLANNED": said,
                }, os.path.join(tmp, f"out-b2-{n}")))
                batch2_meta.append((rtmp, cached, want))
            batch2_outs = run_reach_batch(batch2_items)
            for ((ev, ref), commits, main_at, queue_sha, want, said), (rtmp, cached, _w), stdout in zip(cases, batch2_meta, batch2_outs):
                with self.subTest(event=ev, commits=commits and len(commits), main_at=main_at, queue_sha=queue_sha, planned=said):
                    self.assertEqual("--no-run" in stdout, want == "build", stdout)
                    out = os.path.join(rtmp, "client-core-reach.json")
                    self.assertEqual(os.path.exists(out), want == "build")
                    if want == "build":
                        self.assertNotIn("--affected-from", stdout)
                        self.assertEqual(
                            re.findall(r"--write-reach (\S+)", stdout),
                            [os.path.join(rtmp, "no-run-reach.json")],
                        )
                        with open(out, encoding="utf-8") as rf:
                            self.assertEqual(rf.read(), "queue")
                        self.assertIn("MARKER=1", stdout)
                    else:
                        base = {"queue": os.path.join(rtmp, "queue-reach.json"), "main": os.path.join(cached, "reach.json")}
                        self.assertEqual(re.findall(r"--affected-from (\S+)", stdout), [base[want]] if want in base else [])
            m_wait = re.search(
                r'(?m)^(          PID_CORE=\$!\n          RC=0\n          wait "\$PID_CORE" \|\| RC=\$\?\n          rm -f "\$RUNNER_TEMP/no-run-reach\.json")$',
                job,
            )
            self.assertIsNotNone(m_wait)
            with self.subTest(cleanup="no-run-reach.json on nonzero exit"):
                rtmp_fail = os.path.join(tmp, "cleanup-fail")
                os.makedirs(rtmp_fail)
                stale = os.path.join(rtmp_fail, "no-run-reach.json")
                with open(stale, "w", encoding="utf-8") as rf:
                    rf.write("{}")
                cleanup_script = 'set -e\n(exit 1) &\n' + m_wait.group(1) + '\necho "RC=$RC"\n'
                cp = subprocess.run(
                    ["bash", "-c", cleanup_script],
                    env={"PATH": base_path, "RUNNER_TEMP": rtmp_fail},
                    text=True,
                    capture_output=True,
                    check=True,
                )
                self.assertIn("RC=1", cp.stdout)
                self.assertFalse(os.path.exists(stale))

            # The queue's run takes the pull request's own snapshot before any other, waits for it while it is being taken,
            # and does without it where it is not there whole. No other event reads one.
            own_cases = [
                (*mg, "whole", "pr"), (*mg, "coming", "pr"), (*mg, "empty", "queue"), (*mg, "none", "queue"),
                (*pr, "whole", "queue"), (*main, "whole", "queue"),
                ("schedule", "refs/heads/main", "whole", "all"), ("workflow_dispatch", "refs/heads/main", "whole", "all"),
            ]
            batch3_items: list[tuple[dict[str, str], str]] = []
            batch3_meta: list[tuple[str, str, str, str, str]] = []
            for n, (ev, ref, left, want) in enumerate(own_cases):
                rtmp = os.path.join(tmp, f"own-{n}")
                own = os.path.join(rtmp, "pr-reach")
                os.makedirs(rtmp)
                for name, text in (("queue-reach.json", "queue"), ("queue-reach.commits", f"{head}\n"), ("pr-reach.log", "SAID\n")):
                    with open(os.path.join(rtmp, name), "w", encoding="utf-8") as rf:
                        rf.write(text)
                if left == "coming":
                    with self.subTest(event=ev, left=left):
                        taking = subprocess.Popen(["bash", "-c", 'read -r _; mkdir "$0.part"; echo x > "$0.part/reach.json"; mv "$0.part" "$0"', own],
                                                  stdin=subprocess.PIPE)
                        with open(os.path.join(rtmp, "pr-reach.pid"), "w", encoding="utf-8") as rf:
                            rf.write(str(taking.pid))
                        env = {"PATH": base_path, "HOME": os.path.join(tmp, "own-home"), "RUNNER_TEMP": rtmp,
                               "GITHUB_EVENT_NAME": ev, "GITHUB_REF": ref, "QUEUE_SHA": "", "MAIN_PLANNED": "true"}
                        # (the taking goes on only once the block begins to wait for it)
                        waits = 'timeout() { echo go >&9; command timeout 30 "${@:2}"; }\n'
                        # (reaped as it ends: `tail` takes a dead child nobody waited for as running)
                        reaped = threading.Thread(target=taking.wait)
                        reaped.start()
                        p = subprocess.run(["bash", "-c", waits + harness], env=env, text=True, capture_output=True, check=True,
                                           close_fds=False, preexec_fn=lambda: os.dup2(taking.stdin.fileno(), 9))
                        taking.stdin.close()
                        reaped.join()
                        base = {"queue": os.path.join(rtmp, "queue-reach.json"), "pr": os.path.join(own, "reach.json")}
                        self.assertEqual(re.findall(r"--affected-from (\S+)", p.stdout), [base[want]] if want in base else [], p.stdout)
                        self.assertEqual("SAID" in p.stdout, ev == "merge_group", p.stdout)
                        self.assertIn("--write-reach", p.stdout)
                    continue
                if left != "none":
                    os.makedirs(own)
                    with open(os.path.join(own, "reach.json"), "w", encoding="utf-8") as rf:
                        rf.write("x" if left == "whole" else "")
                batch3_items.append(({
                    "PATH": base_path, "HOME": os.path.join(tmp, "own-home"), "RUNNER_TEMP": rtmp,
                    "GITHUB_EVENT_NAME": ev, "GITHUB_REF": ref, "QUEUE_SHA": "", "MAIN_PLANNED": "true",
                }, os.path.join(tmp, f"out-b3-{n}")))
                batch3_meta.append((ev, left, want, rtmp, own))
            batch3_outs = run_reach_batch(batch3_items)
            for (ev, left, want, rtmp, own), stdout in zip(batch3_meta, batch3_outs):
                with self.subTest(event=ev, left=left):
                    base = {"queue": os.path.join(rtmp, "queue-reach.json"), "pr": os.path.join(own, "reach.json")}
                    self.assertEqual(re.findall(r"--affected-from (\S+)", stdout), [base[want]] if want in base else [], stdout)
                    self.assertEqual("SAID" in stdout, ev == "merge_group", stdout)
                    self.assertIn("--write-reach", stdout)

        # What is told of the sources is all that the job copies for the tests, and what sets them up and runs them.
        copied = [f"pion/{name}" for name in re.search(r"cp -a pion/\{([^}]*)\} \"\$test_root/pion/\"", job).group(1).split(",")]
        copied += re.findall(r"cp -a ([^\s{]+) \"\$test_root/", job)
        self.assertEqual(job.count("cp -a "), 2)
        read = {".github/workflows/pion-ui.yml", ".node-version", *copied, *(path for path in re.findall(r"uses: \./(\S+)", job)),
                *re.findall(r"(?<![\w/$])scripts/[\w-]+\.sh", _code_of(job)), "pion/app/TOOLCHAIN", "pion/app/TOOLCHAIN_SEED",
                *(["pion/app/scripts"] if "pion/app/scripts/" in _code_of(job) else [])}
        self.assertIn("pion/client-core", read)
        self.assertEqual(set(ci_core_reach.SOURCES), read)

        # What core_runtime alone depends on is pinned for the tests as its own lock pins it, each entry of the two once.
        merge = re.search(r"^          (awk 'BEGIN \{ RS = .*?/pion\.lock\")$", job, re.DOTALL | re.MULTILINE).group(1)
        with tempfile.TemporaryDirectory() as tmp:
            os.makedirs(os.path.join(tmp, "pion", "client-core"))
            subprocess.run(["bash", "-euc", merge], cwd=REPO_ROOT, env={**os.environ, "test_root": tmp}, check=True)
            locks = []
            for path in (os.path.join(tmp, "pion/client-core/pion.lock"), os.path.join(REPO_ROOT, "pion/client-core/pion.lock"),
                         os.path.join(REPO_ROOT, "pion/client-core/packages/core_runtime/pion.lock")):
                with open(path, "rb") as lf:
                    locks.append(tomllib.load(lf)["package"])
        merged, *each = [sorted(tuple(sorted(p.items())) for p in lock) for lock in locks]
        self.assertEqual(merged, sorted({*each[0], *each[1]}))
        self.assertGreater(len(merged), len(each[0]))

        # A pull request leaves its snapshot with its inputs, only where its tests passed the first time and it is no
        # fork's; the job of the queue alone asks for one.
        def step(name):
            return re.search(rf"^      - name: {re.escape(name)}.*?(?=^      - |\Z)", job, re.DOTALL | re.MULTILINE).group(0)

        keep = step("Keep the client-core reach snapshot for the queue's run of this pull request")
        self.assertEqual(re.search(r"^        if: (.*)$", keep, re.MULTILINE).group(1).split(" && "), [
            "github.event_name == 'pull_request'", "github.event.pull_request.head.repo.full_name == github.repository",
            "!startsWith(github.head_ref, 'fork-pr-')", "steps.test.outcome == 'success'",
            "steps.test.outputs.keep_record == 'true'", "github.run_attempt == 1"])
        for want in ("uses: actions/upload-artifact@v7", "continue-on-error: true", "name: client-core-pr-reach\n", "/pr-record/\n"):
            self.assertIn(want, keep)
        kept = re.search(r"^          (if \{ \[ \"\$GITHUB_EVENT_NAME\" = merge_group \].*?^          fi)$", job, re.DOTALL | re.MULTILINE).group(1)
        self.assertEqual(re.search(r"^        if: (.*)$", step("Tell what the client core's tests depend on"), re.MULTILINE).group(1),
                         "github.event_name == 'pull_request' || github.event_name == 'merge_group'")
        tell = re.search(r"^        run: \|\n(.*)", step("Tell what the client core's tests depend on"), re.DOTALL | re.MULTILINE).group(1)
        tell = re.sub(r"^      #.*\n", "", tell, flags=re.MULTILINE)
        with tempfile.TemporaryDirectory() as tmp:
            for n, (ev, rc, left, files, want) in enumerate([
                ("pull_request", 0, 60, "reach inputs", {"keep_record"}), ("pull_request", 0, 60, "reach", set()),
                ("pull_request", 0, 60, "inputs", set()), ("pull_request", 1, 60, "reach inputs", set()),
                ("pull_request", 0, 7, "reach inputs", set()), ("merge_group", 0, 60, "reach inputs", {"keep_reach"}),
                ("push", 0, 60, "reach inputs", set()),
            ]):
                with self.subTest(event=ev, rc=rc, left=left, files=files):
                    rtmp = os.path.join(tmp, str(n))
                    os.makedirs(rtmp)
                    for name in files.split():
                        with open(os.path.join(rtmp, f"client-core-{name}.json"), "w", encoding="utf-8") as rf:
                            rf.write(name)
                    out = os.path.join(rtmp, "out")
                    open(out, "w").close()
                    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "RUNNER_TEMP": rtmp, "GITHUB_EVENT_NAME": ev, "GITHUB_OUTPUT": out,
                           "RC": str(rc), "JOB_END": str(1000 + left), "T2": "1000"}
                    subprocess.run(["bash", "-euo", "pipefail", "-c", kept], env=env, check=True)
                    with open(out, encoding="utf-8") as rf:
                        self.assertEqual({line.removesuffix("=true\n") for line in rf}, want)
                    record = os.path.join(rtmp, "pr-record")
                    self.assertEqual(sorted(os.listdir(record)) if os.path.isdir(record) else [],
                                     ["inputs.json", "reach.json"] if "keep_record" in want else [])
            for ev in ("pull_request", "merge_group"):
                with self.subTest(tell=ev):
                    rtmp = os.path.join(tmp, ev)
                    os.makedirs(os.path.join(rtmp, "bin"))
                    for name, text in (("python3", 'echo "$*" >> "$RUNNER_TEMP/asked"'), ("nohup", "shift 8; exec \"$@\"")):
                        path = os.path.join(rtmp, "bin", name)
                        with open(path, "w", encoding="utf-8") as rf:
                            rf.write(f"#!/bin/sh\n{text}\n")
                        os.chmod(path, 0o755)
                    env = {"PATH": os.path.join(rtmp, "bin") + ":" + os.environ.get("PATH", "/usr/bin:/bin"), "RUNNER_TEMP": rtmp, "GITHUB_EVENT_NAME": ev}
                    subprocess.run(["bash", "-euo", "pipefail", "-c", tell + "\nwait\n"], env=env, check=True)
                    with open(os.path.join(rtmp, "asked"), encoding="utf-8") as rf:
                        asked = [re.search(r"ci_core_reach\.py (\S+)", line).group(1) for line in rf]
                    self.assertEqual(asked, ["inputs", "take-pr"] if ev == "merge_group" else ["inputs"])

        # pack-ci skips --used-since when an incremental main push ran.
        m_used = re.search(
            r'            (used_since=\(\)\n            if \[ "\$\{\{ steps\.test\.outcome \}\}" = success \] && \[ ! -f "\$RUNNER_TEMP/cas-affected-used" \]; then\n              used_since=\(--used-since "\$JOB_START_EPOCH"\)\n            fi)',
            job,
        )
        self.assertIsNotNone(m_used, "missing guarded used_since block in save-budget")
        used_block = m_used.group(1)
        with tempfile.TemporaryDirectory() as tmp:
            for outcome, marker, want_used in [
                ("success", False, True),
                ("success", True, False),
                ("failure", False, False),
                ("failure", True, False),
            ]:
                with self.subTest(outcome=outcome, marker=marker):
                    rtmp = os.path.join(tmp, f"rtmp-{outcome}-{marker}")
                    os.makedirs(rtmp, exist_ok=True)
                    if marker:
                        open(os.path.join(rtmp, "cas-affected-used"), "w").close()
                    rendered = used_block.replace("${{ steps.test.outcome }}", outcome)
                    p = subprocess.run(
                        ["bash", "-c", f'set -euo pipefail\n{rendered}\nprintf "USED=%s\\n" "${{used_since[*]}}"'],
                        env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "RUNNER_TEMP": rtmp, "JOB_START_EPOCH": "123"},
                        text=True, capture_output=True, check=True,
                    )
                    self.assertEqual("--used-since 123" in p.stdout, want_used, p.stdout)

    def test_client_core_cold_cas_prewarm_and_probe_classification(self) -> None:
        blocks = _job_blocks(self.workflow)
        plan = blocks["plan"]
        self.assertIn("cold_client_core_pin: ${{ steps.cold-core-pin.outputs.cold_client_core_pin }}", plan)
        emit_block = plan.split("emit_all()", 1)[1].split("validate_plan()", 1)[0]
        self.assertNotIn("cold_client_core_pin", emit_block)
        validate_block = plan.split("validate_plan()", 1)[1].split('if [ "${GITHUB_EVENT_NAME:-}" = "schedule" ]', 1)[0]
        self.assertNotIn("cold_client_core_pin", validate_block)
        m_classify = re.search(
            r"- name: Classify cold client-core pin\n[\s\S]*?run: \|\n((?:          [^\n]*\n)+)",
            plan,
        )
        self.assertIsNotNone(m_classify)
        script = m_classify.group(1)
        with tempfile.TemporaryDirectory() as tmp:
            for event, enabled, matched, want in (
                ("merge_group", "true", "", "true"),
                ("merge_group", "true", "pion-ui-cas-client-core-linux-x64-v2-abc-def", "false"),
                ("merge_group", "false", "", "false"),
                ("pull_request", "true", "", "false"),
                ("push", "true", "", "false"),
                ("schedule", "true", "", "false"),
            ):
                out_file = os.path.join(tmp, f"out-{event}-{enabled}-{bool(matched)}")
                with open(out_file, "w", encoding="utf-8"):
                    pass
                subprocess.run(
                    ["bash", "-euo", "pipefail", "-c", script],
                    env={
                        "PATH": os.environ["PATH"],
                        "GITHUB_OUTPUT": out_file,
                        "GITHUB_EVENT_NAME": event,
                        "CLIENT_CORE_TEST": enabled,
                        "MATCHED_KEY": matched,
                        "PION_SHA": "0" * 40,
                    },
                    check=True,
                    capture_output=True,
                    text=True,
                )
                with open(out_file, encoding="utf-8") as fh:
                    self.assertEqual(fh.read().strip(), f"cold_client_core_pin={want}", (event, enabled, matched))

        cold = blocks["pion-client-core-cold-cas"]
        self.assertIn('--no-run --write-reach "$RUNNER_TEMP/no-run-reach.json"', cold)
        self.assertIn('rm -f "$RUNNER_TEMP/no-run-reach.json"', cold)
        self.assertIn('cache pack-ci --drop-ssa --used-since "$JOB_START_EPOCH"', cold)
        self.assertNotIn("--drop-testbin", cold)
        self.assertNotIn("--drop-bin", cold)
        self.assertNotIn("uses: actions/cache/save@", cold)
        self.assertEqual(checkouts(self.workflow)["pion-client-core-cold-cas"], checkouts(self.workflow)["pion-client-core-test"])

    def test_windows_cold_cas_prewarm_and_probe_classification(self) -> None:
        blocks = _job_blocks(self.workflow)
        plan = blocks["plan"]
        self.assertIn("cold_win_x64_pin: ${{ steps.cold-win-pin.outputs.cold_win_x64_pin }}", plan)
        self.assertIn("cold_win_arm64_pin: ${{ steps.cold-win-pin.outputs.cold_win_arm64_pin }}", plan)
        emit_block = plan.split("emit_all()", 1)[1].split("validate_plan()", 1)[0]
        self.assertNotIn("cold_win_x64_pin", emit_block)
        self.assertNotIn("cold_win_arm64_pin", emit_block)
        validate_block = plan.split("validate_plan()", 1)[1].split('if [ "${GITHUB_EVENT_NAME:-}" = "schedule" ]', 1)[0]
        self.assertNotIn("cold_win_x64_pin", validate_block)
        self.assertNotIn("cold_win_arm64_pin", validate_block)
        self.assertNotIn("pion-ui-cas-host-win", plan)
        self.assertIn("ci_plan_pion_ui.py --probe-win-cas --github-output \"$GITHUB_OUTPUT\"", plan)

        pion_sha = "e" * 40
        lock_hash = "a" * 64
        x64_base = win_cas_key_base("x64", pion_sha, lock_hash)
        arm64_base = win_cas_key_base("arm64", pion_sha, lock_hash)

        # Direct entry classification adversarial cases.
        self.assertTrue(has_warm_win_cas_entry(
            [{"ref": "refs/heads/main", "key": f"{x64_base}0123456789abcdef"}],
            x64_base,
        ))
        self.assertFalse(has_warm_win_cas_entry(
            [{"ref": "refs/heads/main", "key": f"{x64_base}51966589781-1"}],
            x64_base,
        ))
        self.assertFalse(has_warm_win_cas_entry(
            [{"ref": "refs/pull/17714/merge", "key": f"{x64_base}0123456789abcdef"}],
            x64_base,
        ))
        self.assertFalse(has_warm_win_cas_entry([], x64_base))
        self.assertFalse(has_warm_win_cas_entry(
            [{"ref": "refs/heads/main", "key": f"pion-ui-cas-host-win-x64-v2-{'b' * 40}-{lock_hash}-0123456789abcdef"}],
            x64_base,
        ))
        self.assertFalse(has_warm_win_cas_entry(
            [{"ref": "refs/heads/main", "key": x64_base.upper() + "0123456789abcdef"}],
            x64_base,
        ))
        self.assertFalse(has_warm_win_cas_entry(
            [{"ref": "refs/heads/main", "key": f"{x64_base}0123ABCDEF"}],
            x64_base,
        ))
        self.assertFalse(has_warm_win_cas_entry(
            [{"ref": "refs/heads/main", "key": x64_base}],
            x64_base,
        ))

        # Non-merge_group or host_win != true performs zero API calls.
        for event, host_win in (
            ("pull_request", "true"),
            ("push", "true"),
            ("schedule", "true"),
            ("merge_group", "false"),
            ("merge_group", ""),
        ):
            calls: list[str] = []
            res = probe_win_cold_cas(
                "AFK-surf/monoid",
                pion_sha,
                lock_hash,
                event_name=event,
                host_win=host_win,
                run_gh_api=lambda p, c=calls: (c.append(p), (0, "{}", ""))[1],
                warn=lambda _m: None,
                log=lambda _m: None,
            )
            self.assertEqual(res, {"cold_win_x64_pin": False, "cold_win_arm64_pin": False}, (event, host_win))
            self.assertEqual(calls, [], (event, host_win))

        # Warm hit on x64 (page 2), cold miss on arm64 (partial + PR ref only).
        def fake_api_mixed(path: str) -> tuple[int, str, str]:
            if f"key={x64_base}&" in path:
                if "&page=1" in path:
                    page1 = [{"ref": "refs/heads/main", "key": f"{x64_base}111-1"} for _ in range(100)]
                    return 0, json.dumps({"total_count": 101, "actions_caches": page1}), ""
                self.assertIn("&page=2", path)
                return 0, json.dumps({
                    "total_count": 101,
                    "actions_caches": [{"ref": "refs/heads/main", "key": f"{x64_base}deadbeef01234567"}],
                }), ""
            self.assertIn(f"key={arm64_base}&", path)
            return 0, json.dumps({
                "total_count": 2,
                "actions_caches": [
                    {"ref": "refs/heads/main", "key": f"{arm64_base}51966589781-1"},
                    {"ref": "refs/pull/17714/merge", "key": f"{arm64_base}deadbeef01234567"},
                ],
            }), ""

        res = probe_win_cold_cas(
            "AFK-surf/monoid",
            pion_sha,
            lock_hash,
            event_name="merge_group",
            host_win="true",
            run_gh_api=fake_api_mixed,
            warn=lambda m: self.fail(f"unexpected warning: {m}"),
            log=lambda _m: None,
        )
        self.assertEqual(res, {"cold_win_x64_pin": False, "cold_win_arm64_pin": True})

        # API error / invalid JSON fails open to False with a warning.
        for bad_resp in (
            (1, "", "HTTP 502"),
            (0, "not-json", ""),
            (0, json.dumps({"total_count": 0}), ""),
        ):
            warnings: list[str] = []
            res = probe_win_cold_cas(
                "AFK-surf/monoid",
                pion_sha,
                lock_hash,
                event_name="merge_group",
                host_win="true",
                run_gh_api=lambda _p, r=bad_resp: r,
                warn=warnings.append,
                log=lambda _m: None,
            )
            self.assertEqual(res, {"cold_win_x64_pin": False, "cold_win_arm64_pin": False}, bad_resp)
            self.assertEqual(len(warnings), 2, bad_resp)

        # Invalid pion_sha / lock_hash fails open with zero API calls.
        bad_calls: list[str] = []
        bad_warnings: list[str] = []
        res = probe_win_cold_cas(
            "AFK-surf/monoid",
            "not-a-sha",
            lock_hash,
            event_name="merge_group",
            host_win="true",
            run_gh_api=lambda p: (bad_calls.append(p), (0, "{}", ""))[1],
            warn=bad_warnings.append,
            log=lambda _m: None,
        )
        self.assertEqual(res, {"cold_win_x64_pin": False, "cold_win_arm64_pin": False})
        self.assertEqual(bad_calls, [])
        self.assertEqual(len(bad_warnings), 1)

        # Workflow structure parity, prewarm script contract, and sparse-checkout identity.
        self.assertLess(len(self.workflow.encode("utf-8")), 512000)
        prewarm_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ci_win_cold_cas_prewarm.sh")
        with open(prewarm_path, encoding="utf-8") as fh:
            prewarm_script = fh.read()
        self.assertIn("DEADLINE=150", prewarm_script)
        self.assertIn('PION_TARGET="amd64_win"', prewarm_script)
        self.assertIn('PION_TARGET="arm64_win"', prewarm_script)
        stage_cmd = (
            '--target "$PION_TARGET" --emit-staticlib '
            '"$RUNNER_TEMP/prewarm-stillfail-${ARCH}.a" pion/app/packages/stillfail'
        )
        full_cmd = 'build-stillfail.sh windows "$RUNNER_TEMP/libstillfail_win_${ARCH}.a"'
        self.assertIn(stage_cmd, prewarm_script)
        self.assertIn(full_cmd, prewarm_script)
        self.assertLess(prewarm_script.index(stage_cmd), prewarm_script.index(full_cmd))
        self.assertIn('if [ "$stage_rc" -ne 0 ] && [ "$stage_rc" -ne 124 ]; then', prewarm_script)
        self.assertIn('if [ "$rc" -ne 0 ] && [ "$rc" -ne 124 ]; then', prewarm_script)
        self.assertIn('if [ "$rc" -eq 0 ]; then', prewarm_script)
        self.assertNotIn('if [ "$committed" -gt 0 ]; then', prewarm_script)
        self.assertNotIn("check-native-host.sh", prewarm_script)
        self.assertNotIn("fetch-webview2", prewarm_script)
        self.assertNotIn("win_native_tests", prewarm_script)
        self.assertNotIn("zstd", prewarm_script)
        for job, cold_job, arch, cap in (
            ("pion-app-host-windows", "pion-app-host-windows-cold-cas", "x64", "400"),
            ("pion-app-host-windows-arm64", "pion-app-host-windows-arm64-cold-cas", "arm64", "400"),
        ):
            cold = blocks[cold_job]
            self.assertIn(f'PION_CACHE_MAX_MB: "{cap}"', cold)
            self.assertIn(f"run: bash pion/app/scripts/ci_win_cold_cas_prewarm.sh {arch}", cold)
            self.assertNotIn("check-native-host.sh", cold)
            self.assertNotIn("fetch-webview2", cold)
            self.assertNotIn("win_native_tests", cold)
            self.assertNotIn("uses: actions/cache/save@", cold)
            self.assertNotIn("zstd", cold)
            self.assertIn("retention-days: 1", cold)
            self.assertIn("compression-level: 1", cold)
            self.assertIn("if-no-files-found: error", cold)
            self.assertEqual(checkouts(self.workflow)[cold_job], checkouts(self.workflow)[job])


_SHARD_RESULT = "TEST_CI_PLAN_PION_UI_SHARD"


def _all_tests() -> list[unittest.TestCase]:
    """Every test of this module, in the loader's order: the same list in each process, so `--shard i/n` names one."""
    tests: list[unittest.TestCase] = []
    todo = [unittest.defaultTestLoader.loadTestsFromModule(sys.modules[__name__])]
    while todo:
        for t in todo.pop(0):
            (todo if isinstance(t, unittest.TestSuite) else tests).append(t)
    return tests


def _run_shard(i: int, n: int) -> int:
    """`--shard i/n`: the tests at places i, i+n, ... of _all_tests(), run as unittest runs them (the module's fixtures
    around them), what failed on stderr and the counts in one last line of stdout for the parent."""
    tests = _all_tests()
    r = unittest.TextTestRunner(stream=sys.stderr, verbosity=0).run(unittest.TestSuite(tests[i::n]))
    bad = len(r.failures) + len(r.errors)
    sys.stdout.write(f"{_SHARD_RESULT} {r.testsRun} {bad} {len(r.skipped)}\n")
    return 1 if bad else 0


def _main_parallel() -> int:
    """Every test, a few processes at a time: almost all of their time is waiting on the git each one runs, two
    thousand processes in all (unittest.main's one at a time took 10 s of plan's and check-linux's checks). Each share
    is a fresh interpreter (`--shard i/n`), never a fork of this one: a forked pool's worker hung on a lock its parent
    held as it forked (futex_wait_queue), and the job with it."""
    import time as _time
    total = len(_all_tests())
    n = max(1, min(4, len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else (os.cpu_count() or 1)))
    started = _time.monotonic()
    # (each share's output in files of its own, so none waits on a full pipe the parent is not reading yet)
    logs = [(tempfile.TemporaryFile(), tempfile.TemporaryFile()) for _ in range(n)]
    procs = [
        subprocess.Popen([sys.executable, "-B", os.path.abspath(__file__), "--shard", f"{i}/{n}"],
                         stdout=logs[i][0], stderr=logs[i][1], stdin=subprocess.DEVNULL)
        for i in range(n)
    ]
    ran = bad = skipped = 0
    for i, proc in enumerate(procs):
        proc.wait()
        out, err = (f.seek(0) or f.read() for f in logs[i])
        for f in logs[i]:
            f.close()
        last = out.decode("utf-8", "replace").strip().splitlines()[-1:] or [""]
        fields = last[0].split()
        if len(fields) != 4 or fields[0] != _SHARD_RESULT:
            sys.stderr.write(f"shard {i}/{n} exited {proc.returncode} without its counts\n")
            sys.stderr.write(out.decode("utf-8", "replace") + err.decode("utf-8", "replace"))
            bad += 1
            continue
        ran += int(fields[1])
        bad += int(fields[2])
        skipped += int(fields[3])
        if proc.returncode != 0 or int(fields[2]):
            sys.stderr.write(err.decode("utf-8", "replace"))
            if proc.returncode != 0 and not int(fields[2]):
                sys.stderr.write(f"shard {i}/{n} exited {proc.returncode}\n")
                bad += 1
    if ran != total:
        sys.stderr.write(f"ran {ran} of {total} tests\n")
        bad += 1
    sys.stderr.write(f"Ran {ran} tests in {_time.monotonic() - started:.3f}s ({n} processes)"
                     f"{f', {skipped} skipped' if skipped else ''}\n\n{'FAILED' if bad else 'OK'}\n")
    return 1 if bad else 0


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--shard":
        _i, _n = (int(x) for x in sys.argv[2].split("/"))
        sys.exit(_run_shard(_i, _n))
    # (arguments, a test named or unittest's flags: unittest.main's own run)
    if len(sys.argv) > 1 or sys.platform == "win32":
        unittest.main()
    sys.exit(_main_parallel())
