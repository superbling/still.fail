#!/usr/bin/env python3
"""Self-tests for `ci_run_sharded_tests.py`
using the real pinned `pionc`.

Verifies:
1. Premature `_Exit(0)` + `panic` batch counterexample (Round-2 repro):
   batch [pass, _Exit(0), panic] MUST exit 1 with passed=1, unexpected_failed=2.
2. Zero-match `--include-file-substr` / `--include-name-substr` MUST exit 2 (never silent 0/0 green).
3. Missing package dir MUST exit 2.
4. Allowlist signature mismatch (wrong expected assertion line) MUST exit 1.
5. Exact allowlist signature match on [pass, panic] exits 0 with expected_upstream_red=1.
6. Allowlisted test that unexpectedly passes emits `::notice::`.
7. Geometric regression prefix counterexample (`346×8` allowlisted vs `346×80` actual,
   Round-3 repro): MUST exit 1 (`KNOWN-FAIL SIGNATURE MISMATCH`).
8. Target-gated non-native test file (`["wasm32"]`) sorted alphabetically BEFORE a
   failing native test file (Round-3 repro): MUST select the failing native test and
   exit 1 (NEVER shift onto the adjacent passing test).
9. Allowlisted known-fail tests run in 1-test chunks, never splitting normal batches.
10. `--fps 60,120` parses positive ints, rejects invalid values (exit 2), and `run_chunk` runs
    each pass under its own env (both batch and isolated fallback).
11. `--weights-file` LPT sharding, heavy-singleton isolation, invalid weight rejection.
12. Build-only and normal save/reuse round-trips and fail-closed metadata checks.
13. The testbin comes from `pionc test --release --no-run --json [-D K=V ...] -o <out>` (a stand-in
    `pionc`): `--fps` / `--judge` become build defines, one testbin per pass; its env reaches the
    testbin, `binaries[0]["files"]` supplies the per-test file list (with `src/` normalization), and
    a failed build, non-JSON output, `ok` not true, zero or two binaries, a binary elsewhere or not
    executable, missing/malformed/mismatched `files`, a `(tests, files)` mismatch across variants,
    or testbins whose defines differ coming out the same bytes (a switch the tests never read) exits 2.
    `--build-only` links the same testbins under the same checks and runs no test.
14. Unified single-pool `--motion-fps` mode: runs normal + motion 60/120fps in one worker pool, the
    normal pass on the testbin built with no defines and each motion pass on its own built with
    `-D INVAR_TEST_MOTION=judge -D INVAR_TEST_FPS=<fps>`, attributes motion-only failures with
    `[motion <fps>fps]`, honors `--motion-known-fail-file` and `--motion-shard`, and rejects
    invalid `--motion-*` flags (exit 2).
15. With the real `pionc`, a test reading `build_define("INVAR_TEST_MOTION")` and
    `build_define("INVAR_TEST_FPS")` sees exactly what each pass says (`--fps`, `--judge`,
    `--motion-fps`); a known-fail entry with `fps` is expected red at those rates alone, the
    others' passes holding the test to passing; the switches set in the environment (which
    Invar never reads), `--judge` without `--fps`, `--fps` with a saved/reused testbin, or a
    malformed `fps` exit 2.
"""
from __future__ import annotations
from contextlib import redirect_stderr, redirect_stdout
import io
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch


SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.abspath(os.path.join(SCRIPT_DIR, "..", "..", ".."))
RUNNER = os.path.join(SCRIPT_DIR, "ci_run_sharded_tests.py")


sys.path.insert(0, SCRIPT_DIR)
import ci_run_sharded_tests as runner_mod


def write_json(data, path: str) -> None:
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f)


def run_runner(args: list[str], env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    # Exercise the same parser and entry point without starting Python for each case.
    # The compiler and test binaries still run as child processes.
    argv = [RUNNER, *args]
    out, err = io.StringIO(), io.StringIO()
    with patch.object(sys, "argv", argv), patch.dict(os.environ, env, clear=True), redirect_stdout(out), redirect_stderr(err):
        try:
            code = runner_mod.main()
        except SystemExit as exc:
            if not isinstance(exc.code, int):
                raise
            code = exc.code
    return subprocess.CompletedProcess(argv, code, out.getvalue(), err.getvalue())


def run_cli(args: list[str], env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, RUNNER] + args,
        capture_output=True,
        text=True,
        env=env,
    )


def main() -> int:
    env = os.environ.copy()
    with tempfile.TemporaryDirectory(prefix="test-sharded-runner-") as tmp:
        pkg = os.path.join(tmp, "pkg")
        os.makedirs(os.path.join(pkg, "src"))
        os.makedirs(os.path.join(pkg, "native"))
        Path(pkg, "pion.toml").write_text(
            '[package]\nname = "shard_selftest"\nversion = "0.1.0"\n\n'
            '[link.linux]\nc_sources = ["native/early_exit.c"]\n\n'
            '[link.macos]\nc_sources = ["native/early_exit.c"]\n'
        )
        Path(pkg, "native", "early_exit.c").write_text(
            "#include <unistd.h>\nvoid pion_selftest_exit0(void) { _exit(0); }\n"
        )
        Path(pkg, "src", "a_suite_test.pion").write_text(
            'extern "C" fn c_exit0() -> Unit = "pion_selftest_exit0"\n\n'
            'test "case_pass" {\n'
            "  let x = 1 + 1\n"
            '  if x != 2 { panic("math broke") }\n'
            "}\n\n"
            'test "case_early_exit" {\n'
            "  unsafe { c_exit0() }\n"
            "}\n\n"
            'test "case_panic" {\n'
            '  panic("fail: expected_exact_needle_42")\n'
            "}\n"
        )
        Path(pkg, "src", "b_clean_test.pion").write_text(
            'test "clean_pass" {\n'
            '  if 2 + 2 != 4 { panic("bad") }\n'
            "}\n\n"
            'test "clean_known_panic" {\n'
            '  panic("assertion failed at stories_coverage_wbtest.mbt:73: overlap by 346×80\\nsecond line")\n'
            "}\n"
        )

        # 1) Counterexample: [case_pass, case_early_exit (_exit(0)), case_panic] in one batch
        pkg_bin = os.path.join(tmp, "pkg.testbin")
        r1 = run_cli(
            [pkg, "--shard", "1/1", "--include-file-substr", "a_suite", "--chunk-size", "8", "--jobs", "1", "--save-testbin", pkg_bin],
            env,
        )
        if r1.returncode != 1 or "passed=1, expected_upstream_red=0, unexpected_failed=2" not in r1.stdout:
            sys.stderr.write(f"CASE 1 FAILED (rc={r1.returncode}):\n{r1.stdout}\n{r1.stderr}\n")
            return 1
        if "premature exit(0)" not in r1.stdout:
            sys.stderr.write(f"CASE 1 MISSING premature exit(0) diagnostic:\n{r1.stdout}\n")
            return 1
        print("PASS 1/10: premature _exit(0) + panic batch rejected (passed=1, unexpected_failed=2)")

        # 2) Zero-match filter -> exit 2
        r2 = run_cli([pkg, "--shard", "1/1", "--include-file-substr", "does_not_exist"], env)
        if r2.returncode != 2:
            sys.stderr.write(f"CASE 2 FAILED (expected rc=2, got {r2.returncode}):\n{r2.stdout}\n{r2.stderr}\n")
            return 1
        print("PASS 2/10: zero-match filter rejected (exit 2)")
        # 2b) Mixed matched + unmatched --include-file-substr -> MUST exit 2 (no silent dropped selector)
        r2b = run_runner(
            [pkg, "--shard", "1/1", "--include-file-substr", "b_clean", "--include-file-substr", "does_not_exist"],
            env,
        )
        if r2b.returncode != 2 or "does_not_exist" not in r2b.stderr:
            sys.stderr.write(
                f"CASE 2b FAILED (expected rc=2 with unmatched selector in stderr, got {r2b.returncode}):\n{r2b.stdout}\n{r2b.stderr}\n"
            )
            return 1
        print("PASS 2b: mixed matched + unmatched --include-file-substr exits 2")

        # 2c) --include-file exact basename matching with real pionc:
        # extra_alpha_test.pion panics if selected, proving --include-file alpha_test.pion
        # never matches its superstring neighbor, rejects unmatched/excluded selectors with exit 2,
        # and unions cleanly with --include-file-substr.
        exact_pkg = os.path.join(tmp, "pkg_exact")
        os.makedirs(os.path.join(exact_pkg, "src"))
        with open(os.path.join(exact_pkg, "pion.toml"), "w") as f:
            f.write("[package]\nname = \"pkg_exact\"\nversion = \"0.1.0\"\n")
        with open(os.path.join(exact_pkg, "src", "alpha_test.pion"), "w") as f:
            f.write("test \"exact_alpha\" { () }\n")
        with open(os.path.join(exact_pkg, "src", "beta_test.pion"), "w") as f:
            f.write("test \"exact_beta\" { () }\n")
        with open(os.path.join(exact_pkg, "src", "extra_alpha_test.pion"), "w") as f:
            f.write("test \"extra_alpha_must_not_run\" { panic(\"extra_alpha_must_not_run\") }\n")
        r2c_bad = run_runner(
            [exact_pkg, "--shard", "1/1", "--include-file", "alpha_test.pion", "--include-file", "missing_test.pion"],
            env,
        )
        if r2c_bad.returncode != 2 or "missing_test.pion" not in r2c_bad.stderr:
            sys.stderr.write(f"CASE 2c-bad FAILED (rc={r2c_bad.returncode}):\n{r2c_bad.stdout}\n{r2c_bad.stderr}\n")
            return 1
        r2c_excl = run_runner(
            [exact_pkg, "--shard", "1/1", "--include-file", "alpha_test.pion", "--exclude-file-substr", "alpha"],
            env,
        )
        if r2c_excl.returncode != 2 or "alpha_test.pion" not in r2c_excl.stderr:
            sys.stderr.write(f"CASE 2c-excl FAILED (rc={r2c_excl.returncode}):\n{r2c_excl.stdout}\n{r2c_excl.stderr}\n")
            return 1
        exact_bin = os.path.join(tmp, "exact.testbin")
        r2c_ok = run_runner([exact_pkg, "--shard", "1/1", "--include-file", "alpha_test.pion", "--save-testbin", exact_bin], env)
        if r2c_ok.returncode != 0 or "1/1 tests (total pkg tests=3" not in r2c_ok.stdout:
            sys.stderr.write(f"CASE 2c-exact FAILED (rc={r2c_ok.returncode}):\n{r2c_ok.stdout}\n{r2c_ok.stderr}\n")
            return 1
        r2c_union = run_runner(
            [exact_pkg, "--shard", "1/1", "--include-file", "alpha_test.pion", "--include-file-substr", "beta_test", "--reuse-testbin", exact_bin],
            env,
        )
        if r2c_union.returncode != 0 or "2/2 tests (total pkg tests=3" not in r2c_union.stdout:
            sys.stderr.write(f"CASE 2c-union FAILED (rc={r2c_union.returncode}):\n{r2c_union.stdout}\n{r2c_union.stderr}\n")
            return 1
        r2c_sub = run_runner([exact_pkg, "--shard", "1/1", "--include-file-substr", "alpha_test", "--reuse-testbin", exact_bin], env)
        if r2c_sub.returncode != 1 or "extra_alpha_must_not_run" not in r2c_sub.stdout:
            sys.stderr.write(f"CASE 2c-substr-neg FAILED (rc={r2c_sub.returncode}):\n{r2c_sub.stdout}\n{r2c_sub.stderr}\n")
            return 1
        print("PASS 2c: --include-file exact basename matching, validation, and union with --include-file-substr")

        # 2d) --include-name-substr selects single tests by name (union with file selectors) and an unmatched one exits 2.
        r2d_union = run_runner(
            [exact_pkg, "--shard", "1/1", "--include-file", "alpha_test.pion", "--include-name-substr", "exact_beta", "--reuse-testbin", exact_bin],
            env,
        )
        if r2d_union.returncode != 0 or "2/2 tests (total pkg tests=3" not in r2d_union.stdout:
            sys.stderr.write(f"CASE 2d-union FAILED (rc={r2d_union.returncode}):\n{r2d_union.stdout}\n{r2d_union.stderr}\n")
            return 1
        r2d_bad = run_runner([exact_pkg, "--shard", "1/1", "--include-name-substr", "no_such_test"], env)
        if r2d_bad.returncode != 2 or "no_such_test" not in r2d_bad.stderr:
            sys.stderr.write(f"CASE 2d-bad FAILED (rc={r2d_bad.returncode}):\n{r2d_bad.stdout}\n{r2d_bad.stderr}\n")
            return 1
        print("PASS 2d: --include-name-substr selects by test name, unions with file selectors, rejects 0 matches")

        # 3) Missing package -> exit 2
        r3 = run_runner([os.path.join(tmp, "missing_pkg"), "--shard", "1/1"], env)
        if r3.returncode != 2:
            sys.stderr.write(f"CASE 3 FAILED (expected rc=2, got {r3.returncode}):\n{r3.stdout}\n{r3.stderr}\n")
            return 1
        print("PASS 3/10: missing package dir rejected (exit 2)")

        # 4) Allowlist with WRONG signature -> exit 1
        wrong_allow = os.path.join(tmp, "wrong_allow.json")
        write_json(
            {"tests": {"clean_known_panic": {"expected_lines": ["different_reason", "second line"]}}},
            wrong_allow,
        )
        r4 = run_runner(
            [pkg, "--shard", "1/1", "--include-file-substr", "b_clean", "--known-fail-file", wrong_allow, "--jobs", "1", "--reuse-testbin", pkg_bin],
            env,
        )
        if r4.returncode != 1 or "KNOWN-FAIL SIGNATURE MISMATCH" not in r4.stdout:
            sys.stderr.write(f"CASE 4 FAILED (rc={r4.returncode}):\n{r4.stdout}\n{r4.stderr}\n")
            return 1
        print("PASS 4/10: allowlist failure-signature mismatch rejected (exit 1)")

        # 5) Allowlist with EXACT ordered lines -> exit 0, expected_upstream_red=1
        exact_allow = os.path.join(tmp, "exact_allow.json")
        write_json(
            {
                "tests": {
                    "clean_known_panic": {
                        "expected_lines": [
                            "assertion failed at stories_coverage_wbtest.mbt:73: overlap by 346×80",
                            "second line",
                        ]
                    }
                }
            },
            exact_allow,
        )
        r5 = run_runner(
            [pkg, "--shard", "1/1", "--include-file-substr", "b_clean", "--known-fail-file", exact_allow, "--jobs", "1", "--reuse-testbin", pkg_bin],
            env,
        )
        if r5.returncode != 0 or "passed=1, expected_upstream_red=1, unexpected_failed=0" not in r5.stdout:
            sys.stderr.write(f"CASE 5 FAILED (rc={r5.returncode}):\n{r5.stdout}\n{r5.stderr}\n")
            return 1
        print("PASS 5/10: exact ordered-line allowlist signature accepted (passed=1, expected_upstream_red=1)")

        # 6) Allowlisted test that now passes -> emits ::notice::
        pass_allow = os.path.join(tmp, "pass_allow.json")
        write_json(
            {
                "tests": {
                    "clean_pass": {"expected_lines": ["never"]},
                    "clean_known_panic": {
                        "expected_lines": [
                            "assertion failed at stories_coverage_wbtest.mbt:73: overlap by 346×80",
                            "second line",
                        ]
                    },
                }
            },
            pass_allow,
        )
        r6 = run_runner(
            [pkg, "--shard", "1/1", "--include-file-substr", "b_clean", "--known-fail-file", pass_allow, "--jobs", "1", "--reuse-testbin", pkg_bin],
            env,
        )
        if r6.returncode != 0 or "::notice::Known upstream-red test now PASSES" not in r6.stdout:
            sys.stderr.write(f"CASE 6 FAILED (rc={r6.returncode}):\n{r6.stdout}\n{r6.stderr}\n")
            return 1
        print("PASS 6/10: newly passing allowlisted test emits ::notice::")

        # 7) Geometric regression counterexample: `346×8` allowlisted vs `346×80` actual -> MUST exit 1
        prefix_allow = os.path.join(tmp, "prefix_allow.json")
        write_json(
            {
                "tests": {
                    "clean_known_panic": {
                        "expected_lines": [
                            "assertion failed at stories_coverage_wbtest.mbt:73: overlap by 346×8",
                            "second line",
                        ]
                    }
                }
            },
            prefix_allow,
        )
        r7 = run_runner(
            [pkg, "--shard", "1/1", "--include-file-substr", "b_clean", "--known-fail-file", prefix_allow, "--jobs", "1", "--reuse-testbin", pkg_bin],
            env,
        )
        if r7.returncode != 1 or "KNOWN-FAIL SIGNATURE MISMATCH" not in r7.stdout:
            sys.stderr.write(f"CASE 7 FAILED (rc={r7.returncode}):\n{r7.stdout}\n{r7.stderr}\n")
            return 1
        print("PASS 7/10: geometric regression (346×8 allowlisted vs 346×80 actual) rejected (exit 1)")

        # 8) Target-gated non-native test file alphabetically BEFORE a failing native test file -> MUST exit 1
        tpkg = os.path.join(tmp, "target_pkg")
        os.makedirs(os.path.join(tpkg, "src"))
        Path(tpkg, "pion.toml").write_text(
            '[package]\nname = "target_shift_selftest"\nversion = "0.1.0"\n\n'
            '[targets]\n"src/a_wasm_only_test.pion" = ["wasm32", "wasm"]\n'
        )
        Path(tpkg, "src", "a_wasm_only_test.pion").write_text(
            'test "wasm_only_test" {\n  ()\n}\n'
        )
        Path(tpkg, "src", "b_native_fail_test.pion").write_text(
            'test "native_fail" {\n  panic("must fail native")\n}\n'
        )
        Path(tpkg, "src", "c_native_pass_test.pion").write_text(
            'test "native_pass" {\n  ()\n}\n'
        )
        r8 = run_runner(
            [tpkg, "--shard", "1/1", "--include-file-substr", "b_native_fail", "--jobs", "1"],
            env,
        )
        if r8.returncode != 1 or "passed=0, expected_upstream_red=0, unexpected_failed=1" not in r8.stdout:
            sys.stderr.write(f"CASE 8 FAILED (rc={r8.returncode}):\n{r8.stdout}\n{r8.stderr}\n")
            return 1
        print("PASS 8/10: wasm32-only file before native test preserves exact index via pionc's tests+files lists (exit 1)")

        # 9) Known-fail and heavy tests are isolated into 1-test chunks so normal passing batches never re-run
        sample_tests = [(i, "f.pion", f"t{i}") for i in range(6)]
        weighted_chunks = runner_mod.build_chunks(
            sample_tests, 4, {"t1": {"expected_lines": ["x"]}, "t4": {"expected_lines": ["y"]}}
        )
        chunks = [c for _, c in weighted_chunks]
        if chunks != [[(1, "t1")], [(4, "t4")], [(0, "t0"), (2, "t2"), (3, "t3"), (5, "t5")]]:
            sys.stderr.write(f"CASE 9 FAILED: unexpected chunks={chunks}\n")
            return 1
        print("PASS 9/12: known-fail tests isolated into 1-test chunks without splitting normal batches")

        # 10) --fps parsing, CLI validation (exit 2), and per-pass INVAR_TEST_FPS env propagation
        if runner_mod.parse_fps_list(None) != [None] or runner_mod.parse_fps_list("60, 120") != [60, 120]:
            sys.stderr.write("CASE 10 FAILED: parse_fps_list mismatch\n")
            return 1
        for bad in ("", " ", "0", "-60", "60,abc"):
            try:
                runner_mod.parse_fps_list(bad)
                sys.stderr.write(f"CASE 10 FAILED: parse_fps_list({bad!r}) did not raise\n")
                return 1
            except ValueError:
                pass
        r10_bad = run_runner([tpkg, "--shard", "1/1", "--fps", "0"], env)
        if r10_bad.returncode != 2:
            sys.stderr.write(f"CASE 10 FAILED: invalid --fps expected exit 2, got {r10_bad.returncode}\n")
            return 1
        fake_bin = os.path.join(os.path.dirname(tpkg), "fake_fps_testbin.py")
        Path(fake_bin).write_text("\n".join([
            "#!/usr/bin/env python3",
            "import os, sys",
            "tok = sys.argv[2]",
            "ids = sys.argv[3:]",
            "fps = os.environ.get('STUB_PASS_RATE', '')",
            "if fps != '120':",
            "    print(f'wrong fps={fps}', file=sys.stderr)",
            "    sys.exit(1)",
            "print(tok)",
            "for _ in ids:",
            "    print(tok)",
        ]) + "\n")
        os.chmod(fake_bin, 0o755)
        res_ok = runner_mod.run_chunk(fake_bin, [(0, "t0"), (1, "t1")], env=dict(os.environ, STUB_PASS_RATE="120"))
        res_bad = runner_mod.run_chunk(fake_bin, [(0, "t0"), (1, "t1")], env=dict(os.environ, STUB_PASS_RATE="60"))
        if [(n, ok) for n, ok, _, _ in res_ok] != [("t0", True), ("t1", True)] or [(n, ok) for n, ok, _, _ in res_bad] != [("t0", False), ("t1", False)] or "wrong fps=60" not in res_bad[0][3]:
            sys.stderr.write(f"CASE 10 FAILED: res_ok={res_ok} res_bad={res_bad}\n")
            return 1
        print("PASS 10/12: --fps parses/validates and run_chunk carries each pass's env (batch & fallback)")

        # 11) --weights-file LPT partitioning (exact disjoint union), heavy-singleton isolation, and invalid weight rejection
        w_file = os.path.join(tmp, "weights.json")
        write_json(
            {
                "heavy_singleton_s": 15.0,
                "tests": {"a.pion::t0": 80.0, "a.pion::t1": 50.0, "a.pion::t2": 40.0},
                "files": {"a.pion": 5.0},
            },
            w_file,
        )
        hs, tw, fw = runner_mod.load_weights(w_file)
        items = [(i, "a.pion", f"t{i}") for i in range(6)]
        s1 = runner_mod.partition_tests(items, frozenset({1}), 2, tw, fw)
        s2 = runner_mod.partition_tests(items, frozenset({2}), 2, tw, fw)
        union_ids = sorted(x[0] for x in s1 + s2)
        if union_ids != list(range(6)) or len(s1) + len(s2) != 6:
            sys.stderr.write(f"CASE 11 FAILED: LPT partition lost/duplicated tests: s1={s1}, s2={s2}\n")
            return 1
        # t0 (80) must be separated from t1 (50) + t2 (40) across the 2 shards
        s1_names = {x[2] for x in s1}
        s2_names = {x[2] for x in s2}
        if not (("t0" in s1_names and "t1" in s2_names and "t2" in s2_names) or ("t0" in s2_names and "t1" in s1_names and "t2" in s1_names)):
            sys.stderr.write(f"CASE 11 FAILED: heavy tests not balanced across shards: s1={s1_names}, s2={s2_names}\n")
            return 1
        wchunks = runner_mod.build_chunks(items, 4, {}, heavy_singleton_s=hs, tests_w=tw, files_w=fw)
        if [c for _, c in wchunks[:3]] != [[(0, "t0")], [(1, "t1")], [(2, "t2")]]:
            sys.stderr.write(f"CASE 11 FAILED: heavy singletons not isolated heaviest-first: {wchunks}\n")
            return 1
        bad_w = os.path.join(tmp, "bad_weights.json")
        write_json({"tests": {"a.pion::t0": -1.0}}, bad_w)
        r11_bad = run_runner([exact_pkg, "--shard", "1/1", "--weights-file", bad_w], env)
        if r11_bad.returncode != 2:
            sys.stderr.write(f"CASE 11 FAILED: invalid weights expected exit 2, got {r11_bad.returncode}\n")
            return 1
        print("PASS 11/12: --weights-file LPT sharding, heavy-singleton isolation, and invalid weight rejection")

        # 12) --save-testbin and --reuse-testbin round-trip + fail-closed mismatch/exclusivity checks
        build = [exact_pkg, "--shard", "1/1", "--build-only"]
        built_bin = os.path.join(tmp, "built.testbin")
        save = ["--save-testbin", built_bin]
        reuse = ["--reuse-testbin", built_bin]
        invalid = run_runner(build + save + reuse, env)
        if invalid.returncode != 2 or "mutually exclusive" not in invalid.stderr:
            sys.stderr.write(f"CASE 12-build flags FAILED: {invalid.stderr}\n")
            return 1
        # The package includes a test that panics. Building must run none of them.
        built = run_runner(build + save, env)
        if built.returncode != 0 or "passed=" in built.stdout:
            sys.stderr.write(f"CASE 12-build FAILED:\n{built.stdout}\n{built.stderr}\n")
            return 1
        reused = run_runner(
            [exact_pkg, "--shard", "1/1", "--include-file", "beta_test.pion"] + reuse,
            dict(env, PIONC="must-not-rebuild"),
        )
        if reused.returncode != 0 or "passed=1" not in reused.stdout:
            sys.stderr.write(f"CASE 12-build-reuse FAILED:\n{reused.stdout}\n{reused.stderr}\n")
            return 1

        saved_bin = os.path.join(tmp, "saved", "exact.testbin")
        r12_save = run_cli(
            [exact_pkg, "--shard", "1/1", "--include-file", "alpha_test.pion", "--save-testbin", saved_bin],
            env,
        )
        if r12_save.returncode != 0 or not os.path.isfile(saved_bin):
            sys.stderr.write(f"CASE 12-save FAILED (rc={r12_save.returncode}):\n{r12_save.stdout}\n{r12_save.stderr}\n")
            return 1
        r12_reuse = run_cli(
            [exact_pkg, "--shard", "1/1", "--include-file", "beta_test.pion", "--reuse-testbin", saved_bin],
            env,
        )
        if r12_reuse.returncode != 0 or "passed=1" not in r12_reuse.stdout:
            sys.stderr.write(f"CASE 12-reuse FAILED (rc={r12_reuse.returncode}):\n{r12_reuse.stdout}\n{r12_reuse.stderr}\n")
            return 1
        r12_both = run_runner(
            [exact_pkg, "--shard", "1/1", "--save-testbin", saved_bin, "--reuse-testbin", saved_bin],
            env,
        )
        if r12_both.returncode != 2:
            sys.stderr.write(f"CASE 12-both FAILED: expected exit 2, got {r12_both.returncode}\n")
            return 1
        r12_wrong_pkg = run_runner([tpkg, "--shard", "1/1", "--reuse-testbin", saved_bin], env)
        if r12_wrong_pkg.returncode != 2:
            sys.stderr.write(f"CASE 12-wrong-pkg FAILED: expected exit 2, got {r12_wrong_pkg.returncode}\n")
            return 1
        # Missing companion metadata -> exit 2
        no_meta_bin = os.path.join(tmp, "saved", "no_meta.testbin")
        shutil.copy2(saved_bin, no_meta_bin)
        os.chmod(no_meta_bin, 0o755)
        r12_no_meta = run_runner([exact_pkg, "--shard", "1/1", "--reuse-testbin", no_meta_bin], env)
        if r12_no_meta.returncode != 2:
            sys.stderr.write(f"CASE 12-no-meta FAILED: expected exit 2, got {r12_no_meta.returncode}\n")
            return 1
        # Mismatched test list / missing or malformed files / invalid JSON in companion metadata -> exit 2
        with open(runner_mod.testbin_meta_path(saved_bin), encoding="utf-8") as f:
            orig_meta = json.load(f)
        if orig_meta.get("files") != ["src/alpha_test.pion", "src/beta_test.pion", "src/extra_alpha_test.pion"]:
            sys.stderr.write(f"CASE 12-save meta files mismatch: {orig_meta}\n")
            return 1
        bad_meta_cases = [
            ("bad_tests", dict(orig_meta, tests=["stale test"]), "mismatched tests (1) and files (3)"),
            ("no_files", {k: v for k, v in orig_meta.items() if k != "files"}, "no valid file list"),
            ("files_type", dict(orig_meta, files="src/alpha_test.pion"), "no valid file list"),
            ("files_elem", dict(orig_meta, files=["src/alpha_test.pion", 42, "src/extra_alpha_test.pion"]), "no valid file list"),
            ("files_empty", dict(orig_meta, files=["src/alpha_test.pion", "", "src/extra_alpha_test.pion"]), "no valid file list"),
            ("files_norm_empty", dict(orig_meta, files=["src/", "src/beta_test.pion", "src/extra_alpha_test.pion"]), "empty normalized file"),
            ("files_len", dict(orig_meta, files=["src/alpha_test.pion", "src/beta_test.pion"]), "mismatched tests (3) and files (2)"),
            ("tests_type", dict(orig_meta, tests="exact_alpha"), "no valid test list"),
            ("no_env", {k: v for k, v in orig_meta.items() if k != "env"}, "no testbin env"),
        ]
        for tag, bad_meta, needle in bad_meta_cases:
            bad_bin = os.path.join(tmp, "saved", f"{tag}.testbin")
            shutil.copy2(saved_bin, bad_bin)
            os.chmod(bad_bin, 0o755)
            write_json(bad_meta, runner_mod.testbin_meta_path(bad_bin))
            r_bad = run_runner([exact_pkg, "--shard", "1/1", "--reuse-testbin", bad_bin], env)
            if r_bad.returncode != 2 or needle not in r_bad.stderr:
                sys.stderr.write(f"CASE 12-{tag} FAILED (rc={r_bad.returncode}, want {needle!r}):\n{r_bad.stderr}\n")
                return 1
        bad_json_bin = os.path.join(tmp, "saved", "bad_json.testbin")
        shutil.copy2(saved_bin, bad_json_bin)
        os.chmod(bad_json_bin, 0o755)
        Path(runner_mod.testbin_meta_path(bad_json_bin)).write_text("{not json", encoding="utf-8")
        r_bad_json = run_runner([exact_pkg, "--shard", "1/1", "--reuse-testbin", bad_json_bin], env)
        if r_bad_json.returncode != 2 or "invalid JSON" not in r_bad_json.stderr:
            sys.stderr.write(f"CASE 12-bad-json FAILED (rc={r_bad_json.returncode}):\n{r_bad_json.stderr}\n")
            return 1
        list_json_bin = os.path.join(tmp, "saved", "list_json.testbin")
        shutil.copy2(saved_bin, list_json_bin)
        os.chmod(list_json_bin, 0o755)
        write_json([], runner_mod.testbin_meta_path(list_json_bin))
        r_list_json = run_runner([exact_pkg, "--shard", "1/1", "--reuse-testbin", list_json_bin], env)
        if r_list_json.returncode != 2 or "JSON object" not in r_list_json.stderr:
            sys.stderr.write(f"CASE 12-list-json FAILED (rc={r_list_json.returncode}):\n{r_list_json.stderr}\n")
            return 1
        # Tampered binary (binary_sha256 mismatch) -> exit 2
        tampered_bin = os.path.join(tmp, "saved", "tampered.testbin")
        Path(tampered_bin).write_bytes(b"#!/bin/sh\nexit 0\n")
        os.chmod(tampered_bin, 0o755)
        write_json(orig_meta, runner_mod.testbin_meta_path(tampered_bin))
        r12_tampered = run_runner([exact_pkg, "--shard", "1/1", "--reuse-testbin", tampered_bin], env)
        if r12_tampered.returncode != 2:
            sys.stderr.write(f"CASE 12-tampered FAILED: expected exit 2, got {r12_tampered.returncode}\n")
            return 1
        # Non-executable binary -> exit 2
        no_exec_bin = os.path.join(tmp, "saved", "no_exec.testbin")
        shutil.copy2(saved_bin, no_exec_bin)
        os.chmod(no_exec_bin, 0o644)
        write_json(orig_meta, runner_mod.testbin_meta_path(no_exec_bin))
        r12_no_exec = run_runner([exact_pkg, "--shard", "1/1", "--reuse-testbin", no_exec_bin], env)
        if r12_no_exec.returncode != 2:
            sys.stderr.write(f"CASE 12-no-exec FAILED: expected exit 2, got {r12_no_exec.returncode}\n")
            return 1
        print("PASS 12/12: --save-testbin / --reuse-testbin reuse and fail-closed metadata checks")

        # 13) pionc's build-only JSON contract, through a stand-in `pionc` (PIONC) whose answer MODE picks
        stub_pionc = os.path.join(tmp, "stub_pionc.py")
        Path(stub_pionc).write_text("\n".join([
            "#!/usr/bin/env python3",
            "import json, os, sys",
            "args = sys.argv[1:]",
            "mode = os.environ['STUB_MODE']",
            "defines = []",
            "head, rest = args[:4], args[4:]",
            "while rest[:1] == ['-D']:",
            "    defines.append(rest[1]); rest = rest[2:]",
            "if head != ['test', '--release', '--no-run', '--json'] or rest[:1] != ['-o'] or len(rest) != 3:",
            "    print(f'unexpected pionc args {args}', file=sys.stderr); sys.exit(9)",
            "if 'INVAR_TEST_MOTION' in os.environ or 'INVAR_TEST_FPS' in os.environ:",
            "    print('motion/fps env leaked into the build', file=sys.stderr); sys.exit(9)",
            "out = rest[1]",
            "baked = '' if mode == 'samebytes' else ' '.join(defines)",
            "if mode == 'rc':",
            "    print('error: link failed', file=sys.stderr); sys.exit(1)",
            "if mode == 'notjson':",
            "    print('built pkg_exact (3 test(s))'); sys.exit(0)",
            "open(out, 'w').write('\\n'.join([",
            "    '#!/usr/bin/env python3',",
            "    'import os, sys',",
            "    'if os.environ.get(\\'PION_TEST_PKG_DIR\\') != \\'/stub/pkg\\': sys.exit(3)',",
            "    '# built with: ' + baked,",
            "    'tok = sys.argv[2]',",
            "    'print(tok)',",
            "    'for _ in sys.argv[3:]: print(tok)',",
            "]) + '\\n')",
            "os.chmod(out, 0o644 if mode == 'noexec' else 0o755)",
            "names = ['exact_alpha', 'exact_beta', 'extra_alpha_must_not_run']",
            "files = ['src/alpha_test.pion', 'src/beta_test.pion', 'src/extra_alpha_test.pion']",
            "is_v2 = 'INVAR_TEST_FPS=120' in defines",
            "if mode == 'order' and is_v2:",
            "    names = ['exact_beta', 'exact_alpha', 'extra_alpha_must_not_run']",
            "if mode == 'files_order' and is_v2:",
            "    files = ['src/beta_test.pion', 'src/alpha_test.pion', 'src/extra_alpha_test.pion']",
            "if mode == 'files_len':",
            "    files = files[:2]",
            "if mode == 'files_type':",
            "    files = 'src/alpha_test.pion'",
            "if mode == 'files_elem':",
            "    files = ['src/alpha_test.pion', 123, 'src/extra_alpha_test.pion']",
            "if mode == 'files_empty':",
            "    files = ['src/alpha_test.pion', '', 'src/extra_alpha_test.pion']",
            "if mode == 'files_norm_empty':",
            "    files = ['src/', 'src/beta_test.pion', 'src/extra_alpha_test.pion']",
            "if mode == 'sub_src':",
            "    files = ['src/alpha_test.pion', 'src/sub/beta_test.pion', 'src/extra_alpha_test.pion']",
            "entry = {'package': 'pkg_exact', 'binary': out, 'env': {'PION_TEST_PKG_DIR': '/stub/pkg'}, 'tests': names, 'files': files, 'selected': [0, 1, 2]}",
            "if mode == 'no_files':",
            "    del entry['files']",
            "if mode == 'elsewhere':",
            "    other = out + '.other'",
            "    os.rename(out, other)",
            "    entry['binary'] = other",
            "bins = {'zero': [], 'two': [entry, entry]}.get(mode, [entry])",
            "print(json.dumps({'ok': mode != 'notok', 'no_run': True, 'binaries': bins}))",
        ]) + "\n")
        os.chmod(stub_pionc, 0o755)
        stub_env = dict(env, PIONC=stub_pionc)
        r13_ok = run_runner(
            [exact_pkg, "--shard", "1/1", "--include-file", "alpha_test.pion", "--fps", "60,120"],
            dict(stub_env, STUB_MODE="ok"),
        )
        if r13_ok.returncode != 0 or r13_ok.stdout.count("passed=1, expected_upstream_red=0, unexpected_failed=0") != 2:
            sys.stderr.write(f"CASE 13-ok FAILED (rc={r13_ok.returncode}):\n{r13_ok.stdout}\n{r13_ok.stderr}\n")
            return 1
        saved13 = os.path.join(tmp, "saved13", "stub.testbin")
        r13_save = run_runner(
            [exact_pkg, "--shard", "1/1", "--include-file", "alpha_test.pion", "--save-testbin", saved13],
            dict(stub_env, STUB_MODE="ok"),
        )
        r13_reuse = run_runner(
            [exact_pkg, "--shard", "1/1", "--include-file", "beta_test.pion", "--reuse-testbin", saved13],
            dict(stub_env, STUB_MODE="rc"),
        )
        if r13_save.returncode != 0 or r13_reuse.returncode != 0 or "passed=1" not in r13_reuse.stdout:
            sys.stderr.write(
                f"CASE 13-reuse-env FAILED (save rc={r13_save.returncode}, reuse rc={r13_reuse.returncode}):\n"
                f"{r13_save.stdout}\n{r13_save.stderr}\n{r13_reuse.stdout}\n{r13_reuse.stderr}\n"
            )
            return 1
        for mode, needle in (
            ("rc", "pionc test --no-run failed"),
            ("notjson", "printed no JSON"),
            ("notok", "did not report ok"),
            ("zero", "pionc reported 0"),
            ("two", "pionc reported 2"),
            ("noexec", "missing or not executable"),
            ("elsewhere", "not the asked"),
            ("no_files", "no valid file list"),
            ("files_type", "no valid file list"),
            ("files_elem", "no valid file list"),
            ("files_empty", "no valid file list"),
            ("files_norm_empty", "empty normalized file"),
            ("files_len", "mismatched tests (3) and files (2)"),
            ("order", "first diff at idx 0"),
            ("files_order", "first diff at idx 0"),
            ("samebytes", "are the same bytes"),
        ):
            extra = ["--fps", "60,120"] if mode in ("samebytes", "order", "files_order") else []
            r13 = run_runner([exact_pkg, "--shard", "1/1", "--include-file", "alpha_test.pion"] + extra, dict(stub_env, STUB_MODE=mode))
            if r13.returncode != 2 or needle not in r13.stderr:
                sys.stderr.write(f"CASE 13-{mode} FAILED (expected rc=2 with {needle!r}, got {r13.returncode}):\n{r13.stdout}\n{r13.stderr}\n")
                return 1
        # Verify `src/` prefix stripping preserves subdirs, does not trip `--exclude-file-substr src`, and feeds `files_w`.
        w13 = os.path.join(tmp, "w13.json")
        write_json({"files": {"alpha_test.pion": 5.0, "sub/beta_test.pion": 3.0}}, w13)
        r13_norm = run_runner(
            [
                exact_pkg, "--shard", "1/1",
                "--include-file", "alpha_test.pion",
                "--include-file", "sub/beta_test.pion",
                "--exclude-file-substr", "src",
                "--weights-file", w13,
            ],
            dict(stub_env, STUB_MODE="sub_src"),
        )
        if r13_norm.returncode != 0 or "2/2 tests (total pkg tests=3" not in r13_norm.stdout:
            sys.stderr.write(f"CASE 13-sub-src FAILED (rc={r13_norm.returncode}):\n{r13_norm.stdout}\n{r13_norm.stderr}\n")
            return 1
        # Verify --reuse-testbin + --motion-fps rejects a motion variant whose (tests, files) drifts from .testmeta.json.
        saved13_motion = os.path.join(tmp, "saved13", "stub_motion.testbin")
        r13_msave = run_runner(
            [exact_pkg, "--shard", "1/1", "--include-file", "alpha_test.pion", "--save-testbin", saved13_motion],
            dict(stub_env, STUB_MODE="ok"),
        )
        r13_mdrift = run_runner(
            [
                exact_pkg, "--shard", "1/1", "--include-file", "alpha_test.pion",
                "--reuse-testbin", saved13_motion,
                "--motion-fps", "120", "--motion-include-file", "alpha_test.pion",
            ],
            dict(stub_env, STUB_MODE="files_order"),
        )
        if r13_msave.returncode != 0 or r13_mdrift.returncode != 2 or "first diff at idx 0" not in r13_mdrift.stderr:
            sys.stderr.write(
                f"CASE 13-reuse-motion-drift FAILED (save={r13_msave.returncode}, drift={r13_mdrift.returncode}):\n"
                f"{r13_mdrift.stdout}\n{r13_mdrift.stderr}\n"
            )
            return 1
        # --build-only links the very testbins the passes would run (the same defines, the same refusals) and runs none.
        def linked(r) -> list[str]:
            return sorted(re.search(r"^Linked \d+ testbin\(s\) for \S+ in [\d.]+s(?: \(overlapped\))?: (.*)$", r.stdout, re.M).group(1).split(", "))

        judge = ["-D INVAR_TEST_FPS=120 -D INVAR_TEST_MOTION=judge", "-D INVAR_TEST_FPS=60 -D INVAR_TEST_MOTION=judge"]
        for passes, want in (
            ([], ["(no defines)"]),
            (["--fps", "60,120"], ["-D INVAR_TEST_FPS=120", "-D INVAR_TEST_FPS=60"]),
            (["--fps", "60,120", "--judge"], judge),
            (["--motion-fps", "60,120", "--motion-include-file", "alpha_test.pion"], ["(no defines)"] + judge),
        ):
            args = [exact_pkg, "--shard", "1/1", "--include-file", "alpha_test.pion", *passes]
            r13_run = run_runner(args, dict(stub_env, STUB_MODE="ok"))
            r13_build = run_runner(args + ["--build-only"], dict(stub_env, STUB_MODE="ok"))
            r13_same = run_runner(args + ["--build-only"], dict(stub_env, STUB_MODE="samebytes"))
            if (
                r13_build.returncode != 0 or "passed=" in r13_build.stdout or "ran no test" not in r13_build.stdout
                or "passed=1" not in r13_run.stdout or not linked(r13_build) == linked(r13_run) == want
                or r13_same.returncode != (2 if passes else 0)
            ):
                sys.stderr.write(f"CASE 13-build-only {passes} FAILED:\n{r13_build.stdout}\n{r13_build.stderr}\n{r13_run.stdout}\n{r13_same.stderr}\n")
                return 1
        print("PASS 13/15: pionc test --no-run --json testbin contract (files normalization, env carried through save/reuse, fail-closed answers exit 2)")

        # 14) Unified single-pool --motion-fps mode (stub pionc verifying exact env per pass,
        # independent pass counts, motion-only failure attribution, --motion-known-fail-file,
        # --motion-shard, and fail-closed CLI validation)
        motion_stub_pionc = os.path.join(tmp, "motion_stub_pionc.py")
        Path(motion_stub_pionc).write_text("\n".join([
            "#!/usr/bin/env python3",
            "import json, os, sys",
            "args = sys.argv[1:]",
            "out = args[args.index('-o') + 1]",
            "d = dict(args[i + 1].split('=', 1) for i in range(len(args)) if args[i] == '-D')",
            "open(out, 'w').write('\\n'.join([",
            "    '#!/usr/bin/env python3',",
            "    'import os, sys',",
            "    'tok = sys.argv[2]',",
            "    'ids = [int(x) for x in sys.argv[3:]]',",
            "    'motion = ' + repr(d.get('INVAR_TEST_MOTION', '')),",
            "    'fps = ' + repr(d.get('INVAR_TEST_FPS', '')),",
            "    'fail_fps = os.environ.get(\"STUB_FAIL_MOTION_FPS\", \"\")',",
            "    'if motion == \"\":',",
            "    '    if fps != \"\":',",
            "    '        print(f\"leaked fps={fps} into normal pass\", file=sys.stderr); sys.exit(1)',",
            "    'elif motion == \"judge\":',",
            "    '    if fps not in (\"60\", \"120\"):',",
            "    '        print(f\"bad motion fps={fps}\", file=sys.stderr); sys.exit(1)',",
            "    '    if fail_fps and fps == fail_fps and 0 in ids:',",
            "    '        print(\"pion panic at motion.pion:9: motion jitter at \" + fps + \"fps\", file=sys.stderr); sys.exit(1)',",
            "    'else:',",
            "    '    print(f\"unexpected motion={motion}\", file=sys.stderr); sys.exit(1)',",
            "    'print(tok)',",
            "    'for _ in ids: print(tok)',",
            "]) + '\\n')",
            "os.chmod(out, 0o755)",
            "names = ['exact_alpha', 'exact_beta', 'extra_alpha_must_not_run']",
            "files = ['src/alpha_test.pion', 'src/beta_test.pion', 'src/extra_alpha_test.pion']",
            "entry = {'package': 'pkg_exact', 'binary': out, 'env': {'PION_TEST_PKG_DIR': '/stub/pkg'}, 'tests': names, 'files': files, 'selected': [0, 1, 2]}",
            "print(json.dumps({'ok': True, 'no_run': True, 'binaries': [entry]}))",
        ]) + "\n")
        os.chmod(motion_stub_pionc, 0o755)
        m_env = dict(env, PIONC=motion_stub_pionc)
        r14_ok = run_runner(
            [
                exact_pkg,
                "--shard", "1/1",
                "--include-file", "alpha_test.pion",
                "--include-file", "beta_test.pion",
                "--chunk-size", "2",
                "--jobs", "2",
                "--motion-fps", "60,120",
                "--motion-shard", "1/1",
                "--motion-include-file", "alpha_test.pion",
                "--motion-chunk-size", "1",
            ],
            m_env,
        )
        if (
            r14_ok.returncode != 0
            or "Shard 1/1 done in " not in r14_ok.stdout
            or "passed=2, expected_upstream_red=0, unexpected_failed=0" not in r14_ok.stdout
            or "Shard 1/1 [motion 60fps] done in " not in r14_ok.stdout
            or "Shard 1/1 [motion 120fps] done in " not in r14_ok.stdout
            or r14_ok.stdout.count("passed=1, expected_upstream_red=0, unexpected_failed=0") != 2
        ):
            sys.stderr.write(f"CASE 14-ok FAILED (rc={r14_ok.returncode}):\n{r14_ok.stdout}\n{r14_ok.stderr}\n")
            return 1
        # Motion-only 120fps failure must be attributed to [motion 120fps] while normal & 60fps stay green
        r14_fail = run_runner(
            [
                exact_pkg,
                "--shard", "1/1",
                "--include-file", "alpha_test.pion",
                "--motion-fps", "60,120",
                "--motion-include-file", "alpha_test.pion",
            ],
            dict(m_env, STUB_FAIL_MOTION_FPS="120"),
        )
        if (
            r14_fail.returncode != 1
            or "::error::FAIL [motion 120fps]: exact_alpha" not in r14_fail.stdout
            or "Shard 1/1 [motion 60fps] done in " not in r14_fail.stdout
            or "unexpected_failed=1" not in r14_fail.stdout
        ):
            sys.stderr.write(f"CASE 14-fail FAILED (rc={r14_fail.returncode}):\n{r14_fail.stdout}\n{r14_fail.stderr}\n")
            return 1
        # --motion-known-fail-file matches motion-only failure cleanly
        m_kf = os.path.join(tmp, "motion_kf.json")
        write_json({"tests": {"exact_alpha": {"expected_lines": ["motion jitter at 120fps"]}}}, m_kf)
        r14_kf = run_runner(
            [
                exact_pkg,
                "--shard", "1/1",
                "--include-file", "alpha_test.pion",
                "--motion-fps", "120",
                "--motion-include-file", "alpha_test.pion",
                "--motion-known-fail-file", m_kf,
            ],
            dict(m_env, STUB_FAIL_MOTION_FPS="120"),
        )
        if r14_kf.returncode != 0 or "expected_upstream_red=1, unexpected_failed=0" not in r14_kf.stdout:
            sys.stderr.write(f"CASE 14-kf FAILED (rc={r14_kf.returncode}):\n{r14_kf.stdout}\n{r14_kf.stderr}\n")
            return 1
        # Fail-closed checks: --motion-* without --motion-fps, unmatched --motion-include-file, bad --motion-shard
        for bad_args, needle in (
            ([exact_pkg, "--shard", "1/1", "--motion-include-file", "alpha_test.pion"], "require --motion-fps"),
            ([exact_pkg, "--shard", "1/1", "--motion-fps", "60", "--motion-include-file", "nope_test.pion"], "nope_test.pion"),
            ([exact_pkg, "--shard", "1/1", "--motion-fps", "60", "--motion-shard", "3/2"], "invalid --motion-shard"),
            ([exact_pkg, "--shard", "1/1", "--motion-fps", "0"], "invalid --motion-fps"),
        ):
            r14_bad = run_runner(bad_args, m_env)
            if r14_bad.returncode != 2 or needle not in r14_bad.stderr:
                sys.stderr.write(
                    f"CASE 14-bad FAILED ({bad_args}, expected rc=2 with {needle!r}, got {r14_bad.returncode}):\n"
                    f"{r14_bad.stdout}\n{r14_bad.stderr}\n"
                )
                return 1
        print("PASS 14/15: unified single-pool --motion-fps (a testbin per pass's defines, per-pass attribution, known-fail, fail-closed CLI)")

        # 15) The real pionc: what each pass's testbin was built with is what its tests read (`build_define`, as Invar's
        # tester switches are read), and the environment Invar never reads is refused, never silently run.
        sw_pkg = os.path.join(tmp, "switch_pkg")
        os.makedirs(os.path.join(sw_pkg, "src"))
        Path(sw_pkg, "pion.toml").write_text('[package]\nname = "switch_selftest"\nversion = "0.1.0"\n')
        Path(sw_pkg, "src", "switch_test.pion").write_text(
            'let sw_motion : Option[String] = build_define("INVAR_TEST_MOTION")\n\n'
            'let sw_fps : Option[String] = build_define("INVAR_TEST_FPS")\n\n'
            "fn sw_or(v : Option[String]) -> String {\n"
            "  match v {\n"
            "    Some(s) => s\n"
            '    None => "-"\n'
            "  }\n"
            "}\n\n"
            'test "switches" {\n'
            '  panic("built with motion=" + sw_or(sw_motion) + " fps=" + sw_or(sw_fps))\n'
            "}\n"
        )
        r15 = run_runner([sw_pkg, "--shard", "1/1", "--motion-fps", "60,120", "--motion-include-file", "switch_test.pion"], env)
        r15j = run_runner([sw_pkg, "--shard", "1/1", "--fps", "120", "--judge"], env)
        r15f = run_runner([sw_pkg, "--shard", "1/1", "--fps", "24"], env)
        want15 = (
            (r15, "::error::FAIL: switches\npion panic at switch_selftest/src/switch_test.pion:13: built with motion=- fps=-"),
            (r15, "::error::FAIL [motion 60fps]: switches\npion panic at switch_selftest/src/switch_test.pion:13: built with motion=judge fps=60"),
            (r15, "::error::FAIL [motion 120fps]: switches\npion panic at switch_selftest/src/switch_test.pion:13: built with motion=judge fps=120"),
            (r15j, "::error::FAIL [judge 120fps]: switches\npion panic at switch_selftest/src/switch_test.pion:13: built with motion=judge fps=120"),
            (r15f, "::error::FAIL [24fps]: switches\npion panic at switch_selftest/src/switch_test.pion:13: built with motion=- fps=24"),
        )
        for r, needle in want15:
            if r.returncode != 1 or needle not in re.sub(r"\nexit=-?\d+\n", "\n", r.stdout):
                sys.stderr.write(f"CASE 15 FAILED (rc={r.returncode}, want {needle!r}):\n{r.stdout}\n{r.stderr}\n")
                return 1
        for bad_args, bad_env, needle in (
            ([sw_pkg, "--shard", "1/1", "--fps", "60"], {"INVAR_TEST_MOTION": "judge"}, "INVAR_TEST_MOTION set in the environment"),
            ([sw_pkg, "--shard", "1/1"], {"INVAR_TEST_FPS": "120"}, "INVAR_TEST_FPS set in the environment"),
            ([sw_pkg, "--shard", "1/1", "--judge"], {}, "--judge requires --fps"),
            ([sw_pkg, "--shard", "1/1", "--fps", "60", "--reuse-testbin", "/nonexistent"], {}, "not with --fps/--judge"),
        ):
            r15b = run_runner(bad_args, dict(env, **bad_env))
            if r15b.returncode != 2 or needle not in r15b.stderr:
                sys.stderr.write(f"CASE 15-bad FAILED ({bad_args} {bad_env}, want rc=2 with {needle!r}, got {r15b.returncode}):\n{r15b.stdout}\n{r15b.stderr}\n")
                return 1
        # (a known-fail entry for one rate alone: that rate's pass expects the red, every other rate's holds it to passing)
        kf15 = os.path.join(tmp, "kf15.json")
        write_json({"tests": {"switches": {"fps": [60], "expected_lines": ["built with motion=judge fps=60"]}}}, kf15)
        r15k = run_runner([sw_pkg, "--shard", "1/1", "--fps", "60,120", "--judge", "--known-fail-file", kf15], env)
        if (
            r15k.returncode != 1
            or "Shard 1/1 [judge 60fps] done in " not in r15k.stdout
            or "passed=0, expected_upstream_red=1, unexpected_failed=0" not in r15k.stdout
            or "::error::FAIL [judge 120fps]: switches" not in r15k.stdout
        ):
            sys.stderr.write(f"CASE 15-fps-known FAILED (rc={r15k.returncode}):\n{r15k.stdout}\n{r15k.stderr}\n")
            return 1
        for bad_fps in ([], [0], ["60"], 60, [True]):
            write_json({"tests": {"switches": {"fps": bad_fps, "expected_lines": ["x"]}}}, kf15)
            r15kb = run_runner([sw_pkg, "--shard", "1/1", "--fps", "60", "--known-fail-file", kf15], env)
            if r15kb.returncode != 2 or "'fps' that is not" not in r15kb.stderr:
                sys.stderr.write(f"CASE 15-fps-bad FAILED ({bad_fps!r}, rc={r15kb.returncode}):\n{r15kb.stdout}\n{r15kb.stderr}\n")
                return 1
        print("PASS 15/15: real pionc -D: each pass's testbin reads the switches it was built with; per-rate known-fail; env switches refused (exit 2)")

    print("OK: all 15 ci_run_sharded_tests.py self-tests passed")
    return 0


class ShardedRunnerTests(unittest.TestCase):
    def test_replay_shard_union(self) -> None:
        _, tests, files = runner_mod.load_weights(os.path.join(SCRIPT_DIR, "replay-flows-weights.json"))
        items = [(idx, *key.split("::", 1)) for idx, key in enumerate(tests)]
        self.assertTrue(items)
        for weights in ((tests, files), ({}, {})):
            def select(spec):
                shards, count = runner_mod.parse_shard_spec(spec)
                return runner_mod.partition_tests(items, shards, count, *weights)

            for total, spec in ((3, "1,2/3"), (4, "1,2,3/4")):
                with self.subTest(spec=spec, weighted=bool(weights[0] or weights[1])):
                    combined, rest = select(spec), select(f"{total}/{total}")
                    singles = [item for i in range(1, total) for item in select(f"{i}/{total}")]
                    self.assertCountEqual(combined, singles)
                    self.assertTrue(set(combined).isdisjoint(rest))
                    self.assertCountEqual(combined + rest, select("1/1"))

            with self.subTest(shards=("1,2/4", "3,4/4"), weighted=bool(weights[0] or weights[1])):
                first, second = select("1,2/4"), select("3,4/4")
                self.assertTrue(set(first).isdisjoint(second))
                self.assertCountEqual(first + second, select("1/1"))

    def test_invalid_shard_specs(self) -> None:
        for spec in ("1,1/3", "0,1/3", "1,4/3", ",2/3", "1,/3", "1,,2/3", "1/0"):
            with self.subTest(spec=spec), self.assertRaises(ValueError):
                runner_mod.parse_shard_spec(spec)

    def _world_pkg(self, tmp: str) -> str:
        pkg = os.path.join(tmp, "world_pkg")
        os.makedirs(os.path.join(pkg, "src"))
        Path(pkg, "pion.toml").write_text('[package]\nname = "world_selftest"\nversion = "0.1.0"\n')
        Path(pkg, "src", "a_test.pion").write_text(
            'test "plain first" {\n  if 1 + 1 != 2 { panic("bad") }\n}\n\n'
            'test "world (used) {" (w : World) {\n  io_println(w, "world test ran")\n  panic("world body reached")\n}\n\n'
            'test "world unused" (_w : World) {\n  if 2 + 2 != 4 { panic("bad") }\n}\n'
        )
        Path(pkg, "src", "b_test.pion").write_text('test "plain last" {\n  if 1 + 2 != 3 { panic("bad") }\n}\n')
        return pkg

    def test_world_parameter_tests_run(self) -> None:
        with tempfile.TemporaryDirectory(prefix="test-sharded-world-") as tmp:
            pkg = self._world_pkg(tmp)
            r = run_runner([pkg, "--shard", "1/1", "--jobs", "1"], os.environ.copy())
            self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
            self.assertIn("::error::FAIL: world (used) {", r.stdout)
            self.assertIn("world body reached", r.stdout)
            self.assertIn("passed=3, expected_upstream_red=0, unexpected_failed=1", r.stdout)
            r_b = run_runner([pkg, "--shard", "1/1", "--include-file", "b_test.pion", "--jobs", "1"], os.environ.copy())
            self.assertEqual(r_b.returncode, 0, r_b.stdout + r_b.stderr)
            self.assertIn("1/1 tests (total pkg tests=4", r_b.stdout)
            self.assertIn("passed=1, expected_upstream_red=0, unexpected_failed=0", r_b.stdout)

    def test_normalize_test_file(self) -> None:
        self.assertEqual(runner_mod.normalize_test_file("src/foo_test.pion"), "foo_test.pion")
        self.assertEqual(runner_mod.normalize_test_file("./src/foo_test.pion"), "foo_test.pion")
        self.assertEqual(runner_mod.normalize_test_file("src\\sub\\foo_test.pion"), "sub/foo_test.pion")
        self.assertEqual(runner_mod.normalize_test_file("src/src/foo_test.pion"), "src/foo_test.pion")
        self.assertEqual(runner_mod.normalize_test_file("tests/foo_test.pion"), "tests/foo_test.pion")
        self.assertEqual(runner_mod.normalize_test_file("foo_test.pion"), "foo_test.pion")
        self.assertEqual(runner_mod.normalize_test_file("src/"), "")

    def test_runner(self) -> None:
        self.assertEqual(main(), 0)


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _wait_for_marker(path: str, proc: subprocess.Popen[str], timeout_s: float = 5.0) -> dict[str, int]:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if os.path.isfile(path):
            try:
                with open(path, encoding="utf-8") as f:
                    data = json.load(f)
                if (
                    isinstance(data, dict)
                    and isinstance(data.get("child_pid"), int)
                    and data["child_pid"] > 0
                    and isinstance(data.get("grand_pid"), int)
                    and data["grand_pid"] > 0
                ):
                    return data
            except (OSError, json.JSONDecodeError):
                pass
        if proc.poll() is not None:
            try:
                out, err = proc.communicate(timeout=2.0)
            except subprocess.TimeoutExpired:
                out, err = "", "<timed out draining pipes>"
                for stream in (proc.stdout, proc.stderr):
                    if stream is not None and not stream.closed:
                        try:
                            stream.close()
                        except Exception:
                            pass
            raise AssertionError(
                f"runner exited early (rc={proc.returncode}) before marker {path}\nstdout:\n{out}\nstderr:\n{err}"
            )
        time.sleep(0.02)
    raise AssertionError(f"timed out waiting for marker {path}")


def _wait_pid_dead(pid: int, timeout_s: float = 1.5) -> bool:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if not _pid_alive(pid):
            return True
        time.sleep(0.02)
    return not _pid_alive(pid)


def _force_kill_exact_pid(pid: int | None) -> None:
    if isinstance(pid, int) and pid > 0 and _pid_alive(pid):
        try:
            os.kill(pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass


def _make_stub_pkg(tmp: str) -> str:
    pkg = os.path.join(tmp, "sig_pkg")
    os.makedirs(os.path.join(pkg, "src"))
    Path(pkg, "pion.toml").write_text('[package]\nname = "sig_selftest"\nversion = "0.1.0"\n')
    Path(pkg, "src", "alpha_test.pion").write_text('test "sig_alpha" { () }\n')
    Path(pkg, "src", "beta_test.pion").write_text('test "sig_beta" { () }\n')
    return pkg


class ShardedRunnerSignalTests(unittest.TestCase):
    def _run_cancel_scenario(
        self,
        *,
        stage: str,
        sig: int,
        expected_rc: int,
        grand_ignore_sigterm: bool = False,
    ) -> None:
        with tempfile.TemporaryDirectory(prefix="test-sharded-sig-") as tmp:
            pkg = _make_stub_pkg(tmp)
            marker = os.path.join(tmp, "pids.json")
            invocations = os.path.join(tmp, "invocations.log")
            stub_pionc = os.path.join(tmp, "stub_pionc.py")

            grand_code = (
                "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)"
                if grand_ignore_sigterm
                else "import time; time.sleep(60)"
            )
            child_helper = [
                "def spawn_and_block():",
                "    import json, os, subprocess, sys, time",
                f"    grand = subprocess.Popen([sys.executable, '-c', {grand_code!r}])",
                "    tmp_marker = os.environ['STUB_MARKER'] + '.tmp'",
                "    with open(tmp_marker, 'w', encoding='utf-8') as f:",
                "        json.dump({'child_pid': os.getpid(), 'grand_pid': grand.pid}, f)",
                "    os.replace(tmp_marker, os.environ['STUB_MARKER'])",
                "    grand.wait()",
            ]

            if stage == "build":
                Path(stub_pionc).write_text("\n".join([
                    "#!/usr/bin/env python3",
                    *child_helper,
                    "spawn_and_block()",
                ]) + "\n")
            elif stage == "build_parallel":
                Path(stub_pionc).write_text("\n".join([
                    "#!/usr/bin/env python3",
                    "import json, os, sys",
                    "args = sys.argv[1:]",
                    "out = args[args.index('-o') + 1]",
                    "if 'INVAR_TEST_FPS=120' in args:",
                    *("    " + ln for ln in child_helper),
                    "    spawn_and_block()",
                    "with open(out, 'w', encoding='utf-8') as f:",
                    "    f.write('#!/usr/bin/env python3\\nimport sys\\nprint(sys.argv[2])\\nfor _ in sys.argv[3:]: print(sys.argv[2])\\n')",
                    "os.chmod(out, 0o755)",
                    "entry = {'package': 'sig_selftest', 'binary': out, 'env': {}, 'tests': ['sig_alpha', 'sig_beta'], 'files': ['src/alpha_test.pion', 'src/beta_test.pion'], 'selected': [0, 1]}",
                    "print(json.dumps({'ok': True, 'no_run': True, 'binaries': [entry]}))",
                ]) + "\n")
            else:
                testbin_body = "\n".join([
                    "#!/usr/bin/env python3",
                    "import os, sys",
                    "with open(os.environ['STUB_INVOCATIONS'], 'a', encoding='utf-8') as f:",
                    "    f.write(f'{os.getpid()} {sys.argv[3:]}\\n')",
                    *child_helper,
                    "spawn_and_block()",
                ]) + "\n"
                Path(stub_pionc).write_text("\n".join([
                    "#!/usr/bin/env python3",
                    "import json, os, sys",
                    "args = sys.argv[1:]",
                    "out = args[args.index('-o') + 1]",
                    f"with open(out, 'w', encoding='utf-8') as f: f.write({testbin_body!r})",
                    "os.chmod(out, 0o755)",
                    "entry = {'package': 'sig_selftest', 'binary': out, 'env': {}, 'tests': ['sig_alpha', 'sig_beta'], 'files': ['src/alpha_test.pion', 'src/beta_test.pion'], 'selected': [0, 1]}",
                    "print(json.dumps({'ok': True, 'no_run': True, 'binaries': [entry]}))",
                ]) + "\n")
            os.chmod(stub_pionc, 0o755)

            env = os.environ.copy()
            env.update({
                "PIONC": stub_pionc,
                "STUB_MARKER": marker,
                "STUB_INVOCATIONS": invocations,
            })

            proc: subprocess.Popen[str] | None = None
            marker_data: dict[str, int] | None = None
            timed_out = False
            rc: int | None = None
            stdout = ""
            stderr = ""
            try:
                cmd = [sys.executable, RUNNER, pkg, "--shard", "1/1", "--chunk-size", "2", "--jobs", "1"]
                if stage == "build_parallel":
                    cmd.extend(["--fps", "60,120"])
                proc = subprocess.Popen(
                    cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    env=env,
                )
                marker_data = _wait_for_marker(marker, proc, timeout_s=15.0)
                self.assertTrue(_pid_alive(marker_data["child_pid"]))
                self.assertTrue(_pid_alive(marker_data["grand_pid"]))
                if proc.pid and proc.pid > 0:
                    os.kill(proc.pid, sig)
                try:
                    rc = proc.wait(timeout=5.0)
                except subprocess.TimeoutExpired:
                    timed_out = True
            finally:
                if proc is not None and proc.poll() is None and isinstance(proc.pid, int) and proc.pid > 0:
                    if not timed_out:
                        try:
                            os.kill(proc.pid, signal.SIGTERM)
                        except (ProcessLookupError, PermissionError):
                            pass
                        try:
                            proc.wait(timeout=2.0)
                        except subprocess.TimeoutExpired:
                            pass
                    if proc.poll() is None:
                        _force_kill_exact_pid(proc.pid)
                        try:
                            proc.wait(timeout=2.0)
                        except subprocess.TimeoutExpired:
                            pass
                if marker_data is None and os.path.isfile(marker):
                    try:
                        with open(marker, encoding="utf-8") as f:
                            marker_data = json.load(f)
                    except (OSError, json.JSONDecodeError):
                        marker_data = None
                child_alive_after = _wait_pid_dead(marker_data["child_pid"], 1.0) is False if marker_data else False
                grand_alive_after = _wait_pid_dead(marker_data["grand_pid"], 1.0) is False if marker_data else False
                if marker_data:
                    _force_kill_exact_pid(marker_data.get("grand_pid"))
                    _force_kill_exact_pid(marker_data.get("child_pid"))
                    _wait_pid_dead(marker_data.get("grand_pid", 0), 1.0)
                    _wait_pid_dead(marker_data.get("child_pid", 0), 1.0)
                if proc is not None:
                    streams = [s for s in (proc.stdout, proc.stderr) if s is not None and not s.closed]
                    if streams:
                        if proc.poll() is None:
                            for stream in streams:
                                try:
                                    stream.close()
                                except Exception:
                                    pass
                        else:
                            try:
                                out_val, err_val = proc.communicate(timeout=2.0)
                                stdout = out_val or ""
                                stderr = err_val or ""
                            except Exception:
                                for stream in streams:
                                    if not stream.closed:
                                        try:
                                            stream.close()
                                        except Exception:
                                            pass

            self.assertFalse(timed_out, f"{stage} {sig} hung past 5.0s\nstdout:\n{stdout}\nstderr:\n{stderr}")
            self.assertEqual(rc, expected_rc, f"{stage} {sig} rc={rc} want={expected_rc}\nstdout:\n{stdout}\nstderr:\n{stderr}")
            self.assertIsNotNone(marker_data)
            self.assertFalse(child_alive_after, f"{stage} {sig} left child pid {marker_data['child_pid']} alive")
            self.assertFalse(grand_alive_after, f"{stage} {sig} left grandchild pid {marker_data['grand_pid']} alive")
            if stage == "chunk":
                self.assertNotIn("::error::FAIL", stdout)
                with open(invocations, encoding="utf-8") as f:
                    lines = [ln.strip() for ln in f if ln.strip()]
                self.assertEqual(len(lines), 1, f"expected no single-test isolation retry, got invocations={lines}")
            else:
                self.assertNotIn("FAIL: pionc test --no-run failed", stderr)

    def test_chunk_sigterm_cleans_process_group_without_retry(self) -> None:
        self._run_cancel_scenario(stage="chunk", sig=signal.SIGTERM, expected_rc=143)

    def test_chunk_sigint_cleans_sigterm_ignoring_grandchild(self) -> None:
        self._run_cancel_scenario(stage="chunk", sig=signal.SIGINT, expected_rc=130, grand_ignore_sigterm=True)

    def test_build_sigterm_cleans_pionc_process_group(self) -> None:
        self._run_cancel_scenario(stage="build", sig=signal.SIGTERM, expected_rc=143)

    def test_parallel_build_sigterm_cleans_pionc_process_group(self) -> None:
        self._run_cancel_scenario(stage="build_parallel", sig=signal.SIGTERM, expected_rc=143)

    def test_sigterm_while_a_process_starts_cleans_it(self) -> None:
        # The signal comes after the child runs and before `Popen` returns: the runner's own `Popen` sends it there.
        with tempfile.TemporaryDirectory(prefix="test-sharded-start-") as tmp:
            pkg = _make_stub_pkg(tmp)
            marker = os.path.join(tmp, "child.pid")
            stub_pionc = os.path.join(tmp, "stub_pionc.py")
            Path(stub_pionc).write_text("\n".join([
                "#!/usr/bin/env python3",
                "import os, time",
                "tmp = os.environ['STUB_MARKER'] + '.tmp'",
                "with open(tmp, 'w', encoding='utf-8') as f: f.write(str(os.getpid()))",
                "os.replace(tmp, os.environ['STUB_MARKER'])",
                "time.sleep(60)",
            ]) + "\n")
            os.chmod(stub_pionc, 0o755)
            wrapper = os.path.join(tmp, "runner.py")
            Path(wrapper).write_text("\n".join([
                "import os, runpy, signal, subprocess, sys, time",
                "sys.path.insert(0, os.path.dirname(sys.argv[1]))",
                "class Popen(subprocess.Popen):",
                "    def __init__(self, *a, **k):",
                "        super().__init__(*a, **k)",
                "        while self.poll() is None and not os.path.isfile(os.environ['STUB_MARKER']): time.sleep(0.01)",
                "        os.kill(os.getpid(), signal.SIGTERM)",
                "subprocess.Popen = Popen",
                "sys.argv = sys.argv[1:]",
                "runpy.run_path(sys.argv[0], run_name='__main__')",
            ]) + "\n")
            env = {**os.environ, "PIONC": stub_pionc, "STUB_MARKER": marker}
            child = 0
            try:
                r = subprocess.run(
                    [sys.executable, wrapper, RUNNER, pkg, "--shard", "1/1", "--jobs", "1"],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, timeout=15.0,
                )
                child = int(Path(marker).read_text())
                self.assertEqual(r.returncode, 143)
                self.assertTrue(_wait_pid_dead(child), f"left child pid {child} alive")
            finally:
                _force_kill_exact_pid(child)

    def test_marker_timeout_cleans_runner_and_does_not_hang(self) -> None:
        from unittest import mock

        seen: dict[str, int] = {}
        runners: list[subprocess.Popen[str]] = []
        real_wait = _wait_for_marker

        def wait_then_fail(path: str, proc: subprocess.Popen[str], timeout_s: float = 5.0) -> dict[str, int]:
            runners.append(proc)
            seen.update(real_wait(path, proc, timeout_s=timeout_s))
            raise AssertionError("simulated marker wait failure")

        with mock.patch.object(sys.modules[__name__], "_wait_for_marker", side_effect=wait_then_fail):
            with self.assertRaisesRegex(AssertionError, "simulated marker wait failure"):
                self._run_cancel_scenario(stage="chunk", sig=signal.SIGTERM, expected_rc=143)
        # Every wait of the cleanup is bounded, so what it leaves tells whether it worked. How long it all took
        # says how busy the machine was: most of it is four Python starts.
        self.assertEqual(len(runners), 1)
        self.assertIsNotNone(runners[0].returncode, "the cleanup left the runner behind")
        self.assertTrue(seen.get("child_pid", 0) > 0)
        self.assertTrue(seen.get("grand_pid", 0) > 0)
        self.assertFalse(_pid_alive(seen["child_pid"]))
        self.assertFalse(_pid_alive(seen["grand_pid"]))

    def test_in_process_run_runner_restores_signal_handlers(self) -> None:
        orig_term = signal.getsignal(signal.SIGTERM)
        orig_int = signal.getsignal(signal.SIGINT)
        sentinel_term = lambda _s, _f: None
        sentinel_int = lambda _s, _f: None
        signal.signal(signal.SIGTERM, sentinel_term)
        signal.signal(signal.SIGINT, sentinel_int)
        try:
            with tempfile.TemporaryDirectory(prefix="test-sharded-restore-") as tmp:
                r = run_runner([os.path.join(tmp, "missing_pkg"), "--shard", "1/1"], os.environ.copy())
                self.assertEqual(r.returncode, 2)
                self.assertIs(signal.getsignal(signal.SIGTERM), sentinel_term)
                self.assertIs(signal.getsignal(signal.SIGINT), sentinel_int)
        finally:
            signal.signal(signal.SIGTERM, orig_term)
            signal.signal(signal.SIGINT, orig_int)


class ShardedRunnerOverlapTests(unittest.TestCase):
    def test_overlap_runs_pass0_while_variant1_links(self) -> None:
        with tempfile.TemporaryDirectory(prefix="test-sharded-ov-") as tmp:
            pkg = _make_stub_pkg(tmp)
            pass0_ran = os.path.join(tmp, "pass0.ran")
            stub_pionc = os.path.join(tmp, "stub_pionc.py")
            testbin_body = "\n".join([
                "#!/usr/bin/env python3",
                "import os, pathlib, sys",
                "if os.environ.get('STUB_TAG') == '60':",
                "    pathlib.Path(os.environ['STUB_PASS0_RAN']).write_text('ok')",
                "tok = sys.argv[2]",
                "print(tok)",
                "for _ in sys.argv[3:]: print(tok)",
            ]) + "\n"
            Path(stub_pionc).write_text("\n".join([
                "#!/usr/bin/env python3",
                "import json, os, sys, time",
                "args = sys.argv[1:]",
                "out = args[args.index('-o') + 1]",
                "d = dict(args[i + 1].split('=', 1) for i in range(len(args)) if args[i] == '-D')",
                "fps = d.get('INVAR_TEST_FPS', '')",
                "if fps == '120':",
                "    deadline = time.monotonic() + 5.0",
                "    while not os.path.isfile(os.environ['STUB_PASS0_RAN']):",
                "        if time.monotonic() > deadline:",
                "            print('timed out waiting for pass 0 overlap', file=sys.stderr)",
                "            sys.exit(9)",
                "        time.sleep(0.02)",
                "body = " + repr(testbin_body),
                "body = 'import os; os.environ[\"STUB_TAG\"] = ' + repr(fps) + '\\n' + body",
                "body = '#!/usr/bin/env python3\\n' + body.replace('#!/usr/bin/env python3\\n', '')",
                "with open(out, 'w', encoding='utf-8') as f: f.write(body)",
                "os.chmod(out, 0o755)",
                "entry = {'package': 'sig_selftest', 'binary': out, 'env': {}, 'tests': ['sig_alpha', 'sig_beta'], 'files': ['src/alpha_test.pion', 'src/beta_test.pion'], 'selected': [0, 1]}",
                "print(json.dumps({'ok': True, 'no_run': True, 'binaries': [entry]}))",
            ]) + "\n")
            os.chmod(stub_pionc, 0o755)
            env = dict(os.environ, PIONC=stub_pionc, STUB_PASS0_RAN=pass0_ran)
            r = run_runner([pkg, "--shard", "1/1", "--fps", "60,120", "--chunk-size", "2", "--jobs", "2"], env)
            self.assertEqual(r.returncode, 0, f"rc={r.returncode}\nstdout:\n{r.stdout}\nstderr:\n{r.stderr}")
            self.assertIn("(overlapped)", r.stdout)
            self.assertEqual(r.stdout.count("passed=2, expected_upstream_red=0, unexpected_failed=0"), 2)

    def test_overlap_duplicate_bytes_cancels_running_chunk_and_exits_2(self) -> None:
        with tempfile.TemporaryDirectory(prefix="test-sharded-ov-dup-") as tmp:
            pkg = _make_stub_pkg(tmp)
            marker = os.path.join(tmp, "chunk.json")
            stub_pionc = os.path.join(tmp, "stub_pionc.py")
            # Variant 0 returns a blocking testbin; variant 1 waits until chunk spawns, then returns identical bytes.
            chunk_code = (
                "#!/usr/bin/env python3\n"
                "import json, os, subprocess, sys, time\n"
                "grand = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
                "tmp_m = os.environ['STUB_MARKER'] + '.tmp'\n"
                "with open(tmp_m, 'w') as f: json.dump({'child_pid': os.getpid(), 'grand_pid': grand.pid}, f)\n"
                "os.replace(tmp_m, os.environ['STUB_MARKER'])\n"
                "grand.wait()\n"
            )
            Path(stub_pionc).write_text("\n".join([
                "#!/usr/bin/env python3",
                "import json, os, sys, time",
                "args = sys.argv[1:]",
                "out = args[args.index('-o') + 1]",
                "d = dict(args[i + 1].split('=', 1) for i in range(len(args)) if args[i] == '-D')",
                "if d.get('INVAR_TEST_FPS') == '120':",
                "    deadline = time.monotonic() + 5.0",
                "    while not os.path.isfile(os.environ['STUB_MARKER']):",
                "        if time.monotonic() > deadline: sys.exit(9)",
                "        time.sleep(0.02)",
                f"with open(out, 'w', encoding='utf-8') as f: f.write({chunk_code!r})",
                "os.chmod(out, 0o755)",
                "entry = {'package': 'sig_selftest', 'binary': out, 'env': {}, 'tests': ['sig_alpha', 'sig_beta'], 'files': ['src/alpha_test.pion', 'src/beta_test.pion'], 'selected': [0, 1]}",
                "print(json.dumps({'ok': True, 'no_run': True, 'binaries': [entry]}))",
            ]) + "\n")
            os.chmod(stub_pionc, 0o755)
            env = dict(os.environ, PIONC=stub_pionc, STUB_MARKER=marker)
            r = run_runner([pkg, "--shard", "1/1", "--fps", "60,120", "--chunk-size", "2", "--jobs", "2"], env)
            self.assertEqual(r.returncode, 2, f"rc={r.returncode}\nstdout:\n{r.stdout}\nstderr:\n{r.stderr}")
            self.assertIn("are the same bytes", r.stderr)
            self.assertNotIn("::error::FAIL", r.stdout)
            with open(marker, encoding="utf-8") as f:
                data = json.load(f)
            self.assertTrue(_wait_pid_dead(data["child_pid"], 2.0))
            self.assertTrue(_wait_pid_dead(data["grand_pid"], 2.0))

    def test_overlap_link_failure_cancels_running_chunk_and_exits_2(self) -> None:
        with tempfile.TemporaryDirectory(prefix="test-sharded-ov-fail-") as tmp:
            pkg = _make_stub_pkg(tmp)
            marker = os.path.join(tmp, "chunk.json")
            stub_pionc = os.path.join(tmp, "stub_pionc.py")
            chunk_code = (
                "#!/usr/bin/env python3\n"
                "import json, os, subprocess, sys, time\n"
                "grand = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
                "tmp_m = os.environ['STUB_MARKER'] + '.tmp'\n"
                "with open(tmp_m, 'w') as f: json.dump({'child_pid': os.getpid(), 'grand_pid': grand.pid}, f)\n"
                "os.replace(tmp_m, os.environ['STUB_MARKER'])\n"
                "grand.wait()\n"
            )
            Path(stub_pionc).write_text("\n".join([
                "#!/usr/bin/env python3",
                "import json, os, sys, time",
                "args = sys.argv[1:]",
                "out = args[args.index('-o') + 1]",
                "d = dict(args[i + 1].split('=', 1) for i in range(len(args)) if args[i] == '-D')",
                "if d.get('INVAR_TEST_FPS') == '120':",
                "    deadline = time.monotonic() + 5.0",
                "    while not os.path.isfile(os.environ['STUB_MARKER']):",
                "        if time.monotonic() > deadline: sys.exit(9)",
                "        time.sleep(0.02)",
                "    print('error: simulated link failure', file=sys.stderr)",
                "    sys.exit(1)",
                f"with open(out, 'w', encoding='utf-8') as f: f.write({chunk_code!r})",
                "os.chmod(out, 0o755)",
                "entry = {'package': 'sig_selftest', 'binary': out, 'env': {}, 'tests': ['sig_alpha', 'sig_beta'], 'files': ['src/alpha_test.pion', 'src/beta_test.pion'], 'selected': [0, 1]}",
                "print(json.dumps({'ok': True, 'no_run': True, 'binaries': [entry]}))",
            ]) + "\n")
            os.chmod(stub_pionc, 0o755)
            env = dict(os.environ, PIONC=stub_pionc, STUB_MARKER=marker)
            r = run_runner([pkg, "--shard", "1/1", "--fps", "60,120", "--chunk-size", "2", "--jobs", "2"], env)
            self.assertEqual(r.returncode, 2, f"rc={r.returncode}\nstdout:\n{r.stdout}\nstderr:\n{r.stderr}")
            self.assertIn("pionc test --no-run failed", r.stderr)
            self.assertNotIn("::error::FAIL", r.stdout)
            with open(marker, encoding="utf-8") as f:
                data = json.load(f)
            self.assertTrue(_wait_pid_dead(data["child_pid"], 2.0))
            self.assertTrue(_wait_pid_dead(data["grand_pid"], 2.0))

    def test_overlap_file_list_mismatch_cancels_running_chunk_and_exits_2(self) -> None:
        with tempfile.TemporaryDirectory(prefix="test-sharded-ov-files-") as tmp:
            pkg = _make_stub_pkg(tmp)
            marker = os.path.join(tmp, "chunk.json")
            stub_pionc = os.path.join(tmp, "stub_pionc.py")
            chunk_code = (
                "#!/usr/bin/env python3\n"
                "import json, os, subprocess, sys, time\n"
                "grand = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
                "tmp_m = os.environ['STUB_MARKER'] + '.tmp'\n"
                "with open(tmp_m, 'w') as f: json.dump({'child_pid': os.getpid(), 'grand_pid': grand.pid}, f)\n"
                "os.replace(tmp_m, os.environ['STUB_MARKER'])\n"
                "grand.wait()\n"
            )
            Path(stub_pionc).write_text("\n".join([
                "#!/usr/bin/env python3",
                "import json, os, sys, time",
                "args = sys.argv[1:]",
                "out = args[args.index('-o') + 1]",
                "d = dict(args[i + 1].split('=', 1) for i in range(len(args)) if args[i] == '-D')",
                "files = ['src/alpha_test.pion', 'src/beta_test.pion']",
                "if d.get('INVAR_TEST_FPS') == '120':",
                "    deadline = time.monotonic() + 5.0",
                "    while not os.path.isfile(os.environ['STUB_MARKER']):",
                "        if time.monotonic() > deadline: sys.exit(9)",
                "        time.sleep(0.02)",
                "    files = ['src/beta_test.pion', 'src/alpha_test.pion']",
                f"with open(out, 'w', encoding='utf-8') as f: f.write({chunk_code!r})",
                "os.chmod(out, 0o755)",
                "entry = {'package': 'sig_selftest', 'binary': out, 'env': {}, 'tests': ['sig_alpha', 'sig_beta'], 'files': files, 'selected': [0, 1]}",
                "print(json.dumps({'ok': True, 'no_run': True, 'binaries': [entry]}))",
            ]) + "\n")
            os.chmod(stub_pionc, 0o755)
            env = dict(os.environ, PIONC=stub_pionc, STUB_MARKER=marker)
            r = run_runner([pkg, "--shard", "1/1", "--fps", "60,120", "--chunk-size", "2", "--jobs", "2"], env)
            self.assertEqual(r.returncode, 2, f"rc={r.returncode}\nstdout:\n{r.stdout}\nstderr:\n{r.stderr}")
            self.assertIn("first diff at idx 0", r.stderr)
            self.assertNotIn("::error::FAIL", r.stdout)
            with open(marker, encoding="utf-8") as f:
                data = json.load(f)
            self.assertTrue(_wait_pid_dead(data["child_pid"], 2.0))
            self.assertTrue(_wait_pid_dead(data["grand_pid"], 2.0))


if __name__ == "__main__":
    unittest.main()
