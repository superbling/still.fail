#!/usr/bin/env python3
"""Sharded Pion package test runner with strict `pionc` `-2` batch-token protocol,
compiler test-list verification, and exact ordered-line known-upstream-red matching.

Protocol (mirrors `AFK-surf/pion` `compiler/src/cli/main.pion` `drv_exec_test_batch`):
  - Invokes `<testbin> -2 <tok> <idx_0> ... <idx_{K-1}>` with a unique per-batch
    sentinel token `<tok>`.
  - `testbin` emits `<tok>\n` before test 0 and after each test that returns
    normally, for a total of `K + 1` tokens ending stdout at EOF.
  - A batch of `K` tests passes ONLY if `returncode == 0`, `count == K + 1`, and
    `ended_with_tok` is True. Any early `_Exit(0)` / `exit(0)` emits `< K + 1`
    tokens and is isolated and marked FAILED (never false-green).
  - Single-test isolation (`K = 1`) passes ONLY if `returncode == 0`, `count == 2`,
    and `ended_with_tok` is True.

Hardening guarantees:
  - Reads the ordered `(tests, files)` pair directly from
    `pionc test --release --no-run --json` (`binaries[0]["tests"]` and
    `binaries[0]["files"]`, normalized to match legacy `src/*.pion` basenames)
    with no source regex scan or `[targets]` parsing, failing closed (exit 2)
    on missing/malformed/mismatched lists or any drift across variants or
    `--save-testbin` / `--reuse-testbin` metadata.
  - Fails loudly (exit 2) if `pkg_dir` or `pion.toml` is missing, the package has
    0 tests, filters match 0 tests, the requested shard has 0 tests, or any entry
    in `--known-fail-file` does not exist in the unsharded filtered test set.
  - `--known-fail-file` is a JSON object mapping exact test names to
    `{"expected_lines": [...]}`. Matching runs against the FULL untruncated
    failure output (stripping ONLY the leading `pion panic at <file>:<line>: `
    prefix) and requires exact ordered list equality `actual_lines == expected_lines`,
    so any crash, signal, fixture error, or geometric regression (e.g. `346×8` vs
    `346×80`) fails CI loudly (exit 1).
  - Any allowlisted test that now passes emits a `::notice::` so the allowlist
    can be tightened. An entry may name the rates it fails at (`"fps": [120]`):
    every other rate's pass holds that test to passing.
"""
from __future__ import annotations
import argparse
import concurrent.futures
import contextlib
import hashlib
import heapq
import json
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time


_ACTIVE_LOCK = threading.Lock()
_ACTIVE_PROCS: set[subprocess.Popen[str]] = set()
_ACTIVE_SNAPSHOT: tuple[subprocess.Popen[str], ...] = ()
_CANCEL_EVENT = threading.Event()
_FORCE_KILLED = False
# The main thread is starting a process no one can end yet: a signal then waits until the process is known.
_SPAWNING = False
_HELD_SIGNAL: int | None = None


class _CancelledError(Exception):
    pass


class _SignalCancel(BaseException):
    def __init__(self, signum: int) -> None:
        super().__init__(f"cancelled by signal {signum}")
        self.signum = signum


def _close_proc_pipes(proc: subprocess.Popen[str]) -> None:
    for stream in (proc.stdout, proc.stderr):
        if stream is not None:
            try:
                stream.close()
            except Exception:
                pass


def _add_active_proc_locked(proc: subprocess.Popen[str]) -> None:
    global _ACTIVE_SNAPSHOT
    _ACTIVE_PROCS.add(proc)
    _ACTIVE_SNAPSHOT = tuple(_ACTIVE_PROCS)


def _discard_active_proc_locked(proc: subprocess.Popen[str]) -> None:
    global _ACTIVE_SNAPSHOT
    _ACTIVE_PROCS.discard(proc)
    _ACTIVE_SNAPSHOT = tuple(_ACTIVE_PROCS)


def _signal_proc_group(proc: subprocess.Popen[str], sig: int) -> bool:
    pid = proc.pid
    if not pid or pid <= 0:
        return False
    try:
        if os.name == "posix":
            os.killpg(pid, sig)
        elif sig == signal.SIGTERM:
            proc.terminate()
        else:
            proc.kill()
        return True
    except (ProcessLookupError, PermissionError, OSError):
        return False


def _force_kill_snapshot() -> None:
    # Lock-free escalation so a repeated signal never deadlocks if the main thread holds _ACTIVE_LOCK.
    global _FORCE_KILLED
    _FORCE_KILLED = True
    for proc in _ACTIVE_SNAPSHOT:
        if proc.returncode is None and proc.pid and proc.pid > 0:
            _signal_proc_group(proc, signal.SIGKILL)


def _terminate_procs(procs: list[subprocess.Popen[str]], grace_s: float = 0.5) -> None:
    if not procs:
        return
    targets: list[subprocess.Popen[str]] = []
    first_sig = signal.SIGKILL if _FORCE_KILLED else signal.SIGTERM
    for proc in procs:
        if proc.returncode is None and proc.pid and proc.pid > 0:
            if _signal_proc_group(proc, first_sig):
                targets.append(proc)
    if not targets:
        return
    interrupted: _SignalCancel | None = None
    if first_sig != signal.SIGKILL:
        deadline = time.monotonic() + max(0.0, grace_s)
        try:
            while time.monotonic() < deadline:
                alive = [p for p in targets if p.returncode is None]
                if not alive:
                    return
                targets = alive
                time.sleep(0.05)
        except _SignalCancel as exc:
            interrupted = exc
        for proc in targets:
            if proc.returncode is None and proc.pid and proc.pid > 0:
                _signal_proc_group(proc, signal.SIGKILL)
    for proc in targets:
        if proc.returncode is None:
            try:
                proc.wait(timeout=1.0)
            except (subprocess.TimeoutExpired, OSError):
                pass
    if interrupted is not None:
        raise interrupted


def _terminate_active_procs(grace_s: float = 0.5) -> None:
    with _ACTIVE_LOCK:
        procs = list(_ACTIVE_PROCS)
    _terminate_procs(procs, grace_s=grace_s)


@contextlib.contextmanager
def _signals_held():
    """Hold a signal back while the main thread starts a process, then raise it. Raised inside `Popen`, it would leave
    the started process running with no one to end it. Python runs handlers on the main thread alone."""
    global _SPAWNING, _HELD_SIGNAL
    if threading.current_thread() is not threading.main_thread():
        yield
        return
    _SPAWNING = True
    try:
        yield
    finally:
        _SPAWNING = False
        held, _HELD_SIGNAL = _HELD_SIGNAL, None
        if held is not None:
            raise _SignalCancel(held)


def _run_managed(
    cmd: list[str],
    *,
    env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    proc: subprocess.Popen[str] | None = None
    try:
        with _ACTIVE_LOCK:
            if _CANCEL_EVENT.is_set():
                raise _CancelledError("cancelled")
            with _signals_held():
                proc = subprocess.Popen(
                    cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    env=env,
                    start_new_session=(os.name == "posix"),
                )
                _add_active_proc_locked(proc)
        stdout, stderr = proc.communicate()
    except BaseException:
        if proc is not None:
            _terminate_procs([proc])
        raise
    finally:
        if proc is not None:
            with _ACTIVE_LOCK:
                _discard_active_proc_locked(proc)
            _close_proc_pipes(proc)
    if _CANCEL_EVENT.is_set():
        raise _CancelledError("cancelled")
    return subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)


def _handle_signal(signum: int, _frame) -> None:
    global _HELD_SIGNAL
    already = _CANCEL_EVENT.is_set()
    _CANCEL_EVENT.set()
    if already:
        _force_kill_snapshot()
    if _SPAWNING:
        _HELD_SIGNAL = signum
        return
    raise _SignalCancel(signum)


PANIC_PREFIX_RE = re.compile(r"^pion panic at [^\n:]+:\d+:\s*")


def normalize_test_file(raw: str) -> str:
    """Normalize a compiler-reported test source path to match legacy `src/*.pion` basenames."""
    norm = raw.replace("\\", "/")
    if norm.startswith("./"):
        norm = norm[2:]
    if norm.startswith("src/"):
        norm = norm[len("src/"):]
    return norm


def validate_test_list(
    pkg_dir: str,
    compiled_names: object,
    compiled_files: object,
    source: str,
) -> tuple[list[str], list[str]]:
    if not isinstance(compiled_names, list) or not all(isinstance(x, str) for x in compiled_names):
        sys.stderr.write(f"FAIL: {source} reported no valid test list for {pkg_dir}: {compiled_names!r}\n")
        sys.exit(2)
    if not isinstance(compiled_files, list) or not all(isinstance(x, str) and x for x in compiled_files):
        sys.stderr.write(f"FAIL: {source} reported no valid file list for {pkg_dir}: {compiled_files!r}\n")
        sys.exit(2)
    if len(compiled_files) != len(compiled_names):
        sys.stderr.write(
            f"FAIL: {source} reported mismatched tests ({len(compiled_names)}) "
            f"and files ({len(compiled_files)}) lists for {pkg_dir}\n"
        )
        sys.exit(2)
    for idx, raw_file in enumerate(compiled_files):
        if not normalize_test_file(raw_file):
            sys.stderr.write(f"FAIL: {source} reported empty normalized file at idx {idx} for {pkg_dir}: {raw_file!r}\n")
            sys.exit(2)
    return compiled_names, compiled_files


def make_all_tests(compiled_names: list[str], compiled_files: list[str]) -> list[tuple[int, str, str]]:
    return [
        (idx, normalize_test_file(raw_file), name)
        for idx, (raw_file, name) in enumerate(zip(compiled_files, compiled_names))
    ]


def parse_batch_tokens(out: str, tok: str) -> tuple[int, bool, str]:
    """Exact port of `drv_parse_batch_tokens` from `AFK-surf/pion` `main.pion`."""
    tlen = len(tok)
    olen = len(out)
    pos = 0
    seg_start = 0
    count = 0
    last_tok_end = 0
    clean_parts: list[str] = []
    while pos < olen:
        hit = out.find(tok, pos)
        if hit < 0:
            break
        after = hit + tlen
        tok_end = -1
        if after + 1 < olen and out[after] == "\r" and out[after + 1] == "\n":
            tok_end = after + 2
        elif after < olen and out[after] == "\n":
            tok_end = after + 1
        if tok_end >= 0:
            if hit > seg_start:
                clean_parts.append(out[seg_start:hit])
            count += 1
            last_tok_end = tok_end
            seg_start = tok_end
            pos = tok_end
        else:
            pos = after
    ended_with_tok = count > 0 and last_tok_end == olen
    return count, ended_with_tok, "".join(clean_parts)


def load_known_fails(path: str | None) -> dict[str, dict]:
    if not path:
        return {}
    if not os.path.isfile(path):
        sys.stderr.write(f"FAIL: --known-fail-file not found: {path}\n")
        sys.exit(2)
    with open(path, encoding="utf-8") as f:
        raw = json.load(f)
    if not isinstance(raw, dict) or not isinstance(raw.get("tests"), dict):
        sys.stderr.write(f"FAIL: --known-fail-file must be JSON with a top-level 'tests' object: {path}\n")
        sys.exit(2)
    out: dict[str, dict] = {}
    for name, spec in raw["tests"].items():
        exp = spec.get("expected_lines") if isinstance(spec, dict) else None
        if not isinstance(exp, list) or not exp or not all(isinstance(x, str) and x.strip() for x in exp):
            sys.stderr.write(
                f"FAIL: known-fail entry {name!r} in {path} must define non-empty string list 'expected_lines'\n"
            )
            sys.exit(2)
        fps = spec.get("fps")
        if fps is not None and (
            not isinstance(fps, list) or not fps or not all(isinstance(x, int) and not isinstance(x, bool) and x > 0 for x in fps)
        ):
            sys.stderr.write(f"FAIL: known-fail entry {name!r} in {path} has 'fps' that is not a non-empty list of positive ints\n")
            sys.exit(2)
        out[name] = {"expected_lines": [x.strip() for x in exp]}
        if fps is not None:
            out[name]["fps"] = list(fps)
    return out


def known_fails_at(known_fails: dict[str, dict], fps: int | None) -> dict[str, dict]:
    """The entries that hold for a pass at `fps` (an entry with `fps` only at those rates; every other rate's pass, and
    one with no rate, holds that test to passing)."""
    return {n: s for n, s in known_fails.items() if "fps" not in s or (fps is not None and fps in s["fps"])}


def match_known_fail(spec: dict, returncode: int, full_detail: str) -> tuple[bool, str]:
    """Verify the FULL untruncated failure matches the exact ordered expected lines."""
    if returncode == 0:
        return False, "premature exit(0) (not an expected assertion panic)"
    # Pion `panic(...)` terminates via `abort()` (SIGABRT = -6) after printing `pion panic at ...`.
    if returncode < 0 and not (returncode == -6 and full_detail.startswith("pion panic at ")):
        return False, f"terminated by signal {-returncode} (crash, not expected Pion panic assertion)"
    body = PANIC_PREFIX_RE.sub("", full_detail, count=1)
    actual_lines = [ln.strip() for ln in body.splitlines() if ln.strip()]
    expected_lines = spec["expected_lines"]
    if actual_lines != expected_lines:
        return (
            False,
            f"exact assertion mismatch:\n  expected ({len(expected_lines)} lines): {expected_lines}\n  actual   ({len(actual_lines)} lines): {actual_lines}",
        )
    return True, ""


# Invar's run-wide tester switches (`ui/src/tester_fps.pion`): read only from the build's defines (`build_define`), never
# from the process environment, so a frame rate or the motion judge is a testbin of its own.
TEST_SWITCH_ENV = ("INVAR_TEST_FPS", "INVAR_TEST_MOTION")


def build_and_find_testbin(
    pionc: str,
    pkg_dir: str,
    out_bin: str,
    defines: dict[str, str] | None = None,
    expected_test_list: tuple[list[str], list[str]] | None = None,
) -> tuple[str, dict[str, str], list[str], list[str]]:
    """Link `<pkg_dir>`'s testbin with `pionc test --release --no-run --json [-D K=V ...] -o <out_bin>` (pionc's own
    build-only contract, on the real CAS), validate its ordered `(tests, files)` lists, and when
    `expected_test_list` is given require an exact match."""
    env = os.environ.copy()
    define_args: list[str] = []
    for key, val in sorted((defines or {}).items()):
        define_args += ["-D", f"{key}={val}"]
    r = _run_managed(
        [pionc, "test", "--release", "--no-run", "--json", *define_args, "-o", out_bin, pkg_dir],
        env=env,
    )
    if r.returncode != 0:
        sys.stderr.write(
            f"FAIL: pionc test --no-run failed for {pkg_dir} (rc={r.returncode}):\n{r.stdout}\n{r.stderr}\n"
        )
        sys.exit(2)
    try:
        payload = json.loads(r.stdout)
    except json.JSONDecodeError as e:
        sys.stderr.write(f"FAIL: pionc test --no-run --json printed no JSON for {pkg_dir} ({e}):\n{r.stdout}\n{r.stderr}\n")
        sys.exit(2)
    if not isinstance(payload, dict) or payload.get("ok") is not True:
        sys.stderr.write(f"FAIL: pionc test --no-run --json did not report ok for {pkg_dir}:\n{r.stdout}\n{r.stderr}\n")
        sys.exit(2)
    bins = payload.get("binaries")
    if not isinstance(bins, list) or len(bins) != 1 or not isinstance(bins[0], dict):
        n = len(bins) if isinstance(bins, list) else -1
        sys.stderr.write(f"FAIL: expected 1 compiled testbin for {pkg_dir}, pionc reported {n}:\n{r.stdout}\n")
        sys.exit(2)
    binary = bins[0].get("binary")
    if not isinstance(binary, str) or not (os.path.isfile(binary) and os.access(binary, os.X_OK)):
        sys.stderr.write(f"FAIL: pionc's testbin for {pkg_dir} is missing or not executable: {binary!r}\n")
        sys.exit(2)
    if os.path.realpath(binary) != os.path.realpath(out_bin):
        sys.stderr.write(f"FAIL: pionc linked {pkg_dir}'s testbin at {binary!r}, not the asked {out_bin!r}\n")
        sys.exit(2)
    bin_env = bins[0].get("env", {})
    if not isinstance(bin_env, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in bin_env.items()):
        sys.stderr.write(f"FAIL: pionc reported a malformed env for {pkg_dir}'s testbin: {bin_env!r}\n")
        sys.exit(2)
    compiled_names, compiled_files = validate_test_list(
        pkg_dir, bins[0].get("tests"), bins[0].get("files"), "pionc"
    )

    if expected_test_list is not None:
        exp_names, exp_files = expected_test_list
        if compiled_names != exp_names or compiled_files != exp_files:
            sys.stderr.write(
                f"FAIL: test list mismatch across testbin variants for {pkg_dir} "
                f"(expected {len(exp_names)} tests, got {len(compiled_names)} tests with defines={defines or {}})\n"
            )
            for i in range(max(len(exp_names), len(compiled_names))):
                en = exp_names[i] if i < len(exp_names) else "<EOF>"
                ef = exp_files[i] if i < len(exp_files) else "<EOF>"
                cn = compiled_names[i] if i < len(compiled_names) else "<EOF>"
                cf = compiled_files[i] if i < len(compiled_files) else "<EOF>"
                if (en, ef) != (cn, cf):
                    sys.stderr.write(f"  first diff at idx {i}: expected={(ef, en)!r} vs got={(cf, cn)!r}\n")
                    break
            sys.exit(2)
    return binary, bin_env, compiled_names, compiled_files


def parse_fps_list(raw: str | None) -> list[int | None]:
    """Parse optional comma-separated positive FPS list (e.g. '60,120').
    Returns `[None]` when omitted (inherit caller env as-is)."""
    if raw is None:
        return [None]
    parts = [p.strip() for p in raw.split(",") if p.strip()]
    if not parts:
        raise ValueError("empty --fps list")
    out: list[int | None] = []
    for p in parts:
        val = int(p)
        if val <= 0:
            raise ValueError(f"FPS must be positive, got {val}")
        out.append(val)
    return out


def run_chunk(
    testbin: str,
    chunk: list[tuple[int, str]],
    env: dict[str, str] | None = None,
) -> list[tuple[str, bool, int, str]]:
    tok = f"__PION_SHARD_DONE_{secrets.token_hex(12)}__"
    k = len(chunk)
    if k > 1:
        cmd = [testbin, "-2", tok] + [str(idx) for idx, _ in chunk]
        r = _run_managed(cmd, env=env)
        cnt, ended, _ = parse_batch_tokens(r.stdout or "", tok)
        if r.returncode == 0 and cnt == k + 1 and ended:
            return [(name, True, 0, "") for _, name in chunk]
    # Isolate individual test results on chunk failure (or single-test chunk)
    out: list[tuple[str, bool, int, str]] = []
    for idx, name in chunk:
        tok1 = f"__PION_SHARD_DONE_{secrets.token_hex(12)}__"
        r2 = _run_managed([testbin, "-2", tok1, str(idx)], env=env)
        cnt, ended, clean_out = parse_batch_tokens(r2.stdout or "", tok1)
        if r2.returncode == 0 and cnt == 2 and ended:
            out.append((name, True, 0, ""))
        else:
            stderr_s = (r2.stderr or "").strip()
            stdout_s = clean_out.strip()
            if r2.returncode == 0:
                extra = f"premature exit(0): expected 2 completion tokens ending stdout, got count={cnt} ended={ended}"
                full_detail = "\n".join(x for x in (extra, stderr_s, stdout_s) if x)
            else:
                full_detail = "\n".join(x for x in (stderr_s, stdout_s) if x)
            out.append((name, False, r2.returncode, full_detail))
    return out


def load_weights(path: str | None) -> tuple[float, dict[str, float], dict[str, float]]:
    """Load optional JSON test/file duration weights for LPT sharding and heavy-first chunking.
    Format: `{"heavy_singleton_s": 15.0, "tests": {"file::name": 80.9}, "files": {"file": 5.0}}`.
    All values must be positive numbers; missing tests fall back to file weight or 1.0."""
    if not path:
        return 0.0, {}, {}
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise ValueError("weights file must be a JSON object")
    heavy_s = float(data.get("heavy_singleton_s", 0.0))
    if heavy_s < 0.0:
        raise ValueError(f"heavy_singleton_s must be >= 0, got {heavy_s}")
    raw_tests = data.get("tests", {})
    raw_files = data.get("files", {})
    if not isinstance(raw_tests, dict) or not isinstance(raw_files, dict):
        raise ValueError("weights 'tests' and 'files' must be JSON objects")
    tests_w: dict[str, float] = {}
    for k, v in raw_tests.items():
        fv = float(v)
        if fv <= 0.0:
            raise ValueError(f"weight for test {k!r} must be > 0, got {fv}")
        tests_w[str(k)] = fv
    files_w: dict[str, float] = {}
    for k, v in raw_files.items():
        fv = float(v)
        if fv <= 0.0:
            raise ValueError(f"weight for file {k!r} must be > 0, got {fv}")
        files_w[str(k)] = fv
    return heavy_s, tests_w, files_w


def test_weight(fn: str, name: str, tests_w: dict[str, float], files_w: dict[str, float]) -> float:
    key = f"{fn}::{name}"
    if key in tests_w:
        return tests_w[key]
    if fn in files_w:
        return files_w[fn]
    return 1.0


def partition_tests(
    selected: list[tuple[int, str, str]],
    shards: frozenset[int],
    n: int,
    tests_w: dict[str, float],
    files_w: dict[str, float],
) -> list[tuple[int, str, str]]:
    """Select the requested buckets from the same partition of all tests.
    When weights are provided and `n > 1`, uses deterministic Longest-Processing-Time-first (LPT)
    greedy bin-packing (tie-breaking by original position) so every test lands in exactly one shard."""
    if n == 1:
        return list(selected)
    if not tests_w and not files_w:
        return [item for i, item in enumerate(selected) if i % n + 1 in shards]
    weighted = [
        (test_weight(fn, name, tests_w, files_w), pos, (idx, fn, name))
        for pos, (idx, fn, name) in enumerate(selected)
    ]
    weighted.sort(key=lambda t: (-t[0], t[1]))
    loads = [0.0] * n
    buckets: list[list[tuple[int, str, str]]] = [[] for _ in range(n)]
    for w, _, item in weighted:
        target = min(range(n), key=lambda s: (loads[s], s))
        buckets[target].append(item)
        loads[target] += w
    return [item for i, bucket in enumerate(buckets, 1) if i in shards for item in bucket]


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1 << 20)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def testbin_meta_path(bin_path: str) -> str:
    return bin_path + ".testmeta.json"


def save_testbin(
    src_bin: str,
    dst_bin: str,
    pkg_dir: str,
    tests: list[str],
    files: list[str],
    bin_env: dict[str, str],
) -> None:
    """Save a compiled testbin + companion metadata for same-job reuse across steps."""
    validate_test_list(pkg_dir, tests, files, "--save-testbin")
    os.makedirs(os.path.dirname(os.path.abspath(dst_bin)), exist_ok=True)
    tmp_bin = f"{dst_bin}.tmp.{os.getpid()}"
    shutil.copy2(src_bin, tmp_bin)
    os.chmod(tmp_bin, 0o755)
    os.replace(tmp_bin, dst_bin)
    meta = {
        "pkg_dir": os.path.abspath(pkg_dir),
        "binary_sha256": sha256_file(dst_bin),
        "tests": tests,
        "files": files,
        "env": bin_env,
    }
    tmp_meta = f"{testbin_meta_path(dst_bin)}.tmp.{os.getpid()}"
    with open(tmp_meta, "w", encoding="utf-8") as f:
        json.dump(meta, f)
    os.replace(tmp_meta, testbin_meta_path(dst_bin))


def verify_reused_testbin(
    bin_path: str,
    pkg_dir: str,
) -> tuple[str, dict[str, str], list[str], list[str]]:
    """Verify a same-job saved testbin matches `pkg_dir`, `binary_sha256`, and metadata schema."""
    if not (os.path.isfile(bin_path) and os.access(bin_path, os.X_OK)):
        sys.stderr.write(f"FAIL: --reuse-testbin binary not found or not executable: {bin_path}\n")
        sys.exit(2)
    mp = testbin_meta_path(bin_path)
    if not os.path.isfile(mp):
        sys.stderr.write(f"FAIL: --reuse-testbin companion metadata missing: {mp}\n")
        sys.exit(2)
    try:
        with open(mp, encoding="utf-8") as f:
            meta = json.load(f)
    except (OSError, json.JSONDecodeError) as e:
        sys.stderr.write(f"FAIL: --reuse-testbin companion metadata unreadable or invalid JSON ({e}): {mp}\n")
        sys.exit(2)
    if not isinstance(meta, dict):
        sys.stderr.write(f"FAIL: --reuse-testbin companion metadata must be a JSON object: {mp}\n")
        sys.exit(2)
    if meta.get("pkg_dir") != os.path.abspath(pkg_dir):
        sys.stderr.write(
            f"FAIL: --reuse-testbin pkg_dir mismatch: saved={meta.get('pkg_dir')!r} vs requested={os.path.abspath(pkg_dir)!r}\n"
        )
        sys.exit(2)
    saved_sha = meta.get("binary_sha256")
    actual_sha = sha256_file(bin_path)
    if not isinstance(saved_sha, str) or saved_sha != actual_sha:
        sys.stderr.write(
            f"FAIL: --reuse-testbin binary_sha256 mismatch: saved={saved_sha!r} vs actual={actual_sha!r}\n"
        )
        sys.exit(2)
    saved_names, saved_files = validate_test_list(pkg_dir, meta.get("tests"), meta.get("files"), "--reuse-testbin")
    saved_env = meta.get("env")
    if not isinstance(saved_env, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in saved_env.items()):
        sys.stderr.write(f"FAIL: --reuse-testbin companion metadata has no testbin env: {mp}\n")
        sys.exit(2)
    return bin_path, saved_env, saved_names, saved_files


def build_chunks(
    shard_tests: list[tuple[int, str, str]],
    chunk_size: int,
    known_fails: dict[str, dict],
    heavy_singleton_s: float = 0.0,
    tests_w: dict[str, float] | None = None,
    files_w: dict[str, float] | None = None,
) -> list[tuple[float, list[tuple[int, str]]]]:
    """Batch normal tests by `chunk_size`, isolating allowlisted `known_fails` and heavy tests
    (`weight >= heavy_singleton_s`) into 1-test chunks, ordered heaviest-first to minimize straggler tails."""
    tw = tests_w or {}
    fw = files_w or {}
    has_weights = bool(tw or fw)
    singles: list[tuple[float, list[tuple[int, str]]]] = []
    normal: list[tuple[float, int, tuple[int, str]]] = []
    for pos, (idx, fn, name) in enumerate(shard_tests):
        w = test_weight(fn, name, tw, fw) if has_weights else 1.0
        if name in known_fails or (heavy_singleton_s > 0.0 and w >= heavy_singleton_s):
            singles.append((w, [(idx, name)]))
        else:
            normal.append((w, pos, (idx, name)))
    if has_weights:
        normal.sort(key=lambda t: (-t[0], t[1]))
    chunks: list[tuple[float, list[tuple[int, str]]]] = list(singles)
    for i in range(0, len(normal), chunk_size):
        grp = normal[i : i + chunk_size]
        chunks.append((sum(t[0] for t in grp), [t[2] for t in grp]))
    if has_weights:
        chunks.sort(key=lambda item: -item[0])
    return chunks


def parse_shard_spec(raw: str) -> tuple[frozenset[int], int]:
    parts = raw.split("/")
    if len(parts) != 2:
        raise ValueError(f"invalid shard {raw!r}")
    ids = [int(k) for k in parts[0].split(",")]
    shards = frozenset(ids)
    n = int(parts[1])
    if len(shards) != len(ids) or not all(1 <= k <= n for k in shards):
        raise ValueError(f"invalid shard {raw!r}")
    return shards, n


def select_tests(
    all_tests: list[tuple[int, str, str]],
    pkg_dir: str,
    include_file: list[str],
    include_file_substr: list[str],
    include_name_substr: list[str],
    exclude_file_substr: list[str],
    flag_prefix: str = "",
) -> list[tuple[int, str, str]]:
    """Filter `all_tests` by exclude/include selectors, failing closed (exit 2) on any 0-match selector."""
    eligible: list[tuple[int, str, str]] = []
    for idx, fn, name in all_tests:
        if exclude_file_substr and any(s in fn for s in exclude_file_substr):
            continue
        eligible.append((idx, fn, name))

    if include_file:
        unmatched_exact = [
            f for f in include_file if not any(fn == f for _, fn, _ in eligible)
        ]
        if unmatched_exact:
            sys.stderr.write(
                f"FAIL: --{flag_prefix}include-file selector(s) matched 0 tests in {pkg_dir}: {unmatched_exact} "
                f"(exclude={exclude_file_substr}, total={len(all_tests)})\n"
            )
            sys.exit(2)

    if include_file_substr:
        unmatched = [
            s for s in include_file_substr if not any(s in fn for _, fn, _ in eligible)
        ]
        if unmatched:
            sys.stderr.write(
                f"FAIL: --{flag_prefix}include-file-substr selector(s) matched 0 tests in {pkg_dir}: {unmatched} "
                f"(exclude={exclude_file_substr}, total={len(all_tests)})\n"
            )
            sys.exit(2)

    if include_name_substr:
        unmatched_names = [
            s for s in include_name_substr if not any(s in name for _, _, name in eligible)
        ]
        if unmatched_names:
            sys.stderr.write(
                f"FAIL: --{flag_prefix}include-name-substr selector(s) matched 0 tests in {pkg_dir}: {unmatched_names} "
                f"(exclude={exclude_file_substr}, total={len(all_tests)})\n"
            )
            sys.exit(2)

    has_include = bool(include_file or include_file_substr or include_name_substr)
    exact_files = set(include_file)
    selected: list[tuple[int, str, str]] = []
    for idx, fn, name in eligible:
        if has_include and not (
            fn in exact_files
            or any(s in fn for s in include_file_substr)
            or any(s in name for s in include_name_substr)
        ):
            continue
        selected.append((idx, fn, name))

    if not selected:
        sys.stderr.write(
            f"FAIL: 0 tests matched {flag_prefix}filters in {pkg_dir} "
            f"(include_file={include_file}, include={include_file_substr}, include_name={include_name_substr}, "
            f"exclude={exclude_file_substr}, total={len(all_tests)})\n"
        )
        sys.exit(2)
    return selected


def _main_impl() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("pkg_dir")
    ap.add_argument("--shard", required=True, help="1-indexed shard(s), e.g. 1/4 or 1,2/3")
    ap.add_argument("--include-file", action="append", default=[])
    ap.add_argument("--include-file-substr", action="append", default=[])
    ap.add_argument("--exclude-file-substr", action="append", default=[])
    ap.add_argument(
        "--include-name-substr",
        action="append",
        default=[],
        help="Also select tests whose name contains this (union with the file selectors), so a few single tests ride on the same linked testbin",
    )
    ap.add_argument("--known-fail-file", default=None)
    ap.add_argument("--weights-file", default=None)
    ap.add_argument("--save-testbin", default=None)
    ap.add_argument("--build-only", action="store_true", help="Link every testbin the passes ask for and run no test")
    ap.add_argument("--reuse-testbin", default=None)
    ap.add_argument("--chunk-size", type=int, default=8)
    ap.add_argument("--jobs", type=int, default=max(1, min(os.cpu_count() or 4, 4)))
    ap.add_argument("--allow-empty-shard", action="store_true")
    ap.add_argument(
        "--fps",
        default=None,
        help="Optional comma-separated frame rates (e.g. 60,120): one pass each, on a testbin built with -D INVAR_TEST_FPS=<fps>, all in one shared worker pool",
    )
    ap.add_argument(
        "--judge",
        action="store_true",
        help="Build the --fps passes' testbins with -D INVAR_TEST_MOTION=judge too (Invar's motion judge)",
    )
    ap.add_argument(
        "--motion-fps",
        default=None,
        help="Optional comma-separated frame rates (e.g. 60,120) for additional motion judge passes, each on a testbin built with -D INVAR_TEST_MOTION=judge -D INVAR_TEST_FPS=<fps>, scheduled in the same worker pool",
    )
    ap.add_argument("--motion-shard", default=None, help="1-indexed k/N for --motion-fps (default 1/1)")
    ap.add_argument("--motion-include-file", action="append", default=[])
    ap.add_argument("--motion-include-file-substr", action="append", default=[])
    ap.add_argument("--motion-include-name-substr", action="append", default=[])
    ap.add_argument("--motion-exclude-file-substr", action="append", default=[])
    ap.add_argument("--motion-weights-file", default=None)
    ap.add_argument("--motion-chunk-size", type=int, default=None)
    ap.add_argument("--motion-known-fail-file", default=None)
    args = ap.parse_args()

    if args.save_testbin and args.reuse_testbin:
        sys.stderr.write("FAIL: --save-testbin and --reuse-testbin are mutually exclusive\n")
        return 2

    leaked = [k for k in TEST_SWITCH_ENV if k in os.environ]
    if leaked:
        sys.stderr.write(
            f"FAIL: {', '.join(leaked)} set in the environment: Invar reads its tester switches only when the tests are "
            "built, so the run would not be what it says; use --fps, --judge or --motion-fps\n"
        )
        return 2
    if args.judge and args.fps is None:
        sys.stderr.write("FAIL: --judge requires --fps\n")
        return 2
    if (args.fps is not None or args.judge) and (args.save_testbin or args.reuse_testbin):
        sys.stderr.write("FAIL: --save-testbin/--reuse-testbin carry the testbin built with no defines; not with --fps/--judge\n")
        return 2

    if args.chunk_size <= 0:
        sys.stderr.write(f"FAIL: --chunk-size must be positive, got {args.chunk_size}\n")
        return 2

    motion_flags_set = any([
        args.motion_shard is not None,
        bool(args.motion_include_file),
        bool(args.motion_include_file_substr),
        bool(args.motion_include_name_substr),
        bool(args.motion_exclude_file_substr),
        args.motion_weights_file is not None,
        args.motion_chunk_size is not None,
        args.motion_known_fail_file is not None,
    ])
    if motion_flags_set and args.motion_fps is None:
        sys.stderr.write("FAIL: --motion-* options require --motion-fps\n")
        return 2

    try:
        fps_passes = parse_fps_list(args.fps)
    except ValueError as e:
        sys.stderr.write(f"FAIL: invalid --fps {args.fps!r}: {e}\n")
        return 2

    motion_fps_passes: list[int] = []
    if args.motion_fps is not None:
        try:
            motion_fps_passes = [x for x in parse_fps_list(args.motion_fps) if x is not None]
        except ValueError as e:
            sys.stderr.write(f"FAIL: invalid --motion-fps {args.motion_fps!r}: {e}\n")
            return 2

    if args.motion_chunk_size is not None and args.motion_chunk_size <= 0:
        sys.stderr.write(f"FAIL: --motion-chunk-size must be positive, got {args.motion_chunk_size}\n")
        return 2

    try:
        heavy_singleton_s, tests_w, files_w = load_weights(args.weights_file)
    except (OSError, ValueError, json.JSONDecodeError) as e:
        sys.stderr.write(f"FAIL: invalid --weights-file {args.weights_file!r}: {e}\n")
        return 2

    m_heavy_singleton_s, m_tests_w, m_files_w = 0.0, {}, {}
    if args.motion_weights_file is not None:
        try:
            m_heavy_singleton_s, m_tests_w, m_files_w = load_weights(args.motion_weights_file)
        except (OSError, ValueError, json.JSONDecodeError) as e:
            sys.stderr.write(f"FAIL: invalid --motion-weights-file {args.motion_weights_file!r}: {e}\n")
            return 2

    try:
        shards, n = parse_shard_spec(args.shard)
    except ValueError as e:
        sys.stderr.write(f"FAIL: {e}\n")
        return 2

    motion_spec = args.motion_shard or "1/1"
    if args.motion_fps is not None:
        try:
            motion_shards, mn = parse_shard_spec(motion_spec)
        except ValueError as e:
            sys.stderr.write(f"FAIL: invalid --motion-shard: {e}\n")
            return 2

    if not os.path.isdir(args.pkg_dir) or not os.path.isfile(os.path.join(args.pkg_dir, "pion.toml")):
        sys.stderr.write(f"FAIL: missing Pion package or pion.toml in {args.pkg_dir}\n")
        return 2

    pionc = os.environ.get("PIONC", "pionc")
    any_failed = False
    t_all = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="pion-shard-") as tmp_dir:
        # One testbin per distinct set of build defines the passes ask for, the first linked alone and the rest side by
        # side (pionc's CAS is shared safely between processes): the plain one (no defines), each --fps rate's, each
        # --motion-fps rate's.
        def pass_defines(fps: int | None, judge: bool) -> dict[str, str]:
            d: dict[str, str] = {}
            if judge:
                d["INVAR_TEST_MOTION"] = "judge"
            if fps is not None:
                d["INVAR_TEST_FPS"] = str(fps)
            return d

        def variant_key(d: dict[str, str]) -> tuple[tuple[str, str], ...]:
            return tuple(sorted(d.items()))

        normal_variants: dict[tuple[tuple[str, str], ...], dict[str, str]] = {}
        for fps in fps_passes:
            d = pass_defines(fps, args.judge)
            normal_variants.setdefault(variant_key(d), d)

        built: dict[tuple[tuple[str, str], ...], tuple[str, dict[str, str]]] = {}
        # Builds whose defines differ must differ: one that came out the same was a run its switch never reached.
        by_sha: dict[str, tuple[tuple[str, str], ...]] = {}

        def record_variant(key: tuple[tuple[str, str], ...], b: str, bin_env: dict[str, str], sha: str) -> None:
            if sha in by_sha:
                sys.stderr.write(
                    f"FAIL: testbins built with {dict(by_sha[sha]) or 'no defines'} and {dict(key) or 'no defines'} are the "
                    f"same bytes: {args.pkg_dir}'s tests read neither switch, so these passes would all run one test\n"
                )
                sys.exit(2)
            by_sha[sha] = key
            built[key] = (b, bin_env)

        linked_variants: list[tuple[tuple[tuple[str, str], ...], dict[str, str]]] = []
        next_bin_idx = 0
        t_build: float | None = None
        first_key, first_d = next(iter(normal_variants.items()))
        if not first_d and args.reuse_testbin:
            b0, env0, ref_names, ref_files = verify_reused_testbin(args.reuse_testbin, args.pkg_dir)
            record_variant(first_key, b0, env0, sha256_file(b0))
        else:
            t_build = time.monotonic()
            b0, env0, ref_names, ref_files = build_and_find_testbin(
                pionc, args.pkg_dir, os.path.join(tmp_dir, f"testbin{next_bin_idx}"), first_d
            )
            next_bin_idx += 1
            record_variant(first_key, b0, env0, sha256_file(b0))
            linked_variants.append((first_key, first_d))

        if not ref_names:
            sys.stderr.write(f"FAIL: 0 tests reported in {args.pkg_dir}\n")
            return 2

        all_tests = make_all_tests(ref_names, ref_files)
        selected = select_tests(
            all_tests,
            args.pkg_dir,
            args.include_file,
            args.include_file_substr,
            args.include_name_substr,
            args.exclude_file_substr,
        )

        known_fails = load_known_fails(args.known_fail_file)
        selected_names = {name for _, _, name in selected}
        stale_known = sorted(name for name in known_fails if name not in selected_names)
        if stale_known:
            sys.stderr.write(
                f"FAIL: --known-fail-file contains {len(stale_known)} test name(s) not present in selected tests "
                f"for {args.pkg_dir}: {stale_known}\n"
            )
            return 2

        shard_tests = partition_tests(selected, shards, n, tests_w, files_w)
        print(
            f"Shard {args.shard} for {args.pkg_dir}: {len(shard_tests)}/{len(selected)} tests "
            f"(total pkg tests={len(all_tests)}, jobs={args.jobs}, chunk={args.chunk_size}, known_fails={len(known_fails)})",
            flush=True,
        )
        if not shard_tests:
            if args.allow_empty_shard:
                return 0
            sys.stderr.write(f"FAIL: shard {args.shard} selected 0 tests (only {len(selected)} selected tests total)\n")
            return 2

        motion_shard_tests: list[tuple[int, str, str]] = []
        motion_known_fails: dict[str, dict] = {}
        motion_chunk_size = args.motion_chunk_size if args.motion_chunk_size is not None else args.chunk_size
        if motion_fps_passes:
            motion_selected = select_tests(
                all_tests,
                args.pkg_dir,
                args.motion_include_file,
                args.motion_include_file_substr,
                args.motion_include_name_substr,
                args.motion_exclude_file_substr,
                flag_prefix="motion-",
            )
            motion_known_fails = load_known_fails(args.motion_known_fail_file)
            motion_selected_names = {name for _, _, name in motion_selected}
            stale_motion_known = sorted(name for name in motion_known_fails if name not in motion_selected_names)
            if stale_motion_known:
                sys.stderr.write(
                    f"FAIL: --motion-known-fail-file contains {len(stale_motion_known)} test name(s) not present in selected motion tests "
                    f"for {args.pkg_dir}: {stale_motion_known}\n"
                )
                return 2
            motion_shard_tests = partition_tests(motion_selected, motion_shards, mn, m_tests_w, m_files_w)
            print(
                f"Motion shard {motion_spec} for {args.pkg_dir}: {len(motion_shard_tests)}/{len(motion_selected)} tests "
                f"(fps={','.join(str(x) for x in motion_fps_passes)}, jobs={args.jobs}, chunk={motion_chunk_size}, known_fails={len(motion_known_fails)})",
                flush=True,
            )
            if not motion_shard_tests and not args.allow_empty_shard:
                sys.stderr.write(
                    f"FAIL: motion shard {motion_spec} selected 0 tests (only {len(motion_selected)} selected motion tests total)\n"
                )
                return 2

        variants = dict(normal_variants)
        if motion_shard_tests:
            for mfps in motion_fps_passes:
                d = pass_defines(mfps, True)
                variants.setdefault(variant_key(d), d)

        remaining_to_build: list[tuple[tuple[tuple[str, str], ...], dict[str, str]]] = [
            (key, d) for key, d in variants.items() if key not in built
        ]
        # The first testbin is linked alone: what pionc learns of the package's tests (its `testmeta`, which CI's saved
        # CAS drops with `--drop-testbin`) does not depend on the defines, so the rest find it made instead of each
        # making it again side by side (3 variants: 31-33 CPU-s side by side, 10-11 CPU-s first-then-rest).
        ref_test_list = (ref_names, ref_files)

        def link(idx: int, d: dict[str, str]) -> tuple[str, dict[str, str], str]:
            b, bin_env, _, _ = build_and_find_testbin(
                pionc, args.pkg_dir, os.path.join(tmp_dir, f"testbin{idx}"), d, ref_test_list
            )
            return b, bin_env, sha256_file(b)

        if not linked_variants and remaining_to_build:
            t_build = time.monotonic()
            key0, d0 = remaining_to_build.pop(0)
            b0, env0, sha0 = link(next_bin_idx, d0)
            next_bin_idx += 1
            record_variant(key0, b0, env0, sha0)
            linked_variants.append((key0, d0))

        all_linked = linked_variants + remaining_to_build
        overlap_links = bool(remaining_to_build) and args.jobs >= 2 and not (args.save_testbin or args.build_only)
        if remaining_to_build and not overlap_links:
            bex = concurrent.futures.ThreadPoolExecutor(max_workers=len(remaining_to_build))
            try:
                futs = {
                    key: bex.submit(link, next_bin_idx + offset, d)
                    for offset, (key, d) in enumerate(remaining_to_build)
                }
                for key, fut in futs.items():
                    b, bin_env, sha = fut.result()
                    record_variant(key, b, bin_env, sha)
            except BaseException:
                _CANCEL_EVENT.set()
                _terminate_active_procs()
                bex.shutdown(wait=True, cancel_futures=True)
                raise
            else:
                bex.shutdown(wait=True)
        if all_linked and not overlap_links:
            print(
                f"Linked {len(all_linked)} testbin(s) for {args.pkg_dir} in {time.monotonic() - (t_build or t_all):.1f}s: "
                + ", ".join(" ".join(f"-D {k}={v}" for k, v in key) or "(no defines)" for key, _ in all_linked),
                flush=True,
            )
        if args.save_testbin:
            testbin, bin_env = built[variant_key({})]
            save_testbin(testbin, args.save_testbin, args.pkg_dir, ref_names, ref_files, bin_env)
        if args.build_only:
            print(f"Build only: ran no test of {args.pkg_dir}", flush=True)
            return 0
        weighted_chunks = build_chunks(
            shard_tests,
            args.chunk_size,
            known_fails,
            heavy_singleton_s=heavy_singleton_s,
            tests_w=tests_w,
            files_w=files_w,
        )
        motion_weighted_chunks = (
            build_chunks(
                motion_shard_tests,
                motion_chunk_size,
                motion_known_fails,
                heavy_singleton_s=m_heavy_singleton_s,
                tests_w=m_tests_w,
                files_w=m_files_w,
            )
            if motion_fps_passes and motion_shard_tests
            else []
        )

        # Schedule all (pass, chunk) work items across normal + optional motion passes
        # through ONE shared ThreadPoolExecutor, ordering by estimated chunk duration (LPT)
        # so heavy normal or motion chunks always start first and never sit behind lighter work.
        # When multiple testbins need linking and spare workers exist, run ready passes' chunks
        # on `max(1, jobs - active_links)` workers while remaining testbins link in parallel.
        # Each pass runs the testbin under the env pionc gives it (`PION_TEST_PKG_DIR`), as `pionc test` does.
        # Pass spec tuple: (shard_str, pass_tag, vkey, chunks, known_fails, priority_scale)
        has_normal_weights = bool(tests_w or files_w)
        has_motion_weights = bool(m_tests_w or m_files_w)
        normal_fps_sum = float(sum(f for f in fps_passes if f is not None))
        motion_fps_sum = float(sum(motion_fps_passes))
        passes: list[tuple[str, str, tuple[tuple[str, str], ...], list[tuple[float, list[tuple[int, str]]]], dict[str, dict], float]] = []
        for fps in fps_passes:
            vkey = variant_key(pass_defines(fps, args.judge))
            fps_tag = f" [{'judge ' if args.judge else ''}{fps}fps]" if fps is not None else ""
            if has_normal_weights:
                fps_scale = (float(fps) / normal_fps_sum) if (fps is not None and normal_fps_sum > 0.0) else 1.0
            else:
                fps_scale = (float(fps) / 60.0) if fps is not None else 1.0
            passes.append((args.shard, fps_tag, vkey, weighted_chunks, known_fails_at(known_fails, fps), fps_scale))

        for mfps in motion_fps_passes:
            if not motion_weighted_chunks:
                continue
            vkey = variant_key(pass_defines(mfps, True))
            if has_motion_weights:
                m_scale = float(mfps) / motion_fps_sum if motion_fps_sum > 0.0 else 1.0
            elif has_normal_weights:
                m_scale = float(mfps) / 60.0
            else:
                m_scale = (float(mfps) / 60.0) * 2.0
            passes.append((motion_spec, f" [motion {mfps}fps]", vkey, motion_weighted_chunks, known_fails_at(motion_known_fails, mfps), m_scale))

        pass_indices_by_key: dict[tuple[tuple[str, str], ...], list[int]] = {}
        for pass_idx, (_, _, vkey, _, _, _) in enumerate(passes):
            pass_indices_by_key.setdefault(vkey, []).append(pass_idx)

        ready_heap: list[tuple[float, int, int, list[tuple[int, str]]]] = []
        pass_envs: dict[int, tuple[str, dict[str, str]]] = {}

        def enqueue_variant(vkey: tuple[tuple[str, str], ...]) -> None:
            b, bin_env = built[vkey]
            for pass_idx in pass_indices_by_key.get(vkey, ()):
                _, _, _, p_chunks, _, p_scale = passes[pass_idx]
                e = os.environ.copy()
                e.update(bin_env)
                pass_envs[pass_idx] = (b, e)
                for chunk_idx, (w, chunk) in enumerate(p_chunks):
                    heapq.heappush(ready_heap, (-w * p_scale, pass_idx, chunk_idx, chunk))

        for vkey in built:
            enqueue_variant(vkey)

        results_by_pass: dict[int, list[tuple[int, list[tuple[str, bool, int, str]]]]] = {
            i: [] for i in range(len(passes))
        }
        pass_remaining: dict[int, int] = {
            i: len(passes[i][3]) for i in range(len(passes))
        }
        pass_elapsed: dict[int, float] = {i: 0.0 for i, rem in pass_remaining.items() if rem == 0}
        t_exec = time.monotonic()
        bex_ov: concurrent.futures.ThreadPoolExecutor | None = None
        link_futs: dict[concurrent.futures.Future, tuple[tuple[str, str], ...]] = {}
        chunk_futs: dict[concurrent.futures.Future, tuple[int, int]] = {}
        ex = concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs)
        try:
            if overlap_links:
                bex_ov = concurrent.futures.ThreadPoolExecutor(max_workers=len(remaining_to_build))
                for offset, (key, d) in enumerate(remaining_to_build):
                    link_futs[bex_ov.submit(link, next_bin_idx + offset, d)] = key
                print(
                    f"Linked {len(linked_variants)}/{len(all_linked)} testbin(s) for {args.pkg_dir} in {time.monotonic() - (t_build or t_all):.1f}s; "
                    f"overlapping {len(link_futs)} remaining link(s) with up to {max(1, args.jobs - len(link_futs))} chunk worker(s)",
                    flush=True,
                )
            while ready_heap or chunk_futs or link_futs:
                chunk_cap = max(1, args.jobs - len(link_futs))
                while ready_heap and len(chunk_futs) < chunk_cap:
                    _, pass_idx, chunk_idx, chunk = heapq.heappop(ready_heap)
                    tb, env_p = pass_envs[pass_idx]
                    chunk_futs[ex.submit(run_chunk, tb, chunk, env_p)] = (pass_idx, chunk_idx)
                done, _ = concurrent.futures.wait(
                    set(chunk_futs) | set(link_futs),
                    return_when=concurrent.futures.FIRST_COMPLETED,
                )
                for fut in done:
                    if fut in link_futs:
                        key = link_futs.pop(fut)
                        b, bin_env, sha = fut.result()
                        record_variant(key, b, bin_env, sha)
                        enqueue_variant(key)
                        if not link_futs:
                            print(
                                f"Linked {len(all_linked)} testbin(s) for {args.pkg_dir} in {time.monotonic() - (t_build or t_all):.1f}s (overlapped): "
                                + ", ".join(" ".join(f"-D {k}={v}" for k, v in k2) or "(no defines)" for k2, _ in all_linked),
                                flush=True,
                            )
                    else:
                        pass_idx, chunk_idx = chunk_futs.pop(fut)
                        results_by_pass[pass_idx].append((chunk_idx, fut.result()))
                        pass_remaining[pass_idx] -= 1
                        if pass_remaining[pass_idx] == 0:
                            pass_elapsed[pass_idx] = time.monotonic() - t_exec
        except BaseException:
            _CANCEL_EVENT.set()
            _terminate_active_procs()
            ex.shutdown(wait=True, cancel_futures=True)
            if bex_ov is not None:
                bex_ov.shutdown(wait=True, cancel_futures=True)
            raise
        else:
            ex.shutdown(wait=True)
            if bex_ov is not None:
                bex_ov.shutdown(wait=True)
        exec_elapsed = time.monotonic() - t_exec

        for pass_idx, (shard_str, pass_tag, _, _, p_known_fails, _) in enumerate(passes):
            ordered = sorted(results_by_pass[pass_idx], key=lambda pair: pair[0])
            results: list[tuple[str, bool, int, str]] = []
            for _, batch in ordered:
                results.extend(batch)

            passed = 0
            expected_failed = 0
            unexpected_failed: list[tuple[str, str]] = []
            unexpected_passed: list[str] = []
            for name, ok, rc, full_detail in results:
                if ok:
                    passed += 1
                    if name in p_known_fails:
                        unexpected_passed.append(name)
                else:
                    if name in p_known_fails:
                        matched, why = match_known_fail(p_known_fails[name], rc, full_detail)
                        if matched:
                            expected_failed += 1
                        else:
                            unexpected_failed.append(
                                (
                                    name,
                                    f"[KNOWN-FAIL SIGNATURE MISMATCH: {why}]\nexit={rc}\n{full_detail[-2000:]}",
                                )
                            )
                    else:
                        unexpected_failed.append((name, f"exit={rc}\n{full_detail[-2000:]}"))

            p_elapsed = pass_elapsed.get(pass_idx, exec_elapsed)
            pool_note = f" (shared pool {exec_elapsed:.1f}s)" if len(passes) > 1 else ""
            print(
                f"Shard {shard_str}{pass_tag} done in {p_elapsed:.1f}s{pool_note}: "
                f"passed={passed}, expected_upstream_red={expected_failed}, unexpected_failed={len(unexpected_failed)}",
                flush=True,
            )
            for name in unexpected_passed:
                print(
                    f"::notice::Known upstream-red test now PASSES{pass_tag} (remove from allowlist): {name}",
                    flush=True,
                )
            for name, detail in unexpected_failed:
                print(f"::error::FAIL{pass_tag}: {name}\n{detail}", flush=True)
            if unexpected_failed:
                any_failed = True
    if len(passes) > 1:
        print(
            f"Shard {args.shard} all {len(passes)} passes done in {time.monotonic() - t_all:.1f}s",
            flush=True,
        )
    return 1 if any_failed else 0


def main() -> int:
    global _FORCE_KILLED
    prev_handlers: dict[int, object] = {}
    try:
        if threading.current_thread() is threading.main_thread():
            for sig in (signal.SIGTERM, signal.SIGINT):
                prev_handlers[sig] = signal.getsignal(sig)
                signal.signal(sig, _handle_signal)
        return _main_impl()
    except _SignalCancel as exc:
        _CANCEL_EVENT.set()
        _terminate_active_procs(grace_s=0.0 if _FORCE_KILLED else 0.5)
        return 128 + exc.signum
    except KeyboardInterrupt:
        _CANCEL_EVENT.set()
        _terminate_active_procs(grace_s=0.0 if _FORCE_KILLED else 0.5)
        return 130
    except _CancelledError:
        _CANCEL_EVENT.set()
        _terminate_active_procs(grace_s=0.0 if _FORCE_KILLED else 0.5)
        return 143
    finally:
        _CANCEL_EVENT.clear()
        _FORCE_KILLED = False
        for sig, prev in prev_handlers.items():
            signal.signal(sig, prev)


if __name__ == "__main__":
    sys.exit(main())
