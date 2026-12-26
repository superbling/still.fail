#!/usr/bin/env python3
"""Unit tests for `pion/station/scripts/ci_plan_pion_station.py`."""
from __future__ import annotations

import os
import pathlib
import random
import re
import subprocess
import sys
import tempfile
import unittest

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[2]
PLANNER_PATH = SCRIPT_DIR / "ci_plan_pion_station.py"
DOC = "pion/station/AGENTS.md"
GATE_TEST = "pion/station-host/tests/e2e/builders-readers-parity.test.ts"
WORKFLOW_PATH = REPO_ROOT / ".github/workflows/pion-station.yml"
sys.path.insert(0, str(SCRIPT_DIR))

import ci_plan_pion_station as planner  # noqa: E402

IMPORT_FROM_RE = re.compile(
    r"""(?m)^\s*(?:import|export)\b[^'";]*?\bfrom\s*['"](\.[^'"]+)['"]"""
)
IMPORT_BARE_RE = re.compile(r"""(?m)^\s*import\s+['"](\.[^'"]+)['"]""")
IMPORT_DYN_RE = re.compile(r"""\bimport\(\s*['"](\.[^'"]+)['"]\s*\)""")


def _resolve_relative_import(from_file: str, spec: str) -> str | None:
    base = os.path.normpath(os.path.join(os.path.dirname(from_file), spec))
    candidates = [base]
    if not os.path.splitext(base)[1]:
        candidates.extend([base + ".ts", base + ".mts", base + ".mjs", base + ".js", os.path.join(base, "index.ts")])
    if spec.endswith(".js"):
        candidates.append(base[:-3] + ".ts")
    root = str(REPO_ROOT) + os.sep
    for cand in candidates:
        if os.path.isfile(cand):
            return cand if cand.startswith(root) else None
    return None


def _direct_imports(path: str, cache: dict[str, list[str]]) -> list[str]:
    cached = cache.get(path)
    if cached is not None:
        return cached
    targets: list[str] = []
    if path.endswith((".ts", ".mts", ".mjs", ".js")):
        with open(path, encoding="utf-8", errors="ignore") as f:
            text = f.read()
        for regex in (IMPORT_FROM_RE, IMPORT_BARE_RE, IMPORT_DYN_RE):
            for m in regex.finditer(text):
                target = _resolve_relative_import(path, m.group(1))
                if target is not None and target not in targets:
                    targets.append(target)
    cache[path] = targets
    return targets


def _import_closure(entry: pathlib.Path, cache: dict[str, list[str]]) -> set[str]:
    visited: set[str] = set()
    stack = [os.path.normpath(str(entry))]
    while stack:
        cur = stack.pop()
        if cur in visited:
            continue
        visited.add(cur)
        stack.extend(t for t in _direct_imports(cur, cache) if t not in visited)
    cut = len(str(REPO_ROOT)) + 1
    return {p[cut:].replace(os.sep, "/") for p in visited}


class TestCiPlanPionStation(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.workflow_text = WORKFLOW_PATH.read_text(encoding="utf-8")
        cls.gate_tests = planner.parse_workflow_gate_tests(cls.workflow_text)
        # Independent of the planner's own scan, so a pattern it misses cannot pass by itself.
        cls.required_by_dep: dict[str, set[str]] = {}
        cls.missing_tests: list[str] = []
        import_cache: dict[str, list[str]] = {}
        for test_path, gates in cls.gate_tests.items():
            full = REPO_ROOT / test_path
            if not full.is_file():
                cls.missing_tests.append(test_path)
                continue
            for dep in _import_closure(full, import_cache):
                cls.required_by_dep.setdefault(dep, set()).update(gates)

    def test_parses_every_gate_job(self) -> None:
        gates_seen = set().union(*self.gate_tests.values())
        self.assertEqual(gates_seen, set(planner.ALL_GATE_KEYS))
        self.assertGreaterEqual(len(self.gate_tests), 7)
        self.assertEqual(self.gate_tests[GATE_TEST], {"gate_reader_parity"})

    def test_every_workflow_test_routes_only_to_owning_gates(self) -> None:
        for test_path, expected_gates in self.gate_tests.items():
            res = planner.plan([test_path], self.gate_tests)
            self.assertFalse(res["run_pion_unit"], test_path)
            self.assertFalse(res["run_build_linux"], test_path)
            for gate_key in planner.ALL_GATE_KEYS:
                self.assertEqual(res[gate_key], gate_key in expected_gates, f"{test_path} -> {gate_key}")
            self.assertTrue(res["any_gate"], test_path)

    def test_import_closure_of_all_gate_tests_never_misses_a_gate(self) -> None:
        """Every file transitively imported by any gate test must enable at least every gate that imports it."""
        self.assertEqual(self.missing_tests, [], "missing workflow test files")
        self.assertGreaterEqual(len(self.required_by_dep), 40)
        for dep, required_gates in sorted(self.required_by_dep.items()):
            # Pair with a known no-op doc so unrecognized deps cannot pass via fail-open.
            res = planner.plan([dep, "pion/station/AGENTS.md"], self.gate_tests)
            for gate_key in required_gates:
                self.assertTrue(
                    res[gate_key],
                    f"{dep} is imported by {gate_key} but planner skipped {gate_key}",
                )

    def test_main_and_all_enable_everything(self) -> None:
        for kw in ({"main": True}, {"force_all": True}):
            res = planner.plan([GATE_TEST], self.gate_tests, **kw)
            self.assertTrue(all(res.values()), kw)

    def test_empty_diff_and_unknown_only_fail_open(self) -> None:
        self.assertTrue(all(planner.plan([], self.gate_tests).values()))
        self.assertTrue(all(planner.plan(["some/unknown/trigger.txt"], self.gate_tests).values()))

    def test_non_base_codec_pion_base_runs_only_base_unit(self) -> None:
        res = planner.plan(["pion/base/packages/sql/src/db.pion"], self.gate_tests)
        self.assertTrue(res["run_pion_base_unit"])
        self.assertTrue(res["run_pion_unit"])
        self.assertFalse(res["run_pion_station_unit"])
        self.assertFalse(res["run_build_linux"])
        self.assertFalse(res["any_gate"])

    def test_base_codec_runs_everything(self) -> None:
        res = planner.plan(["pion/base/packages/base_codec/src/json.pion"], self.gate_tests)
        self.assertTrue(all(res.values()))

    def test_pion_station_runs_station_unit_build_and_all_gates(self) -> None:
        res = planner.plan(["pion/station/packages/smoke/src/main.pion"], self.gate_tests)
        self.assertTrue(res["run_pion_station_unit"])
        self.assertFalse(res["run_pion_base_unit"])
        self.assertTrue(res["run_pion_unit"])
        self.assertTrue(res["run_build_linux"])
        for g in planner.ALL_GATE_KEYS:
            self.assertTrue(res[g])

    def test_pion_station_docs_only_skip_build_and_gates(self) -> None:
        for doc in (
            "pion/station/AGENTS.md",
            "pion/station/CLAUDE.md",
            "pion/station/README.md",
            "pion/station/docs/sessions-host-contract.md",
            "pion/station/packages/smoke/README.md",
        ):
            res = planner.plan([doc], self.gate_tests)
            self.assertFalse(res["run_pion_unit"], doc)
            self.assertFalse(res["run_build_linux"], doc)
            self.assertFalse(res["any_gate"], doc)

    def test_readops_harness_runs_only_build_linux(self) -> None:
        res = planner.plan(
            ["pion/station-test-harness/packages/station_readops_harness/src/main.pion"],
            self.gate_tests,
        )
        self.assertFalse(res["run_pion_unit"])
        self.assertTrue(res["run_build_linux"])
        self.assertFalse(res["any_gate"])

    def test_client_shell_runs_build_and_all_gates(self) -> None:
        res = planner.plan(["client/shell/src/lib.rs"], self.gate_tests)
        self.assertFalse(res["run_pion_unit"])
        self.assertTrue(res["run_build_linux"])
        for g in planner.ALL_GATE_KEYS:
            self.assertTrue(res[g])

    def test_natives_no_gate_takes_run_nothing(self) -> None:
        self.assertFalse(any(planner.plan(["station/native/mesh/src/lib.rs"], self.gate_tests).values()))
        push_patterns = planner.parse_workflow_push_paths(self.workflow_text)
        for path in ("pion/runner/scripts/build.sh", "pion/launcher/scripts/build.sh"):
            res = planner.plan([path], self.gate_tests, allow_unrelated=True, push_patterns=push_patterns)
            self.assertFalse(any(res.values()), path)

    def test_station_test_helpers_run_all_gates_without_pion_build(self) -> None:
        for path in (
            "station/test/support/store/backfill.ts",
            "station/test/fixtures/reader-serve/golden.json",
            "station/test/reader-modes.ts",
            "station/test/pion-pinned.ts",
            "station/other-file.ts",
        ):
            res = planner.plan([path], self.gate_tests)
            self.assertFalse(res["run_pion_unit"], path)
            self.assertFalse(res["run_build_linux"], path)
            for g in planner.ALL_GATE_KEYS:
                self.assertTrue(res[g], f"{path} -> {g}")

    def test_unrelated_file_alongside_targeted_test_does_not_widen(self) -> None:
        res = planner.plan(
            ["docs/operations.md", "apps/mbui/README.md", GATE_TEST],
            self.gate_tests,
        )
        self.assertFalse(res["run_pion_unit"])
        self.assertFalse(res["run_build_linux"])
        self.assertTrue(res["gate_reader_parity"])

    def test_planner_test_only_skips_all_downstream_vms(self) -> None:
        res = planner.plan(["pion/station/scripts/test_ci_plan_pion_station.py"], self.gate_tests)
        self.assertFalse(res["run_pion_unit"])
        self.assertFalse(res["run_build_linux"])
        self.assertFalse(res["any_gate"])

    def test_workflow_or_planner_edit_runs_everything_even_combined_with_test(self) -> None:
        for p in (
            ".github/workflows/pion-station.yml",
            "./.github/workflows/pion-station.yml",
            "pion/station/scripts/ci_plan_pion_station.py",
        ):
            for paths in ([p], [p, GATE_TEST]):
                res = planner.plan(paths, self.gate_tests)
                self.assertTrue(all(res.values()), paths)

    def test_moved_shared_file_routes_by_imports_not_path_prefixes(self) -> None:
        """A shared file a gate test imports may move (#12171 and #12205 each moved one); the planner must follow."""
        required = self.required_by_dep.get("shared/shapes/schema.ts", set())
        self.assertIn("gate_reader_parity", required)
        res = planner.plan(["shared/shapes/schema.ts", DOC], self.gate_tests)
        for gate_key in required:
            self.assertTrue(res[gate_key], gate_key)
        self.assertFalse(res["run_pion_unit"])
        self.assertFalse(res["run_build_linux"])
        source = PLANNER_PATH.read_text(encoding="utf-8")
        for prefix in ('"client/i18n/', '"shared/', "shared/shapes/"):
            self.assertNotIn(prefix, source)

    def test_unfiltered_unrelated_paths_return_all_false_without_building_gate_deps(self) -> None:
        push_patterns = planner.parse_workflow_push_paths(self.workflow_text)
        orig_cached = planner._cached_gate_deps
        called = False

        def fail_if_called(*args, **kwargs):
            nonlocal called
            called = True
            return orig_cached(*args, **kwargs)

        planner._cached_gate_deps = fail_if_called
        try:
            for paths in (
                ["pion/ui/packages/sf/src/button.pion"],
                ["pion/app/packages/sfapp/src/main.pion"],
                ["pion/client-core/packages/sync/src/sync.pion"],
                ["docs/operations.md"],
                ["README.md"],
            ):
                res = planner.plan(
                    paths,
                    self.gate_tests,
                    allow_unrelated=True,
                    push_patterns=push_patterns,
                )
                self.assertFalse(any(res.values()), f"{paths} -> {res}")
                self.assertFalse(called, f"build_gate_import_map should not run for {paths}")
        finally:
            planner._cached_gate_deps = orig_cached

    def test_import_map_is_read_only_where_it_can_change_the_plan(self) -> None:
        push_patterns = planner.parse_workflow_push_paths(self.workflow_text)

        def matters(*paths: str, pr: bool = False) -> bool:
            return planner.import_map_matters(
                list(paths), self.gate_tests, pr_mode=pr, allow_unrelated=True, push_patterns=push_patterns
            )

        # A merge group's shared source: only the map says which gates load it.
        self.assertTrue(matters("shared/shapes/schema.ts"))
        # The same beside a change that runs every gate, and on a pull request, which defers what the map would add.
        self.assertFalse(matters("shared/shapes/schema.ts", "station/test/setup-env.mjs"))
        self.assertFalse(matters("shared/shapes/schema.ts", pr=True))
        # A push path no rule names fails open unless the map holds it, on a pull request too.
        self.assertTrue(planner._matches_any_push_path("shared/x.ts", [planner._compile_workflow_glob("shared/**")]))
        for pr in (False, True):
            self.assertTrue(
                planner.import_map_matters(
                    ["shared/x.ts"], self.gate_tests, pr_mode=pr, allow_unrelated=True, push_patterns=["shared/**"]
                )
            )

    def test_plan_without_the_import_map_equals_every_maps_plan(self) -> None:
        pool = [
            "shared/whitespace.ts", "client/i18n/brand.ts", "web/src/a.ts", "Makefile", "scripts/native.ts",
            "station/test/setup-env.mjs", GATE_TEST, "station/native/runner/x.ts",
            "pion/base/packages/net/x.ts", "pion/station/packages/x.pion", "pion/station-test-harness/build.ts",
            "pion/station-host/tests/e2e/helper.ts", "pion/launcher/tests/a.mjs", "vendor/x.js", "docs/a.md",
            "unnamed/push.ts",
        ]
        rng = random.Random(1)
        skipped = 0
        for _ in range(600):
            paths = rng.sample(pool, rng.randint(1, 4))
            mode = {
                "pr_mode": rng.random() < 0.5,
                "allow_unrelated": rng.random() < 0.8,
                "push_patterns": ["shared/**", "unnamed/**"],
            }
            if planner.import_map_matters(paths, self.gate_tests, **mode):
                continue
            skipped += 1
            want = planner.plan(paths, self.gate_tests, gate_deps={}, **mode)
            for _ in range(5):
                deps = {
                    p: set(rng.sample(planner.ALL_GATE_KEYS, rng.randint(0, len(planner.ALL_GATE_KEYS))))
                    for p in paths
                    if planner._may_be_in_gate_deps(p, self.gate_tests) and rng.random() < 0.7
                }
                self.assertEqual(planner.plan(paths, self.gate_tests, gate_deps=deps, **mode), want, (paths, deps, mode))
        self.assertGreater(skipped, 150)

    def _tracked_in_import_map(self) -> list[str]:
        """The repository's own files in the map, by the index: a plan job's checkout holds the sources alone."""
        deps = planner.build_gate_import_map(self.gate_tests, REPO_ROOT)
        assert deps is not None
        listed = subprocess.run(["git", "ls-files", "-z"], cwd=REPO_ROOT, check=True, capture_output=True).stdout
        tracked = sorted(set(listed.decode("utf-8", "surrogateescape").split("\0")) & set(deps))
        self.assertGreater(len(tracked), 40)
        return tracked

    def test_no_file_in_the_import_map_is_one_the_names_rule_out(self) -> None:
        missed = [
            p
            for p in self._tracked_in_import_map()
            # (these have path rules of their own and are never looked up)
            if not p.startswith(planner.IMPORT_MAP_EXEMPT_PREFIXES)
            and not planner._may_be_in_gate_deps(p, self.gate_tests)
        ]
        self.assertEqual(missed, [], "the plan would never read the map for these")

    def test_expanding_the_sources_takes_the_import_map_and_keeps_the_checkouts_files(self) -> None:
        """Runs the workflow's own `expand_sources` on a repository of these files alone."""
        job = self.workflow_text.split("\n  pion-unit:\n", 1)[1].split("\n  wait-shell:\n", 1)[0]
        func = re.search(r"^ {10}expand_sources\(\) \{\n.*?^ {10}\}\n", job, re.M | re.S)
        dirs = re.search(r"^ {6}PION_UNIT_PATHS: >-\n((?: {8}.*\n)+)", job, re.M)
        cone = re.search(r"^ {10}sparse-checkout: \|\n((?: {12}.*\n)+)", job, re.M)
        assert func and dirs and cone
        # What later steps read from the first checkout (cone mode: with the files beside each directory above).
        kept = [".node-version", "pion/station/TOOLCHAIN", "pion/any.txt", ".github/actions/node/action.yml",
                ".github/workflows/pion-station.yml", "scripts/native.ts", "scripts/x.sh",
                "pion/station/scripts/ci_plan_pion_station.py"]
        copied = ["scripts/git-sparse-expand.sh", "scripts/with-timeout.sh"]
        left_out = ["station/native/x.rs", "web/x.ts"]
        want = {*kept, *copied}
        for p in self._tracked_in_import_map():
            # (`station/`'s own files are never looked up, so there only those whose imports are read matter)
            if p.endswith(tuple(planner.SOURCE_SUFFIXES)) or not p.startswith(planner.IMPORT_MAP_EXEMPT_PREFIXES):
                want.add(p)
        with tempfile.TemporaryDirectory() as td:
            repo = pathlib.Path(td)

            def run(*args: str) -> None:
                subprocess.run(args, cwd=repo, check=True, capture_output=True,
                               env={**os.environ, "PION_UNIT_PATHS": " ".join(dirs[1].split())})

            for p in want | set(left_out):
                (repo / p).parent.mkdir(parents=True, exist_ok=True)
                (repo / p).write_bytes((REPO_ROOT / p).read_bytes() if p in copied else b"")
            run("git", "init", "-q")
            run("git", "add", "-A", "-f")
            run("git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false",
                "commit", "-qm", "t")
            run("git", "sparse-checkout", "set", *cone[1].split())
            before = {p for p in want if (repo / p).is_file()}
            self.assertLessEqual({*kept, *copied}, before)
            run("bash", "-c", f"set -euo pipefail\n{func[0]}\nexpand_sources")
            self.assertEqual(sorted(p for p in want if not (repo / p).is_file()), [])
            self.assertEqual([p for p in left_out if (repo / p).is_file()], [])

    def test_unfiltered_fail_open_on_empty_or_unmapped_push_path(self) -> None:
        push_patterns = planner.parse_workflow_push_paths(self.workflow_text)
        self.assertTrue(all(planner.plan([], self.gate_tests, allow_unrelated=True, push_patterns=push_patterns).values()))
        self.assertTrue(all(planner.plan(["pion/ui/foo.pion"], self.gate_tests, allow_unrelated=True, push_patterns=None).values()))
        res_unmapped = planner.plan(
            ["some/new/unmapped.ts"],
            self.gate_tests,
            allow_unrelated=True,
            push_patterns=["some/new/unmapped.ts"],
        )
        self.assertTrue(all(res_unmapped.values()))

    def test_pr_mode_tiers_indirect_gates_and_keeps_unit_direct_tests_and_harness(self) -> None:
        push_patterns = planner.parse_workflow_push_paths(self.workflow_text)
        # Direct pion/station source edit on PR: runs pion_station_unit, defers build-linux & all gates to merge_group.
        res_station = planner.plan(
            ["pion/station/packages/smoke/src/main.pion"],
            self.gate_tests,
            pr_mode=True,
            allow_unrelated=True,
            push_patterns=push_patterns,
        )
        self.assertTrue(res_station["run_pion_station_unit"])
        self.assertTrue(res_station["run_pion_unit"])
        self.assertFalse(res_station["run_build_linux"])
        self.assertFalse(res_station["any_gate"])

        # Same edit in merge_group mode (pr_mode=False): runs full build-linux + every gate.
        res_mg = planner.plan(
            ["pion/station/packages/smoke/src/main.pion"],
            self.gate_tests,
            pr_mode=False,
            allow_unrelated=True,
            push_patterns=push_patterns,
        )
        self.assertTrue(res_mg["run_pion_station_unit"])
        self.assertTrue(res_mg["run_build_linux"])
        for g in planner.ALL_GATE_KEYS:
            self.assertTrue(res_mg[g], g)

        # Direct gate test edit on PR: runs only that owning gate.
        res_direct_test = planner.plan(
            [GATE_TEST],
            self.gate_tests,
            pr_mode=True,
            allow_unrelated=True,
            push_patterns=push_patterns,
        )
        self.assertFalse(res_direct_test["run_pion_unit"])
        self.assertFalse(res_direct_test["run_build_linux"])
        self.assertTrue(res_direct_test["gate_reader_parity"])

        # Direct harness edit on PR: keeps build-linux.
        res_harness = planner.plan(
            ["pion/station-test-harness/packages/station_readops_harness/src/main.pion"],
            self.gate_tests,
            pr_mode=True,
            allow_unrelated=True,
            push_patterns=push_patterns,
        )
        self.assertTrue(res_harness["run_build_linux"])
        self.assertFalse(res_harness["any_gate"])

        # Workflow / planner self-edit on PR: runs everything for full self-test.
        for wf_file in (".github/workflows/pion-station.yml", "pion/station/scripts/ci_plan_pion_station.py"):
            res_wf = planner.plan(
                [wf_file],
                self.gate_tests,
                pr_mode=True,
                allow_unrelated=True,
                push_patterns=push_patterns,
            )
            self.assertTrue(all(res_wf.values()), wf_file)


def _write(root: pathlib.Path, rel: str, text: str = "") -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


SYNTHETIC_WORKFLOW = """name: pion-station
jobs:
  plan:
    steps:
      - run: python3 pion/station/scripts/ci_plan_pion_station.py
  gate-reader-parity:
    steps:
      - run: node --test station/test/a.test.ts station/test/chain.test.ts
      - run: node --test station/test/b.test.ts station/test/barrel.test.ts
      - run: node --test pion/station-host/tests/e2e/c.test.ts
"""


class TestImportClosureSynthetic(unittest.TestCase):
    """The planner's import closure on a small repository built for each case."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self._tmp.name).resolve()
        _write(self.root, ".github/workflows/pion-station.yml", SYNTHETIC_WORKFLOW)
        _write(self.root, DOC, "# docs\n")
        _write(self.root, "station/test/a.test.ts", "import { util } from '../../moved_pkg/util.ts';\nutil();\n")
        _write(self.root, "moved_pkg/util.ts", "export const util = () => 1;\n")
        _write(self.root, "station/test/b.test.ts", "import { gone } from '../../lib/gone.js';\ngone();\n")
        _write(
            self.root,
            "station/test/chain.test.ts",
            "import {\n  first,\n  type Second,\n} from \"../../chain/one.ts\";\nfirst();\n",
        )
        _write(self.root, "chain/one.ts", "export * from './two.js';\nexport const first = () => 1;\n")
        _write(self.root, "chain/two.ts", "export const load = () => import('./three');\n")
        _write(self.root, "chain/three/index.ts", "const four = require('../four.cjs');\nexport default four;\n")
        _write(
            self.root,
            "chain/four.cjs",
            "const w = new URL('./worker.ts', import.meta.url);\nconst decoy = './decoy.ts';\nmodule.exports = w;\n",
        )
        _write(self.root, "chain/worker.ts", "import './side.mjs';\n")
        _write(self.root, "chain/side.mjs", "export {};\n")
        _write(self.root, "chain/decoy.ts", "export {};\n")
        _write(self.root, "pion/station-host/tests/e2e/c.test.ts", "import '../../../../e2e_only/x.ts';\n")
        _write(self.root, "e2e_only/x.ts", "export {};\n")
        _write(self.root, "station/test/barrel.test.ts", "import { here } from '../../pkg/sub';\nimport '../../old_dir';\n")
        _write(self.root, "pkg/sub/index.ts", "import { up } from '..';\nexport { near } from '.';\n")
        _write(self.root, "pkg/index.ts", "export const up = 1;\n")
        workflow = (self.root / ".github/workflows/pion-station.yml").read_text(encoding="utf-8")
        self.gate_tests = planner.parse_workflow_gate_tests(workflow)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _gates(self, *paths: str) -> set[str]:
        res = planner.plan([*paths, DOC], self.gate_tests, repo_root=self.root)
        self.assertFalse(res["run_pion_unit"], paths)
        self.assertFalse(res["run_build_linux"], paths)
        return {k for k in planner.ALL_GATE_KEYS if res[k]}

    def test_file_in_new_top_level_directory_routes_to_its_importing_gate(self) -> None:
        self.assertEqual(self._gates("moved_pkg/util.ts"), {"gate_reader_parity"})
        self.assertEqual(self._gates("e2e_only/x.ts"), {"gate_reader_parity"})

    def test_multi_hop_imports_of_every_form_route_to_the_gate(self) -> None:
        for path in (
            "chain/one.ts",  # multi-line `import { ... } from`
            "chain/two.ts",  # `export * from './two.js'` names two.ts
            "chain/three/index.ts",  # dynamic import of a directory
            "chain/four.cjs",  # require()
            "chain/worker.ts",  # new URL(..., import.meta.url)
            "chain/side.mjs",  # bare import
        ):
            self.assertEqual(self._gates(path), {"gate_reader_parity"}, path)

    def test_directory_barrels_and_deleted_barrels_route(self) -> None:
        # `from '..'` and `from '.'` name the directory's index.
        self.assertEqual(self._gates("pkg/index.ts"), {"gate_reader_parity"})
        # `'.'` in pkg/sub names pkg/sub/index.ts itself; `'../../old_dir'` names a deleted directory barrel.
        self.assertEqual(self._gates("pkg/sub/index.ts"), {"gate_reader_parity"})
        self.assertFalse((self.root / "old_dir").exists())
        self.assertEqual(self._gates("old_dir/index.ts"), {"gate_reader_parity"})

    def test_string_that_is_not_an_import_does_not_route(self) -> None:
        self.assertEqual(self._gates("chain/decoy.ts"), set())

    def test_deleted_file_still_imported_routes_to_the_gate(self) -> None:
        self.assertFalse((self.root / "lib/gone.ts").exists())
        self.assertEqual(self._gates("lib/gone.ts"), {"gate_reader_parity"})
        self.assertEqual(self._gates("lib/gone.js"), {"gate_reader_parity"})

    def test_resolver_remaps_typescript_esm_suffixes(self) -> None:
        one = self.root / "chain/one.ts"
        self.assertEqual(planner.resolve_relative_import(one, "./two.js", self.root), self.root / "chain/two.ts")
        self.assertEqual(planner.resolve_relative_import(one, "./three", self.root), self.root / "chain/three/index.ts")
        self.assertEqual(planner.resolve_relative_import(one, "./two.js?raw#x", self.root), self.root / "chain/two.ts")
        self.assertIsNone(planner.resolve_relative_import(one, "./missing.js", self.root))
        self.assertIsNone(planner.resolve_relative_import(one, "../../../outside.ts", self.root))

    def test_missing_repo_or_workflow_test_fails_open(self) -> None:
        res = planner.plan(["moved_pkg/util.ts", DOC], self.gate_tests, repo_root=self.root / "nowhere")
        self.assertTrue(all(res.values()))
        (self.root / "station/test/a.test.ts").unlink()
        res = planner.plan(["moved_pkg/util.ts", DOC], self.gate_tests, repo_root=self.root)
        self.assertTrue(all(res.values()))

    def test_cli_nul_end_to_end(self) -> None:
        proc = subprocess.run(
            [sys.executable, str(PLANNER_PATH), "--nul", "--workflow", str(self.root / ".github/workflows/pion-station.yml")],
            input=b"moved_pkg/util.ts\0pion/station/AGENTS.md\0",
            capture_output=True,
            check=True,
            cwd=self.root,
        )
        out = dict(line.split("=", 1) for line in proc.stdout.decode().splitlines())
        self.assertEqual(set(out), set(planner.ALL_OUTPUT_KEYS))
        self.assertEqual(out["gate_reader_parity"], "true")
        self.assertEqual(out["run_build_linux"], "false")
        self.assertEqual(out["any_gate"], "true")


class TestMainIncrementalAndPushPaths(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.workflow_text = WORKFLOW_PATH.read_text(encoding="utf-8")
        cls.gate_tests = planner.parse_workflow_gate_tests(cls.workflow_text)
        cls.push_patterns = planner.parse_workflow_push_paths(cls.workflow_text)

    def _env(self, **overrides: str) -> dict[str, str]:
        base = {
            "GH_TOKEN": "test-token",
            "GITHUB_REPOSITORY": "AFK-surf/monoid",
            "GITHUB_RUN_ID": "200",
            "GITHUB_RUN_NUMBER": "50",
            "GITHUB_SHA": "b" * 40,
        }
        base.update(overrides)
        return base

    def _run_obj(
        self,
        *,
        rid: int = 199,
        rnum: int = 49,
        conclusion: str = "success",
        run_attempt: int = 1,
        head_sha: str = "a" * 40,
        updated_at: str = "2026-12-14T16:00:00Z",
    ) -> dict:
        return {
            "id": rid,
            "run_number": rnum,
            "event": "push",
            "head_branch": "main",
            "status": "completed",
            "conclusion": conclusion,
            "run_attempt": run_attempt,
            "head_sha": head_sha,
            "path": ".github/workflows/pion-station.yml",
            "head_repository": {"full_name": "AFK-surf/monoid"},
            "updated_at": updated_at,
        }

    def _fake_git(
        self,
        diff_paths: list[str],
        *,
        head: str = "b" * 40,
        head_tree: str = "d" * 40,
        is_ancestor: bool = True,
        ancestors: list[tuple[str, str]] | None = None,
        diff_by_base: dict[str, list[str]] | None = None,
    ):
        def git_fn(*args: str) -> bytes:
            if args[:2] == ("rev-parse", "HEAD"):
                return (head + "\n").encode()
            if args[:2] == ("rev-parse", "HEAD^{tree}"):
                return (head_tree + "\n").encode()
            if args[:2] == ("merge-base", "--is-ancestor"):
                if not is_ancestor:
                    raise subprocess.CalledProcessError(1, ["git", *args])
                return b""
            if args[:2] == ("log", "--first-parent"):
                rows = [(head, head_tree), *(ancestors or [])]
                return ("\n".join(f"{sha} {tree}" for sha, tree in rows) + "\n").encode()
            if args[:4] == ("diff", "--no-renames", "--name-only", "-z"):
                base = args[4] if len(args) > 4 else ""
                selected = diff_by_base[base] if (diff_by_base and base in diff_by_base) else diff_paths
                return ("\0".join(selected) + ("\0" if selected else "")).encode()
            raise AssertionError(f"unexpected git call: {args}")
        return git_fn

    def _mg_run_obj(
        self,
        *,
        rid: int = 401,
        tree_id: str = "d" * 40,
        updated_at: str = "2026-12-14T16:50:00Z",
        repo: str = "AFK-surf/monoid",
        conclusion: str = "success",
        run_attempt: int = 1,
    ) -> dict:
        return {
            "id": rid,
            "event": "merge_group",
            "status": "completed",
            "conclusion": conclusion,
            "run_attempt": run_attempt,
            "path": ".github/workflows/pion-station.yml",
            "head_repository": {"full_name": repo},
            "head_commit": {"tree_id": tree_id},
            "updated_at": updated_at,
        }

    def _pr_run_obj(
        self,
        *,
        rid: int = 301,
        tree_id: str = "d" * 40,
        updated_at: str = "2026-12-14T16:50:00Z",
        repo: str = "AFK-surf/monoid",
        conclusion: str = "success",
        run_attempt: int = 1,
    ) -> dict:
        return {
            "id": rid,
            "event": "pull_request",
            "status": "completed",
            "conclusion": conclusion,
            "run_attempt": run_attempt,
            "path": ".github/workflows/pion-station.yml",
            "head_repository": {"full_name": repo},
            "head_commit": {"tree_id": tree_id},
            "updated_at": updated_at,
        }

    def _pr_jobs(
        self,
        *,
        proof_conclusion: str | None = "success",
        station_unit: str = "success",
        base_unit: str = "success",
        build_linux: str = "success",
        gates: dict[str, str] | None = None,
    ) -> list[dict]:
        steps: list[dict] = []
        if proof_conclusion is not None:
            steps.append({"name": planner.PR_REUSE_STEP_PROOF, "conclusion": proof_conclusion})
        steps.append({"name": planner.PR_REUSE_STEP_STATION_UNIT, "conclusion": station_unit})
        steps.append({"name": planner.PR_REUSE_STEP_BASE_UNIT, "conclusion": base_unit})
        gate_map = {"gate-reader-parity": "success"}
        if gates:
            gate_map.update(gates)
        jobs = [
            {"name": "pion-unit", "status": "completed", "conclusion": "success", "steps": steps},
            {"name": "build-linux", "status": "completed", "conclusion": build_linux},
        ]
        for jname, concl in gate_map.items():
            jobs.append({"name": jname, "status": "completed", "conclusion": concl})
        return jobs

    def test_every_push_path_pattern_maps_to_at_least_one_job(self) -> None:
        self.assertGreaterEqual(len(self.push_patterns), 25)
        for pat in self.push_patterns:
            sample = pat.replace("**", "x/y.ts").replace("*", "x")
            res = planner.plan([sample, DOC], self.gate_tests)
            self.assertTrue(
                any(res.values()),
                f"on.push.paths entry {pat!r} (sample {sample!r}) routed to zero jobs",
            )

    def test_passkey_hook_pion_routes_to_browser_passkey_hook_parity_gate(self) -> None:
        expected_gates = self.gate_tests["pion/station-host/tests/e2e/browser-passkey-hook-parity.test.ts"]
        self.assertTrue(expected_gates)
        res = planner.plan(
            [
                "pion/station-host/host_connects/src/chrome_screen_passkey_hook.pion",
                "pion/station/AGENTS.md",
            ],
            self.gate_tests,
        )
        self.assertFalse(res["run_pion_unit"])
        self.assertFalse(res["run_build_linux"])
        for g in planner.ALL_GATE_KEYS:
            self.assertEqual(res[g], g in expected_gates, g)

    def test_main_incremental_green_baseline_narrows_to_affected_jobs(self) -> None:
        now = 1797267600.0  # 2026-12-14T17:00:00Z
        res = planner.plan_main_incremental(
            self.gate_tests,
            workflow_text=self.workflow_text,
            env=self._env(),
            now_epoch=now,
            fetch_runs=lambda _api, _repo, _tok: [self._run_obj()],
            fetch_mg_runs=lambda *_a: [],
            fetch_pr_runs=lambda *_a: [],
            git_fn=self._fake_git([GATE_TEST, "docs/operations.md"]),
            log=lambda _msg: None,
        )
        self.assertTrue(res["gate_reader_parity"])
        self.assertFalse(res["run_pion_unit"])
        self.assertFalse(res["run_build_linux"])

    def test_main_incremental_skips_cancelled_and_picks_earlier_green(self) -> None:
        now = 1797267600.0
        runs = [
            self._run_obj(rid=199, rnum=49, conclusion="cancelled", head_sha="c" * 40),
            self._run_obj(rid=198, rnum=48, conclusion="success", head_sha="a" * 40),
        ]
        res = planner.plan_main_incremental(
            self.gate_tests,
            workflow_text=self.workflow_text,
            env=self._env(),
            now_epoch=now,
            fetch_runs=lambda _api, _repo, _tok: runs,
            fetch_mg_runs=lambda *_a: [],
            fetch_pr_runs=lambda *_a: [],
            git_fn=self._fake_git(["pion/base/packages/sql/src/db.pion"]),
            log=lambda _msg: None,
        )
        self.assertTrue(res["run_pion_base_unit"])
        self.assertTrue(res["run_pion_unit"])
        self.assertFalse(res["run_pion_station_unit"])
        self.assertFalse(res["run_build_linux"])
        self.assertFalse(res["any_gate"])

    def test_main_incremental_fails_open_on_failed_baseline(self) -> None:
        now = 1797267600.0
        runs = [
            self._run_obj(rid=199, rnum=49, conclusion="failure", head_sha="c" * 40),
            self._run_obj(rid=198, rnum=48, conclusion="success", head_sha="a" * 40),
        ]
        res = planner.plan_main_incremental(
            self.gate_tests,
            workflow_text=self.workflow_text,
            env=self._env(),
            now_epoch=now,
            fetch_runs=lambda _api, _repo, _tok: runs,
            fetch_mg_runs=lambda *_a: [],
            fetch_pr_runs=lambda *_a: [],
            git_fn=self._fake_git([GATE_TEST]),
            log=lambda _msg: None,
        )
        self.assertTrue(all(res.values()))

    def test_main_incremental_fails_open_on_rerun_attempt(self) -> None:
        now = 1797267600.0
        res = planner.plan_main_incremental(
            self.gate_tests,
            workflow_text=self.workflow_text,
            env=self._env(),
            now_epoch=now,
            fetch_runs=lambda _api, _repo, _tok: [self._run_obj(run_attempt=2)],
            fetch_mg_runs=lambda *_a: [],
            fetch_pr_runs=lambda *_a: [],
            git_fn=self._fake_git([GATE_TEST]),
            log=lambda _msg: None,
        )
        self.assertTrue(all(res.values()))

    def test_main_incremental_fails_open_over_24h(self) -> None:
        now = 1797267600.0 + 25 * 3600
        res = planner.plan_main_incremental(
            self.gate_tests,
            workflow_text=self.workflow_text,
            env=self._env(),
            now_epoch=now,
            fetch_runs=lambda _api, _repo, _tok: [self._run_obj()],
            fetch_mg_runs=lambda *_a: [],
            fetch_pr_runs=lambda *_a: [],
            git_fn=self._fake_git([GATE_TEST]),
            log=lambda _msg: None,
        )
        self.assertTrue(all(res.values()))

    def test_main_incremental_fails_open_when_not_ancestor(self) -> None:
        now = 1797267600.0
        res = planner.plan_main_incremental(
            self.gate_tests,
            workflow_text=self.workflow_text,
            env=self._env(),
            now_epoch=now,
            fetch_runs=lambda _api, _repo, _tok: [self._run_obj()],
            fetch_mg_runs=lambda *_a: [],
            fetch_pr_runs=lambda *_a: [],
            git_fn=self._fake_git([GATE_TEST], is_ancestor=False),
            log=lambda _msg: None,
        )
        self.assertTrue(all(res.values()))

    def test_main_incremental_fails_open_on_api_error(self) -> None:
        def boom(_api: str, _repo: str, _tok: str) -> list[dict]:
            raise RuntimeError("502 Bad Gateway")

        res = planner.plan_main_incremental(
            self.gate_tests,
            workflow_text=self.workflow_text,
            env=self._env(),
            now_epoch=1797267600.0,
            fetch_runs=boom,
            fetch_mg_runs=lambda *_a: [],
            fetch_pr_runs=lambda *_a: [],
            git_fn=self._fake_git([GATE_TEST]),
            log=lambda _msg: None,
        )
        self.assertTrue(all(res.values()))

    def test_main_incremental_fails_open_on_unrecognized_push_path(self) -> None:
        now = 1797267600.0
        synthetic_wf = "on:\n  push:\n    branches: [main]\n    paths:\n      - \"some/new/unmapped.ts\"\n"
        res = planner.plan_main_incremental(
            self.gate_tests,
            workflow_text=synthetic_wf,
            env=self._env(),
            now_epoch=now,
            fetch_runs=lambda _api, _repo, _tok: [self._run_obj()],
            fetch_mg_runs=lambda *_a: [],
            fetch_pr_runs=lambda *_a: [],
            git_fn=self._fake_git([GATE_TEST, "some/new/unmapped.ts"]),
            log=lambda _msg: None,
        )
        self.assertTrue(all(res.values()))

    def test_main_pr_reuse_skips_all_jobs_when_exact_tree_pr_ran_all(self) -> None:
        now = 1797267600.0
        res = planner.plan_main_incremental(
            self.gate_tests,
            workflow_text=self.workflow_text,
            env=self._env(),
            now_epoch=now,
            fetch_runs=lambda _api, _repo, _tok: [self._run_obj()],
            fetch_mg_runs=lambda *_a: [],
            fetch_pr_runs=lambda *_a: [self._pr_run_obj(rid=301, tree_id="d" * 40)],
            fetch_run_jobs=lambda *_a: self._pr_jobs(),
            monotonic_fn=lambda: 10.0,
            git_fn=self._fake_git(["pion/station/packages/smoke/src/main.pion"], head_tree="d" * 40),
            log=lambda _msg: None,
        )
        self.assertFalse(any(res.values()), res)

    def test_main_pr_reuse_rejects_missing_or_skipped_proof_step(self) -> None:
        now = 1797267600.0
        for proof in (None, "skipped"):
            with self.subTest(proof=proof):
                res = planner.plan_main_incremental(
                    self.gate_tests,
                    workflow_text=self.workflow_text,
                    env=self._env(),
                    now_epoch=now,
                    fetch_runs=lambda _api, _repo, _tok: [self._run_obj()],
                    fetch_mg_runs=lambda *_a: [],
                    fetch_pr_runs=lambda *_a: [self._pr_run_obj(rid=301, tree_id="d" * 40)],
                    fetch_run_jobs=lambda *_a: self._pr_jobs(proof_conclusion=proof),
                    monotonic_fn=lambda: 10.0,
                    git_fn=self._fake_git([GATE_TEST], head_tree="d" * 40),
                    log=lambda _msg: None,
                )
                self.assertTrue(res["gate_reader_parity"])
                self.assertTrue(res["any_gate"])

    def test_main_pr_reuse_partial_gate_keeps_unrun_gate_and_preserves_build_linux(self) -> None:
        now = 1797267600.0
        logs: list[str] = []
        res = planner.plan_main_incremental(
            self.gate_tests,
            workflow_text=self.workflow_text,
            env=self._env(),
            now_epoch=now,
            fetch_runs=lambda _api, _repo, _tok: [self._run_obj()],
            fetch_mg_runs=lambda *_a: [],
            fetch_pr_runs=lambda *_a: [self._pr_run_obj(rid=301, tree_id="d" * 40)],
            fetch_run_jobs=lambda *_a: self._pr_jobs(gates={"gate-reader-parity": "skipped"}),
            monotonic_fn=lambda: 10.0,
            git_fn=self._fake_git(["pion/station/packages/smoke/src/main.pion"], head_tree="d" * 40),
            log=logs.append,
        )
        self.assertFalse(res["run_pion_station_unit"])
        self.assertFalse(res["run_pion_unit"])
        self.assertTrue(res["gate_reader_parity"])
        self.assertTrue(res["any_gate"])
        # Because gate_reader_parity still runs and build-linux was originally needed, keep build-linux.
        self.assertTrue(res["run_build_linux"])
        self.assertFalse(any("run_build_linux" in msg for msg in logs), logs)

    def test_main_pr_reuse_preserves_cache_warm_on_toolchain_lock_workflow_or_missing_baseline(self) -> None:
        now = 1797267600.0
        for warm_file in (
            "pion/station/TOOLCHAIN",
            "pion/station/pion.lock",
            ".github/workflows/pion-station.yml",
        ):
            with self.subTest(warm_file=warm_file):
                res = planner.plan_main_incremental(
                    self.gate_tests,
                    workflow_text=self.workflow_text,
                    env=self._env(),
                    now_epoch=now,
                    fetch_runs=lambda _api, _repo, _tok: [self._run_obj()],
                    fetch_pr_runs=lambda *_a: [self._pr_run_obj(rid=301, tree_id="d" * 40)],
                    fetch_run_jobs=lambda *_a: self._pr_jobs(),
                    monotonic_fn=lambda: 10.0,
                    git_fn=self._fake_git([warm_file], head_tree="d" * 40),
                    log=lambda _msg: None,
                )
                self.assertTrue(res["run_pion_station_unit"])
                self.assertTrue(res["run_pion_unit"])
                self.assertTrue(res["run_build_linux"])
                self.assertFalse(res["any_gate"])

        # When main baseline is missing/failed (diff_paths is None), preserve cache-warming jobs.
        res_no_base = planner.plan_main_incremental(
            self.gate_tests,
            workflow_text=self.workflow_text,
            env=self._env(),
            now_epoch=now,
            fetch_runs=lambda _api, _repo, _tok: [],
            fetch_mg_runs=lambda *_a: [],
            fetch_pr_runs=lambda *_a: [self._pr_run_obj(rid=301, tree_id="d" * 40)],
            fetch_run_jobs=lambda *_a: self._pr_jobs(),
            monotonic_fn=lambda: 10.0,
            git_fn=self._fake_git([GATE_TEST], head_tree="d" * 40),
            log=lambda _msg: None,
        )
        self.assertTrue(res_no_base["run_pion_station_unit"])
        self.assertTrue(res_no_base["run_build_linux"])
        self.assertFalse(res_no_base["any_gate"])

    def test_main_pr_reuse_rejects_rerun_attempt_without_fetching_jobs(self) -> None:
        now = 1797267600.0
        jobs_fetched: list[int] = []
        res = planner.plan_main_incremental(
            self.gate_tests,
            workflow_text=self.workflow_text,
            env=self._env(),
            now_epoch=now,
            fetch_runs=lambda _api, _repo, _tok: [self._run_obj()],
            fetch_mg_runs=lambda *_a: [],
            fetch_pr_runs=lambda *_a: [self._pr_run_obj(rid=301, tree_id="d" * 40, run_attempt=2)],
            fetch_run_jobs=lambda _api, _repo, rid, _tok, _t: jobs_fetched.append(rid) or self._pr_jobs(),
            monotonic_fn=lambda: 10.0,
            git_fn=self._fake_git([GATE_TEST], head_tree="d" * 40),
            log=lambda _msg: None,
        )
        self.assertEqual(jobs_fetched, [])
        self.assertTrue(res["gate_reader_parity"])

    def test_main_pr_reuse_rejects_mismatched_tree_without_fetching_jobs(self) -> None:
        now = 1797267600.0
        jobs_fetched: list[int] = []
        res = planner.plan_main_incremental(
            self.gate_tests,
            workflow_text=self.workflow_text,
            env=self._env(),
            now_epoch=now,
            fetch_runs=lambda _api, _repo, _tok: [self._run_obj()],
            fetch_mg_runs=lambda *_a: [],
            fetch_pr_runs=lambda *_a: [self._pr_run_obj(rid=301, tree_id="e" * 40)],
            fetch_run_jobs=lambda _api, _repo, rid, _tok, _t: jobs_fetched.append(rid) or self._pr_jobs(),
            monotonic_fn=lambda: 10.0,
            git_fn=self._fake_git([GATE_TEST], head_tree="d" * 40),
            log=lambda _msg: None,
        )
        self.assertEqual(jobs_fetched, [])
        self.assertTrue(res["gate_reader_parity"])

    def test_main_pr_reuse_fails_open_on_api_error_and_budget_timeout(self) -> None:
        now = 1797267600.0
        res_err = planner.plan_main_incremental(
            self.gate_tests,
            workflow_text=self.workflow_text,
            env=self._env(),
            now_epoch=now,
            fetch_runs=lambda _api, _repo, _tok: [self._run_obj()],
            fetch_mg_runs=lambda *_a: [],
            fetch_pr_runs=lambda *_a: (_ for _ in ()).throw(RuntimeError("503 Service Unavailable")),
            git_fn=self._fake_git([GATE_TEST], head_tree="d" * 40),
            log=lambda _msg: None,
        )
        self.assertTrue(res_err["gate_reader_parity"])

        ticks = iter([0.0, 1.0, 0.0, 1.0, 26.0])
        res_timeout = planner.plan_main_incremental(
            self.gate_tests,
            workflow_text=self.workflow_text,
            env=self._env(),
            now_epoch=now,
            fetch_runs=lambda _api, _repo, _tok: [self._run_obj()],
            fetch_mg_runs=lambda *_a: [],
            fetch_pr_runs=lambda *_a: [self._pr_run_obj(rid=301, tree_id="d" * 40)],
            fetch_run_jobs=lambda *_a: self._pr_jobs(),
            monotonic_fn=lambda: next(ticks, 30.0),
            git_fn=self._fake_git([GATE_TEST], head_tree="d" * 40),
            log=lambda _msg: None,
        )
        self.assertTrue(res_timeout["gate_reader_parity"])

    def test_main_mg_reuse_exact_tree_skips_all_even_after_failed_baseline(self) -> None:
        now = 1797267600.0
        res = planner.plan_main_incremental(
            self.gate_tests,
            workflow_text=self.workflow_text,
            env=self._env(),
            now_epoch=now,
            fetch_runs=lambda _api, _repo, _tok: [self._run_obj(conclusion="failure")],
            fetch_mg_runs=lambda *_a: [self._mg_run_obj(rid=401, tree_id="d" * 40)],
            fetch_pr_runs=lambda *_a: [],
            fetch_run_jobs=lambda *_a: self._pr_jobs(proof_conclusion=None),
            monotonic_fn=lambda: 10.0,
            git_fn=self._fake_git(["pion/station/packages/smoke/src/main.pion"], head_tree="d" * 40),
            log=lambda _msg: None,
        )
        self.assertFalse(any(res.values()), res)

    def test_main_mg_reuse_preserves_cache_warm_paths(self) -> None:
        now = 1797267600.0
        for warm_file in ("pion/station/TOOLCHAIN", "pion/station/pion.lock", ".github/workflows/pion-station.yml"):
            with self.subTest(warm_file=warm_file):
                res = planner.plan_main_incremental(
                    self.gate_tests,
                    workflow_text=self.workflow_text,
                    env=self._env(),
                    now_epoch=now,
                    fetch_runs=lambda _api, _repo, _tok: [self._run_obj()],
                    fetch_mg_runs=lambda *_a: [self._mg_run_obj(rid=401, tree_id="d" * 40)],
                    fetch_pr_runs=lambda *_a: [],
                    fetch_run_jobs=lambda *_a: self._pr_jobs(proof_conclusion=None),
                    monotonic_fn=lambda: 10.0,
                    git_fn=self._fake_git([warm_file], head_tree="d" * 40),
                    log=lambda _msg: None,
                )
                self.assertTrue(res["run_pion_station_unit"])
                self.assertTrue(res["run_build_linux"])
                self.assertFalse(res["any_gate"])

    def test_main_mg_skips_irrelevant_jobs_but_checks_later_eligible_tree(self):
        first, second = "1" * 40, "2" * 40
        calls = []

        def jobs(_api, _repo, rid, *_args):
            calls.append(rid)
            return self._pr_jobs(proof_conclusion=None)

        res = planner.plan_main_incremental(
            self.gate_tests, workflow_text=self.workflow_text, env=self._env(), now_epoch=1797267600.0,
            fetch_runs=lambda *_: [self._run_obj()],
            fetch_mg_runs=lambda *_: [
                self._mg_run_obj(rid=403, tree_id=first),
                self._mg_run_obj(rid=402, tree_id=first),
                self._mg_run_obj(rid=401, tree_id=second),
            ],
            fetch_pr_runs=lambda *_: [], fetch_run_jobs=jobs, monotonic_fn=lambda: 10.0,
            git_fn=self._fake_git(
                ["pion/station/packages/smoke/src/main.pion"],
                ancestors=[("3" * 40, first), ("4" * 40, second)],
                diff_by_base={"3" * 40: [GATE_TEST], "4" * 40: ["docs/operations.md"]},
            ),
            log=lambda _: None,
        )
        self.assertEqual(calls, [403, 401])
        self.assertFalse(res["any_gate"])

    def test_main_mg_reuse_ancestor_skips_unchanged_jobs_and_preserves_build_linux_for_remaining_gate(self) -> None:
        now = 1797267600.0
        anc_sha = "1" * 40
        anc_tree = "2" * 40
        res = planner.plan_main_incremental(
            self.gate_tests,
            workflow_text=self.workflow_text,
            env=self._env(),
            now_epoch=now,
            fetch_runs=lambda _api, _repo, _tok: [self._run_obj()],
            fetch_mg_runs=lambda *_a: [self._mg_run_obj(rid=402, tree_id=anc_tree)],
            fetch_pr_runs=lambda *_a: [],
            fetch_run_jobs=lambda *_a: self._pr_jobs(proof_conclusion=None),
            monotonic_fn=lambda: 10.0,
            git_fn=self._fake_git(
                ["pion/station/packages/smoke/src/main.pion"],
                head_tree="d" * 40,
                ancestors=[(anc_sha, anc_tree)],
                diff_by_base={anc_sha: [GATE_TEST, "docs/operations.md"]},
            ),
            log=lambda _msg: None,
        )
        # Ancestor passed everything; only gate_reader_parity changed since ancestor, so the unit tests skip
        # while run_build_linux stays True because original plan required it and gate_reader_parity still runs.
        self.assertFalse(res["run_pion_station_unit"])
        self.assertTrue(res["gate_reader_parity"])
        self.assertTrue(res["run_build_linux"])

    def test_main_mg_reuse_preserves_cache_warm_across_recent_ancestors_when_baseline_failed(self) -> None:
        now = 1797267600.0
        anc1_sha, anc1_tree = "1" * 40, "2" * 40
        anc2_sha, anc2_tree = "3" * 40, "4" * 40
        res = planner.plan_main_incremental(
            self.gate_tests,
            workflow_text=self.workflow_text,
            env=self._env(),
            now_epoch=now,
            fetch_runs=lambda _api, _repo, _tok: [self._run_obj(conclusion="failure")],
            fetch_mg_runs=lambda *_a: [self._mg_run_obj(rid=401, tree_id="d" * 40)],
            fetch_pr_runs=lambda *_a: [],
            fetch_run_jobs=lambda *_a: self._pr_jobs(proof_conclusion=None),
            monotonic_fn=lambda: 10.0,
            git_fn=self._fake_git(
                ["docs/operations.md"],
                head_tree="d" * 40,
                ancestors=[(anc1_sha, anc1_tree), (anc2_sha, anc2_tree)],
                diff_by_base={anc2_sha: ["pion/station/TOOLCHAIN"], "HEAD~1": ["docs/operations.md"]},
            ),
            log=lambda _msg: None,
        )
        self.assertTrue(res["run_pion_station_unit"])
        self.assertTrue(res["run_build_linux"])
        self.assertFalse(res["any_gate"])

    def test_main_mg_reuse_fails_open_cache_warm_when_git_diff_errors_without_baseline(self) -> None:
        now = 1797267600.0

        def failing_diff_git(*args: str) -> bytes:
            if args[:2] == ("rev-parse", "HEAD"):
                return ("b" * 40 + "\n").encode()
            if args[:2] == ("rev-parse", "HEAD^{tree}"):
                return ("d" * 40 + "\n").encode()
            if args[:2] == ("log", "--first-parent"):
                return (f"{'b' * 40} {'d' * 40}\n").encode()
            if args[:4] == ("diff", "--no-renames", "--name-only", "-z"):
                raise subprocess.CalledProcessError(128, ["git", *args])
            raise AssertionError(f"unexpected git call: {args}")

        res = planner.plan_main_incremental(
            self.gate_tests,
            workflow_text=self.workflow_text,
            env=self._env(),
            now_epoch=now,
            fetch_runs=lambda _api, _repo, _tok: [self._run_obj(conclusion="failure")],
            fetch_mg_runs=lambda *_a: [self._mg_run_obj(rid=401, tree_id="d" * 40)],
            fetch_pr_runs=lambda *_a: [],
            fetch_run_jobs=lambda *_a: self._pr_jobs(proof_conclusion=None),
            monotonic_fn=lambda: 10.0,
            git_fn=failing_diff_git,
            log=lambda _msg: None,
        )
        self.assertTrue(res["run_pion_station_unit"])
        self.assertTrue(res["run_build_linux"])
        self.assertFalse(res["any_gate"])

    def test_workflow_declares_pr_reuse_proof_and_split_unit_steps(self) -> None:
        self.assertIn(f"name: {planner.PR_REUSE_STEP_PROOF}", self.workflow_text)
        self.assertIn(f"name: {planner.PR_REUSE_STEP_STATION_UNIT}", self.workflow_text)
        self.assertIn(f"name: {planner.PR_REUSE_STEP_BASE_UNIT}", self.workflow_text)
        self.assertIn("pion-station-gate:", self.workflow_text)


if __name__ == "__main__":
    unittest.main()
